//! The settings, and what the settings page shows beside them.

use super::routes;
use crate::app::App;
use crate::auth::{self, Guard, header};
use crate::config::{self, ROOT_KEY};
use crate::error::Result;
use crate::http::{Request, Response, upload};
use crate::js::{self, Fields};
use crate::library::shares;
use crate::{ai, log, redis, ytdlp};
use serde_json::{Value, json};
use std::path::Path;

routes! {
    GET "/api/config" Guard::OPEN => config;
    POST "/api/setConfig" Guard::ADMIN => set_config;
    GET "/api/versionInfo" Guard::OPEN => version_info;
    GET "/api/getDBInfo" Guard::ADMIN => db_info;
    POST "/api/transferDB" Guard::ADMIN => transfer_db;
    POST "/api/testConnectionString" Guard::ADMIN => test_connection_string;
    POST "/api/uploadCookies" Guard::ADMIN => upload_cookies;
}

const LARGEST_COOKIE_FILE: usize = 2 * 1024 * 1024;

/// One file for every download on the server, which is why it takes an administrator.
async fn upload_cookies(_: &'static App, mut request: Request) -> Result<Response> {
    let Some(cookies) = upload::file(&mut request, "cookies", LARGEST_COOKIE_FILE).await? else {
        return Ok(Response::status(400));
    };
    crate::jsonfile::write_file(Path::new("appdata/cookies.txt"), &cookies)?;
    Ok(Response::json(json!({"success": true})))
}

/// Open to anybody, as the login page cannot be shown without it. How much is in it depends on
/// who asks.
async fn config(app: &'static App, mut request: Request) -> Result<Response> {
    let multi_user = app.config.multi_user();
    let (mut known, mut is_admin) = (!multi_user, !multi_user);
    if multi_user {
        if auth::has_admin_key(app, &request) {
            (known, is_admin) = (true, true);
        } else if auth::sign_in_with_session(app, &mut request).await? {
            let is_shadowing = request.user.as_ref().is_some_and(|user| user.is_truthy("shadow"));
            (known, is_admin) = (true, request.is_admin() && !is_shadowing);
        }
    }
    let file = match (known, is_admin) {
        (false, _) => app.config.anonymous_file(),
        (true, true) => app.config.file().map(|file| (*file).clone()),
        (true, false) => app.config.redacted_file(),
    };
    Ok(Response::json(json!({
        "ytdlp_impersonation_available": config::impersonation_available(),
        "transcoding_status": app.transcoding.status(),
        "server_runtime": if known && file.is_some() { &app.runtime } else { &Value::Null },
        "success": file.is_some(),
        "config_file": file,
    })))
}

/// Header sign-in is set in the environment, and the page sends the whole file back. So what is
/// stored of it stays, and a save that would keep the server from starting again is refused.
fn keep_header_auth(app: &App, new: &mut Value) -> Option<&'static str> {
    let stored = app.config.file();
    let stored = stored.as_ref().and_then(|file| config::section(file, "Users"));
    let stored = stored.and_then(|users| users.field("header_auth")).cloned();
    if let Some(users) = new.get_mut("Users").and_then(Value::as_object_mut) {
        match &stored {
            Some(stored) => users.insert("header_auth".into(), stored.clone()),
            None => users.shift_remove("header_auth"),
        };
    }
    let is_on = app.header_auth.is_some() || header::is_configured(stored.as_ref());
    if is_on { header::conflict_in(new) } else { None }
}

async fn set_config(app: &'static App, request: Request) -> Result<Response> {
    let mut new = request.body()?.value("new_config_file");
    config::normalize_root(&mut new);
    if !new.is_truthy(ROOT_KEY) {
        log::error("Tried to save invalid config file!");
        return Ok(Response::status(400));
    }
    let root = &mut new[ROOT_KEY];
    let settings = js::get_path(root, "Advanced.ai").filter(|settings| js::truthy(settings));
    if let Some(Err(error)) = settings.map(ai::validate) {
        return Ok(Response::refusal(400, &error));
    }
    if let Some(conflict) = keep_header_auth(app, root) {
        log::error(format!("Refusing to save the config: {conflict}"));
        return Ok(Response::refusal(400, conflict));
    }
    let success = app.config.replace(new);
    app.reload()?;
    if let Err(error) = shares::apply_expiry_limit(app).await {
        log::error(format!("Could not apply the shared link expiry: {error}"));
    }
    Ok(Response::json(json!({"success": success})))
}

async fn version_info(app: &'static App, _: Request) -> Result<Response> {
    Ok(Response::json(json!({"version_info": app.version_info, "downloader_info": ytdlp::details()})))
}

async fn db_info(app: &'static App, _: Request) -> Result<Response> {
    app.db.stats().await.map(Response::json)
}

async fn transfer_db(app: &'static App, request: Request) -> Result<Response> {
    let to_remote = request.body()?.value("local_to_remote");
    let answer = |success: bool, error: &str| Ok(Response::json(json!({"success": success, "error": error})));
    if !to_remote.is_boolean() || to_remote != app.config.get("ytdl_use_local_db") {
        let target = if js::truthy(&to_remote) { "the remote database" } else { "Local DB" };
        let error = format!("Failed to transfer DB as it cannot transition into its current status: {target}");
        log::error(&error);
        return answer(false, &error);
    }
    let to_remote = to_remote == Value::Bool(true);
    match app.db.transfer(to_remote).await {
        Ok(()) => {
            app.config.set("ytdl_use_local_db", (!to_remote).into());
            answer(true, "")
        }
        Err(error) => {
            log::error(format!("Failed to transfer the database: {error}"));
            answer(false, "Unknown error")
        }
    }
}

async fn test_connection_string(app: &'static App, request: Request) -> Result<Response> {
    let connection = request.body()?.text("connection_string").unwrap_or("").to_string();
    if redis::is_address(&connection) {
        let error = redis::test(&connection).await.err().map(|error| error.to_string()).unwrap_or_default();
        return Ok(Response::json(json!({"success": error.is_empty(), "error": error})));
    }
    let error = match app.db.test_connection(&connection).await {
        Ok(()) => "",
        Err(error) => {
            log::error(format!("Connection string failed: {error}"));
            "Connection string failed."
        }
    };
    Ok(Response::json(json!({"success": error.is_empty(), "error": error})))
}
