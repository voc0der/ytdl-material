//! An account that an administrator has set to act on somebody else's library.

use crate::harness::{App, Call, Sample, each, list, text};
use base64::Engine;
use serde_json::{Value, json};
use std::collections::HashMap;

struct Server {
    app: App,
    tokens: HashMap<&'static str, String>,
    /// The one video each of alice and bob has.
    files: HashMap<&'static str, String>,
}

fn server() -> Server {
    let app = App::with(&[("ytdl_multi_user_mode", "true"), ("ytdl_max_concurrent_downloads", "0")]);
    let tokens: HashMap<_, _> = ["admin", "alice", "bob"].map(|name| (name, app.join(name))).into();
    for user in ["alice", "bob"] {
        let info =
            json!({"id": format!("{user}-clip"), "title": user, "webpage_url": format!("https://example.com/{user}")});
        app.root.add_sample(&format!("users/{user}/video"), Sample::Video, "clip", info);
    }
    let mut server = Server { app, tokens, files: HashMap::new() };
    server.post("admin", "runTask", json!({"task_key": "missing_db_records"}), 200);
    server.files = ["alice", "bob"].map(|user| (user, server.library(user)[0].clone())).into();
    server
}

impl Server {
    #[track_caller]
    fn post(&self, user: &str, route: &str, body: Value, status: u16) -> Value {
        let answer = self.app.post(&format!("/api/{route}")).jwt(&self.tokens[user]).json(body).expect(status);
        serde_json::from_slice(&answer.body).unwrap_or_default()
    }

    fn get(&self, user: &str, route: &str) -> Call<'_> {
        self.app.get(&format!("/api/{route}")).jwt(&self.tokens[user])
    }

    /// The videos the user is shown.
    #[track_caller]
    fn library(&self, user: &str) -> Vec<String> {
        each(&self.get(user, "getMp4s").ok()["mp4s"], "uid")
    }

    #[track_caller]
    fn update(&self, change: Value, status: u16) {
        self.post("admin", "updateUser", json!({"change_object": change}), status);
    }

    /// Has alice act on bob's library.
    #[track_caller]
    fn assign(&self, access: &str) {
        self.update(json!({"uid": "alice", "shadow": {"target_uid": "bob", "access": access}}), 200);
    }

    #[track_caller]
    fn end(&self) {
        self.update(json!({"uid": "alice", "shadow": null}), 200);
    }

    fn user(&self, uid: &str) -> Value {
        let users = self.post("admin", "getUsers", json!({}), 200);
        list(&users["users"]).iter().find(|user| user["uid"] == uid).unwrap().clone()
    }

    /// The first byte of a video.
    fn play(&self, user: &str, file: &str) -> u16 {
        self.get(user, "stream").query("uid", &self.files[file]).set("Range", "bytes=0-0").send().status
    }
}

/// Whose session a token is.
fn owner(token: &Value) -> Value {
    let claims = text(token).split('.').nth(1).unwrap().to_owned();
    let claims = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(claims).unwrap();
    serde_json::from_slice::<Value>(&claims).unwrap()["user"].take()
}

fn may(session: &Value, permission: &str) -> bool {
    list(&session["permissions"]).iter().any(|allowed| allowed == permission)
}

#[test]
fn the_target_and_the_access_are_checked_before_anything_is_changed() {
    let server = server();
    for shadow in [
        json!({"target_uid": "alice", "access": "full"}),
        json!({"target_uid": "missing", "access": "full"}),
        json!({"target_uid": "bob", "access": "unknown"}),
        json!({"target_uid": "bob", "access": "__proto__"}),
        json!({}),
        json!(false),
    ] {
        server.update(json!({"uid": "alice", "name": "wrong", "shadow": shadow}), 400);
    }
    assert_eq!(server.user("alice")["name"], "alice");

    let own = json!({"change_object": {"uid": "alice", "shadow": {"target_uid": "bob", "access": "full"}}});
    server.post("alice", "updateUser", own, 403);
    server.assign("full");
    // Neither to one who acts for somebody else, nor for one who is acted for.
    for (uid, target) in [("bob", "alice"), ("bob", "admin"), ("admin", "alice")] {
        server.update(json!({"uid": uid, "shadow": {"target_uid": target, "access": "full"}}), 400);
    }
}

