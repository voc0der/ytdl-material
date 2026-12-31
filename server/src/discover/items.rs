//! Videos and channels, as Discover shows them.

use crate::js::{self, Fields};
use crate::syncs::youtube::{is_video_id, video_address};
use chrono::DateTime;
use regex::Regex;
use serde_json::{Value, json};
use std::cmp::Ordering;
use std::sync::LazyLock;

/// How wide a card is, and the picture of a channel, in pixels.
const CARD: f64 = 320.0;
const AVATAR: f64 = 88.0;

static DURATION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$").unwrap());

fn channel_id(value: Option<&str>) -> Option<&str> {
    let is_id = |id: &str| {
        id.len() == 24 && id.starts_with("UC") && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    };
    value.filter(|id| is_id(id))
}

fn channel_address(id: &str) -> String {
    format!("https://www.youtube.com/channel/{id}")
}

/// An address of the web, which can come without its scheme.
fn address(value: Option<&str>) -> Option<String> {
    let value = value?;
    let address = if value.starts_with("//") { format!("https:{value}") } else { value.to_string() };
    let scheme = address.split_once("://").map(|(scheme, _)| scheme.to_lowercase());
    matches!(scheme.as_deref(), Some("http" | "https")).then_some(address)
}

/// The smallest picture that is at least this wide, and not the largest there is.
fn picture<'a>(pictures: impl Iterator<Item = &'a Value>, width: f64) -> Option<String> {
    let usable: Vec<(f64, String)> = pictures
        .filter_map(|picture| Some((js::opt_to_number(picture.field("width")), address(picture.text("url"))?)))
        .collect();
    let wide = usable.iter().filter(|(own, _)| *own >= width);
    let smallest = wide.min_by(|left, right| left.0.partial_cmp(&right.0).unwrap_or(Ordering::Equal));
    smallest.or(usable.last()).map(|(_, address)| address.clone())
}

fn number(value: Option<&Value>) -> Value {
    js::numeric(value).map_or(Value::Null, js::number)
}

/// The day it was put up, for a listing that says so.
fn day(entry: &Value) -> Option<String> {
    let is_day = |text: &&str| text.len() == 8 && text.bytes().all(|byte| byte.is_ascii_digit());
    if let Some(day) = entry.text("upload_date").filter(is_day) {
        return Some(format!("{}-{}-{}", &day[..4], &day[4..6], &day[6..]));
    }
    let time = ["timestamp", "release_timestamp"].iter().find_map(|name| js::numeric(entry.field(name)));
    let time = time.filter(|time| *time != 0.0)?;
    Some(DateTime::from_timestamp_millis((time * 1000.0) as i64)?.format("%Y-%m-%d").to_string())
}

/// What yt-dlp lists, or None for what is neither a video nor a channel, such as a playlist.
pub fn listed(entry: &Value) -> Option<Value> {
    let id = entry.text("id")?;
    let url = entry.text("url").unwrap_or("");
    let first = |names: &[&str]| names.iter().find_map(|name| entry.filled(name));
    if entry.text("ie_key") == Some("YoutubeTab") {
        let id = channel_id(Some(id)).filter(|_| url.contains("/channel") || url.contains("/@"))?;
        return Some(json!({
            "kind": "channel",
            "id": id,
            "url": channel_address(id),
            "title": first(&["title", "channel"]).unwrap_or(id),
            "uploader": first(&["channel", "title"]),
            "channel_url": channel_address(id),
            "thumbnail": picture(entry.list("thumbnails").iter(), AVATAR),
            "follower_count": number(entry.field("channel_follower_count")),
            "duration": null,
            "view_count": null,
            "viewer_count": null,
            "upload_date": null,
            "live": false,
        }));
    }
    if !is_video_id(id) || entry.filled("ie_key").is_some_and(|key| key != "Youtube") {
        return None;
    }
    let channel = channel_id(entry.text("channel_id")).map(channel_address);
    let is_live = entry.text("live_status") == Some("is_live");
    Some(json!({
        "kind": "video",
        "id": id,
        "url": video_address(id),
        "title": entry.filled("title").unwrap_or(id),
        "uploader": first(&["channel", "uploader"]),
        "channel_url": channel.or_else(|| address(first(&["channel_url", "uploader_url"]))),
        "thumbnail": picture(entry.list("thumbnails").iter(), CARD).unwrap_or_else(|| own_picture(id)),
        "follower_count": null,
        "duration": number(entry.field("duration")),
        "view_count": number(entry.field("view_count")),
        "viewer_count": number(entry.field("concurrent_view_count").filter(|_| is_live)),
        "upload_date": day(entry),
        "live": is_live,
    }))
}

