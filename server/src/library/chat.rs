//! The chat of a Twitch stream, kept beside its recording.

use crate::app::App;
use crate::config::Config;
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::log;
use crate::media::{Kind, paths, sidecar};
use serde_json::{Map, Value};
use std::io;
use std::path::Path;
use std::process::Stdio;
use tokio::process::Command;

const PROGRAM: &str = "TwitchDownloaderCLI";

/// The recording a request means, as it names it.
pub struct Recording<'a> {
    /// Its file name without the extension.
    pub id: &'a str,
    pub kind: Option<&'a str>,
    /// The name of the subscription it is of, and whether that is of a playlist.
    pub subscription: Option<(&'a str, bool)>,
    pub owner: Option<&'a str>,
}

impl Recording<'_> {
    /// Where its chat is kept, or None when that is nowhere it could be.
    fn chat(&self, config: &Config) -> Option<String> {
        let users = config.text("ytdl_users_base_path");
        let kind = self.kind.filter(|kind| ["audio", "video"].contains(kind));
        let (base, folder) = match (self.subscription, self.owner) {
            (Some((name, is_playlist)), owner) => {
                let subscriptions = match owner {
                    Some(owner) => paths::join(&users, &[owner, "subscriptions"]),
                    None => config.text("ytdl_subscriptions_base_path"),
                };
                let base = paths::join(&subscriptions, &[if is_playlist { "playlists" } else { "channels" }]);
                let folder = paths::join(&base, &[name]);
                (base, folder)
            }
            (None, Some(owner)) => {
                let folder = paths::join(&users, &[owner, kind?]);
                (folder.clone(), folder)
            }
            (None, None) => {
                let folder = config.text(&format!("ytdl_{}_folder_path", kind?));
                (folder.clone(), folder)
            }
        };
        let path = paths::join(&folder, &[&format!("{}.twitch_chat.json", self.id)]);
        // As it is written, and with links followed.
        let is_inside = paths::resolve(&path).starts_with(paths::resolve(&base))
            && paths::real(&path).starts_with(paths::real(&base));
        if !is_inside {
            log::error(format!("Refusing a chat outside its folder, for the file {}.", log::quote(self.id)));
        }
        is_inside.then_some(path)
    }
}

