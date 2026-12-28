//! What the services that are told of downloads are sent.

use crate::harness::{App, each, list, sorted};
use crate::service::{Asked, Service};
use crate::site::{self, watch};
use serde_json::{Value, json};

struct Receiver {
    app: App,
    service: Service,
}

impl Receiver {
    /// Starts with settings whose `{}` is the address of the service, which gives this answer.
    fn start(status: u16, settings: &[(&str, &str)]) -> Self {
        let service = Service::start(move |_| (status, None, b"{}".to_vec()));
        let settings: Vec<_> =
            settings.iter().map(|(name, value)| (*name, value.replace("{}", &service.url))).collect();
        let settings: Vec<_> = settings.iter().map(|(name, value)| (*name, value.as_str())).collect();
        let app = App::prepared(&settings, |root| {
            site::install(root);
            let videos = json!({
                "one": {"info": {"thumbnail": "https://example.com/one.jpg"}},
                "gone": {"lookup_error": "This video has been removed"},
            });
            site::set(root, videos, json!({}));
        });
        Self { app, service }
    }

    /// Downloads something, and waits for this many requests.
    fn after(&self, id: &str, count: usize) -> Vec<Asked> {
        self.app.post("/api/downloadFile").json(json!({"url": watch(id)})).expect(200);
        self.app.wait("the services are told", || self.service.asked().len() >= count);
        let mut asked = self.service.asked();
        asked.sort_by(|left, right| left.path.cmp(&right.path));
        asked
    }

    fn file(&self) -> Value {
        self.app.database()["files"][0].clone()
    }
}

fn body(asked: &Asked) -> Value {
    serde_json::from_str(&asked.body).unwrap_or_else(|error| panic!("{error}: {}", asked.body))
}

#[test]
fn every_service_is_told_of_a_download() {
    let receiver = Receiver::start(
        200,
        &[
            ("ytdl_url", "https://media.example.org"),
            ("ytdl_use_ntfy_API", "true"),
            ("ytdl_ntfy_topic_url", "{}/a-topic"),
            ("ytdl_use_gotify_API", "true"),
            ("ytdl_gotify_server_url", "{}/b-gotify/"),
            ("ytdl_gotify_app_token", "a-token"),
            ("ytdl_slack_webhook_url", "{}/c-slack"),
            ("ytdl_webhook_url", "{}/d-webhook"),
        ],
    );
    let asked = receiver.after("one", 4);
    let [ntfy, gotify, slack, webhook] = asked.as_slice() else { panic!("{asked:?}") };
    let text = format!("Video one\nOriginal URL: {}", watch("one"));
    let picture = "https://example.com/one.jpg";
    let page = webhook_page(webhook);
    assert!(page.starts_with("https://media.example.org") && page.ends_with(receiver.file()["uid"].as_str().unwrap()));

    assert_eq!((ntfy.path.as_str(), &ntfy.body), ("/a-topic", &text));
    let headers = ["title", "tags", "click", "attach"].map(|name| ntfy.headers[name].as_str());
    assert_eq!(headers, ["Download complete", "download_complete", &page, picture]);

    assert_eq!((gotify.path.as_str(), gotify.headers["x-gotify-key"].as_str()), ("/b-gotify/message", "a-token"));
    let sent = body(gotify);
    let shown = &sent["extras"]["client::notification"];
    assert_eq!((&sent["title"], &sent["message"]), (&json!("Download complete"), &json!(text)));
    assert_eq!((&shown["click"]["url"], &shown["bigImageUrl"]), (&json!(page), &json!(picture)));

    let blocks = body(slack)["blocks"].take();
    assert_eq!(each(&blocks, "type"), ["section", "section", "image", "section", "context"]);
    assert_eq!(blocks[1]["text"]["text"], text);

    let expected = json!({"title": "Download complete", "body": text, "type": "download_complete", "url": page,
        "thumbnail": picture});
    assert_eq!(body(webhook), expected);

    // The bell in the toolbar has it too.
    let notifications = receiver.app.post("/api/getNotifications").json(json!({})).ok();
    let [notification] = list(&notifications["notifications"]).as_slice() else { panic!("{notifications}") };
    assert_eq!((&notification["type"], &notification["read"]), (&json!("download_complete"), &json!(false)));
}

fn webhook_page(asked: &Asked) -> String {
    crate::harness::text(&body(asked)["url"])
}

#[test]
fn a_webhook_is_sent_what_the_templates_say() {
    let receiver = Receiver::start(
        200,
        &[
            ("ytdl_webhook_url", "{}/notify/key?tag=ops"),
            ("ytdl_use_custom_webhook_template", "true"),
            ("ytdl_custom_webhook_title_template", "{{event_type}}: {{ video_original_url }}"),
            ("ytdl_custom_webhook_body_template", "**{{error_type}}** {{data.download_url}} {{nothing}}"),
        ],
    );
    let [asked] = receiver.after("gone", 1).try_into().unwrap();
    let sent = body(&asked);
    let known = ["title", "body", "type", "event_type", "format", "tag"].map(|name| sent[name].as_str().unwrap());
    let (title, text) =
        (format!("download_error: {}", watch("gone")), format!("**info_retrieve_failed** {} ", watch("gone")));
    assert_eq!(known, [title.as_str(), &text, "failure", "download_error", "markdown", "ops"]);
}

#[test]
fn only_the_kinds_that_are_wanted_are_told_of() {
    let receiver = Receiver::start(
        200,
        &[
            ("ytdl_webhook_url", "{}/hook"),
            ("ytdl_enable_all_notifications", "false"),
            ("ytdl_allowed_notification_types", "[\"download_error\"]"),
        ],
    );
    receiver.app.post("/api/downloadFile").json(json!({"url": watch("one")})).expect(200);
    receiver.app.wait("the video is there", || !receiver.app.database()["files"][0].is_null());
    let [asked] = receiver.after("gone", 1).try_into().unwrap();
    assert_eq!(body(&asked)["type"], "download_error");
}

#[test]
fn a_service_that_fails_is_only_logged() {
    let receiver = Receiver::start(
        500,
        &[
            ("ytdl_webhook_url", "{}/hook"),
            ("ytdl_slack_webhook_url", "{}/slack"),
            ("ytdl_discord_webhook_url", "https://discord.example/nothing"),
            // These two are only reached over HTTPS, which the proxy of the tests refuses.
            ("ytdl_use_telegram_API", "true"),
            ("ytdl_telegram_bot_token", "a-token"),
            ("ytdl_telegram_chat_id", "1"),
        ],
    );
    receiver.after("one", 2);
    let failures = |output: &str| {
        let lines = output.lines().filter_map(|line| line.split_once("Failed to send the ").map(|(_, rest)| rest));
        sorted(lines.map(str::to_owned).collect())
    };
    let expected = [
        "Discord notification: its address is not that of a webhook",
        "Slack notification: HTTP 500",
        "webhook notification: HTTP 500",
    ];
    receiver.app.wait("the failures are logged", || failures(&receiver.app.output()) == expected);
    receiver.app.wait("Telegram is given up on", || receiver.app.output().contains("Telegram API sendMessage failed"));
    assert!(!receiver.app.output().contains("a-token"), "{}", receiver.app.output());
    assert_eq!(receiver.file()["title"], "Video one");
}
