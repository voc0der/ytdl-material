//! Playlists on Spotify. yt-dlp cannot read them, so they are read here, and each track is looked
//! for on YouTube.
//!
//! The page of Spotify's embedded player lists any public playlist without an account, but only
//! its first 100 tracks. The playlist's own page says how many there are.

use super::{Playlist, Track, trimmed, web_address, youtube};
use crate::app::App;
use crate::downloads;
use crate::error::{Error, Result};
use crate::http::{client, encode_component};
use crate::js::{self, Fields};
use crate::log;
use crate::media::Kind;
use regex::Regex;
use serde_json::Value;
use std::collections::HashSet;
use std::sync::LazyLock;
use std::time::Duration;

/// How many tracks the embedded player lists at most.
const MOST_LISTED: usize = 100;
const PAGE_LIMIT: usize = 8 * 1024 * 1024;
const PAGE_TIMEOUT: Duration = Duration::from_secs(20);
/// How many results of a search are looked at.
const RESULTS: usize = 5;

const NOT_PUBLIC: &str = "Spotify has no public playlist at that link. A private playlist cannot be read.";
const UNREADABLE: &str = "Spotify sent a page this version cannot read.";

static URI: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^spotify:(?:user:[^:\s]+:)?playlist:([A-Za-z0-9]{22})$").expect("the pattern is valid")
});
static TRACK_COUNT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"<meta\s+name="music:song_count"\s+content="([0-9]+)""#).expect("the pattern is valid")
});

