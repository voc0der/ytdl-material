//! The images along the seek bar: the task that makes them, and who is given them.

use crate::cleanup::known;
use crate::gpu::Gpu;
use crate::harness::{Answer, App, Call, Folder, Sample, list, merge, text};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::process::Command;
use std::time::{Duration, SystemTime};

/// ffmpeg with an Nvidia GPU, as far as the server can tell. It writes down what it is asked,
/// passes the checks of the GPU's encoder and decoder, and decodes without the GPU what it is told
/// to decode on it, other than one file, which that GPU cannot. Another gives it no pictures from
/// its keyframes, which with the real one depends on its version.
const FFMPEG_WITH_GPU: &str = r#"#!/bin/sh
echo "$*" >> "$FAKE_FFMPEG_LOG"
case "$*" in
    *h264_nvenc*) exit 0;;
    *"-hwaccel cuda"*bob-clip*) echo 'No decoder surfaces left' >&2; exit 1;;
    *"-skip_frame nokey"*alice-other*) exit 0;;
esac
for argument; do
    shift
    case "$argument" in -hwaccel|cuda) ;; *) set -- "$@" "$argument";; esac
done
exec "$REAL_FFMPEG" "$@"
"#;

const TASK: &str = "generate_trickplay";
const LOG: &str = "ffmpeg.log";
const IMAGES: &str = "appdata/trickplay";

struct Library {
    app: App,
    /// Where that ffmpeg and what it writes down are.
    tools: Folder,
    tokens: HashMap<&'static str, String>,
}

/// alice has two videos and a song, and bob has a copy of one of the videos.
fn library() -> Library {
    let ffmpeg = std::env::var("FFMPEG_PATH").unwrap_or("ffmpeg".into());
    let tools = Folder::new();
    let (program, log) = (tools.write_program("ffmpeg", FFMPEG_WITH_GPU), tools.write(LOG, ""));
    let env = [
        ("ytdl_multi_user_mode", "true"),
        ("ytdl_max_concurrent_downloads", "0"),
        ("ytdl_enable_trickplay", "true"),
        ("ytdl_trickplay_quality", "4"),
        ("ytdl_transcoding", "nvenc"),
        ("FFMPEG_PATH", program.to_str().unwrap()),
        ("REAL_FFMPEG", &ffmpeg),
        ("FAKE_FFMPEG_LOG", log.to_str().unwrap()),
    ];
    let app = App::prepared(&env, |root| {
        let clip = json!({"id": "alice-clip", "title": "clip"});
        let clip = root.add_sample("users/alice/video", Sample::Video, "alice-clip", clip);
        // Nine seconds, upright, with a keyframe every two.
        let source = "testsrc2=size=360x640:rate=10:duration=9";
        let made = Command::new(&ffmpeg)
            .args(["-v", "error", "-y", "-f", "lavfi", "-i", source, "-c:v", "libx264", "-preset", "ultrafast"])
            .args(["-pix_fmt", "yuv420p", "-g", "20"])
            .arg(&clip)
            .status();
        assert!(made.unwrap().success());
        let other = json!({"id": "alice-other", "title": "other"});
        root.add_sample("users/alice/video", Sample::Video, "alice-other", other);
        root.add_sample("users/alice/audio", Sample::Audio, "alice-song", json!({"id": "alice-song", "title": "song"}));
        let bobs =
            root.add_sample("users/bob/video", Sample::Video, "bob-clip", json!({"id": "bob-clip", "title": "bob"}));
        std::fs::copy(&clip, bobs).unwrap();
    });
    let tokens = ["admin", "alice", "bob"].map(|name| (name, app.join(name))).into();
    let library = Library { app, tools, tokens };
    library.post("admin", "/api/runTask", json!({"task_key": "missing_db_records"}));
    // The check of the GPU goes on after the server has started.
    library.app.logged("Decoding will use the GPU");
    library
}

