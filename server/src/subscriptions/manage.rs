//! Subscribing, and what can be done with a subscription after.

use super::source::remove_artwork;
use super::{TABLE, check, find, line, moving, source};
use crate::app::App;
use crate::db::Filter;
use crate::downloads::create::is_allowed;
use crate::downloads::queue;
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::library::{delete, folders, owned, playlists};
use crate::log;
use crate::media::paths;
use crate::ytdlp::Stoppable;
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::path::Path;

/// What is written about a subscription beside its downloads, to make it again from.
pub const BACKUP: &str = "subscription_backup.json";
const NOT_FOUND: &str = "Subscription not found or not owned by the current user.";
/// What only the server writes. An editor can hold a copy from before a check began.
const OWN_FIELDS: [&str; 14] = [
    "id",
    "user_uid",
    "downloading",
    "child_process",
    "refresh_status",
    "videos",
    "file_count",
    "thumbnail_file_uid",
    "channel_id",
    "artwork_file",
    "artwork_source_url",
    "artwork_updated_at",
    "source_info_checked_at",
    "channel_playlists",
];

/// Writes a subscription down beside its downloads. A failure is logged and holds nothing up.
pub fn write_metadata(app: &App, subscription: &Value) {
    let id = subscription.text("id").unwrap_or("unknown");
    let Some(name) = subscription.text("name").map(js::trim).filter(|name| !name.is_empty()) else {
        return log::warn(format!("Wrote no metadata of subscription '{id}', as it has no name."));
    };
    let mut written = subscription.clone();
    js::remove_path(&mut written, "_id");
    written["name"] = name.into();
    let folder = folders::places(app.config, &written).metadata;
    let path = paths::join(&folder, &[BACKUP]);
    let write = || {
        std::fs::create_dir_all(&folder)?;
        std::fs::write(&path, js::stringify(&written) + "\n")
    };
    if let Err(error) = write() {
        log::warn(format!("Could not write the metadata of subscription '{id}': {error}"));
    }
}

/// Subscribes to a source, and starts the first check. Gives the subscription, or why there is
/// none. One whose source does not answer stays, without a name, to be looked at and removed.
pub async fn subscribe(app: &'static App, mut subscription: Value) -> Result<std::result::Result<Value, String>> {
    let url = subscription.text("url").ok_or_else(|| Error::missing("url"))?.to_string();
    subscription["isPlaylist"] = url.contains("playlist").into();
    subscription["videos"] = json!([]);
    {
        // Two requests at once would otherwise both find the link free.
        let _adding = app.checks.adding.lock().await;
        let same = Filter::by("url", url.as_str()).and("user_uid", subscription.value("user_uid"));
        if !subscription.is_truthy("name") && app.db.get(TABLE, &same).await?.is_some() {
            log::error(format!("There is a subscription to '{url}' already. Another needs a name of its own."));
            return Ok(Err(format!("Subcription with URL {url} already exists! Custom name is required.")));
        }
        app.db.insert(TABLE, subscription.clone()).await?;
    }
    let answered = match source::refresh(app, &mut subscription, &Stoppable::default(), true).await {
        Err(super::Halt::Failed(error)) => return Err(error),
        result => result.is_ok_and(|answered| answered),
    };
    write_metadata(app, &subscription);
    if !answered {
        log::error("Could not subscribe, as the source gave no information.");
        return Ok(Err(String::new()));
    }
    line::check(app, subscription.text("id").unwrap_or("")).await?;
    Ok(Ok(subscription))
}

/// Adds a subscription again from what was written beside its downloads, unless there is one of
/// its id or name. It is paused, as nobody knows how long ago that was. Says whether it was added.
pub async fn restore(app: &App, mut subscription: Value, owner: Option<&str>) -> Result<bool> {
    let (Some(id), Some(name)) = (subscription.filled("id"), subscription.filled("name")) else {
        return Err(Error::new("it has no id or no name"));
    };
    if !subscription.text("url").is_some_and(is_allowed) {
        return Err(Error::new("it has no link"));
    }
    let same_name = owned(app, Filter::by("name", name), owner);
    if app.db.get(TABLE, &Filter::by("id", id)).await?.is_some() || app.db.get(TABLE, &same_name).await?.is_some() {
        return Ok(false);
    }
    // What was under way then is not, and the files get new uids.
    for name in ["_id", "user_uid", "downloading", "child_process", "refresh_status", "thumbnail_file_uid"] {
        js::remove_path(&mut subscription, name);
    }
    if let Some(owner) = owner {
        subscription["user_uid"] = owner.into();
    }
    subscription["use_subfolder"] = folders::has_own_folder(&subscription).into();
    subscription["paused"] = true.into();
    subscription["videos"] = json!([]);
    app.db.insert(TABLE, subscription.clone()).await?;
    write_metadata(app, &subscription);
    Ok(true)
}