fn is_id(text: &str) -> bool {
    text.len() == 22 && text.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

/// The playlist a link or a `spotify:` name is of, in any of the forms Spotify gives out.
pub fn id_in(link: &str) -> Option<String> {
    if let Some(found) = URI.captures(js::trim(link)) {
        return Some(found[1].into());
    }
    let url = web_address(link)?;
    if !["open.spotify.com", "play.spotify.com"].contains(&url.host_str()?) {
        return None;
    }
    let parts: Vec<&str> = url.path().split('/').filter(|part| !part.is_empty()).collect();
    let at = parts.iter().rposition(|part| *part == "playlist")?;
    parts.get(at + 1).filter(|id| is_id(id)).map(|id| id.to_string())
}

pub fn address(id: &str) -> String {
    format!("https://open.spotify.com/playlist/{id}")
}

fn largest(pictures: &[Value]) -> Option<&str> {
    let usable = pictures.iter().filter(|picture| picture.text("url").is_some_and(|url| url.starts_with("https://")));
    let width = |picture: &Value| {
        let width = ["maxWidth", "width"].iter().find_map(|name| picture.field(name).filter(|width| js::truthy(width)));
        js::numeric(width).unwrap_or(0.0)
    };
    usable.reduce(|largest, picture| if width(picture) > width(largest) { picture } else { largest })?.text("url")
}

fn track(item: &Value) -> Option<Track> {
    let id = item.text("uri")?.strip_prefix("spotify:track:").filter(|id| is_id(id))?;
    Some(Track {
        id: id.into(),
        title: trimmed(item, "title")?.into(),
        artist: trimmed(item, "subtitle").unwrap_or("").into(),
        duration_ms: js::numeric(item.field("duration")).filter(|duration| *duration > 0.0),
        unavailable: false,
    })
}

/// The data the player's page is made from.
fn data_in(page: &str) -> Option<Value> {
    let (_, rest) = page.split_once(r#"<script id="__NEXT_DATA__" type="application/json">"#)?;
    let (data, _) = rest.split_once("</script>")?;
    js::parse(data).ok()
}

/// The playlist the player's page is of. Without what the other page says of its length, one that
/// fills the list may have more after it.
fn parse(page: &str, id: &str, total: Option<u64>) -> Result<Playlist> {
    let refuse = |reason: &str| Error::refused(200, reason);
    let data = data_in(page).ok_or_else(|| refuse(UNREADABLE))?;
    let page =
        js::get_path(&data, "props.pageProps").filter(|page| page.is_object()).ok_or_else(|| refuse(UNREADABLE))?;
    let Some(playlist) = js::get_path(page, "state.data.entity").filter(|entity| js::truthy(entity)) else {
        let is_missing = js::numeric(page.field("status")) == Some(404.0);
        return Err(refuse(if is_missing { NOT_PUBLIC } else { UNREADABLE }));
    };
    if playlist.text("type") != Some("playlist") || playlist.text("id") != Some(id) {
        return Err(refuse("Spotify sent a different playlist than the one asked for."));
    }
    let items = playlist.list("trackList");
    let mut seen = HashSet::new();
    let tracks = items.iter().filter_map(track).filter(|track| seen.insert(track.id.clone())).collect();
    let name = trimmed(playlist, "name").or(trimmed(playlist, "title")).unwrap_or(id);
    let cover = largest(playlist.value("coverArt").list("sources"))
        .or(largest(playlist.value("visualIdentity").list("image")))
        .map(String::from);
    Ok(Playlist {
        id: id.into(),
        name: name.into(),
        owner: trimmed(playlist, "subtitle").map(String::from),
        cover,
        listed: items.len(),
        total,
        complete: total.map_or(items.len() < MOST_LISTED, |total| items.len() as u64 >= total),
        tracks,
    })
}

fn track_count(page: &str) -> Option<u64> {
    TRACK_COUNT.captures(page)?[1].parse().ok()
}

pub async fn read(id: &str) -> Result<Playlist> {
    let player = format!("https://open.spotify.com/embed/playlist/{id}");
    let own = address(id);
    let (player, own) = tokio::join!(
        client::get_page(&player, PAGE_LIMIT, PAGE_TIMEOUT),
        client::get_page(&own, PAGE_LIMIT, PAGE_TIMEOUT)
    );
    let (status, player) = player.map_err(|error| Error::refused(200, format!("Could not reach Spotify: {error}")))?;
    match status {
        404 => return Err(Error::refused(200, NOT_PUBLIC)),
        400.. => return Err(Error::refused(200, format!("Spotify answered with HTTP {status}."))),
        _ => {}
    }
    let total = match own {
        Ok((status, page)) if status < 400 => track_count(&page),
        Ok(_) => None,
        Err(error) => {
            log::verbose(format!("Could not read how many tracks Spotify playlist {id} has: {error}"));
            None
        }
    };
    parse(&player, id, total)
}

/// Where to look for a track: for the recording among the songs of YouTube Music, or for the
/// video, which the first result for "Artist - Title" nearly always is.
fn search_for(track: &Value, kind: Kind) -> (String, Option<usize>) {
    let title = track.text("title").unwrap_or("");
    let artist = js::trim(track.text("artist").unwrap_or("").split(", ").next().unwrap_or(""));
    match (kind, artist) {
        (Kind::Audio, artist) => {
            let words = js::trim(&format!("{artist} {title}")).to_string();
            let query = encode_component(&words);
            (format!("https://music.youtube.com/search?q={query}#songs"), Some(RESULTS))
        }
        (Kind::Video, "") => (format!("ytsearch{RESULTS}:{title}"), None),
        (Kind::Video, artist) => (format!("ytsearch{RESULTS}:{artist} - {title}"), None),
    }
}

fn result_address(id: &str, kind: Kind) -> String {
    match kind {
        Kind::Audio => format!("https://music.youtube.com/watch?v={id}"),
        Kind::Video => youtube::video_address(id),
    }
}

/// The first result that could be the track. A music video often runs longer than the song, so
/// the length only rules out what cannot be it, such as an hour of it on repeat.
fn pick(results: &[Value], track: &Value, kind: Kind) -> Option<String> {
    let seconds = js::numeric(track.field("duration_ms")).filter(|duration| *duration > 0.0).map(|ms| ms / 1000.0);
    let fits = |result: &Value| {
        let duration = js::numeric(result.field("duration")).filter(|duration| *duration > 0.0);
        let (Some(seconds), Some(duration)) = (seconds, duration) else { return true };
        (seconds / 2.0..=seconds * 2.0 + 60.0).contains(&duration)
    };
    let passed_over = track.list("passed_over");
    // Either link of it: the sync may have changed between audio and video since.
    let is_passed_over = |id: &str| {
        let is = |kind| passed_over.iter().any(|link| link.as_str() == Some(&result_address(id, kind)));
        is(Kind::Audio) || is(Kind::Video)
    };
    let id = |result: &Value| js::to_text(&result.value("id"));
    let found = results.iter().find(|result| {
        let id = id(result);
        youtube::is_video_id(&id) && !is_passed_over(&id) && fits(result)
    })?;
    Some(result_address(&id(found), kind))
}

/// What to download for a track, if there is anything. An error means the search itself failed.
pub async fn find(app: &'static App, track: &Value, kind: Kind) -> std::result::Result<Option<String>, ()> {
    let (target, most) = search_for(track, kind);
    let results = downloads::search(app, &target, most).await.ok_or(())?;
    Ok(pick(&results, track, kind))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ID: &str = "aaaaaaaaaaaaaaaaaaaa22";

    fn page(props: Value) -> String {
        let data = json!({"props": {"pageProps": props}});
        format!(r#"<html><script id="__NEXT_DATA__" type="application/json">{data}</script></html>"#)
    }

    fn uri(at: usize) -> String {
        format!("spotify:track:{at:022}")
    }

    #[test]
    fn finds_the_playlist_in_a_link() {
        for link in [
            format!("https://open.spotify.com/playlist/{ID}?si=x"),
            format!("open.spotify.com/intl-de/playlist/{ID}"),
            format!("https://open.spotify.com/embed/playlist/{ID}"),
            format!("https://play.spotify.com/user/me/playlist/{ID}/"),
            format!("spotify:playlist:{ID}"),
            format!(" spotify:user:me:playlist:{ID} "),
        ] {
            assert_eq!(id_in(&link).as_deref(), Some(ID), "{link}");
        }
        for link in [
            format!("https://open.spotify.com/album/{ID}"),
            format!("https://example.com/playlist/{ID}"),
            format!("ftp://open.spotify.com/playlist/{ID}"),
            "https://open.spotify.com/playlist/short".into(),
            "https://open.spotify.com/playlist".into(),
            "spotify:track:x".into(),
            String::new(),
        ] {
            assert_eq!(id_in(&link), None, "{link}");
        }
    }

    #[test]
    fn reads_the_players_page() {
        let playlist = json!({
            "type": "playlist", "id": ID, "name": " ", "title": "Mix", "subtitle": "Somebody",
            "coverArt": {"sources": [{"url": "http://i.example/no"}]},
            "visualIdentity": {"image": [{"url": "https://i.example/a", "maxWidth": 64}, {"url": "https://i.example/b", "maxWidth": 640}]},
            "trackList": [
                {"uri": uri(1), "title": " One ", "subtitle": "A, B", "duration": 180_000},
                {"uri": uri(1), "title": "Again"},
                {"uri": "spotify:episode:0000000000000000000001", "title": "Talk"},
                {"uri": uri(2), "title": ""},
                null,
            ],
        });
        let read = |total| parse(&page(json!({"state": {"data": {"entity": playlist}}})), ID, total).unwrap();
        let found = read(None);
        assert_eq!((found.name.as_str(), found.owner.as_deref()), ("Mix", Some("Somebody")));
        assert_eq!(found.cover.as_deref(), Some("https://i.example/b"));
        assert_eq!((found.listed, found.complete), (5, true));
        let track = Track {
            id: format!("{:022}", 1),
            title: "One".into(),
            artist: "A, B".into(),
            duration_ms: Some(180_000.0),
            unavailable: false,
        };
        assert_eq!(found.tracks, [track]);
        assert!(read(Some(5)).complete && !read(Some(6)).complete);
    }

    #[test]
    fn a_full_list_may_have_more_after_it() {
        let tracks: Vec<Value> = (0..100).map(|at| json!({"uri": uri(at), "title": "T"})).collect();
        let page = page(json!({"state": {"data": {"entity": {"type": "playlist", "id": ID, "trackList": tracks}}}}));
        assert!(!parse(&page, ID, None).unwrap().complete);
        assert!(parse(&page, ID, Some(100)).unwrap().complete);
    }

    #[test]
    fn says_why_a_page_cannot_be_read() {
        let said = |page: &str| parse(page, ID, None).unwrap_err().message;
        assert_eq!(said(&page(json!({"status": 404}))), NOT_PUBLIC);
        assert_eq!(said(&page(json!({"status": 500}))), UNREADABLE);
        assert_eq!(said("<html></html>"), UNREADABLE);
        let other = json!({"state": {"data": {"entity": {"type": "album", "id": ID}}}});
        assert!(said(&page(other)).contains("different playlist"));
    }

    #[test]
    fn reads_the_track_count() {
        assert_eq!(track_count(r#"<meta name="music:song_count" content="150"/>"#), Some(150));
        assert_eq!(track_count("<meta name=\"music:song\" content=\"1\"/>"), None);
    }

    #[test]
    fn looks_for_a_song_or_a_video() {
        let track = json!({"title": "Say & Go?", "artist": "A, B"});
        let song = "https://music.youtube.com/search?q=A%20Say%20%26%20Go%3F#songs";
        assert_eq!(search_for(&track, Kind::Audio), (song.into(), Some(5)));
        assert_eq!(search_for(&track, Kind::Video), ("ytsearch5:A - Say & Go?".into(), None));
        assert_eq!(search_for(&json!({"title": "T", "artist": ""}), Kind::Video), ("ytsearch5:T".into(), None));
    }

    #[test]
    fn takes_the_first_result_that_could_be_it() {
        let result = |id: &str, duration: Value| json!({"id": id.repeat(11), "duration": duration});
        let results = [
            json!({"id": "short"}),
            result("a", 3600.into()),
            result("b", 50.into()),
            result("c", 420.into()),
            result("d", Value::Null),
        ];
        let found = |track: Value| pick(&results, &track, Kind::Audio);
        let link = |id: &str| Some(format!("https://music.youtube.com/watch?v={}", id.repeat(11)));
        assert_eq!(found(json!({"duration_ms": 180_000})), link("c"));
        assert_eq!(found(json!({"duration_ms": null})), link("a"));
        // As either kind of link.
        let passed_over = [result_address(&"c".repeat(11), Kind::Video), result_address(&"d".repeat(11), Kind::Audio)];
        assert_eq!(found(json!({"duration_ms": 180_000, "passed_over": passed_over})), None);
    }
}
