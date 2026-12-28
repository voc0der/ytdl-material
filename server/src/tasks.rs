//! The maintenance tasks: running them when asked to, and at the times they are scheduled for.

use crate::app::App;
use crate::db::{Filter, Sort, Test};
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::library::{
    archive, categories, comments, conversion, covers, delete, import, misnamed, playback, playlists, rebuild, shares,
    trickplay,
};
use crate::schedule::Schedule;
use crate::{ai, log, notifications, subscriptions, syncs, ytdlp};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tokio::task::AbortHandle;

#[derive(Clone, Copy)]
struct Task {
    key: &'static str,
    title: &'static str,
    /// Whether what a run finds waits for somebody to confirm it.
    confirmed: bool,
    notifies: bool,
    daily: bool,
    /// Takes longer than a request should. Whoever starts it does not wait for its end.
    background: bool,
}

const fn task(key: &'static str, title: &'static str) -> Task {
    Task { key, title, confirmed: false, notifies: true, daily: false, background: false }
}

const TASKS: [Task; 18] = [
    Task { notifies: false, background: true, ..task("auto_transcribe", "Auto-transcribe") },
    task("backup_local_db", "Backup DB"),
    Task { confirmed: true, ..task("missing_files_check", "Missing files check") },
    task("missing_db_records", "Import missing DB records"),
    task("generate_missing_thumbnails", "Generate missing cover art"),
    Task { confirmed: true, ..task("duplicate_files_check", "Find duplicate files in DB") },
    Task { confirmed: true, ..task("youtubedl_update_check", "Update yt-dlp") },
    Task { confirmed: true, ..task("delete_old_files", "Delete old files") },
    task("import_legacy_archives", "Import legacy archives"),
    task("rebuild_database", "Rebuild database"),
    task("apply_categories", "Apply categories to existing files"),
    Task { notifies: false, daily: true, ..task("subscriptions_check", "Check subscriptions") },
    Task { notifies: false, daily: true, ..task("delete_old_transcodes", "Delete old playback transcodes") },
    Task { notifies: false, daily: true, ..task("delete_expired_links", "Delete expired shared links") },
    Task { background: true, ..task(conversion::TASK, "Codec discovery") },
    Task { background: true, ..task("resync_cut_audio", "Fix audio sync after SponsorBlock cuts") },
    Task { notifies: false, background: true, ..task(comments::TASK, "Retrieve comments") },
    Task { notifies: false, background: true, ..task(trickplay::TASK, "Trickplay") },
];

fn default_options(key: &str) -> Map<String, Value> {
    let own = match key {
        "auto_transcribe" => json!({"max_files": 10, "audio_style": "exact", "vision_style": "off"}),
        "delete_old_files" => {
            json!({"blacklist_files": false, "blacklist_subscription_files": false, "threshold_days": ""})
        }
        "duplicate_files_check" => json!({"rename_clips": false}),
        conversion::TASK => json!({"convert_to_preferred": true, "max_conversions": 0}),
        comments::TASK => json!({
            "update_existing": false,
            "max_comments": 100,
            "include_threads": true,
            "delete_all": false,
            "exclude_spotify": false,
            "exclude_youtube_music": false,
        }),
        trickplay::TASK => json!({"redo_all": false, "delete_all": false}),
        _ => json!({}),
    };
    let mut options = Map::from_iter([("auto_confirm".to_string(), Value::Bool(false))]);
    options.extend(own.as_object().cloned().unwrap_or_default());
    options
}

/// What the task of a synced playlist is like. A run can take as long as all of its downloads, and
/// there usually is one every day, so nobody has to hear of it. Its key and title are the sync's.
const SYNC: Task = Task { notifies: false, background: true, ..task("", "") };

fn find(key: &str) -> Option<Task> {
    TASKS.iter().find(|task| task.key == key).copied().or_else(|| syncs::of_task(key).map(|_| SYNC))
}

async fn stored(app: &App, key: &str) -> Result<Option<Value>> {
    app.db.get("tasks", &Filter::by("key", key)).await
}

