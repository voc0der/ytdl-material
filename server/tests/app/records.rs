//! Records that are not what they were, and tasks that have to do with them.

use crate::cleanup::known;
use crate::deleting::lock;
use crate::gpu::Gpu;
use crate::harness::{App, Folder, each, list, text};
use crate::site::{self, watch};
use serde_json::{Value, json};
use std::fs;

#[test]
fn a_record_that_leads_elsewhere_opens_nothing() {
    let outside = Folder::new();
    let path = outside.write("private.mp4", "somebody's");
    let app = App::with_library(&[], |root| {
        json!({"files": [{"uid": "f", "title": "F", "path": path, "isAudio": false}, {"uid": "g", "title": "G"},
            known(root, "video", "own", json!({}))]})
    });
    for uid in ["f", "g"] {
        app.get("/api/stream").query("uid", uid).expect(404);
        let picture = app.post("/api/generateThumbnail").json(json!({"uid": uid})).ok();
        assert_eq!(picture["success"], false);
    }
    app.logged("Refusing to stream f: ");
    app.logged("Refusing to generate a thumbnail for f: ");
    app.get("/api/stream").query("uid", "own").query("sub_id", "s").expect(404);
    app.get("/api/stream").query("uid", "own").query("sub_id", "").expect(200);
    assert_eq!(app.post("/api/deleteFile").json(json!({"uid": "g"})).ok(), false);
}

#[test]
fn what_is_no_change_is_refused() {
    let app = App::with_library(&[], |root| {
        let stream = json!({"url": "https://www.twitch.tv/videos/1", "source_id": "v1"});
        root.write("video/a.twitch_chat.json", "[]");
        json!({"files": [known(root, "video", "a", stream)], "categories": [{"uid": "c", "name": "C", "rules": []}]})
    });
    let post = |route: &str, body: Value| app.post(&format!("/api/{route}")).json(body);
    let nothing = json!({"success": false, "error": "No changes provided"});
    assert_eq!(post("updateFile", json!({"uid": "a"})).ok(), nothing);
    for (route, body) in [
        ("updateCategory", json!({"category": "c"})),
        ("updateCategories", json!({"categories": ["c"]})),
        ("importArchive", json!({"archive": "data:,***"})),
    ] {
        post(route, body).expect(400);
    }
    assert_eq!(post("deleteCategory", json!({})).ok()["success"], true);
    assert_eq!(app.database()["categories"][0]["uid"], "c");

    let listed = post("getAllFiles", json!({"include_chapters": true})).ok();
    assert_eq!(listed["files"][0]["chapters"], json!([]));
    assert_eq!(post("getFile", json!({"uid": "a"})).ok()["file"]["chat_exists"], true);
    // A category that nothing is in is not shown as a playlist.
    let playlists = post("getPlaylists", json!({"include_categories": true})).ok();
    assert_eq!(playlists["playlists"], json!([]));
}

#[test]
fn categories_can_be_applied_to_nothing() {
    let app = App::start();
    app.run("apply_categories", json!({}));
    app.logged("Applied categories to 0 existing files (0 categorized, 0 uncategorized).");
}

#[test]
fn a_picture_that_cannot_be_had_leaves_the_old_one() {
    let app = App::with_library(&[], |root| {
        site::install(root);
        let videos = json!({
            "lost": {"lookup_error": "This video has been removed"},
            "odd": {"info": {"thumbnail": "data:image/png;base64,AA=="}},
        });
        site::set(root, videos, json!({}));
        let files = ["lost", "odd", "blocked"].map(|name| {
            fs::create_dir_all(root.at("video")).unwrap();
            known(root, "video", name, json!({"url": if name == "blocked" { String::new() } else { watch(name) }}))
        });
        fs::create_dir(root.at("video/blocked.webp")).unwrap();
        json!({"files": files})
    });
    app.run("generate_missing_thumbnails", json!({}));
    app.logged("Failed to generate a thumbnail for blocked: ");
    app.logged("Generated cover art for 2 of 3 files missing it.");
    assert!(app.root.has("video/lost.webp") && app.root.has("video/odd.webp"));
}

