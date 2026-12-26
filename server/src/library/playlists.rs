//! Playlists, those made by hand and those a subscription keeps.

use super::{files, owned, shares};
use crate::app::App;
use crate::db::{Filter, Sort};
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::log;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

fn uids(playlist: &Value) -> Vec<Value> {
    playlist.field("uids").and_then(Value::as_array).cloned().unwrap_or_default()
}

fn has(list: &[Value], uid: &str) -> bool {
    list.iter().any(|item| item.as_str() == Some(uid))
}

/// Whether a playlist of these files is all audio. One with none is not.
fn is_all_audio(files: &[Value]) -> bool {
    !files.is_empty() && files.iter().all(|file| file.is_true("isAudio"))
}

fn uids_of(files: &[Value]) -> Vec<Value> {
    files.iter().map(|file| file.value("uid")).collect()
}

pub async fn create(app: &App, name: Value, uids: Vec<Value>, owner: Option<&str>) -> Result<Option<Value>> {
    let first = uids.first().and_then(Value::as_str).unwrap_or("");
    let Some(first) = files::get(app, first, owner).await? else { return Ok(None) };
    let found = files::by_uids(app, &uids, owner).await?;
    let mut playlist = json!({
        "name": name,
        "uids": uids,
        "id": js::uuid(),
        "share_id": shares::new_id(),
        "registered": js::now_ms(),
        "randomize_order": false,
        "user_uid": owner,
        "duration": files::total_seconds(&found),
        "audio_only": is_all_audio(&found),
    });
    if let Some(address) = first.field("thumbnailURL") {
        playlist["thumbnailURL"] = address.clone();
    }
    if owner.is_none() {
        js::remove_path(&mut playlist, "user_uid");
    }
    app.db.insert("playlists", playlist.clone()).await?;
    Ok(Some(playlist))
}

/// A playlist, or a category as one. With `require_sharing`, only if it is shared.
pub async fn get(app: &App, id: &str, owner: Option<&str>, require_sharing: bool) -> Result<Option<Value>> {
    let mut playlist = app.db.get("playlists", &owned(app, Filter::by("id", id), owner)).await?;
    if playlist.is_none()
        && let Some(mut category) = app.db.get("categories", &Filter::by("uid", id)).await?
    {
        let members = app.db.find("files", &owned(app, Filter::by("category.uid", id), owner)).await?;
        category["uids"] = uids_of(&members).into();
        category["auto"] = true.into();
        playlist = Some(category);
    }
    // From before playlists named their files by uid.
    if let Some(playlist) = &mut playlist
        && !playlist.is_truthy("uids")
        && let Some(names) = playlist.field("fileNames").and_then(Value::as_array).cloned()
    {
        let mut converted = Vec::new();
        for name in names {
            match app.db.get("files", &owned(app, Filter::by("id", name.clone()), owner)).await? {
                Some(file) => converted.push(file.value("uid")),
                None => log::warn(format!("Left {name} out of playlist {id}, as there is no such file.")),
            }
        }
        playlist["uids"] = converted.into();
        update(app, playlist, owner).await?;
    }
    Ok(playlist.filter(|playlist| !require_sharing || shares::is_shared(playlist)))
}

/// Changes what the playlist editor may: the name and the files. Whose it is and whether it is
/// shared are never taken from what is given. Says whether it was changed.
pub async fn update(app: &App, playlist: &Value, owner: Option<&str>) -> Result<bool> {
    let id = playlist.text("id").unwrap_or("");
    let filter = owned(app, Filter::by("id", id), owner);
    let Some(stored) = app.db.get("playlists", &filter).await? else {
        log::error(format!(
            "Refusing to update playlist {}: it does not exist or does not belong to the caller.",
            log::quote(id)
        ));
        return Ok(false);
    };
    let mut changes = Map::new();
    if let Some(name) = playlist.field("name") {
        changes.insert("name".into(), name.clone());
    }
    let members = match playlist.field("uids") {
        None => files::by_uids(app, &uids(&stored), stored.text("user_uid")).await?,
        Some(Value::Array(uids)) => {
            // Every one has to be the caller's, or a shared playlist would be a way to publish
            // somebody else's file by its uid.
            let members = files::by_uids(app, uids, owner).await?;
            let known: HashSet<&str> = members.iter().filter_map(|file| file.text("uid")).collect();
            let strangers = uids.iter().filter(|uid| !uid.as_str().is_some_and(|uid| known.contains(uid))).count();
            if strangers > 0 {
                log::error(format!(
                    "Refusing to update playlist {id}: {strangers} of its files do not belong to the caller."
                ));
                return Ok(false);
            }
            changes.insert("uids".into(), uids.clone().into());
            changes.insert("audio_only".into(), is_all_audio(&members).into());
            members
        }
        Some(_) => {
            log::error(format!("Refusing to update playlist {id}: uids must be a list."));
            return Ok(false);
        }
    };
    changes.insert("duration".into(), files::total_seconds(&members));
    app.db.update("playlists", &filter, changes.into()).await?;
    Ok(true)
}

