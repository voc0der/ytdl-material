//! The services a notice can go to. Nothing waits for them, and one that fails is only logged.

use super::webhook::{self, Address};
use super::{Kind, Message, telegram};
use crate::app::App;
use crate::error::{Error, Result};
use crate::http::client;
use crate::js::{self, Fields};
use crate::log;
use reqwest::header::HeaderValue;
use reqwest::{RequestBuilder, Response};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;

/// How long the services that answer at once have for it.
pub const LIMIT: Duration = Duration::from_secs(15);
const LONGEST_ANSWER: usize = 1024 * 1024;
/// How often a message goes to Discord again when that is the one with the problem.
const DISCORD_RETRIES: u32 = 3;
/// The longest wait until Discord takes messages again, in seconds.
const LONGEST_PAUSE: f64 = 600.0;

/// Sends a notice to every service that is set up.
pub fn send(app: &'static App, kind: Kind, notification: &Value) {
    let config = app.config;
    let has = |keys: &[&str]| keys.iter().all(|key| config.is_on(key));
    let message = Arc::new(Message::of(kind, &notification["data"], &config.base_url()));

    if has(&["ytdl_use_ntfy_API", "ytdl_ntfy_topic_url"]) {
        deliver("ntfy", ntfy(app, message.clone()));
    }
    if has(&["ytdl_use_gotify_API", "ytdl_gotify_server_url", "ytdl_gotify_app_token"]) {
        deliver("Gotify", gotify(app, message.clone()));
    }
    if has(&["ytdl_use_telegram_API", "ytdl_telegram_bot_token", "ytdl_telegram_chat_id"]) {
        let message = message.clone();
        tokio::spawn(async move { telegram::send(app, &message).await });
    }
    if has(&["ytdl_webhook_url"]) {
        let custom = webhook::customized(config, kind, notification, &message);
        deliver("webhook", to_webhook(app, custom.is_some(), custom.map_or_else(|| message.clone(), Arc::new)));
    }
    if has(&["ytdl_discord_webhook_url"]) {
        deliver("Discord", discord(app, message.clone()));
    }
    if has(&["ytdl_slack_webhook_url"]) {
        deliver("Slack", slack(app, message));
    }
}

fn deliver(service: &'static str, sending: impl Future<Output = Result<()>> + Send + 'static) {
    log::verbose(format!("Sending a notification to {service}"));
    tokio::spawn(async move {
        if let Err(error) = sending.await {
            log::warn(format!("Failed to send the {service} notification: {error}"));
        }
    });
}

/// Sends it, and takes any answer but a good one for a failure.
async fn accepted(request: RequestBuilder) -> Result<()> {
    let status = request.send().await?.status();
    if status.is_success() { Ok(()) } else { Err(Error::new(format!("HTTP {}", status.as_u16()))) }
}

fn header(text: &str) -> Result<HeaderValue> {
    HeaderValue::from_bytes(text.as_bytes()).map_err(|_| Error::new("an address in it cannot be sent"))
}

async fn ntfy(app: &App, message: Arc<Message>) -> Result<()> {
    let request = client::direct()
        .post(js::trim(&app.config.text("ytdl_ntfy_topic_url")))
        .header("Content-Type", "text/plain;charset=UTF-8")
        .header("Title", header(&message.title)?)
        .header("Tags", message.kind)
        .header("Click", header(&message.url)?);
    let request = match message.picture() {
        Some(picture) => request.header("Attach", header(picture)?),
        None => request,
    };
    accepted(request.body(message.body.clone())).await
}

async fn gotify(app: &App, message: Arc<Message>) -> Result<()> {
    // The server may be in a folder of a proxy.
    let server = app.config.text("ytdl_gotify_server_url");
    let mut notification = json!({"click": {"url": message.url}});
    if let Some(thumbnail) = &message.thumbnail {
        notification["bigImageUrl"] = thumbnail.clone();
    }
    let request = client::client()
        .post(format!("{}/message", js::trim(&server).trim_end_matches('/')))
        .header("X-Gotify-Key", header(js::trim(&app.config.text("ytdl_gotify_app_token")))?)
        .json(&json!({
            "title": message.title,
            "message": message.body,
            "priority": 5,
            "extras": {"client::notification": notification},
        }));
    accepted(request.timeout(LIMIT)).await
}

async fn to_webhook(app: &App, is_custom: bool, message: Arc<Message>) -> Result<()> {
    let address = Address::of(&app.config.text("ytdl_webhook_url"))
        .ok_or_else(|| Error::new("its address is not a web address"))?;
    let payload = address.payload(&message, is_custom);
    accepted(client::direct().post(address.url).json(&payload)).await
}

