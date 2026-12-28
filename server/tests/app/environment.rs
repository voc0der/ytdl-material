//! What the container's environment changes about how the server runs: the permissions of the files
//! it makes, which proxies it believes about a client's address, which it takes requests from at
//! all, and who gets the files nobody owned.

use crate::harness::{App, text};
use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;

/// The route that tries cookies takes ten requests a minute from one client. These are refused as
/// incomplete before anything runs, so they only count toward that limit.
fn cookie_tests(app: &App, forwarded_for: &str, count: usize) -> Vec<u16> {
    let attempt = |_| app.post("/api/testCookies").set("X-Forwarded-For", forwarded_for).json(json!({})).send().status;
    (0..count).map(attempt).collect()
}

fn ten_then_limited() -> Vec<u16> {
    [vec![400; 10], vec![429]].concat()
}

/// Whether each client that a proxy forwards for has a limit of its own.
fn clients_are_told_apart(app: &App) {
    assert_eq!(cookie_tests(app, "203.0.113.1", 11), ten_then_limited());
    assert_eq!(cookie_tests(app, "203.0.113.2", 1), [400]);
}

fn config(app: &App) -> Value {
    app.get("/api/config").ok()["config_file"].take()
}

fn save(app: &App, config: &Value) {
    let saved = app.post("/api/setConfig").json(json!({"new_config_file": config})).ok();
    assert_eq!(saved, json!({"success": true}));
}

#[test]
fn proxies_can_be_trusted_by_name_and_files_made_with_a_mask() {
    let app = App::with(&[("ytdl_trust_proxy", " loopback, ::1 "), ("ytdl_umask", "0o027")]);
    clients_are_told_apart(&app);

    app.post("/api/runTask").json(json!({"task_key": "backup_local_db"})).expect(200);
    let backup = app.root.at("appdata/db_backup").join(&app.root.list("appdata/db_backup")[0]);
    assert_eq!(std::fs::metadata(backup).unwrap().permissions().mode() & 0o777, 0o640);
    // Both are shown as they were given.
    let runtime = app.get("/api/config").ok()["server_runtime"].take();
    assert_eq!((&runtime["trust_proxy"], &runtime["umask"]), (&json!("loopback, ::1"), &json!(0o027)));
}

#[test]
fn proxies_can_be_trusted_by_their_number() {
    // Not octal, so read as the decimal 18, which is 022.
    let app = App::with(&[("YTDL_TRUST_PROXY", "1"), ("YTDL_UMASK", "18")]);

    // Only the address that the nearest proxy added counts, whatever a client writes before it.
    assert_eq!(cookie_tests(&app, "198.51.100.7, 203.0.113.1", 11), ten_then_limited());
    assert_eq!(cookie_tests(&app, "198.51.100.99, 203.0.113.1", 1), [429]);
    assert_eq!(cookie_tests(&app, "198.51.100.7, 203.0.113.2", 1), [400]);
    let runtime = app.get("/api/config").ok()["server_runtime"].take();
    assert_eq!((&runtime["trust_proxy"], &runtime["umask"]), (&json!("1"), &json!(0o022)));
}

#[test]
fn a_request_that_did_not_come_through_a_listed_proxy_is_turned_away() {
    let app = App::with(&[("ytdl_reverse_proxy_whitelist", "10.0.0.0/8, 192.168.1.10")]);

    assert_eq!(app.get("/api/config").expect(403).text(), "Access forbidden");
    app.get("/healthz").expect(200);
    assert!(app.output().contains("Access denied for reverse proxy IP 127.0.0.1 - not in whitelist"));
}

#[test]
fn the_listed_proxies_are_trusted_to_say_who_the_client_is() {
    let app = App::with(&[("ytdl_reverse_proxy_whitelist", "127.0.0.1/32, ::1")]);
    clients_are_told_apart(&app);
    assert!(app.output().contains("trust proxy configured from reverse proxy whitelist"));

    // An entry that is not an address is warned about, and the rest still count.
    let app = App::with(&[("ytdl_reverse_proxy_whitelist", "127.0.0.1, nginx-proxy, ::1")]);
    clients_are_told_apart(&app);
    assert!(app.output().contains("Invalid CIDR range in whitelist: nginx-proxy"));

    // The settings page saves such an entry too, and the server goes on.
    let app = App::start();
    let mut config = config(&app);
    config["YtdlMaterial"]["Host"]["reverse_proxy_whitelist"] = json!("127.0.0.1, nginx-proxy");
    save(&app, &config);
    clients_are_told_apart(&app);
}