/// Playlists as they are shown, with the cover of the file each plays first. It is that file's
/// own, found through its uid, so that it follows a change of order and new art.
pub async fn with_covers(app: &App, playlists: Vec<Value>, owner: Option<&str>) -> Result<Vec<Value>> {
    let first = |playlist: &Value| playlist.list("uids").first().and_then(Value::as_str).map(String::from);
    let firsts: Vec<Value> = playlists.iter().filter_map(first).map(Value::from).collect();
    let covers = files::by_uids(app, &firsts, owner).await?;
    let covers: HashMap<&str, &Value> = covers.iter().filter_map(|file| Some((file.text("uid")?, file))).collect();
    let address = |record: &Value| record.filled("thumbnailURL").filter(|url| *url != "local").map(String::from);
    let shown = playlists.into_iter().map(|mut playlist| {
        let cover = first(&playlist).and_then(|uid| covers.get(uid.as_str()).copied());
        match cover.filter(|file| file.is_truthy("thumbnailPath")) {
            Some(file) => {
                playlist["thumbnailPath"] = file.value("thumbnailPath");
                playlist["thumbnailFileUid"] = file.value("uid");
                if let Some(updated) = file.field("thumbnail_updated_at") {
                    playlist["thumbnail_updated_at"] = updated.clone();
                }
                // A card shows art only when there is an address, and then asks for this file's.
                let url = file.filled("thumbnailURL").or(playlist.filled("thumbnailURL")).unwrap_or("local");
                playlist["thumbnailURL"] = url.to_string().into();
            }
            None => {
                let url = cover.and_then(address).or_else(|| address(&playlist));
                playlist["thumbnailURL"] = url.unwrap_or_default().into();
            }
        }
        playlist
    });
    Ok(shown.collect())
}

/// Works out whether these are all audio, from one read of their files, and stores it where it
/// changed. Gives it by the id of the playlist.
async fn store_audio_only(app: &App, playlists: &[Value], owner: Option<&str>) -> Result<HashMap<String, bool>> {
    let all: Vec<Value> = playlists.iter().flat_map(uids).collect();
    let members = files::by_uids(app, &all, owner).await?;
    let is_audio: HashMap<&str, bool> =
        members.iter().filter_map(|file| Some((file.text("uid")?, file.is_true("isAudio")))).collect();
    let mut worked_out = HashMap::new();
    for playlist in playlists {
        let mut present: Vec<&bool> = Vec::new();
        for uid in playlist.list("uids").iter().filter_map(Value::as_str) {
            present.extend(is_audio.get(uid));
        }
        let audio_only = !present.is_empty() && present.iter().all(|is_audio| **is_audio);
        let id = playlist.text("id").unwrap_or("");
        if playlist.field("audio_only") != Some(&Value::Bool(audio_only)) {
            app.db.update("playlists", &Filter::by("id", id), json!({"audio_only": audio_only})).await?;
        }
        worked_out.insert(id.to_string(), audio_only);
    }
    Ok(worked_out)
}

