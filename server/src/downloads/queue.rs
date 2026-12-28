//! Works through the queue. Each download takes two steps, being looked up and being fetched,
//! and `step_index` says how many of them were started.

use super::{TABLE, batch, errors, fetch, info, playlist};
use crate::app::App;
use crate::config::Config;
use crate::db::{Filter, Sort, Test};
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::library::{archive, source};
use crate::subscriptions;
use crate::ytdlp::{Listener, OnLine, Process, Run, Stoppable, Stopped};
use crate::{log, notifications, syncs};
use regex::Regex;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::time::Duration;
use tokio::sync::Notify;
use tokio::sync::futures::Notified;

/// How many parts of a playlist are downloaded at once, whatever the settings allow.
const MOST_OF_A_PLAYLIST: f64 = 5.0;
/// How long until each new try after a failure that passes.
const RETRY_DELAYS: [i64; 3] = [60_000, 5 * 60_000, 15 * 60_000];
/// The queue is looked at when something changes. This is for what changes without telling, such
/// as a backup that is restored.
const IDLE: Duration = Duration::from_secs(60);

/// What deciding which downloads start needs of each. The rest can be large.
const FIELDS: [&str; 20] = [
    "uid",
    "timestamp_start",
    "paused",
    "finished",
    "running",
    "finished_step",
    "step_index",
    "retry_at",
    "sub_id",
    "url",
    "type",
    "user_uid",
    "options.playlistExclusive",
    "options.playlistChunkRange",
    "options.playlistBatchId",
    "options.ui_uid",
    "options.additionalArgs",
    "options.customArgs",
    "options.channelSearchPlaylist",
    "options.concurrentQueueGroupKey",
];
const GROUP_LIMIT: &str = "options.concurrentQueueGroupLimit";

/// yt-dlp's words for a video that is for the members of a channel, and which one it is.
static MEMBERS_ONLY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\[([^\]]+)\]\s+([a-zA-Z0-9_-]+):\s+Join this channel").expect("the pattern is valid")
});

#[derive(Default)]
pub struct Queue {
    /// Held while the state of a download is looked at and then changed.
    state: tokio::sync::Mutex<()>,
    /// Held while downloads are added that have to be the only ones of their kind.
    pub(super) adding: tokio::sync::Mutex<()>,
    /// Held while a download looks for file names that nothing else has.
    pub(super) naming: tokio::sync::Mutex<()>,
    pub(super) batches: tokio::sync::Mutex<()>,
    changed: Notify,
    watched: Notify,
    steps: Mutex<HashMap<String, Arc<Step>>>,
    last_start: AtomicI64,
    closed: AtomicBool,
    /// When the last of several that were added together was, so that the next come after it.
    last_added: AtomicI64,
}

impl Queue {
    /// Has the queue looked at, after something in it changed.
    pub fn wake(&self) {
        self.changed.notify_one();
        self.watched.notify_waiters();
    }

    /// Waits for something in the queue to change.
    pub fn changes(&self) -> Notified<'_> {
        self.watched.notified()
    }

    /// Times for downloads that are added together, a millisecond apart, which keeps them in order.
    pub(super) fn times(&self, count: usize) -> impl Iterator<Item = i64> {
        let mut first = js::now_ms();
        let _ = self.last_added.try_update(Ordering::SeqCst, Ordering::SeqCst, |last| {
            first = first.max(last + 1);
            Some(first + count as i64 - 1)
        });
        first..first + count as i64
    }

    fn step(&self, uid: &str) -> Option<Arc<Step>> {
        self.steps.lock().unwrap_or_else(PoisonError::into_inner).get(uid).cloned()
    }

    /// Lets no step begin or write anything any more, as the server is stopping. What was under
    /// way is found paused when it starts again.
    pub async fn close(&self) {
        let _state = self.state.lock().await;
        self.closed.store(true, Ordering::SeqCst);
        for step in self.steps.lock().unwrap_or_else(PoisonError::into_inner).values() {
            step.work.stop();
        }
    }
}

/// A step under way.
#[derive(Default)]
pub struct Step {
    /// Whoever stops this has written what became of the download, so the step writes nothing.
    /// The state has to be held for it.
    work: Stoppable,
    /// The file is there and is being added to the library, which is not cut short.
    finishing: AtomicBool,
}

