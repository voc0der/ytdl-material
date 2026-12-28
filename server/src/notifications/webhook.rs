//! What a webhook of the user's own is sent.

use super::{Kind, Message};
use crate::config::Config;
use crate::js::{self, Fields};
use regex::{Captures, Regex};
use serde_json::{Map, Value, json};
use std::sync::LazyLock;
use url::Url;

static PLACEHOLDER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{\s*([^{}]+?)\s*\}\}").expect("the pattern is valid"));
/// Apprise answers at /notify and /notify/<key>, and proxies often have it at /apprise.
static APPRISE_PATH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)(^|/)notify(/[\w-]{1,128})?/?$|(^|/)apprise(/|$)").expect("the pattern is valid")
});

/// Where notices go.
pub struct Address {
    pub url: Url,
    is_apprise: bool,
}

impl Address {
    /// None when it is no address. One may be written as Apprise has them, `apprises://host/key`.
    pub fn of(text: &str) -> Option<Self> {
        let text = js::trim(text);
        let scheme = text.split_once("://").map(|(scheme, rest)| (scheme.to_lowercase(), rest));
        let (http, rest) = match &scheme {
            Some((scheme, rest)) if scheme == "apprises" => ("https", rest),
            Some((scheme, rest)) if scheme == "apprise" => ("http", rest),
            _ => {
                let url = Url::parse(text).ok()?;
                let is_apprise =
                    APPRISE_PATH.is_match(url.path()) || url.host_str().is_some_and(|host| host.contains("apprise"));
                return Some(Self { url, is_apprise });
            }
        };
        let mut url = Url::parse(&format!("{http}://{rest}")).ok()?;
        to_endpoint(&mut url);
        Some(Self { url, is_apprise: true })
    }

    fn parameter(&self, name: &str) -> Option<String> {
        parameter(&self.url, name).filter(|value| !value.is_empty())
    }

    /// Apprise has names of its own for some of it. The others get what there is.
    pub fn payload(&self, message: &Message, is_custom: bool) -> Value {
        let mut payload = payload(message);
        if !self.is_apprise {
            return payload;
        }
        payload["type"] = if message.has_failed { "failure" } else { "success" }.into();
        payload["event_type"] = message.kind.into();
        // Without this Apprise goes by its own setting. What people write may be Markdown.
        payload["format"] = if is_custom { "markdown" } else { "text" }.into();
        if let Some(tag) = self.parameter("tag").or_else(|| self.parameter("tags")) {
            payload["tag"] = tag.into();
        }
        payload
    }
}

pub fn payload(message: &Message) -> Value {
    let mut payload = json!({"title": message.title, "body": message.body, "type": message.kind, "url": message.url});
    if let Some(thumbnail) = &message.thumbnail {
        payload["thumbnail"] = thumbnail.clone();
    }
    payload
}

fn parameter(url: &Url, name: &str) -> Option<String> {
    url.query_pairs().find(|(key, _)| key == name).map(|(_, value)| value.into_owned())
}

/// Turns `host/path/key` and `host/apprise?key=key` into where Apprise takes a notice for the key.
fn to_endpoint(url: &mut Url) {
    let is_key = |key: &String| {
        (1..=128).contains(&key.len()) && key.chars().all(|char| char.is_ascii_alphanumeric() || "_-".contains(char))
    };
    if let Some(key) = parameter(url, "key").filter(is_key) {
        let others: Vec<(String, String)> = url
            .query_pairs()
            .filter(|(name, _)| name != "key")
            .map(|(name, value)| (name.into(), value.into()))
            .collect();
        url.set_path(&format!("/notify/{key}"));
        url.set_query(None);
        if !others.is_empty() {
            url.query_pairs_mut().extend_pairs(others);
        }
        return;
    }
    let mut parts: Vec<&str> = url.path().split('/').filter(|part| !part.is_empty()).collect();
    if !parts.is_empty() {
        parts.insert(parts.len() - 1, "notify");
        let path = parts.join("/");
        url.set_path(&path);
    }
}

/// The title and text as the user's templates have them, when they are to be used.
pub fn customized(config: &Config, kind: Kind, notification: &Value, message: &Message) -> Option<Message> {
    if !config.is_on("ytdl_use_custom_webhook_template") {
        return None;
    }
    let values = values(kind, notification, message, &config.public_url());
    let filled = |key| fill(&config.get(key), &values);
    let (title, body) = (filled("ytdl_custom_webhook_title_template"), filled("ytdl_custom_webhook_body_template"));
    Some(Message { title, body, ..message.clone() })
}

/// What the templates can name: everything the notice holds, and names that are easier to guess.
fn values(kind: Kind, notification: &Value, message: &Message, public_url: &str) -> Value {
    let data = &notification["data"];
    let mut values = data.as_object().cloned().unwrap_or_else(Map::new);
    let or_empty =
        |name: &str| data.field(name).filter(|value| js::truthy(value)).cloned().unwrap_or_else(|| "".into());
    let source = match or_empty("original_url") {
        Value::String(source) if source.is_empty() => or_empty("download_url"),
        source => source,
    };
    let others = json!({
        "data": data,
        "event_name": message.title,
        "event_type": message.kind,
        "event_body": kind.body(data, Some(&kind.page(data, public_url))),
        "event_body_with_port": kind.body(data, Some(&message.url)),
        "event_body_original": message.body,
        "notification_url": message.url,
        "notification_thumbnail": message.picture().unwrap_or_default(),
        "notification_uid": notification["uid"],
        "timestamp": notification["timestamp"],
        "video_name": or_empty("file_title"),
        "video_original_url": source,
        "video_url": source,
        "task_name": or_empty("task_title"),
        "error_message": or_empty("download_error_message"),
        "error_type": or_empty("download_error_type"),
    });
    values.extend(others.as_object().cloned().unwrap_or_default());
    values.into()
}