/// The playlists that are all audio. That is kept with them; only for those from before it was
/// is it worked out here, once.
pub async fn only_audio(app: &App, playlists: Vec<Value>, owner: Option<&str>) -> Result<Vec<Value>> {
    let unknown = |playlist: &&Value| !playlist.value("audio_only").is_boolean();
    let unknown: Vec<Value> = playlists.iter().filter(unknown).cloned().collect();
    let worked_out = store_audio_only(app, &unknown, owner).await?;
    let known = playlists.into_iter().map(|mut playlist| {
        if let Some(audio_only) = playlist.text("id").and_then(|id| worked_out.get(id)) {
            playlist["audio_only"] = (*audio_only).into();
        }
        playlist
    });
    Ok(known.filter(|playlist| playlist.is_true("audio_only")).collect())
}

/// For after files are deleted: a playlist without its last video now is all audio, and one
/// without its last file is not.
pub async fn refresh_audio_only(app: &App, removed: &[Value]) -> Result<()> {
    if removed.is_empty() {
        return Ok(());
    }
    let removed: HashSet<&str> = removed.iter().filter_map(Value::as_str).collect();
    let mut playlists = app.db.find("playlists", &Filter::all()).await?;
    playlists.retain(|playlist| {
        playlist.list("uids").iter().any(|uid| uid.as_str().is_some_and(|uid| removed.contains(uid)))
    });
    store_audio_only(app, &playlists, None).await?;
    Ok(())
}

/// Brings the playlists a subscription keeps up to date, with the file that was just added or
/// with all of its files. A failure is logged and holds nothing else up.
pub async fn sync_subscription(app: &App, id: &str, owner: Option<&str>, file: Option<&str>) {
    // One at a time, so that two files arriving together do not each make the playlist.
    let _turn = app.playlist_sync.lock().await;
    if let Err(error) = sync(app, id, owner, file).await {
        log::error(format!("Failed to sync the automatic playlist for subscription {id}: {error}"));
    }
}

async fn sync(app: &App, id: &str, owner: Option<&str>, file: Option<&str>) -> Result<()> {
    let subscription = app.db.get("subscriptions", &owned(app, Filter::by("id", id), owner)).await?;
    let Some(subscription) = subscription.filter(|subscription| subscription.is_truthy("name")) else { return Ok(()) };
    sync_channel_playlists(app, &subscription, id, owner, file).await?;
    if !subscription.is_true("auto_create_playlist") {
        return Ok(());
    }
    let kept = app.db.find("playlists", &owned(app, Filter::by("source_sub_id", id), owner)).await?;
    // Its own, as opposed to those copied from the channel.
    let playlist = kept.into_iter().find(|playlist| !playlist.is_truthy("source_playlist_id"));
    let filter = owned(app, Filter::by("sub_id", id), owner);
    let added = match (file, &playlist) {
        (Some(file), Some(_)) => vec![Value::from(file)],
        _ => uids_of(&app.db.page("files", &filter, Some(&Sort::ascending("registered")), None).await?),
    };
    let Some(mut playlist) = playlist else {
        if !added.is_empty()
            && let Some(created) = create(app, subscription.value("name"), added, owner).await?
        {
            let filter = Filter::by("id", created.text("id").unwrap_or(""));
            app.db.update("playlists", &filter, json!({"source_sub_id": id})).await?;
        }
        return Ok(());
    };
    let stored = uids(&playlist);
    let mut merged = uids_of(&files::by_uids(app, &stored, owner).await?);
    for uid in added {
        if !merged.contains(&uid) {
            merged.push(uid);
        }
    }
    if merged != stored {
        playlist["uids"] = merged.into();
        update(app, &playlist, owner).await?;
    }
    Ok(())
}

/// Lets go of the playlists a subscription kept, as it ends with these files. One that was given
/// other files as well stays with those, as a playlist like any other.
pub async fn release_subscription(app: &App, id: &str, owner: Option<&str>, gone: &[Value]) {
    let _turn = app.playlist_sync.lock().await;
    if let Err(error) = release(app, id, owner, gone).await {
        log::error(format!("Failed to clean up automatic playlists for subscription {id}: {error}"));
    }
}

