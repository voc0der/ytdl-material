//! Tasks that put right what the library has, and cover art.

use crate::harness::{App, Folder, Sample, list, sorted, text};
use crate::service::Service;
use crate::site::{self, watch};
use serde_json::{Value, json};
use std::path::Path;
use std::process::Command;

fn run(app: &App, task: &str) {
    assert_eq!(app.post("/api/runTask").json(json!({"task_key": task})).ok()["success"], true, "{task}");
    app.wait(task, || app.post("/api/getTask").json(json!({"task_key": task})).ok()["task"]["running"] == false);
}

fn file(app: &App, title: &str) -> Value {
    let database = app.database();
    let found = list(&database["files"]).iter().find(|file| file["title"] == title).cloned();
    found.unwrap_or_else(|| panic!("no {title}: {}", database["files"]))
}

#[test]
fn cover_art_is_the_picture_of_the_source_or_else_a_frame() {
    let pictures = Service::start(|asked| match asked.path.as_str() {
        "/cover.webp" => (200, None, b"a picture".to_vec()),
        _ => (404, None, vec![]),
    });
    let app = App::prepared(&[], |root| {
        site::install(root);
        let picture = |name: &str| json!({"info": {"thumbnail": format!("{}/{name}", pictures.url)}});
        let videos = json!({"there": picture("cover.webp"), "missing": picture("other.webp")});
        site::set(root, videos, json!({}));
        for name in ["there", "missing"] {
            let info = json!({"id": name, "title": name, "webpage_url": watch(name), "extractor": "generic"});
            root.add_sample("video", Sample::Video, name, info);
        }
        root.add_sample("video", Sample::Video, "broken", json!({"title": "broken", "webpage_url": ""}));
        root.write("video/broken.mp4", "not a video");
    });
    run(&app, "missing_db_records");
    run(&app, "generate_missing_thumbnails");
    app.logged("Generated cover art for 2 of 3 files missing it.");
    assert_eq!(app.root.read("video/there.webp"), "a picture");
    let frame = std::fs::read(app.root.at("video/missing.webp")).unwrap();
    assert_eq!((&frame[..4], &frame[8..12]), (&b"RIFF"[..], &b"WEBP"[..]));
    assert!(!app.root.has("video/broken.webp"));

    // One can be asked for, at a time of the video.
    let missing = file(&app, "missing");
    let served = app.get(&format!("/api/thumbnail/{}", text(&missing["uid"]))).expect(200);
    assert_eq!(served.body, frame);
    let ask = |uid: &Value| app.post("/api/generateThumbnail").json(json!({"uid": uid, "timestamp_seconds": 0.5})).ok();
    let made = ask(&missing["uid"]);
    let known = ["success", "method", "seek_seconds"].map(|name| made[name].clone());
    assert_eq!(known, [json!(true), json!("frame"), json!(0.5)]);
    assert_eq!(ask(&file(&app, "there")["uid"])["method"], "source");
    assert_eq!(ask(&file(&app, "broken")["uid"])["success"], false);
}

/// A clip from before those were marked: it is a second long, and its metadata is of a minute.
fn old_clip(root: &Folder, uid: &str, name: &str) -> Value {
    let info = json!({"id": name, "title": name, "webpage_url": watch(name), "extractor": "generic", "duration": 60});
    old_clip_of(root, uid, name, info)
}

fn old_clip_of(root: &Folder, uid: &str, name: &str, info: Value) -> Value {
    let path = root.add_sample("video", Sample::Video, name, info);
    root.write(&format!("video/{name}.nfo"), "beside it");
    json!({"uid": uid, "id": name, "title": name, "path": path, "url": watch(name), "isAudio": false, "duration": 1,
        "registered": 1_790_000_000_000_u64})
}