#[test]
fn accounts_are_made_again_only_for_folders_with_media() {
    let backup = |id: &str, url: Value| {
        json!({"id": id, "name": id, "url": url, "type": "video", "isPlaylist": false}).to_string()
    };
    let app = App::prepared(&[], |root| {
        known(root, "users/admin/video", "theirs", json!({}));
        known(root, "users/bob/video", "bobs", json!({}));
        for (name, text) in [
            ("There", backup("s", json!("https://example.com/s"))),
            ("Twice", backup("s", json!("https://example.com/s"))),
            ("Addressless", backup("t", Value::Null)),
            ("Idless", backup("", json!("https://example.com/i"))),
        ] {
            root.write(&format!("subscriptions/channels/{name}/subscription_backup.json"), text);
        }
        // Somebody else has gone by the name of that folder since.
        let users = json!([{"uid": "b", "name": "bob", "role": "user", "permissions": [], "permission_overrides": []}]);
        root.write_json("appdata/local_db.json", &json!({"users": users}));
    });
    app.run("rebuild_database", json!({}));
    app.logged("There are files of the account 'admin', which is missing.");
    app.run("rebuild_database", json!({}));
    let database = app.database();
    assert_eq!(each(&database["users"], "uid"), ["b"]);
    assert_eq!(each(&database["subscriptions"], "id"), ["s"]);
}

#[test]
fn sound_that_cannot_be_put_right_is_told_of() {
    let outside = Folder::new();
    let app = App::with_library(&[], |root| {
        let broken = known(root, "video", "broken", json!({}));
        root.write("video/broken.mp4", "not a video");
        let segments = json!({"sponsorblock_chapters": [{"start_time": 1, "end_time": 2}]});
        root.write_json("video/broken.info.json", &segments);
        let elsewhere = outside.write("else.mp4", "a video");
        let gone = json!({"uid": "gone", "path": root.at("video/gone.mp4"), "isAudio": false});
        json!({"files": [broken, gone, {"uid": "else", "path": elsewhere, "isAudio": false}]})
    });
    let task = app.run("resync_cut_audio", json!({}));
    assert_eq!(task["error"], "1 file(s) could not be fixed. See the server log for details.");
    app.logged("Could not put the audio of '");
}

/// A clip from before those were marked, whose metadata is of a minute.
fn clip(root: &Folder, folder: &str, name: &str, record: Value) -> Value {
    let mut file = known(root, folder, name, json!({"duration": 1}));
    root.write_json(
        &format!("{folder}/{name}.info.json"),
        &json!({"id": name, "title": name, "extractor": "generic", "webpage_url": watch(name), "duration": 60}),
    );
    crate::harness::merge(&mut file, record);
    file
}

const CHECK: &str = "duplicate_files_check";

/// Finds the clips there are, and renames them. Gives the database after that.
fn rename(app: &App) -> Value {
    app.run(CHECK, json!({"rename_clips": true}));
    app.post("/api/confirmTask").json(json!({"task_key": CHECK})).ok();
    app.database()
}

#[test]
fn a_clip_that_cannot_be_renamed_stays_as_it_is() {
    let app = App::with_library(&[], |root| {
        let shared = clip(root, "video", "shared", json!({}));
        let crowded = clip(root, "video/many", "crowded", json!({}));
        for count in 1..1000 {
            let count = if count == 1 { String::new() } else { format!(" ({count})") };
            root.write(&format!("video/many/crowded [clip 00.01 long]{count}.mp4"), "");
        }
        let locked = clip(root, "video/locked", "locked", json!({}));
        lock(root, "video/locked", true);
        json!({"files": [shared, crowded, locked, known(root, "video", "whole", json!({}))]})
    });
    let found = app.run(CHECK, json!({"rename_clips": true}))["data"].take();
    assert_eq!(found, json!({"uids": [], "clips": ["shared", "crowded", "locked"]}));
    // Another record of the first is added since.
    let (_, root) = app.stop();
    let mut database = root.read_json("appdata/local_db.json");
    let mut copy = database["files"][0].clone();
    copy["uid"] = "copy".into();
    database["files"].as_array_mut().unwrap().push(copy);
    root.write_json("appdata/local_db.json", &database);
    let app = App::start_in(root, &[]).unwrap();
    app.post("/api/confirmTask").json(json!({"task_key": CHECK})).ok();
    assert_eq!(app.task(CHECK)["error"], "Could not rename 3 of 3 clips. The log says why.");
    assert_eq!(app.database()["files"], database["files"]);
    for (uid, reason) in [
        ("shared", "another record uses '"),
        ("crowded", "there is no free name for it beside '"),
        ("locked", "Could not "),
    ] {
        app.logged(&format!("Left the clip '{uid}' as it is: {reason}"));
    }
    lock(&app.root, "video/locked", false);
}

