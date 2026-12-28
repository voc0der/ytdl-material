//! Puts the parts of a playlist, which are downloaded by themselves, together again.

use super::{TABLE, playlist, queue};
use crate::app::App;
use crate::db::{Filter, Test};
use crate::error::Result;
use crate::js::{self, Fields};
use crate::library::{files, playlists};
use crate::log;
use serde_json::{Value, json};

/// What the list of downloads needs of a file or a playlist, to lead there.
pub fn reference(container: &Value) -> Value {
    // A file has an id as well, which is not a playlist's.
    if container.is_truthy("uid") {
        json!({"uid": container["uid"]})
    } else if container.is_truthy("id") {
        json!({"id": container["id"], "uids": []})
    } else {
        Value::Null
    }
}

/// Makes the playlist of a download that has ended, if it was the last part to.
pub async fn finish(app: &App, uid: &str) -> Result<()> {
    match app.db.get(TABLE, &Filter::by("uid", uid)).await? {
        Some(download) => finish_with(app, &download).await,
        None => Ok(()),
    }
}

/// The same for one that may be gone from the queue.
pub async fn finish_with(app: &App, ended: &Value) -> Result<()> {
    let options = ended.value("options");
    let Some(batch) = options.field("playlistBatchId").filter(|id| js::truthy(id)) else { return Ok(()) };
    if !queue::is_exclusive(ended) {
        return Ok(());
    }
    let mut filter = Filter::by("options.playlistBatchId", batch.clone());
    for name in ["user_uid", "type"] {
        if let Some(value) = ended.field(name).filter(|value| js::truthy(value)) {
            filter = filter.and(name, value.clone());
        }
    }

    let _one = app.queue.batches.lock().await;
    let parts = app.db.find(TABLE, &filter).await?;
    let has_ended = |part: &Value| ["finished", "error", "cancelled"].iter().any(|name| part.is_truthy(name));
    if parts.is_empty() || !parts.iter().all(has_ended) {
        return Ok(());
    }
    let has_files = |part: &&Value| part.is_truthy("finished") && !part.is_truthy("error") && !uids(part).is_empty();
    let mut fetched: Vec<&Value> = parts.iter().filter(has_files).collect();
    let position = |part: &Value| {
        let index = js::numeric(js::get_path(part, "options.playlistChunkIndex")).unwrap_or(f64::MAX);
        (index, js::numeric(part.field("timestamp_start")).unwrap_or(0.0))
    };
    fetched.sort_by(|left, right| {
        let (left, right) = (position(left), position(right));
        left.0.total_cmp(&right.0).then(left.1.total_cmp(&right.1))
    });
    let container = container(app, ended, &parts, &fetched).await?;
    let id = container.field("id").filter(|id| js::truthy(id));
    let finished = json!({"playlist_batch_finalized": true, "playlist_batch_container_id": id});
    app.db.update_all(TABLE, &filter, finished).await?;
    if container.is_null() {
        return Ok(());
    }
    let successful = filter.and("finished", true).when("error", Test::Missing);
    app.db.update_all(TABLE, &successful, json!({"container": container})).await?;

    // Playlists of single parts, which the whole one takes the place of.
    for part in &parts {
        let made = reference(&part.value("container"));
        if let Some(made) = made.field("id").filter(|made| Some(*made) != id) {
            app.db.remove("playlists", &Filter::by("id", made.clone())).await?;
        }
    }
    Ok(())
}

fn uids(part: &Value) -> Vec<Value> {
    part.list("file_uids").iter().filter(|uid| js::truthy(uid)).cloned().collect()
}

/// What all parts lead to, or null when none has any files.
async fn container(app: &App, ended: &Value, parts: &[Value], fetched: &[&Value]) -> Result<Value> {
    let Some(first) = fetched.first() else { return Ok(Value::Null) };
    let owner = ended.filled("user_uid");
    let mut merged: Vec<Value> = Vec::new();
    for uid in fetched.iter().flat_map(|part| uids(part)) {
        if !merged.contains(&uid) {
            merged.push(uid);
        }
    }
    // One that is there already is of when the other parts had ended.
    let made = parts.iter().filter(|part| part.is_truthy("playlist_batch_finalized"));
    if let Some(id) = made.filter_map(|part| part.filled("playlist_batch_container_id")).next()
        && let Some(playlist) = app.db.get("playlists", &Filter::by("id", id)).await?
    {
        add(app, &playlist, &uids(ended), &merged, owner).await?;
        return Ok(reference(&playlist));
    }
    if let [only] = fetched {
        let own = reference(&only.value("container"));
        if !own.is_null() {
            return Ok(own);
        }
    }
    let made = match merged.as_slice() {
        [uid] => files::get(app, uid.as_str().unwrap_or(""), owner).await?,
        _ => playlists::create(app, playlist::whole_title(first).into(), merged, owner).await?,
    };
    Ok(made.as_ref().map(reference).unwrap_or_default())
}

/// Adds the files of a part that was started again after it had failed. Only its own, so that
/// one taken out of the playlist on purpose stays out.
async fn add(app: &App, playlist: &Value, new: &[Value], merged: &[Value], owner: Option<&str>) -> Result<()> {
    let Some(uids) = with_added(playlist.list("uids"), new, merged) else { return Ok(()) };
    let mut changed = playlist.clone();
    changed["uids"] = uids.into();
    if !playlists::update(app, &changed, owner).await? {
        log::warn(format!(
            "Could not add the files of a playlist chunk started again to playlist '{}'.",
            js::to_text(&playlist.value("name"))
        ));
    }
    Ok(())
}

/// They go where they belong, or at the end when the playlist was put in another order since.
/// None when there is nothing to add.
fn with_added(existing: &[Value], new: &[Value], merged: &[Value]) -> Option<Vec<Value>> {
    let added: Vec<&Value> = new.iter().filter(|uid| !existing.contains(uid)).collect();
    if added.is_empty() {
        return None;
    }
    let positions: Option<Vec<usize>> =
        existing.iter().map(|uid| merged.iter().position(|other| other == uid)).collect();
    if positions.is_some_and(|positions| positions.is_sorted()) {
        return Some(merged.iter().filter(|uid| existing.contains(uid) || added.contains(uid)).cloned().collect());
    }
    Some(existing.iter().chain(added).cloned().collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_part_that_is_late_goes_where_it_belongs() {
        let list = |text: &str| -> Vec<Value> { text.chars().map(|uid| uid.to_string().into()).collect() };
        let added = |existing, new| with_added(&list(existing), &list(new), &list("abcdef"));
        assert_eq!(added("abef", "cd"), Some(list("abcdef")));
        // Taken out by hand, and put in another order by hand.
        assert_eq!(added("aef", "cd"), Some(list("acdef")));
        assert_eq!(added("fab", "cd"), Some(list("fabcd")));
        assert_eq!(added("abx", "cd"), Some(list("abxcd")));
        assert_eq!(added("abcd", "cd"), None);
    }

    #[test]
    fn a_file_is_not_taken_for_a_playlist() {
        assert_eq!(reference(&json!({"id": "its name", "uid": "u", "path": "p"})), json!({"uid": "u"}));
        assert_eq!(reference(&json!({"id": "p", "uids": ["a"], "name": "x"})), json!({"id": "p", "uids": []}));
        assert_eq!(reference(&Value::Null), Value::Null);
    }
}