#[test]
fn an_old_clip_gets_the_name_of_one() {
    let app = App::prepared(&[], |root| {
        let listed = |name: &str, seconds: u64| {
            json!({"extractor": "generic", "id": name, "type": "video", "title": name, "uid": name,
                "user_uid": null, "sub_id": null, "timestamp": seconds})
        };
        let database = json!({
            "files": [old_clip(root, "ranged", "ranged"), old_clip(root, "other", "other")],
            "download_queue": [{"uid": "d", "finished": true, "file_uids": ["ranged"], "timestamp_start": 1,
                "options": {"cropFileSettings": {"cropFileStart": 5, "cropFileEnd": 6}}}],
            // One was listed with its clip, and the other much later.
            "archives": [listed("ranged", 1_790_000_010), listed("other", 1_795_000_000)],
        });
        root.write("video/other [clip 00.01 long].mp4", "in the way");
        root.write_json("appdata/local_db.json", &database);
    });
    let options = json!({"task_key": "duplicate_files_check", "new_options": {"rename_clips": true}});
    app.post("/api/updateTaskOptions").json(options).expect(200);
    run(&app, "duplicate_files_check");
    let found = app.post("/api/getTask").json(json!({"task_key": "duplicate_files_check"})).ok();
    assert_eq!(found["task"]["data"], json!({"uids": [], "clips": ["ranged", "other"]}));
    let confirmed = app.post("/api/confirmTask").json(json!({"task_key": "duplicate_files_check"})).ok();
    assert_eq!(confirmed["success"], true, "{}", app.output());

    let database = app.database();
    let [ranged, other] = list(&database["files"]).as_slice() else { panic!("{database}") };
    let names = app.root.list("video");
    for file in [ranged, other] {
        let (path, id) = (text(&file["path"]), text(&file["id"]));
        let base = path.strip_suffix(".mp4").unwrap();
        assert!(base.ends_with(&id) && text(&file["title"]).contains(" [clip "), "{file}");
        for extension in ["mp4", "info.json", "nfo"] {
            assert!(names.contains(&format!("{id}.{extension}")), "{id}.{extension}: {names:?}");
        }
        assert!(app.root.read_json(&format!("video/{id}.info.json"))["ytdl_material"]["clip"].is_object());
    }
    assert_eq!((&ranged["clip"]["start"], &ranged["clip"]["end"]), (&json!(5), &json!(6)));
    assert_eq!(other["id"], "other [clip 00.01 long] (2)");
    assert!(!app.root.has("video/ranged.mp4"));
    // The video can be downloaded now, but for one that was put on the list by itself.
    let left: Vec<_> = list(&database["archives"]).iter().map(|item| text(&item["id"])).collect();
    assert_eq!(left, ["other"]);
}

#[test]
fn a_rebuilt_database_has_the_accounts_subscriptions_and_files_there_are() {
    let app = App::prepared(&[("ytdl_multi_user_mode", "true")], |root| {
        root.add_sample("users/alice/video", Sample::Video, "clip", json!({"title": "Alice's"}));
        root.add_sample("users/admin/audio", Sample::Audio, "song", json!({"title": "Admin's"}));
        std::fs::create_dir_all(root.at("users/nobody/pictures")).unwrap();
        let subscription = |id: &str, name: &str| {
            json!({"id": id, "name": name, "url": "https://example.com/channel", "type": "video", "isPlaylist": false,
                "downloading": true, "videos": ["old"]})
        };
        let folder = "users/alice/subscriptions/channels";
        root.write_json(&format!("{folder}/Channel/subscription_backup.json"), &subscription("s", "Channel"));
        root.write_json(&format!("{folder}/Again/subscription_backup.json"), &subscription("s", "Channel"));
        root.write(&format!("{folder}/Broken/subscription_backup.json"), "{");
    });
    let admin = app.join("admin");
    app.post("/api/runTask").jwt(&admin).json(json!({"task_key": "rebuild_database"})).expect(200);
    for said in ["Regenerated user alice with a random password", "Regenerated subscription Channel", "Broken"] {
        app.logged(said);
    }
    let database = app.database();
    let users = list(&database["users"]).iter().map(|user| text(&user["uid"])).collect();
    assert_eq!(sorted(users), ["admin", "alice"]);
    let owners = list(&database["files"]).iter().map(|file| (text(&file["title"]), text(&file["user_uid"]))).collect();
    assert_eq!(sorted(owners), [("Admin's".into(), "admin".into()), ("Alice's".into(), "alice".into())]);
    let [subscription] = list(&database["subscriptions"]).as_slice() else { panic!("{}", database["subscriptions"]) };
    let known = ["name", "user_uid", "paused", "videos", "downloading"].map(|name| subscription[name].clone());
    assert_eq!(known, [json!("Channel"), json!("alice"), json!(true), json!([]), Value::Null]);
    // There was a backup before anything was changed.
    assert!(app.root.list("appdata/db_backup").len() == 1);
    // Nobody can guess the password.
    let account = json!({"username": "alice", "password": "alice"});
    app.post("/api/auth/login").json(account).expect(401);
}

