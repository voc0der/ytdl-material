//! Putting downloads in the queue.

use super::args::{self, with_cookies, with_impersonation};
use super::{TABLE, choices, playlist, queue};
use crate::app::App;
use crate::db::{Filter, Sort};
use crate::error::Result;
use crate::js::{self, Fields};
use crate::library::source::Source;
use crate::library::{duplicates, scoped};
use crate::log;
use crate::media::Kind;
use crate::ytdlp;
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use url::Url;

/// Whether an address is one to hand to yt-dlp, which reads files and takes options too.
pub fn is_allowed(url: &str) -> bool {
    let url = js::trim(url);
    !url.starts_with('-') && Url::parse(url).is_ok_and(|url| ["http", "https"].contains(&url.scheme()))
}

/// A download that is asked for.
#[derive(Clone, Default)]
pub struct New<'a> {
    /// Its id, when that has to be known beforehand.
    pub uid: Option<String>,
    pub url: &'a str,
    pub kind: Value,
    pub options: Value,
    pub owner: Option<&'a str>,
    pub subscription: Value,
    pub subscription_name: Value,
    /// What is known of the video already.
    pub info: Value,
    pub paused: bool,
    pub title: Option<String>,
}

impl New<'_> {
    fn record(self) -> Value {
        json!({
            "url": self.url,
            "type": self.kind,
            "title": self.title.unwrap_or_default(),
            "user_uid": self.owner,
            "sub_id": self.subscription,
            "sub_name": self.subscription_name,
            "prefetched_info": self.info,
            "options": self.options,
            "uid": self.uid.unwrap_or_else(js::uuid),
            "step_index": 0,
            "paused": self.paused,
            "running": false,
            "finished_step": true,
            "error": null,
            "error_summary": null,
            "percent_complete": null,
            "playlist_item_progress": null,
            "finished": false,
            "timestamp_start": js::now_ms(),
        })
    }
}

/// Puts one download in the queue. None when its address is not one.
pub async fn one(app: &App, new: New<'_>) -> Result<Option<Value>> {
    if !is_allowed(new.url) {
        log::error(format!(
            "Refusing to queue a download for {}: only http and https URLs are accepted.",
            log::quote(new.url)
        ));
        return Ok(None);
    }
    let record = new.record();
    app.db.insert(TABLE, record.clone()).await?;
    app.queue.wake();
    Ok(Some(record))
}

/// Puts several downloads in the queue at once, in their order, and says how many. One write, as
/// each is one of the whole local database.
pub async fn several(app: &App, downloads: Vec<New<'_>>) -> Result<usize> {
    let times = app.queue.times(downloads.len());
    let is_allowed = |new: &New| {
        let is_allowed = is_allowed(new.url);
        if !is_allowed {
            log::error(format!("Refusing to queue a download for {}.", log::quote(new.url)));
        }
        is_allowed
    };
    let records = downloads.into_iter().filter(is_allowed).zip(times).map(|(new, time)| {
        let mut record = new.record();
        record["timestamp_start"] = time.into();
        record
    });
    let records: Vec<Value> = records.collect();
    let count = records.len();
    if count > 0 {
        app.db.insert_all(TABLE, records).await?;
        app.queue.wake();
    }
    Ok(count)
}

/// The options with others set.
fn with(options: &Value, others: Value) -> Value {
    let mut options = options.as_object().cloned().unwrap_or_default();
    options.extend(others.as_object().cloned().unwrap_or_default());
    options.into()
}