/// The folders the other subscriptions download to and keep their metadata in. A name that only
/// differs in its case is the same folder on some disks.
async fn folders_of_others(app: &App, id: &str) -> Result<HashSet<String>> {
    let others = app.db.find(TABLE, &Filter::all()).await?;
    let others = others.iter().filter(|other| other.text("id") != Some(id));
    let folders = others.flat_map(|other| {
        let places = folders::places(app.config, other);
        [places.downloads, places.metadata]
    });
    Ok(folders.map(|folder| comparable(&folder)).collect())
}

fn comparable(folder: &str) -> String {
    paths::comparable(folder).to_lowercase()
}

async fn remove_folder(folder: &str) -> Result<()> {
    match tokio::fs::remove_dir_all(folder).await {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            Err(Error::from(error).context(format!("Could not remove '{folder}'")))
        }
        _ => Ok(()),
    }
}

/// Ends a subscription, with its files if asked to. Gives why it could not be done, if so.
pub async fn unsubscribe(app: &App, id: &str, with_files: bool, owner: Option<&str>) -> Result<Option<&'static str>> {
    let Some(subscription) = find(app, id, owner).await? else { return Ok(Some(NOT_FOUND)) };
    line::stop(app, id).await;
    let own = owned(app, Filter::by("id", id), owner);
    // A file that is just being added makes no playlist after this.
    let off = json!({"auto_create_playlist": false, "retrieve_channel_playlists": false});
    app.db.update(TABLE, &own, off).await?;
    queue::discard_all(app, id).await?;
    let files = app.db.find("files", &Filter::by("sub_id", id)).await?;
    let uids: Vec<Value> = files.iter().map(|file| file.value("uid")).collect();
    playlists::release_subscription(app, id, owner, &uids).await;

    let places = folders::places(app.config, &subscription);
    let others = folders_of_others(app, id).await?;
    // Two of the same name share a folder, and then only this one's files go.
    let has_own_folder = folders::has_own_folder(&subscription) && !others.contains(&comparable(&places.downloads));
    if with_files && !has_own_folder {
        for uid in uids.iter().filter_map(Value::as_str) {
            delete::by_uid(app, uid, false, owner).await?;
        }
    }
    app.db.remove(TABLE, &own).await?;
    // One may have been asked for meanwhile. Without the subscription there is no other.
    line::stop(app, id).await;
    queue::discard_all(app, id).await?;
    app.db.remove("files", &owned(app, Filter::by("sub_id", id), owner)).await?;
    app.db.remove("archives", &owned(app, Filter::by("sub_id", id), owner)).await?;
    playlists::refresh_audio_only(app, &uids).await?;
    remove_artwork(&subscription);

    // One without a name never had a folder.
    if with_files && subscription.is_truthy("name") {
        if has_own_folder {
            remove_folder(&places.downloads).await?;
        } else if !folders::has_own_folder(&subscription) && !others.contains(&comparable(&places.metadata)) {
            remove_folder(&places.metadata).await?;
            let above = Path::new(&places.metadata).parent().unwrap_or(Path::new("/"));
            moving::remove_empty(&above.to_string_lossy(), &places.kind);
        }
    }
    Ok(None)
}

/// Deletes what a subscription downloaded and has it downloaded again.
pub async fn redownload(app: &'static App, id: &str, owner: Option<&str>) -> Result<Value> {
    if find(app, id, owner).await?.is_none() {
        return Ok(json!({"success": false, "error": NOT_FOUND}));
    }
    line::stop(app, id).await;
    queue::discard_all(app, id).await?;
    let (mut deleted, mut failed) = (0, 0);
    for file in app.db.find("files", &owned(app, Filter::by("sub_id", id), owner)).await? {
        let uid = file.text("uid").unwrap_or("");
        match delete::by_uid(app, uid, false, owner).await {
            Ok(true) => deleted += 1,
            Ok(false) => failed += 1,
            Err(error) => {
                failed += 1;
                log::error(format!("Could not delete subscription file '{uid}' before redownload: {error}"));
            }
        }
    }
    let started = failed == 0 && line::check(app, id).await?;
    let mut answer = json!({
        "success": started,
        "deleted_count": deleted,
        "failed_count": failed,
        "refresh_started": started,
    });
    let problem = match failed {
        0 => "Failed to start subscription refresh.".into(),
        1 => "Failed to delete 1 subscription file before redownload.".into(),
        _ => format!("Failed to delete {failed} subscription files before redownload."),
    };
    if !started {
        answer["error"] = problem.into();
    }
    Ok(answer)
}

