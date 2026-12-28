//! The library as an RSS feed.

use crate::app::App;
use crate::http::encode_component;
use crate::js::Fields;
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::fmt::Write;
use url::Url;

/// Text as XML holds it. An entity for & that is there already is not made into one twice.
fn text(value: &str) -> String {
    value.replace("&amp;", "&").replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn cdata(value: &str) -> String {
    format!("<![CDATA[{}]]>", value.replace("]]>", "]]]]><![CDATA[>"))
}

fn attribute(value: &str) -> String {
    value.replace("&amp;", "&").replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn date(time: DateTime<Utc>) -> String {
    time.format("%a, %d %b %Y %H:%M:%S GMT").to_string()
}

fn address(value: &str) -> String {
    Url::parse(value).map_or_else(|_| value.to_string(), String::from)
}

struct Writer(String);

impl Writer {
    /// A line of an element whose content is ready to be written.
    fn line(&mut self, depth: usize, name: &str, content: &str) {
        let _ = writeln!(self.0, "{:1$}<{name}>{content}</{name}>", "", depth * 4);
    }

    fn raw(&mut self, depth: usize, line: &str) {
        let _ = writeln!(self.0, "{:1$}{line}", "", depth * 4);
    }

    fn item(&mut self, base: &str, file: &Value) {
        self.raw(2, "<item>");
        if let Some(title) = file.filled("title") {
            self.line(3, "title", &cdata(title));
        }
        let named = match file.filled("share_id") {
            Some(id) => format!("v={}", encode_component(id)),
            None => format!("uid={}", encode_component(file.text("uid").unwrap_or(""))),
        };
        let link = text(&address(&format!("{base}/?{named}")));
        self.line(3, "link", &link);
        self.raw(3, &format!("<guid isPermaLink=\"true\">{link}</guid>"));
        let added = file.field("registered").and_then(Value::as_f64);
        if let Some(added) = added.and_then(|added| DateTime::from_timestamp_millis(added as i64)) {
            self.line(3, "pubDate", &date(added));
        }
        if let Some(description) = file.filled("description") {
            self.line(3, "description", &cdata(description));
        }
        if let Some(author) = file.filled("uploader") {
            self.line(3, "author", &text(author));
        }
        // Art this app made has no address, only a word that says so.
        if let Some(image) = file.filled("thumbnailURL").and_then(|image| Url::parse(image).ok()) {
            let kind = image.path().rsplit('.').next().unwrap_or("").to_string();
            let (url, kind) = (attribute(image.as_str()), attribute(&kind));
            self.raw(3, &format!("<enclosure url=\"{url}\" length=\"0\" type=\"image/{kind}\"/>"));
        }
        self.raw(2, "</item>");
    }
}

pub fn write(app: &App, files: &[Value]) -> String {
    let base = app.config.base_url();
    let link = text(&address(&base));
    let mut feed = Writer("<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<rss version=\"2.0\">\n".into());
    feed.raw(1, "<channel>");
    feed.line(2, "title", "Downloads");
    feed.line(2, "link", &link);
    feed.line(2, "description", "ytdl-material downloads");
    feed.line(2, "lastBuildDate", &date(Utc::now()));
    feed.line(2, "docs", "https://validator.w3.org/feed/docs/rss2.html");
    feed.line(2, "generator", "ytdl-material");
    feed.raw(2, "<image>");
    feed.line(3, "title", "Downloads");
    feed.line(3, "url", &text(&format!("{base}/assets/images/logo_128px.png")));
    feed.line(3, "link", &link);
    feed.raw(2, "</image>");
    for file in files {
        feed.item(&base, file);
    }
    feed.raw(1, "</channel>");
    feed.0.push_str("</rss>");
    feed.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn text_is_escaped_once() {
        assert_eq!(text("a & b &amp; <c>"), "a &amp; b &amp; &lt;c&gt;");
        assert_eq!(cdata("a]]>b"), "<![CDATA[a]]]]><![CDATA[>b]]>");
    }

    #[test]
    fn an_item_has_what_is_known_of_the_file() {
        let item = |file: Value| {
            let mut writer = Writer(String::new());
            writer.item("http://a.example:1", &file);
            writer.0
        };
        let bare = item(json!({"uid": "a b"}));
        assert!(bare.contains("<link>http://a.example:1/?uid=a%20b</link>") && !bare.contains("<title>"));
        assert!(!bare.contains("pubDate") && !bare.contains("author") && !bare.contains("enclosure"));
        let full = item(json!({"uid": "a", "share_id": "s", "title": "T", "description": "D", "uploader": "<U>",
            "registered": 0, "thumbnailURL": "https://a.example/1.jpg?b&c"}));
        for part in [
            "?v=s</link>",
            "<title><![CDATA[T]]></title>",
            "<pubDate>Thu, 01 Jan 1970 00:00:00 GMT</pubDate>",
            "<author>&lt;U&gt;</author>",
            "<enclosure url=\"https://a.example/1.jpg?b&amp;c\" length=\"0\" type=\"image/jpg\"/>",
        ] {
            assert!(full.contains(part), "{part} in {full}");
        }
        assert!(!item(json!({"uid": "a", "thumbnailURL": "generated"})).contains("enclosure"));
    }
}
