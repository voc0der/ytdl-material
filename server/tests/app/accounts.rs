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

#[test]
fn a_change_to_an_account_that_makes_no_sense_is_refused() {
    let server = server();
    let register = |uid: &str, name: &str| {
        let account = json!({"userid": uid, "username": name, "password": "password"});
        server.post("admin", "/api/auth/register", account, 409);
    };
    register("carol", "alice");
    server.app.logged("User name is already taken!");
    register("carol", "");
    server.app.logged("Username or userid is invalid.");

    let update = |change: Value| {
        text(&server.post("admin", "/api/updateUser", json!({"change_object": change}), 400).json()["error"])
    };
    assert_eq!(update(json!({"uid": "nobody", "name": "Nobody"})), "The account does not exist.");
    for role in [json!("owner"), json!(1)] {
        assert_eq!(update(json!({"uid": "bob", "role": role})), "Unknown role.");
    }
    for uid in ["../bob", "nobody"] {
        assert_eq!(server.post("admin", "/api/deleteUser", json!({"uid": uid}), 200).json()["success"], false);
    }
    let users = server.post("admin", "/api/getUsers", json!({}), 200).json();
    assert_eq!(sorted(each(&users["users"], "uid")), ["admin", "alice", "bob"]);
}

#[test]
fn an_accounts_media_goes_with_it_when_it_is_in_the_folder_of_the_server() {
    let env = [("ytdl_multi_user_mode", "true"), ("ytdl_users_base_path", "users/")];
    let app = App::prepared(&env, |root| {
        root.write("users/alice/video/clip.mp4", "hers");
        root.write("users/bob/video/clip.mp4", "his");
    });
    let admin = app.join("admin");
    for name in ["alice", "bob"] {
        app.register(name);
    }
    let deleted = app.post("/api/deleteUser").jwt(&admin).json(json!({"uid": "alice"})).ok();
    assert_eq!(deleted, json!({"success": true}));
    assert_eq!(app.root.list("users"), ["bob"]);
    // Nothing of it need be there.
    std::fs::remove_dir_all(app.root.at("users/bob")).unwrap();
    app.post("/api/deleteUser").jwt(&admin).json(json!({"uid": "bob"})).expect(200);
}

/// Changes the database of a server while it is stopped, as an older version may have left it.
fn with_database(app: App, env: &[(&str, &str)], change: impl FnOnce(&mut Value)) -> App {
    let mut database = app.database();
    let (_, root) = app.stop();
    change(&mut database);
    root.write_json("appdata/local_db.json", &database);
    App::start_in(root, env).unwrap_or_else(|error| panic!("{error}"))
}

fn named<'a>(records: &'a mut Value, field: &str, value: &str) -> &'a mut Value {
    records.as_array_mut().unwrap().iter_mut().find(|record| record[field] == value).unwrap()
}

#[test]
fn an_account_whose_role_is_missing_may_do_nothing() {
    let env = [("ytdl_multi_user_mode", "true")];
    let app = App::with(&env);
    for name in ["admin", "alice", "bob"] {
        app.register(name);
    }
    let app = with_database(app, &env, |database| {
        let alice = named(&mut database["users"], "uid", "alice");
        alice["role"] = json!("gone");
        alice["permissions"] = json!(["filemanager"]);
        alice["permission_overrides"] = json!(["filemanager"]);
        // Accounts from an early version have none, and neither has a session in it.
        let bob = named(&mut database["users"], "uid", "bob").as_object_mut().unwrap();
        bob.remove("role");
        bob.remove("session_epoch");
    });
    for (name, said) in [("alice", "Role gone does not exist!"), ("bob", "user bob has no role.")] {
        let session = app.login(name);
        app.post("/api/deleteFile").jwt(&session).json(json!({"uid": "a"})).expect(403);
        app.logged(said);
        app.logged(&format!("Refusing every permission for {name}"));
    }
}

