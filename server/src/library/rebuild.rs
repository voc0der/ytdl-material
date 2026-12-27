//! Tasks that put right what the library says of its files: making the database again out of what
//! is on disk, and dropping the sound that cuts left behind.

use super::{files, import};
use crate::app::App;
use crate::auth::{accounts, tokens};
use crate::db::Filter;
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::log;
use crate::media::{Kind, cut_audio, paths, sidecar};
use crate::subscriptions::manage;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fs;
use std::path::Path;

fn folders_in(folder: &str) -> Vec<String> {
    let entries = fs::read_dir(folder).into_iter().flatten().flatten();
    let folders = entries.filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()));
    let mut names: Vec<String> = folders.map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
    names.sort_unstable();
    names.iter().map(|name| paths::join(folder, &[name])).collect()
}

/// The subscriptions that were written down below a folder, each once.
fn subscriptions_in(folder: &str) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut found = Vec::new();
    for kind in ["channels", "playlists"] {
        let kind = paths::join(folder, &[kind]);
        let own = folders_in(&kind).into_iter().chain(folders_in(&paths::join(&kind, &[".metadata"])));
        for file in own.map(|folder| paths::join(&folder, &[manage::BACKUP])).filter(|file| Path::new(file).exists()) {
            let read = fs::read_to_string(&file).map_err(Error::from).and_then(|text| Ok(js::parse(&text)?));
            match read {
                Ok(subscription) => {
                    if seen.insert(js::stringify(&subscription.value("id"))) {
                        found.push(subscription);
                    }
                }
                Err(error) => log::warn(format!("Could not read the subscription in {file}: {error}")),
            }
        }
    }
    found
}

async fn restore_subscriptions(app: &App, folder: &str, owner: Option<&str>) -> Result<()> {
    for subscription in subscriptions_in(folder) {
        let name = subscription.text("name").unwrap_or("").to_string();
        match manage::restore(app, subscription, owner).await {
            Ok(true) => log::info(format!("Regenerated subscription {name}")),
            Ok(false) => {}
            Err(error) => log::warn(format!("Could not restore subscription '{name}': {error}")),
        }
    }
    Ok(())
}

/// Makes an account again that only its folder is left of. Its password is gone, and one that
/// everybody can guess would leave it open.
async fn restore_account(app: &App, uid: &str, folder: &str) -> Result<()> {
    let has_media = ["audio", "video", "subscriptions"].iter().any(|name| Path::new(folder).join(name).is_dir());
    if !has_media || app.db.get("users", &Filter::by("uid", uid)).await?.is_some() {
        return Ok(());
    }
    if uid == "admin" {
        // Whoever sets the server up makes this one, with a password of their own.
        log::warn("There are files of the account 'admin', which is missing. Make it, and run this again.");
        return Ok(());
    }
    if accounts::register(app, &uid.into(), uid, &tokens::random_text()).await?.is_some() {
        log::warn(format!(
            "Regenerated user {uid} with a random password. Set a new one in the settings, under Users."
        ));
    }
    Ok(())
}

/// Adds the accounts, subscriptions and files that are on disk and not in the database.
pub async fn run(app: &App) -> Result<()> {
    app.db.backup().await?;
    restore_subscriptions(app, &app.config.text("ytdl_subscriptions_base_path"), None).await?;
    for folder in folders_in(&app.config.text("ytdl_users_base_path")) {
        let uid = folder.rsplit('/').next().unwrap_or("").to_string();
        restore_account(app, &uid, &folder).await?;
        restore_subscriptions(app, &paths::join(&folder, &["subscriptions"]), Some(&uid)).await?;
    }
    log::info("Importing unregistered files");
    import::unregistered(app).await?;
    Ok(())
}

/// Puts the sound back in sync in the videos that SponsorBlock ranges were cut out of.
pub async fn resync_cut_audio(app: &App) -> Result<()> {
    let (mut checked, mut fixed, mut failed) = (0, 0, 0);
    for file in app.db.find("files", &Filter::by("isAudio", false)).await? {
        let (uid, owner) = (file.text("uid").unwrap_or(""), file.filled("user_uid"));
        let Some(path) = file.filled("path").filter(|path| cut_audio::can_rewrite(path)) else { continue };
        if !paths::is_servable(app.config, path, owner) {
            continue;
        }
        let info = tokio::task::block_in_place(|| sidecar::readable_info(path, Kind::Video));
        if info.list("sponsorblock_chapters").is_empty() {
            continue;
        }
        checked += 1;
        let resynced = match cut_audio::resync(path).await {
            Ok(0) => continue,
            Ok(_) => files::update(app, uid, json!({"size": fs::metadata(path)?.len()}), None).await,
            Err(error) => Err(error),
        };
        match resynced {
            Ok(_) => fixed += 1,
            Err(error) => {
                failed += 1;
                log::warn(format!("Could not put the audio of '{path}' back in sync: {error}"));
            }
        }
    }
    log::info(format!("Put the audio back in sync in {fixed} of the {checked} videos with SponsorBlock segments."));
    match failed {
        0 => Ok(()),
        _ => Err(Error::new(format!("{failed} file(s) could not be fixed. See the server log for details."))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    #[test]
    fn finds_each_subscription_once() {
        let dir = TempDir::new();
        let write = |folder: &str, text: &str| {
            let folder = dir.path().join(folder);
            fs::create_dir_all(&folder).unwrap();
            fs::write(folder.join(manage::BACKUP), text).unwrap();
        };
        write("channels/B", r#"{"id": "b"}"#);
        write("channels/.metadata/A", r#"{"id": "a"}"#);
        write("channels/B again", r#"{"id": "b", "name": "later"}"#);
        write("channels/damaged", r#"{"id": "#);
        write("playlists/P", r#"{"id": "p"}"#);
        write("elsewhere/E", r#"{"id": "e"}"#);
        fs::create_dir_all(dir.path().join("channels/empty")).unwrap();
        let found = subscriptions_in(&dir.path().to_string_lossy());
        assert_eq!(Value::from(found), json!([{"id": "b"}, {"id": "a"}, {"id": "p"}]));
    }
}
