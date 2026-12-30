//! The task each sync has. What is kept is the sync: a reset or a backup that is put back without
//! its task gives it a new one.

use super::{SOURCES, Source, describe, kind_named};
use crate::app::App;
use crate::db::{Filter, Sort};
use crate::error::Result;
use crate::js::Fields;
use crate::tasks;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

impl Source {
    fn task_prefix(self) -> &'static str {
        match self {
            Self::Spotify => "spotify_playlist_",
            Self::YouTube => "youtube_playlist_",
        }
    }

    fn task(self, sync: &str) -> String {
        format!("{}{sync}", self.task_prefix())
    }

    fn task_title(self, name: &str) -> String {
        format!("{}: {name}", self.label())
    }
}

/// The sync that a task runs, by the task's key.
pub fn of_task(key: &str) -> Option<(Source, &str)> {
    let sync = |source: Source| Some((source, key.strip_prefix(source.task_prefix())?));
    SOURCES.into_iter().find_map(sync).filter(|(_, sync)| !sync.is_empty())
}

/// Daily, early in the morning. Each has a minute of its own, so that not all of them ask at once.
fn default_schedule(sync: &str) -> Value {
    let digits: String = sync.chars().filter(char::is_ascii_hexdigit).take(6).collect();
    let minute = u32::from_str_radix(&digits, 16).unwrap_or(0) % 60;
    json!({"type": "recurring", "data": {"hour": 3, "minute": minute}})
}

async fn add(app: &'static App, source: Source, sync: &Value) -> Result<String> {
    let uid = sync.text("uid").unwrap_or("");
    let key = source.task(uid);
    let schedule = default_schedule(uid);
    let record = json!({
        "key": key,
        "title": source.task_title(sync.text("name").unwrap_or("")),
        "last_ran": null,
        "last_confirmed": null,
        "running": false,
        "confirming": false,
        "data": null,
        "error": null,
        "result": null,
        "schedule": schedule,
        "options": {"type": sync.value("type")},
    });
    app.db.insert("tasks", record).await?;
    tasks::restore_schedule(app, &key, &schedule).await?;
    Ok(key)
}

/// The task of a sync, which is made if there is none, named after it and of its kind.
pub async fn give_task(app: &'static App, source: Source, sync: &Value) -> Result<String> {
    let key = source.task(sync.text("uid").unwrap_or(""));
    if app.db.get("tasks", &Filter::by("key", key.as_str())).await?.is_none() {
        return add(app, source, sync).await;
    }
    let title = source.task_title(sync.text("name").unwrap_or(""));
    tasks::note(app, &key, json!({"title": title, "options.type": sync.value("type")})).await?;
    Ok(key)
}

pub(super) async fn note(app: &App, source: Source, sync: &str, changes: Value) -> Result<()> {
    tasks::note(app, &source.task(sync), changes).await
}

pub(super) async fn rename(app: &App, source: Source, sync: &str, name: &str) -> Result<()> {
    note(app, source, sync, json!({"title": source.task_title(name)})).await
}

/// Gives each sync its task as the server starts, and takes away those whose sync is gone.
pub async fn set_up(app: &'static App) -> Result<()> {
    let stored = app.db.find("tasks", &Filter::all()).await?;
    let stored: HashMap<&str, &Value> = stored.iter().filter_map(|task| Some((task.text("key")?, task))).collect();
    let mut keys = HashSet::new();
    for source in SOURCES {
        for sync in summaries(app, source).await? {
            let key = source.task(sync.text("uid").unwrap_or(""));
            let Some(task) = stored.get(key.as_str()) else {
                keys.insert(add(app, source, &sync).await?);
                continue;
            };
            let title = source.task_title(sync.text("name").unwrap_or(""));
            let options = json!({"type": sync.value("type")});
            tasks::note(app, &key, json!({"running": false, "confirming": false, "title": title, "options": options}))
                .await?;
            tasks::restore_schedule(app, &key, &task.value("schedule")).await?;
            keys.insert(key);
        }
    }
    for key in stored.keys().filter(|key| of_task(key).is_some() && !keys.contains(**key)) {
        tasks::remove(app, key).await?;
    }
    Ok(())
}