/// Makes a video whose sound has ten packets squeezed into an instant, as a cut leaves them.
pub fn squeezed(path: &Path) {
    let times = "if(lt(N,20),N*1024,if(lt(N,30),19*1024+N-19,(N-10)*1024))";
    let made = Command::new("ffmpeg")
        .args(["-v", "error", "-f", "lavfi", "-i", "testsrc=duration=2:size=320x180:rate=10", "-f", "lavfi"])
        .args(["-i", "sine=duration=2", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-c:a", "aac"])
        .args(["-bsf:a", &format!("setts=pts='{times}':dts='{times}'")])
        .arg(path)
        .status();
    assert!(made.unwrap().success());
}

/// When each packet of a video's sound is played.
pub fn sound(path: &Path) -> Vec<i64> {
    let entries = ["-v", "error", "-select_streams", "a", "-show_entries", "packet=dts", "-of", "csv=p=0"];
    let output = Command::new("ffprobe").args(entries).arg(path).output().unwrap();
    String::from_utf8(output.stdout).unwrap().lines().map(|time| time.trim_matches(',').parse().unwrap()).collect()
}

pub fn is_even(times: &[i64]) -> bool {
    times.windows(2).all(|two| two[1] - two[0] > 1000)
}

#[test]
fn sound_that_cuts_left_behind_is_dropped() {
    let app = App::prepared(&[], |root| {
        squeezed(&root.at("video/cut.mp4"));
        squeezed(&root.at("video/uncut.mp4"));
        root.add_sample("video", Sample::Video, "right", json!({}));
        let segments = json!([{"start_time": 1, "end_time": 2}]);
        for (name, chapters) in [("cut", &segments), ("uncut", &json!([])), ("right", &segments)] {
            let info = json!({"id": name, "title": name, "duration": 2, "sponsorblock_chapters": chapters});
            root.write_json(&format!("video/{name}.info.json"), &info);
        }
    });
    run(&app, "missing_db_records");
    let path = |name: &str| app.root.at(&format!("video/{name}.mp4"));
    let read = |name: &str| std::fs::read(path(name)).unwrap();
    let (before, uncut, right) = (sound(&path("cut")), read("uncut"), read("right"));
    assert!(!is_even(&before));

    run(&app, "resync_cut_audio");

    app.logged("in 1 of the 2 videos with SponsorBlock segments.");
    let after = sound(&path("cut"));
    assert!(is_even(&after) && after.len() == before.len() - 10, "{before:?}\n{after:?}");
    assert_eq!(file(&app, "cut")["size"], path("cut").metadata().unwrap().len());
    // The others are as they were, and no copy is left.
    assert!(read("uncut") == uncut && read("right") == right);
    assert!(!app.root.list("video").iter().any(|name| name.contains("part")));
}

#[test]
fn an_old_clip_whose_source_is_not_known_gets_the_name_of_one_too() {
    let app = App::prepared(&[], |root| {
        let info = json!({"id": null, "title": "clip", "webpage_url": null, "duration": 60});
        let mut clip = old_clip_of(root, "clip", "clip", info);
        clip["source_id"] = json!("as it was");
        root.write_json("appdata/local_db.json", &json!({ "files": [clip] }));
    });
    let options = json!({"task_key": "duplicate_files_check", "new_options": {"rename_clips": true}});
    app.post("/api/updateTaskOptions").json(options).expect(200);
    run(&app, "duplicate_files_check");
    app.post("/api/confirmTask").json(json!({"task_key": "duplicate_files_check"})).expect(200);
    let clip = app.database()["files"][0].take();
    let known = ["id", "source_id"].map(|name| text(&clip[name]));
    assert_eq!(known, ["clip [clip 00.01 long]", "as it was"], "{}", app.output());
}
