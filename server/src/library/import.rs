//! Making a record for a media file that is on disk.

use super::source::Source;
use super::{delete, duplicates, files, folders, playlists, shares};
use crate::app::App;
use crate::config::Config;
use crate::db::Filter;
use crate::error::Result;
use crate::js::{self, Fields};
use crate::log;
use crate::media::sidecar::Cuts;
use crate::media::{Kind, codecs, paths, probe, sidecar};
use chrono::{DateTime, Local};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::fs;
use std::path::Path;

/// Adds a field, or leaves it out when there is no value for it, as JSON does.
fn put(record: &mut Map<String, Value>, name: &str, value: Option<Value>) {
    if let Some(value) = value {
        record.insert(name.into(), value);
    }
}

fn dashed(date: &str) -> String {
    let part = |start: usize, end: usize| date.get(start..end.min(date.len())).unwrap_or("");
    if date.is_empty() { "N/A".into() } else { format!("{}-{}-{}", part(0, 4), part(4, 6), part(6, 8)) }
}

/// The first part every record has, in the order they have always been written in.
struct Basics {
    id: String,
    title: Option<Value>,
    thumbnail: Option<Value>,
    duration: Option<Value>,
    url: Option<Value>,
    uploader: Option<Value>,
    upload_date: String,
    description: Option<Value>,
    view_count: Option<Value>,
    height: Option<Value>,
    abr: Option<Value>,
}

fn record(basics: Basics, path: &str, kind: Kind, size: u64, source: Option<Source>) -> Map<String, Value> {
    let mut record = Map::new();
    put(&mut record, "id", Some(basics.id.into()));
    put(&mut record, "title", basics.title);
    put(&mut record, "thumbnailURL", basics.thumbnail);
    put(&mut record, "isAudio", Some((kind == Kind::Audio).into()));
    put(&mut record, "duration", basics.duration);
    put(&mut record, "url", basics.url);
    put(&mut record, "uploader", basics.uploader);
    put(&mut record, "size", Some(size.into()));
    put(&mut record, "path", Some(path.into()));
    put(&mut record, "upload_date", Some(basics.upload_date.into()));
    put(&mut record, "description", basics.description);
    put(&mut record, "view_count", basics.view_count);
    put(&mut record, "height", basics.height);
    put(&mut record, "abr", basics.abr);
    let source = source.as_ref();
    put(&mut record, "source_id", Some(source.map(|source| source.id.as_str()).into()));
    put(&mut record, "source_extractor", Some(source.map(|source| source.extractor.as_str()).into()));
    put(&mut record, "duplicate_key", Some(source.map(|source| source.duplicate_key.as_str()).into()));
    put(&mut record, "favorite", Some(false.into()));
    put(&mut record, "source_metadata_checked", Some(true.into()));
    record
}

fn name_of(path: &str) -> String {
    let base = paths::without_extension(path);
    base.rsplit('/').next().unwrap_or(base).to_string()
}

/// From the metadata yt-dlp wrote beside the file.
fn from_info(path: &str, kind: Kind, info: &Value, size: u64) -> Map<String, Value> {
    let field = |name| info.field(name).cloned();
    let basics = Basics {
        id: name_of(path),
        title: field("title"),
        thumbnail: field("thumbnail"),
        duration: Cuts::of(info).duration(info.field("duration")),
        url: field("webpage_url"),
        uploader: field("uploader"),
        upload_date: dashed(
            &info.field("upload_date").filter(|date| js::truthy(date)).map_or(String::new(), js::to_text),
        ),
        description: field("description"),
        view_count: field("view_count"),
        height: field("height"),
        abr: field("abr"),
    };
    record(basics, path, kind, size, Source::of_info(info, kind))
}

/// The address yt-dlp wrote into the file. A comment is free text, so it only counts when all of
/// it is one address.
fn tagged_url(tags: &Map<String, Value>) -> Option<String> {
    ["purl", "comment", "www"].iter().find_map(|name| {
        let text = js::trim(tags.text(name)?);
        let lower = text.to_lowercase();
        let rest = lower.strip_prefix("https://").or_else(|| lower.strip_prefix("http://"))?;
        (!rest.is_empty() && !rest.contains(char::is_whitespace)).then(|| text.to_string())
    })
}

