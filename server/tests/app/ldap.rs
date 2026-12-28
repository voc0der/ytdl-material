//! Signing in against an LDAP directory: the one of dev/ldap/ldap-server.sh, which is filled anew
//! each time it starts. Without it these tests say so and pass, so that nobody needs it to work on
//! something else.

use crate::harness::{Answer, App, list, merge, text};
use serde_json::{Value, json};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

struct Directory {
    url: String,
    account: String,
    password: String,
    base: String,
}

/// The directory, or None when nothing answers there. One that is named has to answer.
fn directory() -> Option<Directory> {
    let named = std::env::var("YTDL_TEST_LDAP_URL").ok();
    let setting = |name: &str, usual: &str| std::env::var(name).unwrap_or_else(|_| usual.into());
    let url = named.clone().unwrap_or_else(|| "ldap://127.0.0.1:3389".into());
    let address = url.trim_start_matches("ldap://").to_socket_addrs().unwrap().next().unwrap();
    if let Err(error) = TcpStream::connect_timeout(&address, Duration::from_secs(2)) {
        assert!(named.is_none(), "No directory at {url}: {error}");
        println!("No directory at {url}. Start one with dev/ldap/ldap-server.sh start");
        return None;
    }
    Some(Directory {
        url,
        account: setting("YTDL_TEST_LDAP_BIND_DN", "cn=admin,dc=ytdl,dc=test"),
        password: setting("YTDL_TEST_LDAP_BIND_PW", "ytdl-test-admin"),
        base: setting("YTDL_TEST_LDAP_SEARCH_BASE", "ou=people,dc=ytdl,dc=test"),
    })
}

impl Directory {
    /// A server that signs in against it, with some of its settings changed. Null leaves one out.
    fn app(&self, changes: Value) -> App {
        let mut settings = json!({
            "url": self.url,
            "bindDN": self.account,
            "bindCredentials": self.password,
            "searchBase": self.base,
            "searchFilter": "(uid={{username}})",
        });
        merge(&mut settings, changes);
        settings.as_object_mut().unwrap().retain(|_, value| !value.is_null());
        App::prepared(&[("ytdl_multi_user_mode", "true"), ("ytdl_auth_method", "ldap")], |root| {
            let mut config = root.read_json("appdata/default.json");
            config["YtdlMaterial"]["Users"]["ldap_config"] = settings;
            root.write_json("appdata/default.json", &config);
        })
    }
}

#[track_caller]
fn sign_in(app: &App, name: &str, password: &str, status: u16) -> Answer {
    app.post("/api/auth/login").json(json!({"username": name, "password": password})).expect(status)
}

/// The uids of the accounts it has made.
fn accounts(app: &App) -> Vec<String> {
    list(&app.database()["users"]).iter().map(|user| text(&user["uid"])).collect()
}

#[test]
fn an_account_is_made_on_the_first_sign_in_and_used_again() {
    let Some(directory) = directory() else { return };
    let app = directory.app(json!({}));

    let first = sign_in(&app, "ytdl-user", "user-password", 200).json();
    assert_eq!((text(&first["user"]["uid"]).as_str(), &first["user"]["auth_method"]), ("ytdl-user", &json!("ldap")));
    // The service account may read passwords. They go no further than the directory.
    assert!(!first.to_string().contains("user-password"));
    app.get("/api/getMp4s").jwt(&text(&first["token"])).ok();

    let again = sign_in(&app, "ytdl-user", "user-password", 200).json();
    assert_eq!(again["user"]["uid"], "ytdl-user");
    app.wait("the account is saved", || accounts(&app) == ["ytdl-user"]);

    let second = sign_in(&app, "ytdl-second", "second-password", 200).json();
    assert_eq!(second["user"]["uid"], "ytdl-second");
    // One person's password is not another's.
    sign_in(&app, "ytdl-user", "second-password", 401);

    // Older directories have uids that a provider's names could not be.
    for (uid, password) in
        [("ytdl.dotted_name-2@ytdl.test", "dotted-password"), ("ytdl spaced name", "spaced-password")]
    {
        assert_eq!(sign_in(&app, uid, password, 200).json()["user"]["uid"], uid);
    }
    app.wait("the accounts are saved", || accounts(&app).len() == 4);
    assert!(!app.database().to_string().contains("user-password"));
}

