//! Media, and the pictures and subtitles that go with it.

use super::{library, routes};
use crate::app::App;
use crate::auth::Guard;
use crate::db::Filter;
use crate::error::{Error, Result};
use crate::http::{Request, Response, attachment, decode_component, files as sending};
use crate::js::{self, Fields};
use crate::library::copies::Copy;
use crate::library::{files, playback, playlists, scoped, trickplay as images};
use crate::media::{paths, sidecar};
use crate::zip::Archive;
use crate::{data, feed, log, subscriptions};
use http::{HeaderMap, HeaderValue, header};
use serde_json::{Map, Value, json};
use std::path::Path;

routes! {
    GET "/api/stream" Guard::STREAM.of_library() => stream;
    GET "/api/streamSubtitle" Guard::SHARED.of_library() => subtitle;
    GET "/api/thumbnail/:uid" Guard::SIGNED_IN.of_library() => thumbnail;
    GET "/api/trickplay" Guard::SHARED.of_library() => trickplay;
    GET "/api/subscriptionArtwork/:sub_id" Guard::may("subscriptions") => artwork;
    POST "/api/downloadFileFromServer" Guard::SHARED => download;
    GET "/api/rss" Guard::SIGNED_IN => rss;
}

fn plain(status: u16, text: &str) -> Result<Response> {
    Ok(Response::text(text.to_string()).with_status(status))
}

/// Whose media a request without a playback link is for.
fn whose(request: &Request) -> Option<&str> {
    request.library_uid().or_else(|| request.query.filled("uuid"))
}

async fn stream(app: &'static App, request: Request) -> Result<Response> {
    let response = stream_file(app, &request).await?;
    Ok(if request.playback.is_some() { playback::private(response) } else { response })
}

async fn stream_file(app: &App, request: &Request) -> Result<Response> {
    let (uid, owner) = match &request.playback {
        Some(playback) => (playback.uid.as_str(), playback.owner.as_deref()),
        None => (request.query.text("uid").unwrap_or(""), whose(request)),
    };
    if uid.is_empty() {
        return plain(400, "Missing media uid");
    }
    let not_found = || plain(404, "Media file not found");
    let Some(file) = files::requested(app, Some(uid), owner, request.query.text("sub_id")).await? else {
        log::warn(format!("Stream lookup failed for UID {}.", log::quote(uid)));
        return not_found();
    };
    let Some(path) = file.filled("path") else { return not_found() };
    // The path comes out of a record, so it is checked where it is turned into a read.
    if !paths::is_servable(app.config, path, file.filled("user_uid")) {
        log::error(format!(
            "Refusing to stream {uid}: its path is not a regular file inside its owner's media folder."
        ));
        return not_found();
    }
    let mut path = path.to_string();
    // Nothing is started here. Making the link did that, and the player asks again until the copy
    // is there.
    if request.playback.as_ref().is_some_and(|playback| playback.transcode) {
        path = match app.copies.find(uid) {
            Copy::Ready(copy) => copy,
            Copy::Pending => return Ok(plain(503, "Transcoding in progress")?.with(header::RETRY_AFTER, "10")),
            Copy::Failed => return plain(500, "Transcoding failed"),
            Copy::Missing => return plain(404, "Transcoded copy not found"),
        };
    }
    let fallback = if request.query.text("type") == Some("audio") { "audio/mpeg" } else { "video/mp4" };
    sending::send_media(request, Path::new(&path), data::mime_lookup(&path).unwrap_or(fallback)).await
}

