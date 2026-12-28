//! Starting when something is off, and what a default install leaves switched off.

use crate::harness::{App, Folder};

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
