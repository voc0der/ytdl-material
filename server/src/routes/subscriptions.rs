//! Subscriptions: making, changing, checking and ending them.

use super::downloads::{refuse_unsafe, success};
use super::routes;
use crate::app::App;
use crate::auth::Guard;
use crate::error::Result;
use crate::http::{Request, Response};
use crate::js::{self, Fields};
use crate::library::{delete, files};
use crate::{discover, subscriptions};
use serde_json::{Value, json};

routes! {
    POST "/api/subscribe" Guard::may("subscriptions") => subscribe;
    POST "/api/unsubscribe" Guard::may("subscriptions") => unsubscribe;
    POST "/api/updateSubscription" Guard::may("subscriptions") => update;
    POST "/api/checkSubscription" Guard::may("subscriptions") => check;
    POST "/api/cancelCheckSubscription" Guard::may("subscriptions") => cancel_check;
    POST "/api/redownloadSubscription" Guard::may("subscriptions") => redownload;
    POST "/api/downloadVideosForSubscription" Guard::may("subscriptions") => download_videos;
    POST "/api/getSubscriptions" Guard::may("subscriptions") => all;
    POST "/api/getSubscription" Guard::may("subscriptions") => get;
    POST "/api/getSubscriptionChecks" Guard::may("subscriptions") => checks;
    POST "/api/getAccountChannels" Guard::ADMIN => account_channels;
    POST "/api/deleteSubscriptionFile" Guard::may("subscriptions") => delete_file;
}

/// The subscription a request is about.
fn named(request: &Request) -> Result<&str> {
    Ok(request.body()?.text("sub_id").unwrap_or(""))
}

async fn subscribe(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    let options = json!({"customArgs": body.value("customArgs"), "customOutput": body.value("customFileOutput")});
    if let Some(refusal) = refuse_unsafe(app, &request, &options, body.field("url")).await? {
        return Ok(refusal);
    }
    let mut subscription = json!({});
    for name in ["name", "url", "maxQuality"] {
        if let Some(value) = body.field(name) {
            subscription[name] = value.clone();
        }
    }
    subscription["id"] = js::uuid().into();
    if let Some(owner) = request.user_uid() {
        subscription["user_uid"] = owner.into();
    }
    subscription["type"] = if body.is_truthy("audioOnly") { "audio" } else { "video" }.into();
    subscription["use_subfolder"] = (body.field("useSubfolder") != Some(&Value::Bool(false))).into();
    subscription["auto_create_playlist"] = body.is_true("autoCreatePlaylist").into();
    subscription["retrieve_channel_playlists"] = body.is_true("retrieveChannelPlaylists").into();
    // Without one, all there is gets downloaded.
    for (asked, name) in
        [("timerange", "timerange"), ("customArgs", "custom_args"), ("customFileOutput", "custom_output")]
    {
        if let Some(value) = body.filled(asked) {
            subscription[name] = value.into();
        }
    }
    // Blank lets every title through.
    for (asked, name) in [("titleInclude", "title_include"), ("titleExclude", "title_exclude")] {
        if let Some(value) = body.text(asked).map(js::trim).filter(|value| !value.is_empty()) {
            subscription[name] = value.into();
        }
    }
    Ok(Response::json(match subscriptions::subscribe(app, subscription).await? {
        Ok(subscription) => json!({"new_sub": subscription}),
        Err(error) => json!({"new_sub": null, "error": error}),
    }))
}

async fn unsubscribe(app: &'static App, request: Request) -> Result<Response> {
    let with_files = request.body()?.is_truthy("deleteMode");
    let refused = subscriptions::unsubscribe(app, named(&request)?, with_files, request.user_uid()).await?;
    Ok(match refused {
        None => success(true),
        Some(error) => Response::json(json!({"success": false, "error": error})),
    })
}

async fn update(app: &'static App, request: Request) -> Result<Response> {
    let asked = request.body()?.value("subscription");
    let options = json!({"customArgs": asked.value("custom_args"), "customOutput": asked.value("custom_output")});
    if let Some(refusal) = refuse_unsafe(app, &request, &options, None).await? {
        return Ok(refusal);
    }
    subscriptions::update(app, &asked, request.user_uid()).await.map(success)
}

async fn check(app: &'static App, request: Request) -> Result<Response> {
    subscriptions::check_now(app, named(&request)?, request.user_uid()).await.map(success)
}

async fn cancel_check(app: &'static App, request: Request) -> Result<Response> {
    subscriptions::cancel(app, named(&request)?, request.user_uid()).await.map(success)
}

async fn redownload(app: &'static App, request: Request) -> Result<Response> {
    subscriptions::redownload(app, named(&request)?, request.user_uid()).await.map(Response::json)
}

/// Only says whether there is such a subscription, unlike the route for a check.
async fn download_videos(app: &'static App, request: Request) -> Result<Response> {
    let id = request.body()?.text("subID").unwrap_or("");
    if subscriptions::get(app, Some(id), None, false, request.user_uid()).await?.is_none() {
        return Ok(success(false));
    }
    subscriptions::check_now(app, id, request.user_uid()).await?;
    Ok(success(true))
}

async fn all(app: &'static App, request: Request) -> Result<Response> {
    Ok(Response::json(json!({"subscriptions": subscriptions::summaries(app, request.user_uid()).await?})))
}

async fn get(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    let with_files = body.field("include_videos") != Some(&Value::Bool(false));
    let found = subscriptions::get(app, body.text("id"), body.text("name"), with_files, request.user_uid()).await?;
    let Some((subscription, files)) = found else { return Ok(Response::status(400)) };
    Ok(Response::json(json!({"subscription": subscription, "files": files})))
}

async fn checks(app: &'static App, request: Request) -> Result<Response> {
    Ok(Response::json(json!({"subscriptions": subscriptions::checks(app, request.user_uid()).await?})))
}

/// Only for an administrator, as the cookies are the server's and this tells what their account
/// is subscribed to.
async fn account_channels(app: &'static App, _: Request) -> Result<Response> {
    Ok(Response::json(json!({"channels": discover::subscribed(app).await?})))
}

async fn delete_file(app: &'static App, request: Request) -> Result<Response> {
    let owner = request.user_uid();
    let body = request.body()?;
    let uid = body.text("file_uid").unwrap_or("");
    // Any other file needs a permission this route does not ask for.
    let file = files::get(app, uid, owner).await?;
    if !file.is_some_and(|file| file.is_truthy("sub_id")) {
        return Ok(Response::status(404));
    }
    let deleted = delete::by_uid(app, uid, body.is_truthy("deleteForever"), owner).await?;
    Ok(if deleted { success(true) } else { Response::status(500) })
}