/// The options somebody gave a task.
pub async fn options(app: &App, key: &str) -> Result<Value> {
    Ok(stored(app, key).await?.unwrap_or_default().value("options"))
}

pub async fn note(app: &App, key: &str, changes: Value) -> Result<()> {
    app.db.update("tasks", &Filter::by("key", key), changes).await
}

/// The tasks that are waiting for their time, by key.
#[derive(Default)]
pub struct Jobs(Mutex<HashMap<String, Job>>);

struct Job {
    schedule: Arc<Schedule>,
    timer: AbortHandle,
}

impl Jobs {
    fn locked(&self) -> std::sync::MutexGuard<'_, HashMap<String, Job>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn next_run(&self, key: &str) -> Option<i64> {
        self.locked().get(key)?.schedule.next()
    }

    /// Puts a task on a schedule in place of the one it had, or on none. A run that has started
    /// goes on.
    fn set(&self, app: &'static App, key: &str, schedule: Option<Schedule>) {
        let job = schedule.map(|schedule| {
            let schedule = Arc::new(schedule);
            let timer = tokio::spawn(keep_time(app, key.into(), schedule.clone())).abort_handle();
            Job { schedule, timer }
        });
        let mut jobs = self.locked();
        let before = match job {
            Some(job) => jobs.insert(key.into(), job),
            None => jobs.remove(key),
        };
        if let Some(before) = before {
            before.timer.abort();
        }
    }
}

/// The longest wait between two looks at the clock, which may be set, or have stood still while
/// the machine slept.
const LONGEST_WAIT_MS: i64 = 30_000;

async fn keep_time(app: &'static App, key: Arc<str>, schedule: Arc<Schedule>) {
    while let Some(time) = schedule.next() {
        loop {
            let left = time - js::now_ms();
            if left <= 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(left.min(LONGEST_WAIT_MS) as u64)).await;
        }
        // On its own, so that a schedule that is replaced does not stop a run half way through.
        let key = key.clone();
        tokio::spawn(async move {
            if let Err(error) = run_on_time(app, &key).await {
                log::error(format!("Scheduled task '{key}' failed: {error}"));
            }
        });
    }
}

async fn run_on_time(app: &'static App, key: &str) -> Result<()> {
    let Some(record) = stored(app, key).await? else { return Ok(()) };
    if record.is_truthy("running") || record.is_truthy("confirming") {
        log::verbose(format!("Skipping running task {key} as it is already in progress."));
        return Ok(());
    }
    let repeats = js::get_path(&record, "schedule.type").and_then(Value::as_str) == Some("recurring");
    let noted = if repeats { Ok(()) } else { note(app, key, json!({"schedule": null})).await };
    noted?;
    run(app, key).await.map(drop)
}

/// Puts a stored schedule back, unless it was a single run whose time has gone by.
pub async fn restore_schedule(app: &'static App, key: &str, stored: &Value) -> Result<()> {
    let has_passed = stored.text("type") == Some("timestamp")
        && js::get_path(stored, "data.timestamp").is_some_and(|time| js::to_number(time) < js::now_ms() as f64);
    if has_passed {
        note(app, key, json!({"schedule": null})).await?;
    }
    let schedule = (js::truthy(stored) && !has_passed).then(|| Schedule::read(key, stored)).transpose();
    let schedule = schedule.unwrap_or_else(|reason| {
        log::error(format!("Failed to schedule job '{key}': {reason}."));
        None
    });
    app.jobs.set(app, key, schedule);
    Ok(())
}

/// Changes when a task runs, or has it run only when asked to. Says whether it could be done: a
/// schedule that can never run is refused, and the one it had stays.
pub async fn set_schedule(app: &'static App, key: &str, schedule: Value) -> Result<bool> {
    // The task of a sync is only there while the sync is.
    let is_there = stored(app, key).await?.is_some();
    if !find(key).is_some_and(|task| is_there || !task.key.is_empty()) {
        log::error(format!("Cannot update schedule for unknown task key {}.", log::quote(key)));
        return Ok(false);
    }
    let read = if js::truthy(&schedule) {
        match Schedule::read(key, &schedule) {
            Ok(read) => Some(read),
            Err(reason) => {
                log::error(format!("Failed to schedule job '{key}': {reason}."));
                return Ok(false);
            }
        }
    } else {
        None
    };
    note(app, key, json!({"schedule": schedule})).await?;
    app.jobs.set(app, key, read);
    Ok(true)
}

