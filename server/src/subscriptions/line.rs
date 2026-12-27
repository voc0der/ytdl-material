//! Checks take turns. Each runs yt-dlp, some more than once, and the scheduled check asks for one
//! of every subscription at the same moment.
//!
//! The line is kept in memory alone: the check that runs as the server starts makes a new one.

use super::status::{Phase, Status};
use super::{Halt, TABLE, check};
use crate::app::App;
use crate::config::Config;
use crate::db::{Filter, Sort};
use crate::error::Result;
use crate::js::{self, Fields};
use crate::log;
use crate::ytdlp::Stoppable;
use futures_util::future::join_all;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use tokio::sync::watch;

/// How many run at once when the settings do not say.
const AT_ONCE: usize = 2;

/// A check under way.
pub struct Check {
    pub id: String,
    pub work: Stoppable,
    status: Mutex<Status>,
    ended: watch::Sender<bool>,
}

impl Check {
    fn new(id: &str) -> Arc<Self> {
        let status = Mutex::new(Status::beginning());
        Arc::new(Self { id: id.into(), work: Stoppable::default(), status, ended: watch::Sender::new(false) })
    }

    pub fn status(&self) -> Status {
        self.status.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    pub fn change(&self, edit: impl FnOnce(&mut Status)) {
        let mut status = self.status.lock().unwrap_or_else(PoisonError::into_inner);
        edit(&mut status);
        status.updated_at = Some(js::now_ms());
    }

    /// Stops it, and returns once nothing of it is left to queue or write anything.
    async fn stop(&self) {
        if let Some(process) = self.work.stop() {
            process.kill().await;
        }
        let _ = self.ended.subscribe().wait_for(|ended| *ended).await;
    }
}

struct Waiting {
    id: String,
    scheduled: bool,
}

#[derive(Default)]
struct Line {
    /// The one that has run longest first.
    running: Vec<Arc<Check>>,
    /// The next one first.
    waiting: Vec<Waiting>,
    closed: bool,
}

impl Line {
    fn running(&self, id: &str) -> Option<&Arc<Check>> {
        self.running.iter().find(|check| check.id == id)
    }

    /// Puts a check in line, one that somebody asked for ahead of the scheduled ones. Says whether
    /// there is one now that there would not have been.
    fn join(&mut self, id: &str, scheduled: bool) -> bool {
        if self.closed || self.running(id).is_some() {
            return false;
        }
        if let Some(at) = self.waiting.iter().position(|check| check.id == id) {
            if scheduled || !self.waiting[at].scheduled {
                return !scheduled;
            }
            // Asked for while it waited for its scheduled turn, so it moves up.
            self.waiting.remove(at);
        }
        let first_scheduled = self.waiting.iter().position(|check| check.scheduled).filter(|_| !scheduled);
        let at = first_scheduled.unwrap_or(self.waiting.len());
        self.waiting.insert(at, Waiting { id: id.into(), scheduled });
        true
    }

    /// Whether there was one to take out.
    fn leave(&mut self, id: &str) -> bool {
        let count = self.waiting.len();
        self.waiting.retain(|check| check.id != id);
        self.waiting.len() < count
    }

    /// The next one, when it may begin.
    fn begin(&mut self, at_once: Option<usize>) -> Option<Arc<Check>> {
        if self.waiting.is_empty() || at_once.is_some_and(|limit| self.running.len() >= limit) {
            return None;
        }
        let check = Check::new(&self.waiting.remove(0).id);
        self.running.push(check.clone());
        Some(check)
    }
}

#[derive(Default)]
pub struct Checks {
    line: Mutex<Line>,
    /// Held while what became of a check is written, or changed later.
    statuses: tokio::sync::Mutex<()>,
    /// Held while a subscription is looked for and then added.
    pub(super) adding: tokio::sync::Mutex<()>,
}

impl Checks {
    fn line(&self) -> MutexGuard<'_, Line> {
        self.line.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// How a subscription's check stands, of which `last` is stored. `before` is what `list` gave
    /// before that was read: a check that ends meanwhile has left the line, and what was read may
    /// still say that it is under way.
    pub fn status(&self, before: &[(String, Status)], id: &str, last: Status) -> Status {
        let now = self.list();
        match before.iter().chain(&now).find(|(listed, _)| listed == id) {
            Some((_, status)) if status.phase == Phase::Waiting => last.waiting(),
            Some((_, status)) => status.clone(),
            // It says it is under way, and is not.
            None => last.interrupted(),
        }
    }

    /// Those that are running or in line, in their order.
    pub fn list(&self) -> Vec<(String, Status)> {
        let line = self.line();
        let running = line.running.iter().map(|check| (check.id.clone(), check.status()));
        let waiting = line.waiting.iter().map(|check| (check.id.clone(), Status::read(None).waiting()));
        running.chain(waiting).collect()
    }