impl Step {
    pub fn is_stopped(&self) -> bool {
        self.work.is_stopped()
    }

    /// Says that it is too late to stop, unless it was stopped already.
    pub async fn finish(&self, queue: &Queue) -> std::result::Result<(), Stop> {
        let _state = queue.state.lock().await;
        if self.is_stopped() {
            return Err(Stop::Stopped);
        }
        self.finishing.store(true, Ordering::SeqCst);
        Ok(())
    }

    /// Runs yt-dlp, which is stopped when the step is.
    pub async fn run(
        &self,
        app: &'static App,
        fork: &str,
        arguments: Vec<String>,
        url: &str,
        on_line: Option<OnLine>,
    ) -> std::result::Result<Run, Stop> {
        let listener = Listener { line: on_line, item: None };
        self.work.run(app, fork, arguments, &[url], listener).await.map_err(|Stopped| Stop::Stopped)
    }
}

/// What went wrong with a download, and which kind of failure that is.
#[derive(Debug, PartialEq)]
pub struct Failure {
    pub kind: &'static str,
    pub message: String,
}

impl Failure {
    pub fn new(kind: &'static str, message: impl Into<String>) -> Self {
        Self { kind, message: message.into() }
    }
}

/// Why a step did not come to its end.
pub enum Stop {
    /// Somebody stopped it.
    Stopped,
    Failed(Failure),
    /// Nothing that was to be expected.
    Broken(Error),
}

impl Stop {
    pub fn failed(kind: &'static str, message: impl Into<String>) -> Self {
        Failure::new(kind, message).into()
    }

    /// What went wrong, if anything did.
    fn failure(self, is_lookup: bool) -> Option<Failure> {
        let (what, kind) = match is_lookup {
            true => ("getting download info", "info_retrieve_failed"),
            false => ("downloading file", "unknown_error"),
        };
        match self {
            Self::Stopped => None,
            Self::Failed(failure) => Some(failure),
            Self::Broken(error) => Some(Failure::new(kind, format!("Unexpected error while {what}: {error}"))),
        }
    }
}

impl From<Failure> for Stop {
    fn from(failure: Failure) -> Self {
        Self::Failed(failure)
    }
}

impl<T: Into<Error>> From<T> for Stop {
    fn from(error: T) -> Self {
        Self::Broken(error.into())
    }
}

/// What a step came to: what is written to the record, and whether that ends the download.
pub struct Done {
    pub changes: Value,
    pub finished: bool,
}

/// Pauses what was under way when the server stopped, and starts working through the queue.
pub async fn start(app: &'static App) -> Result<()> {
    let filter = Filter::by("running", true).and("finished", false).and("error", Value::Null);
    let fields = ["uid", "running", "finished_step", "step_index", "timestamp_start"];
    for download in app.db.select(TABLE, &filter, &Sort::ascending("timestamp_start"), &fields).await? {
        set(app, download.text("uid").unwrap_or(""), step_back(&download, json!({"paused": true}))).await?;
    }
    app.config.on_change(move |_| app.queue.wake());
    tokio::spawn(async move {
        loop {
            let next = check(app).await.unwrap_or_else(|error| {
                log::error(format!("Could not work through the download queue: {error}"));
                IDLE
            });
            let _ = tokio::time::timeout(next, app.queue.changed.notified()).await;
        }
    });
    Ok(())
}

async fn set(app: &App, uid: &str, changes: Value) -> Result<()> {
    app.db.update(TABLE, &Filter::by("uid", uid), changes).await
}

/// Changes that also take a download back to before the step it is in, if it is in one.
fn step_back(download: &Value, mut changes: Value) -> Value {
    if download.is_truthy("running") || !download.is_truthy("finished_step") {
        changes["finished_step"] = true.into();
        let index = js::numeric(download.field("step_index")).unwrap_or(0.0);
        if index > 0.0 {
            changes["step_index"] = js::number(index - 1.0);
        }
    }
    changes["running"] = false.into();
    changes
}

/// How many downloads may run at once, or None for any number.
fn most_at_once(config: &Config) -> Option<f64> {
    js::numeric(Some(&config.get("ytdl_max_concurrent_downloads"))).filter(|limit| *limit >= 0.0)
}

