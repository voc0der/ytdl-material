//! Notices for the bell in the toolbar, and for the services that are to have them too.

mod services;
mod telegram;
mod webhook;

use crate::app::App;
use crate::db::Filter;
use crate::error::Result;
use crate::js::{self, Fields};
use crate::log;
use serde_json::{Map, Value, json};
pub use telegram::{send as send_to_telegram, start};
use tokio::sync::{Mutex, Notify};

/// What the services need kept between one notice and the next.
#[derive(Default)]
pub struct Outgoing {
    /// Told when Telegram has to hear where to send messages to.
    telegram: Notify,
    /// Held while a message goes to Discord, which only takes so many at a time.
    discord: Mutex<()>,
}

impl Outgoing {
    pub fn on_change(&self, key: &str) {
        if ["ytdl_use_telegram_API", "ytdl_telegram_bot_token", "ytdl_telegram_webhook_proxy"].contains(&key) {
            self.telegram.notify_one();
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    TaskFinished,
    DownloadComplete,
    DownloadFailed,
}

impl Kind {
    const fn name(self) -> &'static str {
        match self {
            Self::TaskFinished => "task_finished",
            Self::DownloadComplete => "download_complete",
            Self::DownloadFailed => "download_error",
        }
    }

    const fn title(self) -> &'static str {
        match self {
            Self::TaskFinished => "Task finished",
            Self::DownloadComplete => "Download complete",
            Self::DownloadFailed => "Download error",
        }
    }

    const fn actions(self) -> &'static [&'static str] {
        match self {
            Self::TaskFinished => &["view_tasks"],
            Self::DownloadComplete => &["play"],
            Self::DownloadFailed => &["view_download_error", "retry_download"],
        }
    }

    /// Where in the app it is about.
    fn page(self, data: &Value, base: &str) -> String {
        match self {
            Self::TaskFinished => format!("{base}/tasks"),
            Self::DownloadComplete => format!("{base}/?uid={}", shown(data, "file_uid")),
            Self::DownloadFailed => format!("{base}/downloads"),
        }
    }

    /// The text of the notice, which links to this page of the app, or to where the media came from.
    fn body(self, data: &Value, page: Option<&str>) -> String {
        let link = |source: &str| match page {
            Some(page) => format!("URL: {page}"),
            None => format!("Original URL: {}", shown(data, source)),
        };
        match self {
            Self::TaskFinished => shown(data, "task_title"),
            Self::DownloadComplete => format!("{}\n{}", shown(data, "file_title"), link("original_url")),
            Self::DownloadFailed => format!(
                "Error: {}\nError code: {}\n\n{}",
                shown(data, "download_error_message"),
                shown(data, "download_error_type"),
                link("download_url")
            ),
        }
    }
}

fn shown(data: &Value, name: &str) -> String {
    data.field(name).map_or_else(|| "undefined".into(), js::to_text)
}

/// A notice as a service is told of it.
#[derive(Clone)]
pub struct Message {
    /// What it is about, as in the settings.
    kind: &'static str,
    title: String,
    body: String,
    url: String,
    /// None when what was downloaded has none.
    thumbnail: Option<Value>,
    has_failed: bool,
}

impl Message {
    /// Something to tell that is no notice.
    pub fn new(title: &str, body: &str, url: &str) -> Self {
        let (title, body, url) = (title.into(), body.into(), url.into());
        Self { kind: "", title, body, url, thumbnail: None, has_failed: false }
    }

    fn of(kind: Kind, data: &Value, base: &str) -> Self {
        Self {
            kind: kind.name(),
            title: kind.title().into(),
            body: kind.body(data, None),
            url: kind.page(data, base),
            thumbnail: if kind == Kind::DownloadComplete {
                data.field("file_thumbnail").cloned()
            } else {
                Some(Value::Null)
            },
            has_failed: kind == Kind::DownloadFailed,
        }
    }

    fn picture(&self) -> Option<&str> {
        self.thumbnail.as_ref()?.as_str().filter(|address| !address.is_empty())
    }
}

/// Whether the setting names this kind. It is a list in the settings, and text when it comes from
/// the environment.
fn is_allowed(allowed: &Value, kind: Kind) -> bool {
    match allowed {
        Value::Array(kinds) => kinds.contains(&kind.name().into()),
        Value::String(kinds) => kinds.contains(kind.name()),
        _ => false,
    }
}

