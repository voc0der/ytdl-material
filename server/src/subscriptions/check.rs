//! A check of one subscription: its videos are listed, and those that are new are queued.

use super::line::Check;
use super::status::Phase;
use super::{Halt, TABLE, arguments, channel, filters, recent, source, write_metadata};
use crate::app::App;
use crate::db::Filter;
use crate::downloads::create::{self, New};
use crate::downloads::queue;
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::library::source::{self as origin, Source};
use crate::library::{archive, folders};
use crate::log;
use crate::media::Kind;
use crate::ytdlp::{Listener, Run};
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use tokio::sync::mpsc;

/// How many videos are queued with one write.
const BATCH: usize = 50;
/// What the size of a file is worked out from, which is all that its formats are kept for.
const FORMAT_FIELDS: [&str; 7] = ["format_id", "filesize", "filesize_approx", "duration", "tbr", "vbr", "abr"];

/// What the library and the queue have of a subscription already.
#[derive(Default)]
struct Known {
    urls: HashSet<String>,
    paths: HashSet<String>,
    keys: HashSet<String>,
}

fn key_of(download: &Value) -> Option<String> {
    origin::of_download(download).and_then(|(extractor, id, _)| origin::key(&extractor, &id))
}

fn key_of_file(file: &Value, kind: Kind) -> Option<String> {
    let stated = |name: &str| file.field(name).filter(|value| js::truthy(value)).map(js::to_text).unwrap_or_default();
    origin::key(&stated("source_extractor"), &stated("source_id")).or_else(|| {
        let source = Source::of_url(file.text("url").unwrap_or(""), kind)?;
        origin::key(&source.extractor, &source.id)
    })
}

/// The videos on the list of what was downloaded of a subscription.
async fn archived(app: &App, subscription: &Value) -> Result<HashSet<String>> {
    let (id, owner) = (subscription.text("id"), subscription.filled("user_uid"));
    let items = archive::of(app, id, subscription.text("type"), owner).await?;
    let text = |item: &Value, name: &str| js::to_text(&item.value(name));
    Ok(items.iter().filter_map(|item| origin::key(&text(item, "extractor"), &text(item, "id"))).collect())
}

/// Takes the downloads out of the queue whose videos are on the list of what was downloaded, as
/// one that is read in puts them there. Gives those that are left, and says how many are not.
pub async fn leave_out_archived(app: &App, subscription: &Value) -> Result<(Vec<Value>, usize)> {
    let filter = Filter::by("sub_id", subscription.value("id")).and("finished", false);
    let waiting = app.db.find("download_queue", &filter).await?;
    if waiting.is_empty() {
        return Ok((waiting, 0));
    }
    let archived = archived(app, subscription).await?;
    let (left_out, kept): (Vec<_>, Vec<_>) =
        waiting.into_iter().partition(|download| key_of(download).is_some_and(|key| archived.contains(&key)));
    for download in &left_out {
        queue::discard(app, download.text("uid").unwrap_or("")).await?;
        log::info(format!(
            "Removed an archived download that was waiting, '{}', of subscription {}.",
            download.text("url").unwrap_or(""),
            subscription.text("id").unwrap_or("")
        ));
    }
    Ok((kept, left_out.len()))
}

impl Known {
    async fn load(app: &App, subscription: &Value) -> Result<Self> {
        let (mut waiting, _) = leave_out_archived(app, subscription).await?;
        // One that failed can be found again.
        waiting.retain(|download| !download.is_truthy("error"));
        let files = app.db.find("files", &Filter::by("sub_id", subscription.value("id"))).await?;
        let kind = Kind::named(subscription.text("type").unwrap_or(""));
        let text = |records: &[Value], name: &str| {
            let texts = records.iter().filter_map(|record| record.filled(name)).map(String::from);
            texts.collect::<Vec<_>>()
        };
        let mut known = Self { keys: archived(app, subscription).await?, ..Self::default() };
        known.urls.extend(text(&files, "url"));
        known.urls.extend(text(&waiting, "url"));
        known.paths.extend(text(&files, "path"));
        known.keys.extend(files.iter().filter_map(|file| key_of_file(file, kind)));
        known.keys.extend(waiting.iter().filter_map(key_of));
        Ok(known)
    }
}

