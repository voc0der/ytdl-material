//! Where a file came from, which is what tells two copies of one video.

use crate::js::{self, Fields};
use crate::media::Kind;
use serde_json::{Value, json};
use url::Url;

pub struct Source {
    pub id: String,
    pub extractor: String,
    pub duplicate_key: String,
}

impl Source {
    fn new(id: &str, extractor: &str, kind: Kind) -> Self {
        let duplicate_key = format!("{extractor}:{id}:{}", kind.name());
        Self { id: id.into(), extractor: extractor.into(), duplicate_key }
    }

    /// As fields of a file's record.
    pub fn fields(&self) -> Value {
        json!({
            "source_id": self.id,
            "source_extractor": self.extractor,
            "duplicate_key": self.duplicate_key,
            "source_metadata_checked": true,
        })
    }

    /// From the metadata yt-dlp writes, or else from the address in it.
    pub fn of_info(info: &Value, kind: Kind) -> Option<Self> {
        let value = |name| {
            let text = info.field(name).filter(|value| !value.is_null()).map(js::to_text);
            text.map(|text| js::trim(&text).to_string()).filter(|text| !text.is_empty())
        };
        match value("id") {
            Some(id) => {
                let extractor = value("extractor_key").or_else(|| value("extractor"));
                Some(Self::new(&id, extractor.as_deref().unwrap_or("unknown"), kind))
            }
            None => Self::of_url(info.text("webpage_url").unwrap_or(""), kind),
        }
    }

    pub fn of_url(address: &str, kind: Kind) -> Option<Self> {
        let address = Url::parse(js::trim(address)).ok()?;
        let host = address.host_str()?.to_lowercase();
        let host = host.strip_prefix("www.").unwrap_or(&host);
        let path: Vec<&str> = address.path().split('/').filter(|part| !part.is_empty()).collect();
        let first = path.first().copied().unwrap_or("");
        let second = path.get(1).copied();
        let (id, extractor) = match host {
            "youtu.be" => (Some(first.to_string()), "youtube"),
            "youtube.com" | "m.youtube.com" | "music.youtube.com" => {
                let watched = address.query_pairs().find(|(name, _)| name == "v").map(|(_, id)| id.into_owned());
                let named = second.filter(|_| ["shorts", "embed", "v", "vi"].contains(&first));
                (watched.filter(|id| !id.is_empty()).or_else(|| named.map(String::from)), "youtube")
            }
            "twitch.tv" | "m.twitch.tv" => (second.filter(|_| first == "videos").map(String::from), "twitch"),
            _ => return None,
        };
        let id = id?;
        let id = js::trim(&id);
        (!id.is_empty()).then(|| Self::new(id, extractor, kind))
    }
}

/// Which video something yt-dlp describes is of, in the words of the list of what was downloaded.
/// An extractor can be one of a family, such as twitch:vod, and goes by the family alone.
pub fn identity(info: &Value) -> Option<(String, String)> {
    let first = |names: &[&str]| {
        let texts = names.iter().filter_map(|name| info.field(name).filter(|value| !value.is_null()));
        texts.map(js::to_text).map(|text| js::trim(&text).to_string()).find(|text| !text.is_empty())
    };
    let link = first(&["webpage_url", "original_url", "url"]);
    let by_link = link.and_then(|link| Source::of_url(&link, Kind::Video));
    let extractor = first(&["source_extractor", "extractor", "extractor_key", "ie_key"]);
    let extractor = extractor.or_else(|| by_link.as_ref().map(|source| source.extractor.clone()))?;
    let extractor = family(&extractor);
    let id = first(&["source_id", "id", "display_id"]);
    let id = id.or_else(|| by_link.filter(|source| source.extractor == extractor).map(|source| source.id))?;
    Some((extractor, id))
}

fn family(extractor: &str) -> String {
    js::trim(extractor).to_lowercase().split(':').next().unwrap_or("").to_string()
}

