//! Keeping a playlist of the library in step with one from elsewhere.

use super::downloads::success;
use super::routes;
use crate::app::App;
use crate::auth::Guard;
use crate::error::{Error, Result};
use crate::http::{Request, Response};
use crate::js::Fields;
use crate::syncs::{self, Source};
use crate::tasks;
use serde_json::{Value, json};

routes! {
    POST "/api/getSpotifyPlaylist" Guard::SIGNED_IN => read_spotify;
    POST "/api/syncSpotifyPlaylist" Guard::SIGNED_IN => sync_spotify;
    POST "/api/removeSpotifySync" Guard::may("tasks_manager") => remove_spotify;
    POST "/api/getYouTubePlaylist" Guard::SIGNED_IN => read_youtube;
    POST "/api/syncYouTubePlaylist" Guard::SIGNED_IN => sync_youtube;
    POST "/api/removeYouTubeSync" Guard::may("tasks_manager") => remove_youtube;
}

async fn read_spotify(app: &'static App, request: Request) -> Result<Response> {
    read(app, &request, Source::Spotify).await
}

async fn read_youtube(app: &'static App, request: Request) -> Result<Response> {
    read(app, &request, Source::YouTube).await
}

async fn sync_spotify(app: &'static App, request: Request) -> Result<Response> {
    sync(app, &request, Source::Spotify).await
}

async fn sync_youtube(app: &'static App, request: Request) -> Result<Response> {
    sync(app, &request, Source::YouTube).await
}

async fn remove_spotify(app: &'static App, request: Request) -> Result<Response> {
    remove(app, &request, Source::Spotify).await
}

async fn remove_youtube(app: &'static App, request: Request) -> Result<Response> {
    remove(app, &request, Source::YouTube).await
}

/// The link a request holds and the playlist it is to.
fn playlist(body: &Value, source: Source) -> Result<(&str, String)> {
    let link = body.text("url").unwrap_or("");
    let id = source.id_in(link);
    let refuse = || Error::refused(400, format!("That is not a {} playlist link.", source.label()));
    id.map(|id| (link, id)).ok_or_else(refuse)
}

/// A playlist for the dialog that asks how to sync it, with the sync the caller has of it.
async fn read(app: &'static App, request: &Request, source: Source) -> Result<Response> {
    let (_, id) = playlist(request.body()?, source)?;
    let playlist = source.read(app, &id).await?;
    let sync = syncs::find(app, source, &id, request.user_uid()).await?;
    Ok(Response::json(json!({
        "success": true,
        "playlist": syncs::describe_playlist(source, &playlist),
        "sync": sync.map(|sync| syncs::describe(&sync, None)),
    })))
}

/// Makes the sync of a playlist, or finds the one there is, and runs it.
async fn sync(app: &'static App, request: &Request, source: Source) -> Result<Response> {
    let body = request.body()?;
    let (link, id) = playlist(body, source)?;
    let kind = syncs::kind_named(body.text("type"));
    let kind = kind.ok_or_else(|| Error::refused(400, "The type has to be audio or video."))?;
    let playlist = source.read(app, &id).await?;
    let (sync, created) = syncs::set(app, source, &playlist, kind, request.user_uid(), link).await?;
    let key = syncs::give_task(app, source, &sync).await?;
    let has_started = tasks::run_for_request(app, &key).await?;
    Ok(Response::json(json!({
        "success": true,
        "created": created,
        "already_running": !has_started,
        "task_key": key,
        "playlist": syncs::describe_playlist(source, &playlist),
        "sync": syncs::describe(&sync, None),
    })))
}

async fn remove(app: &'static App, request: &Request, source: Source) -> Result<Response> {
    let key = request.body()?.text("task_key").unwrap_or("");
    Ok(success(syncs::remove(app, source, key).await?))
}