/// Every sync, without its tracks.
async fn summaries(app: &App, source: Source) -> Result<Vec<Value>> {
    let fields = ["uid", "url", "name", "type", "cover_url", "playlist_id", "user_uid"];
    app.db.select(source.table(), &Filter::all(), &Sort::ascending("uid"), &fields).await
}

/// Tasks as they are shown, those of syncs with the playlist and whose library it fills.
pub async fn with_details(app: &App, mut tasks: Vec<Value>) -> Result<Vec<Value>> {
    let mut names = None;
    for source in SOURCES {
        let is_of_source = |task: &Value| task.text("key").and_then(of_task).is_some_and(|(of, _)| of == source);
        if !tasks.iter().any(is_of_source) {
            continue;
        }
        let syncs = summaries(app, source).await?;
        let has_accounts = names.is_none() && app.config.multi_user();
        let users = if has_accounts { app.db.find("users", &Filter::all()).await? } else { Vec::new() };
        let name = |user: &Value| Some((user.text("uid")?.to_string(), user.text("name")?.to_string()));
        let names = names.get_or_insert_with(|| users.iter().filter_map(name).collect::<HashMap<_, _>>());
        for task in tasks.iter_mut().filter(|task| is_of_source(task)) {
            let uid = task.text("key").and_then(of_task).map(|(_, uid)| uid);
            let Some(sync) = syncs.iter().find(|sync| sync.text("uid") == uid) else { continue };
            let owner = sync.text("user_uid").and_then(|uid| names.get(uid)).map(String::as_str);
            task[source.key()] = describe(sync, owner);
        }
    }
    Ok(tasks)
}

/// Changes what a sync downloads, which is the only option of its task. Says whether it did.
pub async fn set_kind(app: &App, source: Source, sync: &str, options: &Value) -> Result<bool> {
    let Some(kind) = kind_named(options.text("type")) else { return Ok(false) };
    if source.find(app, sync).await?.is_none() {
        return Ok(false);
    }
    app.db.update(source.table(), &Filter::by("uid", sync), json!({"type": kind.name()})).await?;
    note(app, source, sync, json!({"options.type": kind.name()})).await?;
    Ok(true)
}

/// Stops syncing a playlist. What there is of it stays, as a playlist like any other.
pub async fn remove(app: &'static App, source: Source, key: &str) -> Result<bool> {
    let Some((_, uid)) = of_task(key).filter(|(of, _)| *of == source) else { return Ok(false) };
    {
        let _turn = app.syncs.lock().await;
        if let Some(sync) = source.find(app, uid).await? {
            app.db.remove(source.table(), &Filter::by("uid", uid)).await?;
            if let Some(playlist) = sync.filled("playlist_id") {
                let unmarked = Map::from_iter([(source.marker().to_string(), Value::Null)]);
                app.db.update("playlists", &Filter::by("id", playlist), unmarked.into()).await?;
            }
        }
    }
    tasks::remove(app, key).await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::js;

    #[test]
    fn finds_the_sync_of_a_task() {
        assert_eq!(of_task("spotify_playlist_a-1"), Some((Source::Spotify, "a-1")));
        assert_eq!(of_task("youtube_playlist_b"), Some((Source::YouTube, "b")));
        for key in ["youtube_playlist_", "backup_local_db", ""] {
            assert_eq!(of_task(key), None, "{key}");
        }
    }

    #[test]
    fn each_sync_has_a_minute_of_its_own() {
        let minute = |uid| js::get_path(&default_schedule(uid), "data.minute").cloned();
        assert_eq!(minute("0000ff-1"), Some((0xff % 60).into()));
        assert_eq!(minute("--"), Some(0.into()));
    }
}
