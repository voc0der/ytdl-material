//! Runs yt-dlp or youtube-dl, and keeps the copy in `appdata/bin` up to date.

use crate::app::App;
use crate::config::{self, Config};
use crate::downloads::{args, errors};
use crate::error::{Error, Result};
use crate::http::client;
use crate::js::{self, Fields};
use crate::{jsonfile, log};
use futures_util::StreamExt;
use futures_util::future::join_all;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::ffi::OsString;
use std::io;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::watch;
use tokio::task::JoinHandle;

pub const YT_DLP: &str = "yt-dlp";
const YOUTUBE_DL: &str = "youtube-dl";
/// Where the cookies are that the settings page takes, which is how yt-dlp is given them too.
pub const COOKIES: &str = "appdata/cookies.txt";

const FOLDER: &str = "appdata/bin";
/// Which version each copy is.
const DETAILS: &str = "appdata/youtube-dl.json";
/// Older than any release, for a copy whose version is not known.
const OUTDATED: &str = "2020.00.00";
/// Stable can lag weeks behind what a site changed, and the other channels do not.
const CHANNELS: [(&str, &str); 3] = [
    ("stable", "yt-dlp/yt-dlp"),
    ("nightly", "yt-dlp/yt-dlp-nightly-builds"),
    ("master", "yt-dlp/yt-dlp-master-builds"),
];

const KILL_TIMEOUT: Duration = Duration::from_secs(10);

pub fn path(fork: &str) -> PathBuf {
    Path::new(FOLDER).join(fork)
}

pub fn default_fork(config: &Config) -> String {
    config.text("ytdl_default_downloader")
}

/// Whether every request is to look like a browser's, which takes an install that has what
/// that needs.
pub fn impersonates(config: &Config) -> bool {
    config::impersonation_available() && config.is_on("ytdl_use_ytdlp_impersonation")
}

/// What a run came to.
pub struct Run {
    /// The JSON it printed, or None when it failed in a way that makes what it printed useless.
    pub items: Option<Vec<Value>>,
    pub failed: bool,
    /// How it exited, when it was not stopped by a signal.
    pub code: Option<i32>,
    /// What it said on stderr, which is not only errors.
    pub said: String,
    /// What it failed with, by its exit code or the signal that stopped it.
    pub reason: String,
}

impl Run {
    fn not_started(reason: String) -> Self {
        Self { items: None, failed: true, code: None, said: String::new(), reason }
    }

    /// Why there is no result. yt-dlp's own words say it best, when there are any.
    pub fn problem(&self, otherwise: &str) -> String {
        let texts = [&self.said, &self.reason].map(|text| errors::shorten(text));
        texts.into_iter().find(|text| !text.is_empty()).unwrap_or_else(|| otherwise.into())
    }

    /// The items, when there are any.
    pub fn found(&self) -> Option<&[Value]> {
        self.items.as_deref().filter(|items| !items.is_empty())
    }
}

/// A run under way. yt-dlp starts processes of its own, such as ffmpeg, so it is given a
/// process group, which is stopped as a whole.
pub struct Process {
    /// None once it is gone, when the number can be another process's.
    group: Mutex<Option<i32>>,
    gone: watch::Sender<bool>,
}

impl Process {
    fn new(group: i32) -> Self {
        Self { group: Mutex::new(Some(group)), gone: watch::Sender::new(false) }
    }

    fn ended(&self) {
        *self.group.lock().unwrap_or_else(PoisonError::into_inner) = None;
        self.gone.send_replace(true);
    }

    /// Stops it, and returns once it is gone, so nothing writes to its files any more.
    pub async fn kill(&self) -> bool {
        let mut gone = self.gone.subscribe();
        if let Some(group) = *self.group.lock().unwrap_or_else(PoisonError::into_inner) {
            // SAFETY: this only sends a signal, to a group that is still this process's.
            unsafe { libc::kill(-group, libc::SIGKILL) };
        }
        let ended = tokio::time::timeout(KILL_TIMEOUT, gone.wait_for(|gone| *gone)).await.is_ok();
        if !ended {
            log::warn("Timed out waiting for yt-dlp to exit after it was killed.");
        }
        ended
    }
}

