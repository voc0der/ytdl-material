//! Links that stand for several videos, and how a long playlist is split.

use super::args;
use crate::js::{self, Fields};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;
use url::Url;

pub const CHUNK_SIZE: f64 = 20.0;
/// Options that already say which videos of a playlist are wanted.
const RANGE_OPTIONS: [&str; 4] = ["--playlist-items", "--playlist-start", "--playlist-end", "--max-downloads"];
const CHANNEL_TABS: [&str; 8] = ["featured", "videos", "shorts", "streams", "live", "playlists", "community", "about"];

/// The most parts a playlist is split into.
static MOST_CHUNKS: LazyLock<f64> = LazyLock::new(|| {
    let variables = ["ytdl_max_playlist_chunks", "YTDL_MAX_PLAYLIST_CHUNKS"];
    let configured = variables.iter().filter_map(|name| std::env::var(name).ok()).find(|value| !value.is_empty());
    let configured = configured.map(|value| js::text_to_number(&value)).filter(|number| number.is_normal());
    configured.unwrap_or(20.0).max(1.0)
});

/// The title yt-dlp gives the results of a search in a channel.
static SEARCH_TITLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(.*?)\s+-\s+Search\s+-\s+(.*)$").expect("the pattern is valid"));
static CHUNK_TITLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\s*\[Chunk\s+[0-9]+/[0-9]+:\s*[^\]]+\]\s*$").expect("the pattern is valid"));

/// Whether a link says that it is one, on any site.
fn is_playlist(link: &str) -> bool {
    match Url::parse(link) {
        Ok(url) => url.query_pairs().any(|(name, _)| name == "list") || url.path().contains("/playlist"),
        Err(_) => link.contains("list=") || link.contains("/playlist"),
    }
}

/// A link to the one site whose channels are known by their address, and the parts of its path.
fn youtube(link: &str) -> Option<(Url, Vec<String>)> {
    let url = Url::parse(link).or_else(|_| Url::parse(&format!("https://{link}"))).ok()?;
    let host = url.host_str()?.to_lowercase();
    let host = host.strip_prefix("www.").unwrap_or(&host);
    let path = url.path().split('/').filter(|part| !part.is_empty()).map(String::from).collect();
    ["youtube.com", "m.youtube.com", "music.youtube.com"].contains(&host).then_some((url, path))
}

fn is_channel(link: &str) -> bool {
    let Some((_, path)) = youtube(link) else { return false };
    let is_tab = |part: Option<&String>| part.is_none_or(|part| CHANNEL_TABS.contains(&part.as_str()));
    match path.first().map(String::as_str) {
        Some(name) if name.starts_with('@') => is_tab(path.get(1)),
        Some("channel" | "c" | "user") => path.len() > 1 && is_tab(path.get(2)),
        _ => false,
    }
}

/// The channel and the words of a link that searches in a channel.
fn channel_search(link: &str) -> Option<(String, String)> {
    let (url, path) = youtube(link)?;
    let words = url.query_pairs().find(|(name, _)| name == "query")?.1.into_owned();
    let words = js::trim(&words);
    let [before @ .., channel, last] = path.as_slice() else { return None };
    let is_named = before.last().is_some_and(|parent| ["channel", "c", "user"].contains(&parent.as_str()));
    if words.is_empty() || last != "search" || !(channel.starts_with('@') || is_named) {
        return None;
    }
    let channel = percent_encoding::percent_decode_str(channel).decode_utf8_lossy();
    Some((js::trim(channel.strip_prefix('@').unwrap_or(&channel)).to_string(), words.to_string()))
}

/// Whether a download is of more than one video, as far as its link tells.
fn is_several(link: &str, options: &Value) -> bool {
    is_playlist(link) || is_channel(link) || options.is_true("channelSearchPlaylist") && channel_search(link).is_some()
}

pub fn is_several_by_default(link: &str) -> bool {
    is_playlist(link) || is_channel(link)
}

fn listed(options: &Value, name: &str) -> Vec<String> {
    args::parse(options.text(name).unwrap_or(""))
}

/// Whether the videos of a link are downloaded together, with nothing else in between.
pub fn is_exclusive_link(link: &str, options: &Value) -> bool {
    let wants_one =
        ["additionalArgs", "customArgs"].iter().any(|name| args::has(&listed(options, name), "--no-playlist"));
    is_several(link, options) && !wants_one
}