/// How many parts of one playlist may.
pub fn most_of_a_playlist(config: &Config) -> f64 {
    most_at_once(config).map_or(MOST_OF_A_PLAYLIST, |limit| limit.min(MOST_OF_A_PLAYLIST))
}

/// Whether a download is of a playlist, or of a part of one, which is downloaded by itself.
pub fn is_exclusive(download: &Value) -> bool {
    let options = download.value("options");
    options.is_true("playlistExclusive")
        || options.is_truthy("playlistChunkRange")
        || playlist::is_exclusive_link(download.text("url").unwrap_or(""), &options)
}

/// The playlist that a download is of, when only its parts may run together.
fn playlist_of(download: &Value) -> Option<String> {
    if !is_exclusive(download) {
        return None;
    }
    let options = download.value("options");
    let url = download.text("url").unwrap_or("");
    let named = |name: &str| options.field(name).filter(|id| js::truthy(id)).map(js::to_text);
    if let Some(batch) = named("playlistBatchId") {
        return Some(format!("playlist-batch:{batch}"));
    }
    if let Some(id) = named("ui_uid") {
        return Some(format!("playlist-ui:{id}"));
    }
    let owner = download.filled("user_uid").unwrap_or("global");
    Some(format!("playlist-url:{owner}:{}:{url}", download.filled("type").unwrap_or("video")))
}

/// A group of which only so many may run at once, such as the downloads of one subscription.
fn limited_group(download: &Value) -> Option<(String, f64)> {
    let options = download.value("options");
    let key = options.text("concurrentQueueGroupKey").map(js::trim).filter(|key| !key.is_empty())?;
    let limit = js::numeric(options.field("concurrentQueueGroupLimit")).filter(|limit| *limit > 0.0)?;
    Some((key.to_string(), limit))
}

struct Limits {
    at_once: Option<f64>,
    of_a_playlist: f64,
    /// Whether only one may start now, and the next one later.
    one_by_one: bool,
}

/// Which downloads start next, of those that wait, both lists from the oldest on. A playlist is
/// downloaded by itself, up to a number of its parts at once.
fn choose<'a>(running: &[&Value], waiting: &[&'a Value], limits: &Limits) -> Vec<&'a Value> {
    let playlists: Vec<_> = running.iter().map(|download| playlist_of(download)).collect();
    let current = playlists.iter().flatten().next().cloned();
    let current = current.or_else(|| waiting.iter().find_map(|download| playlist_of(download)));
    let mut count = running.len() as f64;
    let mut groups: HashMap<String, f64> = HashMap::new();
    for (key, _) in running.iter().filter_map(|download| limited_group(download)) {
        *groups.entry(key).or_default() += 1.0;
    }
    if current.is_some() && playlists.iter().any(|playlist| *playlist != current) {
        return Vec::new();
    }
    let mut chosen = Vec::new();
    for download in waiting {
        let limit = if current.is_some() { Some(limits.of_a_playlist) } else { limits.at_once };
        if limit.is_some_and(|limit| count >= limit) {
            break;
        }
        if current.is_some() && playlist_of(download) != current {
            continue;
        }
        if let Some((key, limit)) = limited_group(download) {
            let running = groups.entry(key).or_default();
            if *running >= limit {
                continue;
            }
            *running += 1.0;
        }
        count += 1.0;
        chosen.push(*download);
        if limits.one_by_one {
            break;
        }
    }
    chosen
}

