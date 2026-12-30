//! Signing in at an OpenID Connect provider, with a stand-in for one.

use crate::harness::{Answer, App, Folder, Sample, each, merge, sorted, text};
use crate::service::{Asked, Authority, Reply, Service, json};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;

const CLIENT: &str = "media";
const HANDOFF: &str = "kept-by-the-login-page";

fn token(claims: &Value) -> String {
    let part = |value: &Value| URL_SAFE_NO_PAD.encode(value.to_string());
    format!("{}.{}.c2ln", part(&json!({"alg": "RS256"})), part(claims))
}

/// What the provider says of whoever signs in.
#[derive(Default)]
struct Says {
    metadata: Value,
    /// In place of its usual answer to a code.
    refusal: Option<Reply>,
    claims: Value,
    userinfo: Option<Reply>,
}

struct Provider {
    service: Service,
    says: Arc<Mutex<Says>>,
    authority: Authority,
}

impl Provider {
    fn start() -> Self {
        let says = Arc::new(Mutex::new(Says { metadata: json!({}), ..Says::default() }));
        let authority = Authority::new();
        let kept = says.clone();
        let service = Service::secure(&authority, &["localhost"], move |asked| answer(asked, &kept.lock().unwrap()));
        Self { service, says, authority }
    }

    fn try_app(&self, env: &[(&str, &str)], prepare: impl FnOnce(&Folder)) -> Result<App, String> {
        let certificate = self.service.certificate();
        let mut all = vec![
            ("NODE_EXTRA_CA_CERTS", certificate.as_str()),
            ("ytdl_multi_user_mode", "true"),
            ("ytdl_url", "http://media.example"),
            ("ytdl_oidc_enabled", "true"),
            ("ytdl_oidc_issuer_url", &self.service.url),
            ("ytdl_oidc_client_id", CLIENT),
            ("ytdl_oidc_client_secret", "between us & them"),
            ("ytdl_oidc_redirect_uri", "http://media.example/api/auth/oidc/callback"),
        ];
        all.extend(env);
        App::try_start(&all, prepare)
    }

    fn app(&self, env: &[(&str, &str)]) -> App {
        self.try_app(env, |_| ()).unwrap_or_else(|error| panic!("{error}"))
    }

    /// Signs in as somebody, and gives what the app answers the browser that comes back.
    fn sign_in(&self, app: &App, claims: Value) -> Answer {
        let asked = begin(app);
        self.say(&asked["nonce"], claims);
        app.get("/api/auth/oidc/callback").query("code", "the code").query("state", &asked["state"]).send()
    }

    /// Has the provider say this of whoever comes with the next code.
    fn say(&self, nonce: &str, claims: Value) {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs();
        let mut all =
            json!({"iss": self.service.url, "aud": CLIENT, "sub": "1", "nonce": nonce, "iat": now, "exp": now + 60});
        merge(&mut all, claims);
        self.says.lock().unwrap().claims = all;
    }
}

fn answer(asked: &Asked, says: &Says) -> Reply {
    let at = |path: &str| format!("https://{}{path}", asked.headers["host"]);
    match asked.path.as_str() {
        "/.well-known/openid-configuration" => {
            let mut metadata = json!({
                "issuer": at(""),
                "authorization_endpoint": at("/authorize"),
                "token_endpoint": at("/token"),
                "userinfo_endpoint": at("/userinfo"),
            });
            merge(&mut metadata, says.metadata.clone());
            json(200, &metadata)
        }
        "/token" => says.refusal.clone().unwrap_or_else(|| {
            json(200, &json!({"access_token": "access", "token_type": "Bearer", "id_token": token(&says.claims)}))
        }),
        "/userinfo" => says.userinfo.clone().unwrap_or_else(|| json(200, &json!({"sub": says.claims["sub"]}))),
        path => panic!("It has no {path}"),
    }
}

