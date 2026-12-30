//! Playlists of the library that follow one from elsewhere.

use crate::deleting::lock;
use crate::gpu::Gpu;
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
        let server = Self::begin(&[], videos, playlist, kind);
        server.wait();
        server
    }

    fn begin(env: &[(&str, &str)], videos: Value, playlist: Value, kind: &str) -> Self {
        let app = App::prepared(env, |root| {
            site::install(root);
            site::set(root, videos, json!({LIST: playlist}));
        });
        let mut server = Self { app, task: String::new() };
        let started = server.post("syncYouTubePlaylist", json!({"url": link(), "type": kind}));
        assert_eq!((&started["success"], &started["created"]), (&json!(true), &json!(true)));
        server.task = text(&started["task_key"]);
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

#[test]
fn what_leaves_while_it_waits_in_the_queue_is_dropped() {
    let tools = Gpu::new(json!({}));
    let env = [("FFPROBE_PATH", tools.prober()), ("ytdl_max_concurrent_downloads", "5".into())];
    let env = env.each_ref().map(|(name, value)| (*name, value.as_str()));
    let held = json!({A: {"held": true}, B: {"held": true}});
    let server = Server::begin(&env, held, json!([A, B, C]), "video");
    let download = |id: &str| {
        let queue = server.records("download_queue");
        queue.iter().find(|download| text(&download["url"]).ends_with(id)).cloned().unwrap_or_default()
    };
    // It does not wait for downloads that are paused.
    for id in [A, B] {
        server.app.wait("it is under way", || download(id)["running"] == true);
        assert_eq!(server.post("pauseDownload", json!({"download_uid": download(id)["uid"]}))["success"], true);
    }
    server.wait();
    assert_eq!(server.titles(), of(&[C]));

    // One is cleared, and the other is as good as done and can no longer be stopped.
    tools.set(json!({"held": [A]}));
    server.set(json!({}), json!([D]));
    assert_eq!(server.post("clearDownload", json!({"download_uid": download(B)["uid"]}))["success"], true);
    assert_eq!(server.post("resumeDownload", json!({"download_uid": download(A)["uid"]}))["success"], true);
    server.app.wait("its file is looked at", || tools.was_asked(&[A]));
    lock(&server.app.root, "video", true);
    server.post("runTask", json!({"task_key": server.task}));
    server.app.logged("could not delete the file of 'Video ccccccccccc', which left the playlist.");
    lock(&server.app.root, "video", false);
    tools.set(json!({}));
    let result = server.wait()["result"].take();
    assert_eq!((&result["listed"], &result["removed"], &result["deleted"]), (&json!(1), &json!(2), &json!(0)));
    server.app.wait("what was left goes too", || {
        server.sync();
        !server.app.root.has(&format!("video/Video {A}.mp4"))
    });
    assert_eq!(server.titles(), of(&[D]));
}

#[test]
fn it_can_end_while_a_video_is_downloaded() {
    let begin = || {
        let server = Server::begin(&[], json!({A: {"held": true}}), json!([A]), "video");
        server.app.wait("the video is downloaded", || {
            list(&server.app.database()["download_queue"]).iter().any(|download| download["running"] == true)
        });
        server
    };
    // It wants audio by now, which the next run gets.
    let changed = begin();
    let options = json!({"task_key": changed.task, "new_options": {"type": "audio"}});
    assert_eq!(changed.post("updateTaskOptions", options)["success"], true);
    changed.set(json!({}), json!([A]));
    changed.wait();
    assert_eq!((changed.titles(), changed.records("files").len()), (of(&[A]), 1));
    assert_eq!(changed.sync()["added"], 1);
    let playlist = &changed.records("playlists")[0]["uids"][0];
    assert!(changed.records("files").iter().any(|file| file["uid"] == *playlist && file["isAudio"] == true));

    let removed = begin();
    let sync = removed.post("getYouTubePlaylist", json!({"url": link()}));
    assert_eq!([&sync["playlist"]["name"], &sync["sync"]["type"]], [LIST, "video"]);
    assert_eq!(removed.post("removeYouTubeSync", json!({"task_key": removed.task}))["success"], true);
    removed.set(json!({}), json!([A]));
    removed.app.wait("the video is there", || removed.records("files").len() == 1);
    assert_eq!((removed.records("playlists"), removed.records("youtube_playlists")), (vec![], vec![]));
    // There is none to remove or to change any more.
    let nothing = json!({"task_key": "youtube_playlist_nothing", "new_options": {"type": "audio"}});
    assert_eq!(removed.post("removeYouTubeSync", nothing.clone())["success"], true);
    assert_eq!(removed.post("updateTaskOptions", nothing)["success"], false);
}

#[test]
fn a_file_that_is_deleted_is_downloaded_again() {
    let server = Server::start(json!({}), json!([A]), "video");
    assert_eq!(server.app.post("/api/deleteFile").json(json!({"uid": server.uid(&of(&[A])[0])})).ok(), true);
    assert_eq!(server.sync()["added"], 1);
    // Syncing it again from its link runs the sync there is.
    let again = server.post("syncYouTubePlaylist", json!({"url": link(), "type": "video"}));
    assert_eq!((&again["created"], &again["task_key"]), (&json!(false), &json!(server.task)));
    server.wait();
    assert_eq!(server.titles(), of(&[A]));
}

#[test]
fn syncs_are_taken_up_again_as_the_server_starts() {
    let sync = |uid: &str, more: Value| {
        let mut sync = json!({"uid": uid, "youtube_id": LIST, "url": link(), "name": uid, "type": "video"});
        crate::harness::merge(&mut sync, more);
        sync
    };
    let task = |uid: &str| {
        json!({"key": format!("youtube_playlist_{uid}"), "title": "Before", "running": true, "confirming": true,
            "last_ran": null, "schedule": null, "options": {"type": "audio"}})
    };
    let twice = json!([{"id": A, "title": "Before", "listed": true}, {"id": A, "title": "After", "listed": true}]);
    let app = App::with_library(&[], |root| {
        site::install(root);
        site::set(root, json!({}), json!({LIST: [A]}));
        json!({
            "youtube_playlists": [sync("bare", json!({})), sync("twice", json!({"tracks": twice})), sync("new", json!({}))],
            "tasks": [task("bare"), task("twice"), task("gone")],
        })
    });
    let tasks = app.post("/api/getTasks").json(json!({})).ok()["tasks"].take();
    let titles = list(&tasks).iter().filter(|task| text(&task["key"]).starts_with("youtube_playlist_"));
    let titles: Vec<_> = titles.map(|task| text(&task["title"])).collect();
    assert_eq!(crate::harness::sorted(titles), ["bare", "new", "twice"].map(|uid| format!("YouTube: {uid}")));
    let mut server = Server { app, task: String::new() };
    for uid in ["bare", "twice"] {
        server.task = format!("youtube_playlist_{uid}");
        assert_eq!(server.sync()["tracks"], 1);
    }
}

#[test]
fn each_account_has_its_own_syncs() {
    const OTHER: &str = "PLbbbbbbbbbb";
    let app = App::prepared(&[("ytdl_multi_user_mode", "true")], |root| {
        site::install(root);
        site::set(root, json!({}), json!({LIST: [A, B], OTHER: [B]}));
    });
    let [admin, alice] = ["admin", "alice"].map(|name| app.join(name));
    let post = |who: &str, route: &str, body: Value| app.post(&format!("/api/{route}")).jwt(who).json(body).ok();
    let task = |key: &str| {
        let tasks = post(&admin, "getTasks", json!({}))["tasks"].take();
        list(&tasks).iter().find(|task| task["key"] == key).cloned().unwrap()
    };
    let ended = |key: &str| {
        app.wait("the sync is over", || {
            let task = task(key);
            task["running"] == false && !task["last_ran"].is_null()
        });
        task(key)
    };
    let sync = |who: &str, id: &str| {
        let url = format!("https://www.youtube.com/playlist?list={id}");
        let started = post(who, "syncYouTubePlaylist", json!({"url": url, "type": "video"}));
        assert_eq!(started["created"], true, "{started}");
        let key = text(&started["task_key"]);
        ended(&key);
        key
    };
    let (key, _) = (sync(&alice, LIST), sync(&alice, OTHER));
    sync(&admin, LIST);
    assert_eq!(task(&key)["youtube"]["user_name"], "alice");
    let files = |of: &str| {
        let files = app.database()["files"].take();
        let titles = list(&files).iter().filter(|file| file["user_uid"] == of).map(|file| text(&file["title"]));
        crate::harness::sorted(titles.collect::<Vec<_>>())
    };
    assert_eq!((files("alice"), files("admin")), (of(&[A, B]), of(&[A, B])));

    // What another sync of hers has stays, as does what is somebody else's.
    site::set(&app.root, json!({}), json!({LIST: [C], OTHER: [B]}));
    let run = || {
        let before = task(&key)["last_ran"].take();
        assert_eq!(post(&admin, "runTask", json!({"task_key": key}))["success"], true);
        app.wait("it has run", || task(&key)["last_ran"] != before);
        ended(&key)
    };
    assert_eq!(run()["result"]["deleted"], 1);
    assert_eq!((files("alice"), files("admin")), (of(&[B, C]), of(&[A, B])));

    post(&admin, "deleteUser", json!({"uid": "alice"}));
    assert_eq!(run()["error"], "The account this playlist was synced for no longer exists.");
}
