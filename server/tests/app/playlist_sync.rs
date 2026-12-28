//! Playlists of the library that follow one from elsewhere.

use crate::harness::{App, each, list, text};
use crate::site;
use serde_json::{Value, json};

const LIST: &str = "PLaaaaaaaaaa";
const A: &str = "aaaaaaaaaaa";
const B: &str = "bbbbbbbbbbb";
const C: &str = "ccccccccccc";
const D: &str = "ddddddddddd";

fn link() -> String {
    format!("https://www.youtube.com/playlist?list={LIST}")
}

struct Server {
    app: App,
    /// The key of the sync's task.
    task: String,
}

impl Server {
    /// Syncs a playlist and waits for that to end.
    fn start(videos: Value, playlist: Value, kind: &str) -> Self {
        let app = App::prepared(&[], |root| {
            site::install(root);
            site::set(root, videos, json!({LIST: playlist}));
        });
        let mut server = Self { app, task: String::new() };
        let started = server.post("syncYouTubePlaylist", json!({"url": link(), "type": kind}));
        assert_eq!((&started["success"], &started["created"]), (&json!(true), &json!(true)));
        server.task = text(&started["task_key"]);
        server.wait();
        server
    }

    #[track_caller]
    fn post(&self, route: &str, body: Value) -> Value {
        self.app.post(&format!("/api/{route}")).json(body).ok()
    }

    fn set(&self, videos: Value, playlist: Value) {
        site::set(&self.app.root, videos, json!({LIST: playlist}));
    }

    fn task(&self) -> Value {
        self.post("getTask", json!({"task_key": self.task}))["task"].take()
    }

    fn wait(&self) -> Value {
        let mut task = Value::Null;
        self.app.wait("the sync is over", || {
            task = self.task();
            task["running"] == false && !task["last_ran"].is_null()
        });
        task
    }

    /// Runs the sync again, and gives what it came to.
    fn sync(&self) -> Value {
        assert_eq!(self.post("runTask", json!({"task_key": self.task}))["success"], true);
        let task = self.wait();
        assert_eq!(task["error"], Value::Null, "{}", self.app.output());
        task["result"].clone()
    }

    fn records(&self, table: &str) -> Vec<Value> {
        list(&self.app.database()[table]).clone()
    }

    /// The titles in the playlist that the sync keeps.
    fn titles(&self) -> Vec<String> {
        let sync = &self.records("youtube_playlists")[0];
        let playlists = self.records("playlists");
        let Some(playlist) = playlists.iter().find(|playlist| playlist["id"] == sync["playlist_id"]) else {
            return vec![];
        };
        let files = self.records("files");
        let title = |uid: &Value| text(&files.iter().find(|file| file["uid"] == *uid).unwrap()["title"]);
        list(&playlist["uids"]).iter().map(title).collect()
    }

    fn uid(&self, title: &str) -> Value {
        self.records("files").iter().find(|file| file["title"] == title).unwrap()["uid"].clone()
    }
}

/// The titles of some videos.
fn of(ids: &[&str]) -> Vec<String> {
    ids.iter().map(|id| format!("Video {id}")).collect()
}

#[test]
fn a_playlist_follows_the_one_it_is_synced_with() {
    let server = Server::start(json!({}), json!({"title": "Mine", "ids": [A, B, C]}), "video");
    let task = server.task();
    let counts =
        ["listed", "added", "removed", "tracks", "failed", "complete"].map(|name| task["result"][name].clone());
    assert_eq!(counts, [json!(3), json!(3), json!(0), json!(3), json!(0), json!(true)]);
    assert_eq!(task["youtube"]["name"], "Mine");
    assert_eq!(server.titles(), of(&[A, B, C]));
    assert_eq!(server.records("playlists")[0]["name"], "Mine");

    // One is in a playlist somebody made, which keeps its file when it leaves.
    let (kept, dropped) = (server.uid(&of(&[A])[0]), server.uid(&of(&[B])[0]));
    server.post("createPlaylist", json!({"playlistName": "By hand", "uids": [kept]}));
    server.set(json!({}), json!({"title": "Renamed", "ids": [D, C]}));
    let result = server.sync();
    let counts = ["listed", "added", "removed", "deleted"].map(|name| result[name].clone());
    assert_eq!(counts, [2, 1, 2, 1].map(Value::from));
    assert_eq!(server.titles(), of(&[D, C]));
    let playlists = server.records("playlists");
    assert_eq!(playlists.iter().map(|playlist| text(&playlist["name"])).collect::<Vec<_>>(), ["Renamed", "By hand"]);
    let files = server.records("files");
    assert!(files.iter().any(|file| file["uid"] == kept) && !files.iter().any(|file| file["uid"] == dropped));
    assert!(
        server.app.root.has(&format!("video/Video {A}.mp4")) && !server.app.root.has(&format!("video/Video {B}.mp4"))
    );

    // A list that is empty or not all there says nothing of what left.
    for playlist in [json!([]), json!({"title": "Renamed", "ids": [D], "count": 2})] {
        server.set(json!({}), playlist);
        let result = server.sync();
        assert_eq!((&result["removed"], &result["complete"]), (&json!(0), &json!(result["listed"] == 0)));
        assert_eq!(server.records("files").len(), 3);
    }

    // What there is stays once it is not synced any more.
    assert_eq!(server.post("removeYouTubeSync", json!({"task_key": server.task}))["success"], true);
    assert_eq!((server.records("youtube_playlists").len(), server.records("files").len()), (0, 3));
    assert!(server.records("playlists").iter().any(|playlist| playlist["name"] == "Renamed"));
}