/// Every run under way, for stopping them all.
#[derive(Default)]
pub struct Processes {
    running: Mutex<HashMap<i32, Arc<Process>>>,
    closed: AtomicBool,
}

impl Processes {
    fn list(&self) -> Vec<Arc<Process>> {
        self.running.lock().unwrap_or_else(PoisonError::into_inner).values().cloned().collect()
    }

    pub async fn kill_all(&self) -> bool {
        let running = self.list();
        join_all(running.iter().map(|process| process.kill())).await.into_iter().all(|killed| killed)
    }

    /// Stops them all and lets no other start, as the server is stopping.
    pub async fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.kill_all().await;
    }
}

/// Told each line that is not JSON, as it is printed.
pub type OnLine = Arc<dyn Fn(&str) + Send + Sync>;
/// Given each item as it is printed.
pub type OnItem = Box<dyn FnMut(Value) + Send>;

/// Who hears of what a run prints while it goes on.
#[derive(Default)]
pub struct Listener {
    pub line: Option<OnLine>,
    /// Has the run keep no items itself. A line of JSON that cannot be read is then left out.
    pub item: Option<OnItem>,
}

/// Something that runs yt-dlp, more than once maybe, and can be stopped as it does.
#[derive(Default)]
pub struct Stoppable {
    stopped: watch::Sender<bool>,
    process: Mutex<Option<Arc<Process>>>,
}

/// Somebody stopped it.
pub struct Stopped;

impl Stoppable {
    pub fn is_stopped(&self) -> bool {
        *self.stopped.borrow()
    }

    /// Fails once it is stopped.
    pub fn go_on(&self) -> std::result::Result<(), Stopped> {
        if self.is_stopped() { Err(Stopped) } else { Ok(()) }
    }

    /// Stops it, and gives the process that may still have to end.
    pub fn stop(&self) -> Option<Arc<Process>> {
        self.stopped.send_replace(true);
        self.process.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    pub async fn run(
        &self,
        app: &'static App,
        fork: &str,
        arguments: Vec<String>,
        urls: &[&str],
        listener: Listener,
    ) -> std::result::Result<Run, Stopped> {
        self.go_on()?;
        let running = start(app, fork, arguments, urls, listener).await;
        let process = running.process.clone();
        *self.process.lock().unwrap_or_else(PoisonError::into_inner) = process.clone();
        // Stopped before there was a process to stop.
        if let (Err(Stopped), Some(process)) = (self.go_on(), process) {
            process.kill().await;
        }
        let run = running.wait().await;
        self.process.lock().unwrap_or_else(PoisonError::into_inner).take();
        self.go_on().map(|()| run)
    }

    /// Waits for something else than yt-dlp, but no longer than until it is stopped.
    pub async fn unless_stopped<T>(&self, work: impl Future<Output = T>) -> std::result::Result<T, Stopped> {
        let mut stopped = self.stopped.subscribe();
        tokio::select! {
            result = work => Ok(result),
            _ = stopped.wait_for(|stopped| *stopped) => Err(Stopped),
        }
    }
}

pub struct Running {
    pub process: Option<Arc<Process>>,
    result: JoinHandle<Run>,
}

impl Running {
    pub async fn wait(self) -> Run {
        self.result.await.unwrap_or_else(|error| Run::not_started(error.to_string()))
    }