/// The chat that is kept of a recording, if one is.
pub fn read(config: &Config, recording: &Recording) -> Result<Option<Value>> {
    let Some(path) = recording.chat(config) else { return Ok(None) };
    match std::fs::read_to_string(&path) {
        Ok(text) => Ok(Some(js::parse(&text)?)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// Downloads the chat of a video and keeps it beside its recording.
pub async fn retrieve(app: &App, video: &str, recording: &Recording<'_>) -> Result<Option<Value>> {
    let Some(path) = recording.chat(app.config) else { return Ok(None) };
    let chat = download(video).await?;
    if let Some(chat) = &chat {
        std::fs::write(path, js::stringify(chat) + "\n")?;
    }
    Ok(chat)
}

/// The id of the video a link is of, if it is one with a chat.
fn video_of(url: &str) -> Option<&str> {
    let (_, rest) = url.split_once("twitch.tv/videos/")?;
    let id = rest.split(['?', '#', '/']).next()?;
    (!id.is_empty()).then_some(id)
}

/// Has the chat of a new download retrieved, if that is turned on. The download does not wait
/// for it.
pub fn follow(app: &App, url: &str, file: &Value) {
    let Some(video) = video_of(url).filter(|_| app.config.is_on("ytdl_twitch_auto_download_chat")) else { return };
    let Some(path) = file.filled("path").filter(|_| Kind::of(file.is_truthy("isAudio")) == Kind::Video) else { return };
    let (video, path) = (video.to_string(), path.to_string());
    tokio::spawn(async move {
        let kept = match download(&video).await {
            // It takes a while, in which the recording can have been deleted.
            Ok(Some(chat)) if Path::new(&path).exists() => {
                std::fs::write(sidecar::chat_path(&path), js::stringify(&chat) + "\n").map_err(Error::from)
            }
            Ok(_) => Ok(()),
            Err(error) => Err(error),
        };
        if let Err(error) = kept {
            log::error(format!("Could not download the Twitch chat of VOD {video}: {error}"));
        }
    });
}

async fn download(video: &str) -> Result<Option<Value>> {
    // It becomes an argument of a program.
    if video.is_empty() || !video.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit()) {
        log::error("VOD ID must be purely alphanumeric. Twitch chat download failed!");
        return Ok(None);
    }
    // Of its own, as two can ask for the same chat at once.
    let written = format!("appdata/twitch-chat-{}.json", js::uuid());
    let arguments = ["chatdownload", "-u", video, "-o", &written];
    let mut command = Command::new(PROGRAM);
    command.args(arguments).stdin(Stdio::null()).stdout(Stdio::null()).kill_on_drop(true);
    let run = command.output().await;
    let text = std::fs::read_to_string(&written);
    let _ = std::fs::remove_file(&written);
    match run {
        Ok(run) if run.status.success() => {}
        Ok(run) => {
            log::error(format!("Failed to download twitch comments for {video}"));
            log::error(String::from_utf8_lossy(&run.stderr).trim());
            return Ok(None);
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            log::error(format!(
                "{PROGRAM} does not exist. Twitch chat download failed! Get it here: \
                 https://github.com/lay295/TwitchDownloader"
            ));
            return Ok(None);
        }
        Err(error) => return Err(Error::from(error).context(format!("{PROGRAM} could not be started"))),
    }
    let chat = js::parse(&text?)?;
    let comments = chat.field("comments").and_then(Value::as_array);
    let comments = comments.ok_or_else(|| Error::new(format!("{PROGRAM} wrote no list of comments")))?;
    Ok(Some(comments.iter().map(message).collect()))
}

/// Hours do not become days.
fn timestamp(seconds: f64) -> String {
    let seconds = seconds.max(0.0) as u64;
    format!("{:02}:{:02}:{:02}", seconds / 3600, seconds / 60 % 60, seconds % 60)
}

fn message(comment: &Value) -> Value {
    let offset = comment.field("content_offset_seconds");
    let of = |path| js::get_path(comment, path).cloned();
    let fields = [
        ("timestamp", offset.cloned()),
        ("timestamp_str", Some(timestamp(js::numeric(offset).unwrap_or(0.0)).into())),
        ("name", of("commenter.name")),
        ("message", of("message.body")),
        ("user_color", of("message.user_color")),
    ];
    Value::Object(
        fields.into_iter().filter_map(|(name, value)| Some((name.to_string(), value?))).collect::<Map<_, _>>(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;
    use serde_json::json;

    #[test]
    fn a_chat_is_only_looked_for_beside_recordings() {
        let dir = TempDir::new();
        std::fs::write(dir.path().join("config.json"), "{}").unwrap();
        let config = Config::at(dir.path().join("config.json"));
        let folder = |name: &str| dir.path().join(name).to_string_lossy().into_owned();
        config.set_all(vec![
            ("ytdl_video_folder_path".into(), folder("video").into()),
            ("ytdl_users_base_path".into(), folder("users").into()),
            ("ytdl_subscriptions_base_path".into(), folder("subs").into()),
        ]);
        let chat = |id, kind, subscription, owner| {
            let recording = Recording { id, kind, subscription, owner };
            recording.chat(&config).map(|path| path.replace(&folder(""), ""))
        };
        let video = Some("video");
        assert_eq!(chat("a", video, None, None).as_deref(), Some("video/a.twitch_chat.json"));
        assert_eq!(chat("a", video, None, Some("ann")).as_deref(), Some("users/ann/video/a.twitch_chat.json"));
        assert_eq!(chat("a", None, Some(("S", false)), None).as_deref(), Some("subs/channels/S/a.twitch_chat.json"));
        assert_eq!(
            chat("a", None, Some(("S", true)), Some("ann")).as_deref(),
            Some("users/ann/subscriptions/playlists/S/a.twitch_chat.json")
        );
        assert_eq!(chat("a", Some("../users"), None, None), None);
        assert_eq!(chat("../../b/video/a", video, None, Some("ann")), None);
        assert_eq!(chat("a", None, Some(("../../x", false)), None), None);
    }

    #[test]
    fn reads_what_the_downloader_writes() {
        let comment = json!({
            "content_offset_seconds": 90061,
            "commenter": {"name": "someone"},
            "message": {"body": "hi", "user_color": null},
        });
        let expected =
            r#"{"timestamp":90061,"timestamp_str":"25:01:01","name":"someone","message":"hi","user_color":null}"#;
        assert_eq!(js::stringify(&message(&comment)), expected);
        assert_eq!(video_of("https://www.twitch.tv/videos/12a?t=1h"), Some("12a"));
        assert_eq!(video_of("https://www.twitch.tv/videos/12/"), Some("12"));
        assert_eq!(video_of("https://www.twitch.tv/videos/"), None);
        assert_eq!(video_of("https://www.twitch.tv/someone"), None);
    }
}