/// Gives every task its record, and what a later version added to it, and puts it on its
/// schedule.
pub async fn set_up(app: &'static App) -> Result<()> {
    for task in &TASKS {
        let key = task.key;
        let defaults = default_options(key);
        let Some(known) = stored(app, key).await? else {
            let schedule = task.daily.then(|| json!({"type": "recurring", "data": {"hour": 0, "minute": 0}}));
            let record = json!({
                "key": key,
                "title": task.title,
                "last_ran": null,
                "last_confirmed": null,
                "running": false,
                "confirming": false,
                "data": null,
                "error": null,
                "schedule": schedule,
                "options": defaults,
            });
            app.db.insert("tasks", record).await?;
            restore_schedule(app, key, &schedule.unwrap_or_default()).await?;
            continue;
        };
        // Nothing runs yet, so one that says it does was cut off by the last shutdown.
        let mut changes = json!({"running": false, "confirming": false, "title": task.title});
        let mut options = known.field("options").and_then(Value::as_object).cloned().unwrap_or_default();
        let count = options.len();
        for (name, value) in defaults {
            options.entry(name).or_insert(value);
        }
        if options.len() > count {
            changes["options"] = options.into();
        }
        note(app, key, changes).await?;
        restore_schedule(app, key, &known.value("schedule")).await?;
    }
    syncs::set_up(app).await
}

/// A task for a feature that is off is neither listed nor run.
fn is_available(app: &App, key: &str) -> bool {
    match key {
        "auto_transcribe" => app.config.is_on("ytdl_ai_enabled"),
        comments::TASK => comments::are_enabled(app.config),
        trickplay::TASK => trickplay::are_enabled(app.config),
        _ => true,
    }
}

/// As the tasks page shows it, with when it runs next.
fn shown(app: &App, mut task: Value) -> Value {
    // An older version stored it with the task.
    js::remove_path(&mut task, "next_invocation");
    let next = app.jobs.next_run(task.text("key").unwrap_or("")).filter(|_| task.is_truthy("schedule"));
    if let Some(next) = next {
        task["next_invocation"] = next.into();
    }
    task
}

pub async fn list(app: &App) -> Result<Vec<Value>> {
    let tasks = app.db.page("tasks", &Filter::all(), Some(&Sort::ascending("key")), None).await?;
    let tasks = tasks.into_iter().filter(|task| is_available(app, task.text("key").unwrap_or("")));
    syncs::with_details(app, tasks.map(|task| shown(app, task)).collect()).await
}

pub async fn get(app: &App, key: &str) -> Result<Option<Value>> {
    let task = stored(app, key).await?.map(|task| shown(app, task));
    Ok(syncs::with_details(app, task.into_iter().collect()).await?.pop())
}

/// The task's record, if there is such a task and it is not at work.
async fn idle(app: &App, key: &str) -> Result<Option<(Task, Value)>> {
    let (Some(task), Some(record)) = (find(key), stored(app, key).await?) else { return Ok(None) };
    if record.is_truthy("running") || record.is_truthy("confirming") || !is_available(app, key) {
        return Ok(None);
    }
    Ok(Some((task, record)))
}

/// Runs a task as the server starts, if it is on a schedule, whose time may have gone by.
pub async fn run_at_start(app: &'static App, key: &str) -> Result<()> {
    if !stored(app, key).await?.is_some_and(|task| task.is_truthy("schedule")) {
        log::verbose(format!("Skipping startup run for task {key} as it is not scheduled."));
        return Ok(());
    }
    run(app, key).await.map(drop)
}

/// Runs a task to its end. Says whether it could be started.
pub async fn run(app: &'static App, key: &str) -> Result<bool> {
    let Some(task) = begin(app, key).await? else { return Ok(false) };
    finish(app, key, task).await?;
    Ok(true)
}

