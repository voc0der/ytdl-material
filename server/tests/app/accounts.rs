//! Accounts on a server with several users: passwords, sessions, API tokens, and every guard in
//! between. Everything under /api/auth but jwtAuth and adminExists shares one allowance of 25
//! requests in 15 minutes, so the tests have a server each.

use crate::harness::{Answer, App, Call, Sample, each, list, sorted, text};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};
use std::collections::HashMap;

struct Server {
    app: App,
    tokens: HashMap<&'static str, String>,
}

fn server() -> Server {
    let app = App::with(&[("ytdl_multi_user_mode", "true")]);
    let tokens = ["admin", "alice", "bob"].map(|name| (name, app.join(name))).into();
    Server { app, tokens }
}

impl Server {
    #[track_caller]
    fn post(&self, user: &str, route: &str, body: Value, status: u16) -> Answer {
        self.app.post(route).jwt(&self.tokens[user]).json(body).expect(status)
    }

    fn get(&self, user: &str, route: &str) -> Call<'_> {
        self.app.get(route).jwt(&self.tokens[user])
    }

    fn sign_in(&self, name: &str, password: &str) -> Call<'_> {
        self.app.post("/api/auth/login").json(json!({"username": name, "password": password}))
    }
}

#[test]
fn a_new_server_has_no_administrator_and_turns_strangers_away() {
    let app = App::with(&[("ytdl_multi_user_mode", "true")]);
    assert_eq!(app.post("/api/auth/adminExists").json(json!({})).ok(), json!({"exists": false}));

    app.get("/api/getMp4s").expect(401);
    app.post("/api/getAllFiles").json(json!({})).expect(401);
    // Before any of it is kept.
    let before = app.root.list("appdata");
    app.post("/api/uploadCookies").upload("cookies", "cookies.txt", b"cookies", &[]).expect(401);
    assert_eq!(app.root.list("appdata"), before);

    let shown = app.get("/api/config").ok();
    assert_eq!((&shown["success"], shown.get("server_runtime")), (&json!(true), Some(&Value::Null)));
    let config = &shown["config_file"]["YtdlMaterial"];
    for secret in ["telegram_bot_token", "youtube_API_key"] {
        assert_eq!(config["API"].get(secret), None);
    }
    assert_eq!(config["Advanced"]["multi_user_mode"], true);
}

#[test]
fn accounts_are_registered_once_with_a_password_and_a_plain_uid() {
    let app = App::with(&[("ytdl_multi_user_mode", "true")]);
    let register = |uid: &str, name: &str, password: &str| {
        app.post("/api/auth/register").json(json!({"userid": uid, "username": name, "password": password}))
    };
    for uid in ["admin", "alice"] {
        let made = register(uid, uid, "password").ok();
        assert_eq!((&made["user"]["uid"], made["user"].get("passhash")), (&json!(uid), None));
    }
    assert_eq!(app.post("/api/auth/adminExists").json(json!({})).ok(), json!({"exists": true}));

    register("alice", "alice", "again").expect(409);
    register("carol", "carol", "").expect(409);
    register("../carol", "carol", "x").expect(409);
}

#[test]
fn signing_in_gives_a_session_with_the_accounts_permissions() {
    let server = server();
    server.sign_in("alice", "not-the-password").expect(401);
    server.sign_in("nobody", "anything").expect(401);

    for (name, role) in [("admin", "admin"), ("alice", "user")] {
        let login = server.sign_in(name, &format!("{name}-password")).ok();
        assert_eq!((&login["user"]["uid"], login["user"].get("passhash")), (&json!(name), None));
        assert!(login["permissions"].is_array() && login["available_permissions"].is_array());
        let renewed = server.app.post("/api/auth/jwtAuth").jwt(&text(&login["token"])).json(json!({})).ok();
        assert_eq!((&renewed["user"]["uid"], &renewed["user"]["role"]), (&json!(name), &json!(role)));
        assert!(renewed["token"].is_string());
    }

    let alice = server.get("alice", "/api/config").ok();
    assert_ne!(alice["server_runtime"], Value::Null);
    assert_eq!(alice["config_file"]["YtdlMaterial"]["API"].get("telegram_bot_token"), None);
    let admin = server.get("admin", "/api/config").ok();
    assert_eq!(admin["config_file"]["YtdlMaterial"]["API"]["telegram_bot_token"], "");
}