/// A channel that an account is subscribed to, or None for anything else in that list.
pub fn subscribed(entry: &Value) -> Option<Value> {
    let channel = listed(entry).filter(|item| item.text("kind") == Some("channel"))?;
    Some(json!({
        "id": channel.value("id"),
        "url": channel.value("url"),
        "title": channel.value("title"),
        "handle": entry.text("uploader_id").filter(|handle| handle.starts_with('@')),
        "thumbnail": channel.value("thumbnail"),
    }))
}

/// The picture that every video has.
fn own_picture(id: &str) -> String {
    format!("https://i.ytimg.com/vi/{id}/hqdefault.jpg")
}

/// What the YouTube Data API lists.
pub fn from_api(item: &Value) -> Option<Value> {
    let id = item.text("id").filter(|id| is_video_id(id))?;
    let snippet = item.field("snippet").filter(|snippet| snippet.is_object())?;
    let pictures = snippet.value("thumbnails");
    let sizes = ["medium", "high", "standard", "default"].iter();
    let picture = sizes.filter_map(|size| pictures.field(size)).find_map(|picture| address(picture.text("url")));
    Some(json!({
        "kind": "video",
        "id": id,
        "url": video_address(id),
        "title": snippet.filled("title").unwrap_or(id),
        "uploader": snippet.filled("channelTitle"),
        "channel_url": channel_id(snippet.text("channelId")).map(channel_address),
        "thumbnail": picture.unwrap_or_else(|| own_picture(id)),
        "follower_count": null,
        "duration": item.value("contentDetails").text("duration").and_then(seconds),
        "view_count": number(item.value("statistics").field("viewCount")),
        "viewer_count": null,
        "upload_date": snippet.text("publishedAt").map(|time| js::slice_to(time, 10)),
        "live": snippet.text("liveBroadcastContent") == Some("live"),
    }))
}

/// A duration as the API writes it: PT1H2M3S, P1DT2H.
fn seconds(duration: &str) -> Option<u64> {
    let parts = DURATION.captures(duration)?;
    let part = |at| parts.get(at).map_or(Some(0), |digits| digits.as_str().parse::<u64>().ok());
    [(1, 86_400), (2, 3600), (3, 60), (4, 1)]
        .into_iter()
        .try_fold(0u64, |sum, (at, length)| sum.checked_add(part(at)?.checked_mul(length)?))
}