impl Library {
    #[track_caller]
    fn post(&self, user: &str, route: &str, body: Value) -> Value {
        self.app.post(route).jwt(&self.tokens[user]).json(body).ok()
    }

    /// The files of alice and bob, by title.
    fn files(&self) -> HashMap<String, Value> {
        let lists = [("alice", "mp4s"), ("alice", "mp3s"), ("bob", "mp4s")].map(|(user, kind)| {
            let route = if kind == "mp4s" { "/api/getMp4s" } else { "/api/getMp3s" };
            self.app.get(route).jwt(&self.tokens[user]).ok()[kind].take()
        });
        lists.iter().flat_map(list).map(|file| (text(&file["title"]), file.clone())).collect()
    }

    fn task(&self) -> Option<Value> {
        let tasks = self.post("admin", "/api/getTasks", json!({}));
        list(&tasks["tasks"]).iter().find(|task| task["key"] == TASK).cloned()
    }

    /// Runs the task with these options changed, and gives it as it is afterwards.
    fn run(&self, options: Value) -> Value {
        let mut all = self.task().unwrap()["options"].take();
        merge(&mut all, options);
        self.post("admin", "/api/updateTaskOptions", json!({"task_key": TASK, "new_options": all}));
        assert_eq!(self.post("admin", "/api/runTask", json!({"task_key": TASK})), json!({"success": true}));
        self.app.wait("the task ends", || self.task().unwrap()["running"] == false);
        self.task().unwrap()
    }

    fn sheet(&self, query: &[(&str, &str)]) -> Call<'_> {
        query.iter().fold(self.app.get("/api/trickplay"), |call, (name, value)| call.query(name, value))
    }

    #[track_caller]
    fn sheet_for(&self, user: &str, query: &[(&str, &str)], status: u16) -> Answer {
        self.sheet(query).jwt(&self.tokens[user]).expect(status)
    }

    /// What ffmpeg was asked to make images with since the last time.
    fn asked(&self) -> Vec<String> {
        let log = self.tools.read(LOG);
        self.tools.write(LOG, "");
        log.lines().filter(|line| line.contains("tile=")).map(String::from).collect()
    }

    fn folders(&self) -> Vec<String> {
        if self.app.root.has(IMAGES) { self.app.root.list(IMAGES) } else { vec![] }
    }
}

fn uid(file: &Value) -> String {
    text(&file["uid"])
}

#[test]
fn there_are_none_until_the_task_runs_which_is_only_when_asked_to() {
    let library = library();

    let task = library.task().unwrap();
    assert_eq!((&task["title"], &task["schedule"]), (&json!("Trickplay"), &Value::Null));
    assert_eq!(task["options"], json!({"auto_confirm": false, "redo_all": false, "delete_all": false}));
    let clip = &library.files()["clip"];
    assert!(clip["trickplay"].is_null());
    library.sheet_for("alice", &[("uid", &uid(clip)), ("sheet", "0")], 404);
}

#[test]
fn every_video_gets_them_on_the_gpu_where_that_can_decode_it() {
    let library = library();
    library.asked();

    let task = library.run(json!({}));

    assert_eq!((&task["result"], &task["error"]), (&json!({"generated": 3, "skipped": 0, "failed": 0}), &Value::Null));
    let files = library.files();
    let mut shown = files["clip"]["trickplay"].clone();
    for field in ["made_at", "source_size", "source_modified"] {
        assert!(shown.as_object_mut().unwrap().remove(field).unwrap().as_f64().unwrap() > 0.0);
    }
    assert_eq!(shown, json!({"interval": 2, "count": 5, "columns": 5, "rows": 1, "width": 180, "height": 320}));
    let other = &files["other"]["trickplay"];
    assert_eq!([&other["count"], &other["width"], &other["height"]], [1, 320, 240]);
    assert!(files["song"]["trickplay"].is_null());

    let asked = library.asked();
    let of = |name: &str| asked.iter().filter(|line| line.contains(name)).collect::<Vec<_>>();
    let clip = of("alice-clip");
    assert_eq!(clip.len(), 1, "{clip:?}");
    assert!(clip[0].contains("-hwaccel cuda -skip_frame nokey -i ") && clip[0].contains("alice-clip.mp4 "), "{clip:?}");
    assert!(clip[0].contains("-q:v 20 "), "quality 4 of 10: {clip:?}");
    // The GPU turned bob's down, and the CPU decoded it instead.
    assert_eq!(of("bob-clip").iter().map(|line| line.contains("-hwaccel")).collect::<Vec<_>>(), [true, false]);
    // Its keyframes gave no picture, so in the end every frame was looked at.
    let other = of("alice-other").iter().map(|line| line.contains("-skip_frame")).collect::<Vec<_>>();
    assert_eq!(other, [true, true, false]);
    library.app.logged("3 video(s), 1 of them on the GPU");
    assert_eq!(library.folders().len(), 3);
}