/// Whether a playlist may be split. One whose arguments pick videos already is left alone.
pub fn may_split(link: &str, options: &Value) -> bool {
    let own = options.text("customArgs").is_some_and(|own| !js::trim(own).is_empty());
    let additional = listed(options, "additionalArgs");
    let picks =
        args::has(&additional, "--no-playlist") || RANGE_OPTIONS.iter().any(|name| args::has(&additional, name));
    is_several(link, options) && !own && !picks
}

/// What a playlist is called. The results of a search go by the channel and the words.
pub fn title(link: &str, given: Option<&str>, options: &Value, info: Option<&Value>) -> String {
    let given = given.map(js::trim).filter(|title| !title.is_empty()).unwrap_or("Playlist");
    let searched = channel_search(link).filter(|_| options.is_true("channelSearchPlaylist"));
    let Some((channel, words)) = searched else { return given.into() };
    let names = ["playlist_channel", "playlist_uploader", "channel", "uploader"];
    let said = names.iter().filter_map(|name| info?.text(name)).map(js::trim).find(|name| !name.is_empty());
    let titled = || SEARCH_TITLE.captures(given).and_then(|parts| parts.get(1)).map(|name| js::trim(name.as_str()));
    let channel = said.or_else(|| titled().filter(|name| !name.is_empty())).unwrap_or(&channel);
    if channel.is_empty() { given.into() } else { format!("{channel}: {words}") }
}

/// The title of a part of a playlist, or of a whole one.
pub fn chunk_title(title: &str, range: Option<&str>, index: f64, count: f64) -> String {
    match range {
        None => title.into(),
        Some(range) if index > 0.0 && count > 0.0 => format!("{title} [Chunk {index}/{count}: {range}]"),
        Some(range) => format!("{title} [{range}]"),
    }
}

/// The title of the playlist that a part is of.
pub fn whole_title(download: &Value) -> String {
    let chunk = download.value("options");
    if let Some(title) = chunk.text("playlistChunkTitle").map(js::trim).filter(|title| !title.is_empty()) {
        return title.into();
    }
    let title = js::trim(download.text("title").unwrap_or(""));
    let whole = CHUNK_TITLE.replace(title, "");
    [js::trim(&whole), title, "Playlist"].into_iter().find(|title| !title.is_empty()).unwrap_or_default().into()
}

/// How many videos are in each part, so that a playlist that is downloaded by itself makes use
/// of every download that may run at once.
pub fn chunk_size(entries: f64, configured: f64, at_once: Option<f64>) -> f64 {
    let configured = configured.max(1.0);
    match at_once.filter(|limit| *limit > 0.0 && entries > 1.0) {
        Some(limit) => configured.min((entries / limit).ceil().max(1.0)),
        None => configured,
    }
}

/// The parts of a playlist, as yt-dlp is asked for them.
pub fn ranges(entries: f64, size: f64) -> Vec<String> {
    ranges_of_at_most(entries, size, *MOST_CHUNKS)
}

fn ranges_of_at_most(entries: f64, size: f64, most: f64) -> Vec<String> {
    let (entries, most) = (entries.max(0.0).floor() as u64, most.max(1.0));
    let size = size.floor().max(1.0).max((entries as f64 / most).ceil()) as u64;
    let starts = (1..=entries).step_by(size as usize);
    starts.map(|start| format!("{start}-{}", (start + size - 1).min(entries))).collect()
}