    /// Stops it when it takes longer than this, and gives None then.
    async fn wait_within(self, limit: Duration) -> Option<Run> {
        let process = self.process.clone();
        let run = tokio::time::timeout(limit, self.wait()).await.ok();
        if let (None, Some(process)) = (&run, process) {
            process.kill().await;
        }
        run
    }
}

/// Hands on each line of a stream. Progress ends its lines with a carriage return.
async fn read_lines(mut stream: impl AsyncRead + Unpin, mut take: impl FnMut(&str)) {
    let mut buffer = Vec::new();
    let mut searched = 0;
    loop {
        match stream.read_buf(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let mut start = 0;
        while let Some(length) = buffer[searched..].iter().position(|byte| matches!(byte, b'\n' | b'\r')) {
            take(&String::from_utf8_lossy(&buffer[start..searched + length]));
            searched += length + 1;
            start = searched;
        }
        buffer.drain(..start);
        // A line of JSON can be megabytes long, so what was looked through once is not again.
        searched = buffer.len();
    }
    take(&String::from_utf8_lossy(&buffer));
}

/// The JSON a line holds. There can be other text before it.
fn json_in(line: &str) -> Option<&str> {
    line.find("{\"").map(|start| js::trim(&line[start..]))
}

#[derive(Default)]
struct Output {
    items: Vec<Value>,
    broken: bool,
}

async fn read_output(stdout: impl AsyncRead + Unpin, mut listener: Listener) -> Output {
    let mut output = Output::default();
    read_lines(stdout, |line| match (json_in(line), &listener.line) {
        (Some(text), _) => match (js::parse(text), &mut listener.item) {
            (Ok(item), Some(on_item)) => on_item(item),
            (Ok(item), None) => output.items.push(item),
            (Err(_), Some(_)) => {}
            (Err(_), None) => output.broken = true,
        },
        (None, Some(on_line)) if !line.is_empty() => on_line(line),
        _ => {}
    })
    .await;
    output
}

async fn read_errors(stderr: impl AsyncRead + Unpin, on_line: Option<OnLine>) -> String {
    let mut said = String::new();
    read_lines(stderr, |line| {
        if line.is_empty() {
            return;
        }
        said.push_str(line);
        said.push('\n');
        if let Some(on_line) = &on_line {
            on_line(line);
        }
    })
    .await;
    said
}

/// One video of several that cannot be had fails the whole run, though the others are fine.
fn is_one_of_several(said: &str) -> bool {
    said.contains("This video is unavailable") || said.contains("Private video")
}

fn command(app: &App, fork: &str, arguments: &[String], urls: &[&str]) -> Command {
    let mut command = Command::new(path(fork));
    command.args(arguments);
    // yt-dlp takes anything that looks like an option as one, wherever it is, and a URL can.
    command.arg("--").args(urls);
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).process_group(0);
    command.envs([
        ("DENO_NO_PROMPT", "1"),
        ("DENO_DIR", "/tmp/deno"),
        ("XDG_CACHE_HOME", "/tmp/cache"),
        ("HOME", "/tmp"),
    ]);
    if fork == YT_DLP && impersonates(app.config) {
        let configured = ["ytdl_ytdlp_impersonation_python_path", "YTDL_YTDLP_IMPERSONATION_PYTHON_PATH"];
        let configured = configured.iter().filter_map(std::env::var_os).find(|path| !path.is_empty());
        let mut path = configured.unwrap_or_else(|| "appdata/ytdlp-impersonation/python".into());
        if let Some(others) = std::env::var_os("PYTHONPATH").filter(|others| !others.is_empty()) {
            path.push(":");
            path.push::<OsString>(others);
        }
        command.env("PYTHONPATH", path);
    }
    command
}

/// yt-dlp finds the JavaScript runtime by itself, unless the settings name one. Naming one that
/// is not installed fails late, as a refused download.
fn with_runtime(config: &Config, fork: &str, arguments: Vec<String>) -> Vec<String> {
    let configured = config.text("ytdl_js_runtimes");
    if fork != YT_DLP || js::trim(&configured).is_empty() || args::has(&arguments, "--js-runtimes") {
        return arguments;
    }
    ["--js-runtimes".to_string(), js::trim(&configured).to_string()].into_iter().chain(arguments).collect()
}

/// Starts a run, after fetching yt-dlp when it is not there yet.
pub async fn start(
    app: &'static App,
    fork: &str,
    arguments: Vec<String>,
    urls: &[&str],
    listener: Listener,
) -> Running {
    let failed = |reason: String| {
        log::error(&reason);
        Running { process: None, result: tokio::spawn(async { Run::not_started(reason) }) }
    };
    let binary = path(fork);
    if !binary.exists() {
        fetch_missing(app, fork).await;
    }
    let is_closed = app.processes.closed.load(Ordering::SeqCst);
    if is_closed || !binary.exists() {
        let missing = format!("Could not find path for {fork} at {}", binary.display());
        return failed(if is_closed { "The server is stopping.".into() } else { missing });
    }
    let arguments = with_runtime(app.config, fork, arguments);
    log::debug(|| format!("{fork} args: {}", args::redact(&arguments).join(" ")));
    let mut child = match command(app, fork, &arguments, urls).spawn() {
        Ok(child) => child,
        Err(error) => return failed(format!("{fork} could not be started: {error}")),
    };
    let group = child.id().expect("it has not been waited for") as i32;
    let process = Arc::new(Process::new(group));
    app.processes.running.lock().unwrap_or_else(PoisonError::into_inner).insert(group, process.clone());

    let on_line = listener.line.clone();
    let mut output = tokio::spawn(read_output(child.stdout.take().expect("it is piped"), listener));
    let said = tokio::spawn(read_errors(child.stderr.take().expect("it is piped"), on_line));
    let watched = process.clone();
    let fork = fork.to_string();
    let result = tokio::spawn(async move {
        let status = child.wait().await;
        app.processes.running.lock().unwrap_or_else(PoisonError::into_inner).remove(&group);
        watched.ended();
        // What it started can outlive it with the output still open. It is not waited for.
        let read = tokio::time::timeout(KILL_TIMEOUT, &mut output).await;
        output.abort();
        let said = tokio::time::timeout(KILL_TIMEOUT, said).await;
        let output = read.ok().and_then(|read| read.ok()).unwrap_or_default();
        let said = said.ok().and_then(|read| read.ok()).unwrap_or_default();
        let (code, failed, reason) = match status {
            Ok(status) if status.success() => (status.code(), false, String::new()),
            ended => {
                let code = ended.as_ref().ok().and_then(ExitStatus::code);
                let how = ended.map_or_else(|error| error.to_string(), |status| status.to_string());
                (code, true, format!("{fork} failed with {how}."))
            }
        };
        let usable = !output.broken && (!failed || is_one_of_several(&said));
        Run { items: usable.then_some(output.items), failed, code, said, reason }
    });
    Running { process: Some(process), result }
}

pub async fn run(app: &'static App, fork: &str, arguments: Vec<String>, url: &str) -> Run {
    start(app, fork, arguments, &[url], Listener::default()).await.wait().await
}

/// Runs it for no longer than this. None when it was stopped for taking longer.
pub async fn run_within(
    app: &'static App,
    fork: &str,
    arguments: Vec<String>,
    url: &str,
    limit: Duration,
) -> Option<Run> {
    start(app, fork, arguments, &[url], Listener::default()).await.wait_within(limit).await
}

/// Which version each copy is, as it was noted when it was fetched.
fn stored_details() -> Map<String, Value> {
    let text = std::fs::read_to_string(DETAILS).unwrap_or_default();
    match js::parse(&text) {
        Ok(Value::Object(details)) => details,
        _ => Map::new(),
    }
}

fn store_details(fork: &str, version: &str) -> Result<()> {
    let mut details = stored_details();
    let entry = details.entry(fork).or_insert_with(|| json!({}));
    if !entry.is_object() {
        *entry = json!({});
    }
    entry["version"] = version.into();
    entry["downloader"] = fork.into();
    // Neither is read by anything.
    entry["path"] = path(fork).to_string_lossy().into();
    entry["exec"] = fork.into();
    Ok(jsonfile::write_file(Path::new(DETAILS), js::stringify(&details.into()) + "\n")?)
}

/// The copies there are and their versions, for the settings page.
pub fn details() -> Value {
    let stored = stored_details();
    let details = |fork: &str| {
        let exists = path(fork).exists();
        let entry = stored.field(fork).filter(|entry| exists && entry.text("downloader") == Some(fork));
        let version = entry.map(|entry| entry.value("version")).filter(js::truthy);
        json!({"downloader": fork, "loaded": version.is_some(), "version": version, "binary_exists": exists})
    };
    let forks = [YOUTUBE_DL, YT_DLP];
    Value::Object(forks.into_iter().map(|fork| (fork.to_string(), details(fork))).collect())
}

/// The repository a fork is released from. The version and the file have to come from the same
/// one, or they never match and it is fetched again at every check.
fn repository(config: &Config, fork: &str) -> Result<&'static str> {
    match fork {
        YOUTUBE_DL => return Ok("ytdl-org/youtube-dl"),
        YT_DLP => {}
        _ => return Err(Error::new(format!("Unsupported downloader fork: {fork}"))),
    }
    let configured = config.text("ytdl_ytdlp_update_channel");
    let wanted = configured.trim().to_lowercase();
    let wanted = if wanted.is_empty() { "stable" } else { &wanted };
    let known = CHANNELS.iter().find(|(channel, _)| *channel == wanted);
    // Not stable instead: that could go back to the very version somebody moved away from.
    known.map(|(_, repository)| *repository).ok_or_else(|| {
        Error::new(format!(
            "unknown update channel '{configured}'. Valid channels: {}. The existing binary has been left in place.",
            CHANNELS.map(|(channel, _)| channel).join(", ")
        ))
    })
}

