//! Sign-in by a header of a proxy: a server set up for it alongside OIDC or LDAP does not start at
//! all, and one set up properly signs people in, shuts the password routes, and keeps its settings
//! out of the settings page's reach.

use crate::harness::{App, Call, text};
use serde_json::{Value, json};

const HEADER_AUTH: [(&str, &str); 4] = [
    ("ytdl_multi_user_mode", "true"),
    ("ytdl_header_auth_enabled", "true"),
    ("ytdl_header_auth_trusted_proxies", "127.0.0.1, ::1"),
    ("ytdl_header_auth_groups_header", "Remote-Groups"),
];

fn sign_in<'a>(app: &'a App, name: &str, groups: &str) -> Call<'a> {
    app.post("/api/auth/header/login").set("Remote-User", name).set("Remote-Groups", groups)
}

fn token(app: &App, name: &str, groups: &str) -> String {
    text(&sign_in(app, name, groups).ok()["token"])
}

#[test]
fn it_does_not_start_alongside_another_way_to_sign_in() {
    for (other, name) in [(("ytdl_oidc_enabled", "true"), "OIDC"), (("ytdl_auth_method", "ldap"), "LDAP")] {
        let env = [&HEADER_AUTH[..], &[other]].concat();
        let error = App::try_start(&env, |_| ()).err().expect("the server started");
        assert!(error.contains("exit status: 1"), "{error}");
        assert!(error.contains("Header sign-in startup failed: "), "{error}");
        assert!(error.contains(&format!("together with {name}")), "{error}");
    }
}

#[test]
fn whoever_the_proxy_names_is_signed_in() {
    let app = App::with(&HEADER_AUTH);

    let answer = sign_in(&app, "alice", "users,admin").expect(200);
    assert_eq!(answer.header("cache-control"), "no-store");
    let alice = answer.json();
    assert_eq!(alice["user"]["uid"], "alice");
    assert_eq!(alice["user"]["role"], "admin");
    assert_eq!(alice["user"].get("passhash"), None);
    // The rest of the API accepts the session.
    let session = app.post("/api/auth/jwtAuth").jwt(&text(&alice["token"])).json(json!({})).ok();
    assert_eq!(session["user"]["uid"], "alice");
    assert_eq!(sign_in(&app, "bob", "").ok()["user"]["role"], "user");

    // A request that names nobody is refused, and so are passwords.
    app.post("/api/auth/header/login").expect(401);
    app.post("/api/auth/register").json(json!({"userid": "carol", "username": "carol", "password": "x"})).expect(403);
    app.post("/api/auth/login").json(json!({"username": "alice", "password": "x"})).expect(403);
}

#[test]
fn only_administrators_see_how_it_is_set_up() {
    let app = App::with(&HEADER_AUTH);
    let (alice, bob) = (token(&app, "alice", "admin"), token(&app, "bob", ""));

    let config = app.get("/api/config").ok();
    let public = json!({"enabled": true, "auto_register": true});
    assert_eq!(config["config_file"]["YtdlMaterial"]["Users"]["header_auth"], public);

    let status = || app.get("/api/auth/header/status");
    status().expect(401);
    status().jwt(&bob).expect(403);
    let seen = status().jwt(&alice).set("Remote-User", "alice").set("Remote-Groups", "admin").ok();
    let request = json!({"peer": "127.0.0.1", "trusted": true, "values": ["alice"], "group_values": ["admin"]});
    assert_eq!(seen["request"], request);
    assert_eq!(seen["admin_group"], "admin");
}

#[test]
fn saving_the_settings_changes_none_of_it() {
    let app = App::with(&HEADER_AUTH);
    let alice = token(&app, "alice", "admin");
    let read = || app.get("/api/config").jwt(&alice).ok()["config_file"].take();
    let save = |change: &dyn Fn(&mut Value)| {
        let mut config = read();
        change(&mut config["YtdlMaterial"]);
        app.post("/api/setConfig").jwt(&alice).json(json!({"new_config_file": config}))
    };

    save(&|root| {
        root["Users"]["header_auth"]["enabled"] = json!(false);
        root["Users"]["header_auth"]["trusted_proxies"] = json!("0.0.0.0/0");
    })
    .expect(200);
    let kept = &read()["YtdlMaterial"]["Users"]["header_auth"];
    assert_eq!(kept["enabled"], true);
    assert_eq!(kept["trusted_proxies"], "127.0.0.1, ::1");

    // Nor is anything saved that the server could not start with.
    let ldap = save(&|root| root["Users"]["auth_method"] = json!("ldap")).expect(400).json();
    assert!(text(&ldap["error"]).contains("together with LDAP"), "{ldap}");
    save(&|root| root["Users"]["oidc"]["enabled"] = json!(true)).expect(400);
    save(&|root| root["Advanced"]["multi_user_mode"] = json!(false)).expect(400);
}

