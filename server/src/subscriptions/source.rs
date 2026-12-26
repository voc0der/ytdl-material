//! What a channel or playlist says of itself: its name, its id and its picture.

use super::{Halt, TABLE, arguments};
use crate::app::App;
use crate::db::Filter;
use crate::error::{Error, Result};
use crate::http::client;
use crate::js::{self, Fields};
use crate::log;
use crate::media::paths;
use crate::ytdlp::{Listener, Stoppable};
use http::header;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::time::Duration;

/// The picture is a copy of something the source can always give again, so it is kept with the
/// app's own data and not with the media.
const FOLDER: &str = "appdata/subscription_artwork";
const TIMEOUT: Duration = Duration::from_secs(20);
const LARGEST: usize = 10 * 1024 * 1024;
/// A name and a picture rarely change, so a check asks for them this often at most.
const DAY: i64 = 24 * 60 * 60 * 1000;

/// Where a subscription's picture is kept, if it has one. The name comes out of a record, so it is
/// held to the shape it is given here.
pub fn artwork_path(subscription: &Value) -> Option<PathBuf> {
    let name = subscription.text("artwork_file")?;
    let (stem, extension) = name.rsplit_once('.')?;
    (is_plain(stem) && ["jpg", "png", "webp"].contains(&extension)).then(|| PathBuf::from(FOLDER).join(name))
}

fn is_plain(name: &str) -> bool {
    !name.is_empty() && name.chars().all(|char| char.is_ascii_alphanumeric() || char == '-' || char == '_')
}

fn has_artwork(subscription: &Value) -> bool {
    artwork_path(subscription).is_some_and(|path| path.exists())
}

/// The picture that stands for a subscription, or None rather than a guess. A channel is its
/// avatar: the largest square one, which leaves out the banners beside it. A playlist is its own
/// cover, the largest there is.
fn pick_artwork(info: &Value, is_playlist: bool) -> Option<&str> {
    let is_web = |url: &&str| {
        let url = url.to_lowercase();
        url.starts_with("http://") || url.starts_with("https://")
    };
    let size = |picture: &Value, name: &str| js::numeric(picture.field(name)).unwrap_or(0.0);
    let pictures = info.list("thumbnails").iter().filter(|picture| picture.text("url").filter(is_web).is_some());
    if is_playlist {
        let areas = pictures.map(|picture| (size(picture, "width") * size(picture, "height"), picture));
        return first_largest(areas).or(info.text("thumbnail").filter(is_web));
    }
    let all: Vec<&Value> = pictures.collect();
    let is_square = |picture: &&&Value| {
        let (width, height) = (size(picture, "width"), size(picture, "height"));
        width > 0.0 && width == height
    };
    let squares = all.iter().filter(is_square).map(|picture| (size(picture, "width"), *picture));
    let named = || all.iter().find(|picture| picture.text("id").is_some_and(|id| id.contains("avatar")));
    first_largest(squares).or_else(|| named()?.text("url"))
}

/// The first of those that are as large as any.
fn first_largest<'a>(pictures: impl Iterator<Item = (f64, &'a Value)>) -> Option<&'a str> {
    let largest = pictures.reduce(|best, next| if next.0 > best.0 { next } else { best });
    largest.and_then(|(_, picture)| picture.text("url"))
}

/// Fetches a picture and gives the name of the file it is kept in.
async fn fetch_artwork(subscription: &Value, url: &str) -> Result<String> {
    let id = subscription.text("id").filter(|id| is_plain(id)).ok_or_else(|| Error::new("its id is not one"))?;
    let mut response = client::get(url).await?;
    let kind = response.headers().get(header::CONTENT_TYPE).and_then(|kind| kind.to_str().ok()).unwrap_or("");
    let kind = kind.split(';').next().unwrap_or("").trim().to_lowercase();
    let extension = match kind.as_str() {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/webp" => "webp",
        _ => return Err(Error::new(format!("it was served as '{kind}', not an image"))),
    };
    let mut picture = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        picture.extend_from_slice(&chunk);
        if picture.len() > LARGEST {
            return Err(Error::new("it is too large"));
        }
    }
    let name = format!("{id}.{extension}");
    let path = PathBuf::from(FOLDER).join(&name);
    std::fs::create_dir_all(FOLDER)?;
    // Whole before it is in place, so that no page shows half a picture.
    crate::jsonfile::write_file(&path, picture)?;
    if let Some(before) = artwork_path(subscription).filter(|before| *before != path) {
        let _ = std::fs::remove_file(before);
    }
    Ok(name)
}

/// Changes a subscription, and the copy of it that is at hand.
pub async fn change(app: &App, subscription: &mut Value, changes: Value) -> Result<()> {
    let filter = Filter::by("id", subscription.value("id"));
    for (name, value) in changes.as_object().into_iter().flatten() {
        subscription[name] = value.clone();
    }
    app.db.update(TABLE, &filter, changes).await
}

/// Names a subscription after its source. One whose name is taken gets its id in it, as it would
/// share the folder of the other.
async fn name_after(app: &App, subscription: &mut Value, info: &Value) -> Result<()> {
    let is_playlist = subscription.is_truthy("isPlaylist");
    let names: &[&str] =
        if is_playlist { &["title", "playlist_title", "playlist"] } else { &["uploader", "channel", "title"] };
    let Some(name) = names.iter().find_map(|name| info.filled(name)) else { return Ok(()) };
    let taken = Filter::by("name", name)
        .and("isPlaylist", subscription.value("isPlaylist"))
        .and("user_uid", subscription.value("user_uid"));
    let name = match app.db.get(TABLE, &taken).await? {
        Some(_) => format!("{name} - {}", subscription.text("id").unwrap_or("")),
        None => name.to_string(),
    };
    change(app, subscription, json!({"name": name})).await
}

