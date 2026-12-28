//! Downloading: what is asked for, and the buttons of the download list.

use super::routes;
use crate::app::App;
use crate::auth::{self, Guard};
use crate::db::{Filter, Test};
use crate::downloads::args::{self, Asked};
use crate::downloads::create::{self, New};
use crate::downloads::queue;
use crate::error::{Error, Result};
use crate::http::{Request, Response};
use crate::js::{self, Fields};
use crate::library::scoped;
use crate::media::Kind;
use crate::syncs::Source;
use crate::{downloads, log};
use serde_json::{Map, Value, json};

routes! {
    POST "/api/downloadFile" Guard::SIGNED_IN => download_file;
    POST "/api/downloadFiles" Guard::SIGNED_IN => download_files;
    POST "/api/getFileFormats" Guard::SIGNED_IN => formats;
    POST "/api/generateArgs" Guard::may("advanced_download") => arguments;

    POST "/api/downloads" Guard::may("downloads_manager") => list;
    POST "/api/download" Guard::may("downloads_manager") => get;
    POST "/api/killAllDownloads" Guard::ADMIN => kill_all;
    POST "/api/clearDownloads" Guard::may("downloads_manager") => clear_some;
    POST "/api/clearDownload" Guard::may("downloads_manager") => clear;
    POST "/api/pauseDownload" Guard::may("downloads_manager") => pause;
    POST "/api/pauseAllDownloads" Guard::may("downloads_manager") => pause_all;
    POST "/api/resumeDownload" Guard::may("downloads_manager") => resume;
    POST "/api/resumeAllDownloads" Guard::may("downloads_manager") => resume_all;
    POST "/api/restartDownload" Guard::may("downloads_manager") => restart;
    POST "/api/cancelDownload" Guard::may("downloads_manager") => cancel;
    POST "/api/retryDuplicateDownload" Guard::SIGNED_IN => retry_duplicate;
}

/// The most links one request may hold.
const MOST_LINKS: usize = 1000;

/// What of a request a download is stored with.
const OPTIONS: [&str; 15] = [
    "customArgs",
    "additionalArgs",
    "customOutput",
    "selectedHeight",
    "maxHeight",
    "customQualityConfiguration",
    "selectedAudioLanguage",
    "selectedSubtitleLanguage",
    "selectedSubtitleType",
    "youtubeUsername",
    "youtubePassword",
    "ui_uid",
    "cropFileSettings",
    "ignoreArchive",
    "disableSponsorBlock",
];
/// Those that take a permission of their own.
const ADVANCED: [&str; 3] = ["customArgs", "additionalArgs", "customOutput"];

pub(super) fn success(success: bool) -> Response {
    Response::json(json!({"success": success}))
}

fn options_of(body: &Value) -> Value {
    let given = OPTIONS.iter().filter_map(|name| Some((name.to_string(), body.field(name)?.clone())));
    given.collect::<Map<_, _>>().into()
}

/// Refuses options that would have yt-dlp do more than download, and those the caller may not
/// use. The first goes for everybody: the permission is not meant to include running commands.
pub(super) async fn refuse_unsafe(
    app: &App,
    request: &Request,
    options: &Value,
    url: Option<&Value>,
) -> Result<Option<Response>> {
    let is_advanced = ADVANCED.iter().any(|name| options.text(name).is_some_and(|text| !js::trim(text).is_empty()));
    if is_advanced && !auth::may(app, request, "advanced_download").await? {
        return Ok(Some(Response::refusal(403, "Missing the 'advanced_download' permission")));
    }
    for name in ["customArgs", "additionalArgs"] {
        let refused = args::disallowed(options.text(name)).join(", ");
        if !refused.is_empty() {
            log::error(format!("Refusing a download: {name} contained {refused}."));
            return Ok(Some(Response::refusal(400, &format!("These arguments are not allowed: {refused}"))));
        }
    }
    let is_allowed = url.is_none_or(|url| url.as_str().is_some_and(create::is_allowed));
    Ok((!is_allowed).then(|| Response::refusal(400, "Only http and https URLs can be downloaded")))
}