#[test]
fn signing_in_opens_the_targets_library_while_the_session_stays_the_callers() {
    let server = server();
    server.assign("full");

    let account = json!({"username": "alice", "password": "alice-password"});
    let login = server.app.post("/api/auth/login").json(account).ok();
    assert_eq!((&login["user"]["uid"], &login["user"]["role"]), (&json!("bob"), &json!("shadow")));
    assert_eq!(login["user"]["shadow_session"]["actor_uid"], "alice");
    assert_eq!(login["user"].get("passhash"), None);
    assert_eq!(owner(&login["token"]), "alice");
    assert!(may(&login, "filemanager") && !may(&login, "settings"), "{login}");

    let renewed = server.post("alice", "auth/jwtAuth", json!({}), 200);
    assert_eq!((&renewed["user"]["uid"], owner(&renewed["token"])), (&json!("bob"), json!("alice")));
    assert_eq!(server.library("alice"), [server.files["bob"].clone()]);
    assert_eq!((server.play("alice", "bob"), server.play("alice", "alice")), (206, 404));
}

#[test]
fn what_is_added_and_changed_is_the_targets() {
    let server = server();
    let bobs = &server.files["bob"];
    server.assign("full");
    let has = |user: &str, playlist: &Value| {
        let playlists = server.post(user, "getPlaylists", json!({}), 200);
        list(&playlists["playlists"]).iter().any(|other| other["id"] == *playlist)
    };

    let made = server.post("alice", "createPlaylist", json!({"playlistName": "From Alice", "uids": [bobs]}), 200);
    let playlist = &made["new_playlist"];
    assert_eq!(playlist["user_uid"], "bob");
    assert!(has("bob", &playlist["id"]));

    server.post("alice", "updateFile", json!({"uid": bobs, "change_obj": {"favorite": true}}), 200);
    assert_eq!(server.post("bob", "getFile", json!({"uid": bobs}), 200)["file"]["favorite"], true);

    let link = json!({"url": "https://example.com/new-media", "type": "video"});
    let queued = server.post("alice", "downloadFile", link, 200)["download"].take();
    assert_eq!(queued["user_uid"], "bob");
    let downloads = server.post("alice", "downloads", json!({}), 200);
    assert!(each(&downloads["downloads"], "uid").contains(&text(&queued["uid"])));

    server.end();
    assert!(!has("alice", &playlist["id"]));
}

#[test]
fn read_only_access_changes_nothing_on_any_route() {
    let server = server();
    server.assign("read_only");
    let renewed = server.post("alice", "auth/jwtAuth", json!({}), 200);
    assert_eq!(renewed["user"]["shadow_session"]["access"], "read_only");

    for route in ["getSubscriptions", "getAllFiles", "getPlaylists"] {
        server.post("alice", route, json!({}), 200);
    }
    server.app.call("HEAD", "/api/getMp4s").jwt(&server.tokens["alice"]).expect(200);
    assert_eq!(server.play("alice", "bob"), 206);

    let bobs = &server.files["bob"];
    // Some of them ask for no permission of their own.
    for route in [
        "downloadFile",
        "downloadFiles",
        "deleteFile",
        "updateFile",
        "deleteAllFiles",
        "createPlaylist",
        "updatePlaylist",
        "deletePlaylist",
        "addFileToPlaylist",
        "subscribe",
        "unsubscribe",
        "updateSubscription",
        "deleteSubscriptionFile",
        "checkSubscription",
        "incrementViewCount",
        "updateConcurrentStream",
        "deleteNotification",
        "setNotificationsToRead",
        "setLibrarySharing",
        "enableSharing",
        "createPlaybackLink",
        "retryDuplicateDownload",
        "pauseDownload",
    ] {
        server.post("alice", route, json!({"uid": bobs, "file_uid": bobs}), 403);
    }
    let spelled = server.app.post("/API/DELETEFILE/").jwt(&server.tokens["alice"]).json(json!({"uid": bobs}));
    spelled.expect(403);
    assert_eq!(server.play("bob", "bob"), 206);
}

