//! Playlists of other places that a playlist of the library is kept in step with. A sync has a
//! record, with its tracks and what became of each, and a task of its own that runs it.

mod run;
pub mod spotify;
mod task;
pub mod youtube;

pub use run::{download_finished, run};
pub use task::{give_task, of_task, remove, set_kind, set_up, with_details};

use crate::app::App;
use crate::db::Filter;
use crate::error::Result;
use crate::js::{self, Fields};
use crate::media::Kind;
use regex::Regex;
use serde_json::{Value, json};
use std::sync::LazyLock;
use url::Url;

/// Where a playlist is from.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Source {
    /// Its tracks are each looked for elsewhere, as yt-dlp cannot read them.
    Spotify,
    YouTube,
}

pub const SOURCES: [Source; 2] = [Source::Spotify, Source::YouTube];

impl Source {
    /// As a task's details and a download's options name it.
    pub fn key(self) -> &'static str {
        match self {
            Self::Spotify => "spotify",
            Self::YouTube => "youtube",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Spotify => "Spotify",
            Self::YouTube => "YouTube",
        }
    }

    fn table(self) -> &'static str {
        match self {
            Self::Spotify => "spotify_playlists",
            Self::YouTube => "youtube_playlists",
        }
    }

    /// The field of a sync with the playlist's id.
    fn id_field(self) -> &'static str {
        match self {
            Self::Spotify => "spotify_id",
            Self::YouTube => "youtube_id",
        }
    }

    /// The field of a playlist of the library that names the sync it follows.
    fn marker(self) -> &'static str {
        match self {
            Self::Spotify => "source_spotify_uid",
            Self::YouTube => "source_youtube_uid",
        }
    }

    /// What the log calls its tracks.
    fn tracks(self) -> &'static str {
        match self {
            Self::Spotify => "tracks",
            Self::YouTube => "videos",
        }
    }

    /// The id of the playlist a link is to, if it is to one.
    pub fn id_in(self, link: &str) -> Option<String> {
        match self {
            Self::Spotify => spotify::id_in(link),
            Self::YouTube => youtube::id_in(link),
        }
    }

    fn address(self, id: &str) -> String {
        match self {
            Self::Spotify => spotify::address(id),
            Self::YouTube => youtube::address(id),
        }
    }

    /// Reads the playlist as it is now. What it fails with is for whoever asked.
    pub async fn read(self, app: &'static App, id: &str) -> Result<Playlist> {
        match self {
            Self::Spotify => spotify::read(id).await,
            Self::YouTube => youtube::read(app, id).await,
        }
    }

    /// How the download list and the log name a track.
    fn title_of(self, track: &Value) -> String {
        let title = track.text("title").unwrap_or("");
        match track.filled("artist").filter(|_| self == Self::Spotify) {
            Some(artist) => format!("{artist} - {title}"),
            None => title.into(),
        }
    }

    /// The options of a track's download that are this source's own.
    fn options(self, sync: &str, track: &Value) -> Value {
        match self {
            // It is tagged as it is listed there, not as the video it was found as.
            Self::Spotify => json!({
                "spotifySyncUid": sync,
                "trackMetadata": {"title": track.value("title"), "artist": track.value("artist")},
            }),
            Self::YouTube => json!({}),
        }
    }

    async fn find(self, app: &App, uid: &str) -> Result<Option<Value>> {
        app.db.get(self.table(), &Filter::by("uid", uid)).await
    }
}

/// A playlist as its source lists it.
#[derive(Debug, PartialEq)]
pub struct Playlist {
    pub id: String,
    pub name: String,
    pub owner: Option<String>,
    pub cover: Option<String>,
    /// How many entries were read, those that are no tracks included.
    pub listed: usize,
    /// How many it has, where the source says.
    pub total: Option<u64>,
    /// Whether all of it was read. What is missing from a part is not known to have left.
    pub complete: bool,
    pub tracks: Vec<Track>,
}

#[derive(Debug, PartialEq, Clone, Default)]
pub struct Track {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub duration_ms: Option<f64>,
    /// Still listed, though there is nothing to download any more.
    pub unavailable: bool,
}