/// Starts what may start, and says when to look again if nothing changes until then.
async fn check(app: &'static App) -> Result<Duration> {
    let _state = app.queue.state.lock().await;

    let fields: Vec<&str> = FIELDS.into_iter().chain([GROUP_LIMIT]).collect();
    let oldest = Sort::ascending("timestamp_start");
    let downloads = app.db.select(TABLE, &Filter::by("finished", false), &oldest, &fields).await?;
    // None starts any more as the server is stopping.
    let downloads = if app.queue.closed.load(Ordering::SeqCst) { Vec::new() } else { downloads };
    let now = js::now_ms();
    let retry_at = |download: &Value| js::numeric(download.field("retry_at")).unwrap_or(0.0) as i64;
    let is_waiting = |download: &&Value| {
        let uid = download.text("uid").unwrap_or("");
        let is_idle = !download.is_truthy("paused") && download.is_truthy("finished_step");
        is_idle && js::opt_to_number(download.field("step_index")) < 2.0 && app.queue.step(uid).is_none()
    };
    let (due, later): (Vec<&Value>, Vec<&Value>) =
        downloads.iter().filter(is_waiting).partition(|download| retry_at(download) <= now);
    let mut next = later.iter().map(|download| retry_at(download) - now).min();
    let waiting = without_orphans(app, due).await?;

    let running: Vec<&Value> = downloads.iter().filter(|download| download.is_truthy("running")).collect();
    let gap = js::numeric(Some(&app.config.get("ytdl_min_sleep_between_downloads"))).unwrap_or(0.0).max(0.0);
    let gap = (gap * 1000.0).floor() as i64;
    let until_next = app.queue.last_start.load(Ordering::SeqCst) + gap - now;
    if gap > 0 && until_next > 0 && !waiting.is_empty() {
        next = Some(next.map_or(until_next, |next| next.min(until_next)));
    } else {
        let limits = Limits {
            at_once: most_at_once(app.config),
            of_a_playlist: most_of_a_playlist(app.config),
            one_by_one: gap > 0,
        };
        for download in choose(&running, &waiting, &limits) {
            app.queue.last_start.store(now, Ordering::SeqCst);
            begin(app, download).await?;
            if gap > 0 {
                next = Some(next.map_or(gap, |next| next.min(gap)));
            }
        }
    }
    Ok(next.map_or(IDLE, |next| Duration::from_millis(next.max(1) as u64).min(IDLE)))
}

/// Leaves out the downloads of a subscription that is not there any more, which fail.
async fn without_orphans<'a>(app: &'static App, waiting: Vec<&'a Value>) -> Result<Vec<&'a Value>> {
    let subscriptions: HashSet<&str> = waiting.iter().filter_map(|download| download.filled("sub_id")).collect();
    if subscriptions.is_empty() {
        return Ok(waiting);
    }
    let filter = Filter::all().any_of("id", subscriptions);
    let there = app.db.select("subscriptions", &filter, &Sort::ascending("id"), &["id"]).await?;
    let there: HashSet<&str> = there.iter().filter_map(|subscription| subscription.text("id")).collect();
    let mut kept = Vec::new();
    for download in waiting {
        match download.filled("sub_id").filter(|id| !there.contains(id)) {
            None => kept.push(download),
            Some(id) => {
                let message = format!("Download failed as subscription with id '{id}' is missing!");
                fail(app, download.text("uid").unwrap_or(""), &message, Some("sub_id_missing")).await?;
            }
        }
    }
    Ok(kept)
}

/// Starts the next step of a download. The state has to be held.
async fn begin(app: &'static App, download: &Value) -> Result<()> {
    let uid = download.text("uid").unwrap_or("").to_string();
    let index = js::numeric(download.field("step_index")).unwrap_or(0.0);
    let started = json!({"step_index": js::number(index + 1.0), "finished_step": false, "running": true});
    set(app, &uid, started).await?;
    let Some(download) = app.db.get(TABLE, &Filter::by("uid", uid.as_str())).await? else { return Ok(()) };
    let step = Arc::new(Step::default());
    app.queue.steps.lock().unwrap_or_else(PoisonError::into_inner).insert(uid.clone(), step.clone());
    let is_lookup = index < 1.0;
    tokio::spawn(async move {
        // On a task of its own, so that one that panics is told of like any other failure.
        let running = step.clone();
        let work = tokio::spawn(async move {
            if is_lookup { info::run(app, &running, download).await } else { fetch::run(app, &running, download).await }
        });
        let result = work.await.unwrap_or_else(|error| Err(Stop::Broken(error.into())));
        if let Err(error) = end(app, &uid, &step, result, is_lookup).await {
            log::error(format!("Could not store what became of download {uid}: {error}"));
        }
        app.queue.wake();
    });
    Ok(())
}

