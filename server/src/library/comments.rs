//! Comments on files, read from their source with yt-dlp and kept in the metadata beside each.
//! They are retrieved for new downloads, by a task, and when the player asks, which can also
//! page past those that are kept.
//!
//! yt-dlp cannot start part way down the comments, so it always reads from the top. A page past
//! the kept ones therefore renews those as well.

use super::files;
use crate::app::App;
use crate::config::Config;
use crate::db::Filter;
use crate::downloads::args;
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::media::metadata;
use crate::ytdlp::{self, YT_DLP};
use crate::{log, tasks};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use tokio::sync::watch;
use url::Url;

/// The task that retrieves them for the whole library. Its options hold for the rest as well.
pub const TASK: &str = "retrieve_comments";
/// The name they have in a file's metadata, and the form they are kept in.
const KEPT: &str = "comments";
const VERSION: i64 = 1;

const MOST: usize = 10_000;
/// Replies kept below one comment, so that a long thread does not use up the limit.
const REPLIES: usize = 10;
/// The least a page past the kept comments adds, however few those are.
const SMALLEST_PAGE: usize = 20;
const LONGEST_TEXT: usize = 20_000;
const FETCH_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// How many the player can have under way, as they run beside each other.
const MOST_FOR_PLAYERS: usize = 3;
/// How long the player that asked has to collect them.
const KEPT_FOR_PLAYER: Duration = Duration::from_secs(5 * 60);

/// The sites yt-dlp can read comments from. Few of them heed a limit, so what comes is cut to it.
const SITES: [&str; 15] = [
    "youtube.com",
    "youtu.be",
    "youtube-nocookie.com",
    "soundcloud.com",
    "bilibili.com",
    "bilibili.tv",
    "biliintl.com",
    "instagram.com",
    "patreon.com",
    "rokfin.com",
    "gamejolt.com",
    "mixch.tv",
    "nicochannel.jp",
    "player.pia-live.jp",
    "banned.video",
];

/// The custom arguments that decide how a source is reached. The others shape downloads, which
/// this is not, and some would write files.
const NETWORK_OPTIONS: [&str; 4] = ["--proxy", "--source-address", "--socket-timeout", "--sleep-requests"];
const NETWORK_FLAGS: [&str; 4] = ["-4", "-6", "--force-ipv4", "--force-ipv6"];

/// What is before the host in an address, which can be a name and a password.
static CREDENTIALS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"//[^/\s@'"]+@"#).expect("the pattern is valid"));

pub fn are_enabled(config: &Config) -> bool {
    config.is_on("ytdl_enable_comments")
}

fn is_supported(file: &Value) -> bool {
    let Some(url) = file.text("url").and_then(|url| Url::parse(url).ok()) else { return false };
    let Some(host) = url.host_str().filter(|_| ["http", "https"].contains(&url.scheme())) else { return false };
    SITES.iter().any(|site| host.strip_suffix(site).is_some_and(|rest| rest.is_empty() || rest.ends_with('.')))
}

/// The options of the task.
#[derive(Clone, Debug)]
struct Options {
    most: usize,
    replies: bool,
    update: bool,
    delete_all: bool,
    exclude_spotify: bool,
    exclude_youtube_music: bool,
}

impl Options {
    fn of(stored: &Value) -> Result<Self> {
        let most = stored.field("max_comments").filter(|most| !most.is_null()).map_or(100.0, js::to_number);
        if most.fract() != 0.0 || !(1.0..=MOST as f64).contains(&most) {
            return Err(Error::refused(200, format!("Max comments per video must be between 1 and {MOST}.")));
        }
        Ok(Self {
            most: most as usize,
            replies: stored.field("include_threads") != Some(&false.into()),
            update: stored.is_true("update_existing"),
            delete_all: stored.is_true("delete_all"),
            exclude_spotify: stored.is_true("exclude_spotify"),
            exclude_youtube_music: stored.is_true("exclude_youtube_music"),
        })
    }

    async fn read(app: &App) -> Result<Self> {
        Self::of(&tasks::options(app, TASK).await?)
    }
}

/// Which synced playlist a file was downloaded for, if one.
#[derive(Default)]
pub struct Sync {
    pub spotify: bool,
    /// The uid of a synced playlist from the other source.
    pub youtube: Option<String>,
}

async fn is_music_sync(app: &App, uid: &str) -> Result<bool> {
    let sync = app.db.get("youtube_playlists", &Filter::by("uid", uid)).await?;
    Ok(sync.is_some_and(|sync| sync.is_true("youtube_music")))
}