async fn download_file(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    let mut options = options_of(body);
    options["channelSearchPlaylist"] = body.is_truthy("channelSearchPlaylist").into();
    // Leaves out what the library already has, whatever the duplicate warning setting says.
    options["skipDuplicates"] = body.is_true("skipDuplicates").into();
    if let Some(refusal) = refuse_unsafe(app, &request, &options, body.field("url")).await? {
        return Ok(refusal);
    }
    let url = body.text("url").ok_or_else(|| Error::missing("url"))?;
    // yt-dlp cannot read one, so it would only fail in the queue.
    if Source::Spotify.id_in(url).is_some() {
        let error =
            "A Spotify playlist is synced, not downloaded: send it to /api/syncSpotifyPlaylist as audio or video.";
        return Ok(Response::refusal(400, error));
    }
    let kind = body.filled("type").unwrap_or("video").into();
    let new = New { url, kind, options, owner: request.user_uid(), ..New::default() };
    let downloads = create::all(app, new).await?;
    let Some(first) = downloads.first() else { return Ok(Response::status(500)) };
    Ok(Response::json(json!({"download": first, "downloads": downloads})))
}

/// A pasted list of links, at the default settings.
async fn download_files(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    let urls = body.list("urls");
    if urls.is_empty() {
        return Ok(Response::refusal(400, "URLs must be provided as a non-empty array."));
    }
    if urls.len() > MOST_LINKS {
        let error = format!("A maximum of {MOST_LINKS} URLs may be queued at once.");
        return Ok(Response::refusal(400, &error));
    }
    let kind = Kind::of(body.text("type") == Some("audio"));
    let counts = create::many(app, urls, kind, request.user_uid()).await?;
    let mut answer = json!({"success": true});
    for (name, count) in counts.as_object().into_iter().flatten() {
        answer[name] = count.clone();
    }
    Ok(Response::json(answer))
}

/// What a link is of, for choosing a format.
async fn formats(app: &'static App, request: Request) -> Result<Response> {
    let url = request.body()?.text("url").ok_or_else(|| Error::missing("url"))?;
    let result = match downloads::look_up(app, url, &[], &json!({"forceYtDlp": true})).await {
        Ok(videos) => <[Value; 1]>::try_from(videos).ok().map(|[video]| video),
        Err(queue::Stop::Broken(error)) => return Err(error),
        Err(queue::Stop::Failed { message, .. }) => {
            log::error(message);
            return Ok(Response::json(json!({"result": null, "success": null})));
        }
        Err(queue::Stop::Stopped) => None,
    };
    Ok(Response::json(json!({"result": result, "success": false})))
}

async fn arguments(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    let mut options = options_of(body);
    // The preview is of what the options do, and this is not one that changes the arguments.
    js::remove_path(&mut options, "ignoreArchive");
    if let Some(refusal) = refuse_unsafe(app, &request, &options, body.field("url")).await? {
        return Ok(refusal);
    }
    let asked = Asked {
        url: body.text("url").ok_or_else(|| Error::missing("url"))?,
        kind: body.text("type").unwrap_or(""),
        options: &options,
        owner: request.user_uid(),
    };
    // Those that the settings add are kept from everybody else, as they can hold secrets.
    let may_see_settings = !app.config.multi_user() || request.is_admin();
    Ok(Response::json(json!({"args": args::build(app.config, &asked, may_see_settings)})))
}

async fn list(app: &'static App, request: Request) -> Result<Response> {
    match downloads::list(app, request.body()?, request.user_uid()).await {
        // This route has always said only what is wrong.
        Err(error) if error.exposed => Ok(Response::json(json!({"error": error.message})).with_status(error.status)),
        answer => answer.map(Response::json),
    }
}