/// Writes what a step came to, unless whoever stopped it did.
async fn end(
    app: &'static App,
    uid: &str,
    step: &Step,
    result: std::result::Result<Done, Stop>,
    is_lookup: bool,
) -> Result<()> {
    {
        let _state = app.queue.state.lock().await;
        app.queue.steps.lock().unwrap_or_else(PoisonError::into_inner).remove(uid);
        if step.is_stopped() {
            return Ok(());
        }
        match result {
            Ok(Done { mut changes, finished }) => {
                changes["finished_step"] = true.into();
                changes["running"] = false.into();
                if finished {
                    changes["finished"] = true.into();
                    changes["step_index"] = 3.into();
                    changes["percent_complete"] = 100.into();
                }
                set(app, uid, changes).await?;
                if finished {
                    give_to_sync(app, uid.into());
                }
            }
            Err(stop) => {
                let Some(Failure { kind, message }) = stop.failure(is_lookup) else { return Ok(()) };
                log::error(&message);
                fail(app, uid, &message, Some(kind)).await?;
            }
        }
    }
    batch::finish(app, uid).await
}

/// Gives what a download made to the synced playlist it is for, which is not waited for.
fn give_to_sync(app: &'static App, uid: String) {
    tokio::spawn(async move {
        let given = syncs::download_finished(app, &uid).await;
        given.unwrap_or_else(|error| log::error(format!("Could not give download {uid} to its playlist: {error}")));
    });
}

/// Records that a download failed, unless it is worth another try later. The state has to be
/// held.
async fn fail(app: &'static App, uid: &str, message: &str, kind: Option<&str>) -> Result<()> {
    let Some(download) = app.db.get(TABLE, &Filter::by("uid", uid)).await? else { return Ok(()) };
    if download.is_truthy("error") {
        return Ok(());
    }
    let message = Some(errors::shorten(message)).filter(|message| !message.is_empty());
    let message = message.unwrap_or_else(|| "Unknown download error.".into());
    if retry_later(app, &download, &message).await? {
        return Ok(());
    }
    let is_of_subscription = download.is_truthy("sub_id");
    let is_skippable = is_of_subscription && errors::is_skippable(&message, kind);
    let is_transient = is_of_subscription && errors::is_transient(&message);
    if is_skippable && !is_transient {
        skip_from_now_on(app, &download, kind.unwrap_or("download failure")).await;
        if kind == Some("join_only") && app.config.is_on("ytdl_skip_join_only_videos") {
            skip_members_only(app, &download, &message).await?;
        }
    }
    if !is_skippable {
        notifications::download_failed(app, &download, &message, kind).await;
    }
    let failed = json!({
        "error": message,
        "error_summary": message,
        "finished": true,
        "running": false,
        "error_type": kind,
    });
    set(app, uid, failed).await?;
    if is_skippable {
        subscriptions::count_skipped(app, download.text("sub_id").unwrap_or("")).await?;
    }
    if is_transient { app.db.remove(TABLE, &Filter::by("uid", uid)).await } else { Ok(()) }
}

/// yt-dlp's JavaScript runtime being killed, for want of memory most often, passes. The step is
/// tried again by the same download a while later.
async fn retry_later(app: &App, download: &Value, message: &str) -> Result<bool> {
    let tries = js::numeric(download.field("retry_count")).unwrap_or(0.0).max(0.0) as usize;
    let Some(reason) = errors::killed_runtime(message).filter(|_| !download.is_truthy("cancelled")) else {
        return Ok(false);
    };
    let Some(delay) = RETRY_DELAYS.get(tries) else { return Ok(false) };
    let changes = json!({"retry_count": tries + 1, "retry_at": js::now_ms() + delay, "retry_reason": reason});
    let mut changes = step_back(download, changes);
    changes["finished_step"] = true.into();
    set(app, download.text("uid").unwrap_or(""), changes).await?;
    let name = download.filled("title").or(download.text("url")).unwrap_or("");
    let minutes = delay / 60_000;
    log::warn(format!(
        "Download '{name}' failed because the downloader's JavaScript runtime was killed ({reason}). Trying again in \
         {minutes} minute{} (retry {} of {}).",
        if minutes == 1 { "" } else { "s" },
        tries + 1,
        RETRY_DELAYS.len()
    ));
    Ok(true)
}

/// Which video a download is of, as far as is known, and its title.
fn identity(download: &Value) -> Option<(String, String, Value)> {
    let (extractor, id, info) = source::of_download(download)?;
    let title = [&info, download].into_iter().find_map(|of| of.filled("title")).map(Value::from);
    Some((extractor, id, title.unwrap_or_default()))
}

