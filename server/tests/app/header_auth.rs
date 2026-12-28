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