async fn subtitle(app: &'static App, request: Request) -> Result<Response> {
    let uid = request.query.text("uid").unwrap_or("");
    if uid.is_empty() {
        return plain(400, "Missing media uid");
    }
    let track = request.query.text("index").map_or(0.0, js::text_to_number);
    let track = if track.fract() == 0.0 && track >= 0.0 { track as usize } else { 0 };
    let Some(file) = files::requested(app, Some(uid), whose(&request), request.query.text("sub_id")).await? else {
        log::warn(format!("Subtitle stream lookup failed for UID {}.", log::quote(uid)));
        return plain(404, "Subtitle track not found");
    };
    let sent = match sidecar::subtitle(app.config, &file, track).await {
        Some(path) => {
            let mut headers = HeaderMap::new();
            headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/vtt; charset=utf-8"));
            sending::send_file(&request, Path::new(&path), headers).await?
        }
        None => None,
    };
    sent.map_or_else(|| plain(404, "Subtitle track not found"), Ok)
}

/// One answer for a file that is not there, one that is somebody else's, and one whose record
/// points where it should not, so that it does not tell which uids there are.
async fn thumbnail(app: &'static App, request: Request) -> Result<Response> {
    let path = files::thumbnail(app, request.param("uid"), request.library_uid()).await?;
    picture(&request, path.as_deref().map(Path::new)).await
}

/// One sheet of a video's trickplay images, for whoever may watch it.
async fn trickplay(app: &'static App, request: Request) -> Result<Response> {
    // A share link has no account, and names the owner beside the file.
    let owner = if request.user.is_some() { request.library_uid() } else { request.query.filled("uuid") };
    if app.config.multi_user() && owner.is_none() {
        return Ok(Response::status(404));
    }
    let file = files::get(app, request.query.text("uid").unwrap_or(""), owner).await?;
    let path = file.and_then(|file| images::sheet(app, &file, request.query.text("sheet")?));
    picture(&request, path.as_deref()).await
}

async fn artwork(app: &'static App, request: Request) -> Result<Response> {
    let path = subscriptions::artwork(app, request.param("sub_id"), request.user_uid()).await?;
    picture(&request, path.as_deref()).await
}

async fn picture(request: &Request, path: Option<&Path>) -> Result<Response> {
    let sent = match path {
        Some(path) => sending::send_file(request, path, HeaderMap::new()).await?,
        None => None,
    };
    Ok(sent.unwrap_or_else(|| Response::status(404)))
}

async fn download(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    let uid = body.filled("uid");
    let owner = request.user_uid().or_else(|| body.filled("uuid"));
    if let Some(id) = body.filled("playlist_id") {
        let Some(playlist) = playlists::get(app, id, owner, false).await? else { return Ok(Response::status(404)) };
        let files = files::by_uids(app, playlist.list("uids"), owner).await?;
        return archive(app, playlist.text("name").unwrap_or(""), &files, owner);
    }
    if let Some(id) = body.filled("sub_id").filter(|_| uid.is_none()) {
        let owner = request.user_uid();
        let found = subscriptions::get(app, Some(id), None, false, owner).await?;
        let Some((subscription, _)) = found else { return Ok(Response::status(404)) };
        let files = app.db.find("files", &scoped(app, Filter::by("sub_id", id), owner)).await?;
        return archive(app, subscription.text("name").unwrap_or(""), &files, owner);
    }
    let file = files::requested(app, uid, owner, body.text("sub_id")).await?;
    let Some(path) = file.as_ref().and_then(|file| file.filled("path")) else { return Ok(Response::status(404)) };
    if !paths::is_servable(app.config, path, file.as_ref().and_then(|file| file.filled("user_uid"))) {
        let uid = uid.unwrap_or("");
        log::error(format!("Refusing to send {uid}: its path is not a regular file inside its owner's media folder."));
        return Ok(Response::status(404));
    }
    Ok(sending::send_file(&request, Path::new(path), HeaderMap::new()).await?.unwrap_or_else(|| Response::status(404)))
}