#[test]
fn the_address_the_app_is_reached_at_is_read_as_http() {
    let origin = |app: &App| app.get("/api/versionInfo").expect(200).header("access-control-allow-origin").to_owned();
    let app = App::with(&[("ytdl_url", "192.168.1.10:8998")]);
    assert_eq!(origin(&app), "http://192.168.1.10:8998");

    let app = App::start();
    let mut config = config(&app);
    config["YtdlMaterial"]["Host"]["url"] = json!("ytdl.example.test");
    save(&app, &config);
    assert_eq!(origin(&app), "http://ytdl.example.test");

    // One that is not a web address is not used.
    config["YtdlMaterial"]["Host"]["url"] = json!("ftp://files.example.test");
    save(&app, &config);
    assert_eq!(origin(&app), "http://example.com");
    assert!(app.output().contains("The configured URL 'ftp://files.example.test' is not a web address"));
}

/// One copy of a video for every user is not made yet.
#[test]
fn one_copy_for_every_user_cannot_be_turned_on() {
    let asked = App::with(&[("ytdl_dedupe_library", "true")]);
    assert_eq!(config(&asked)["YtdlMaterial"]["Users"]["dedupe_library"], false);
    assert!(asked.output().contains("ytdl_dedupe_library cannot be turned on yet"));

    let app = App::start();
    let mut changed = config(&app);
    assert_eq!(changed["YtdlMaterial"]["Users"]["dedupe_library"], false);
    changed["YtdlMaterial"]["Users"]["dedupe_library"] = json!(true);
    save(&app, &changed);
    assert_eq!(config(&app)["YtdlMaterial"]["Users"]["dedupe_library"], false);
}

#[test]
fn a_browser_is_given_what_it_starts_with() {
    let app = App::with(&[
        ("ytdl_default_theme", "dark"),
        ("YTDL_ALLOW_THEME_CHANGE", "false"),
        ("ytdl_default_auto_theater", "true"),
        ("ytdl_default_library_page_size", "auto"),
    ]);

    let expected = json!({"default_theme": "dark", "allow_theme_change": false, "default_language": "en",
        "default_auto_theater": true, "default_library_page_size": "auto"});
    assert_eq!(config(&app)["YtdlMaterial"]["Themes"], expected);
}

fn with_unowned(target: &str, mut library: Value) -> Result<App, String> {
    let users =
        json!([{"uid": "alice", "name": "Alice", "role": "user"}, {"uid": "bob", "name": "Bob", "role": "user"}]);
    library["users"] = users;
    App::try_start(&[("ytdl_oidc_migrate_videos", target)], |root| {
        root.write_json("appdata/local_db.json", &library);
    })
}

#[test]
fn files_and_playlists_nobody_owns_can_be_given_to_a_user() {
    let library = json!({
        "files": [{"uid": "unowned-file", "title": "Unowned"}, {"uid": "bobs-file", "title": "Bob's", "user_uid": "bob"}],
        "playlists": [{"id": "unowned-playlist", "name": "Unowned", "uids": [], "user_uid": null}],
    });
    // By name or by uid.
    let app = with_unowned("Alice", library).unwrap();

    let database = app.database();
    let owners: Vec<_> = database["files"].as_array().unwrap().iter().map(|file| text(&file["user_uid"])).collect();
    assert_eq!(owners, ["alice", "bob"]);
    assert_eq!(database["playlists"][0]["user_uid"], "alice");
    let message = "Migrated 1 unassigned videos/files and 1 unassigned playlists to user 'alice'";
    assert!(app.output().contains(message), "{}", app.output());
}

#[test]
fn it_does_not_start_when_there_is_nobody_to_give_them_to_or_nothing_to_give() {
    for (target, message) in [
        ("../alice", "Invalid ytdl_oidc_migrate_videos value '../alice'"),
        ("carol", "requested migration to 'carol', but no such user exists"),
        ("alice", "No unassigned videos/files or playlists exist"),
    ] {
        let library = json!({"files": [{"uid": "owned-file", "user_uid": "bob"}]});
        let error = with_unowned(target, library).err().expect("the server started");
        assert!(error.contains("exit status: 1") && error.contains(message), "{error}");
    }
}