async fn archive_as(app: &App, download: &Value, extractor: &str, id: &str, title: Value) -> Result<()> {
    let item = archive::Item {
        extractor: extractor.into(),
        id: id.into(),
        kind: download.value("type"),
        owner: download.text("user_uid"),
        subscription: download.text("sub_id"),
    };
    archive::add(app, &item, title).await
}

/// Puts a subscription's video on the list of what was downloaded, so that it is not found
/// again at each check.
async fn skip_from_now_on(app: &App, download: &Value, reason: &str) {
    let uid = download.text("uid").unwrap_or("");
    let Some((extractor, id, title)) = identity(download) else {
        return log::warn(format!(
            "Could not archive failed subscription download '{uid}' because no source id was available."
        ));
    };
    let subscription = download.text("sub_id").unwrap_or("");
    match archive_as(app, download, &extractor, &id, title).await {
        Ok(()) => log::info(format!(
            "Archived skipped subscription video {extractor}:{id} after {reason} for subscription {subscription}."
        )),
        Err(error) => log::warn(format!(
            "Failed to archive skipped subscription video {extractor}:{id} for subscription {subscription}: {error}"
        )),
    }
}

/// The same, going by the video that yt-dlp names, which is not the one the download is of when
/// that is a playlist.
async fn skip_members_only(app: &App, download: &Value, message: &str) -> Result<()> {
    let Some(found) = MEMBERS_ONLY.captures(message) else { return Ok(()) };
    let is_known = identity(download).is_some_and(|(_, id, _)| id == found[2]);
    if is_known { Ok(()) } else { archive_as(app, download, &found[1], &found[2], Value::Null).await }
}

/// A download that can be stopped, or None when it is over or too far for that.
async fn stoppable(app: &App, uid: &str, what: &str) -> Result<Option<(Value, Option<Arc<Step>>)>> {
    let Some(download) = app.db.get(TABLE, &Filter::by("uid", uid)).await? else { return Ok(None) };
    let step = app.queue.step(uid);
    let is_finishing = step.as_ref().is_some_and(|step| step.finishing.load(Ordering::SeqCst));
    if download.is_truthy("finished") || is_finishing {
        log::info(format!("Download {uid} could not be {what} before completing."));
        return Ok(None);
    }
    Ok(Some((download, step)))
}

/// Waits for a step's process to be gone, so that nothing writes to the files any more.
async fn stop(process: Option<Arc<Process>>) {
    if let Some(process) = process {
        process.kill().await;
    }
}

/// Pauses a download, which goes back to before the step it is in. Says whether it did.
pub async fn pause(app: &App, uid: &str) -> Result<bool> {
    let process = {
        let _state = app.queue.state.lock().await;
        let Some((download, step)) = stoppable(app, uid, "paused").await? else { return Ok(false) };
        if download.is_truthy("paused") {
            log::warn(format!("Download {uid} is already paused!"));
            return Ok(false);
        }
        log::info(format!("Pausing download {uid}"));
        let process = step.and_then(|step| step.work.stop());
        set(app, uid, step_back(&download, json!({"paused": true}))).await?;
        process
    };
    stop(process).await;
    app.queue.wake();
    Ok(true)
}

pub async fn resume(app: &App, uid: &str) -> Result<bool> {
    let _state = app.queue.state.lock().await;
    let Some(download) = app.db.get(TABLE, &Filter::by("uid", uid)).await? else { return Ok(false) };
    if !download.is_truthy("paused") {
        log::warn(format!("Download {uid} is not paused!"));
        return Ok(false);
    }
    // Cancelling leaves the pause, so one that was both still reads as paused.
    if download.is_truthy("cancelled") || download.is_truthy("finished") {
        log::warn(format!("Download {uid} has ended and cannot be resumed."));
        return Ok(false);
    }
    set(app, uid, step_back(&download, json!({"paused": false}))).await?;
    app.queue.wake();
    Ok(true)
}

pub async fn cancel(app: &'static App, uid: &str) -> Result<bool> {
    let process = {
        let _state = app.queue.state.lock().await;
        let Some((_, step)) = stoppable(app, uid, "cancelled").await? else { return Ok(false) };
        log::info(format!("Cancelling download {uid}"));
        let process = step.and_then(|step| step.work.stop());
        set(app, uid, json!({"cancelled": true})).await?;
        fail(app, uid, "Cancelled", Some("cancelled")).await?;
        process
    };
    stop(process).await;
    batch::finish(app, uid).await?;
    app.queue.wake();
    Ok(true)
}

