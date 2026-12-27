//! Keeps a check with a date filter to the videos that may be inside it.
//!
//! yt-dlp applies such a filter only once it has a video's full metadata, and a listing mostly has
//! no dates, so checking "the last week" would fetch every video a channel ever made to pass over
//! nearly all of them. A listing with approximate dates costs one request for a page of videos.
//! What it shows as clearly older goes on the list of what was downloaded that this check alone
//! reads, which yt-dlp looks at before fetching anything. The rest gets the exact check.

use super::line::Check;
use super::{Halt, arguments, dates, filters};
use crate::app::App;
use crate::error::Result;
use crate::js::{self, Fields};
use crate::library::source;
use crate::log;
use crate::media::paths;
use crate::ytdlp::{Listener, Run, Stopped, YT_DLP};
use regex::Regex;
use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use url::Url;

/// How yt-dlp exits when a filter that is to stop it does.
pub const STOPPED_BY_FILTER: i32 = 101;
/// How many more Shorts a check goes through than there are videos inside its date filter, for any
/// that are posted meanwhile.
const MORE_SHORTS: usize = 10;

/// A channel's id, which starts with UC.
static CHANNEL_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^UC[A-Za-z0-9_-]{22}$").expect("the pattern is valid"));
/// A channel's own pages that list its videos newest first: the channel itself, and three of its
/// tabs. The others are in some other order.
static CHANNEL_PAGE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/(?:@[^/]+|channel/UC[A-Za-z0-9_-]{22}|c/[^/]+|user/[^/]+)(?:/(videos|streams|shorts))?/?$")
        .expect("the pattern is valid")
});

/// What a check goes through.
pub struct Extent {
    pub url: String,
    pub arguments: Vec<String>,
    /// Whether its videos were listed already, so that the source is known to answer.
    pub was_listed: bool,
    /// Whether it stops at the first video that is too old.
    pub stops: bool,
}

/// The list of what was downloaded that a check reads, which is its own to change.
pub struct Archive {
    path: String,
}

impl Archive {
    pub fn new(folder: &str) -> Self {
        Self { path: paths::join(folder, &["archive.txt"]) }
    }

    pub fn write(&self, lines: &str) -> Result<&str> {
        fs::create_dir_all(paths::resolve(&self.path).parent().unwrap_or(Path::new("/")))?;
        fs::write(&self.path, lines)?;
        Ok(&self.path)
    }

    fn add(&self, lines: &[String]) -> Result<()> {
        if !Path::new(&self.path).exists() {
            return self.write(&lines.join("\n")).map(drop);
        }
        // It ends without a new line.
        let mut file = fs::OpenOptions::new().append(true).open(&self.path)?;
        Ok(file.write_all(format!("\n{}\n", lines.join("\n")).as_bytes())?)
    }

    pub fn remove(&self) {
        if let Err(error) = fs::remove_file(&self.path)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            log::warn(format!("Could not remove '{}': {error}", self.path));
        }
    }
}

/// The id of a subscription's channel, when it is one that lists its videos in a playlist.
pub fn channel_id(subscription: &Value) -> Option<&str> {
    let id = subscription.text("channel_id").filter(|id| CHANNEL_ID.is_match(id));
    id.filter(|_| !subscription.is_truthy("isPlaylist"))
}

/// Where a subscription's videos are listed with their dates. A channel's own tabs have none on
/// Shorts, while the playlist of all its videos has one on each.
fn dated_listing(subscription: &Value) -> String {
    match channel_id(subscription) {
        Some(id) => format!("https://www.youtube.com/playlist?list=UU{}", &id[2..]),
        None => subscription.text("url").unwrap_or("").into(),
    }
}