    fn forget(&self, check: &Arc<Check>) {
        self.line().running.retain(|running| !Arc::ptr_eq(running, check));
    }

    /// Takes one out that waits for its scheduled turn.
    pub fn unschedule(&self, id: &str) {
        self.line().waiting.retain(|check| check.id != id || !check.scheduled);
    }

    /// Stops every check and lets no other begin, as the server is stopping.
    pub async fn close(&self) {
        let running = {
            let mut line = self.line();
            line.closed = true;
            line.waiting.clear();
            line.running.clone()
        };
        join_all(running.iter().map(|check| check.stop())).await;
    }
}

/// None is no limit, as it is for downloads. Zero does not mean none: every check would wait for a
/// turn that never comes.
fn most_at_once(config: &Config) -> Option<usize> {
    match js::numeric(Some(&config.get("ytdl_max_concurrent_subscription_checks"))) {
        None => Some(AT_ONCE),
        Some(limit) if limit < 0.0 => None,
        Some(limit) => Some((limit as usize).max(1)),
    }
}

/// Starts those that may start, now and whenever a higher limit is saved.
pub fn watch_limit(app: &'static App) {
    app.config.on_change(move |key| {
        if key == "ytdl_max_concurrent_subscription_checks" {
            begin(app);
        }
    });
}

fn begin(app: &'static App) {
    loop {
        // By itself, as the lock is not to be held any longer than this.
        let next = app.checks.line().begin(most_at_once(app.config));
        let Some(check) = next else { return };
        tokio::spawn(async move {
            // On a task of its own, so that one that panics is told of like any other failure.
            let running = check.clone();
            let result = tokio::spawn(async move { check::run(app, &running).await }).await;
            let result = result.unwrap_or_else(|error| Err(Halt::Failed(error.into())));
            if let Err(error) = end(app, &check, result).await {
                log::error(format!("Could not store what became of a subscription check: {error}"));
            }
            app.checks.forget(&check);
            check.ended.send_replace(true);
            begin(app);
        });
    }
}

/// Writes what a check came to.
async fn end(app: &App, check: &Arc<Check>, result: std::result::Result<(), Halt>) -> Result<()> {
    let _one = app.checks.statuses.lock().await;
    let unfinished = Filter::by("sub_id", check.id.as_str()).and("finished", false);
    let unfinished = app.db.count("download_queue", &unfinished).await?;
    check.change(|status| match result {
        Ok(()) => {
            status.total = Some(status.total.unwrap_or(0).max(status.discovered));
            status.latest = None;
            status.end(if status.queued > 0 { Phase::Queued } else { Phase::Complete });
            // Its downloads may have been and gone already.
            status.settle(unfinished);
        }
        Err(Halt::Stopped) => status.end(Phase::Cancelled),
        Err(Halt::Failed(error)) => {
            log::error(format!("A subscription check failed: {error}"));
            status.end(Phase::Error);
            status.error = Some(error.message);
        }
    });
    let changes = json!({"refresh_status": check.status().json(), "downloading": false, "child_process": null});
    app.db.update(TABLE, &Filter::by("id", check.id.as_str()), changes).await?;
    // Before anybody else may change it, as from here on it is what is stored that counts.
    app.checks.forget(check);
    Ok(())
}

/// Changes how a check stands: the one under way, or else the last one.
async fn change(app: &App, id: &str, edit: impl FnOnce(&mut Status)) -> Result<()> {
    let _one = app.checks.statuses.lock().await;
    let running = app.checks.line().running(id).cloned();
    if let Some(check) = running {
        check.change(edit);
        return Ok(());
    }
    let filter = Filter::by("id", id);
    let Some(subscription) = app.db.get(TABLE, &filter).await? else { return Ok(()) };
    let mut status = Status::read(subscription.field("refresh_status")).interrupted();
    edit(&mut status);
    status.updated_at = Some(js::now_ms());
    app.db.update(TABLE, &filter, json!({"refresh_status": status.json()})).await
}

async fn unfinished(app: &App, id: &str) -> Result<usize> {
    app.db.count("download_queue", &Filter::by("sub_id", id).and("finished", false)).await
}

/// Counts a video of a check's that turned out to be one to pass over as it was downloaded.
pub async fn count_skipped(app: &App, id: &str) -> Result<()> {
    let unfinished = unfinished(app, id).await?;
    change(app, id, |status| {
        status.skipped += 1;
        status.settle(unfinished);
    })
    .await
}

/// Counts downloads of a check's that were taken out of the queue again.
pub async fn count_left_out(app: &App, id: &str, count: usize) -> Result<()> {
    let unfinished = unfinished(app, id).await?;
    change(app, id, |status| status.leave_out(count as i64, unfinished)).await
}

/// The subscriptions that have a download running.
async fn downloading(app: &App) -> Result<HashSet<String>> {
    let (filter, oldest) = (Filter::by("running", true).and("finished", false), Sort::ascending("timestamp_start"));
    let running = app.db.select("download_queue", &filter, &oldest, &["sub_id", "timestamp_start"]).await?;
    Ok(running.iter().filter_map(|download| download.filled("sub_id")).map(String::from).collect())
}

/// Checks a subscription, once there is room. Says whether there will be a check that somebody
/// asked for: none is made while one runs, or while what the last one found is downloaded.
pub async fn check(app: &'static App, id: &str) -> Result<bool> {
    let joined = !downloading(app).await?.contains(id) && app.checks.line().join(id, false);
    begin(app);
    Ok(joined)
}

/// The accounts there are, in multi-user mode.
async fn accounts(app: &App) -> Result<Option<HashSet<String>>> {
    if !app.config.multi_user() {
        return Ok(None);
    }
    let users = app.db.find("users", &Filter::all()).await?;
    Ok(Some(users.iter().filter_map(|user| user.text("uid")).map(String::from).collect()))
}

/// Checks every subscription that is not paused.
pub async fn check_all(app: &'static App) -> Result<()> {
    if !app.config.is_on("ytdl_allow_subscriptions") {
        log::info("Skipping subscription check as subscriptions are disabled.");
        return Ok(());
    }
    let subscriptions = super::all(app).await?;
    // Nothing plays them since that was taken out, and they were never downloaded.
    for old in subscriptions.iter().filter(|subscription| subscription.is_truthy("streamingOnly")) {
        app.db.update(TABLE, &Filter::by("id", old.value("id")), json!({"paused": true})).await?;
    }
    let is_checked =
        |subscription: &&Value| !subscription.is_truthy("paused") && !subscription.is_truthy("streamingOnly");
    let accounts = accounts(app).await?;
    // Those of an account that was deleted would go on downloading, for nobody.
    let is_theirs = |subscription: &&Value| {
        accounts.as_ref().is_none_or(|known| subscription.text("user_uid").is_some_and(|owner| known.contains(owner)))
    };
    let checked: Vec<&Value> = subscriptions.iter().filter(is_checked).filter(is_theirs).collect();
    if checked.is_empty() {
        log::info("Skipping subscription check as no valid subscriptions exist.");
        return Ok(());
    }
    log::verbose(match most_at_once(app.config) {
        Some(limit) => format!("Checking {} subscription(s), {limit} at a time.", checked.len()),
        None => format!("Checking {} subscription(s), all at once.", checked.len()),
    });
    let downloading = downloading(app).await?;
    for subscription in checked {
        let (id, name) = (subscription.text("id").unwrap_or(""), subscription.filled("name"));
        match name {
            None => log::verbose(format!("Skipped the check of subscription {id}, whose name is not known yet.")),
            Some(name) if downloading.contains(id) => {
                log::verbose(format!("Skipped the check of {name} as it is downloading videos."));
            }
            Some(_) => {
                app.checks.line().join(id, true);
            }
        }
    }
    begin(app);
    Ok(())
}

/// Takes a check out of line, or stops it and waits until it is gone. Says whether there was one.
pub async fn stop(app: &App, id: &str) -> bool {
    let (was_waiting, running) = {
        let mut line = app.checks.line();
        (line.leave(id), line.running(id).cloned())
    };
    if let Some(check) = &running {
        check.stop().await;
    }
    was_waiting || running.is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(line: &Line) -> String {
        let running = line.running.iter().map(|check| check.id.to_uppercase());
        running.chain(line.waiting.iter().map(|check| check.id.clone())).collect()
    }

    #[test]
    fn one_that_was_asked_for_goes_ahead_of_the_scheduled_ones() {
        let mut checks = Line::default();
        for id in ["a", "b", "c", "d"] {
            assert!(checks.join(id, true));
        }
        assert!(checks.begin(Some(1)).is_some() && checks.begin(Some(1)).is_none());
        assert_eq!(line(&checks), "Abcd");
        // Under way already, and in line already.
        assert!(!checks.join("a", false) && !checks.join("b", true));
        assert!(checks.join("d", false) && checks.join("e", false));
        assert_eq!(line(&checks), "Adebc");
        // Asked for twice, it keeps its place.
        assert!(checks.join("e", false));
        assert!(checks.leave("d") && !checks.leave("a"));
        assert_eq!(line(&checks), "Aebc");
        assert!(checks.begin(None).is_some() && checks.begin(None).is_some());
        assert_eq!(line(&checks), "AEBc");
        checks.closed = true;
        assert!(!checks.join("f", false));
    }
}