#[test]
fn neither_an_administrators_powers_nor_the_targets_secrets_come_with_it() {
    let server = server();
    server.update(json!({"uid": "bob", "role": "admin"}), 200);
    server.assign("full");

    for route in
        ["getUsers", "getRoles", "setConfig", "runTask", "restartServer", "setLibrarySharing", "auth/changePassword"]
    {
        server.post("alice", route, json!({"user_uid": "bob", "new_password": "wrong"}), 403);
    }
    let bobs = server.post("bob", "generateAPIToken", json!({"label": "Bob private token"}), 200);
    let listed = server.post("alice", "listAPITokens", json!({}), 200);
    assert!(!each(&listed["tokens"], "id").contains(&text(&bobs["id"])));
    let config = server.get("alice", "config").ok();
    assert_eq!(config["config_file"]["YtdlMaterial"]["API"].get("telegram_bot_token"), None);
}

#[test]
fn a_permission_taken_from_the_caller_stays_taken() {
    let server = server();
    server.assign("full");
    let change = json!({"user_uid": "alice", "permission": "filemanager", "new_value": "no"});
    server.post("admin", "changeUserPermissions", change, 200);

    server.post("alice", "deleteFile", json!({"uid": server.files["bob"]}), 403);
    assert!(!may(&server.post("alice", "auth/jwtAuth", json!({}), 200), "filemanager"));
}

#[test]
fn it_goes_for_the_callers_api_tokens_too_and_ends_for_them_with_it() {
    let server = server();
    let own = |label: &str| text(&server.post("alice", "generateAPIToken", json!({"label": label}), 200)["token"]);
    let library = |token: &str| each(&server.app.get("/api/getMp4s").bearer(token).ok()["mp4s"], "uid");
    let token = own("Alice token");
    let ask = |route: &str, body: Value, status: u16| {
        server.app.post(&format!("/api/{route}")).bearer(&token).json(body).expect(status)
    };

    server.assign("read_only");
    assert_eq!(library(&token), [server.files["bob"].clone()]);
    ask("createPlaylist", json!({"playlistName": "No", "uids": []}), 403);
    ask("stopShadow", json!({}), 403);
    ask("generateAPIToken", json!({}), 403);

    server.assign("full");
    let made = ask("createPlaylist", json!({"playlistName": "Yes", "uids": [server.files["bob"]]}), 200);
    assert_eq!(made.json()["new_playlist"]["user_uid"], "bob");
    let made_meanwhile = own("Still Alice");

    server.end();
    for token in [&token, &made_meanwhile] {
        assert_eq!(library(token), [server.files["alice"].clone()]);
    }
}

#[test]
fn only_an_administrator_can_end_it_for_one_who_is_not() {
    let server = server();
    server.assign("read_only");
    server.post("alice", "stopShadow", json!({"uid": "bob"}), 403);
    let shadowed = server.post("alice", "auth/jwtAuth", json!({}), 200);
    assert_eq!(shadowed["user"]["uid"], "bob");
    assert_eq!(shadowed["user"]["shadow_session"]["can_stop"], false);

    server.end();
    let restored = server.post("alice", "auth/jwtAuth", json!({}), 200);
    let user = &restored["user"];
    assert_eq!((&user["uid"], &user["role"], &user["shadow"]), (&json!("alice"), &json!("user"), &Value::Null));
    assert!(may(&restored, "filemanager"));
    assert_eq!(server.library("alice"), [server.files["alice"].clone()]);
}

#[test]
fn an_administrator_has_no_powers_meanwhile_and_has_them_back_after() {
    let server = server();
    server.update(json!({"uid": "admin", "shadow": {"target_uid": "bob", "access": "read_only"}}), 200);

    server.post("admin", "getUsers", json!({}), 403);
    let shadowed = server.post("admin", "auth/jwtAuth", json!({}), 200);
    assert_eq!(shadowed["user"]["shadow_session"]["can_stop"], true);
    let config = server.get("admin", "config").ok();
    assert_eq!(config["config_file"]["YtdlMaterial"]["API"].get("telegram_bot_token"), None);

    let session = server.post("admin", "stopShadow", json!({}), 200);
    assert_eq!((&session["user"]["uid"], &session["user"]["role"]), (&json!("admin"), &json!("admin")));
    server.post("admin", "getUsers", json!({}), 200);
}

#[test]
fn deleting_in_full_access_deletes_the_targets_media_and_not_the_callers() {
    let server = server();
    server.assign("full");
    server.post("alice", "deleteFile", json!({"uid": server.files["bob"]}), 200);
    assert!(server.library("bob").is_empty());
    server.end();
    assert_eq!(server.play("alice", "alice"), 206);
}