/// The same for a request, which does not wait for a task that can take hours.
pub async fn run_for_request(app: &'static App, key: &str) -> Result<bool> {
    let Some(task) = begin(app, key).await? else { return Ok(false) };
    if !task.background {
        finish(app, key, task).await?;
        return Ok(true);
    }
    let key = key.to_string();
    tokio::spawn(async move {
        if let Err(error) = finish(app, &key, task).await {
            log::error(format!("Task '{key}' failed: {error}"));
        }
    });
    Ok(true)
}

/// Marks a task as running, unless it is already or cannot be.
async fn begin(app: &App, key: &str) -> Result<Option<Task>> {
    // Two requests at once would both find it idle.
    let _turn = app.task_start.lock().await;
    let Some((task, _)) = idle(app, key).await? else { return Ok(None) };
    log::verbose(format!("Running task {key}"));
    // A backup would hold a task that is running, and it would be on when it is put back.
    let running = key != "backup_local_db";
    note(app, key, json!({"error": null, "running": running})).await?;
    Ok(Some(task))
}

async fn finish(app: &'static App, key: &str, task: Task) -> Result<()> {
    let (data, error) = match execute(app, key).await {
        Ok(data) => (data, None),
        Err(error) => {
            log::error(format!("Task '{key}' failed: {error}"));
            (Value::Null, Some(error.to_string()))
        }
    };
    let mut changes = json!({"data": null, "last_ran": js::now_seconds(), "running": false});
    if task.confirmed {
        changes["data"] = data.clone();
    }
    if let Some(error) = error {
        changes["error"] = error.into();
    }
    note(app, key, changes).await?;
    log::verbose(format!("Finished running task {key}"));

    let Some(record) = stored(app, key).await? else { return Ok(()) };
    if task.notifies {
        notifications::task_finished(app, &record).await?;
    }
    let confirms_itself = js::get_path(&record, "options.auto_confirm").is_some_and(js::truthy);
    if confirms_itself && record.is_truthy("data") {
        confirm(app, key).await?;
    }
    Ok(())
}

/// Acts on what the last run found. Says whether it did.
pub async fn confirm(app: &'static App, key: &str) -> Result<bool> {
    let turn = app.task_start.lock().await;
    let Some((task, record)) = idle(app, key).await? else { return Ok(false) };
    if !task.confirmed || !record.is_truthy("data") {
        return Ok(false);
    }
    note(app, key, json!({"error": null, "confirming": true})).await?;
    drop(turn);
    if let Err(error) = act(app, key, &record).await {
        // What it found stays, to be confirmed again once the cause is dealt with.
        log::error(format!("Confirming task '{key}' failed: {error}"));
        note(app, key, json!({"confirming": false, "error": error.to_string()})).await?;
        return Ok(false);
    }
    note(app, key, json!({"confirming": false, "last_confirmed": js::now_seconds(), "data": null})).await?;
    notifications::task_finished(app, &record).await?;
    Ok(true)
}