fn tagged_date(tags: &Map<String, Value>) -> Option<String> {
    let date = js::trim(tags.text("date")?);
    if date.len() == 8 && date.bytes().all(|byte| byte.is_ascii_digit()) {
        return Some(dashed(date));
    }
    let start = date.get(..10)?;
    chrono::NaiveDate::parse_from_str(start, "%Y-%m-%d").ok().map(|_| start.to_string())
}

/// From the file alone, for one that has no metadata beside it. Anything downloaded with this
/// app carries its address, title and uploader in it.
async fn from_media(config: &Config, path: &str, kind: Kind, metadata: &fs::Metadata) -> Map<String, Value> {
    let probed = if paths::is_servable(config, path, None) { probe::probe(path).await } else { None };
    let tags = probed.as_ref().map(|probed| probed.tags.clone()).unwrap_or_default();
    let tag = |name| tags.text(name).map(js::trim).filter(|text| !text.is_empty()).map(String::from);
    let streams = probed.as_ref().map_or(&[][..], |probed| &probed.streams);
    let positive = |value: Option<Value>| js::finite(value.as_ref()).filter(|number| *number > 0.0).map(js::number);
    let duration =
        positive(probed.as_ref().map(|probed| js::number(js::opt_to_number(probed.format.field("duration")))));
    let video = streams.iter().find(|stream| stream.text("codec_type") == Some("video"));
    let height = positive(video.and_then(|stream| stream.field("height").cloned())).filter(|_| kind == Kind::Video);
    let (title, url) = (tag("title"), tagged_url(&tags));
    let id = name_of(path);
    // Without a date in it, the file's own is the closest there is to when the video is from.
    let modified = metadata.modified().ok().map(|time| DateTime::<Local>::from(time).format("%Y-%m-%d").to_string());
    let told_something = title.is_some() || url.is_some() || duration.is_some();
    let basics = Basics {
        title: Some(title.unwrap_or_else(|| id.clone()).into()),
        id,
        thumbnail: Some("".into()),
        duration: Some(duration.unwrap_or_else(|| 0.into())),
        uploader: Some(tag("artist").unwrap_or_default().into()),
        upload_date: tagged_date(&tags).or(modified).unwrap_or_else(|| "N/A".into()),
        description: Some(tags.text("description").unwrap_or("").into()),
        view_count: Some(0.into()),
        height: Some(height.into()),
        abr: Some(Value::Null),
        url: Some(url.clone().unwrap_or_default().into()),
    };
    let source = url.and_then(|url| Source::of_url(&url, kind));
    let mut record = record(basics, path, kind, metadata.len(), source);
    put(&mut record, "imported_without_metadata", Some((!told_something).into()));
    if probed.is_some() {
        record.extend(codecs::of_streams(streams));
    }
    record
}

/// The codecs the file itself says it is in.
async fn probed_codecs(config: &Config, path: &str) -> Option<Map<String, Value>> {
    let probed = if paths::is_servable(config, path, None) { probe::probe(path).await } else { None };
    probed.filter(|probed| !probed.streams.is_empty()).map(|probed| codecs::of_streams(&probed.streams))
}

/// The codecs of a file, or nothing when there is no telling. Its metadata is asked last, as that
/// only says what was downloaded, and the file can have been encoded again since.
pub async fn codecs(config: &Config, path: &str, kind: Kind) -> Map<String, Value> {
    match probed_codecs(config, path).await {
        Some(codecs) => codecs,
        None => codecs::of_info(&sidecar::readable_info(path, kind)).unwrap_or_default(),
    }
}

/// What is known of a file that is on disk, as its record has it.
async fn describe(app: &App, path: &str, kind: Kind, info: Option<&Value>) -> Result<Map<String, Value>> {
    let config = app.config;
    let metadata = fs::metadata(path)?;
    let mut record = match info {
        Some(info) => {
            let mut record = from_info(path, kind, info, metadata.len());
            let codecs = probed_codecs(config, path).await.or_else(|| codecs::of_info(info));
            record.extend(codecs.unwrap_or_default());
            record
        }
        None => from_media(config, path, kind, &metadata).await,
    };
    sidecar::open_permissions(config, path, kind);
    put(&mut record, "thumbnailPath", Some(sidecar::thumbnail(path).into()));
    put(&mut record, "clip", info.and_then(sidecar::clip_of));
    Ok(record)
}

