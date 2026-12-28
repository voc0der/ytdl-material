//! Taking files out of the library and off the disk.

use super::{archive, files, folders, playlists, trickplay};
use crate::app::App;
use crate::db::Filter;
use crate::error::Result;
use crate::js::{self, Fields};
use crate::log;
use crate::media::{Kind, paths, sidecar};
use futures_util::StreamExt;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::Path;

/// How many files of a list are removed at once.
const AT_ONCE: usize = 10;

/// Whether anything is at a path, a link that leads nowhere included.
fn is_there(path: &str) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// Removes a media file and the sidecars given, if each is a file in its owner's media folders.
/// The paths come out of a record, so this is asked here, where they are acted on.
fn remove_media(app: &App, path: &str, sidecars: Vec<String>, owner: Option<&str>) -> bool {
    let exists = Path::new(path).exists();
    if exists && !paths::is_servable(app.config, path, owner) {
        let whose = owner.map_or("the configured media folders".into(), |owner| format!("{owner}'s media folder"));
        log::error(format!("Refusing to delete {path}: it is not a regular file inside {whose}."));
        return false;
    }
    let mut removed = true;
    for sidecar in sidecars {
        if !paths::is_servable(app.config, &sidecar, owner) {
            log::error(format!("Refusing to delete sidecar {sidecar}: it is outside the media folders."));
            continue;
        }
        if let Err(error) = fs::remove_file(&sidecar) {
            log::error(format!("Could not delete {sidecar}: {error}"));
            removed &= !is_there(&sidecar);
        }
    }
    // One that is gone already, as when it was deleted by hand, leaves only its record.
    if exists && let Err(error) = fs::remove_file(path) {
        log::error(format!("Could not delete {path}: {error}"));
        return false;
    }
    removed
}

/// Where a file is, when it is no longer where its record says and there is only one place that
/// it can have gone.
async fn locate(app: &App, file: &Value, stored: &str, kind: Kind) -> Result<String> {
    let renamed = format!("{}{}", paths::without_extension(stored), kind.extension());
    let mut candidates = vec![stored.to_string(), renamed];
    let mut names: Vec<String> =
        candidates.iter().filter_map(|path| path.rsplit('/').next()).map(String::from).collect();
    if let Some(id) = file.filled("id") {
        let name = id.rsplit('/').next().unwrap_or(id);
        names.push(format!("{name}{}", kind.extension()));
        let relative = paths::join(id, &[]);
        if !relative.starts_with('/') && !relative.starts_with("..") {
            names.push(format!("{relative}{}", kind.extension()));
        }
    }
    let (owner, subscription) = (file.filled("user_uid"), file.filled("sub_id"));
    for folder in folders::distinct(folders::all(app).await?) {
        let is_owners = owner.is_none() || !app.config.multi_user() || folder.owner.as_deref() == owner;
        if folder.kind == kind && is_owners && folder.subscription.as_deref() == subscription {
            candidates.extend(names.iter().map(|name| paths::join(&folder.path, &[name])));
        }
    }
    let found: Vec<String> = paths::unique(candidates).into_iter().filter(|path| Path::new(path).exists()).collect();
    match found.as_slice() {
        [] => {}
        found if found.iter().any(|path| paths::comparable(path) == paths::comparable(stored)) => {}
        [moved] => {
            log::warn(format!("Resolved stale DB path '{stored}' to existing media file '{moved}' before deletion."));
            return Ok(paths::comparable(moved));
        }
        _ => log::warn(format!(
            "Could not safely resolve stale DB path '{stored}' because multiple matching files exist."
        )),
    }
    Ok(stored.to_string())
}

/// Takes the file off the list of what was downloaded, so that it can be again, or puts it on it.
async fn update_archive(app: &App, file: &Value, path: &str, kind: Kind, keep_out: bool) -> Result<()> {
    let subscription = file.filled("sub_id");
    if subscription.is_none() && !app.config.is_on("ytdl_use_youtubedl_archive") {
        return Ok(());
    }
    let info = sidecar::info(path, kind).unwrap_or_default().unwrap_or_default();
    let either = |name: &str, stored: &str| {
        let value = info.field(name).filter(|value| js::truthy(value)).cloned();
        value.or_else(|| file.field(stored).filter(|value| js::truthy(value)).cloned()).unwrap_or_default()
    };
    let item = archive::Item {
        extractor: either("extractor", "source_extractor"),
        id: either("id", "source_id"),
        kind: kind.name().into(),
        owner: file.filled("user_uid"),
        subscription,
    };
    if !keep_out {
        return archive::remove(app, &item).await;
    }
    if archive::contains(app, &item).await? { Ok(()) } else { archive::add(app, &item, file.value("title")).await }
}

