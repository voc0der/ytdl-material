//! Playlists on YouTube, which yt-dlp lists. Each video is downloaded as it is.

use super::{Playlist, Track, trimmed, web_address};
use crate::app::App;
use crate::downloads;
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use serde_json::Value;
use std::collections::HashSet;

const HOSTS: [&str; 5] = ["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"];
const MUSIC_HOST: &str = "music.youtube.com";
/// Playlists that only YouTube Music makes: its own, and an album's.
const MUSIC_PREFIXES: [&str; 2] = ["RDCLAK", "OLAK5uy_"];
/// What a video that was made private or deleted is listed as.
const UNAVAILABLE: [&str; 3] = ["[Private video]", "[Deleted video]", "[Unavailable video]"];

fn is_id(text: &str) -> bool {
    text.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

/// From WL and LL up to the 34 of one somebody made.
fn is_playlist_id(text: &str) -> bool {
    is_id(text) && (2..=64).contains(&text.len())
}

pub fn is_video_id(text: &str) -> bool {
    is_id(text) && text.len() == 11
}

/// The playlist a link names, whether it opens that or a video in it.
pub fn id_in(link: &str) -> Option<String> {
    let url = web_address(link).filter(|url| HOSTS.contains(&url.host_str().unwrap_or("")))?;
    let (_, id) = url.query_pairs().find(|(name, _)| name == "list")?;
    is_playlist_id(&id).then(|| id.into_owned())
}

/// A Mix is made anew for whoever opens it, so a sync would replace all of it every day.
fn is_mix(id: &str) -> bool {
    id.starts_with("RD") && !id.starts_with("RDCLAK")
}

/// Whether a playlist is one of YouTube Music, by the link to it or by its id.
pub fn is_music(link: &str, id: &str) -> bool {
    MUSIC_PREFIXES.iter().any(|prefix| id.starts_with(prefix))
        || web_address(link).is_some_and(|url| url.host_str() == Some(MUSIC_HOST))
}

pub fn address(id: &str) -> String {
    format!("https://www.youtube.com/playlist?list={id}")
}

pub fn video_address(id: &str) -> String {
    format!("https://www.youtube.com/watch?v={id}")
}

/// The largest of the pictures that YouTube sent, whose links are signed. yt-dlp adds one that is
/// not, and that is not always there.
fn cover(pictures: &[Value]) -> Option<&str> {
    let address = |picture: &'_ Value| picture.text("url").is_some_and(|url| url.starts_with("https://"));
    let usable: Vec<&Value> = pictures.iter().filter(|picture| address(picture)).collect();
    let is_signed =
        |picture: &&Value| picture.text("url").is_some_and(|url| url.contains("?sqp=") || url.contains("&sqp="));
    let signed: Vec<&Value> = usable.iter().copied().filter(is_signed).collect();
    let side = |picture: &Value, name: &str| js::numeric(picture.field(name)).unwrap_or(0.0);
    let size = |picture: &Value| side(picture, "width") * side(picture, "height");
    let candidates = if signed.is_empty() { usable } else { signed };
    // They come smallest first, and do not all say their size.
    let larger = |largest, picture| if size(picture) >= size(largest) { picture } else { largest };
    candidates.into_iter().reduce(larger)?.text("url")
}

fn track(entry: &Value) -> Option<Track> {
    let id = entry.text("id").filter(|id| is_video_id(id))?;
    // Something else in a mixed list, such as a channel.
    if entry.filled("ie_key").is_some_and(|key| key != "Youtube") {
        return None;
    }
    let title = trimmed(entry, "title").unwrap_or(id);
    let artist = trimmed(entry, "channel").or(trimmed(entry, "uploader")).unwrap_or("");
    let seconds = js::numeric(entry.field("duration")).filter(|seconds| *seconds > 0.0);
    Some(Track {
        id: id.into(),
        title: title.into(),
        artist: artist.into(),
        duration_ms: seconds.map(|seconds| (seconds * 1000.0).round()),
        unavailable: UNAVAILABLE.contains(&title) && seconds.is_none() && artist.is_empty(),
    })
}

/// The playlist in yt-dlp's listing of it.
fn parse(listing: &Value, id: &str) -> Result<Playlist> {
    if listing.filled("id").is_some_and(|listed| listed != id) {
        return Err(Error::refused(200, "YouTube sent a different playlist than the one asked for."));
    }
    let entries = listing.list("entries");
    let mut seen = HashSet::new();
    let tracks: Vec<Track> = entries.iter().filter_map(track).filter(|track| seen.insert(track.id.clone())).collect();
    let total = listing.field("playlist_count").and_then(Value::as_u64);
    let first = tracks.iter().find(|track| !track.unavailable);
    let first = first.map(|track| format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", track.id));
    Ok(Playlist {
        id: id.into(),
        name: trimmed(listing, "title").unwrap_or(id).into(),
        owner: trimmed(listing, "channel").or(trimmed(listing, "uploader")).map(String::from),
        cover: cover(listing.list("thumbnails")).map(String::from).or(first),
        listed: entries.len(),
        total,
        // Without a count there is no telling a whole list from one that was cut off.
        complete: total.is_some_and(|total| entries.len() as u64 >= total),
        tracks,
    })
}

/// Reads a playlist, with the server's cookies when there are any, so that what only the account
/// they are of can see is there too.
pub async fn read(app: &'static App, id: &str) -> Result<Playlist> {
    if is_mix(id) {
        let reason = "A Mix is different every time it is opened, so it cannot be synced. Download it once instead.";
        return Err(Error::refused(200, reason));
    }
    let listing = downloads::list_flat(app, &address(id), None).await;
    let listing =
        listing.map_err(|reason| Error::refused(200, format!("yt-dlp could not read the playlist: {reason}")))?;
    parse(&listing, id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ID: &str = "PLabcdefghijklmnopqrstuvwxyz0123456";

    #[test]
    fn finds_the_playlist_in_a_link() {
        for link in [
            format!("https://www.youtube.com/playlist?list={ID}"),
            format!(" youtube.com/watch?v=aaaaaaaaaaa&list={ID}&index=2 "),
            format!("https://music.youtube.com/playlist?list={ID}&si=x"),
            format!("http://youtu.be/aaaaaaaaaaa?list={ID}"),
            format!("HTTPS://M.YouTube.com/playlist?list={ID}"),
        ] {
            assert_eq!(id_in(&link).as_deref(), Some(ID), "{link}");
        }
        for link in [
            "https://www.youtube.com/watch?v=aaaaaaaaaaa".to_string(),
            format!("https://example.com/playlist?list={ID}"),
            format!("ftp://www.youtube.com/playlist?list={ID}"),
            format!("https://www.youtube.com.example.com/playlist?list={ID}"),
            "https://www.youtube.com/playlist?list=a%2Fb".into(),
            "https://www.youtube.com/playlist?list=".into(),
            String::new(),
        ] {
            assert_eq!(id_in(&link), None, "{link}");
        }
    }

    #[test]
    fn tells_a_mix_and_music_from_other_playlists() {
        assert!(is_mix("RDaaaaaaaaaaa") && is_mix("RDMM") && !is_mix("RDCLAK5uy_x") && !is_mix(ID));
        assert!(is_music("", "RDCLAK5uy_x") && is_music("", "OLAK5uy_x"));
        assert!(is_music("music.youtube.com/playlist?list=x", ID));
        assert!(!is_music("https://www.youtube.com/playlist?list=x", ID));
    }

    #[test]
    fn reads_a_listing() {
        let listing = json!({
            "id": ID, "title": " Mine ", "channel": "", "uploader": "Me", "playlist_count": 6,
            "thumbnails": [
                {"url": "https://i.ytimg.com/a.jpg?sqp=1", "width": 100, "height": 50},
                {"url": "https://i.ytimg.com/b.jpg?x=1&sqp=1", "width": 200, "height": 100},
                {"url": "https://i.ytimg.com/maxresdefault.jpg", "width": 2000, "height": 1000},
            ],
            "entries": [
                {"id": "aaaaaaaaaaa", "title": "[Private video]", "duration": null},
                {"id": "bbbbbbbbbbb", "title": " One ", "channel": "Somebody", "duration": 61.4567},
                {"id": "bbbbbbbbbbb", "title": "Again"},
                {"id": "ccccccccccc", "ie_key": "YoutubeTab"},
                {"id": "short"},
                null,
            ],
        });
        let playlist = parse(&listing, ID).unwrap();
        assert_eq!((playlist.name.as_str(), playlist.owner.as_deref()), ("Mine", Some("Me")));
        assert_eq!(playlist.cover.as_deref(), Some("https://i.ytimg.com/b.jpg?x=1&sqp=1"));
        assert!(playlist.complete && playlist.listed == 6);
        let ids: Vec<_> = playlist.tracks.iter().map(|track| (track.id.as_str(), track.unavailable)).collect();
        assert_eq!(ids, [("aaaaaaaaaaa", true), ("bbbbbbbbbbb", false)]);
        assert_eq!(playlist.tracks[1].duration_ms, Some(61_457.0));
        assert!(parse(&listing, "PLother").is_err());

        let partial = parse(&json!({"entries": [{"id": "bbbbbbbbbbb"}], "playlist_count": 2}), ID).unwrap();
        assert!(!partial.complete);
        assert_eq!(partial.cover.as_deref(), Some("https://i.ytimg.com/vi/bbbbbbbbbbb/hqdefault.jpg"));
        assert!(!parse(&json!({"entries": []}), ID).unwrap().complete);
    }
}