/// Whether the task leaves out the files of a playlist, which the player then shows as music.
/// The options are looked at one by one, as a limit the task refuses changes nothing about this.
pub async fn are_left_out_of(app: &App, playlist: &Value) -> Result<bool> {
    let (spotify, youtube) = (playlist.is_truthy("source_spotify_uid"), playlist.filled("source_youtube_uid"));
    if !spotify && youtube.is_none() {
        return Ok(false);
    }
    let options = tasks::options(app, TASK).await?;
    match youtube {
        _ if spotify => Ok(options.is_true("exclude_spotify")),
        Some(uid) if options.is_true("exclude_youtube_music") => is_music_sync(app, uid).await,
        _ => Ok(false),
    }
}

/// The files of the synced playlists the options leave out.
async fn left_out(app: &App, options: &Options) -> Result<HashSet<String>> {
    let mut syncs = Vec::new();
    if options.exclude_spotify {
        syncs.extend(app.db.find("spotify_playlists", &Filter::all()).await?);
    }
    if options.exclude_youtube_music {
        syncs.extend(app.db.find("youtube_playlists", &Filter::by("youtube_music", true)).await?);
    }
    let tracks = syncs.iter().flat_map(|sync| sync.list("tracks"));
    Ok(tracks.filter_map(|track| track.filled("file_uid")).map(String::from).collect())
}

fn network_arguments(custom: &str) -> Vec<String> {
    let mut picked = Vec::new();
    let mut arguments = custom.split(",,");
    while let Some(argument) = arguments.next() {
        let name = argument.split('=').next().unwrap_or("");
        if NETWORK_FLAGS.contains(&argument) || (NETWORK_OPTIONS.contains(&name) && name != argument) {
            picked.push(argument.into());
        } else if NETWORK_OPTIONS.contains(&name)
            && let Some(value) = arguments.next()
        {
            picked.extend([argument.into(), value.into()]);
        }
    }
    picked
}

fn arguments(config: &Config, most: usize, replies: bool) -> Vec<String> {
    // In yt-dlp's order: comments in all, those that are no reply, replies, replies to one, and
    // for those that know it, how deep they go.
    let replies = if replies { format!("all,{REPLIES}") } else { "0,0,1".into() };
    // It asks for the newest first unless told otherwise.
    let extractor = format!("youtube:comment_sort=top;max_comments={most},all,{replies}");
    let mut arguments: Vec<String> = [
        "--skip-download",
        "--ignore-no-formats-error",
        "--no-playlist",
        "--flat-playlist",
        "--write-comments",
        "--dump-single-json",
        "--no-warnings",
        "--extractor-args",
        &extractor,
    ]
    .map(String::from)
    .into();
    arguments.extend(args::configured_cookies(config));
    arguments.extend(network_arguments(&config.text("ytdl_custom_args")));
    args::with_impersonation(config, YT_DLP, arguments)
}

fn read_one(raw: &Value) -> Option<Value> {
    let id = raw.field("id").filter(|id| id.is_string() || id.is_number()).map(js::to_text)?;
    let text = raw.text("text")?;
    let number = |name| js::finite(raw.field(name)).map(js::number);
    let parent = raw.field("parent").filter(|parent| js::truthy(parent)).map(js::to_text);
    Some(json!({
        "id": id,
        "parent": parent.filter(|parent| parent != "root"),
        "text": js::slice_to(text, LONGEST_TEXT),
        "author": raw.text("author").unwrap_or(""),
        "author_is_uploader": raw.is_true("author_is_uploader"),
        "author_is_verified": raw.is_true("author_is_verified"),
        "is_pinned": raw.is_true("is_pinned"),
        "is_favorited": raw.is_true("is_favorited"),
        "like_count": number("like_count"),
        // An estimate, which yt-dlp makes from words such as "2 years ago".
        "timestamp": number("timestamp"),
        "edited": raw.text("_time_text").is_some_and(|text| text.contains("(edited)")),
    }))
}

/// The comments of an answer in the order the source ranked them, each once.
fn read_all(raw: &[Value], most: usize) -> Vec<Value> {
    let mut seen = HashSet::new();
    let comments = raw.iter().filter_map(read_one);
    comments.filter(|comment| seen.insert(comment.text("id").unwrap_or("").to_string())).take(most).collect()
}