/// Adds the record of a file to the library, and gives it.
async fn add(
    app: &App,
    path: &str,
    kind: Kind,
    mut record: Map<String, Value>,
    owner: Option<&str>,
    subscription: Option<&str>,
) -> Result<Value> {
    put(&mut record, "user_uid", owner.map(Value::from));
    put(&mut record, "sub_id", subscription.map(Value::from));
    put(&mut record, "uid", Some(js::uuid().into()));
    put(&mut record, "share_id", Some(shares::new_id().into()));
    put(&mut record, "registered", Some(js::now_ms().into()));
    let record = Value::Object(record);
    app.db.replace("files", &Filter::by("path", path), record.clone()).await?;
    if let Some(subscription) = subscription {
        playlists::sync_subscription(app, subscription, owner, record.text("uid")).await;
    }
    drop_info(app.config, path, kind)?;
    Ok(record)
}

/// Removes the metadata beside a file, unless the settings have it kept.
fn drop_info(config: &Config, path: &str, kind: Kind) -> Result<()> {
    if config.is_on("ytdl_include_metadata") { Ok(()) } else { sidecar::delete_info(config, path, kind) }
}

/// Registers a file that was found on disk.
pub async fn register(
    app: &App,
    path: &str,
    kind: Kind,
    owner: Option<&str>,
    subscription: Option<&str>,
) -> Result<Value> {
    let info = sidecar::info(path, kind)?.filter(js::truthy);
    let record = describe(app, path, kind, info.as_ref()).await?;
    add(app, path, kind, record, owner, subscription).await
}

/// What a download says of the file it registers.
pub struct Downloaded<'a> {
    pub path: &'a str,
    pub kind: Kind,
    pub owner: Option<&'a str>,
    pub subscription: Option<&'a str>,
    /// The name and uid of its category, or null.
    pub category: Value,
    /// The file it takes the place of.
    pub replacing: Option<&'a str>,
}

/// Registers a file that was just downloaded, which has its metadata beside it. None when it
/// does not, or when it cannot take the place of the file it is to replace.
pub async fn register_download(app: &App, file: &Downloaded<'_>) -> Result<Option<Value>> {
    let (path, kind) = (file.path, file.kind);
    let Some(info) = sidecar::info(path, kind)?.filter(js::truthy).filter(|_| Path::new(path).exists()) else {
        log::error(format!("Could not find associated JSON file for {} file {path}", kind.name()));
        return Ok(None);
    };
    let mut record = describe(app, path, kind, Some(&info)).await?;
    if let Some(uid) = file.replacing {
        let replaced = replace(app, file, record, uid).await?;
        drop_info(app.config, path, kind)?;
        return Ok(replaced);
    }
    put(&mut record, "category", Some(file.category.clone()).filter(js::truthy));
    add(app, path, kind, record, file.owner, file.subscription).await.map(Some)
}

/// What of a record a new copy of its file changes. What the old one had and the new one lacks
/// goes, as it is not true of it any more.
fn replacing(existing: &Value, mut changes: Map<String, Value>) -> Map<String, Value> {
    changes.shift_remove("favorite");
    for name in ["thumbnailURL", "duration", "uploader", "description", "view_count", "height", "abr", "clip"] {
        if existing.is_truthy(name) {
            changes.entry(name).or_insert(Value::Null);
        }
    }
    changes
}