/// What tells one listed video from another, by as much as there is of it.
fn listed_key(entry: &Value) -> Option<String> {
    let text = |name: &str| entry.field(name).filter(|value| js::truthy(value)).map(js::to_text);
    if let (Some(extractor), Some(id)) = (text("extractor"), text("id")) {
        return Some(format!("{extractor}:{id}"));
    }
    ["id", "webpage_url", "url", "title"].iter().find_map(|name| Some(format!("{name}:{}", text(name)?)))
}

/// Takes in what a check finds, and queues what is new of it.
struct Finds<'a> {
    app: &'static App,
    check: &'a Check,
    subscription: &'a Value,
    availability: filters::Availability,
    seen: HashSet<String>,
    batch: Vec<Value>,
    /// Looked up with the first batch, as many checks find nothing.
    known: Option<Known>,
}

impl Finds<'_> {
    async fn take(&mut self, entry: Value) -> std::result::Result<(), Halt> {
        if !entry.is_object() || listed_key(&entry).is_some_and(|key| !self.seen.insert(key)) {
            return Ok(());
        }
        let counts = ["playlist_count", "n_entries", "__last_playlist_index", "playlist_index"];
        let counts = counts.iter().filter_map(|name| js::numeric(entry.field(name))).map(|count| count as i64);
        let total = counts.max().unwrap_or(0);
        self.check.change(|status| {
            status.discovered += 1;
            // Nothing says how many there are of most, and then it is those that were found.
            let found = if status.phase == Phase::Queueing { status.discovered } else { 0 };
            status.total = status.total.max(Some(total.max(found)));
            if let Some(title) = entry.text("title").map(js::trim).filter(|title| !title.is_empty()) {
                status.latest = Some(title.into());
            }
        });
        self.batch.push(entry);
        if self.batch.len() >= BATCH { self.queue().await } else { Ok(()) }
    }

    /// Whether a video is one to have. One for a channel's paying members is put on the list of
    /// what was downloaded, when those are to be passed over.
    async fn is_wanted(&self, entry: &Value) -> Result<bool> {
        let link = || entry.filled("webpage_url").unwrap_or("").to_string();
        if !filters::takes_title(entry.text("title"), self.subscription) {
            log::debug(|| format!("Skipping '{}', whose title the subscription's title filters turn away.", link()));
            return Ok(false);
        }
        if self.app.config.is_on("ytdl_skip_join_only_videos") && filters::is_for_members(entry) {
            if let Some((extractor, id)) = origin::identity(entry) {
                let item = archive::Item {
                    extractor: extractor.into(),
                    id: id.into(),
                    kind: self.subscription.value("type"),
                    owner: self.subscription.filled("user_uid"),
                    subscription: self.subscription.text("id"),
                };
                archive::add(self.app, &item, entry.value("title")).await?;
            }
            self.check.change(|status| {
                status.skipped += 1;
                status.new_items = status.new_items.map(|items| items + 1);
            });
            log::info(format!("Skipping '{}', which is for the members of a channel.", link()));
            return Ok(false);
        }
        if !self.availability.takes(entry) {
            log::info(format!("Skipping '{}', which the subscription's availability filters turn away.", link()));
            return Ok(false);
        }
        Ok(true)
    }

    /// Queues what is new of the batch.
    async fn queue(&mut self) -> std::result::Result<(), Halt> {
        let batch = std::mem::take(&mut self.batch);
        if batch.is_empty() {
            return Ok(());
        }
        let mut known = match self.known.take() {
            Some(known) => known,
            None => Known::load(self.app, self.subscription).await?,
        };
        self.check.change(|status| {
            status.phase = Phase::Queueing;
            status.total = status.total.max(Some(status.discovered));
        });
        let mut found = Vec::new();
        for entry in batch {
            let Some(url) = entry.filled("webpage_url").map(String::from) else { continue };
            if !self.is_wanted(&entry).await? {
                continue;
            }
            let key = origin::identity(&entry).and_then(|(extractor, id)| origin::key(&extractor, &id));
            if known.urls.contains(&url) || key.as_ref().is_some_and(|key| known.keys.contains(key)) {
                continue;
            }
            if let Some(path) = entry.filled("_filename").filter(|path| known.paths.contains(*path)) {
                log::info(format!("Skipping '{url}', as there is a file at '{path}' already."));
                continue;
            }
            known.urls.insert(url.clone());
            known.keys.extend(key);
            found.push((url, described(entry)));
        }
        self.known = Some(known);
        if self.check.work.is_stopped() {
            return Err(Halt::Stopped);
        }
        let options = options(self.app, self.subscription);
        let kind = self.subscription.field("type").filter(|kind| js::truthy(kind)).cloned();
        let kind = kind.unwrap_or_else(|| "video".into());
        let downloads = found.iter_mut().map(|(url, info)| New {
            url,
            kind: kind.clone(),
            options: options.clone(),
            owner: self.subscription.text("user_uid"),
            subscription: self.subscription.value("id"),
            subscription_name: self.subscription.value("name"),
            info: info.take(),
            ..New::default()
        });
        let count = create::several(self.app, downloads.collect()).await? as i64;
        self.check.change(|status| {
            status.queued += count;
            status.new_items = status.new_items.map(|items| items + count);
        });
        Ok(())
    }
}