fn is_enabled(app: &App, kind: Kind) -> bool {
    let config = app.config;
    config.is_on("ytdl_enable_notifications")
        && (config.is_on("ytdl_enable_all_notifications")
            || is_allowed(&config.get("ytdl_allowed_notification_types"), kind))
}

async fn send(app: &'static App, kind: Kind, data: Value, owner: Option<&str>) -> Result<()> {
    let notification = json!({
        "type": kind.name(),
        "actions": kind.actions(),
        "data": data,
        "user_uid": owner,
        "uid": js::uuid(),
        "read": false,
        "timestamp": js::now_seconds(),
    });
    services::send(app, kind, &notification);
    app.db.insert("notifications", notification).await
}

pub async fn task_finished(app: &'static App, task: &Value) -> Result<()> {
    if !is_enabled(app, Kind::TaskFinished) {
        return Ok(());
    }
    let key = task.value("key");
    app.db.remove("notifications", &Filter::by("data.task_key", key.clone())).await?;
    let data = json!({"task_key": key, "task_title": task.value("title"), "confirmed": false});
    // A task runs for the server, and in multi-user mode its administrator is told.
    send(app, Kind::TaskFinished, data, app.config.multi_user().then_some("admin")).await
}

/// Fields of a record under other names, leaving out those it does not have.
fn renamed(record: &Value, names: &[(&str, &str)]) -> Map<String, Value> {
    names.iter().filter_map(|(new, name)| Some((new.to_string(), record.field(name)?.clone()))).collect()
}

/// Tells whose download it was that a file is there. That this fails is only logged, as the file
/// is there all the same.
pub async fn download_complete(app: &'static App, file: &Value, owner: Option<&str>) {
    if !is_enabled(app, Kind::DownloadComplete) {
        return;
    }
    let names =
        [("file_uid", "uid"), ("file_title", "title"), ("file_thumbnail", "thumbnailURL"), ("original_url", "url")];
    let sent = send(app, Kind::DownloadComplete, renamed(file, &names).into(), owner).await;
    sent.unwrap_or_else(|error| log::error(format!("Could not send the notification of a finished download: {error}")));
}

pub async fn download_failed(app: &'static App, download: &Value, message: &str, kind: Option<&str>) {
    if !is_enabled(app, Kind::DownloadFailed) {
        return;
    }
    let mut data = renamed(download, &[("download_uid", "uid"), ("download_url", "url")]);
    data.insert("download_error_message".into(), message.into());
    data.insert("download_error_type".into(), kind.into());
    let sent = send(app, Kind::DownloadFailed, data.into(), download.text("user_uid")).await;
    sent.unwrap_or_else(|error| log::error(format!("Could not send the notification of a failed download: {error}")));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_notice_says_what_happened_and_where() {
        let file = json!({"file_uid": "f", "file_title": "A clip", "original_url": "https://a.example/1"});
        let message = Message::of(Kind::DownloadComplete, &file, "https://media.example:17442");
        assert_eq!((message.title.as_str(), message.kind), ("Download complete", "download_complete"));
        assert_eq!(message.body, "A clip\nOriginal URL: https://a.example/1");
        assert_eq!(message.url, "https://media.example:17442/?uid=f");
        assert!(message.thumbnail.is_none() && message.picture().is_none());

        let failed = json!({"download_url": "https://a.example/1", "download_error_message": "Gone",
            "download_error_type": null});
        assert_eq!(
            Kind::DownloadFailed.body(&failed, Some("https://b.example/downloads")),
            "Error: Gone\nError code: null\n\nURL: https://b.example/downloads"
        );
    }

    #[test]
    fn the_wanted_kinds_are_a_list_or_text() {
        for allowed in [json!(["download_error"]), json!("[\"download_error\"]"), json!("task_finished,download_error")]
        {
            assert!(is_allowed(&allowed, Kind::DownloadFailed), "{allowed}");
            assert!(!is_allowed(&allowed, Kind::DownloadComplete), "{allowed}");
        }
        for allowed in [json!([]), json!(""), Value::Null] {
            assert!(!is_allowed(&allowed, Kind::DownloadFailed), "{allowed}");
        }
    }
}