/// What is kept of a file's comments, or None when there are none.
fn kept(config: &Config, file: &Value) -> Result<Option<Value>> {
    let kept = metadata::kept(config, file, KEPT)?;
    Ok(kept.filter(|kept| kept.field("version") == Some(&VERSION.into()) && !kept.list("items").is_empty()))
}

/// What to tell somebody of a run that failed. The rest of what yt-dlp said is in the log.
fn reason(said: &str) -> String {
    match said.lines().find_map(|line| line.strip_prefix("ERROR:")) {
        Some(line) => CREDENTIALS.replace_all(line.trim(), "//***@").into_owned(),
        None => "yt-dlp could not retrieve the comments. See the server log for details.".into(),
    }
}

struct Page {
    /// Whether the source has comments at all. They can be turned off.
    available: bool,
    comments: Vec<Value>,
    fetched_at: Option<String>,
    has_more: bool,
}

/// Reads this far down the comments of a file, and keeps the first page of them.
async fn retrieve_page(app: &'static App, file: &Value, page: usize, options: &Options) -> Result<Page> {
    if !is_supported(file) {
        return Err(Error::new("Comments cannot be retrieved from this source."));
    }
    // Read for the first page as well: if they could not be kept, the source is not asked.
    let kept = kept(app.config, file)?.filter(|_| page > 1);
    let size = kept.as_ref().and_then(|kept| js::finite(kept.field("max_comments")));
    let size = size.map_or(options.most, |size| (size as usize).clamp(1, MOST));
    let replies = kept.as_ref().and_then(|kept| kept.field("include_threads")).map_or(options.replies, js::truthy);
    let most = (page - 1).saturating_mul(size.max(SMALLEST_PAGE)).saturating_add(size).min(MOST);

    let url = file.text("url").unwrap_or("");
    let arguments = arguments(app.config, most, replies);
    let run = ytdlp::run_within(app, YT_DLP, arguments, url, FETCH_TIMEOUT).await;
    let run = run.ok_or_else(|| Error::new("The comments took too long to retrieve."))?;
    let Some([info, ..]) = run.found() else { return Err(Error::new(reason(&run.said))) };
    let Some(raw) = info.field("comments").and_then(Value::as_array) else {
        return Ok(Page { available: false, comments: Vec::new(), fetched_at: None, has_more: false });
    };
    let comments = read_all(raw, most);
    let mut fetched_at = None;
    // That nothing came is no reason to throw away what there was.
    if !comments.is_empty() {
        let now = files::get(app, file.text("uid").unwrap_or(""), None).await?;
        let Some(now) = now.filter(|now| now.field("path") == file.field("path")) else {
            return Err(Error::new("The file changed while its comments were being retrieved."));
        };
        let time = js::now_text();
        let first_page = json!({
            "version": VERSION,
            "sort": "top",
            "fetched_at": time,
            "max_comments": size,
            "include_threads": replies,
            "items": comments[..size.min(comments.len())],
        });
        metadata::keep(app.config, &now, KEPT, Some(first_page))?;
        fetched_at = Some(time);
    }
    Ok(Page { available: true, comments, fetched_at, has_more: raw.len() >= most && most < MOST })
}

/// What became of a retrieval.
enum Outcome {
    /// It was no longer wanted when its turn came.
    Dropped,
    Failed(String),
    Complete(Page),
}

type Ending = watch::Receiver<Option<Arc<Outcome>>>;

#[derive(Default)]
struct Job {
    /// Asked for by a player, which collects what comes of it.
    for_player: bool,
    started: bool,
    ended: Option<Instant>,
    outcome: watch::Sender<Option<Arc<Outcome>>>,
}

impl Job {
    fn is_open(&self) -> bool {
        self.ended.is_none()
    }
}

/// By the file's uid and the page.
type Key = (String, usize);

fn key(file: &Value, page: usize) -> Key {
    (file.text("uid").unwrap_or("").into(), page)
}

#[derive(Default)]
struct State {
    /// Those under way or waiting, and those a player has yet to collect.
    jobs: HashMap<Key, Job>,
    /// New downloads, whose comments are retrieved one after the other.
    waiting: VecDeque<(Value, Sync)>,
    at_work: bool,
}

impl State {
    fn prune(&mut self) {
        self.jobs.retain(|_, job| job.ended.is_none_or(|ended| ended.elapsed() < KEPT_FOR_PLAYER));
    }

    fn end(&mut self, key: &Key, outcome: Outcome) {
        let Some(job) = self.jobs.get_mut(key) else { return };
        job.ended = Some(Instant::now());
        job.outcome.send_replace(Some(Arc::new(outcome)));
        // A run over the whole library would hold on to every comment it read.
        if !job.for_player {
            self.jobs.remove(key);
        }
    }