/// What a download is given of its video, so that it need not be looked up again. A listing alone
/// does not say enough for that.
fn described(mut entry: Value) -> Value {
    if !entry.is_truthy("_filename") {
        return Value::Null;
    }
    // Hundreds of these can wait in the queue, and most of what one holds is in these two.
    js::remove_path(&mut entry, "automatic_captions");
    if let Some(formats) = entry.get_mut("formats").and_then(Value::as_array_mut) {
        formats.retain(Value::is_object);
        for format in formats {
            let kept = FORMAT_FIELDS.iter().filter_map(|name| Some((name.to_string(), format.field(name)?.clone())));
            *format = kept.collect::<Map<_, _>>().into();
        }
    }
    json!([entry])
}

/// What the downloads of a subscription are asked for with.
fn options(app: &App, subscription: &Value) -> Value {
    let places = folders::places(app.config, subscription);
    let height = subscription.field("maxQuality").filter(|height| js::truthy(height) && **height != "best");
    let output = subscription.field("custom_output").filter(|output| js::truthy(output)).map(js::to_text);
    let configured = || Some(app.config.text("ytdl_default_file_output")).filter(|output| !output.is_empty());
    let mut options = json!({
        "maxHeight": height,
        "customFileFolderPath": places.downloads,
        "customOutput": output.or_else(configured).unwrap_or_else(|| "%(title)s".into()),
        "customArchivePath": places.archive,
        "additionalArgs": subscription.value("custom_args"),
        "concurrentQueueGroupKey": "subscription-downloads",
        "concurrentQueueGroupLimit": js::number(queue::most_of_a_playlist(app.config)),
    });
    if subscription.field("custom_args").is_none() {
        js::remove_path(&mut options, "additionalArgs");
    }
    options
}

pub async fn run(app: &'static App, check: &Check) -> std::result::Result<(), Halt> {
    let filter = Filter::by("id", check.id.as_str());
    // Read now, as it may have been changed or removed while it was in line.
    let Some(mut subscription) = app.db.get(TABLE, &filter).await? else { return Ok(()) };
    app.db.update(TABLE, &filter, json!({"refresh_status": check.status().json()})).await?;

    let had_name = subscription.is_truthy("name");
    match source::refresh(app, &mut subscription, &check.work, false).await {
        // It only shows the subscription well. The check goes ahead without.
        Err(Halt::Failed(error)) => log::warn(format!(
            "Subscription: could not refresh the channel info of {}: {error}",
            subscription.text("name").unwrap_or("")
        )),
        result => drop(result?),
    }
    if !had_name {
        write_metadata(app, &subscription);
    }
    let places = folders::places(app.config, &subscription);
    std::fs::create_dir_all(&places.downloads)
        .map_err(|error| Error::from(error).context(format!("Could not make the folder '{}'", places.downloads)))?;
    let own = recent::Archive::new(&places.metadata);
    let result = find(app, check, &mut subscription, &places.downloads, &own).await;
    own.remove();
    result?;
    log::verbose(format!("Subscription: finished check for {}", subscription.text("name").unwrap_or("")));
    Ok(())
}