/// Changes a subscription's settings, and moves its files when they belong elsewhere after. Says
/// whether that was done.
pub async fn update(app: &'static App, asked: &Value, owner: Option<&str>) -> Result<bool> {
    let id = asked.text("id").unwrap_or("");
    let Some(stored) = find(app, id, owner).await? else { return Ok(false) };
    let mut changes: Map<String, Value> = asked.as_object().cloned().unwrap_or_default();
    changes.retain(|name, _| name != "_id" && !OWN_FIELDS.contains(&name.as_str()));
    let is_new_url = |url: &&Value| Some(*url) != stored.field("url");
    if changes.get("url").filter(is_new_url).is_some_and(|url| !url.as_str().is_some_and(is_allowed)) {
        return Err(Error::refused(400, "Only http and https URLs can be downloaded"));
    }
    let mut updated = stored.clone();
    for (name, value) in &changes {
        updated[name] = value.clone();
    }
    let has_own_folder = folders::has_own_folder(&updated).into();
    updated["use_subfolder"] = has_own_folder;
    changes.insert("use_subfolder".into(), updated.value("use_subfolder"));

    if !moving::files(app, &stored, &updated, owner).await? {
        return Ok(false);
    }
    app.db.update(TABLE, &owned(app, Filter::by("id", id), owner), changes.into()).await?;
    if updated.is_truthy("paused") {
        app.checks.unschedule(id);
    }
    if updated.is_true("auto_create_playlist") || updated.is_true("retrieve_channel_playlists") {
        playlists::sync_subscription(app, id, owner, None).await;
    }
    write_metadata(app, &updated);
    remove_old_folders(app, &stored, &updated);
    // The playlists are only found by a check, and the setting would look like it did nothing.
    let finds_playlists = |subscription: &Value| subscription.is_true("retrieve_channel_playlists");
    if finds_playlists(&updated)
        && !finds_playlists(&stored)
        && !updated.is_truthy("isPlaylist")
        && !updated.is_truthy("paused")
    {
        line::check(app, id).await?;
    }
    Ok(true)
}

fn remove_old_folders(app: &App, before: &Value, after: &Value) {
    let [old, new] = [before, after].map(|subscription| folders::places(app.config, subscription));
    if paths::comparable(&old.metadata) != paths::comparable(&new.metadata) {
        let _ = std::fs::remove_file(paths::join(&old.metadata, &[BACKUP]));
        moving::remove_empty(&old.metadata, &old.kind);
    }
    if paths::comparable(&old.downloads) != paths::comparable(&new.downloads) {
        moving::remove_empty(&old.downloads, &old.kind);
    }
}

/// Checks a subscription that is the caller's. Says whether there will be a check.
pub async fn check_now(app: &'static App, id: &str, owner: Option<&str>) -> Result<bool> {
    match find(app, id, owner).await? {
        Some(_) => line::check(app, id).await,
        None => Ok(false),
    }
}

/// Stops a check, or takes it out of line, and stops the subscription's downloads that run. Says
/// whether there was anything to stop.
pub async fn cancel(app: &'static App, id: &str, owner: Option<&str>) -> Result<bool> {
    if find(app, id, owner).await?.is_none() {
        log::error("Failed to cancel subscription check, subscription not found.");
        return Ok(false);
    }
    let was_checked = line::stop(app, id).await;
    let running = Filter::by("sub_id", id).and("running", true).and("finished", false);
    let running = queue::uids(app, &running).await?;
    for uid in &running {
        queue::cancel(app, uid).await?;
    }
    if !was_checked && running.is_empty() {
        log::error("Failed to cancel subscription check, verify that it is still running!");
        return Ok(false);
    }
    Ok(true)
}

/// Takes the downloads of a subscription out of the queue that are on the list of what was
/// downloaded, after that was added to.
pub async fn drop_archived(app: &App, id: &str, owner: Option<&str>) -> Result<()> {
    let Some(subscription) = find(app, id, owner).await? else { return Ok(()) };
    let (_, count) = check::leave_out_archived(app, &subscription).await?;
    if count > 0 { line::count_left_out(app, id, count).await } else { Ok(()) }
}

/// Stops the checks of an account that is gone.
pub async fn stop_all_of(app: &App, owner: &str) -> Result<()> {
    for subscription in app.db.find(TABLE, &Filter::by("user_uid", owner)).await? {
        line::stop(app, subscription.text("id").unwrap_or("")).await;
    }
    Ok(())
}