/// Deletes one file. Says whether it is gone, and leaves its record when it is not.
async fn file(app: &App, file: &Value, keep_out: bool, refresh: bool) -> Result<bool> {
    let Some(stored) = file.filled("path") else { return Ok(false) };
    let kind = Kind::of(file.is_truthy("isAudio"));
    let path = locate(app, file, stored, kind).await?;
    let mut sidecars = sidecar::all(&path, kind);
    if path != stored {
        sidecars.extend(sidecar::all(stored, kind));
    }
    update_archive(app, file, &path, kind, keep_out).await?;
    if !remove_media(app, &path, paths::unique(sidecars), file.filled("user_uid")) {
        return Ok(false);
    }
    if let Some(uid) = file.filled("uid") {
        app.db.remove("files", &Filter::by("uid", uid)).await?;
        trickplay::remove_for_file(uid)?;
        if refresh {
            playlists::refresh_audio_only(app, &[uid.into()]).await?;
        }
    }
    Ok(true)
}

/// Removes media that no record is of any more, with its sidecars.
pub fn replaced(app: &App, path: &str, kind: Kind, owner: Option<&str>) -> bool {
    remove_media(app, path, sidecar::all(path, kind), owner)
}

/// Deletes a file of an owner's. `keep_out` has it stay out of later downloads.
pub async fn by_uid(app: &App, uid: &str, keep_out: bool, owner: Option<&str>) -> Result<bool> {
    match files::get(app, uid, owner).await? {
        Some(found) => file(app, &found, keep_out, true).await,
        None => Ok(false),
    }
}

/// Deletes the files of a list, and says how many are gone and how many are not.
pub async fn many(app: &App, uids: &[Value], owner: Option<&str>) -> Result<(usize, usize)> {
    let mut seen = HashSet::new();
    let uids: Vec<Value> = uids.iter().filter(|uid| seen.insert(uid.to_string())).cloned().collect();
    let found = files::by_uids(app, &uids, owner).await?;
    let deletions: Vec<_> = found.iter().map(|found| file(app, found, false, false)).collect();
    let mut deletions = futures_util::stream::iter(deletions).buffer_unordered(AT_ONCE);
    let mut deleted = 0;
    while let Some(result) = deletions.next().await {
        match result {
            Ok(is_gone) => deleted += usize::from(is_gone),
            Err(error) => log::error(format!("Could not delete a file: {error}")),
        }
    }
    Ok((deleted, found.len() - deleted))
}

/// Deletes media and sidecars in the download folders that no record is of.
pub async fn orphans(app: &App, owner: Option<&str>) -> Result<Value> {
    // Whoever they belong to: the shared folders can hold files of others, and of nobody.
    let known = app.db.find("files", &Filter::all()).await?;
    let known_paths: HashSet<String> =
        known.iter().filter_map(|file| file.filled("path")).map(paths::comparable).collect();
    let known_bases: HashSet<String> =
        known_paths.iter().map(|path| paths::without_extension(path).to_string()).collect();
    let mut looked_in = folders::all(app).await?;
    if app.config.multi_user() {
        looked_in.extend(folders::shared(app.config));
    }
    let looked_in: Vec<_> = folders::distinct(looked_in)
        .into_iter()
        .filter(|folder| {
            owner.is_none() || !app.config.multi_user() || folder.owner.is_none() || folder.owner.as_deref() == owner
        })
        .map(|folder| (folder.path, folder.kind))
        .collect();

    let mut media: Vec<(String, Kind)> = Vec::new();
    let mut sidecars: BTreeMap<String, Vec<String>> = BTreeMap::new();
    tokio::task::block_in_place(|| {
        let mut orphaned_bases = HashSet::new();
        for (folder, kind) in &looked_in {
            for path in paths::find(folder, &[kind.extension()]) {
                let path = paths::comparable(&path);
                if !known_paths.contains(&path) {
                    orphaned_bases.insert(paths::without_extension(&path).to_string());
                    media.push((path, *kind));
                }
            }
            for path in paths::find(folder, &[".json", ".webp", ".jpg", ".png", ".nfo", ".vtt"]) {
                let Some(base) = sidecar::media_of(&path, *kind) else { continue };
                if !known_bases.contains(&base) && !orphaned_bases.contains(&base) {
                    sidecars.entry(base).or_default().push(path);
                }
            }
        }
    });

    let (mut deleted, mut failed) = (0, 0);
    let mut count = |gone: bool| if gone { deleted += 1 } else { failed += 1 };
    tokio::task::block_in_place(|| {
        for (path, kind) in media {
            let beside = sidecar::all(&path, kind);
            count(remove_media(app, &path, beside, None));
        }
        for group in sidecars.into_values() {
            let removed = group.iter().filter(|path| fs::remove_file(path).is_ok() || !is_there(path)).count();
            count(removed == group.len());
        }
    });
    Ok(json!({"deleted_count": deleted, "failed_count": failed}))
}