#[test]
fn a_sheet_is_for_whoever_may_watch_the_video() {
    let library = library();
    library.run(json!({}));
    let files = library.files();
    let clip = uid(&files["clip"]);
    let wanted = [("uid", clip.as_str()), ("sheet", "0")];
    let as_alices = [wanted[0], wanted[1], ("library", "alice")];

    let sheet = library.sheet_for("alice", &wanted, 200);
    assert_eq!((sheet.header("content-type"), &sheet.body[..2]), ("image/jpeg", &[0xff, 0xd8][..]));
    library.sheet_for("bob", &wanted, 404);
    library.sheet(&wanted).expect(401);

    library.post("alice", "/api/setLibrarySharing", json!({"enabled": true}));
    library.sheet_for("bob", &as_alices, 200);
    library.post("alice", "/api/setLibrarySharing", json!({"enabled": false}));
    library.sheet_for("bob", &as_alices, 403);

    let shadow = |shadow: Value| {
        library.post("admin", "/api/updateUser", json!({"change_object": {"uid": "bob", "shadow": shadow}}));
    };
    shadow(json!({"target_uid": "alice", "access": "read_only"}));
    library.sheet_for("bob", &wanted, 200);
    shadow(Value::Null);
    library.sheet_for("bob", &wanted, 404);
}

#[test]
fn a_share_link_opens_those_of_what_was_shared_alone() {
    let library = library();
    library.run(json!({}));
    let files = library.files();
    let (clip, other, bobs) = (uid(&files["clip"]), uid(&files["other"]), uid(&files["bob"]));
    let ask = |query: &[(&str, &str)], status: u16| {
        let query = [query, &[("sheet", "0")]].concat();
        library.sheet(&query).expect(status);
    };

    ask(&[("uuid", "alice"), ("uid", &clip)], 401);
    library.post("alice", "/api/enableSharing", json!({"uid": clip, "is_playlist": false}));
    let made = library.post("alice", "/api/createPlaylist", json!({"playlistName": "list", "uids": [other]}));
    let playlist = text(&made["new_playlist"]["id"]);
    library.post("alice", "/api/enableSharing", json!({"uid": playlist, "is_playlist": true}));

    ask(&[("uuid", "alice"), ("uid", &clip)], 200);
    ask(&[("uuid", "alice"), ("uid", &other)], 401);
    ask(&[("uuid", "alice"), ("uid", &other), ("playlist_id", &playlist)], 200);
    ask(&[("uuid", "bob"), ("uid", &bobs)], 401);
    // On a playlist's link that names no file.
    ask(&[("uuid", "alice"), ("playlist_id", &playlist)], 404);
}

#[test]
fn there_is_nothing_by_another_number_or_for_what_is_not_a_file() {
    let library = library();
    library.run(json!({}));
    let files = library.files();
    let (clip, song) = (uid(&files["clip"]), uid(&files["song"]));

    for number in ["1", "99", "-1", "0.5", "../0", "x", "", "00000000"] {
        library.sheet_for("alice", &[("uid", &clip), ("sheet", number)], 404);
    }
    library.sheet_for("alice", &[("uid", &clip)], 404);
    for uid in ["no-such-file", "", &song] {
        library.sheet_for("alice", &[("uid", uid), ("sheet", "0")], 404);
    }
    library.sheet_for("alice", &[("uid[$ne]", "x"), ("sheet", "0")], 404);
}

