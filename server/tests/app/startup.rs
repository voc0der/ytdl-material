//! Starting when something is off, and what a default install leaves switched off.

use crate::harness::{App, Folder, each, sorted};
use crate::service::Authority;
use serde_json::json;

#[test]
fn it_does_not_start_with_single_sign_on_that_cannot_work() {
    let enabled = ("ytdl_oidc_enabled", "true");
    for (env, message) in [
        (vec![enabled], "OIDC startup failed: multi-user mode must be enabled when OIDC is enabled."),
        (
            vec![enabled, ("ytdl_multi_user_mode", "true")],
            "OIDC startup failed: OIDC is enabled but one or more required settings are missing",
        ),
    ] {
        let error = App::try_start(&env, |_| ()).err().expect("the server started");
        assert!(error.contains("exit status: 1") && error.contains(message), "{error}");
    }
}

#[test]
fn it_does_not_start_without_the_database_it_is_set_to_use() {
    let nowhere = "mongodb://127.0.0.1:1/ytdl?serverSelectionTimeoutMS=200";
    let env =
        [("ytdl_use_local_db", "false"), ("ytdl_remote_db_type", "mongo"), ("ytdl_mongodb_connection_string", nowhere)];
    let error = App::try_start(&env, |_| ()).err().expect("the server started");
    assert!(error.contains("exit status: 1"), "{error}");
}

#[test]
fn a_default_install_has_no_api_reference_and_serves_pages_only_to_a_browser() {
    let interface = Folder::with_page();
    let app = App::with(&[("YTDL_APP_DIR", interface.at("").to_str().unwrap())]);

    app.get("/docs").expect(404);
    app.get("/openapi.yaml").expect(404);
    app.get("/settings").set("Accept", "text/html").expect(200);
    app.get("/settings").set("Accept", "application/json").expect(404);
    app.get("/settings;page.js").set("Accept", "text/html").expect(404);
}

/// The settings of a server that runs over HTTPS, in files that it finds.
fn with_certificate(certificate: &str, key: &str) -> Result<App, String> {
    let files = Folder::new();
    let place = |name: &str, content: &str| {
        let path = files.at(name);
        if !content.is_empty() {
            files.write(name, content);
        }
        path.to_str().unwrap().to_owned()
    };
    let (certificate, key) = (place("certificate.pem", certificate), place("key.pem", key));
    App::try_start(&[("ytdl_ssl_cert_path", &certificate), ("ytdl_ssl_key_path", &key)], |_| ())
}

#[test]
fn it_serves_over_https_with_a_certificate() {
    let authority = Authority::new();
    let (certificate, key) = authority.pair(&["localhost"]);
    let app = with_certificate(&certificate, &key).unwrap();
    app.logged("started on HTTPS PORT");
    let port = app.url.rsplit_once(':').unwrap().1;
    let trusted = reqwest::Certificate::from_pem(authority.pem.as_bytes()).unwrap();
    let client = reqwest::blocking::Client::builder().no_proxy().tls_certs_only([trusted]).build().unwrap();
    let answer = client.get(format!("https://localhost:{port}/healthz")).send().unwrap();
    assert_eq!(answer.text().unwrap(), "ok");
    // What is no TLS gets no answer, or an alert. The server goes on.
    assert!(!app.raw("GET /healthz HTTP/1.1\r\nHost: a\r\n\r\n").contains("200"));
    assert_eq!(client.get(format!("https://localhost:{port}/healthz")).send().unwrap().status(), 200);

    let app = with_certificate(&certificate, "").unwrap();
    app.logged("SSL certificate or key path configured but files not found");
    app.get("/healthz").expect(200);

    for (certificate, key, why) in [
        (certificate.as_str(), certificate.as_str(), "holds no private key"),
        (&certificate, "-----BEGIN PRIVATE KEY-----\n!\n-----END PRIVATE KEY-----\n", ""),
        ("-----BEGIN CERTIFICATE-----\n!\n-----END CERTIFICATE-----\n", &key, ""),
        ("nothing", &key, ""),
    ] {
        let error = with_certificate(certificate, key).err().expect("the server started");
        assert!(error.contains("exit status: 1") && error.contains(why), "{error}");
    }
}

#[test]
fn it_does_not_start_with_settings_that_cannot_be() {
    let fails = |env: &[(&str, &str)], why: &str| {
        let error = App::try_start(env, |_| ()).err().unwrap_or_else(|| panic!("It started without: {why}"));
        assert!(error.contains("exit status: 1") && error.contains(why), "{error}");
    };
    fails(&[("ytdl_port", "all")], "The configured port 'all' is not a port");
    let taken = std::net::TcpListener::bind("[::]:0").or_else(|_| std::net::TcpListener::bind("0.0.0.0:0")).unwrap();
    let port = taken.local_addr().unwrap().port().to_string();
    fails(&[("ytdl_port", &port)], &format!("Could not listen on port {port}"));
    fails(&[("ytdl_trust_proxy", "nginx")], "Startup failed");
}

#[test]
fn what_it_can_do_without_does_not_keep_it_from_starting() {
    let empty = Folder::new();
    let app = App::prepared(
        &[
            ("CODESPACES", "true"),
            ("CODESPACE_NAME", "brave-fox"),
            ("GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN", "app.example"),
            ("USING_HEROKU", "true"),
            ("PORT", "0"),
            ("YTDL_CA_CERT", "/nowhere"),
            ("YTDL_APP_DIR", empty.at("").to_str().unwrap()),
            ("ytdl_enable_documentation_api", "true"),
            ("ytdl_log_level", "loud"),
        ],
        |root| {
            // A file cannot be made of what a conversion left, as it is a folder.
            root.write("video/clip.mp4.codec-part/kept", "");
        },
    );
    let origin = "access-control-allow-origin";
    assert_eq!(app.get("/api/versionInfo").expect(200).header(origin), "https://brave-fox-4200.app.example");
    app.logged("OpenAPI spec not found. Checked: ");
    app.logged("The certificates of YTDL_CA_CERT cannot be read: /nowhere");
    app.get("/docs").expect(404);
}

#[test]
fn lists_of_earlier_downloads_are_read_once() {
    let app = App::prepared(&[], |root| {
        root.write("appdata/archives/archive_video.txt", "youtube aaaaaaaaaaa\n\nnonsense\nyoutube bbbbbbbbbbb\n");
    });
    app.logged("Reading the lists of earlier downloads into the database.");
    let ids = |app: &App| sorted(each(&app.database()["archives"], "id"));
    assert_eq!(ids(&app), ["aaaaaaaaaaa", "bbbbbbbbbbb"]);
    let (_, root) = app.stop();
    root.write("appdata/archives/archive_video.txt", "youtube ccccccccccc\n");
    let app = App::start_in(root, &[]).unwrap();
    assert_eq!(ids(&app).len(), 2);
    // By now this is asked for.
    app.post("/api/runTask").json(json!({"task_key": "import_legacy_archives"})).expect(200);
    app.wait("the list is read", || ids(&app).len() == 3);
}