    fn is_waiting(&self, key: &Key) -> bool {
        self.jobs.get(key).is_some_and(|job| job.is_open() && !job.started)
    }
}

#[derive(Default)]
pub struct Comments(Mutex<State>);

impl Comments {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn are_retrieved(&self, uid: &str) -> bool {
        self.state().jobs.iter().any(|((of, _), job)| of == uid && job.is_open())
    }
}

/// Starts a retrieval, or joins one of the same page. One that waits for its turn starts now.
fn begin(
    app: &'static App,
    state: &mut State,
    file: &Value,
    page: usize,
    options: Options,
    for_player: bool,
) -> Ending {
    let key = key(file, page);
    let mut job = state.jobs.remove(&key).filter(Job::is_open).unwrap_or_default();
    job.for_player |= for_player;
    let ending = job.outcome.subscribe();
    if !std::mem::replace(&mut job.started, true) {
        let (file, key) = (file.clone(), key.clone());
        tokio::spawn(async move {
            let outcome = match retrieve_page(app, &file, page, &options).await {
                Ok(page) => Outcome::Complete(page),
                Err(error) => {
                    log::warn(format!("Could not retrieve the comments of file {}: {error}", key.0));
                    Outcome::Failed(error.message)
                }
            };
            app.comments.state().end(&key, outcome);
        });
    }
    state.jobs.insert(key, job);
    ending
}

async fn end_of(mut ending: Ending) -> Arc<Outcome> {
    let outcome = ending.wait_for(Option::is_some).await.ok().and_then(|outcome| outcome.clone());
    outcome.unwrap_or_else(|| Arc::new(Outcome::Dropped))
}

/// Starts retrieving a page of a file's comments for the player, which then asks how it goes.
pub async fn retrieve(app: &'static App, file: &Value, page: Option<usize>) -> Result<()> {
    let refuse = |reason: &str| Err(Error::refused(200, reason));
    if !are_enabled(app.config) {
        return refuse("Comments are disabled.");
    }
    let Some(page) = page else { return refuse("Invalid comment page.") };
    if page > 1 && !app.config.is_on("ytdl_allow_interactive_comment_scroll") {
        return refuse("Interactive comment scrolling is disabled.");
    }
    if !is_supported(file) {
        return refuse("Comments cannot be retrieved from this source.");
    }
    let options = Options::read(app).await?;
    let mut state = app.comments.state();
    state.prune();
    let joins = state.jobs.get(&key(file, page)).is_some_and(|job| job.is_open() && job.started);
    if !joins && state.jobs.values().filter(|job| job.for_player && job.is_open()).count() >= MOST_FOR_PLAYERS {
        return refuse("Too many comments are being retrieved at once. Try again when one finishes.");
    }
    begin(app, &mut state, file, page, options, true);
    Ok(())
}

/// How a retrieval goes, with what it brought once it is done, or None when there is none.
pub fn status(app: &App, uid: &str, page: Option<usize>) -> Option<Value> {
    let mut state = app.comments.state();
    state.prune();
    let job = state.jobs.get(&(uid.to_string(), page?))?;
    let outcome = job.outcome.borrow().clone();
    Some(match outcome.as_deref() {
        None => json!({"status": "running", "error": null}),
        Some(Outcome::Dropped) => json!({"status": "dropped", "error": null}),
        Some(Outcome::Failed(error)) => json!({"status": "failed", "error": error}),
        Some(Outcome::Complete(page)) => json!({
            "status": "complete",
            "error": null,
            "available": page.available,
            "comments": page.comments,
            "fetched_at": page.fetched_at,
            "has_more": page.has_more,
        }),
    })
}

/// What the player shows for a file. Metadata that cannot be read has no comments in it.
pub fn describe(app: &App, file: &Value) -> Map<String, Value> {
    let uid = file.text("uid").unwrap_or("");
    let kept = kept(app.config, file).unwrap_or_else(|error| {
        log::verbose(format!("Could not read the comments of file {uid}: {error}"));
        None
    });
    let kept = kept.unwrap_or_default();
    Map::from_iter([
        ("comments".to_string(), kept.list("items").into()),
        ("fetched_at".to_string(), kept.value("fetched_at")),
        ("supported".to_string(), is_supported(file).into()),
        ("retrieving".to_string(), app.comments.are_retrieved(uid).into()),
    ])
}

