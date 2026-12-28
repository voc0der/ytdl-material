//! What the services that are told of downloads are sent.

use crate::harness::{App, Folder, each, list, sorted};
use crate::service::{Asked, Authority, Reply, Service, json as answered};
use crate::site::{self, watch};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::Mutex;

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
        Self::with(service, &settings)
    }

    /// The same for a service that is somewhere on the internet, and is reached as a proxy. It gives
    /// these answers one after the other, and the last of them from then on.
    fn at(host: &str, answers: Vec<Reply>, settings: &[(&str, &str)]) -> Self {
        let authority = Authority::new();
        let answers = Mutex::new(VecDeque::from(answers));
        let service = Service::secure(&authority, &[host], move |_| {
            let mut answers = answers.lock().unwrap();
            if answers.len() > 1 { answers.pop_front().unwrap() } else { answers[0].clone() }
        });
        let certificates = Folder::new();
        let certificate = certificates.write("authority.pem", &authority.pem);
        let proxy = service.proxy();
        let own = [("HTTPS_PROXY", proxy.as_str()), ("NODE_EXTRA_CA_CERTS", certificate.to_str().unwrap())];
        Self::with(service, &[&own, settings].concat())
    }

    fn with(service: Service, settings: &[(&str, &str)]) -> Self {
        let app = App::prepared(settings, |root| {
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
    // A task that is confirmed is a kind of its own.
    receiver.app.post("/api/runTask").json(json!({"task_key": "backup_local_db"})).expect(200);
    let [asked] = receiver.after("gone", 1).try_into().unwrap();
    assert_eq!(body(&asked)["type"], "download_error");

    let receiver = Receiver::start(
        200,
        &[
            ("ytdl_webhook_url", "{}/hook"),
            ("ytdl_enable_all_notifications", "false"),
            ("ytdl_allowed_notification_types", "[\"download_complete\"]"),
            ("ytdl_use_custom_webhook_template", "true"),
            ("ytdl_custom_webhook_body_template", "{{video_original_url}}"),
        ],
    );
    receiver.app.post("/api/downloadFile").json(json!({"url": watch("gone")})).expect(200);
    receiver.app.logged("This video has been removed");
    let [asked] = receiver.after("one", 1).try_into().unwrap();
    assert_eq!(body(&asked)["body"], watch("one"));
}

#[test]
fn a_notice_without_a_picture_is_sent_without_one() {
    let receiver = Receiver::start(
        200,
        &[
            ("ytdl_use_ntfy_API", "true"),
            ("ytdl_ntfy_topic_url", "{}/a-topic"),
            ("ytdl_use_gotify_API", "true"),
            ("ytdl_gotify_server_url", "{}/b-gotify"),
            ("ytdl_gotify_app_token", "a-token"),
            ("ytdl_slack_webhook_url", "{}/c-slack"),
            ("ytdl_webhook_url", "nowhere"),
        ],
    );
    let [ntfy, gotify, slack] = receiver.after("gone", 3).try_into().unwrap();
    assert_eq!((ntfy.headers["title"].as_str(), ntfy.headers.get("attach")), ("Download error", None));
    assert_eq!(body(&gotify)["extras"]["client::notification"]["bigImageUrl"], Value::Null);
    assert_eq!(each(&body(&slack)["blocks"], "type"), ["section", "section", "section", "context"]);
    receiver.app.logged("Failed to send the webhook notification: its address is not a web address");
}

const DISCORD: (&str, &str) = ("ytdl_discord_webhook_url", "https://discord.com/api/webhooks/123/a-token");

#[test]
fn discord_is_sent_no_more_than_it_takes() {
    let limited = |seconds: &str| (429, Some(("Retry-After", seconds.to_owned())), b"{}".to_vec());
    let last = ("X-RateLimit-Remaining", "0\r\nX-RateLimit-Reset-After: 0.01".to_owned());
    let answers = vec![limited("0.01"), (502, None, vec![]), (204, Some(last), vec![]), (204, None, vec![])];
    let receiver = Receiver::at("discord.com", answers, &[DISCORD]);
    let asked = receiver.after("one", 3);
    assert_eq!(asked[0].path, "/api/v10/webhooks/123/a-token");
    let sent = asked.iter().map(body).collect::<Vec<_>>();
    assert!(sent.iter().all(|again| *again == sent[0]));
    let embed = &sent[0]["embeds"][0];
    assert_eq!((&embed["title"], &embed["color"]), (&json!("Download complete"), &json!(0xFFFF)));
    assert_eq!(embed["thumbnail"]["url"], "https://example.com/one.jpg");

    let asked = receiver.after("gone", 4);
    let failed = asked.iter().map(body).find(|sent| sent["embeds"][0]["title"] == "Download error").unwrap();
    assert_eq!((&failed["embeds"][0]["color"], failed["embeds"][0].get("thumbnail")), (&json!(0xFC_2003), None));
}

#[test]
fn what_discord_does_not_take_is_logged_with_its_reason() {
    let fails = |answers: Vec<Reply>, why: &str| {
        let receiver = Receiver::at("discord.com", answers, &[DISCORD]);
        receiver.after("one", 1);
        receiver.app.logged(&format!("Failed to send the Discord notification: {why}"));
        receiver.service.asked().len()
    };
    let refusal = json!({"message": "Invalid Form Body", "errors": {"content": "too long"}});
    assert_eq!(fails(vec![answered(400, &refusal)], r#"Invalid Form Body {"content":"too long"}"#), 1);
    assert_eq!(fails(vec![answered(404, &json!({"message": "Unknown Webhook"}))], "Unknown Webhook"), 1);
    assert_eq!(fails(vec![(429, Some(("Retry-After", "86400".into())), vec![])], "HTTP 429"), 1);
    assert_eq!(fails(vec![(500, None, vec![])], "HTTP 500"), 4);
}

#[test]
fn a_link_sent_to_the_bot_is_downloaded() {
    let settings = [
        ("ytdl_use_telegram_API", "true"),
        ("ytdl_telegram_bot_token", "a-token"),
        ("ytdl_telegram_chat_id", "42"),
        ("ytdl_telegram_webhook_secret", " a-secret "),
        ("ytdl_url", "https://media.example.org"),
    ];
    let answers = vec![answered(200, &json!({"ok": true})), answered(400, &json!({"description": "Bad photo"}))];
    let receiver = Receiver::at("api.telegram.org", answers, &settings);
    let Receiver { app, service } = &receiver;
    // It is told where to send what is written to the bot, and with which secret.
    app.wait("it is told", || !service.asked().is_empty());
    let told = service.asked().remove(0);
    let address = body(&told)["url"].as_str().unwrap().to_owned();
    assert!(address.starts_with("https://media.example.org") && address.ends_with("/api/telegramRequest"));
    assert_eq!((told.path.as_str(), &body(&told)["secret_token"]), ("/bota-token/setWebhook", &json!("a-secret")));

    let write = |chat: u64, text: &str, owner: &str| {
        let message = json!({"message": {"chat": {"id": chat}, "text": text}});
        let call = app.post("/api/telegramRequest").set("X-Telegram-Bot-Api-Secret-Token", "a-secret");
        if owner.is_empty() { call.json(message) } else { call.query("user_uid", owner).json(message) }.send().status
    };
    assert_eq!(write(7, &watch("one"), ""), 403);
    assert_eq!(write(42, "no link", ""), 400);
    let methods = || service.asked().iter().map(|asked| asked.path.clone()).collect::<Vec<_>>();
    app.wait("whoever wrote is answered", || methods().len() == 2);
    assert_eq!(write(42, &watch("one"), "nobody"), 400);
    assert_eq!(write(42, &format!("Look: {}", watch("one")), ""), 200);
    app.wait("the notice comes back", || methods().len() == 4);
    let expected = ["setWebhook", "sendMessage", "sendPhoto", "sendMessage"].map(|name| format!("/bota-token/{name}"));
    assert_eq!(methods(), expected);
    app.logged("Telegram API sendPhoto failed: Bad photo");
    assert_eq!(receiver.file()["title"], "Video one");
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
    receiver.app.logged("Telegram API sendMessage failed");
    assert!(!receiver.app.output().contains("a-token"), "{}", receiver.app.output());
    assert_eq!(receiver.file()["title"], "Video one");
}