/// Sends files as one, named after what they are of.
fn archive(app: &App, name: &str, files: &[Value], owner: Option<&str>) -> Result<Response> {
    let mut found = Vec::new();
    for file in files {
        let path = file.text("path").unwrap_or("");
        if paths::is_servable(app.config, path, file.filled("user_uid").or(owner)) {
            found.push(path.to_string());
        } else {
            log::error(format!(
                "Leaving {path} out of the archive: it is not a regular file inside its owner's media folder."
            ));
        }
    }
    let mut response = Response::empty(200)
        .with(header::CONTENT_TYPE, "application/zip")
        .with(header::CONTENT_DISPOSITION, attachment(&format!("{name}.zip")));
    response.body = Archive::of(&found)?.into_body();
    Ok(response)
}

/// What the feed is asked for. Its address holds text alone, so each is read out of that.
fn feed_listing(query: &Map<String, Value>) -> Result<Value> {
    let bad = |name: &str| Error::refused(400, format!("{name} could not be read"));
    // The page that makes the address encodes these before they become part of it, so once more
    // than a query is.
    let decode = |name: &str, text: &str| decode_component(text).map_err(|_| bad(name));
    let mut asked = Map::new();
    if let Some(kind) = query.filled("file_type_filter") {
        asked.insert("file_type_filter".into(), kind.into());
    }
    for name in ["text_search", "sub_id"] {
        if let Some(text) = query.filled(name) {
            asked.insert(name.into(), decode(name, text)?.into());
        }
    }
    let sort = match query.filled("sort") {
        Some(sort) => js::parse(&decode("sort", sort)?).map_err(|_| bad("sort"))?,
        None => json!({"by": "registered", "order": -1}),
    };
    asked.insert("sort".into(), sort);
    if let Some(range) = query.get("range") {
        let range = range.as_array().filter(|range| range.len() == 2).ok_or_else(|| bad("range"))?;
        let range = range.iter().map(|part| js::number(js::parse_int(part.as_str().unwrap_or("")))).collect();
        asked.insert("range".into(), Value::Array(range));
    }
    asked.insert("favorite_filter".into(), (query.text("favorite_filter") == Some("true")).into());
    let categories = match query.get("category_filter_uids") {
        Some(Value::Array(uids)) => uids.iter().filter_map(Value::as_str).collect(),
        Some(Value::String(uids)) => uids.split(',').collect(),
        _ => Vec::new(),
    };
    let categories = categories.into_iter().map(|uid| decode("category_filter_uids", uid).map(Value::from));
    let categories = categories.collect::<Result<Vec<_>>>()?;
    asked.insert("category_filter_uids".into(), categories.into());
    Ok(asked.into())
}

async fn rss(app: &'static App, request: Request) -> Result<Response> {
    if !app.config.is_on("ytdl_enable_rss_feed") {
        log::error("RSS feed is disabled! It must be enabled in the settings before it can be generated.");
        return Ok(Response::status(403));
    }
    let listing = library::listing(&feed_listing(&request.query)?);
    // Whose feed it is follows from who asks, and never from the address.
    let (files, _) = files::list(app, &listing, request.user_uid()).await?;
    Ok(Response::html(feed::write(app, &files)).with(header::CONTENT_TYPE, "application/rss+xml; charset=utf-8"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_feed_address() {
        let query = |value: Value| feed_listing(value.as_object().unwrap());
        let asked = query(json!({"range": ["0", "5"], "category_filter_uids": "a,b"})).unwrap();
        assert_eq!((&asked["range"], &asked["category_filter_uids"]), (&json!([0, 5]), &json!(["a", "b"])));
        assert_eq!(asked["sort"]["by"], "registered");
        let asked =
            query(json!({"text_search": "100%25%20caf%C3%A9", "sort": "%7B%22by%22%3A%22title%22%7D"})).unwrap();
        assert_eq!((&asked["text_search"], &asked["sort"]["by"]), (&json!("100% café"), &json!("title")));
        assert!(
            query(json!({"sort": "{"})).is_err()
                && query(json!({"sub_id": "%"})).is_err()
                && query(json!({"range": "5"})).is_err()
        );
    }
}