/// What the dialog shows of a playlist that was read.
pub fn describe_playlist(source: Source, playlist: &Playlist) -> Value {
    json!({
        "id": playlist.id,
        "url": source.address(&playlist.id),
        "name": playlist.name,
        "owner": playlist.owner,
        "cover_url": playlist.cover,
        "track_count": playlist.tracks.len(),
        "total": playlist.total,
        "complete": playlist.complete,
    })
}

/// What is shown of a sync, which is not its tracks.
pub fn describe(sync: &Value, owner_name: Option<&str>) -> Value {
    json!({
        "uid": sync.value("uid"),
        "url": sync.value("url"),
        "name": sync.value("name"),
        "type": sync.value("type"),
        "cover_url": sync.filled("cover_url"),
        "playlist_id": sync.filled("playlist_id"),
        "user_uid": sync.filled("user_uid"),
        "user_name": owner_name,
    })
}

/// What a sync downloads, by the name a request gives it.
pub fn kind_named(name: Option<&str>) -> Option<Kind> {
    [Kind::Audio, Kind::Video].into_iter().find(|kind| Some(kind.name()) == name)
}

/// The sync an account has of a playlist.
pub async fn find(app: &App, source: Source, id: &str, owner: Option<&str>) -> Result<Option<Value>> {
    let mut filter = Filter::by(source.id_field(), id);
    if app.config.multi_user() {
        filter = filter.and("user_uid", owner);
    }
    app.db.get(source.table(), &filter).await
}

/// The sync of a playlist, made if there is none, for this kind from now on. Says whether it was.
pub async fn set(
    app: &App,
    source: Source,
    playlist: &Playlist,
    kind: Kind,
    owner: Option<&str>,
    link: &str,
) -> Result<(Value, bool)> {
    // Two requests at once make one sync.
    let _turn = app.syncs.lock().await;
    let mut changes = json!({"type": kind.name()});
    if source == Source::YouTube {
        // The link decides, so syncing it again from another can change it.
        changes["youtube_music"] = youtube::is_music(link, &playlist.id).into();
    }
    if let Some(mut sync) = find(app, source, &playlist.id, owner).await? {
        if let Some(cover) = &playlist.cover {
            changes["cover_url"] = cover.as_str().into();
        }
        app.db.update(source.table(), &Filter::by("uid", sync.value("uid")), changes.clone()).await?;
        assign(&mut sync, changes);
        // The run that follows stores a new name, as it has the playlist of the library to rename.
        sync["name"] = playlist.name.as_str().into();
        return Ok((sync, false));
    }
    let mut sync = json!({
        "uid": js::uuid(),
        "url": source.address(&playlist.id),
        "name": playlist.name,
        "cover_url": playlist.cover,
        "user_uid": owner.filter(|_| app.config.multi_user()),
        "playlist_id": null,
        "tracks": [],
        "last_scan": null,
        "created": js::now_ms(),
    });
    sync[source.id_field()] = playlist.id.as_str().into();
    assign(&mut sync, changes);
    app.db.insert(source.table(), sync.clone()).await?;
    Ok((sync, true))
}

fn assign(record: &mut Value, changes: Value) {
    if let (Some(record), Value::Object(changes)) = (record.as_object_mut(), changes) {
        record.extend(changes);
    }
}

static SCHEME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new("(?i)^[a-z][a-z0-9+.-]*://").expect("the pattern is valid"));

/// The address in what somebody pasted, which may be without its scheme.
fn web_address(text: &str) -> Option<Url> {
    let text = js::trim(text);
    let url = if SCHEME.is_match(text) { Url::parse(text) } else { Url::parse(&format!("https://{text}")) };
    url.ok().filter(|url| ["http", "https"].contains(&url.scheme()))
}

/// Text of a field, without the space around it. None when there is none.
fn trimmed<'a>(of: &'a Value, field: &str) -> Option<&'a str> {
    of.text(field).map(js::trim).filter(|text| !text.is_empty())
}