fn pairs(text: &str) -> HashMap<String, String> {
    url::form_urlencoded::parse(text.as_bytes()).into_owned().collect()
}

/// Starts a sign-in, and gives what the browser is to ask the provider.
fn begin(app: &App) -> HashMap<String, String> {
    let begun = app.get("/api/auth/oidc/login").query("returnTo", "/subscriptions?a=b").query("handoff", HANDOFF);
    pairs(Url::parse(begun.expect(302).header("location")).unwrap().query().unwrap())
}

/// The session a browser was sent back with.
fn session(answer: &Answer) -> String {
    assert_eq!(answer.status, 302, "{}", answer.text());
    let (page, given) = answer.header("location").split_once('#').unwrap();
    assert!(page.starts_with("http://media.example") && page.ends_with("/login"), "{page}");
    let given = pairs(given);
    assert_eq!((given["redirect"].as_str(), given["handoff"].as_str()), ("/subscriptions?a=b", HANDOFF));
    given["oidc_token"].clone()
}

fn who(app: &App, session: &str) -> Value {
    app.post("/api/auth/jwtAuth").jwt(session).ok()["user"].take()
}

/// The accounts of a server that was stopped.
fn accounts(root: &Folder) -> Vec<String> {
    let users = root.read_json("appdata/local_db.json")["users"].take();
    if users.is_null() { Vec::new() } else { sorted(each(&users, "uid")) }
}

#[test]
fn the_first_sign_in_makes_an_account_that_later_ones_find() {
    let provider = Provider::start();
    let app = provider.app(&[]);
    let status = json!({"enabled": true, "initialized": true, "auto_register": true});
    assert_eq!(app.get("/api/auth/oidc/status").ok(), status);

    let asked = begin(&app);
    let expected = [
        ("response_type", "code"),
        ("client_id", CLIENT),
        ("scope", "openid profile email"),
        ("redirect_uri", "http://media.example/api/auth/oidc/callback"),
        ("code_challenge_method", "S256"),
    ];
    for (name, value) in expected {
        assert_eq!(asked[name], value, "{name}");
    }
    provider.say(&asked["nonce"], json!({"preferred_username": "alice", "groups": ["family"]}));
    let callback = || app.get("/api/auth/oidc/callback").query("code", "the code").query("state", &asked["state"]);
    let alice = who(&app, &session(&callback().send()));
    assert_eq!((&alice["uid"], &alice["name"], &alice["role"]), (&json!("alice"), &json!("alice"), &json!("user")));

    // The code was redeemed by the one who asked for it, and once.
    let asks = provider.service.asked();
    let redeemed: Vec<_> = asks.iter().filter(|asked| asked.path == "/token").collect();
    let [redeemed] = redeemed[..] else { panic!("{asks:?}") };
    let sent = pairs(&redeemed.body);
    assert_eq!(URL_SAFE_NO_PAD.encode(Sha256::digest(&sent["code_verifier"])), asked["code_challenge"]);
    assert_eq!((sent["code"].as_str(), sent["client_secret"].as_str()), ("the code", "between us & them"));
    let userinfo = asks.iter().find(|asked| asked.path == "/userinfo").unwrap();
    assert_eq!(userinfo.headers["authorization"], "Bearer access");
    callback().expect(401);

    // The subject finds the account, whatever it is called by now. A group makes it an
    // administrator's.
    let renamed = json!({"preferred_username": "alice.b", "groups": "Family, ADMIN"});
    let alice = who(&app, &session(&provider.sign_in(&app, renamed)));
    assert_eq!((&alice["uid"], &alice["name"], &alice["role"]), (&json!("alice"), &json!("alice.b"), &json!("admin")));

    // Passwords are out of use.
    let account = json!({"userid": "bob", "username": "bob", "password": "bob-password"});
    let refusal = app.post("/api/auth/register").json(account.clone()).expect(403);
    assert_eq!(refusal.text(), "Registration is disabled when OIDC is enabled.");
    app.post("/api/auth/login").json(account).expect(403);
}