/// Puts what a link is of in the queue: a long playlist in parts, which download at once.
pub async fn all(app: &'static App, new: New<'_>) -> Result<Vec<Value>> {
    if !is_allowed(new.url) {
        return Ok(one(app, new).await?.into_iter().collect());
    }
    let asked = new.options.clone();
    let is_exclusive = playlist::is_exclusive_link(new.url, &asked);
    let options = if is_exclusive {
        let batch = ["playlistBatchId", "ui_uid"].iter().find_map(|name| asked.field(name).filter(|id| js::truthy(id)));
        let batch = batch.map_or_else(js::uuid, js::to_text);
        with(&asked, json!({"playlistExclusive": true, "playlistBatchId": batch}))
    } else {
        with(&asked, json!({}))
    };
    let whole = New { options: options.clone(), ..new.clone() };
    if !playlist::may_split(new.url, &asked) {
        return Ok(one(app, whole).await?.into_iter().collect());
    }
    let Some(listed) = list(app, new.url, &asked).await else {
        return Ok(one(app, whole).await?.into_iter().collect());
    };
    let title = playlist::title(new.url, listed.title.as_deref(), &options, None);
    let configured = js::numeric(Some(&app.config.get("ytdl_playlist_chunk_size"))).unwrap_or(playlist::CHUNK_SIZE);
    let at_once = is_exclusive.then(|| queue::most_of_a_playlist(app.config));
    let size = playlist::chunk_size(listed.entries, configured, at_once);
    let ranges = playlist::ranges(listed.entries, size);
    if listed.entries <= size || ranges.len() <= 1 {
        return Ok(one(app, New { title: Some(title), ..whole }).await?.into_iter().collect());
    }
    log::info(format!(
        "Auto-chunking playlist download for URL '{}' into {} chunks ({} items).",
        new.url,
        ranges.len(),
        listed.entries
    ));
    let mut downloads = Vec::new();
    for (at, range) in ranges.iter().enumerate() {
        let mut additional = args::parse(options.text("additionalArgs").unwrap_or(""));
        additional.extend(["--playlist-items".into(), range.clone()]);
        let options = with(
            &options,
            json!({
                "additionalArgs": additional.join(",,"),
                "playlistChunkRange": range,
                "playlistChunkIndex": at + 1,
                "playlistChunkCount": ranges.len(),
                "playlistChunkTitle": title,
            }),
        );
        let title = playlist::chunk_title(&title, Some(range), (at + 1) as f64, ranges.len() as f64);
        downloads.extend(one(app, New { options, title: Some(title), ..new.clone() }).await?);
    }
    Ok(downloads)
}

struct Listed {
    entries: f64,
    title: Option<String>,
}

/// How many videos a playlist has, without looking into any of them. None when that cannot be
/// told, and it is then downloaded as one.
async fn list(app: &'static App, url: &str, options: &Value) -> Option<Listed> {
    let fork = choices::fork(app.config, options);
    let mut arguments: Vec<String> =
        ["--flat-playlist", "--dump-single-json", "--ignore-errors"].map(String::from).into();
    if url.contains("list=") {
        arguments.push("--yes-playlist".into());
    }
    if let (Some(name), Some(password)) = (options.filled("youtubeUsername"), options.filled("youtubePassword")) {
        arguments.extend(["--username", name, "--password", password].map(String::from));
    }
    let arguments = with_impersonation(app.config, &fork, with_cookies(arguments));
    let run = ytdlp::run(app, &fork, arguments, url).await;
    let found = run.found()?;
    let title = |of: &Value, names: &[&str]| names.iter().find_map(|name| of.filled(name)).map(String::from);
    let count = |of: &Value, name: &str| js::numeric(of.field(name)).unwrap_or(0.0);
    if let Some(playlist) = found.iter().find(|item| item.value("entries").is_array()) {
        let entries = (playlist.list("entries").len() as f64).max(count(playlist, "playlist_count"));
        let title = title(playlist, &["title", "playlist_title", "playlist"]);
        return (entries > 0.0).then_some(Listed { entries, title });
    }
    // Each video by itself, which is how some sites are listed.
    let last = found.iter().map(|video| count(video, "playlist_index")).fold(0.0, f64::max);
    let entries = (found.len() as f64).max(last);
    (found.len() > 1).then(|| Listed { entries, title: title(&found[0], &["playlist_title", "playlist"]) })
}

/// What makes two links the same download: the video, where the link says which it is.
fn key(url: &str, kind: Kind) -> String {
    Source::of_url(url, kind).map_or_else(|| url.to_string(), |source| source.duplicate_key)
}

fn pasted<'a>(url: &'a str, kind: Kind, owner: Option<&'a str>) -> New<'a> {
    // Nobody is asked about each of several hundred.
    let options = json!({"skipDuplicates": true});
    New { url, kind: kind.name().into(), options, owner, ..New::default() }
}