/// What a run does, and what it finds for somebody to confirm.
async fn execute(app: &'static App, key: &str) -> Result<Value> {
    match key {
        "auto_transcribe" => ai::run(app).await.map(|()| Value::Null),
        "backup_local_db" => app.db.backup().await.map(|_| Value::Null),
        "missing_db_records" => import::unregistered(app).await.map(|_| Value::Null),
        "import_legacy_archives" => archive::import_old_lists(app).await.map(|()| Value::Null),
        "apply_categories" => categories::apply_to_all(app).await.map(|()| Value::Null),
        "subscriptions_check" => subscriptions::check_all(app).await.map(|()| Value::Null),
        "rebuild_database" => rebuild::run(app).await.map(|()| Value::Null),
        "delete_old_transcodes" => playback::remove_old_copies(app).map(|()| Value::Null),
        conversion::TASK => conversion::run(app).await.map(|()| Value::Null),
        "resync_cut_audio" => rebuild::resync_cut_audio(app).await.map(|()| Value::Null),
        "delete_expired_links" => shares::remove_expired(app).await.map(|()| Value::Null),
        "generate_missing_thumbnails" => covers::generate_missing(app).await.map(|()| Value::Null),
        comments::TASK => comments::run(app).await.map(|()| Value::Null),
        trickplay::TASK => trickplay::run(app).await.map(|()| Value::Null),
        // Finds nothing to confirm, as it is the update already.
        "youtubedl_update_check" => {
            ytdlp::check_for_update(app, &ytdlp::default_fork(app.config)).await.map(|()| Value::Null)
        }
        "missing_files_check" => {
            let files = app.db.find("files", &Filter::all()).await?;
            let is_missing = |file: &&Value| !file.filled("path").is_some_and(|path| Path::new(path).exists());
            let missing: Vec<Value> = files.iter().filter(is_missing).map(|file| file.value("uid")).collect();
            Ok(json!({"uids": missing}))
        }
        "duplicate_files_check" => {
            let duplicates = app.db.duplicates("files", "path").await?;
            let uids: Vec<Value> = duplicates.iter().map(|file| file.value("uid")).collect();
            let mut found = json!({"uids": uids});
            if options(app, key).await?.is_truthy("rename_clips") {
                found["clips"] = misnamed::find(app, &uids).await?.into();
            }
            Ok(found)
        }
        "delete_old_files" => find_old_files(app).await,
        _ => {
            let (source, sync) = syncs::of_task(key).ok_or_else(|| Error::new("There is no such task"))?;
            syncs::run(app, source, sync).await.map(|()| Value::Null)
        }
    }
}

async fn find_old_files(app: &App) -> Result<Value> {
    let options = options(app, "delete_old_files").await?;
    let threshold = options.value("threshold_days");
    let days = js::to_number(&threshold);
    if !js::truthy(&threshold) {
        return Err(Error::new("Failed to do delete check because no limit was set!"));
    }
    // An age below zero is a date in the future, and every file there is is older than that.
    if days.is_nan() || days <= 0.0 {
        let threshold = js::to_text(&threshold);
        return Err(Error::new(format!(
            "Failed to do delete check because '{threshold}' is not a number of days above zero!"
        )));
    }
    let before = js::now_ms() as f64 - days * 86_400.0 * 1000.0;
    let mut filter = Filter::all().when("registered", Test::Below(before));
    if options.is_truthy("blacklist_subscription_files") {
        filter = filter.when("sub_id", Test::Present);
    }
    let files = app.db.find("files", &filter).await?;
    let files: Vec<Value> =
        files.iter().map(|file| json!({"uid": file.value("uid"), "sub_id": file.value("sub_id")})).collect();
    Ok(json!({"files_to_remove": files}))
}

async fn act(app: &App, key: &str, task: &Value) -> Result<()> {
    let data = task.value("data");
    if key != "delete_old_files" {
        // Files that are gone, or that have another record of the same path.
        let uids = data.field("uids").and_then(Value::as_array);
        let uids =
            uids.ok_or_else(|| Error::new("What the last run found holds no list of files. Run the task again."))?;
        for uid in uids {
            app.db.remove("files", &Filter::by("uid", uid.clone())).await?;
        }
        playlists::refresh_audio_only(app, uids).await?;
        return rename_clips(app, data.list("clips")).await;
    }
    let options = task.value("options");
    let (all, subscribed) = (options.is_truthy("blacklist_files"), options.is_truthy("blacklist_subscription_files"));
    // A run from before the task was kept to subscriptions found the others as well.
    let old: Vec<&Value> =
        data.list("files_to_remove").iter().filter(|file| !subscribed || file.is_truthy("sub_id")).collect();
    log::info(format!("Removing {} old files!", old.len()));
    for file in old {
        let keep_out = all || (subscribed && file.is_truthy("sub_id"));
        delete::by_uid(app, file.text("uid").unwrap_or(""), keep_out, None).await?;
    }
    Ok(())
}