#[test]
fn a_video_that_fails_joins_the_playlist_once_it_can_be_had() {
    let gone = json!({"listed": {"id": C, "title": "[Private video]"}, "lookup_error": "Private video"});
    let failing = json!({A: {"download_error": "HTTP Error 403: Forbidden"}, C: gone});
    let server = Server::start(failing, json!([A, B, C]), "video");
    let result = &server.task()["result"];
    let counts = ["tracks", "failed", "unavailable"].map(|name| result[name].clone());
    assert_eq!(counts, [1, 1, 1].map(Value::from));
    assert_eq!(server.titles(), of(&[B]));

    // Its download can be started again without the sync, and it goes where it belongs.
    server.set(json!({}), json!([A, B, C]));
    let queue = server.records("download_queue");
    let failed = queue.iter().find(|download| !download["error"].is_null()).unwrap();
    let restarted = server.post("restartDownload", json!({"download_uid": failed["uid"]}));
    assert_eq!(restarted["success"], true);
    server.app.wait("the video joined", || server.titles() == of(&[A, B]));

    // The next run has only the one that was private left to get.
    let result = server.sync();
    assert_eq!((&result["added"], &result["tracks"]), (&json!(1), &json!(3)));
    assert_eq!(server.titles(), of(&[A, B, C]));
}

#[test]
fn what_the_library_had_is_used_and_never_deleted() {
    let server = Server::start(json!({}), json!([A]), "video");
    server.post("downloadFile", json!({"url": format!("https://www.youtube.com/watch?v={B}")}));
    server.app.wait("the video is there", || server.records("files").len() == 2);
    server.set(json!({}), json!([A, B]));
    assert_eq!(server.sync()["added"], 1);
    assert_eq!(server.titles(), of(&[A, B]));
    assert_eq!(server.records("files").len(), 2);

    server.set(json!({}), json!([A]));
    let result = server.sync();
    assert_eq!((&result["removed"], &result["deleted"]), (&json!(1), &json!(0)));
    assert_eq!((server.titles(), server.records("files").len()), (of(&[A]), 2));
}

#[test]
fn another_kind_replaces_what_there_was_in_the_playlist() {
    let server = Server::start(json!({}), json!([A, B]), "video");
    let options = json!({"task_key": server.task, "new_options": {"type": "audio"}});
    assert_eq!(server.post("updateTaskOptions", options)["success"], true);
    assert_eq!(server.sync()["added"], 2);
    let files = server.records("files");
    let playlist = &server.records("playlists")[0];
    let audio: Vec<_> = files.iter().filter(|file| file["isAudio"] == true).map(|file| text(&file["uid"])).collect();
    let mut listed: Vec<_> = list(&playlist["uids"]).iter().map(text).collect();
    listed.sort();
    assert_eq!(listed, crate::harness::sorted(audio));
    assert_eq!(server.titles(), of(&[A, B]));
}

#[test]
fn a_link_that_cannot_be_synced_is_refused() {
    let app = App::prepared(&[], site::install);
    let sync = |body: Value| app.post("/api/syncYouTubePlaylist").json(body);
    sync(json!({"url": "https://example.com/playlist?list=x", "type": "video"})).expect(400);
    sync(json!({"url": link(), "type": "picture"})).expect(400);
    let missing = sync(json!({"url": link(), "type": "video"})).ok();
    assert_eq!(missing["success"], false);
    assert!(text(&missing["error"]).contains("The playlist does not exist"), "{missing}");
    let mix = sync(json!({"url": format!("https://www.youtube.com/watch?v={A}&list=RD{A}"), "type": "video"})).ok();
    assert!(text(&mix["error"]).starts_with("A Mix is different"), "{mix}");
    assert_eq!(each(&app.database()["youtube_playlists"], "uid"), [""; 0]);
}