#[test]
fn a_session_is_not_taken_from_a_forged_token() {
    let server = server();
    let parts: Vec<_> = server.tokens["alice"].split('.').collect();
    let [header, claims, signature] = parts[..] else { panic!("not a token") };
    let forged = URL_SAFE_NO_PAD.encode(json!({"user": "admin"}).to_string());
    let unsigned = URL_SAFE_NO_PAD.encode(json!({"alg": "none", "typ": "JWT"}).to_string());

    for token in [
        "not-a-token".into(),
        format!("{header}.{forged}.{signature}"),
        format!("{header}.{claims}.{}xx", &signature[..signature.len() - 2]),
        format!("{unsigned}.{forged}."),
    ] {
        server.app.post("/api/auth/jwtAuth").jwt(&token).json(json!({})).expect(401);
        server.app.get("/api/getMp4s").jwt(&token).expect(401);
    }
}

#[test]
fn only_the_administrator_manages_accounts() {
    let server = server();
    server.post("alice", "/api/getUsers", json!({}), 403);
    let upload = server.app.post("/api/uploadCookies").jwt(&server.tokens["alice"]);
    upload.upload("cookies", "cookies.txt", b"cookies", &[]).expect(403);

    let users = server.post("admin", "/api/getUsers", json!({}), 200).json();
    assert_eq!(sorted(each(&users["users"], "uid")), ["admin", "alice", "bob"]);
    assert!(list(&users["users"]).iter().all(|user| user.get("passhash").is_none()));
    let roles = server.post("admin", "/api/getRoles", json!({}), 200).json();
    assert_eq!(sorted(each(&roles["roles"], "key")), ["admin", "user"]);

    // The name is what somebody signs in with.
    server.post("admin", "/api/updateUser", json!({"change_object": {"uid": "bob", "name": "Robert"}}), 200);
    let users = server.post("admin", "/api/getUsers", json!({}), 200).json();
    assert_eq!(sorted(each(&users["users"], "name")), ["Robert", "admin", "alice"]);
    server.sign_in("Robert", "bob-password").expect(200);
    server.sign_in("bob", "bob-password").expect(401);
}

#[test]
fn a_permission_can_be_given_to_one_user_or_taken_from_a_role() {
    let server = server();
    let one = |value: &str| {
        let change = json!({"user_uid": "bob", "permission": "downloads_manager", "new_value": value});
        assert_eq!(server.post("admin", "/api/changeUserPermissions", change, 200).json()["success"], true);
    };
    server.post("bob", "/api/downloads", json!({}), 403);
    one("yes");
    server.post("bob", "/api/downloads", json!({}), 200);
    one("no");
    server.post("bob", "/api/downloads", json!({}), 403);
    server.post("admin", "/api/changeUserPermissions", json!({"user_uid": "bob"}), 400);

    let role = |value: &str| {
        let change = json!({"role": "user", "permission": "filemanager", "new_value": value});
        server.post("admin", "/api/changeRolePermissions", change, 200);
    };
    role("no");
    server.post("alice", "/api/getDuplicateSummary", json!({}), 403);
    role("yes");
    server.post("alice", "/api/getDuplicateSummary", json!({}), 200);
    server.post("admin", "/api/changeRolePermissions", json!({"role": "user"}), 400);
}

/// A server where alice has one video.
fn with_a_video() -> (Server, String, String) {
    let server = server();
    let info = json!({"id": "alice-clip", "title": "A clip", "webpage_url": "https://example.com/a"});
    server.app.root.add_sample("users/alice/video", Sample::Video, "clip", info);
    server.post("admin", "/api/runTask", json!({"task_key": "missing_db_records"}), 200);
    let files = server.get("alice", "/api/getMp4s").ok();
    let file = &files["mp4s"][0];
    assert_eq!(file["user_uid"], "alice");
    let (uid, link) = (text(&file["uid"]), format!("/api/resolvePlayerLink/{}", text(&file["share_id"])));
    (server, uid, link)
}

