//! The folders downloads are put in, and whose they are.

use crate::app::App;
use crate::config::Config;
use crate::db::Filter;
use crate::error::Result;
use crate::js::{self, Fields};
use crate::media::Kind;
use crate::media::paths;
use serde_json::Value;

pub struct Folder {
    pub path: String,
    pub kind: Kind,
    pub owner: Option<String>,
    pub subscription: Option<String>,
    /// Where lists of what was downloaded were kept before they moved into the database.
    pub archive: String,
}

/// A name as part of a path: nothing in it that the settings rule out, or that leads elsewhere.
pub fn path_segment(config: &Config, name: &str, fallback: &str) -> String {
    let replacement: String = config
        .text("ytdl_invalid_filename_replacement")
        .chars()
        .filter(|char| !['\\', '/', '\0'].contains(char))
        .collect();
    let mut invalid = String::from("\\/\0");
    if config.is_on("ytdl_replace_invalid_filename_chars") {
        let configured = config.get("ytdl_invalid_filename_chars");
        invalid.push_str(configured.as_str().filter(|chars| !chars.is_empty()).unwrap_or("\\/:*?\"<>|"));
    }
    let mut segment = js::trim(name).to_string();
    for char in invalid.chars() {
        // Not replaced again by a later character: each is only looked for once.
        if replacement.contains(char) {
            continue;
        }
        segment = segment.replace(char, &replacement);
    }
    let segment = segment.split(char::is_whitespace).filter(|word| !word.is_empty()).collect::<Vec<_>>().join(" ");
    if matches!(segment.as_str(), "" | "." | "..") { fallback.into() } else { segment }
}

/// Where things of a subscription are kept.
pub struct Places {
    /// The folder of all channels, or of all playlists.
    pub kind: String,
    pub downloads: String,
    /// For what is written about it, which has a folder of its own when its downloads do not.
    pub metadata: String,
    /// Where lists of what was downloaded were kept before they moved into the database.
    pub archive: String,
}

pub fn has_own_folder(subscription: &Value) -> bool {
    subscription.field("use_subfolder") != Some(&Value::Bool(false))
}

pub fn places(config: &Config, subscription: &Value) -> Places {
    let base = match subscription.filled("user_uid") {
        Some(owner) => paths::join(&config.text("ytdl_users_base_path"), &[owner, "subscriptions"]),
        None => config.text("ytdl_subscriptions_base_path"),
    };
    let fallback = subscription.filled("id").unwrap_or("subscription");
    let name = path_segment(config, subscription.text("name").unwrap_or(""), fallback);
    let kind = paths::join(&base, &[if subscription.is_truthy("isPlaylist") { "playlists" } else { "channels" }]);
    let own = paths::join(&kind, &[&name]);
    let archive = paths::join(&base, &["archives", &name]);
    if has_own_folder(subscription) {
        Places { kind, downloads: own.clone(), metadata: own, archive }
    } else {
        Places { downloads: kind.clone(), metadata: paths::join(&kind, &[".metadata", &name]), kind, archive }
    }
}

fn of_subscription(config: &Config, subscription: &Value) -> Folder {
    let places = places(config, subscription);
    Folder {
        path: places.downloads,
        kind: Kind::named(subscription.text("type").unwrap_or("")),
        owner: subscription.filled("user_uid").map(String::from),
        subscription: subscription.text("id").map(String::from),
        archive: places.archive,
    }
}

/// The folders of single-user mode, which belong to nobody.
pub fn shared(config: &Config) -> Vec<Folder> {
    let folder = |kind: Kind, setting| Folder {
        path: config.text(setting),
        kind,
        owner: None,
        subscription: None,
        archive: "appdata/archives".into(),
    };
    vec![folder(Kind::Audio, "ytdl_audio_folder_path"), folder(Kind::Video, "ytdl_video_folder_path")]
}

/// Every folder downloads go to, as the settings and accounts are now.
pub async fn all(app: &App) -> Result<Vec<Folder>> {
    let config = app.config;
    let mut folders = Vec::new();
    if config.multi_user() {
        let users = config.text("ytdl_users_base_path");
        for user in app.db.find("users", &Filter::all()).await? {
            let Some(uid) = user.filled("uid") else { continue };
            for kind in [Kind::Audio, Kind::Video] {
                folders.push(Folder {
                    path: paths::join(&users, &[uid, kind.name()]),
                    kind,
                    owner: Some(uid.into()),
                    subscription: None,
                    archive: paths::join(&users, &[uid, kind.name(), "archives"]),
                });
            }
        }
    } else {
        folders = shared(config);
    }
    if config.is_on("ytdl_allow_subscriptions") {
        let subscriptions = app.db.find("subscriptions", &Filter::all()).await?;
        // One without a name was never read, and has nowhere to put anything.
        let named = subscriptions.iter().filter(|subscription| subscription.is_truthy("name"));
        folders.extend(named.map(|subscription| of_subscription(config, subscription)));
    }
    Ok(folders)
}

/// The folders to look for files in: each once for each kind of file.
pub fn distinct(folders: Vec<Folder>) -> Vec<Folder> {
    let mut seen = std::collections::HashSet::new();
    let is_new =
        |folder: &Folder| !folder.path.is_empty() && seen.insert((paths::comparable(&folder.path), folder.kind.name()));
    let mut is_new = is_new;
    folders.into_iter().filter(|folder| is_new(folder)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;
    use serde_json::json;

    #[test]
    fn a_subscription_name_stays_one_folder() {
        let dir = TempDir::new();
        let file = dir.path().join("config.json");
        std::fs::write(&file, "{}").unwrap();
        let config = Config::at(&file);
        config.set_all(vec![
            ("ytdl_users_base_path".into(), "/users/".into()),
            ("ytdl_subscriptions_base_path".into(), "/subs/".into()),
            ("ytdl_replace_invalid_filename_chars".into(), true.into()),
        ]);
        let folder = |subscription: Value| of_subscription(&config, &subscription).path;
        assert_eq!(folder(json!({"id": "1", "name": " A/B:\t C "})), "/subs/channels/A_B_ C");
        assert_eq!(folder(json!({"id": "1", "name": "..", "isPlaylist": true})), "/subs/playlists/1");
        let flat = json!({"id": "1", "name": "A", "user_uid": "ann", "use_subfolder": false});
        assert_eq!(folder(flat.clone()), "/users/ann/subscriptions/channels");
        assert_eq!(places(&config, &flat).metadata, "/users/ann/subscriptions/channels/.metadata/A");
    }
}