/// Has the comments of a new download retrieved when its turn comes, if that is turned on.
pub fn queue(app: &'static App, file: &Value, sync: Sync) {
    let config = app.config;
    if !are_enabled(config) || !config.is_on("ytdl_auto_retrieve_comments") || !is_supported(file) {
        return;
    }
    let mut state = app.comments.state();
    let key = key(file, 1);
    if state.jobs.get(&key).is_some_and(Job::is_open) {
        return;
    }
    state.jobs.insert(key, Job::default());
    state.waiting.push_back((file.clone(), sync));
    if !std::mem::replace(&mut state.at_work, true) {
        tokio::spawn(work_off(app));
    }
}

async fn work_off(app: &'static App) {
    loop {
        let (file, sync) = {
            let mut state = app.comments.state();
            let Some(next) = state.waiting.pop_front() else {
                state.at_work = false;
                return;
            };
            next
        };
        let key = key(&file, 1);
        // Both are looked at now, as they may have changed since it was added.
        let options = if are_enabled(app.config) { wanted(app, &sync).await } else { Ok(None) };
        let options = options.unwrap_or_else(|error| {
            log::warn(format!("Could not retrieve the comments of file {}: {error}", key.0));
            None
        });
        let ending = {
            let mut state = app.comments.state();
            // A player may have asked for it in the meantime, or somebody had all of them deleted.
            if !state.is_waiting(&key) {
                continue;
            }
            match options {
                Some(options) => begin(app, &mut state, &file, 1, options, false),
                None => {
                    state.end(&key, Outcome::Dropped);
                    continue;
                }
            }
        };
        end_of(ending).await;
    }
}

/// The options, unless they leave out what was downloaded for this playlist.
async fn wanted(app: &App, sync: &Sync) -> Result<Option<Options>> {
    let options = Options::read(app).await?;
    let is_left_out = match &sync.youtube {
        _ if sync.spotify => options.exclude_spotify,
        Some(uid) => options.exclude_youtube_music && is_music_sync(app, uid).await?,
        None => false,
    };
    Ok((!is_left_out).then_some(options))
}

async fn delete_all(app: &App) -> Result<()> {
    // First, so that a run that is cut short does not leave a schedule deleting them again.
    app.db.update("tasks", &Filter::by("key", TASK), json!({"options.delete_all": false})).await?;
    // Nothing that waits or is under way may put any back.
    let open: Vec<Ending> = {
        let mut state = app.comments.state();
        for (file, _) in std::mem::take(&mut state.waiting) {
            let key = key(&file, 1);
            if state.is_waiting(&key) {
                state.end(&key, Outcome::Dropped);
            }
        }
        state.jobs.values().filter(|job| job.is_open()).map(|job| job.outcome.subscribe()).collect()
    };
    for ending in open {
        end_of(ending).await;
    }
    let (mut deleted, mut failed) = (0, 0);
    for file in app.db.find("files", &Filter::all()).await? {
        // One that is gone shows none.
        if !file.text("path").is_some_and(|path| Path::new(path).exists()) {
            continue;
        }
        match metadata::keep(app.config, &file, KEPT, None) {
            Ok(had_any) => deleted += usize::from(had_any),
            Err(error) => {
                failed += 1;
                log::warn(format!(
                    "Could not delete the comments of file {}: {error}",
                    js::to_text(&file.value("uid"))
                ));
            }
        }
    }
    // Nor may a player still collect what was just deleted.
    app.comments.state().jobs.retain(|_, job| job.is_open());
    log::info(format!("Retrieve comments: deleted the comments of {deleted} file(s), {failed} failed."));
    note_result(app, json!({"deleted": deleted, "failed": failed})).await?;
    if failed > 0 {
        return Err(Error::new(format!(
            "The comments of {failed} file(s) could not be deleted. See the server log for details."
        )));
    }
    Ok(())
}

async fn note_result(app: &App, result: Value) -> Result<()> {
    app.db.update("tasks", &Filter::by("key", TASK), json!({"result": result})).await
}

