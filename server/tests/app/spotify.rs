//! Playlists that follow one on Spotify, whose tracks are looked for elsewhere.

use crate::harness::{App, each, list, text};
use crate::service::{Asked, Authority, Reply, Service};
use crate::site;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

const LIST: &str = "aaaaaaaaaaaaaaaaaaaa22";

fn link() -> String {
    format!("https://open.spotify.com/playlist/{LIST}")
}

/// The id of a video, of one letter.
fn id(letter: &str) -> String {
    letter.repeat(11)
}

/// A track of three minutes.
fn track(at: usize, title: &str, artist: &str) -> Value {
    json!({"uri": format!("spotify:track:{at:022}"), "title": title, "subtitle": artist, "duration": 180_000})
}

fn result(letter: &str, seconds: u32) -> Value {
    json!({"id": id(letter), "url": format!("https://www.youtube.com/watch?v={}", id(letter)), "duration": seconds})
}

struct Server {
    app: App,
    /// The tracks that are listed, and how many the playlist says it has.
    playlist: Arc<Mutex<(Vec<Value>, usize)>>,
    task: Value,
    _spotify: Service,
}

fn page(playlist: &Mutex<(Vec<Value>, usize)>, asked: &Asked) -> Reply {
    let (tracks, total) = playlist.lock().unwrap().clone();
    if asked.path == format!("/playlist/{LIST}") {
        return (200, None, format!(r#"<meta name="music:song_count" content="{total}"/>"#).into());
    }
    if asked.path != format!("/embed/playlist/{LIST}") {
        return (404, None, vec![]);
    }
    let cover = json!({"sources": [{"url": "https://i.example/cover", "width": 300, "height": 300}]});
    let entity = json!({"type": "playlist", "id": LIST, "name": "Mix", "subtitle": "Somebody", "trackList": tracks,
        "coverArt": cover});
    let data = json!({"props": {"pageProps": {"state": {"data": {"entity": entity}}}}});
    (200, None, format!(r#"<script id="__NEXT_DATA__" type="application/json">{data}</script>"#).into())
}

impl Server {
    fn start(tracks: Vec<Value>, videos: Value, searches: Value) -> Self {
        let authority = Authority::new();
        let playlist = Arc::new(Mutex::new((tracks.clone(), tracks.len())));
        let listed = playlist.clone();
        let spotify = Service::secure(&authority, &["open.spotify.com"], move |asked| page(&listed, asked));
        let (proxy, certificate) = (spotify.proxy(), spotify.certificate());
        let env = [("HTTPS_PROXY", proxy.as_str()), ("NODE_EXTRA_CA_CERTS", certificate.as_str())];
        let app = App::prepared(&env, |root| {
            site::install(root);
            site::write(root, json!({"videos": videos, "listings": searches}));
        });
        Self { app, playlist, task: Value::Null, _spotify: spotify }
    }

    #[track_caller]
    fn post(&self, route: &str, body: Value) -> Value {
        self.app.post(&format!("/api/{route}")).json(body).ok()
    }

    /// Waits until the sync is over, and gives its task.
    fn wait(&self) -> Value {
        let mut task = Value::Null;
        self.app.wait("the sync is over", || {
            task = self.post("getTask", json!({"task_key": self.task}))["task"].take();
            task["running"] == false && !task["last_ran"].is_null()
        });
        task
    }

    fn sync(&mut self, kind: &str) -> Value {
        let started = self.post("syncSpotifyPlaylist", json!({"url": link(), "type": kind}));
        assert_eq!(started["success"], true, "{started}");
        self.task = started["task_key"].clone();
        self.wait()
    }

    /// Runs the sync again, now that these tracks are listed of so many.
    fn sync_again(&self, tracks: &[Value], total: usize) -> Value {
        *self.playlist.lock().unwrap() = (tracks.to_vec(), total);
        assert_eq!(self.post("runTask", json!({"task_key": self.task}))["success"], true);
        self.wait()
    }

    fn records(&self, table: &str) -> Vec<Value> {
        list(&self.app.database()[table]).clone()
    }

    /// The titles in the playlist that the sync keeps, in its order.
    fn titles(&self) -> Vec<String> {
        let database = self.app.database();
        let files = list(&database["files"]);
        let title = |uid: &Value| Some(text(&files.iter().find(|file| file["uid"] == *uid)?["title"]));
        list(&database["playlists"][0]["uids"]).iter().filter_map(title).collect()
    }
}

fn counts(task: &Value) -> [Value; 5] {
    ["added", "tracks", "removed", "not_found", "failed"].map(|name| task["result"][name].clone())
}

#[test]
fn each_track_is_looked_for_until_one_can_be_downloaded() {
    let tracks = vec![track(1, "One", "A, Z"), track(2, "Two", "B"), track(3, "Three", "C")];
    let searches = json!({
        // An hour of it on repeat is not it.
        "ytsearch5:A - One": {"entries": [result("a", 3600), result("b", 200)]},
        "ytsearch5:B - Two": {"entries": [result("c", 180), result("d", 185)]},
        "ytsearch5:C - Three": {"entries": []},
    });
    let videos = json!({(id("c")): {"lookup_error": "Video unavailable"}});
    let mut server = Server::start(tracks.clone(), videos, searches);
    let read = server.post("getSpotifyPlaylist", json!({"url": link()}));
    assert_eq!(read["success"], true, "{read}");

    let task = server.sync("video");

    assert_eq!((counts(&task), &task["error"]), ([2, 2, 0, 1, 0].map(Value::from), &Value::Null), "{task}");
    assert_eq!(server.titles(), [format!("Video {}", id("b")), format!("Video {}", id("d"))]);
    assert_eq!(server.records("playlists")[0]["name"], "Mix");
    server.app.logged("so another match is looked for");

    // A track that is not listed may be among those that are not shown.
    let task = server.sync_again(&tracks[1..], 150);
    assert_eq!(counts(&task)[2], 0);
    server.app.logged("Spotify listed 2 of 150, so nothing was removed");
    assert_eq!(server.titles().len(), 2);
    // It has left once all are.
    let task = server.sync_again(&tracks[1..], 2);
    assert_eq!(counts(&task)[2], 1);
    assert_eq!(server.titles(), [format!("Video {}", id("d"))]);
}

#[test]
fn a_song_is_tagged_as_it_is_listed() {
    let searches = json!({"https://music.youtube.com/search?q=A%20One#songs": {"entries": [result("a", 180)]}});
    let mut server = Server::start(vec![track(1, "One", "A, Z")], json!({}), searches);
    let task = server.sync("audio");
    assert_eq!(counts(&task)[..2], [json!(1), json!(1)], "{task}");
    let path = text(&server.records("files")[0]["path"]);
    let arguments = ["-v", "error", "-of", "json", "-show_entries", "format_tags=title,artist", &path];
    let output = std::process::Command::new("ffprobe").args(arguments).output().unwrap();
    let tags: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(tags["format"]["tags"], json!({"title": "One", "artist": "A, Z"}));
    let url = format!("https://music.youtube.com/watch?v={}", id("a"));
    assert!(site::calls(&server.app.root).iter().any(|call| call.contains(&url)));
}

#[test]
fn it_stops_looking_when_searches_keep_failing() {
    let tracks = ["One", "Two", "Three", "Four", "Five"];
    let tracks = tracks.iter().enumerate().map(|(at, title)| track(at, title, "A")).collect();
    let mut server = Server::start(tracks, json!({}), json!({}));
    let task = server.sync("video");
    assert!(text(&task["error"]).contains("searches kept failing"), "{task}");
    assert_eq!(counts(&task)[4], 3);
    let tried: Vec<_> =
        site::calls(&server.app.root).into_iter().filter(|call| call.last().unwrap().starts_with("ytsearch")).collect();
    assert_eq!(tried.len(), 3);

    let album = json!({"url": link().replace("playlist", "album")});
    server.app.post("/api/syncSpotifyPlaylist").json(album).expect(400);
    let missing = server.post("getSpotifyPlaylist", json!({"url": link().replace("aaaa22", "bbbb22")}));
    assert!(text(&missing["error"]).contains("no public playlist"), "{missing}");
    assert_eq!(each(&json!(server.records("spotify_playlists")), "name"), ["Mix"]);
}

#[test]
fn tracks_that_are_the_same_video_share_it_and_its_link_is_kept() {
    let tracks = vec![track(1, "One", "A"), track(2, "One", "A"), track(3, "Two", "B")];
    let found = json!({"entries": [result("a", 180)]});
    let searches = json!({"ytsearch5:A - One": found, "ytsearch5:B - Two": {"held": true}});
    let mut server = Server::start(tracks.clone(), json!({}), searches.clone());
    let begin = |server: &Server| {
        let started = server.post("syncSpotifyPlaylist", json!({"url": link(), "type": "video"}));
        (started["task_key"].clone(), started["created"] == true, started["sync"]["cover_url"].clone())
    };
    let (task, created, cover) = begin(&server);
    assert_eq!((created, cover), (true, json!("https://i.example/cover")));
    server.task = task;
    server.app.wait("the video is there", || server.records("files").len() == 1);
    server.app.wait("the last is looked for", || {
        site::calls(&server.app.root).iter().any(|call| call.contains(&"ytsearch5:B - Two".into()))
    });

    // It ends without a word when it is not synced any more, as a search is under way.
    assert_eq!(server.post("removeSpotifySync", json!({"task_key": server.task}))["success"], true);
    site::write(&server.app.root, json!({"listings": {"ytsearch5:A - One": found}}));
    let asked = || site::calls(&server.app.root).iter().filter(|call| call.last().unwrap().contains("search")).count();

    // Synced anew, it finds the file there is for both. Without it, it need not search again.
    let (task, created, _) = begin(&server);
    assert!(created);
    server.task = task;
    assert_eq!(counts(&server.wait())[..2], [json!(2), json!(2)]);
    let file = server.records("files")[0]["uid"].clone();
    assert_eq!(server.app.post("/api/deleteFile").json(json!({"uid": file})).ok(), true);
    let before = asked();
    assert!(!begin(&server).1);
    server.app.wait("the video is there again", || server.records("files").iter().any(|other| other["uid"] != file));
    server.wait();
    assert_eq!(asked(), before + 1, "only for the one that was not found");
}

#[test]
fn a_page_that_cannot_be_read_is_told_of() {
    let id = |letter: &str| letter.repeat(22);
    let authority = Authority::new();
    let tracks = [track(1, "One", "A")];
    let spotify = Service::secure(&authority, &["open.spotify.com"], move |asked| {
        let id = asked.path.rsplit('/').next().unwrap();
        let entity = json!({"type": "playlist", "id": id, "name": "Mix", "trackList": tracks});
        let data = json!({"props": {"pageProps": {"state": {"data": {"entity": entity}}}}});
        match (asked.path.starts_with("/embed/"), &id[..1]) {
            (true, "a") | (false, "b") => (500, None, vec![]),
            // More than a page may be.
            (false, "c") => (200, None, vec![b' '; 9 << 20]),
            _ => (200, None, format!(r#"<script id="__NEXT_DATA__" type="application/json">{data}</script>"#).into()),
        }
    });
    let env = [("HTTPS_PROXY", spotify.proxy()), ("NODE_EXTRA_CA_CERTS", spotify.certificate())];
    let env = env.each_ref().map(|(name, value)| (*name, value.as_str()));
    let app = App::with(&[&env[..], &[("ytdl_logger_level", "verbose")]].concat());
    let read = |id: String| {
        let url = format!("https://open.spotify.com/playlist/{id}");
        app.post("/api/getSpotifyPlaylist").json(json!({"url": url})).ok()
    };
    assert_eq!(read(id("a"))["error"], "Spotify answered with HTTP 500.");
    // Its own page only says how many tracks there are.
    for letter in ["b", "c"] {
        let playlist = read(id(letter))["playlist"].take();
        assert_eq!([&playlist["track_count"], &playlist["total"]], [&json!(1), &Value::Null], "{playlist}");
    }
    app.logged("Could not read how many tracks Spotify playlist cccccccccccccccccccccc has: ");
}