async fn latest_version(repository: &str) -> Result<String> {
    let release = client::get(&format!("https://api.github.com/repos/{repository}/releases/latest")).await?;
    let release: Value = release.json().await?;
    let version = release.text("tag_name").filter(|version| !version.is_empty());
    version.map(String::from).ok_or_else(|| Error::new("The answer names no release"))
}

/// Up to 1.4.2 the file could be written by anybody (#797). Any other mode is somebody's choice.
fn narrow_permissions(binary: &Path) {
    let narrow = || -> io::Result<bool> {
        if std::fs::metadata(binary)?.permissions().mode() & 0o777 != 0o777 {
            return Ok(false);
        }
        std::fs::set_permissions(binary, std::fs::Permissions::from_mode(0o755))?;
        Ok(true)
    };
    match narrow() {
        Ok(true) => log::info(format!("Made '{}' writable by its owner only.", binary.display())),
        Err(error) if error.kind() != io::ErrorKind::NotFound => {
            log::warn(format!("Could not narrow the permissions of '{}': {error}", binary.display()));
        }
        _ => {}
    }
}

/// Fetches the latest release beside the copy there is, and puts it in its place once it is
/// whole. A run under way goes on reading the one it started from.
async fn fetch(repository: &str, fork: &str) -> Result<()> {
    tokio::fs::create_dir_all(FOLDER).await?;
    let target = path(fork);
    let temporary = PathBuf::from(format!("{}.{}.download", target.display(), js::uuid()));
    let write = async {
        let url = format!("https://github.com/{repository}/releases/latest/download/{fork}");
        let mut body = client::get(&url).await?.bytes_stream();
        let mut file = tokio::fs::OpenOptions::new().write(true).create_new(true).mode(0o755).open(&temporary).await?;
        while let Some(chunk) = body.next().await {
            file.write_all(&chunk?).await?;
        }
        file.sync_all().await?;
        drop(file);
        let mode = tokio::fs::metadata(&temporary).await?.permissions().mode() & 0o777;
        // The umask can have left it less. Some network shares refuse this, and give their files a
        // mode of their own anyway.
        let _ = tokio::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(mode | 0o700)).await;
        Ok(tokio::fs::rename(&temporary, &target).await?)
    };
    let written = write.await;
    if written.is_err() {
        let _ = tokio::fs::remove_file(&temporary).await;
    }
    written
}