#[test]
fn a_token_opens_nothing_once_its_account_or_kind_is_gone() {
    let env = [("ytdl_multi_user_mode", "true")];
    let app = App::with(&env);
    let alice = app.join("alice");
    let issue = |label: &str| app.post("/api/generateAPIToken").jwt(&alice).json(json!({"label": label}));
    let mut tokens = Vec::new();
    for number in 1..=10 {
        let made = issue(&format!("Token {number}")).ok();
        tokens.push((text(&made["id"]), text(&made["token"])));
    }
    let refused = issue("One more").expect(400).json();
    assert_eq!(refused["error"], "You already have 10 tokens. Revoke one first.");
    let listed = app.post("/api/listAPITokens").jwt(&alice).json(json!({})).ok();
    assert_eq!(sorted(each(&listed["tokens"], "id")), sorted(tokens.iter().map(|(id, _)| id.clone()).collect()));
    let revoke = |id: &str| app.post("/api/revokeAPIToken").jwt(&alice).json(json!({"token_id": id})).ok();
    assert_eq!([revoke("other"), revoke(&tokens[9].0)], [json!({"success": false}), json!({"success": true})]);

    let app = with_database(app, &env, |database| {
        let records = &mut database["api_tokens"];
        named(records, "id", &tokens[0].0)["type"] = json!("of a later version");
        named(records, "id", &tokens[1].0)["user_uid"] = json!("nobody");
        named(records, "id", &tokens[2].0)["type"] = Value::Null;
    });
    let status = |at: usize| app.get("/api/getMp4s").bearer(&tokens[at].1).send().status;
    assert_eq!([status(0), status(1), status(2), status(9)], [401, 401, 200, 401]);
    // One without an account is not kept.
    let known = each(&app.database()["api_tokens"], "id");
    assert!(known.contains(&tokens[0].0) && !known.contains(&tokens[1].0), "{known:?}");
}

#[test]
fn a_library_is_named_by_an_account() {
    let app = App::with(&[("ytdl_multi_user_mode", "true"), ("ytdl_admin_api_key", "the-key")]);
    // The key is no account whose library could be shared.
    app.post("/api/setLibrarySharing").bearer("the key").json(json!({"enabled": true})).expect(401);
    let alice = app.join("alice");
    let ask = |library: &str| app.post("/api/getAllFiles").query("library", library).json(json!({}));
    ask("").jwt(&alice).expect(200);
    ask("bob").jwt(&alice).expect(403);
    ask("alice").jwt(&alice).expect(200);
    ask("alice").query("library", "bob").jwt(&alice).expect(400);
    // The key opens those of accounts that there are.
    let videos = |library: &str| app.get("/api/getMp4s").query("library", library).bearer("the-key").send().status;
    assert_eq!([videos("alice"), videos("nobody"), videos("../alice")], [200, 400, 400]);
}

#[test]
fn a_token_works_while_the_database_cannot_be_written() {
    let app = App::with(&[("ytdl_multi_user_mode", "true")]);
    let alice = app.join("alice");
    let token = text(&app.post("/api/generateAPIToken").jwt(&alice).json(json!({"label": "a"})).ok()["token"]);
    app.break_database();
    app.get("/api/getMp4s").bearer(&token).expect(200);
    app.logged("Could not record last use of API token");
    app.repair_database();
}

#[test]
fn what_is_for_several_users_does_nothing_for_one() {
    let app = App::start();
    let refused = app.post("/api/revokeAPIToken").json(json!({"token_id": "a"})).expect(400).json();
    assert!(text(&refused["error"]).contains("multi-user mode"));
    assert_eq!(app.post("/api/getSharedLibraries").json(json!({})).ok(), json!({"libraries": []}));
    app.post("/api/setLibrarySharing").json(json!({"enabled": true})).expect(400);
    let header = app.post("/api/auth/header/login").json(json!({})).expect(404).json();
    assert_eq!(header["error"], "Header sign-in is disabled.");
    // The administrator can be given a password before there are to be more accounts.
    let password = json!({"user_uid": "admin", "new_password": "new"});
    assert_eq!(app.post("/api/auth/changePassword").json(password).ok(), json!({"success": true}));
}