/// A template with each `{{name}}` in it replaced. What a value holds is not looked at again.
fn fill(template: &Value, values: &Value) -> String {
    let Some(template) = template.as_str() else { return String::new() };
    PLACEHOLDER.replace_all(template, |found: &Captures| named(values, &found[1])).into_owned()
}

/// The value at a path such as `data.file_title`, and nothing when there is none.
fn named(values: &Value, path: &str) -> String {
    let mut parts = path.split('.').map(js::trim).filter(|part| !part.is_empty()).peekable();
    if parts.peek().is_none() {
        return String::new();
    }
    let found = parts.try_fold(values, |value, part| match value {
        Value::Array(items) => items.get(part.parse::<usize>().ok()?),
        value => value.field(part),
    });
    match found {
        None | Some(Value::Null) => String::new(),
        Some(value @ (Value::Array(_) | Value::Object(_))) => js::stringify(value),
        Some(value) => js::to_text(value),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message() -> Message {
        let data = json!({"file_uid": "f", "file_title": "A {{event_name}}", "original_url": "https://a.example/1",
            "file_thumbnail": "https://a.example/1.jpg"});
        Message::of(Kind::DownloadComplete, &data, "https://b.example:1")
    }

    #[test]
    fn an_apprise_address_leads_to_its_endpoint() {
        for (text, url) in [
            ("apprise://hooks.example/key", "http://hooks.example/notify/key"),
            (" APPRISES://hooks.example/proxy/key/ ", "https://hooks.example/proxy/notify/key"),
            ("apprise://hooks.example/apprise?key=a_b-1&tag=ops", "http://hooks.example/notify/a_b-1?tag=ops"),
            ("apprises://hooks.example/?key=key", "https://hooks.example/notify/key"),
            ("apprises://hooks.example/key?key=no%20key", "https://hooks.example/notify/key?key=no%20key"),
            ("apprise://hooks.example", "http://hooks.example/"),
        ] {
            let address = Address::of(text).unwrap();
            assert_eq!((address.url.as_str(), address.is_apprise), (url, true), "{text}");
        }
        assert!(Address::of("http://[no").is_none() && Address::of("").is_none());
    }

    #[test]
    fn apprise_is_recognized_and_told_in_its_own_words() {
        for (url, is_apprise) in [
            ("https://hooks.example/notify", true),
            ("https://hooks.example/proxy/Notify/key/", true),
            ("https://hooks.example/apprise/events", true),
            ("https://Apprise.example/events", true),
            ("https://hooks.example/notifications", false),
            ("https://hooks.example/notify/key/more", false),
            ("https://hooks.example/notify//", false),
        ] {
            assert_eq!(Address::of(url).unwrap().is_apprise, is_apprise, "{url}");
        }
        let address = Address::of("https://hooks.example/notify/key?tag=&tags=all").unwrap();
        let payload = address.payload(&message(), true);
        assert_eq!((&payload["type"], &payload["event_type"]), (&json!("success"), &json!("download_complete")));
        assert_eq!((&payload["format"], &payload["tag"]), (&json!("markdown"), &json!("all")));
    }

    #[test]
    fn a_template_is_filled_in_once() {
        let message = message();
        let data = json!({"file_title": "A {{event_name}}", "tags": ["a", {"b": 1}], "none": null, "zero": 0});
        let notification = json!({"data": data, "uid": "n", "timestamp": 1.5});
        let values = values(Kind::DownloadComplete, &notification, &message, "https://b.example");
        for (template, text) in [
            ("{{ event_name }}: {{video_name}}", "Download complete: A {{event_name}}"),
            ("{{data . tags . 0}}|{{data.tags}}|{{tags.1.b}}", "a|[\"a\",{\"b\":1}]|1"),
            ("{{none}}|{{zero}}|{{zero.more}}|{{gone}}|{{ . }}|{{a + b}}", "|0||||"),
            ("{{timestamp}} {{notification_uid}} {{error_type}}", "1.5 n "),
            ("{single} {{}} {{{event_type}}}", "{single} {{}} {download_complete}"),
        ] {
            assert_eq!(fill(&template.into(), &values), text, "{template}");
        }
        assert_eq!(fill(&json!(42), &values), "");
    }

    #[test]
    fn says_what_there_is_to_say() {
        let mut message = message();
        let address = Address::of("https://hooks.example/notify/key").unwrap();
        let sent = address.payload(&message, false);
        assert_eq!((sent.field("tag"), &sent["thumbnail"]), (None, &json!("https://a.example/1.jpg")));
        message.thumbnail = None;
        assert_eq!(payload(&message).field("thumbnail"), None);
        // One whose original address was lost has the one it was downloaded from.
        let notification = json!({"data": {"download_url": "https://a.example/2"}});
        let values = values(Kind::DownloadComplete, &notification, &message, "https://b.example");
        assert_eq!(values["video_url"], "https://a.example/2");
    }
}