async fn update(app: &App, fork: &str) -> Result<()> {
    let binary = path(fork);
    narrow_permissions(&binary);
    let repository = repository(app.config, fork)?;
    let stored = stored_details();
    let entry = stored.field(fork).cloned().unwrap_or_else(|| json!({}));
    if entry.as_object().is_none_or(Map::is_empty) {
        log::warn(format!("Failed to get youtube-dl binary details at location '{DETAILS}'. Generating file..."));
        store_details(fork, OUTDATED)?;
    }
    let current = entry.filled("version").unwrap_or(OUTDATED);
    let latest = latest_version(repository).await;
    if let Err(error) = &latest {
        log::error(format!("Failed to check {fork} version for an update: {error}"));
    }
    let latest = latest.ok();
    let is_current = latest.as_deref().is_none_or(|latest| latest == current);
    if binary.exists() && is_current {
        return Ok(());
    }
    let version = latest.as_deref().unwrap_or(current);
    log::warn(format!("Updating {fork} binary to '{}', downloading...", binary.display()));
    let fetched = fetch(repository, fork).await;
    fetched.map_err(|error| error.context(format!("could not fetch version {version}")))?;
    store_details(fork, version)
}

/// Replaces a copy that is missing or not the latest release.
pub async fn check_for_update(app: &App, fork: &str) -> Result<()> {
    let _one = app.ytdlp_update.lock().await;
    update(app, fork).await.map_err(|error| error.context(format!("Could not update {fork}")))
}