/// Renames those that still are to be: each is looked at again.
async fn rename_clips(app: &App, uids: &[Value]) -> Result<()> {
    let mut failed = 0;
    for uid in uids.iter().filter_map(Value::as_str) {
        failed += usize::from(misnamed::rename(app, uid).await? == Some(false));
    }
    match failed {
        0 => Ok(()),
        _ => Err(Error::new(format!("Could not rename {failed} of {} clips. The log says why.", uids.len()))),
    }
}

pub async fn set_field(app: &App, key: &str, field: &str, value: Value) -> Result<()> {
    note(app, key, json!({field: value})).await
}

/// Says whether it could be done: a sync only has the one option.
pub async fn set_options(app: &App, key: &str, options: Value) -> Result<bool> {
    match syncs::of_task(key) {
        Some((source, sync)) => syncs::set_kind(app, source, sync, &options).await,
        None => set_field(app, key, "options", options).await.map(|()| true),
    }
}

/// Takes a task away, with its schedule. A run of it goes on.
pub async fn remove(app: &'static App, key: &str) -> Result<()> {
    app.jobs.set(app, key, None);
    app.db.remove("tasks", &Filter::by("key", key)).await
}

pub async fn reset(app: &'static App) -> Result<()> {
    for task in app.db.find("tasks", &Filter::all()).await? {
        app.jobs.set(app, task.text("key").unwrap_or(""), None);
    }
    app.db.remove("tasks", &Filter::all()).await?;
    set_up(app).await
}

/// The backups there are, the newest first.
pub fn backups() -> Result<Vec<Value>> {
    let folder = Path::new("appdata/db_backup");
    std::fs::create_dir_all(folder)?;
    let mut backups = Vec::new();
    for entry in std::fs::read_dir(folder)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some((source, seconds)) = backup_name(&name) else { continue };
        backups.push((
            seconds,
            json!({
                "name": name,
                "timestamp": seconds,
                "size": entry.metadata()?.len(),
                "source": if source == "local" { "local" } else { "remote" },
            }),
        ));
    }
    backups.sort_by(|(left, _), (right, _)| right.cmp(left));
    Ok(backups.into_iter().map(|(_, backup)| backup).collect())
}

/// `<source>_db.json.<seconds, with or without a fraction>.bak`
fn backup_name(name: &str) -> Option<(&str, u64)> {
    let (source, time) = name.strip_suffix(".bak")?.split_once("_db.json.")?;
    let (seconds, fraction) = time.split_once('.').unwrap_or((time, "0"));
    let is_digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    let is_source = !source.is_empty() && source.bytes().all(|byte| byte.is_ascii_lowercase());
    (is_source && is_digits(fraction)).then_some(())?;
    Some((source, seconds.parse().ok()?))
}

/// Puts a backup back, without the burn links that were opened since it was made.
pub async fn restore_backup(app: &'static App, name: &str) -> Result<bool> {
    let waiting = shares::waiting_burn_links(app).await?;
    if let Err(error) = app.db.restore(name).await {
        log::error(format!("Could not restore {}: {error}", log::quote(name)));
        return Ok(false);
    }
    shares::keep_burned_gone(app, &waiting).await?;
    set_up(app).await?;
    shares::assign_missing(app).await?;
    shares::apply_expiry_limit(app).await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_backup_names() {
        assert_eq!(backup_name("local_db.json.1700000000.123.bak"), Some(("local", 1_700_000_000)));
        assert_eq!(backup_name("remote_db.json.1700000000.bak"), Some(("remote", 1_700_000_000)));
        for name in
            ["local_db.json.x.bak", "../local_db.json.1.bak", "local_db.json.1.2.3.bak", "local_db.json.1.bak.x"]
        {
            assert_eq!(backup_name(name), None, "{name}");
        }
    }

    #[test]
    fn a_task_is_waited_for_and_told_of_unless_it_says_otherwise() {
        let plain = task("key", "Title");
        assert_eq!((plain.key, plain.title, plain.notifies), ("key", "Title", true));
        assert!(!plain.confirmed && !plain.daily && !plain.background);
        // Somebody has to hear of what waits to be confirmed.
        assert!(TASKS.iter().all(|task| task.notifies || !task.confirmed));
    }
}