/// What two records of one video have in common, if both say which it is.
pub fn key(extractor: &str, id: &str) -> Option<String> {
    let (extractor, id) = (family(extractor), js::trim(id));
    (!extractor.is_empty() && !id.is_empty()).then(|| format!("{extractor}:{id}"))
}

/// Which video a download is of, by what is known of it already or else by its link, and what
/// that was read from.
pub fn of_download(download: &Value) -> Option<(String, String, Value)> {
    let itself = json!({"webpage_url": download.value("url"), "title": download.value("title")});
    let known = download.list("prefetched_info").iter().filter(|info| info.is_object());
    known.chain([&itself]).find_map(|info| identity(info).map(|(extractor, id)| (extractor, id, info.clone())))
}

/// Whether a record is part of a video and not all of it, and so no copy of it.
pub fn is_clip(file: &Value) -> bool {
    let is_old_snip = |id: &str| {
        // <id>-snip-<start>-<end>, which is how they were told before the range was kept.
        let numbers = id.rsplit_once("-snip-").and_then(|(_, range)| range.split_once('-'));
        let is_number = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
        numbers.is_some_and(|(start, end)| is_number(start) && is_number(end))
    };
    file.is_truthy("clip") || file.text("source_id").is_some_and(is_old_snip)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_the_id_out_of_an_address() {
        let key = |url| Source::of_url(url, Kind::Video).map(|source| source.duplicate_key);
        for (url, expected) in [
            ("https://www.youtube.com/watch?v=abc&t=1", Some("youtube:abc:video")),
            ("https://youtu.be/abc?si=x", Some("youtube:abc:video")),
            ("https://youtube.com/shorts/abc/", Some("youtube:abc:video")),
            ("https://www.twitch.tv/videos/123", Some("twitch:123:video")),
            ("https://www.youtube.com/@name", None),
            ("https://youtu.be/", None),
            ("https://example.com/watch?v=abc", None),
            ("nothing", None),
        ] {
            assert_eq!(key(url).as_deref(), expected, "{url}");
        }
        let info = json!({"id": 5, "extractor": "generic", "extractor_key": " Generic "});
        assert_eq!(Source::of_info(&info, Kind::Audio).unwrap().duplicate_key, "Generic:5:audio");
    }

    #[test]
    fn a_video_goes_by_its_extractor_s_family() {
        let of = |info: Value| identity(&info).and_then(|(extractor, id)| key(&extractor, &id));
        assert_eq!(of(json!({"extractor": "twitch:vod", "id": 12})).as_deref(), Some("twitch:12"));
        assert_eq!(of(json!({"ie_key": "Youtube", "id": " a "})).as_deref(), Some("youtube:a"));
        assert_eq!(of(json!({"webpage_url": "https://youtu.be/abc"})).as_deref(), Some("youtube:abc"));
        assert_eq!(of(json!({"extractor": "other", "webpage_url": "https://youtu.be/abc"})), None);
        assert_eq!(key("Twitch:VOD", "12").as_deref(), Some("twitch:12"));
        assert_eq!((key("", "12"), key("a", " ")), (None, None));
    }

    #[test]
    fn a_snip_is_told_by_its_id() {
        assert!(is_clip(&json!({"source_id": "abc-snip-1-20"})) && is_clip(&json!({"clip": {}})));
        assert!(!is_clip(&json!({"source_id": "abc-snip-1-"})) && !is_clip(&json!({"clip": null})));
    }

    #[test]
    fn metadata_without_an_id_goes_by_its_address() {
        let of = |info: Value| Source::of_info(&info, Kind::Video).map(|source| (source.extractor, source.id));
        let address = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
        assert_eq!(of(json!({"webpage_url": address, "id": " "})).unwrap().1, "dQw4w9WgXcQ");
        assert_eq!(of(json!({"id": 5})).unwrap(), ("unknown".into(), "5".into()));
        assert!(of(json!({"title": "a"})).is_none());
    }
}