async fn fetch_missing(app: &App, fork: &str) {
    let _one = app.ytdlp_update.lock().await;
    // Whoever had the lock may have fetched it.
    if path(fork).exists() {
        return;
    }
    if let Err(error) = update(app, fork).await {
        log::error(format!("Could not fetch {fork}: {error}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn lines(text: &'static str) -> Vec<String> {
        let mut lines = Vec::new();
        read_lines(text.as_bytes(), |line| lines.push(line.to_string())).await;
        lines
    }

    #[tokio::test]
    async fn progress_and_ordinary_lines_are_told_apart_from_json() {
        assert_eq!(lines("a\r\nb\rc\nd").await, ["a", "", "b", "c", "d"]);
        let text = "[info] x\nWARNING {\"id\": 1}\n\n{\"id\": 2}\n{\"id\": ";
        let output = read_output(&text.as_bytes()[..text.len() - 8], Listener::default()).await;
        assert_eq!(output.items, [json!({"id": 1}), json!({"id": 2})]);
        assert!(!output.broken);
        assert!(read_output(text.as_bytes(), Listener::default()).await.broken);

        let (sender, received) = std::sync::mpsc::channel();
        let item: OnItem = Box::new(move |item| sender.send(item).unwrap());
        let output = read_output(text.as_bytes(), Listener { line: None, item: Some(item) }).await;
        assert_eq!(received.iter().collect::<Vec<_>>(), [json!({"id": 1}), json!({"id": 2})]);
        assert!(output.items.is_empty() && !output.broken);
    }

    #[tokio::test]
    async fn one_that_takes_too_long_is_stopped() {
        let running = |seconds: &str| {
            let mut child = tokio::process::Command::new("sleep").arg(seconds).process_group(0).spawn().unwrap();
            let process = Arc::new(Process::new(child.id().unwrap() as i32));
            let watched = process.clone();
            let result = tokio::spawn(async move {
                let status = child.wait().await.unwrap();
                watched.ended();
                Run::not_started(status.to_string())
            });
            Running { process: Some(process), result }
        };
        assert!(running("0").wait_within(Duration::from_secs(60)).await.is_some());
        let endless = running("600");
        let process = endless.process.clone().unwrap();
        assert!(endless.wait_within(Duration::from_millis(1)).await.is_none());
        assert!(process.group.lock().unwrap().is_none());
    }

    #[test]
    fn its_own_words_come_before_the_exit_code() {
        let run = |said: &str, reason: &str| Run { said: said.into(), ..Run::not_started(reason.into()) };
        assert_eq!(run("ERROR: no\n", "code 1").problem("nothing"), "ERROR: no");
        assert_eq!(run(" \n", "code 1").problem("nothing"), "code 1");
        assert_eq!(run("", "").problem("nothing"), "nothing");
    }

    #[tokio::test]
    async fn a_group_is_stopped_with_what_it_started() {
        let mut child = Command::new("sh").args(["-c", "sleep 60 & wait"]).process_group(0).spawn().unwrap();
        let group = child.id().unwrap() as i32;
        let process = Arc::new(Process::new(group));
        let watched = process.clone();
        tokio::spawn(async move {
            let _ = child.wait().await;
            watched.ended();
        });
        assert!(process.kill().await);
        // Nothing is left to signal once the sleep it started is reaped as well.
        for _ in 0..100 {
            // SAFETY: signal 0 only asks whether the group exists.
            if unsafe { libc::kill(-group, 0) } != 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the group outlived its leader");
    }

    #[tokio::test(start_paused = true)]
    async fn one_that_does_not_go_is_not_waited_for_for_ever() {
        let process = Process::new(1);
        // Nothing is signalled, and nothing says that it is gone.
        *process.group.lock().unwrap() = None;
        assert!(!process.kill().await);
        process.ended();
        assert!(process.kill().await);
    }

    #[test]
    fn a_copy_that_is_not_there_keeps_its_permissions() {
        narrow_permissions(Path::new("/dev/null/yt-dlp"));
        narrow_permissions(Path::new("/nowhere/yt-dlp"));
    }
}