#[test]
fn a_file_is_for_its_owner_alone() {
    let (server, uid, link) = with_a_video();
    assert_eq!(server.get("bob", "/api/getMp4s").ok()["mp4s"], json!([]));
    assert_eq!(server.post("bob", "/api/getFile", json!({"uid": uid}), 200).json(), json!({"success": false}));

    let first_byte = |call: Call, status: u16| {
        call.query("uid", &uid).set("Range", "bytes=0-0").expect(status);
    };
    first_byte(server.get("alice", "/api/stream"), 206);
    first_byte(server.get("bob", "/api/stream"), 404);
    first_byte(server.app.get("/api/stream"), 401);

    assert_eq!(server.get("alice", &link).ok(), json!({"uid": uid}));
    server.get("bob", &link).expect(404);
    server.app.get(&link).expect(401);
}

#[test]
fn a_share_link_opens_it_while_sharing_is_on_and_only_then() {
    let (server, uid, link) = with_a_video();
    let shared = json!({"uuid": "alice", "uid": uid});
    let open = |status: u16| server.app.post("/api/getFile").json(shared.clone()).expect(status);
    let count = |status: u16| {
        server.app.post("/api/incrementViewCount").json(json!({"file_uid": uid, "uuid": "alice"})).expect(status);
    };
    open(401);

    server.post("alice", "/api/enableSharing", json!({"uid": uid, "is_playlist": false}), 200);
    assert_eq!(open(200).json()["file"]["uid"], uid);
    // The short id of the player's own address opens nothing to somebody who is not signed in.
    server.app.get(&link).expect(401);
    server.app.get("/api/stream").query("uuid", "alice").query("uid", &uid).set("Range", "bytes=0-0").expect(206);
    count(200);

    server.post("alice", "/api/disableSharing", json!({"uid": uid, "is_playlist": false}), 200);
    open(401);
    count(401);
}

#[test]
fn a_library_is_open_to_other_users_once_its_owner_shares_it() {
    let (server, uid, link) = with_a_video();
    let browse = |status: u16| {
        let call = server.app.post("/api/getAllFiles").jwt(&server.tokens["bob"]).query("library", "alice");
        call.json(json!({})).expect(status)
    };
    let share = |enabled: Value, status: u16| {
        server.post("alice", "/api/setLibrarySharing", json!({"enabled": enabled}), status)
    };
    browse(403);

    share(json!("yes"), 400);
    assert_eq!(share(json!(true), 200).json(), json!({"success": true}));
    let libraries = server.post("bob", "/api/getSharedLibraries", json!({}), 200).json();
    assert!(each(&libraries["libraries"], "uid").contains(&"alice".to_owned()));
    assert_eq!(each(&browse(200).json()["files"], "uid"), std::slice::from_ref(&uid));
    assert_eq!(server.get("bob", &link).query("library", "alice").ok(), json!({"uid": uid}));

    share(json!(false), 200);
    browse(403);
    server.get("bob", &link).query("library", "alice").expect(403);
}

#[test]
fn an_api_token_stands_in_for_the_session_until_it_is_revoked() {
    let (server, ..) = with_a_video();
    let issued = server.post("alice", "/api/generateAPIToken", json!({"label": "scripts"}), 200).json();
    assert_eq!(issued["success"], true);
    let (token, id) = (text(&issued["token"]), &issued["id"]);
    let videos = |token: &str| server.app.get("/api/getMp4s").bearer(token);

    // It is shown once.
    let listed = server.post("alice", "/api/listAPITokens", json!({}), 200).json();
    let [entry] = &list(&listed["tokens"])[..] else { panic!("{listed}") };
    assert_eq!([&entry["id"], &entry["label"], &entry["type"]], [id, &json!("scripts"), &json!("api")]);
    assert_eq!((entry.get("token"), entry.get("hash")), (None, None));

    assert_eq!(list(&videos(&token).ok()["mp4s"]).len(), 1);
    videos("ytdl_not-a-real-token").expect(401);
    // It cannot manage tokens itself.
    for route in ["/api/generateAPIToken", "/api/listAPITokens"] {
        server.app.post(route).bearer(&token).json(json!({"label": "another"})).expect(403);
    }

    let revoked = server.post("alice", "/api/revokeAPIToken", json!({"token_id": id}), 200);
    assert_eq!(revoked.json(), json!({"success": true}));
    videos(&token).expect(401);
}