#[test]
fn what_the_provider_says_elsewhere_adds_to_the_token() {
    let provider = Provider::start();
    let app = provider.app(&[("ytdl_oidc_admin_claim", "realm.roles"), ("ytdl_oidc_admin_value", "owner")]);
    let has = |userinfo: Reply, claims: Value| {
        provider.says.lock().unwrap().userinfo = Some(userinfo);
        let user = who(&app, &session(&provider.sign_in(&app, claims)));
        (text(&user["uid"]), text(&user["role"]))
    };
    let more = json!({"sub": "7", "username": "carol", "preferred_username": "x", "realm": {"roles": ["owner"]}});
    let own = json!({"sub": "7", "preferred_username": "carol"});
    assert_eq!(has(json(200, &more), own.clone()), ("carol".into(), "admin".into()));
    // Not when it is about somebody else, is refused, or cannot be read. The token stands then.
    let mut others = more.clone();
    others["sub"] = json!("8");
    let as_token = |claims: &Value| (200, Some(("Content-Type", "application/jwt".to_string())), token(claims).into());
    let refusal = json(403, &json!({"error": "insufficient_scope"}));
    for answer in [json(200, &others), refusal, (200, None, b"<html>".to_vec()), as_token(&more)] {
        assert_eq!(has(answer, own.clone()), ("carol".into(), "user".into()));
    }
    app.logged("OIDC userinfo call failed");
}

#[test]
fn what_it_says_elsewhere_can_be_a_token_too() {
    let provider = Provider::start();
    provider.says.lock().unwrap().metadata = json!({"userinfo_signing_alg_values_supported": ["RS256"]});
    // Its address can be that of what it says of itself.
    let issuer = format!("{}/.well-known/openid-configuration", provider.service.url);
    let app = provider.app(&[("ytdl_oidc_issuer_url", &issuer)]);
    let role = |more: Value| {
        let mut claims = json!({"sub": "7", "groups": "admin"});
        merge(&mut claims, more);
        let answer = (200, Some(("Content-Type", "application/jwt; charset=utf-8".into())), token(&claims).into());
        provider.says.lock().unwrap().userinfo = Some(answer);
        let own = json!({"sub": "7", "preferred_username": "carol"});
        text(&who(&app, &session(&provider.sign_in(&app, own)))["role"])
    };
    assert_eq!(role(json!({})), "admin");
    assert_eq!(role(json!({"iss": provider.service.url, "aud": CLIENT})), "admin");
    assert_eq!(role(json!({"iss": "https://another.example"})), "user");
    assert_eq!(role(json!({"aud": "another"})), "user");
}

#[test]
fn a_name_that_somebody_goes_by_is_not_given_to_another() {
    let provider = Provider::start();
    let app = provider.app(&[("ytdl_oidc_username_claim", "login")]);
    let status = |claims: Value| provider.sign_in(&app, claims).status;
    assert_eq!(status(json!({"login": "erin", "preferred_username": "Erin"})), 302);
    assert_eq!(status(json!({"sub": "2", "login": "erin2", "preferred_username": "Erin"})), 403);
    app.logged("a different account is already named \"Erin\"");
}