async fn release(app: &App, id: &str, owner: Option<&str>, gone: &[Value]) -> Result<()> {
    let gone: HashSet<&str> = gone.iter().filter_map(Value::as_str).collect();
    for mut playlist in app.db.find("playlists", &owned(app, Filter::by("source_sub_id", id), owner)).await? {
        let filter = owned(app, Filter::by("id", playlist.value("id")), owner);
        let mut kept = uids(&playlist);
        kept.retain(|uid| !uid.as_str().is_some_and(|uid| gone.contains(uid)));
        let members = files::by_uids(app, &kept, owner).await?;
        if members.is_empty() {
            app.db.remove("playlists", &filter).await?;
            continue;
        }
        playlist["uids"] = uids_of(&members).into();
        if update(app, &playlist, owner).await? {
            let mut changes = json!({"source_sub_id": null});
            if let Some(url) = members[0].field("thumbnailURL") {
                changes["thumbnailURL"] = url.clone();
            }
            app.db.update("playlists", &filter, changes).await?;
        }
    }
    Ok(())
}

/// A channel's own playlists, as playlists here: one each, in the channel's order, of whichever
/// videos have been downloaded. The subscription holds their ids from its last check.
async fn sync_channel_playlists(
    app: &App,
    subscription: &Value,
    id: &str,
    owner: Option<&str>,
    file: Option<&str>,
) -> Result<()> {
    let is_usable = |playlist: &&Value| playlist.is_truthy("id") && playlist.value("video_ids").is_array();
    let channel: Vec<&Value> = subscription.list("channel_playlists").iter().filter(is_usable).collect();
    if channel.is_empty() || !subscription.is_true("retrieve_channel_playlists") {
        return Ok(());
    }
    if let Some(file) = file {
        let source = files::get(app, file, owner).await?.as_ref().and_then(files::source_id);
        if !source.is_some_and(|source| channel.iter().any(|playlist| has(playlist.list("video_ids"), &source))) {
            return Ok(());
        }
    }
    let mut by_source: HashMap<String, Value> = HashMap::new();
    for file in app.db.find("files", &owned(app, Filter::by("sub_id", id), owner)).await? {
        if let Some(source) = files::source_id(&file) {
            by_source.entry(source).or_insert_with(|| file.value("uid"));
        }
    }
    let kept = app.db.find("playlists", &owned(app, Filter::by("source_sub_id", id), owner)).await?;
    for theirs in channel {
        let mut seen = HashSet::new();
        let ids = theirs.list("video_ids").iter().filter_map(Value::as_str);
        let members: Vec<Value> =
            ids.filter(|id| seen.insert(*id)).filter_map(|id| by_source.get(id)).cloned().collect();
        let their_id = theirs.value("id");
        let ours = kept.iter().find(|playlist| playlist.field("source_playlist_id") == Some(&their_id));
        match ours {
            Some(ours) if uids(ours) != members => {
                let mut ours = ours.clone();
                ours["uids"] = members.into();
                update(app, &ours, owner).await?;
            }
            None if !members.is_empty() => {
                let title = Some(theirs.value("title")).filter(js::truthy).unwrap_or_else(|| their_id.clone());
                if let Some(created) = create(app, title, members, owner).await? {
                    let source = json!({"source_sub_id": id, "source_playlist_id": their_id});
                    let filter = Filter::by("id", created.text("id").unwrap_or(""));
                    app.db.update("playlists", &filter, source).await?;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// Deletes a playlist, and its files if asked to. Gives what the route answers.
pub async fn delete(app: &App, id: &str, with_files: bool, owner: Option<&str>) -> Result<Value> {
    let answer = |success: bool, removed: bool, (deleted, failed): (usize, usize)| {
        json!({
            "success": success,
            "playlist_removed": removed,
            "deleted_file_count": deleted,
            "failed_file_count": failed,
        })
    };
    let filter = super::scoped(app, Filter::by("id", id), owner);
    let Some(playlist) = app.db.get("playlists", &filter).await? else { return Ok(answer(false, false, (0, 0))) };
    app.db.remove("playlists", &filter).await?;
    let mut counts = (0, 0);
    if with_files {
        let members = uids(&playlist);
        counts = super::delete::many(app, &members, owner).await?;
        refresh_audio_only(app, &members).await?;
    }
    Ok(answer(counts.1 == 0, true, counts))
}

/// A list the request has to send.
pub fn members(request: &Value, name: &str) -> Result<Vec<Value>> {
    let list = request.field(name).ok_or_else(|| Error::missing(name))?.as_array();
    list.cloned().ok_or_else(|| Error::refused(400, format!("{name} must be a list")))
}
