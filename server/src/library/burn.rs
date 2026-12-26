//! Links that work once.
//!
//! A share link is another name for the player, so whoever opens it needs the whole app. These
//! are for sending to somebody outside of it. Asking for one does not use it up, as chat apps
//! fetch every link they show. Pressing Play does: it erases the slug, so that a used link finds
//! nothing, as one that never existed does. The record goes on as the view of the browser that
//! pressed Play, known by a cookie it was given with the page, until the view expires.

use super::shares::{self, BURN_LINKS};
use super::{files, playlists};
use crate::app::App;
use crate::db::Filter;
use crate::error::Result;
use crate::js::{self, Fields};
use crate::log;
use crate::media::paths;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// 131 bits. Unlike a share link's id, knowing this one is all it takes.
pub const SLUG_LENGTH: usize = 22;
/// How much longer than the video runs its viewer has to watch it, for pausing and going back.
const VIEW_MARGIN_MS: f64 = 6.0 * 60.0 * 60.0 * 1000.0;

pub fn is_enabled(app: &App) -> bool {
    app.config.get("ytdl_allow_burn_links") == Value::Bool(true)
}

/// Makes a link to a file or a playlist of the owner's, or gives None when there is no such
/// thing. It is a new one each time, so that each person it is sent to can open it.
///
/// It does not turn on sharing, which would leave the file open after the link had burned.
pub async fn create(app: &App, request: &Value, owner: Option<&str>) -> Result<Option<Value>> {
    let uid = request.text("uid").unwrap_or("");
    let is_playlist = request.is_truthy("is_playlist");
    let (table, key) = if is_playlist { ("playlists", "id") } else { ("files", "uid") };
    let Some(record) = app.db.get(table, &super::scoped(app, Filter::by(key, uid), owner)).await? else {
        return Ok(None);
    };
    let time = |name: &str| request.field(name).map(js::to_text).as_deref().and_then(shares::seconds_of);
    let start = time("start").filter(|_| !is_playlist);
    let end = time("end").filter(|end| !is_playlist && *end > start.unwrap_or(0.0));
    let slug = shares::random_id(SLUG_LENGTH);
    let expires = shares::limit_expiry(app.config, request.field("expires"));
    let link = json!({
        "uid": js::uuid(),
        "slug": slug,
        "viewer": null,
        "user_uid": record.value("user_uid"),
        "file_uid": (!is_playlist).then_some(uid),
        "playlist_id": is_playlist.then_some(uid),
        "start": start.map(js::number),
        "end": end.map(js::number),
        "created": js::now_ms(),
        "expires": expires,
    });
    app.db.insert(BURN_LINKS, link).await?;
    Ok(Some(json!({"success": true, "link_path": format!("s/burn/{slug}"), "expires": expires})))
}

/// What a view is found by. It takes the link and the cookie both, and is all that is kept of
/// either, so neither can be read back out of the database.
fn view_key(slug: &str, viewer: &str) -> String {
    Sha256::digest(format!("{slug}:{viewer}")).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The view of a browser that pressed Play, while it lasts.
pub async fn view(app: &App, slug: &str, viewer: Option<&str>) -> Result<Option<Value>> {
    let Some(viewer) = viewer else { return Ok(None) };
    let view = app.db.get(BURN_LINKS, &Filter::by("viewer", view_key(slug, viewer))).await?;
    Ok(view.filter(|view| !shares::has_expired(view.field("expires"))))
}

/// A file a link opens. Its position is what the pages name it by.
pub struct Item {
    pub position: usize,
    pub file: Value,
}

async fn playlist_uids(app: &App, link: &Value) -> Result<Vec<Value>> {
    let id = link.text("playlist_id").unwrap_or("");
    let playlist = playlists::get(app, id, link.filled("user_uid"), false).await?;
    Ok(playlist.map(|playlist| playlist.list("uids").to_vec()).unwrap_or_default())
}

/// The files a link opens. A playlist's are read as they are now, and keep their place when
/// another is gone.
pub async fn items(app: &App, link: &Value) -> Result<Vec<Item>> {
    let owner = link.filled("user_uid");
    if let Some(uid) = link.filled("file_uid") {
        let file = files::get(app, uid, owner).await?;
        return Ok(file.map(|file| Item { position: 0, file }).into_iter().collect());
    }
    let uids = playlist_uids(app, link).await?;
    let found = files::by_uids(app, &uids, owner).await?;
    let find = |uid: &Value| found.iter().find(|file| file.field("uid") == Some(uid)).cloned();
    let items = uids.iter().enumerate().filter_map(|(position, uid)| Some(Item { position, file: find(uid)? }));
    Ok(items.collect())
}

/// One file, without reading the rest of a playlist: the player asks for each part of it.
pub async fn file(app: &App, link: &Value, position: usize) -> Result<Option<Value>> {
    let uid = match link.filled("file_uid") {
        Some(uid) => Some(uid.to_string()),
        None => playlist_uids(app, link).await?.get(position).and_then(Value::as_str).map(String::from),
    };
    let Some(uid) = uid else { return Ok(None) };
    let file = files::get(app, &uid, link.filled("user_uid")).await?;
    Ok(file.filter(|file| is_playable(app, file)))
}

fn is_playable(app: &App, file: &Value) -> bool {
    file.filled("path").is_some_and(|path| paths::is_servable(app.config, path, file.filled("user_uid")))
}

/// A link nobody has used yet, with what it opens. One whose files are gone is not used up for
/// nothing.
pub async fn unused(app: &App, slug: &str) -> Result<Option<(Value, Vec<Item>)>> {
    let link = app.db.get(BURN_LINKS, &Filter::by("slug", slug)).await?;
    let Some(link) = link.filter(|link| !shares::has_expired(link.field("expires"))) else { return Ok(None) };
    let items = items(app, &link).await?;
    Ok(items.iter().any(|item| is_playable(app, &item.file)).then_some((link, items)))
}

/// Pressing Play: uses the link up, and gives when the view it became ends. Pressed twice, the
/// second finds the view and not the link.
pub async fn play(app: &App, slug: &str, viewer: &str) -> Result<Option<f64>> {
    // One at a time, so that two people pressing Play together do not both find the link there.
    let _turn = app.burning.lock().await;
    if let Some(view) = view(app, slug, Some(viewer)).await? {
        return Ok(js::finite(view.field("expires")));
    }
    let Some((link, items)) = unused(app, slug).await? else { return Ok(None) };
    let seconds: f64 = items.iter().map(|item| files::seconds(&item.file).max(0.0)).sum();
    let expires = js::now_ms() as f64 + VIEW_MARGIN_MS + seconds * 1000.0;
    let view = json!({"slug": null, "viewer": view_key(slug, viewer), "expires": js::number(expires)});
    app.db.update(BURN_LINKS, &Filter::by("uid", link.value("uid")), view).await?;
    log::verbose(format!("Burn link {} was opened, and no longer works.", link.text("uid").unwrap_or("")));
    Ok(Some(expires))
}