/// Brings a subscription's name, channel id and picture up to date. Says whether the source
/// answered: without that, all stays as it was.
///
/// Subscribing has it asked for. A check asks once a day at most, or when there is no name, or
/// no picture where there should be one.
pub async fn refresh(
    app: &'static App,
    subscription: &mut Value,
    work: &Stoppable,
    is_new: bool,
) -> std::result::Result<bool, Halt> {
    let now = js::now_ms();
    let asked_at = js::numeric(subscription.field("source_info_checked_at")).unwrap_or(0.0) as i64;
    let lost_artwork = subscription.is_truthy("artwork_file") && !has_artwork(subscription);
    if !is_new && subscription.is_truthy("name") && !lost_artwork && now - asked_at < DAY {
        return Ok(true);
    }
    let arguments = arguments::of_source(app.config, subscription);
    let url = subscription.text("url").unwrap_or("").to_string();
    let fork = arguments::fork(app.config);
    let run = work.run(app, &fork, arguments, &[&url], Listener::default()).await?;
    // Written down whatever came of it, so a source that keeps failing is asked daily and not at
    // every check.
    let mut changes = json!({"source_info_checked_at": now});
    // What it says on the side does not make the record wrong.
    let Some(info) = run.found().and_then(|found| found.iter().find(|item| item.is_object())) else {
        let id = subscription.text("id").unwrap_or("");
        let reason = run.problem("the downloader gave no answer, and no reason.");
        log::error(format!("Failed to retrieve info for subscription {id}: {reason}"));
        change(app, subscription, changes).await?;
        return Ok(false);
    };
    if !subscription.is_truthy("name") {
        name_after(app, subscription, info).await?;
    }
    if let Some(id) = info.text("channel_id").map(js::trim).filter(|id| !id.is_empty()) {
        changes["channel_id"] = id.into();
    }
    let url = pick_artwork(info, subscription.is_truthy("isPlaylist"));
    let is_same = |url: &&str| subscription.text("artwork_source_url") == Some(url) && has_artwork(subscription);
    if let Some(url) = url.filter(|url| !is_same(url)) {
        let fetched = tokio::time::timeout(TIMEOUT, fetch_artwork(subscription, url));
        let fetched = work.unless_stopped(fetched).await?;
        match fetched.unwrap_or_else(|_| Err(Error::new("it took too long"))) {
            Ok(name) => {
                changes["artwork_file"] = name.into();
                changes["artwork_source_url"] = url.into();
                changes["artwork_updated_at"] = js::now_ms().into();
            }
            Err(error) => {
                let name = subscription.text("name").unwrap_or("");
                log::warn(format!("Could not keep the artwork of subscription '{name}': {error}"));
            }
        }
    }
    change(app, subscription, changes).await?;
    Ok(true)
}

/// Removes a subscription's picture.
pub fn remove_artwork(subscription: &Value) {
    if let Some(path) = artwork_path(subscription)
        && let Err(error) = std::fs::remove_file(&path)
        && error.kind() != std::io::ErrorKind::NotFound
    {
        log::warn(format!("Could not remove '{}': {error}", paths::comparable(&path.to_string_lossy())));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_picture_is_the_avatar_or_the_cover() {
        let banner = json!({"id": "banner", "url": "https://img.example/banner", "width": 2560, "height": 424});
        let small = json!({"id": "1", "url": "https://img.example/88", "width": 88, "height": 88});
        let large = json!({"id": "2", "url": "https://img.example/900", "width": 900, "height": 900});
        let named = json!({"id": "avatar_uncropped", "url": "https://img.example/full"});
        let of = |pictures: Value| {
            pick_artwork(&json!({"thumbnails": pictures}), false).map(|url| url.replace("https://img.example/", ""))
        };
        assert_eq!(of(json!([banner, small, large, named])).as_deref(), Some("900"));
        assert_eq!(of(json!([banner, named])).as_deref(), Some("full"));
        assert_eq!(of(json!([banner])), None);
        assert_eq!(of(json!([{"url": "file:///etc/passwd", "width": 10, "height": 10}])), None);

        let covers = json!({"thumbnails": [
            {"url": "https://img.example/320", "width": 320, "height": 180},
            {"url": "https://img.example/800", "width": 800, "height": 450},
        ]});
        assert_eq!(pick_artwork(&covers, true), Some("https://img.example/800"));
        assert_eq!(pick_artwork(&json!({"thumbnail": "https://img.example/c"}), true), Some("https://img.example/c"));
        assert_eq!(pick_artwork(&Value::Null, true), None);
    }

    #[test]
    fn a_picture_s_name_leads_nowhere_else() {
        let path = |name: &str| artwork_path(&json!({"artwork_file": name}));
        assert_eq!(path("a-b_1.png"), Some(PathBuf::from(FOLDER).join("a-b_1.png")));
        for name in ["../a.png", "a.svg", ".png", "a.b.png", "png", ""] {
            assert_eq!(path(name), None, "{name}");
        }
    }
}