async fn find(
    app: &'static App,
    check: &Check,
    subscription: &mut Value,
    folder: &str,
    own: &recent::Archive,
) -> std::result::Result<(), Halt> {
    let (id, owner) = (subscription.text("id"), subscription.filled("user_uid"));
    let known = archive::text(&archive::of(app, id, subscription.text("type"), owner).await?);
    let known = if known.is_empty() { None } else { Some(own.write(&known)?) };
    let arguments = arguments::of_check(app.config, subscription, folder, known);
    let extent = recent::narrow(app, check, subscription, own, arguments).await?;
    let (availability, arguments) = filters::Availability::take(extent.arguments);

    let snapshot = subscription.clone();
    let mut finds = Finds {
        app,
        check,
        subscription: &snapshot,
        availability,
        seen: HashSet::new(),
        batch: Vec::new(),
        known: None,
    };
    let (sender, mut listed) = mpsc::unbounded_channel();
    let item = Box::new(move |entry| drop(sender.send(entry)));
    let fork = arguments::fork(app.config);
    let urls = [extent.url.as_str()];
    let listing = check.work.run(app, &fork, arguments, &urls, Listener { line: None, item: Some(item) });
    let taking = async {
        while let Some(entry) = listed.recv().await {
            if let Err(halt) = finds.take(entry).await {
                // Nothing is taken in any more, and so nothing is to be kept for it.
                listed.close();
                return Err(halt);
            }
        }
        Ok(())
    };
    let (run, taken) = tokio::join!(listing, taking);
    let run = run?;
    taken?;

    if subscription.is_true("retrieve_channel_playlists") && !subscription.is_truthy("isPlaylist") {
        match channel::retrieve(app, check, subscription).await {
            Ok(entries) => {
                for entry in entries {
                    finds.take(entry).await?;
                }
            }
            Err(Halt::Failed(error)) => log::warn(format!(
                "Subscription: could not retrieve the playlists of {}: {error}",
                subscription.text("name").unwrap_or("")
            )),
            Err(Halt::Stopped) => return Err(Halt::Stopped),
        }
    }
    finds.queue().await?;
    judge(check, &run, subscription.text("name").unwrap_or(""), extent.was_listed, extent.stops)
}

/// Whether a check that yt-dlp ended with an error came to something all the same. It skips a
/// video that it cannot read, goes on, and says so at the end.
fn judge(check: &Check, run: &Run, name: &str, was_listed: bool, stops: bool) -> std::result::Result<(), Halt> {
    let errors: Vec<&str> = run.said.lines().filter_map(|line| line.strip_prefix("ERROR:")).map(js::trim).collect();
    let is_stop = stops && run.code == Some(recent::STOPPED_BY_FILTER) && errors.is_empty();
    if !run.failed || is_stop {
        return Ok(());
    }
    let reason = errors.last().map_or_else(|| run.reason.clone(), |reason| reason.to_string());
    if check.status().discovered == 0 && !was_listed {
        return Err(Halt::Failed(Error::new(reason)));
    }
    let what = match errors.len() {
        // It may have stopped part way.
        0 => "may not have finished".to_string(),
        1 => "could not read an upload".to_string(),
        count => format!("could not read {count} uploads, the last"),
    };
    log::warn(format!("Subscription check for '{name}' {what}: {reason}"));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listed_videos_are_told_apart_by_what_there_is() {
        let key = |entry: Value| listed_key(&entry);
        assert_eq!(key(json!({"extractor": "a", "id": 1})).as_deref(), Some("a:1"));
        assert_eq!(key(json!({"id": "b", "url": "c"})).as_deref(), Some("id:b"));
        assert_eq!(key(json!({"url": "c", "title": "d"})).as_deref(), Some("url:c"));
        assert_eq!(key(json!({"_type": "url"})), None);
    }

    #[test]
    fn a_download_is_given_a_video_that_is_described_in_full() {
        assert_eq!(described(json!({"id": "a", "formats": [1]})), Value::Null);
        let formats = json!([{"format_id": "1", "url": "x", "filesize": 5}, null]);
        let entry = json!({"_filename": "a.mp4", "automatic_captions": {}, "formats": formats, "title": "A"});
        let expected = json!([{"_filename": "a.mp4", "formats": [{"format_id": "1", "filesize": 5}], "title": "A"}]);
        assert_eq!(described(entry), expected);
    }

    #[test]
    fn a_file_is_known_by_its_source_or_its_link() {
        let key = |file: Value| key_of_file(&file, Kind::Video);
        let stated = json!({"source_extractor": "Youtube", "source_id": "a", "url": "https://youtu.be/b"});
        assert_eq!(key(stated).as_deref(), Some("youtube:a"));
        assert_eq!(key(json!({"url": "https://youtu.be/b"})).as_deref(), Some("youtube:b"));
        assert_eq!(key(json!({"url": "https://example.com/b"})), None);
    }
}