#[test]
fn a_token_for_the_feed_opens_nothing_else() {
    let server = server();
    let issued = server.post("alice", "/api/generateAPIToken", json!({"label": "reader", "type": "rss"}), 200).json();
    let token = text(&issued["token"]);
    server.app.get("/api/getMp4s").bearer(&token).expect(401);
    // Past the check of the token, to the feed itself, which is switched off.
    server.app.get("/api/rss").bearer(&token).expect(403);
    server.post("alice", "/api/generateAPIToken", json!({"label": "odd", "type": "admin"}), 400);
}

#[test]
fn a_new_password_ends_the_sessions_of_the_old_one() {
    let server = server();
    let change = |user: &str, body: Value, status: u16| server.post(user, "/api/auth/changePassword", body, status);
    let videos = |token: &str, status: u16| {
        server.app.get("/api/getMp4s").jwt(token).expect(status);
    };
    change("alice", json!({"new_password": "alice-new", "current_password": "wrong"}), 403);
    change("alice", json!({"new_password": ""}), 400);

    let changed = json!({"new_password": "alice-new", "current_password": "alice-password"});
    let changed = change("alice", changed, 200).json();
    assert_eq!(changed["success"], true);
    videos(&server.tokens["alice"], 401);
    // The one it was changed in carries on.
    videos(&text(&changed["token"]), 200);
    server.sign_in("alice", "alice-password").expect(401);
    server.sign_in("alice", "alice-new").expect(200);

    // Somebody else's is only for the administrator to reset.
    let reset = json!({"user_uid": "alice", "new_password": "taken-over"});
    change("bob", reset.clone(), 403);
    assert_eq!(change("admin", reset, 200).json(), json!({"success": true}));
    videos(&text(&changed["token"]), 401);
    server.sign_in("alice", "taken-over").expect(200);
}

#[test]
fn with_registration_closed_only_the_administrator_adds_accounts() {
    let server = server();
    let mut config = server.get("admin", "/api/config").ok()["config_file"].take();
    config["YtdlMaterial"]["Users"]["allow_registration"] = false.into();
    server.post("admin", "/api/setConfig", json!({"new_config_file": config}), 200);

    let carol = json!({"userid": "carol", "username": "carol", "password": "carol-password"});
    server.app.post("/api/auth/register").json(carol.clone()).expect(409);
    server.post("alice", "/api/auth/register", carol.clone(), 409);
    assert_eq!(server.post("admin", "/api/auth/register", carol, 200).json()["user"]["uid"], "carol");
}

#[test]
fn deleting_an_account_ends_its_sessions_and_its_tokens() {
    let server = server();
    let issued = server.post("bob", "/api/generateAPIToken", json!({"label": "bob"}), 200).json();
    let deleted = server.post("admin", "/api/deleteUser", json!({"uid": "bob"}), 200);
    assert_eq!(deleted.json(), json!({"success": true}));

    server.get("bob", "/api/getMp4s").expect(401);
    server.app.get("/api/getMp4s").bearer(&text(&issued["token"])).expect(401);
    server.sign_in("bob", "bob-password").expect(401);
}

#[test]
fn guessing_a_password_is_stopped_while_open_sessions_go_on() {
    let server = server();
    // Setting the server up took six of the 25.
    for _ in 6..25 {
        server.sign_in("alice", "guessing").expect(401);
    }
    let refused = server.sign_in("alice", "alice-password").expect(429);
    let error = "Too many authentication requests. Please wait and try again.";
    assert_eq!(refused.json(), json!({"success": false, "error": error}));
    assert_eq!(refused.header("ratelimit-limit"), "25");

    server.app.post("/api/auth/adminExists").json(json!({})).expect(200);
    server.post("alice", "/api/auth/jwtAuth", json!({}), 200);
}
