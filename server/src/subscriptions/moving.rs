//! Moves what a subscription downloaded when its folder changes.

use crate::app::App;
use crate::db::Filter;
use crate::error::Result;
use crate::js::Fields;
use crate::library::{folders, owned};
use crate::log;
use crate::media::moves::{self, Move};
use crate::media::{Kind, paths, sidecar};
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

/// Where a file of one folder goes in another, or None when it stays. The new folder can be
/// inside the old one, as when a subscription is given a folder of its own.
fn destination(from: &Path, old: &Path, new: &Path) -> Option<PathBuf> {
    if from.starts_with(new) && new.starts_with(old) {
        return None;
    }
    from.strip_prefix(old).ok().map(|below| new.join(below))
}

/// The file of a record, when there is one where it says or under its kind's extension.
fn media_of(file: &Value, kind: Kind) -> Option<String> {
    let stored = file.filled("path")?;
    let renamed = format!("{}{}", paths::without_extension(stored), kind.extension());
    [stored.to_string(), renamed].into_iter().find(|path| Path::new(path).exists())
}

/// What moves, and what changes in the records with it, by their uid.
fn plan(files: &[Value], is_audio: bool, old: &Path, new: &Path) -> (Vec<Move>, Map<String, Value>) {
    let (mut moves, mut changes, mut seen) = (Vec::new(), Map::new(), HashSet::new());
    for file in files {
        let (uid, kind) = (file.text("uid").unwrap_or(""), Kind::of(is_audio || file.is_truthy("isAudio")));
        let Some(media) = media_of(file, kind) else { continue };
        let from = paths::resolve(&media);
        if !from.starts_with(old) {
            log::warn(format!(
                "Left the file '{uid}' of a subscription where it is, which is outside the subscription's folder."
            ));
            continue;
        }
        let Some(to) = destination(&from, old, new) else { continue };
        changes.insert(uid.into(), json!({"path": to.to_string_lossy()}));
        let beside = sidecar::all(&media, kind).into_iter();
        let picture = file.filled("thumbnailPath").map(paths::resolve);
        for from in std::iter::once(from).chain(beside.map(paths::resolve)) {
            let Some(to) = destination(&from, old, new) else { continue };
            if picture.as_ref() == Some(&from) {
                changes[uid]["thumbnailPath"] = to.to_string_lossy().into();
            }
            if seen.insert(from.clone()) {
                moves.push(Move { from, to });
            }
        }
    }
    (moves, changes)
}

/// Moves a subscription's files to where they belong after a change. Says whether they are there.
pub async fn files(app: &App, before: &Value, after: &Value, owner: Option<&str>) -> Result<bool> {
    let [old, new] = [before, after].map(|state| paths::resolve(folders::places(app.config, state).downloads));
    if old == new {
        return Ok(true);
    }
    let files = app.db.find("files", &owned(app, Filter::by("sub_id", before.value("id")), owner)).await?;
    let is_audio = after.text("type") == Some("audio");
    let changes = tokio::task::block_in_place(|| {
        let (moves, changes) = plan(&files, is_audio, &old, &new);
        moves::make(&moves).map(|()| changes)
    });
    match changes {
        Ok(changes) if changes.is_empty() => Ok(true),
        Ok(changes) => app.db.update_by_key("files", "uid", changes).await.map(|()| true),
        Err(error) => {
            let name = before.text("name").unwrap_or("");
            log::error(format!("Could not move the files of subscription '{name}': {error}"));
            Ok(false)
        }
    }
}

/// Removes a folder and those above it, up to one that stays, as long as they are empty.
pub fn remove_empty(folder: &str, stop: &str) {
    let (mut folder, stop) = (paths::resolve(folder), paths::resolve(stop));
    // Only ever removes a folder that is empty, and fails on any other.
    while folder != stop && folder.starts_with(&stop) && fs::remove_dir(&folder).is_ok() {
        folder.pop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    fn write(path: &Path) -> String {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "x").unwrap();
        path.to_string_lossy().into_owned()
    }

    #[test]
    fn a_file_moves_with_what_is_beside_it() {
        let dir = TempDir::new();
        let (old, new) = (dir.path().join("Old"), dir.path().join("New"));
        let media = write(&old.join("2024/a.mp4"));
        let picture = write(&old.join("2024/a.jpg"));
        for name in ["2024/a.info.json", "2024/a.twitch_chat.json", "2024/other.txt"] {
            write(&old.join(name));
        }
        let outside = write(&dir.path().join("elsewhere/b.mp4"));
        let files = [
            json!({"uid": "a", "path": media, "thumbnailPath": picture}),
            json!({"uid": "b", "path": outside}),
            json!({"uid": "c", "path": old.join("gone.mp4").to_string_lossy()}),
        ];
        let (moves, changes) = plan(&files, false, &old, &new);
        assert_eq!((moves.len(), changes.len()), (4, 1));
        assert_eq!(changes["a"]["thumbnailPath"], *new.join("2024/a.jpg").to_string_lossy());
        moves::make(&moves).unwrap();
        assert!(new.join("2024/a.mp4").exists() && new.join("2024/a.twitch_chat.json").exists());
        assert!(old.join("2024/other.txt").exists() && !old.join("2024/a.mp4").exists());
        remove_empty(&old.join("2024").to_string_lossy(), &dir.path().to_string_lossy());
        assert!(old.exists());
    }

    #[test]
    fn a_folder_inside_the_old_one_keeps_what_it_has() {
        let to = |from: &str, old: &str, new: &str| {
            destination(Path::new(from), Path::new(old), Path::new(new)).map(|to| to.to_string_lossy().into_owned())
        };
        assert_eq!(to("/c/A/x.mp4", "/c", "/c/A"), None);
        assert_eq!(to("/c/x.mp4", "/c", "/c/A").as_deref(), Some("/c/A/x.mp4"));
        assert_eq!(to("/c/A/x.mp4", "/c/A", "/c").as_deref(), Some("/c/x.mp4"));
        assert_eq!(to("/d/x.mp4", "/c", "/c/A"), None);
    }
}