/// Takes a download out of the queue, stopping it first. A subscription's video that was paused
/// or could not be had is not found again at the next check.
pub async fn clear(app: &App, uid: &str) -> Result<()> {
    take_out(app, uid, true).await
}

/// The same, and a subscription's next check can find the video again.
pub async fn discard(app: &App, uid: &str) -> Result<()> {
    take_out(app, uid, false).await
}

/// Takes out every download of a subscription in that way. The newest go first, so that none of
/// those that wait starts as others are stopped.
pub async fn discard_all(app: &App, subscription: &str) -> Result<()> {
    for uid in uids(app, &Filter::by("sub_id", subscription)).await?.iter().rev() {
        discard(app, uid).await?;
    }
    Ok(())
}

async fn take_out(app: &App, uid: &str, skip: bool) -> Result<()> {
    let (process, download) = {
        let _state = app.queue.state.lock().await;
        let filter = Filter::by("uid", uid);
        let Some(download) = app.db.get(TABLE, &filter).await? else { return Ok(()) };
        let process = app.queue.step(uid).and_then(|step| step.work.stop());
        if skip && download.is_truthy("sub_id") {
            let message = download.text("error_summary").unwrap_or("");
            let kind = download.filled("error_type");
            let failed = !message.is_empty() || kind.is_some();
            if download.is_truthy("paused") && !download.is_truthy("finished") {
                skip_from_now_on(app, &download, "being cleared from the download queue").await;
            } else if failed && errors::is_skippable(message, kind) && !errors::is_transient(message) {
                skip_from_now_on(app, &download, kind.unwrap_or("download failure")).await;
            }
        }
        app.db.remove(TABLE, &filter).await?;
        (process, download)
    };
    stop(process).await;
    if !download.is_truthy("finished") {
        // The other parts of its playlist may have waited for it.
        batch::finish_with(app, &download).await?;
    }
    app.queue.wake();
    Ok(())
}

/// Clears each download that matches.
pub async fn clear_all(app: &App, filter: &Filter) -> Result<()> {
    for uid in uids(app, filter).await? {
        clear(app, &uid).await?;
    }
    Ok(())
}

pub async fn uids(app: &App, filter: &Filter) -> Result<Vec<String>> {
    let found = app.db.select(TABLE, filter, &Sort::ascending("timestamp_start"), &["uid", "timestamp_start"]).await?;
    Ok(found.iter().filter_map(|download| download.text("uid").map(String::from)).collect())
}