#[test]
fn what_is_done_is_left_alone_until_it_changes_or_all_are_to_be_made_again() {
    let library = library();
    library.run(json!({}));
    let before = library.files();
    let made_at = |files: &HashMap<String, Value>, title: &str| files[title]["trickplay"]["made_at"].as_f64().unwrap();

    library.asked();
    assert_eq!(library.run(json!({}))["result"], json!({"generated": 0, "skipped": 3, "failed": 0}));
    assert!(library.asked().is_empty());

    let changed = SystemTime::UNIX_EPOCH + Duration::from_secs(1_600_000_000);
    let other = std::fs::File::options().write(true).open(text(&before["other"]["path"])).unwrap();
    other.set_modified(changed).unwrap();
    assert_eq!(library.run(json!({}))["result"], json!({"generated": 1, "skipped": 2, "failed": 0}));
    let after = library.files();
    assert_eq!(after["other"]["trickplay"]["source_modified"], 1_600_000_000);
    assert!(made_at(&after, "other") > made_at(&before, "other"));
    assert_eq!(made_at(&after, "clip"), made_at(&before, "clip"));

    let redone = library.run(json!({"redo_all": true}));
    assert_eq!(redone["result"], json!({"generated": 3, "skipped": 0, "failed": 0}));
    assert_eq!(redone["options"]["redo_all"], false);
    assert!(made_at(&library.files(), "clip") > made_at(&after, "clip"));
    // Once: the next run has nothing to do again.
    assert_eq!(library.run(json!({}))["result"], json!({"generated": 0, "skipped": 3, "failed": 0}));
}

#[test]
fn all_of_them_are_deleted_once_when_asked_to() {
    let library = library();
    library.run(json!({}));
    let clip = uid(&library.files()["clip"]);

    let deleted = library.run(json!({"delete_all": true}));

    assert_eq!((&deleted["result"], &deleted["options"]["delete_all"]), (&json!({"deleted": 3}), &json!(false)));
    assert!(library.folders().is_empty());
    assert!(library.files()["clip"]["trickplay"].is_null());
    library.sheet_for("alice", &[("uid", &clip), ("sheet", "0")], 404);
    assert_eq!(library.run(json!({}))["result"], json!({"generated": 3, "skipped": 0, "failed": 0}));

    // With both on, it deletes them and then makes them again.
    let both = library.run(json!({"delete_all": true, "redo_all": true}));
    assert_eq!(both["result"], json!({"deleted": 3, "generated": 3, "skipped": 0, "failed": 0}));
    assert_eq!((&both["options"]["delete_all"], &both["options"]["redo_all"]), (&json!(false), &json!(false)));
    assert_eq!(library.folders().len(), 3);
}

#[test]
fn a_videos_images_go_with_it_and_so_does_what_else_is_left_over() {
    let library = library();
    library.run(json!({}));

    library.post("bob", "/api/deleteFile", json!({"uid": uid(&library.files()["bob"])}));
    let left = library.folders();
    assert_eq!(left.len(), 2);

    library.app.root.write(&format!("{IMAGES}/cut-short.new/0.jpg"), "x");
    library.app.root.write(&format!("{IMAGES}/stray.jpg"), "x");
    assert_eq!(library.run(json!({}))["result"], json!({"generated": 0, "skipped": 2, "failed": 0}));
    assert_eq!(library.folders(), left);
}