#[test]
fn a_sign_in_that_is_not_in_order_is_refused() {
    let provider = Provider::start();
    let app = provider.app(&[]);
    let callback = |query: &[(&str, &str)]| {
        query.iter().fold(app.get("/api/auth/oidc/callback"), |call, (name, value)| call.query(name, value))
    };
    callback(&[("code", "c")]).expect(401);
    callback(&[("code", "c"), ("state", "made up")]).expect(401);
    callback(&[("code", "c"), ("state", "made up"), ("state", "again")]).expect(401);
    // Without a word of the page that asked, the browser is sent back all the same.
    let begun = app.get("/api/auth/oidc/login").expect(302);
    let asked = pairs(Url::parse(begun.header("location")).unwrap().query().unwrap());
    provider.say(&asked["nonce"], json!({"preferred_username": "alice"}));
    let answer = callback(&[("code", "c"), ("state", &asked["state"])]).expect(302);
    assert!(!answer.header("location").contains("handoff"), "{}", answer.header("location"));

    let asked_before = provider.service.asked().len();
    let state = &begin(&app)["state"];
    callback(&[("error", "access_denied"), ("error_description", "Not today"), ("state", state)]).expect(401);
    app.logged("Not today");
    assert_eq!(provider.service.asked().len(), asked_before);

    let refused = |claims: Value| assert_eq!(provider.sign_in(&app, claims).status, 401);
    refused(json!({"nonce": "another"}));
    refused(json!({"aud": "another"}));
    refused(json!({"iss": "https://another.example"}));
    refused(json!({"exp": 1000}));
    let refusals = [
        json(400, &json!({"error": "invalid_grant", "error_description": "Used already"})),
        json(200, &json!({"token_type": "Bearer", "access_token": "a"})),
        json(200, &json!({"token_type": "mac", "access_token": "a", "id_token": "b"})),
        json(200, &json!({"token_type": "Bearer", "access_token": "a", "id_token": "a.b.c"})),
        (200, None, b"[]".to_vec()),
    ];
    for refusal in refusals {
        provider.says.lock().unwrap().refusal = Some(refusal);
        refused(json!({}));
    }
    app.logged("Used already");
    let (_, root) = app.stop();
    assert_eq!(accounts(&root), ["alice"]);
}

#[test]
fn only_those_who_may_get_an_account() {
    let provider = Provider::start();
    let app = provider.app(&[("ytdl_oidc_allowed_groups", "family, friends, 7")]);
    let status = |claims: Value| provider.sign_in(&app, claims).status;
    // Where groups have numbers, one alone need not be in a list.
    assert_eq!(status(json!({"preferred_username": "dave", "groups": 8})), 403);
    assert_eq!(status(json!({"preferred_username": "dave", "groups": 7})), 302);
    assert_eq!(status(json!({"preferred_username": "dave"})), 403);
    assert_eq!(status(json!({"preferred_username": "dave", "groups": ["work"]})), 403);
    assert_eq!(status(json!({"preferred_username": "dave", "groups": ["Friends"]})), 302);
    // Neither somebody else who goes by a name that is taken, nor one that cannot be a folder.
    assert_eq!(status(json!({"sub": "2", "preferred_username": "dave", "groups": ["family"]})), 403);
    assert_eq!(status(json!({"sub": "3", "preferred_username": "../dave", "groups": ["family"]})), 403);
    let (_, root) = app.stop();
    assert_eq!(accounts(&root), ["dave"]);

    // Closed to anybody new, it is still open to those with an account.
    let certificate = root.write("authority.pem", &provider.authority.pem);
    let env = [
        ("NODE_EXTRA_CA_CERTS", certificate.to_str().unwrap()),
        ("ytdl_oidc_auto_register", "false"),
        ("ytdl_oidc_allowed_groups", ""),
    ];
    let app = App::start_in(root, &env).unwrap_or_else(|error| panic!("{error}"));
    assert_eq!(app.get("/api/auth/oidc/status").ok()["auto_register"], false);
    assert_eq!(provider.sign_in(&app, json!({"preferred_username": "dave"})).status, 302);
    assert_eq!(provider.sign_in(&app, json!({"sub": "4", "preferred_username": "erin"})).status, 403);
}