async fn slack(app: &App, message: Arc<Message>) -> Result<()> {
    let section = |kind: &str, text: &str| json!({"type": "section", "text": {"type": kind, "text": text}});
    let mut blocks = vec![section("mrkdwn", &format!("*{}*", message.title)), section("plain_text", &message.body)];
    if let Some(picture) = message.picture() {
        blocks.push(json!({"type": "image", "image_url": picture, "alt_text": "notification_thumbnail"}));
    }
    blocks.push(section("mrkdwn", &format!("<{0}|{0}>", message.url)));
    let id = format!("*ID:* {}", message.kind);
    blocks.push(json!({"type": "context", "elements": [{"type": "mrkdwn", "text": id}]}));
    let address = app.config.text("ytdl_slack_webhook_url");
    accepted(client::direct().post(js::trim(&address)).json(&json!({"blocks": blocks}))).await
}

/// The id and the token of a webhook, which are all of its address that is used.
fn discord_webhook(address: &str) -> Option<(&str, &str)> {
    let (id, rest) = js::trim(address).split_once("webhooks/")?.1.split_once('/')?;
    let token = rest.split('/').next()?;
    (!id.is_empty() && !token.is_empty()).then_some((id, token))
}

async fn discord(app: &App, message: Arc<Message>) -> Result<()> {
    let address = app.config.text("ytdl_discord_webhook_url");
    let (id, token) = discord_webhook(&address).ok_or_else(|| Error::new("its address is not that of a webhook"))?;
    let mut embed = json!({
        "title": message.title,
        "color": if message.has_failed { 0xFC_2003 } else { 0x00_FFFF },
        "url": message.url,
        "description": format!("ID: {}", message.kind),
    });
    if let Some(picture) = message.picture() {
        embed["thumbnail"] = json!({"url": picture});
    }
    let request = client::direct()
        .post(format!("https://discord.com/api/v10/webhooks/{id}/{token}"))
        .timeout(LIMIT)
        .json(&json!({
            "content": message.body,
            "username": "ytdl-material",
            "avatar_url": format!("{}/assets/images/logo_128px.png", app.config.base_url()),
            "embeds": [embed],
        }));

    // In the order they came, and only as fast as Discord takes them.
    let _turn = app.outgoing.discord.lock().await;
    let mut failures = 0;
    loop {
        let answer = request.try_clone().ok_or_else(|| Error::new("it cannot be sent twice"))?.send().await;
        let may_retry = failures < DISCORD_RETRIES;
        match answer {
            Ok(answer) if answer.status().as_u16() == 429 => {
                let pause = seconds(&answer, "Retry-After").unwrap_or(1.0);
                if pause > LONGEST_PAUSE {
                    return Err(why_refused(answer).await);
                }
                sleep(pause).await;
            }
            Ok(answer) if answer.status().is_server_error() && may_retry => failures += 1,
            Ok(answer) if answer.status().is_success() => {
                if answer.headers().get("X-RateLimit-Remaining").is_some_and(|left| left == "0") {
                    sleep(seconds(&answer, "X-RateLimit-Reset-After").unwrap_or(0.0)).await;
                }
                return Ok(());
            }
            Ok(answer) => return Err(why_refused(answer).await),
            // Of one that was lost on the way it is not known that it did not arrive.
            Err(error) if error.is_timeout() && may_retry => failures += 1,
            Err(error) => return Err(error.into()),
        }
    }
}

fn seconds(answer: &Response, header: &str) -> Option<f64> {
    let said = answer.headers().get(header)?.to_str().ok()?.trim().parse().ok()?;
    Some(said).filter(|seconds: &f64| seconds.is_finite())
}

async fn sleep(seconds: f64) {
    tokio::time::sleep(Duration::from_secs_f64(seconds.clamp(0.05, LONGEST_PAUSE))).await;
}

async fn why_refused(answer: Response) -> Error {
    let status = format!("HTTP {}", answer.status().as_u16());
    let said: Value =
        serde_json::from_slice(&client::read(answer, LONGEST_ANSWER).await.unwrap_or_default()).unwrap_or_default();
    let Some(reason) = said.filled("message") else { return Error::new(status) };
    // What is wrong with which field.
    let details = said.field("errors").map(|errors| format!(" {}", js::stringify(errors)));
    Error::new(format!("{reason}{}", details.unwrap_or_default()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_webhook_of_discord_is_found_in_its_address() {
        let webhook = Some(("12", "to-ken"));
        assert_eq!(discord_webhook("https://discord.com/api/webhooks/12/to-ken"), webhook);
        assert_eq!(discord_webhook(" https://canary.discord.com/api/v9/webhooks/12/to-ken/slack\n"), webhook);
        for address in ["https://discord.com/", "https://discord.com/api/webhooks/12", "webhooks//a", "webhooks/12/"] {
            assert_eq!(discord_webhook(address), None, "{address}");
        }
    }
}