/// What a check can go through newest first and stop part way, and whether it is dated.
///
/// yt-dlp goes through a channel as one tab after another, and a stop in the first would leave out
/// the rest, so the channel itself is gone through as the playlist of its videos.
fn newest_first(subscription: &Value) -> Option<(String, bool)> {
    channel_id(subscription)?;
    let url = Url::parse(subscription.text("url")?).ok()?;
    let is_of_channels = ["youtube.com", "www.youtube.com", "m.youtube.com"].contains(&url.host_str()?);
    // Those of a link that is shared say nothing of what it lists.
    let is_plain = url.query_pairs().all(|(name, _)| ["si", "feature"].contains(&&*name));
    if !["http", "https"].contains(&url.scheme()) || !is_of_channels || !is_plain {
        return None;
    }
    match CHANNEL_PAGE.captures(url.path())?.get(1) {
        None => Some((dated_listing(subscription), true)),
        Some(tab) => Some((subscription.text("url")?.into(), tab.as_str() != "shorts")),
    }
}

/// What a listing printed, and how it ended.
async fn list(
    app: &'static App,
    check: &Check,
    url: &str,
    arguments: Vec<String>,
) -> std::result::Result<(Vec<Value>, Run), Stopped> {
    let entries = Arc::new(Mutex::new(Vec::new()));
    let found = entries.clone();
    let item = Box::new(move |entry| found.lock().unwrap_or_else(PoisonError::into_inner).push(entry));
    let run = check.work.run(app, YT_DLP, arguments, &[url], Listener { line: None, item: Some(item) }).await?;
    let entries = std::mem::take(&mut *entries.lock().unwrap_or_else(PoisonError::into_inner));
    Ok((entries, run))
}

const NOTHING_SAID: &str = "the downloader gave no answer, and no reason.";

struct Narrowing<'a> {
    app: &'static App,
    check: &'a Check,
    subscription: &'a Value,
    archive: &'a Archive,
    name: &'a str,
    /// The archive the check's arguments name, if any.
    named: Option<String>,
    /// The time before which a listed video is too old.
    threshold: i64,
}

/// Works out what a check goes through. A failure only makes it the slow way of before.
pub async fn narrow(
    app: &'static App,
    check: &Check,
    subscription: &Value,
    archive: &Archive,
    arguments: Vec<String>,
) -> std::result::Result<Extent, Halt> {
    let url = subscription.text("url").unwrap_or("").to_string();
    let mut extent = Extent { url, arguments, was_listed: false, stops: false };
    let Some(threshold) = dates::threshold(&extent.arguments, js::now_ms()) else { return Ok(extent) };
    if arguments::fork(app.config) != YT_DLP {
        return Ok(extent);
    }
    let named = dates::last_value(&extent.arguments, "--download-archive").map(String::from);
    // Only the check's own may be changed. The user's is theirs, and what is put in it would count
    // as downloaded for good.
    if named.as_ref().is_some_and(|named| paths::comparable(named) != paths::comparable(&archive.path)) {
        return Ok(extent);
    }
    let name = subscription.text("name").unwrap_or("");
    let narrowing = Narrowing { app, check, subscription, archive, name, named, threshold };
    let stopping = match narrowing.stop_at_filter(&extent.arguments).await {
        Err(Halt::Failed(error)) => {
            log::warn(format!("Subscription: could not list the recent uploads of {name}: {error}"));
            None
        }
        result => result?,
    };
    if let Some(stopping) = stopping {
        return Ok(stopping);
    }
    match narrowing.skip_older(&mut extent).await {
        Err(Halt::Failed(error)) => log::warn(format!(
            "Subscription: could not skip the uploads of {name} that predate its date filter: {error}"
        )),
        result => result?,
    }
    Ok(extent)
}