#[test]
fn a_provider_that_cannot_be_used_keeps_the_server_from_starting() {
    let provider = Provider::start();
    let fails = |env: &[(&str, &str)], why: &str| {
        let error = provider.try_app(env, |_| ()).err().unwrap_or_else(|| panic!("It started without: {why}"));
        assert!(error.contains(why), "{error}");
    };
    fails(&[("ytdl_multi_user_mode", "false")], "multi-user mode must be enabled");
    fails(&[("ytdl_oidc_client_secret", " ")], "one or more required settings are missing");
    fails(&[("ytdl_oidc_issuer_url", "somewhere")], "issuer_url is not a valid URL");
    fails(&[("ytdl_oidc_issuer_url", "http://localhost")], "is not an https address");
    fails(&[("NODE_EXTRA_CA_CERTS", "")], "The provider cannot be asked about itself");
    let says = |metadata: Value| provider.says.lock().unwrap().metadata = metadata;
    says(json!({"issuer": "https://another.example"}));
    fails(&[], "as its issuer, and not");
    says(json!({"token_endpoint": "http://localhost/token"}));
    fails(&[], "token_endpoint is not an https address");
}

#[test]
fn turned_on_later_it_waits_for_a_restart() {
    let app = App::with(&[("ytdl_multi_user_mode", "true")]);
    app.get("/api/auth/oidc/login").expect(404);
    let admin = app.join("admin");
    let mut config = app.get("/api/config").jwt(&admin).ok()["config_file"].take();
    config["YtdlMaterial"]["Users"]["oidc"]["enabled"] = json!(true);
    app.post("/api/setConfig").jwt(&admin).json(json!({"new_config_file": config})).expect(200);
    assert_eq!(app.get("/api/auth/oidc/status").ok()["initialized"], false);
    app.get("/api/auth/oidc/login").expect(500);
    app.get("/api/auth/oidc/callback").expect(500);
}

#[test]
fn what_nobody_owns_is_given_to_an_account() {
    let app = App::prepared(&[], |root| {
        root.add_sample("video", Sample::Video, "clip", json!({}));
    });
    app.post("/api/runTask").json(json!({"task_key": "missing_db_records"})).expect(200);
    let uids = each(&app.get("/api/getMp4s").ok()["mp4s"], "uid");
    app.post("/api/createPlaylist").json(json!({"playlistName": "Mine", "uids": uids})).expect(200);
    let (_, root) = app.stop();
    let multi_user = ("ytdl_multi_user_mode", "true");
    let app = App::start_in(root, &[multi_user]).unwrap_or_else(|error| panic!("{error}"));
    let alice = app.join("alice");
    let owned = |app: &App| each(&app.get("/api/getMp4s").jwt(&alice).ok()["mp4s"], "uid");
    assert!(owned(&app).is_empty());
    let (_, root) = app.stop();

    let env = [multi_user, ("ytdl_oidc_migrate_videos", "alice")];
    let app = App::start_in(root, &env).unwrap_or_else(|error| panic!("{error}"));
    assert_eq!(owned(&app), uids);
    assert_eq!(each(&app.post("/api/getPlaylists").jwt(&alice).json(json!({})).ok()["playlists"], "name"), ["Mine"]);
    let (_, root) = app.stop();

    // It says so when it has no more to do, or cannot do it.
    let fails = |started: Result<App, String>, why: &str| {
        let error = started.err().unwrap_or_else(|| panic!("It started without: {why}"));
        assert!(error.contains(why), "{error}");
    };
    fails(App::start_in(root, &env), "No unassigned videos/files or playlists exist");
    for (to, why) in [("nobody", "no such user exists"), ("../alice", "must be a valid uid")] {
        fails(App::try_start(&[multi_user, ("ytdl_oidc_migrate_videos", to)], |_| ()), why);
    }
}

#[test]
fn a_blank_subject_ties_no_account_to_it() {
    let provider = Provider::start();
    let app = provider.app(&[]);
    for _ in 0..2 {
        let answer = provider.sign_in(&app, json!({"sub": " ", "preferred_username": "zoe"}));
        assert_eq!(who(&app, &session(&answer))["uid"], "zoe");
    }
}
