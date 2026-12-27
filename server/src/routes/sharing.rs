//! Sharing files and playlists, and opening what was shared.

use super::routes;
use crate::app::App;
use crate::auth::{Guard, caller};
use crate::db::Filter;
use crate::error::Result;
use crate::http::{Request, Response};
use crate::js::Fields;
use crate::library::{burn, playback, shares, streams};
use crate::log;
use serde_json::{Value, json};
use std::collections::HashMap;

routes! {
    POST "/api/enableSharing" Guard::may("sharing") => enable;
    POST "/api/disableSharing" Guard::may("sharing") => disable;
    POST "/api/getSharedLinks" Guard::may("sharing") => list;
    POST "/api/deleteSharedLink" Guard::may("sharing") => remove;
    POST "/api/createBurnLink" Guard::may("sharing") => create_burn_link;
    POST "/api/createPlaybackLink" Guard::may("sharing") => create_playback_link;
    GET "/s/:share_id" Guard::OPEN => open;
    GET "/api/resolvePlayerLink/:share_id" Guard::SIGNED_IN.of_library() => resolve;
    POST "/api/checkConcurrentStream" Guard::OPEN => check_stream;
    POST "/api/updateConcurrentStream" Guard::SIGNED_IN => update_stream;
}

async fn change(app: &App, request: &Request, until: Option<Value>) -> Result<bool> {
    let body = request.body()?;
    let id = body.text("uid").unwrap_or("");
    let changed = shares::set(app, id, body.is_truthy("is_playlist"), until, request.user_uid()).await?;
    if !changed {
        log::error(format!("Refusing to change sharing on {}: it does not belong to the caller.", log::quote(id)));
    }
    Ok(changed)
}

async fn enable(app: &'static App, request: Request) -> Result<Response> {
    let asked = request.body()?.field("expires");
    if !shares::is_expiry(asked) {
        return Ok(Response::refusal(400, "expires must be a time still to come, in milliseconds"));
    }
    let expires = shares::limit_expiry(app.config, asked);
    let success = change(app, &request, Some(expires.clone())).await?;
    let expires = if success { expires } else { Value::Null };
    Ok(Response::json(json!({"success": success, "expires": expires})))
}

async fn disable(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    // A subscription is not shared, and in single-user mode it has always been refused by its type.
    let is_subscription = body.text("type") == Some("subscription") && !body.is_truthy("is_playlist");
    let success = (app.config.multi_user() || !is_subscription) && change(app, &request, None).await?;
    Ok(Response::json(json!({"success": success})))
}

async fn list(app: &'static App, request: Request) -> Result<Response> {
    let multi_user = app.config.multi_user();
    let all = multi_user && request.body.as_ref().is_some_and(|body| body.is_truthy("all"));
    if all && !request.is_admin() {
        return Ok(Response::refusal(403, "Administrator access required"));
    }
    let owner = if multi_user && !all { Some(caller(&request)?) } else { None };
    let mut links = shares::list(app, owner).await?;
    if all {
        let users = app.db.find("users", &Filter::all()).await?;
        let names: HashMap<&str, &str> =
            users.iter().filter_map(|user| Some((user.text("uid")?, user.filled("name")?))).collect();
        for link in &mut links {
            let uid = link.value("user_uid");
            let name = uid.as_str().and_then(|uid| names.get(uid)).map(|name| Value::from(*name));
            link["user_name"] = name.unwrap_or(uid);
        }
    }
    // Among them are links that anybody can open once.
    Ok(Response::json(json!({"links": links})).uncached())
}

async fn remove(app: &'static App, request: Request) -> Result<Response> {
    let owner = if app.config.multi_user() && !request.is_admin() { Some(caller(&request)?) } else { None };
    let nothing = Value::Null;
    Ok(match shares::remove(app, request.body.as_ref().unwrap_or(&nothing), owner).await? {
        None => Response::status(400),
        Some(false) => Response::status(404),
        Some(true) => Response::json(json!({"success": true})),
    })
}

async fn create_burn_link(app: &'static App, request: Request) -> Result<Response> {
    if !burn::is_enabled(app) {
        return Ok(Response::refusal(403, "Burn links are turned off in the settings."));
    }
    let nothing = Value::Null;
    let asked = request.body.as_ref().unwrap_or(&nothing);
    if asked.filled("uid").is_none() || !shares::is_expiry(asked.field("expires")) {
        return Ok(Response::status(400));
    }
    let link = burn::create(app, asked, request.user_uid()).await?;
    Ok(link.map_or_else(|| Response::status(404), |link| Response::json(link).uncached()))
}

async fn create_playback_link(app: &'static App, request: Request) -> Result<Response> {
    playback::create(app, &request).await
}

/// A short link, which leads to the player. The address is relative, so that it is on whatever
/// host the link was opened at.
async fn open(app: &'static App, request: Request) -> Result<Response> {
    let Some(player) = shares::resolve(app, request.param("share_id"), &request.query).await? else {
        return Ok(Response::status(404));
    };
    let up = if request.path.ends_with('/') { "../../" } else { "../" };
    let location = format!("{up}{player}");
    Ok(Response::redirect(&request, 302, &location))
}

async fn resolve(app: &'static App, request: Request) -> Result<Response> {
    let found = shares::resolve_in_library(app, request.param("share_id"), request.library_uid()).await?;
    Ok(found.map_or_else(|| Response::status(404), Response::json))
}

async fn check_stream(_: &'static App, request: Request) -> Result<Response> {
    let stream = streams::get(request.body()?.text("uid").unwrap_or(""));
    Ok(Response::json(stream.map_or(json!({}), |stream| json!({"stream": stream}))))
}

async fn update_stream(_: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    Ok(Response::json(json!({"stream": streams::set(body.text("uid").unwrap_or(""), body)})))
}