impl Narrowing<'_> {
    /// Names the archive in the arguments, if they do not yet.
    fn name_archive(&self, arguments: &mut Vec<String>) {
        if self.named.is_none() {
            arguments.extend(["--download-archive".into(), self.archive.path.clone()]);
        }
    }

    /// Videos the subscription's title filters turn away would be fetched at every check, as they
    /// are not put on the list of what was downloaded.
    fn turned_away(&self, entries: &[Value], what: &str) -> Vec<String> {
        let lines = dates::turned_away(entries, self.subscription);
        if !lines.is_empty() {
            log::verbose(format!(
                "Subscription: skipping {} {what} of {} whose titles its title filters turn away.",
                lines.len(),
                self.name
            ));
        }
        lines
    }

    /// Videos are listed newest first, so everything inside the filter is at the top. Both this
    /// listing and the check stop at the first one that is clearly too old.
    ///
    /// The list of what was downloaded is cut down to what is inside: yt-dlp skips a video on it
    /// before looking at any filter, so an older one would carry the check on past the point where
    /// it is to stop.
    async fn stop_at_filter(&self, check: &[String]) -> std::result::Result<Option<Extent>, Halt> {
        let Some((url, is_dated)) = newest_first(self.subscription) else { return Ok(None) };
        if filters::decides_extent(check) {
            return Ok(None);
        }
        // Every video inside the date filter, whatever the user's own filters would keep.
        let mut listing = arguments::of_dated_listing(self.app.config, self.subscription);
        listing.push("--no-match-filters".into());
        // One that has no date goes on to the exact check.
        let stop = ["--lazy-playlist", "--break-match-filters"].map(String::from).into_iter();
        let stop: Vec<String> = stop.chain([format!("timestamp>=?{}", self.threshold.div_euclid(1000))]).collect();
        let recent = [listing.clone(), stop.clone()].concat();
        let (entries, run) = list(self.app, self.check, &dated_listing(self.subscription), recent).await?;
        if run.failed && run.code != Some(STOPPED_BY_FILTER) {
            let reason = run.problem(NOTHING_SAID);
            log::warn(format!("Subscription: could not list the recent uploads of {}: {reason}", self.name));
            return Ok(None);
        }
        let inside: HashSet<String> = entries.iter().filter_map(dates::key).collect();
        if !is_dated {
            return self.first_shorts(url, check, listing, entries.len(), &inside).await;
        }

        let turned_away = self.turned_away(&entries, "uploads");
        let mut arguments = [check, &stop].concat();
        if self.named.is_some() || !turned_away.is_empty() {
            let known = if self.named.is_some() { fs::read_to_string(&self.archive.path)? } else { String::new() };
            let is_inside = |line: &&str| {
                let mut words = line.split_whitespace();
                let key = source::key(words.next().unwrap_or(""), words.next().unwrap_or(""));
                key.is_some_and(|key| inside.contains(&key))
            };
            let kept: Vec<String> = known.lines().filter(is_inside).map(String::from).chain(turned_away).collect();
            self.archive.write(&kept.join("\n"))?;
            self.name_archive(&mut arguments);
        }
        log::verbose(format!(
            "Subscription: {} has {} uploads inside its date filter, and its check stops at the first one before it.",
            self.name,
            entries.len()
        ));
        // The check dates its own listing for the stop, as this one did.
        let arguments = arguments::with_approximate_dates(arguments);
        Ok(Some(Extent { url, arguments, was_listed: true, stops: true }))
    }

    /// Shorts have no date to stop at. They are a part of the channel's videos though, newest first
    /// as well, so those inside the filter are among as many of the first as the listing found.
    /// One posted since that listing is taken for an older one, and found by the next check.
    async fn first_shorts(
        &self,
        url: String,
        check: &[String],
        listing: Vec<String>,
        inside_count: usize,
        inside: &HashSet<String>,
    ) -> std::result::Result<Option<Extent>, Halt> {
        let window = ["--playlist-items".to_string(), format!("1:{}", inside_count + MORE_SHORTS)];
        let (shorts, run) = list(self.app, self.check, &url, [listing, window.to_vec()].concat()).await?;
        if run.failed {
            let reason = run.problem(NOTHING_SAID);
            log::warn(format!("Subscription: could not list the recent Shorts of {}: {reason}", self.name));
            return Ok(None);
        }
        let is_older = |entry: &&Value| dates::key(entry).is_none_or(|key| !inside.contains(&key));
        let mut skipped: Vec<String> = shorts.iter().filter(is_older).filter_map(dates::archive_line).collect();
        log::verbose(format!(
            "Subscription: {} has {inside_count} uploads inside its date filter, so its check goes through the first \
             {} Shorts and skips {} older ones.",
            self.name,
            shorts.len(),
            skipped.len()
        ));
        skipped.extend(self.turned_away(&shorts, "Shorts"));
        let mut arguments = [check, &window].concat();
        if !skipped.is_empty() {
            self.archive.add(&skipped)?;
            self.name_archive(&mut arguments);
        }
        Ok(Some(Extent { url, arguments, was_listed: true, stops: false }))
    }

    /// Has a check that goes through every video pass over those that are too old by their listing.
    async fn skip_older(&self, extent: &mut Extent) -> std::result::Result<(), Halt> {
        // It stops at a video on the list, which in a playlist that has the oldest first would be
        // before any new one.
        if extent.arguments.iter().any(|argument| argument == "--break-on-existing") {
            return Ok(());
        }
        let listing = arguments::of_dated_listing(self.app.config, self.subscription);
        let (entries, run) = list(self.app, self.check, &dated_listing(self.subscription), listing).await?;
        if run.failed {
            log::warn(format!(
                "Subscription: could not list the uploads of {} by date, so each one is fetched to check its date: {}",
                self.name,
                run.problem(NOTHING_SAID)
            ));
            return Ok(());
        }
        extent.was_listed = !entries.is_empty();
        let mut skipped = dates::older(&entries, self.threshold);
        if !skipped.is_empty() {
            log::verbose(format!(
                "Subscription: skipping {} uploads of {} that predate its date filter.",
                skipped.len(),
                self.name
            ));
        }
        skipped.extend(self.turned_away(&entries, "uploads"));
        if !skipped.is_empty() {
            self.archive.add(&skipped)?;
            self.name_archive(&mut extent.arguments);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ID: &str = "UC0123456789abcdefghij-_";

    #[test]
    fn knows_which_pages_list_the_newest_first() {
        let of = |url: &str| newest_first(&json!({"url": url, "channel_id": ID}));
        let all = Some(("https://www.youtube.com/playlist?list=UU0123456789abcdefghij-_".to_string(), true));
        for url in [
            "https://www.youtube.com/@channel".to_string(),
            format!("https://www.youtube.com/channel/{ID}/"),
            "https://m.youtube.com/c/channel?si=shared".into(),
            "http://YouTube.com/user/channel".into(),
        ] {
            assert_eq!(of(&url), all, "{url}");
        }
        for (tab, is_dated) in [("videos", true), ("streams", true), ("shorts", false)] {
            let url = format!("https://www.youtube.com/@channel/{tab}");
            assert_eq!(of(&url), Some((url.clone(), is_dated)));
        }
        for url in [
            "https://www.youtube.com/@channel/featured",
            "https://www.youtube.com/@channel/search?query=talk",
            "https://www.youtube.com/@channel/videos?view=0&sort=p",
            "https://music.youtube.com/channel/UC0123456789abcdefghij-_",
            "ftp://www.youtube.com/@channel",
            "not a link",
        ] {
            assert_eq!(of(url), None, "{url}");
        }
        let url = "https://www.youtube.com/@channel";
        assert_eq!(newest_first(&json!({"url": url})), None);
        assert_eq!(newest_first(&json!({"url": url, "channel_id": ID, "isPlaylist": true})), None);
    }

    #[test]
    fn a_check_s_archive_is_added_to() {
        let folder = crate::testing::TempDir::new();
        let archive = Archive::new(&folder.path().join("a/b").to_string_lossy());
        archive.add(&["x 1".into(), "x 2".into()]).unwrap();
        assert_eq!(fs::read_to_string(&archive.path).unwrap(), "x 1\nx 2");
        archive.write("y 1").unwrap();
        archive.add(&["x 1".into()]).unwrap();
        assert_eq!(fs::read_to_string(&archive.path).unwrap(), "y 1\nx 1\n");
        archive.remove();
        archive.remove();
        assert!(!Path::new(&archive.path).exists());
    }
}