/// Retrieves the comments of every file that has none, or does what else the options say.
pub async fn run(app: &'static App) -> Result<()> {
    note_result(app, Value::Null).await?;
    let options = Options::read(app).await?;
    if options.delete_all {
        return delete_all(app).await;
    }
    let (mut retrieved, mut updated, mut skipped, mut empty, mut failed) = (0, 0, 0, 0, 0);
    let left_out = left_out(app, &options).await?;
    for file in app.db.find("files", &Filter::all()).await? {
        if !are_enabled(app.config) {
            break;
        }
        let uid = file.text("uid").unwrap_or("");
        if !is_supported(&file) || app.comments.are_retrieved(uid) || left_out.contains(uid) {
            skipped += 1;
            continue;
        }
        let had_any = match kept(app.config, &file) {
            Ok(kept) => kept.is_some(),
            Err(error) => {
                log::verbose(format!("Skipping the comments of file {uid}: {error}"));
                skipped += 1;
                continue;
            }
        };
        if had_any && !options.update {
            skipped += 1;
            continue;
        }
        let ending = begin(app, &mut app.comments.state(), &file, 1, options.clone(), false);
        match end_of(ending).await.as_ref() {
            Outcome::Complete(page) if page.comments.is_empty() => empty += 1,
            Outcome::Complete(_) if had_any => updated += 1,
            Outcome::Complete(_) => retrieved += 1,
            Outcome::Failed(_) | Outcome::Dropped => failed += 1,
        }
    }
    let result =
        json!({"retrieved": retrieved, "updated": updated, "skipped": skipped, "empty": empty, "failed": failed});
    note_result(app, result).await?;
    log::info(format!(
        "Retrieve comments: {retrieved} retrieved, {updated} updated, {empty} without comments, {skipped} skipped, \
         {failed} failed."
    ));
    // Videos are removed or made private, so that some fail is to be expected. All of them is not.
    if failed > 0 && retrieved + updated + empty == 0 {
        return Err(Error::new(format!(
            "Comments could not be retrieved for any of {failed} file(s). See the server log for details."
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_which_sites_have_comments() {
        for (url, supported) in [
            ("https://www.youtube.com/watch?v=x", true),
            ("https://YouTu.be/x", true),
            ("https://notyoutube.com/watch?v=x", false),
            ("https://youtube.com.example.com/", false),
            ("ftp://youtube.com/x", false),
            ("youtube.com/watch", false),
            ("", false),
        ] {
            assert_eq!(is_supported(&json!({"url": url})), supported, "{url}");
        }
        assert!(!is_supported(&json!({"url": null})));
    }

    #[test]
    fn refuses_a_limit_out_of_range() {
        for most in [json!(0), json!(10_001), json!(1.5), json!("many"), json!("")] {
            assert!(Options::of(&json!({"max_comments": most})).is_err(), "{most}");
        }
        let options = Options::of(&json!({"max_comments": "25", "include_threads": null})).unwrap();
        assert!(options.most == 25 && options.replies && !options.update);
        assert_eq!(Options::of(&Value::Null).unwrap().most, 100);
        assert!(!Options::of(&json!({"include_threads": false})).unwrap().replies);
    }

    #[test]
    fn takes_only_what_is_about_the_network() {
        let custom = "-f,,best,,--proxy,,http://a:b@c,,-4,,--exec,,rm,,--socket-timeout=5,,--sleep-requests";
        assert_eq!(network_arguments(custom), ["--proxy", "http://a:b@c", "-4", "--socket-timeout=5"]);
        assert!(network_arguments("").is_empty());
    }

    #[test]
    fn reads_comments_once_and_in_order() {
        let raw = [
            json!({"id": "a", "parent": "root", "text": "One", "like_count": 3, "_time_text": "1 day ago (edited)"}),
            json!({"id": 7, "parent": "a", "text": "Two", "author": "@x", "is_pinned": true, "timestamp": "soon"}),
            json!({"id": "a", "text": "Again"}),
            json!({"id": "b"}),
            json!({"id": null, "text": "No id"}),
            json!("text"),
            json!({"id": "c", "text": "Three"}),
        ];
        let read = read_all(&raw, 10);
        assert_eq!(read.iter().map(|comment| comment.text("id").unwrap()).collect::<Vec<_>>(), ["a", "7", "c"]);
        assert!(read[0]["parent"].is_null() && read[0].is_true("edited") && read[0]["like_count"] == 3);
        assert!(read[1]["parent"] == "a" && read[1].is_true("is_pinned") && read[1]["timestamp"].is_null());
        assert_eq!(read_all(&raw, 1).len(), 1);
    }

    #[test]
    fn says_what_failed_without_a_password() {
        let said = "WARNING: x\nERROR:  Unable to use http://me:secret@proxy:80: refused\nmore";
        assert_eq!(reason(said), "Unable to use http://***@proxy:80: refused");
        assert!(reason("Traceback").starts_with("yt-dlp could not"));
    }
}
