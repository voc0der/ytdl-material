//! The Telegram bot, which tells of notices, and takes links to download.

use super::Message;
use super::services::LIMIT;
use crate::app::App;
use crate::error::{Error, Result};
use crate::http::client;
use crate::js::{self, Fields};
use crate::log;
use serde_json::{Value, json};

const LONGEST_ANSWER: usize = 1024 * 1024;

/// Tells Telegram where to send messages to, now and whenever that changes.
pub fn start(app: &'static App) {
    app.outgoing.telegram.notify_one();
    tokio::spawn(async move {
        loop {
            app.outgoing.telegram.notified().await;
            if let Some(token) = token(app) {
                set_up(app, &token).await;
            }
        }
    });
}

fn token(app: &App) -> Option<String> {
    let token = app.config.text("ytdl_telegram_bot_token");
    (app.config.is_on("ytdl_use_telegram_API") && !token.is_empty()).then_some(token)
}

async fn set_up(app: &App, token: &str) {
    let proxy = app.config.text("ytdl_telegram_webhook_proxy");
    let url = if proxy.is_empty() { format!("{}/api/telegramRequest", app.config.base_url()) } else { proxy };
    call(token, "setWebhook", json!({"url": url, "secret_token": secret(app)})).await;
}

/// What Telegram has to send along with each message, to tell it from anybody else who knows the
/// address. One is made the first time.
fn secret(app: &App) -> String {
    let kept = app.config.text("ytdl_telegram_webhook_secret");
    if !js::trim(&kept).is_empty() {
        return js::trim(&kept).into();
    }
    // Telegram takes letters, digits, _ and -, and this way it is only the first two.
    let secret = js::uuid().replace('-', "");
    app.config.set("ytdl_telegram_webhook_secret", secret.clone().into());
    log::info("Generated a Telegram webhook secret so incoming requests can be verified.");
    secret
}

/// That it fails is logged, and nothing else goes wrong with it.
async fn call(token: &str, method: &str, data: Value) {
    if let Err(error) = post(token, method, data).await {
        log::error(format!("Telegram API {method} failed: {error}"));
    }
}

async fn post(token: &str, method: &str, data: Value) -> Result<()> {
    let url = format!("https://api.telegram.org/bot{token}/{method}");
    let answer = client::client().post(url).timeout(LIMIT).json(&data).send().await?;
    let status = answer.status();
    if status.is_success() {
        return Ok(());
    }
    let said = client::read(answer, LONGEST_ANSWER).await.unwrap_or_default();
    let said: Value = serde_json::from_slice(&said).unwrap_or_default();
    Err(Error::new(said.filled("description").map_or_else(|| format!("HTTP {}", status.as_u16()), str::to_string)))
}

/// Text as it is, where Telegram looks for tags.
fn escaped(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn text(message: &Message) -> String {
    let [title, body, url] = [&message.title, &message.body, &message.url].map(|text| escaped(text));
    format!("<b>{title}</b>\n\n{body}\n<a href=\"{url}\">{url}</a>")
}

pub async fn send(app: &App, message: &Message) {
    let Some(token) = token(app) else { return log::error("Telegram bot not found!") };
    let chat = app.config.get("ytdl_telegram_chat_id");
    if !js::truthy(&chat) {
        return log::error("Telegram chat ID required!");
    }
    log::verbose("Sending notification to Telegram");
    if let Some(picture) = message.picture() {
        call(&token, "sendPhoto", json!({"chat_id": chat, "photo": picture})).await;
    }
    call(&token, "sendMessage", json!({"chat_id": chat, "text": text(message), "parse_mode": "HTML"})).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_title_is_no_markup() {
        let message = Message::new("Done", "Fish & <Chips>", "https://a.example/?a=1&b=2");
        assert_eq!(
            text(&message),
            "<b>Done</b>\n\nFish &amp; &lt;Chips&gt;\n\
             <a href=\"https://a.example/?a=1&amp;b=2\">https://a.example/?a=1&amp;b=2</a>"
        );
    }
}