#[test]
fn it_says_how_many_it_could_not_make_and_fails_only_when_it_could_make_none() {
    let library = library();
    library.post("bob", "/api/deleteFile", json!({"uid": uid(&library.files()["bob"])}));
    library.run(json!({}));
    let files = library.files();

    std::fs::write(text(&files["other"]["path"]), "not a video").unwrap();
    let some = library.run(json!({}));
    assert_eq!((&some["result"], &some["error"]), (&json!({"generated": 0, "skipped": 1, "failed": 1}), &Value::Null));

    std::fs::write(text(&files["clip"]["path"]), "nor is this").unwrap();
    let none = library.run(json!({}));
    assert_eq!(none["result"], json!({"generated": 0, "skipped": 0, "failed": 2}));
    assert!(text(&none["error"]).contains("could not be made for any of 2 video"), "{none}");
}

#[test]
fn while_it_is_off_it_is_neither_listed_run_nor_served() {
    let library = library();
    library.run(json!({}));
    let clip = uid(&library.files()["clip"]);
    let wanted = [("uid", clip.as_str()), ("sheet", "0")];
    library.sheet_for("alice", &wanted, 200);

    let mut config = library.app.get("/api/config").jwt(&library.tokens["admin"]).ok()["config_file"].take();
    config["YtdlMaterial"]["Extra"]["enable_trickplay"] = false.into();
    library.post("admin", "/api/setConfig", json!({"new_config_file": config}));

    assert_eq!(library.task(), None);
    assert_eq!(library.post("admin", "/api/runTask", json!({"task_key": TASK}))["success"], false);
    library.sheet_for("alice", &wanted, 404);
}

/// One person's library of two videos, with a program in the place of ffmpeg.
fn own(ffmpeg: &Gpu) -> App {
    let env = [("ytdl_enable_trickplay", "true"), ("FFMPEG_PATH", &ffmpeg.program())];
    App::with_library(&env, |root| {
        let video = |name: &str, registered| known(root, "video", name, json!({"registered": registered}));
        // The newest is first.
        json!({"files": [video("second", 1), video("first", 2)]})
    })
}

#[test]
fn a_video_that_ffmpeg_makes_nothing_of_fails_whichever_way_it_is_tried() {
    let ffmpeg = Gpu::new(json!({"broken": [["tile=", "first"]]}));
    let app = own(&ffmpeg);
    let task = app.run(TASK, json!({}));
    assert_eq!((&task["result"]["generated"], &task["result"]["failed"]), (&json!(1), &json!(1)), "{task}");
    assert_eq!(ffmpeg.count(&["tile=", "first"]), 2);
    app.logged("Could not make trickplay images");
}

#[test]
fn a_video_that_changes_while_its_images_are_made_does_not_get_them() {
    let elsewhere = Folder::new();
    let ffmpeg = Gpu::new(json!({"held": ["tile="]}));
    let app = own(&ffmpeg);
    app.start_task(TASK, json!({}));
    app.wait("the first is under way", || ffmpeg.was_asked(&["tile=", "first"]));
    app.post("/api/deleteFile").json(json!({"uid": "first"})).expect(200);
    app.root.add_sample("video", Sample::Video, "first", json!({}));
    // The one after it is not one of the library's any more when its turn comes.
    let second = app.root.at("video/second.mp4");
    let moved = elsewhere.at("second.mp4");
    std::fs::rename(&second, &moved).unwrap();
    std::os::unix::fs::symlink(&moved, &second).unwrap();
    ffmpeg.set(json!({}));
    app.logged("the file changed while its images were being made");
    app.logged("its path is not a regular file inside its owner's media folder");
}

#[test]
fn turning_them_off_ends_a_run() {
    let ffmpeg = Gpu::new(json!({"held": ["tile="]}));
    let app = own(&ffmpeg);
    app.start_task(TASK, json!({}));
    app.wait("the first is under way", || ffmpeg.was_asked(&["tile=", "first"]));
    app.change("Extra", "enable_trickplay", json!(false));
    ffmpeg.set(json!({}));
    app.wait("the first is done", || app.root.has(IMAGES) && app.root.list(IMAGES).len() == 1);
    app.logged("Trickplay: made the images of 1 video(s)");
    assert!(!ffmpeg.was_asked(&["tile=", "second"]));
}