/// Has yt-dlp download only these of a playlist, by their positions in it. Left as it was when
/// not all of them have one.
pub fn select(arguments: Vec<String>, videos: &[Value]) -> Vec<String> {
    let position = |video: &Value| js::numeric(video.field("playlist_index")).filter(|index| *index > 0.0);
    let Some(mut positions) = videos.iter().map(position).collect::<Option<Vec<f64>>>() else { return arguments };
    if positions.is_empty() {
        return arguments;
    }
    positions.sort_by(f64::total_cmp);
    positions.dedup();
    let mut ranges: Vec<(f64, f64)> = Vec::new();
    for position in positions {
        match ranges.last_mut() {
            Some(range) if range.1 + 1.0 == position => range.1 = position,
            _ => ranges.push((position, position)),
        }
    }
    let ranges =
        ranges.iter().map(|(start, end)| if start == end { start.to_string() } else { format!("{start}-{end}") });
    let mut arguments = args::without_values(&arguments, &RANGE_OPTIONS);
    arguments.extend(["--playlist-items".into(), ranges.collect::<Vec<_>>().join(",")]);
    arguments
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tells_links_to_several_videos() {
        for link in [
            "https://example.com/playlist/5",
            "https://www.youtube.com/watch?v=a&list=b",
            "https://youtube.com/@name",
            "https://www.youtube.com/@name/videos",
            "https://m.youtube.com/channel/abc",
        ] {
            assert!(is_several_by_default(link), "{link}");
        }
        for link in [
            "https://youtu.be/abc",
            "https://www.youtube.com/@name/x",
            "https://example.com/@name",
            "https://youtube.com/c",
        ] {
            assert!(!is_several_by_default(link), "{link}");
        }
        let search = "https://www.youtube.com/@name/search?query=a+b";
        assert!(!is_several(search, &json!({})) && is_several(search, &json!({"channelSearchPlaylist": true})));
    }

    #[test]
    fn a_playlist_is_split_unless_it_was_asked_not_to() {
        let link = "https://www.youtube.com/playlist?list=a";
        let with = |name: &str, value: &str| json!({name: value});
        assert!(may_split(link, &json!({})) && may_split(link, &with("additionalArgs", "-f,,best")));
        for (name, value) in
            [("additionalArgs", "--playlist-items,,1-3"), ("additionalArgs", "--playlist-end=5"), ("customArgs", "-f")]
        {
            assert!(!may_split(link, &with(name, value)), "{value}");
            assert!(is_exclusive_link(link, &with(name, value)), "{value}");
        }
        assert!(!is_exclusive_link(link, &with("customArgs", "--no-playlist")));
    }

    #[test]
    fn titles_say_what_a_part_is_of() {
        let options = json!({"channelSearchPlaylist": true});
        let search = "https://www.youtube.com/@some%20one/search?query=a+b";
        assert_eq!(title(search, Some("Some One - Search - a b"), &options, None), "Some One: a b");
        assert_eq!(title(search, None, &options, None), "some one: a b");
        assert_eq!(title(search, None, &options, Some(&json!({"channel": "C"}))), "C: a b");
        assert_eq!(title(search, Some(" x "), &json!({}), None), "x");
        assert_eq!(chunk_title("P", Some("1-20"), 1.0, 3.0), "P [Chunk 1/3: 1-20]");
        assert_eq!(whole_title(&json!({"title": "P [Chunk 1/3: 1-20]"})), "P");
        assert_eq!(whole_title(&json!({"title": ""})), "Playlist");
    }

    #[test]
    fn parts_cover_a_playlist_once() {
        assert_eq!(ranges_of_at_most(45.0, 20.0, 20.0), ["1-20", "21-40", "41-45"]);
        assert_eq!(ranges_of_at_most(100.0, 1.0, 4.0), ["1-25", "26-50", "51-75", "76-100"]);
        assert!(ranges_of_at_most(0.0, 20.0, 20.0).is_empty());
        assert_eq!(chunk_size(30.0, 20.0, Some(5.0)), 6.0);
        assert_eq!(chunk_size(300.0, 20.0, Some(5.0)), 20.0);
        assert_eq!((chunk_size(1.0, 20.0, Some(5.0)), chunk_size(30.0, 20.0, None)), (20.0, 20.0));
    }

    #[test]
    fn picks_what_is_left_of_a_playlist() {
        let videos: Vec<Value> = [5, 1, 2, 3, 9].iter().map(|index| json!({"playlist_index": index})).collect();
        let arguments = vec!["--playlist-items".to_string(), "1-9".into(), "-x".into()];
        assert_eq!(select(arguments.clone(), &videos), ["-x", "--playlist-items", "1-3,5,9"]);
        assert_eq!(select(arguments.clone(), &[json!({})]), arguments);
    }

    #[test]
    fn what_is_no_address_can_still_be_told_to_be_a_playlist() {
        assert!(is_playlist("youtube.com/watch?v=a&list=b") && is_playlist("example.com/playlist/5"));
        assert!(!is_playlist("example.com/watch/5"));
        let search = |link: &str| channel_search(&format!("https://www.youtube.com/{link}"));
        assert_eq!(search("@name/search?query=a+b"), Some(("name".into(), "a b".into())));
        for other in ["@name/videos?query=a", "@name/search?query=+", "some/name/search?query=a"] {
            assert_eq!(search(other), None, "{other}");
        }
        assert_eq!(chunk_title("P", Some("1-20"), 0.0, 0.0), "P [1-20]");
        assert_eq!(select(vec!["-x".into()], &[]), ["-x"]);
    }
}