/// Has the record of a file be of a new copy of it, and removes the old one. Everything that is
/// not about the media stays: its uid, which other records name, and what was done with it.
async fn replace(app: &App, file: &Downloaded<'_>, changes: Map<String, Value>, uid: &str) -> Result<Option<Value>> {
    let Some(existing) = files::get(app, uid, file.owner).await? else { return Ok(None) };
    let old_path = existing.text("path").unwrap_or("").to_string();
    let base = |path: &str| paths::comparable(paths::without_extension(path));
    let is_its_copy = existing.filled("user_uid") == file.owner
        && existing.is_truthy("isAudio") == (file.kind == Kind::Audio)
        && base(&old_path) != base(file.path)
        && paths::is_servable(app.config, file.path, file.owner)
        && fs::metadata(file.path)?.len() > 0
        && duplicates::key_of(&existing).is_some_and(|key| changes.text("duplicate_key") == Some(&key));
    if !is_its_copy {
        return Ok(None);
    }
    let changes = replacing(&existing, changes);
    app.db.update("files", &Filter::by("uid", uid), changes.clone().into()).await?;
    let mut replaced = existing.as_object().cloned().unwrap_or_default();
    replaced.extend(changes);

    // Two records can be of the same media, in libraries from before that was looked for.
    let others = app.db.find("files", &Filter::all()).await?;
    let in_use = others.iter().filter_map(|other| other.text("path")).any(|path| base(path) == base(&old_path));
    if !in_use && !delete::replaced(app, &old_path, file.kind, file.owner) {
        log::warn(format!("Replaced file '{uid}', but could not remove all of its old media and sidecars."));
    }
    Ok(Some(replaced.into()))
}

/// Adds every media file that is in the download folders and not in the library.
pub async fn unregistered(app: &App) -> Result<Vec<Value>> {
    let known = app.db.page("files", &Filter::all(), None, None).await?;
    let mut known: HashSet<String> =
        known.iter().filter_map(|file| file.filled("path")).map(paths::comparable).collect();
    let mut imported = Vec::new();
    for folder in folders::distinct(folders::all(app).await?) {
        let (path, kind) = (folder.path.clone(), folder.kind);
        let found = tokio::task::spawn_blocking(move || paths::find(&path, &[kind.extension()])).await?;
        for path in found {
            if !known.insert(paths::comparable(&path)) {
                continue;
            }
            match register(app, &path, kind, folder.owner.as_deref(), folder.subscription.as_deref()).await {
                Ok(file) => {
                    log::verbose(format!("Added discovered file to the database: {}", js::to_text(&file.value("id"))));
                    imported.push(file.value("uid"));
                }
                Err(error) => log::error(format!("Failed to import {path} automatically: {error}")),
            }
        }
    }
    Ok(imported)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_what_the_file_says_about_itself() {
        let tags = |value: Value| value.as_object().unwrap().clone();
        let url = |value| tagged_url(&tags(value));
        assert_eq!(url(json!({"comment": " https://a.b/c "})).as_deref(), Some("https://a.b/c"));
        assert_eq!(url(json!({"comment": "see https://a.b/c"})), None);
        assert_eq!(url(json!({"comment": "https://a.b/c d", "www": "HTTP://x"})).as_deref(), Some("HTTP://x"));
        let date = |date: &str| tagged_date(&tags(json!({"date": date})));
        assert_eq!(date("20240102").as_deref(), Some("2024-01-02"));
        assert_eq!(date("2024-01-02T03:04:05Z").as_deref(), Some("2024-01-02"));
        assert_eq!(date("2024"), None);
        assert_eq!(dashed(""), "N/A");
    }

    #[test]
    fn a_new_copy_takes_nothing_from_the_old_one() {
        let old = json!({"uid": "u", "title": "Old", "height": 1080, "favorite": true, "abr": null, "views": 3});
        let new = json!({"title": "New", "favorite": false, "size": 9}).as_object().unwrap().clone();
        assert_eq!(Value::Object(replacing(&old, new)), json!({"title": "New", "size": 9, "height": null}));
    }

    #[test]
    fn a_record_leaves_out_what_the_metadata_lacks() {
        let info = json!({"id": "x", "extractor": "generic", "title": "T", "duration": 5, "height": null});
        let record = Value::Object(from_info("/v/a.b.mp4", Kind::Video, &info, 9));
        assert_eq!(record["id"], "a.b");
        assert_eq!(record["duplicate_key"], "generic:x:video");
        assert_eq!(record["upload_date"], "N/A");
        assert!(record.get("uploader").is_none() && record["height"].is_null());
    }
}