/// Takes out what is finished, in one step, as nothing is to be done about any of it.
pub async fn clear_finished(app: &App, filter: Filter) -> Result<()> {
    app.db.remove(TABLE, &filter.and("finished", true).when("error", Test::Missing)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_step_that_is_stopped_begins_anew() {
        let back = |download: Value| step_back(&download, json!({"paused": true}));
        let changes =
            |index: Value| json!({"paused": true, "finished_step": true, "step_index": index, "running": false});
        assert_eq!(back(json!({"running": true, "step_index": 2})), changes(json!(1)));
        let first = json!({"paused": true, "finished_step": true, "running": false});
        assert_eq!(back(json!({"running": true, "step_index": 0})), first);
        assert_eq!(back(json!({"finished_step": true, "step_index": 1})), json!({"paused": true, "running": false}));
    }

    fn download(uid: &str, options: Value) -> Value {
        json!({"uid": uid, "url": format!("https://example.com/{uid}"), "options": options})
    }

    fn chosen(running: &[Value], waiting: &[Value], limits: Limits) -> String {
        let (running, waiting): (Vec<_>, Vec<_>) = (running.iter().collect(), waiting.iter().collect());
        choose(&running, &waiting, &limits).iter().filter_map(|download| download.text("uid")).collect()
    }

    const FIVE: Limits = Limits { at_once: Some(5.0), of_a_playlist: 5.0, one_by_one: false };

    #[test]
    fn as_many_start_as_may_run() {
        let one = |uid| download(uid, json!({}));
        let all = ["a", "b", "c"].map(one);
        assert_eq!(chosen(&[], &all, FIVE), "abc");
        assert_eq!(chosen(&[one("x")], &all, Limits { at_once: Some(2.0), ..FIVE }), "a");
        assert_eq!(chosen(&[], &all, Limits { at_once: Some(0.0), ..FIVE }), "");
        assert_eq!(chosen(&[], &all, Limits { at_once: None, one_by_one: true, ..FIVE }), "a");
    }

    #[test]
    fn a_playlist_runs_by_itself() {
        let part = |uid, batch: &str| download(uid, json!({"playlistChunkRange": "1-2", "playlistBatchId": batch}));
        let other = download("o", json!({}));
        let waiting = [other.clone(), part("a", "1"), part("b", "2"), part("c", "1"), part("d", "1")];
        assert_eq!(chosen(&[], &waiting, FIVE), "acd");
        assert_eq!(chosen(&[], &waiting, Limits { of_a_playlist: 2.0, ..FIVE }), "ac");
        assert_eq!(chosen(std::slice::from_ref(&other), &waiting, FIVE), "");
        assert_eq!(chosen(&[part("x", "2")], &waiting, FIVE), "b");
    }

    #[test]
    fn a_group_keeps_to_its_limit() {
        let of = |uid, limit: Value| {
            download(uid, json!({"concurrentQueueGroupKey": "s", "concurrentQueueGroupLimit": limit}))
        };
        let waiting = [of("a", 2.into()), of("b", 2.into()), download("c", json!({}))];
        assert_eq!(chosen(&[], &waiting, FIVE), "abc");
        assert_eq!(chosen(&[of("x", 2.into())], &waiting, FIVE), "ac");
    }

    #[test]
    fn a_stopped_step_is_taken_again() {
        let running = json!({"running": true, "finished_step": false, "step_index": 2});
        let expected = json!({"paused": true, "finished_step": true, "step_index": 1, "running": false});
        assert_eq!(step_back(&running, json!({"paused": true})), expected);
        let waiting = json!({"running": false, "finished_step": true, "step_index": 1});
        assert_eq!(step_back(&waiting, json!({"paused": true})), json!({"paused": true, "running": false}));
    }

    #[test]
    fn a_video_is_known_by_its_metadata_or_its_link() {
        let link = json!({"url": "https://youtu.be/abc", "title": "T"});
        assert_eq!(identity(&link), Some(("youtube".into(), "abc".into(), "T".into())));
        let info = json!({"extractor": "Some:Tab", "id": 5, "title": "I"});
        let known = json!({"url": "https://example.com/a", "prefetched_info": [null, info]});
        assert_eq!(identity(&known), Some(("some".into(), "5".into(), "I".into())));
        assert_eq!(identity(&json!({"url": "https://example.com/a"})), None);
    }

    #[test]
    fn a_playlist_that_is_not_split_is_one_too() {
        let of = |options: Value| playlist_of(&json!({"url": "https://example.com/playlist/a", "options": options}));
        assert_eq!(of(json!({"ui_uid": 5})).unwrap(), "playlist-ui:5");
        assert_eq!(of(json!({})).unwrap(), "playlist-url:global:video:https://example.com/playlist/a");
        assert_eq!(of(json!({"additionalArgs": "--no-playlist"})), None);
    }

    #[tokio::test]
    async fn a_step_that_was_stopped_does_not_finish() {
        let (queue, step) = (Queue::default(), Step::default());
        assert!(step.finish(&queue).await.is_ok() && step.finishing.load(Ordering::SeqCst));
        let step = Step::default();
        step.work.stop();
        assert!(matches!(step.finish(&queue).await, Err(Stop::Stopped)));
        assert!(!step.finishing.load(Ordering::SeqCst));
    }

    #[test]
    fn a_step_says_why_it_did_not_come_to_its_end() {
        assert_eq!(Stop::Stopped.failure(true), None);
        assert_eq!(Stop::failed("join_only", "no").failure(true), Some(Failure::new("join_only", "no")));
        let broken = |is_lookup| Stop::from(Error::new("no")).failure(is_lookup).unwrap();
        let failure = Failure::new("info_retrieve_failed", "Unexpected error while getting download info: no");
        assert_eq!(broken(true), failure);
        assert_eq!(broken(false), Failure::new("unknown_error", "Unexpected error while downloading file: no"));
    }
}