/// Puts a list of links in the queue, leaving out those that are there twice, in the queue
/// already or in the library already. The records go in together, as each write is one of the
/// whole local database.
pub async fn many(app: &'static App, urls: &[Value], kind: Kind, owner: Option<&str>) -> Result<Value> {
    let (mut duplicates, mut invalid) = (0, 0);
    let mut seen = HashSet::new();
    let mut links = Vec::new();
    for url in urls {
        let url = js::trim(url.as_str().unwrap_or(""));
        if !is_allowed(url) {
            invalid += 1;
        } else if !seen.insert(key(url, kind)) {
            duplicates += 1;
        } else {
            links.push(url);
        }
    }
    let mut playlists = Vec::new();
    let mut queued = 0;
    {
        // Two lists pasted at once are not to queue one link each.
        let _one = app.queue.adding.lock().await;
        let filter = Filter::by("finished", false).and("type", kind.name());
        let fields = ["url", "timestamp_start"];
        let waiting = app.db.select(TABLE, &scoped(app, filter, owner), &Sort::ascending(fields[1]), &fields).await?;
        let waiting: HashSet<String> =
            waiting.iter().filter_map(|download| download.text("url")).map(|url| key(url, kind)).collect();
        let known = duplicates::known_links(app, &links, kind, owner).await?;
        let mut found = Vec::new();
        for url in links {
            if waiting.contains(&key(url, kind)) || known.contains(url) {
                duplicates += 1;
            } else if playlist::is_several_by_default(url) {
                playlists.push(url);
            } else {
                found.push(pasted(url, kind, owner));
            }
        }
        queued += several(app, found).await?;
    }
    for url in playlists {
        queued += usize::from(!all(app, pasted(url, kind, owner)).await?.is_empty());
    }
    Ok(json!({"queued_count": queued, "duplicate_count": duplicates, "invalid_count": invalid}))
}

/// Downloads a video again that was skipped, as the library has it: as another copy, or in
/// place of the file there is. None when it is not there to be retried any more.
pub async fn retry_duplicate(app: &App, uid: &str, overwrite: bool, owner: Option<&str>) -> Result<Option<Value>> {
    let _one = app.queue.adding.lock().await;
    let Some(download) = app.db.get(TABLE, &Filter::by("uid", uid).and("user_uid", owner)).await? else {
        return Ok(None);
    };
    let is_one_duplicate = download.is_truthy("finished")
        && download.is_truthy("duplicate_skip_only")
        && !download.is_truthy("sub_id")
        && !download.is_truthy("playlist_item_progress");
    let [Value::String(existing)] = download.list("file_uids") else { return Ok(None) };
    let filter = Filter::by("uid", existing.as_str()).and("user_uid", owner);
    if !is_one_duplicate || app.db.get("files", &filter).await?.is_none() {
        return Ok(None);
    }
    let options = with(
        &download.value("options"),
        json!({
            "ignoreArchive": true,
            "skipDuplicates": false,
            "duplicateAction": if overwrite { "overwrite" } else { "copy" },
            "replaceFileUID": overwrite.then_some(existing),
        }),
    );
    let url = download.text("url").unwrap_or("");
    let new = one(app, New { url, kind: download.value("type"), options, owner, ..New::default() }).await?;
    if new.is_some() {
        queue::clear(app, uid).await?;
    }
    Ok(new)
}

/// Starts a download over, as a new one.
pub async fn restart(app: &App, uid: &str) -> Result<Option<Value>> {
    let Some(download) = app.db.get(TABLE, &Filter::by("uid", uid)).await? else { return Ok(None) };
    queue::clear(app, uid).await?;
    let new = New {
        uid: None,
        url: download.text("url").unwrap_or(""),
        kind: download.value("type"),
        options: download.field("options").cloned().unwrap_or_else(|| Map::new().into()),
        owner: download.text("user_uid"),
        subscription: download.value("sub_id"),
        subscription_name: download.value("sub_name"),
        info: download.value("prefetched_info"),
        paused: false,
        title: download.text("title").map(String::from),
    };
    one(app, new).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_web_addresses_are_downloaded() {
        assert!(is_allowed(" https://example.com/a ") && is_allowed("HTTP://example.com"));
        for url in ["", "file:///etc/passwd", "--update-to=x", "example.com", "ytsearch5:a"] {
            assert!(!is_allowed(url), "{url}");
        }
    }

    #[test]
    fn one_video_linked_two_ways_is_one_download() {
        let key = |url| key(url, Kind::Video);
        assert_eq!(key("https://youtu.be/abc"), key("https://www.youtube.com/watch?v=abc"));
        assert_ne!(key("https://example.com/a"), key("https://example.com/b"));
    }
}