#[test]
fn it_ends_with_the_targets_account_and_is_not_inherited_by_a_new_one() {
    let server = server();
    server.assign("full");
    server.post("admin", "deleteUser", json!({"uid": "bob"}), 200);
    assert_eq!(server.user("alice")["shadow"], Value::Null);

    server.app.register("bob");
    let session = server.post("alice", "auth/jwtAuth", json!({}), 200);
    assert_eq!((&session["user"]["uid"], session["user"].get("shadow_session")), (&json!("alice"), None));
    assert_eq!(server.library("alice"), [server.files["alice"].clone()]);
}

#[test]
fn nothing_is_open_while_the_target_is_gone() {
    let server = server();
    server.assign("full");
    let token = server.tokens["alice"].clone();

    // Deleting the account would have ended it, so the record is taken away while it is stopped.
    let (_, root) = server.app.stop();
    let mut database = root.read_json("appdata/local_db.json");
    database["users"].as_array_mut().unwrap().retain(|user| user["uid"] != "bob");
    root.write_json("appdata/local_db.json", &database);
    let app = App::start_in(root, &[("ytdl_multi_user_mode", "true")]).unwrap();

    let session = app.post("/api/auth/jwtAuth").jwt(&token).json(json!({})).ok();
    let shadow = &session["user"]["shadow_session"];
    assert_eq!((&shadow["unavailable"], &shadow["can_stop"]), (&json!(true), &json!(false)), "{session}");
    assert_eq!(session["permissions"], json!([]));
    for call in [app.get("/api/getMp4s"), app.post("/api/deleteFile").json(json!({}))] {
        let refused = call.jwt(&token).expect(403).json();
        assert!(text(&refused["error"]).contains("shadow target is unavailable"), "{refused}");
    }
    // Other than what is the caller's own.
    app.post("/api/listAPITokens").jwt(&token).json(json!({})).expect(200);
}

#[test]
fn it_is_kept_when_signing_in_by_header_brings_the_role_up_to_date() {
    let app = App::with(&[
        ("ytdl_multi_user_mode", "true"),
        ("ytdl_header_auth_enabled", "true"),
        ("ytdl_header_auth_trusted_proxies", "127.0.0.1, ::1"),
        ("ytdl_header_auth_groups_header", "Remote-Groups"),
    ]);
    let sign_in = |name: &str, groups: &str| {
        app.post("/api/auth/header/login").set("Remote-User", name).set("Remote-Groups", groups).ok()
    };
    let admin = text(&sign_in("admin", "admin")["token"]);
    sign_in("alice", "");
    sign_in("bob", "");
    let change = json!({"change_object": {"uid": "alice", "shadow": {"target_uid": "bob", "access": "read_only"}}});
    app.post("/api/updateUser").jwt(&admin).json(change).expect(200);

    let login = sign_in("alice", "admin");
    assert_eq!((&login["user"]["uid"], &login["user"]["role"]), (&json!("bob"), &json!("shadow")));
    let session = &login["user"]["shadow_session"];
    assert_eq!((&session["access"], &session["can_stop"]), (&json!("read_only"), &json!(true)));
    let token = text(&login["token"]);
    app.post("/api/getUsers").jwt(&token).json(json!({})).expect(403);

    let own = app.post("/api/stopShadow").jwt(&token).json(json!({})).ok();
    assert_eq!((&own["user"]["uid"], &own["user"]["role"]), (&json!("alice"), &json!("admin")));
    assert_eq!(sign_in("alice", "admin")["user"]["uid"], "alice");
}

#[test]
fn an_assignment_to_nobody_opens_nothing() {
    let server = server();
    server.assign("full");
    let Server { app, tokens, .. } = server;
    let mut database = app.database();
    let (_, root) = app.stop();
    let alice = database["users"].as_array_mut().unwrap().iter_mut().find(|user| user["uid"] == "alice").unwrap();
    alice["shadow"]["target_uid"] = Value::Null;
    root.write_json("appdata/local_db.json", &database);
    let app = App::start_in(root, &[("ytdl_multi_user_mode", "true")]).unwrap_or_else(|error| panic!("{error}"));
    let refused = app.get("/api/getMp4s").jwt(&tokens["alice"]).expect(403).json();
    assert!(text(&refused["error"]).starts_with("The shadow target is unavailable"), "{refused}");
}
