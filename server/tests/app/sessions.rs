//! How long a session lasts and what ends it sooner: a new password, an administrator's reset, a
//! deleted account, and the limit on guessing the current password.
//!
//! Every request comes from an address of its own, which the server takes from `X-Forwarded-For`.
//! That keeps the limit of each address out of the way, and shows that the one on wrong current
//! passwords holds across addresses.

use crate::harness::{App, Call, text};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};
use std::sync::atomic::{AtomicU32, Ordering};
use std::thread::sleep;
use std::time::{Duration, SystemTime};

struct Server {
    app: App,
    requests: AtomicU32,
}

impl Server {
    fn start(accounts: &[&str], more: &[(&str, &str)]) -> Self {
        let env = [&[("ytdl_multi_user_mode", "true"), ("ytdl_trust_proxy", "loopback")], more].concat();
        let server = Self { app: App::with(&env), requests: AtomicU32::new(0) };
        for name in accounts {
            let account = json!({"userid": name, "username": name, "password": format!("{name}-password")});
            server.post("/api/auth/register", None, account).expect(200);
        }
        server
    }

    fn sent_elsewhere<'a>(&self, call: Call<'a>, token: Option<&str>) -> Call<'a> {
        let request = self.requests.fetch_add(1, Ordering::Relaxed);
        let call = call.set("X-Forwarded-For", &format!("198.51.{}.{}", request / 250, request % 250 + 1));
        token.into_iter().fold(call, |call, token| call.jwt(token))
    }

    fn post(&self, route: &str, token: Option<&str>, body: Value) -> Call<'_> {
        self.sent_elsewhere(self.app.post(route), token).json(body)
    }

    fn sign_in(&self, name: &str, password: &str) -> Call<'_> {
        self.post("/api/auth/login", None, json!({"username": name, "password": password}))
    }

    fn login(&self, name: &str, password: &str) -> String {
        text(&self.sign_in(name, password).ok()["token"])
    }

    fn change(&self, token: &str, new: &str, current: &str) -> Call<'_> {
        self.post("/api/auth/changePassword", Some(token), json!({"new_password": new, "current_password": current}))
    }

    /// The status of a request that needs a session.
    fn library(&self, token: &str) -> u16 {
        self.sent_elsewhere(self.app.get("/api/getMp4s"), Some(token)).send().status
    }

    /// What is logged as an answer goes out gets here a moment after it.
    fn logged(&self, line: &str) {
        let line = regex::Regex::new(line).unwrap();
        self.app.wait(line.as_str(), || line.is_match(&self.app.output()));
    }
}

fn decode(token: &str) -> Value {
    let part = token.trim_start_matches("JWT ").split('.').nth(1).unwrap();
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(part).unwrap()).unwrap()
}

#[test]
fn a_new_password_ends_the_accounts_other_sessions() {
    let server = Server::start(&["admin", "alice"], &[]);
    let here = server.login("alice", "alice-password");
    let elsewhere = server.login("alice", "alice-password");

    let kept = text(&server.change(&here, "alice-new", "alice-password").ok()["token"]);

    assert_eq!((server.library(&here), server.library(&elsewhere), server.library(&kept)), (401, 401, 200));
    // It is no reason for this session to last any longer than it would have.
    assert_eq!(decode(&kept)["exp"], decode(&here)["exp"]);

    // An administrator has to prove their own current password too.
    let admin = server.login("admin", "admin-password");
    server.post("/api/auth/changePassword", Some(&admin), json!({"new_password": "admin-new"})).expect(403);
    server.change(&admin, "admin-new", "not-it").expect(403);
    server.sign_in("admin", "admin-new").expect(401);
    let admin = text(&server.change(&admin, "admin-new", "admin-password").ok()["token"]);
    assert_eq!(server.library(&admin), 200);
    let admin = server.login("admin", "admin-new");

    // Setting someone else's ends all of their sessions, and gives the administrator nothing.
    let alice = server.login("alice", "alice-new");
    let reset = json!({"user_uid": "alice", "new_password": "alice-reset"});
    assert_eq!(server.post("/api/auth/changePassword", Some(&admin), reset).ok(), json!({"success": true}));
    assert_eq!(server.library(&alice), 401);
    server.login("alice", "alice-reset");
}