#[test]
fn a_clip_is_renamed_with_its_picture_and_beside_its_video() {
    let archived =
        |name: &str| json!({"extractor": "generic", "id": name, "type": "video", "title": name, "timestamp": 0});
    let app = App::with_library(&[], |root| {
        let picture = root.write("video/pictured.jpg", "a picture");
        let pictured = clip(root, "video", "pictured", json!({"thumbnailPath": picture, "title": ""}));
        let part = clip(root, "video", "both", json!({"uid": "part"}));
        let url = watch("both");
        let whole = clip(root, "video/whole", "both", json!({"uid": "whole", "duration": 60, "url": url}));
        json!({"files": [pictured, part, whole], "archives": [archived("both")]})
    });
    let database = rename(&app);
    let file = &list(&database["files"])[0];
    assert_eq!(text(&file["title"]), "pictured [clip 00.01 long]");
    let picture = app.root.at("video/pictured [clip 00.01 long].jpg");
    assert_eq!(text(&file["thumbnailPath"]), picture.to_str().unwrap());
    assert!(picture.exists());
    // The video itself is why it is on the list.
    assert_eq!(each(&database["archives"], "id"), ["both"]);
}

#[test]
fn a_clip_whose_record_cannot_be_changed_gets_its_name_back() {
    let gpu = Gpu::new(json!({}));
    let app = App::with_library(
        &[("FFPROBE_PATH", &gpu.prober())],
        |root| json!({"files": [clip(root, "video", "one", json!({}))]}),
    );
    app.run(CHECK, json!({"rename_clips": true}));
    let before = app.root.list("video");
    gpu.set(json!({"held": ["one.mp4"]}));
    let asked = gpu.count(&["one.mp4"]);
    std::thread::scope(|scope| {
        let confirmed = scope.spawn(|| {
            app.post("/api/confirmTask").json(json!({"task_key": CHECK})).send();
        });
        app.wait("the length is asked for", || gpu.count(&["one.mp4"]) > asked);
        app.break_database();
        gpu.set(json!({}));
        app.logged("Left the clip 'one' as it is: its record could not be updated: ");
        app.repair_database();
        confirmed.join().unwrap();
    });
    assert_eq!(app.root.list("video"), before);
}

#[test]
fn copies_whose_source_was_not_noted_stay_on_the_list() {
    let app = App::with_library(&[], |root| {
        let copy = |name: &str, at: u32| {
            known(root, "video", name, json!({"duplicate_key": "generic:one", "url": watch("one"), "registered": at}))
        };
        json!({"files": [copy("first", 1), copy("second", 2)]})
    });
    let removed = app.post("/api/removeDuplicates").json(json!({"duplicate_key": "generic:one"})).ok();
    assert_eq!(removed, json!({"success": true, "removed_uids": ["second"]}));
    assert_eq!(app.database()["archives"].as_array().unwrap().len(), 1, "{}", app.database()["archives"]);
}

#[test]
fn a_file_with_damaged_metadata_is_not_added() {
    let app = App::with_library(&[], |root| {
        for name in ["damaged", "plain"] {
            root.add_sample("video", crate::harness::Sample::Video, name, json!({"id": name}));
        }
        root.write("video/damaged.info.json", "{");
        json!({})
    });
    app.run("missing_db_records", json!({}));
    app.logged("damaged.mp4 automatically: Could not read ");
    assert_eq!(each(&app.database()["files"], "title").len(), 1);
}