#[test]
fn it_does_not_start_with_settings_that_would_let_anybody_in() {
    let refused = |changes: &[(&str, &str)]| {
        let error = App::try_start(&[&HEADER_AUTH[..], changes].concat(), |_| ()).err().expect("the server started");
        assert!(error.contains("Header sign-in startup failed: "), "{error}");
        error
    };
    for (setting, value, said) in [
        ("ytdl_multi_user_mode", "false", "needs multi-user mode"),
        ("ytdl_header_auth_trusted_proxies", "", "is empty"),
        ("ytdl_header_auth_trusted_proxies", "127.0.0.1, proxy", "CIDR ranges: proxy."),
        ("ytdl_header_auth_trusted_proxies", "10.0.0.1, 0.0.0.0/0, ::/0", "cannot contain 0.0.0.0/0, ::/0"),
        ("ytdl_header_auth_user_header", "Remote User", "is not a valid header name"),
        ("ytdl_header_auth_user_header", "Cookie", "cannot be Cookie"),
        ("ytdl_header_auth_groups_header", "X-Forwarded-For", "cannot be X-Forwarded-For"),
        ("ytdl_header_auth_groups_header", "remote-user", "that header names the user"),
    ] {
        let error = refused(&[(setting, value)]);
        assert!(error.contains(said), "{setting}={value}: {error}");
    }
    let error = refused(&[("ytdl_header_auth_groups_header", ""), ("ytdl_header_auth_allowed_groups", "family")]);
    assert!(error.contains("needs ytdl_header_auth_groups_header"), "{error}");
}

/// Refuses a sign-in and says why in the log alone.
#[track_caller]
fn refuses(app: &App, call: Call, status: u16, why: &str) {
    let logged = app.output().len();
    let answer = call.expect(status);
    assert_eq!(answer.json().get("token"), None);
    app.wait(why, || app.output()[logged..].contains(why));
    assert!(!answer.text().contains(why), "{}", answer.text());
}

#[test]
fn a_header_counts_once_and_only_from_the_proxy() {
    let app = App::with(&[&HEADER_AUTH[..], &[("ytdl_header_auth_trusted_proxies", "10.0.0.1")]].concat());
    // What the request says of where it is from is no proof.
    let call = sign_in(&app, "alice", "admin").set("X-Forwarded-For", "10.0.0.1").set("X-Real-IP", "10.0.0.1");
    refuses(&app, call, 401, "came from 127.0.0.1, which is not in");
    drop(app);

    let app = App::with(&HEADER_AUTH);
    refuses(&app, app.post("/api/auth/header/login"), 401, "did not send Remote-User");
    refuses(&app, sign_in(&app, "alice", "").set("Remote-User", "admin"), 401, "carried Remote-User more than once");
    let call = sign_in(&app, "alice", "users").set("remote-groups", "admin");
    refuses(&app, call, 401, "carried Remote-Groups more than once");
    assert_eq!(app.database()["users"], json!([]));
}

#[test]
fn only_usable_names_of_the_allowed_groups_get_an_account() {
    let allowed = [("ytdl_header_auth_allowed_groups", "family, Friends")];
    let database = json!({"users": [{"uid": "u-1", "name": "carol", "role": "user", "permissions": [],
        "permission_overrides": []}]});
    let app = App::prepared(&[&HEADER_AUTH[..], &allowed].concat(), |root| {
        root.write_json("appdata/local_db.json", &database);
    });
    app.logged("only members of 'family', 'Friends' can sign in");
    refuses(&app, sign_in(&app, "alice", "admin"), 403, "in none of ytdl_header_auth_allowed_groups");
    refuses(&app, sign_in(&app, "../alice", "family"), 403, "is not a usable user name");
    // The name is that of an account that is not the proxy's.
    refuses(&app, sign_in(&app, "carol", "family"), 403, "a different account is already named 'carol'");

    // The role follows the groups each time.
    let role = |groups: &str| sign_in(&app, "alice", groups).ok()["user"]["role"].take();
    assert_eq!([role("friends"), role("FAMILY|Admin"), role("family")], ["user", "admin", "user"]);
    app.logged("made 'alice' an administrator");
    assert_eq!(app.database()["users"].as_array().unwrap().len(), 2);
}

#[test]
fn accounts_can_be_left_to_an_administrator_to_make() {
    let settings = [("ytdl_header_auth_auto_register", "false"), ("ytdl_header_auth_groups_header", "")];
    let app = App::with(&[&HEADER_AUTH[..], &settings].concat());
    app.logged("nobody who signs in through the proxy will be an administrator");
    refuses(&app, sign_in(&app, "alice", "admin"), 403, "there is no account 'alice'");
}