#[test]
fn whoever_the_directory_does_not_vouch_for_gets_no_account() {
    let Some(directory) = directory() else { return };
    let app = directory.app(json!({}));
    sign_in(&app, "ytdl-user", "not-the-password", 401);
    sign_in(&app, "nobody-here", "any-password", 401);
    // A directory takes an empty password for a sign-in without a name, which always succeeds.
    sign_in(&app, "ytdl-user", "", 400);
    // This one is in the directory, but not below the search base.
    sign_in(&app, "ytdl-outside", "outside-password", 401);
    // Names that would change what the filter asks, if they could.
    sign_in(&app, "*", "user-password", 401);
    sign_in(&app, "ytdl-user)(objectClass=*", "user-password", 401);
    // Uids that lead out of the folder of users.
    sign_in(&app, "ytdl unsafe/uid", "unsafe-password", 401);
    sign_in(&app, "..", "dotdot-password", 401);
    app.wait("the uids are refused", || app.output().matches("returned an unusable uid").count() == 2);

    sign_in(&app, "ytdl-second", "second-password", 200);
    app.wait("one account is saved", || accounts(&app) == ["ytdl-second"]);
}

#[test]
fn the_directory_is_not_asked_unless_it_is_the_way_to_sign_in() {
    let Some(directory) = directory() else { return };
    let (_, root) = directory.app(json!({})).stop();
    let env = [("ytdl_multi_user_mode", "true"), ("ytdl_auth_method", "internal")];
    let app = App::start_in(root, &env).unwrap();
    sign_in(&app, "ytdl-user", "user-password", 401);
    assert_eq!(accounts(&app), [""; 0]);
}

#[test]
fn settings_other_directories_need() {
    let Some(directory) = directory() else { return };
    let none = Value::Null;
    let works = |changes: Value| {
        let app = directory.app(changes);
        assert_eq!(sign_in(&app, "ytdl-user", "user-password", 200).json()["user"]["uid"], "ytdl-user");
        app
    };
    // Other names for the service account, and none at all where anybody may search.
    works(json!({
        "bindDN": none, "bindCredentials": none, "adminDn": directory.account, "adminPassword": directory.password,
    }));
    works(json!({"bindDN": none, "bindCredentials": none}));
    let app = works(json!({"groupSearchBase": "ou=groups,dc=ytdl,dc=test"}));
    let said = "LDAP option 'groupSearchBase' is set but is no longer supported";
    app.wait("the option is named", || app.output().contains(said));
}

#[test]
fn settings_that_are_wrong_let_nobody_in() {
    let Some(directory) = directory() else { return };
    let refused = |changes: Value, status: u16, logged: &str| {
        let app = directory.app(changes);
        sign_in(&app, "ytdl-user", "user-password", status);
        app.wait(logged, || app.output().contains(logged));
        assert_eq!(accounts(&app), [""; 0], "{logged}");
    };
    refused(
        json!({"bindCredentials": "wrong"}),
        401,
        "LDAP service account bind failed for 'cn=admin,dc=ytdl,dc=test'",
    );
    // Port 1 is reserved, so nothing listens there.
    refused(json!({"url": "ldap://127.0.0.1:1"}), 500, "LDAP: ");
    refused(json!({"searchBase": "ou=missing,dc=ytdl,dc=test"}), 500, "LDAP: ");
    refused(json!({"searchBase": null, "searchFilter": null}), 500, "missing searchBase, searchFilter");
    // It asks for everybody, and any of them would be somebody nobody named.
    refused(json!({"searchFilter": "(objectClass=inetOrgPerson)"}), 401, "Refusing the login");
    refused(json!({"bindProperty": "userPrincipalName"}), 401, "has no usable 'userPrincipalName' to bind with");
    // The directory does not take an address for a name. That is no wrong password.
    refused(json!({"bindProperty": "mail"}), 500, "LDAP: ");
}