/// Whose uploads a listing is of.
pub fn channel(listing: &Value, uploads: &str) -> Value {
    let title = ["channel", "uploader"].iter().find_map(|name| listing.filled(name));
    let title = title.or_else(|| listing.text("title").map(|title| title.strip_suffix(" - Videos").unwrap_or(title)));
    let own = channel_id(listing.text("channel_id")).map(channel_address);
    // The square ones are the avatar and the wide ones the banner.
    let is_avatar = |picture: &&Value| {
        let side = |name| js::finite(picture.field(name)).filter(|side| *side > 0.0);
        let is_square = side("width").is_some() && side("width") == side("height");
        is_square || picture.text("id").is_some_and(|id| id.to_lowercase().contains("avatar"))
    };
    json!({
        "title": title,
        "url": own.unwrap_or_else(|| uploads.strip_suffix("/videos").unwrap_or(uploads).into()),
        "follower_count": number(listing.field("channel_follower_count")),
        "thumbnail": picture(listing.list("thumbnails").iter().filter(is_avatar), AVATAR),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const CHANNEL: &str = "UCaaaaaaaaaaaaaaaaaaaaaa";

    #[test]
    fn a_video_has_the_smallest_picture_that_fills_a_card() {
        let mut entry = json!({
            "ie_key": "Youtube", "id": "abcdefghijk", "title": "A video", "channel": "Someone", "channel_id": CHANNEL,
            "duration": 125, "view_count": "1000", "upload_date": "20261201",
            "thumbnails": [{"url": "//a/1", "width": 100}, {"url": "//a/3", "width": 720}, {"url": "//a/2", "width": 360}, null],
        });
        let item = listed(&entry).unwrap();
        assert_eq!((&item["thumbnail"], &item["view_count"]), (&json!("https://a/2"), &json!(1000)));
        assert_eq!(item["upload_date"], "2026-12-01");
        assert_eq!(item["channel_url"], channel_address(CHANNEL));

        entry["thumbnails"] = json!([{"url": "ftp://a/1"}]);
        entry["upload_date"] = json!(null);
        entry["timestamp"] = json!(86_400);
        let item = listed(&entry).unwrap();
        assert_eq!(item["thumbnail"], own_picture("abcdefghijk"));
        assert_eq!((&item["upload_date"], &item["live"]), (&json!("1970-01-02"), &json!(false)));
    }

    #[test]
    fn only_videos_and_channels_are_shown() {
        let tab = |id: &str, url: &str| listed(&json!({"ie_key": "YoutubeTab", "id": id, "url": url, "title": "Name"}));
        let channel = tab(CHANNEL, "https://www.youtube.com/@name").unwrap();
        assert_eq!((&channel["kind"], &channel["uploader"]), (&json!("channel"), &json!("Name")));
        assert!(tab("PL123", "https://www.youtube.com/playlist?list=PL123").is_none());
        assert!(listed(&json!({"id": "short"})).is_none() && listed(&Value::Null).is_none());
    }

    #[test]
    fn an_account_is_subscribed_to_channels() {
        let entry = |handle: Value| {
            json!({"ie_key": "YoutubeTab", "id": CHANNEL, "url": channel_address(CHANNEL), "title": "Name",
                "uploader_id": handle, "thumbnails": [{"url": "//a/88", "width": 88}, {"url": "//a/176", "width": 176}]})
        };
        let expected = json!({"id": CHANNEL, "url": channel_address(CHANNEL), "title": "Name", "handle": "@name",
            "thumbnail": "https://a/88"});
        assert_eq!(subscribed(&entry("@name".into())), Some(expected));
        for handle in [Value::Null, CHANNEL.into()] {
            assert!(subscribed(&entry(handle)).unwrap()["handle"].is_null());
        }
        assert!(subscribed(&json!({"id": "abcdefghijk", "ie_key": "Youtube"})).is_none());
        assert!(subscribed(&Value::Null).is_none());
    }

    #[test]
    fn reads_what_the_api_lists() {
        let item = from_api(&json!({
            "id": "abcdefghijk", "contentDetails": {"duration": "PT1H2M3S"}, "statistics": {"viewCount": "7"},
            "snippet": {"title": "A", "channelTitle": "B", "channelId": "no", "publishedAt": "2026-12-01T10:00:00Z",
                        "liveBroadcastContent": "live", "thumbnails": {"high": {"url": "https://a/h"}, "medium": {}}},
        }));
        let item = item.unwrap();
        assert_eq!((&item["duration"], &item["view_count"], &item["live"]), (&json!(3723), &json!(7), &json!(true)));
        assert_eq!((&item["thumbnail"], &item["upload_date"]), (&json!("https://a/h"), &json!("2026-12-01")));
        assert!(item["channel_url"].is_null() && from_api(&json!({"id": "abcdefghijk"})).is_none());
        let durations = ["PT45S", "P1DT1M", "P1D", "soon", "PT99999999999999999999S"].map(seconds);
        assert_eq!(durations, [Some(45), Some(86_460), Some(86_400), None, None]);
    }

    #[test]
    fn a_channel_shows_its_avatar_and_not_its_banner() {
        let listing = json!({"title": "Name - Videos", "thumbnails": [
            {"url": "https://a/banner", "width": 1000, "height": 200}, {"url": "https://a/avatar", "id": "avatar_uncropped"},
        ]});
        let channel = channel(&listing, "https://www.youtube.com/@name/videos");
        assert_eq!((&channel["title"], &channel["thumbnail"]), (&json!("Name"), &json!("https://a/avatar")));
        assert_eq!(channel["url"], "https://www.youtube.com/@name");
    }
}