#[test]
fn guessing_at_the_current_password_stops_after_five_wrong_ones() {
    let server = Server::start(&["admin", "bob", "carol", "dave"], &[]);
    let (bob, other) = (server.login("bob", "bob-password"), server.login("bob", "bob-password"));
    for guess in 0..5 {
        server.change(&bob, "bob-new", &format!("guess-{guess}")).expect(403);
    }
    // After those even the right one waits, from another session as well.
    for session in [&bob, &other] {
        let refused = server.change(session, "bob-new", "bob-password").expect(429);
        let error = "Too many wrong current passwords. Please wait and try again.";
        assert_eq!(refused.json(), json!({"success": false, "error": error}));
        assert!(refused.header("retry-after").parse::<u32>().unwrap() > 0);
    }
    server.login("bob", "bob-password");
    server.logged(r#"Wrong current password given to change the password of "bob" from 198\.51\.\d+\.\d+\."#);
    server.logged(
        r#"Refused to change the password of "bob" from 198\.51\.\d+\.\d+: too many wrong current passwords\."#,
    );

    // Nobody else's account is held up, and an administrator can still set bob's.
    let carol = server.login("carol", "carol-password");
    server.change(&carol, "carol-new", "carol-password").expect(200);
    let admin = server.login("admin", "admin-password");
    let reset = json!({"user_uid": "bob", "new_password": "bob-reset"});
    server.post("/api/auth/changePassword", Some(&admin), reset).expect(200);
    server.login("bob", "bob-reset");

    // The wrong ones are forgotten once the right one is given.
    let dave = server.login("dave", "dave-password");
    for _ in 0..4 {
        server.change(&dave, "dave-new", "not-it").expect(403);
    }
    let dave = text(&server.change(&dave, "dave-new", "dave-password").ok()["token"]);
    for _ in 0..5 {
        server.change(&dave, "dave-newer", "not-it").expect(403);
    }
    server.change(&dave, "dave-newer", "dave-new").expect(429);
}

#[test]
fn a_failed_sign_in_is_logged_with_its_name_and_address() {
    let server = Server::start(&["alice"], &[]);
    let fail = |name: &str, address: &str| {
        let body = json!({"username": name, "password": "not-it"});
        server.app.post("/api/auth/login").set("X-Forwarded-For", address).json(body).expect(401);
    };

    fail("alice", "203.0.113.7");
    server.logged(r#"Failed password sign-in for "alice" from 203\.0\.113\.7\."#);

    // A name is quoted, so a line break in it cannot start a line of its own.
    fail("mallory\nForged entry", "203.0.113.8");
    server.logged(r#"Failed password sign-in for "mallory\\nForged entry" from 203\.0\.113\.8\."#);
    server.logged(r#"User "mallory\\nForged entry" not found"#);
    assert!(!server.app.output().contains("\nForged entry"));
}

#[test]
fn a_deleted_accounts_sessions_do_not_open_a_new_one_with_its_uid() {
    let server = Server::start(&["admin", "carol"], &[]);
    let old = server.login("carol", "carol-password");
    let admin = server.login("admin", "admin-password");

    server.post("/api/deleteUser", Some(&admin), json!({"uid": "carol"})).expect(200);
    let account = json!({"userid": "carol", "username": "carol", "password": "somebody-else"});
    server.post("/api/auth/register", Some(&admin), account).expect(200);

    assert_eq!(server.library(&old), 401);
    server.post("/api/auth/jwtAuth", Some(&old), json!({})).expect(401);
}

#[test]
fn renewing_a_session_does_not_make_it_last_longer() {
    let server = Server::start(&["alice"], &[("ytdl_jwt_expiration", "4")]);
    let renew = |token: &str| server.post("/api/auth/jwtAuth", Some(token), json!({}));
    let token = server.login("alice", "alice-password");
    let renewed = text(&renew(&token).ok()["token"]);
    let again = text(&renew(&renewed).ok()["token"]);

    let claims = decode(&token);
    let (start, end) = (claims["auth_time"].as_u64().unwrap(), claims["exp"].as_u64().unwrap());
    assert_eq!(end, start + 4);
    for later in [&renewed, &again] {
        assert_eq!((&decode(later)["auth_time"], &decode(later)["exp"]), (&json!(start), &json!(end)));
    }

    let ends = SystemTime::UNIX_EPOCH + Duration::from_secs(end);
    sleep(ends.duration_since(SystemTime::now()).unwrap_or_default() + Duration::from_millis(200));
    for ended in [&token, &renewed, &again] {
        assert_eq!(server.library(ended), 401);
        renew(ended).expect(401);
    }
}

#[test]
fn a_session_lasts_as_long_as_is_set_at_the_time() {
    let server = Server::start(&["admin", "alice"], &[("ytdl_jwt_expiration", "soon")]);
    let (admin, alice) = (server.login("admin", "admin-password"), server.login("alice", "alice-password"));
    server.logged("JWT expiration value improperly set to soon, auto setting to 1 day.");
    assert_eq!(server.app.output().matches("JWT expiration value").count(), 1);
    let claims = decode(&alice);
    assert_eq!(claims["exp"].as_u64().unwrap(), claims["auth_time"].as_u64().unwrap() + 86_400);
    assert_eq!(server.library(&alice), 200);

    // A shorter time counts for sessions that were begun before it, too.
    let config = server.sent_elsewhere(server.app.get("/api/config"), Some(&admin)).ok()["config_file"].take();
    let mut shorter = config;
    shorter["YtdlMaterial"]["Advanced"]["jwt_expiration"] = json!(1);
    server.post("/api/setConfig", Some(&admin), json!({"new_config_file": shorter})).expect(200);
    sleep(Duration::from_millis(2100));
    assert_eq!(server.library(&alice), 401);
}

/// An account that a directory or provider signs in has no password here to change.
#[test]
fn an_account_without_a_password_cannot_give_its_current_one() {
    let env = [("ytdl_multi_user_mode", "true")];
    let app = App::with(&env);
    app.register("alice");
    let session = app.login("alice");
    let mut database = app.database();
    let (_, root) = app.stop();
    database["users"][0]["passhash"] = Value::Null;
    root.write_json("appdata/local_db.json", &database);
    let app = App::start_in(root, &env).unwrap_or_else(|error| panic!("{error}"));
    let change = json!({"new_password": "new", "current_password": "alice-password"});
    app.post("/api/auth/changePassword").jwt(&session).json(change).expect(403);
}