async fn get(app: &'static App, request: Request) -> Result<Response> {
    let uid = request.body()?.text("download_uid").unwrap_or("");
    Ok(Response::json(json!({"download": downloads::get(app, uid, request.user_uid()).await?})))
}

async fn kill_all(app: &'static App, _: Request) -> Result<Response> {
    Ok(success(app.processes.kill_all().await))
}

/// The caller's downloads that a filter matches.
fn theirs(app: &App, request: &Request, filter: Filter) -> Filter {
    scoped(app, filter, request.user_uid())
}

/// The download a request names, when it is the caller's.
async fn named(app: &App, request: &Request) -> Result<Option<String>> {
    let uid = request.body()?.text("download_uid").unwrap_or("");
    Ok(queue::uids(app, &theirs(app, request, Filter::by("uid", uid))).await?.pop())
}

async fn clear_some(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    if body.is_truthy("clear_finished") {
        queue::clear_finished(app, theirs(app, &request, Filter::all())).await?;
    }
    if body.is_truthy("clear_paused") {
        queue::clear_all(app, &theirs(app, &request, Filter::by("paused", true))).await?;
    }
    if body.is_truthy("clear_errors") {
        queue::clear_all(app, &theirs(app, &request, Filter::all().when("error", Test::Present))).await?;
    }
    Ok(success(true))
}

async fn clear(app: &'static App, request: Request) -> Result<Response> {
    let Some(uid) = named(app, &request).await? else { return Ok(success(false)) };
    queue::clear(app, &uid).await?;
    Ok(success(true))
}

async fn pause(app: &'static App, request: Request) -> Result<Response> {
    let Some(uid) = named(app, &request).await? else { return Ok(success(false)) };
    queue::pause(app, &uid).await.map(success)
}

async fn pause_all(app: &'static App, request: Request) -> Result<Response> {
    let mut all = true;
    let filter = Filter::by("paused", false).and("finished", false);
    // The newest first, so that none of those that wait starts as others are paused.
    for uid in queue::uids(app, &theirs(app, &request, filter)).await?.iter().rev() {
        all &= queue::pause(app, uid).await?;
    }
    Ok(success(all))
}

async fn resume(app: &'static App, request: Request) -> Result<Response> {
    let Some(uid) = named(app, &request).await? else { return Ok(success(false)) };
    queue::resume(app, &uid).await.map(success)
}

async fn resume_all(app: &'static App, request: Request) -> Result<Response> {
    let mut all = true;
    let filter = Filter::by("paused", true).when("error", Test::Missing);
    for uid in queue::uids(app, &theirs(app, &request, filter)).await? {
        all &= queue::resume(app, &uid).await?;
    }
    Ok(success(all))
}

async fn cancel(app: &'static App, request: Request) -> Result<Response> {
    let Some(uid) = named(app, &request).await? else { return Ok(success(false)) };
    queue::cancel(app, &uid).await.map(success)
}

async fn restart(app: &'static App, request: Request) -> Result<Response> {
    let new = match named(app, &request).await? {
        Some(uid) => create::restart(app, &uid).await?,
        None => None,
    };
    let uid = new.as_ref().map(|new| new.value("uid"));
    Ok(Response::json(json!({"success": new.is_some(), "new_download_uid": uid})))
}

async fn retry_duplicate(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    let overwrite = body.text("action") == Some("overwrite");
    if overwrite && !auth::may(app, &request, "filemanager").await? {
        return Ok(Response::status(403));
    }
    let new = if overwrite || body.text("action") == Some("copy") {
        let uid = body.text("download_uid").unwrap_or("");
        create::retry_duplicate(app, uid, overwrite, request.user_uid()).await?
    } else {
        None
    };
    Ok(match new {
        Some(download) => Response::json(json!({"download": download})),
        None => Response::refusal(400, "This skipped duplicate is no longer available to retry."),
    })
}
