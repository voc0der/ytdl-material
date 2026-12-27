//! What is written to the Telegram bot, which sends it here.

use super::routes;
use crate::app::App;
use crate::auth::{Guard, tokens};
use crate::db::Filter;
use crate::downloads::create::{self, New};
use crate::error::Result;
use crate::http::{Request, Response};
use crate::js::{self, Fields};
use crate::log;
use crate::notifications::{self, Message};
use regex::Regex;
use serde_json::{Value, json};
use std::sync::LazyLock;
use url::Url;

routes! {
    // Telegram has no account here. The secret it was given shows that it is Telegram.
    POST "/api/telegramRequest" Guard::OPEN => receive;
}

static LINK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)https?://(?:www\.)?[-a-z0-9@:%._+~#=]{1,256}\.[a-z0-9()]{1,63}\b[-a-z0-9()@:%_+.~#?&/=]*")
        .expect("the pattern is valid")
});

fn refused(status: u16, why: &str) -> Result<Response> {
    log::error(format!("Rejecting a Telegram request: {why}"));
    Ok(Response::status(status))
}

async fn receive(app: &'static App, request: Request) -> Result<Response> {
    let config = app.config;
    if !config.is_on("ytdl_use_telegram_API") {
        return refused(404, "the Telegram integration is disabled.");
    }
    let secret = config.text("ytdl_telegram_webhook_secret");
    let given = request.header("X-Telegram-Bot-Api-Secret-Token").unwrap_or_default();
    if js::trim(&secret).is_empty() || !tokens::is_same_secret(given, js::trim(&secret)) {
        return refused(401, "the webhook secret did not match.");
    }
    let message = request.body()?.value("message");
    let Some(text) = message.filled("text") else { return refused(400, "it holds no message.") };

    // That it came from Telegram says nothing of who wrote it, and anybody can find a bot.
    let expected = config.text("ytdl_telegram_chat_id");
    let chat = js::get_path(&message, "chat.id").map(js::to_text).unwrap_or_default();
    if expected.is_empty() || chat != expected {
        return refused(403, &format!("chat {} is not the configured one.", log::quote(&chat)));
    }

    let Some(link) = LINK.find(text) else {
        log::error("A message on Telegram held no link to download.");
        let answer = Message::new("Invalid Telegram Request", "Make sure you only send a valid URL.", text);
        tokio::spawn(async move { notifications::send_to_telegram(app, &answer).await });
        return Ok(Response::status(400));
    };
    let Ok(url) = Url::parse(link.as_str()) else { return refused(400, "the link in it is no address.") };

    // The administrator gave Telegram the address of this route, and with it whose downloads they are.
    let owner = request.query.field("user_uid").filter(|uid| js::truthy(uid)).map(js::to_text);
    if let Some(owner) = &owner
        && app.db.get("users", &Filter::by("uid", owner.as_str())).await?.is_none()
    {
        return refused(400, &format!("there is no user {}.", log::quote(owner)));
    }
    let kind = Value::from("video");
    create::one(app, New { url: url.as_str(), kind, options: json!({}), owner: owner.as_deref(), ..New::default() })
        .await?;
    Ok(Response::status(200))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_link_is_found_in_a_message() {
        for (text, link) in [
            ("see https://www.example.com/a?b=1&c=(d)#e, please", Some("https://www.example.com/a?b=1&c=(d)#e")),
            ("HTTP://Example.co", Some("HTTP://Example.co")),
            ("https://one.example/1 https://two.example/2", Some("https://one.example/1")),
            ("http://localhost/video", None),
            ("ftp://example.com/a", None),
        ] {
            assert_eq!(LINK.find(text).map(|link| link.as_str()), link, "{text}");
        }
    }
}
