//! Deleting files that are not quite what the library says they are.

use crate::cleanup::known;
use crate::downloads::Server;
use crate::harness::{App, Folder, each, list, sorted, text};
use crate::site::watch;
use serde_json::{Value, json};
use std::fs;
use std::os::unix::fs::PermissionsExt;

/// Has nothing in a folder be changed, or lets it be again.
pub fn lock(folder: &Folder, name: &str, on: bool) {
    fs::set_permissions(folder.at(name), PermissionsExt::from_mode(if on { 0o555 } else { 0o755 })).unwrap();
}

fn delete(app: &App, uid: &str) -> Value {
    app.post("/api/deleteFile").json(json!({"uid": uid})).ok()
}

fn uids(app: &App) -> Vec<String> {
    sorted(each(&app.database()["files"], "uid"))
}

#[test]
fn a_file_stays_known_until_all_of_it_is_gone() {
    let app = App::with_library(&[], |root| {
        let odd = known(root, "video", "odd", json!({}));
        fs::create_dir(root.at("video/odd.jpg")).unwrap();
        let files = ["stuck", "gone"].map(|name| known(root, "video/locked", name, json!({})));
        root.write("video/locked/gone.jpg", "a picture");
        fs::remove_file(root.at("video/locked/gone.mp4")).unwrap();
        json!({"files": [odd, files[0], files[1]]})
    });
    let at = |name: &str| app.root.at(name).display().to_string();
    assert_eq!(delete(&app, "nothing"), false);
    lock(&app.root, "video/locked", true);
    for (uid, left) in [("stuck", "stuck.mp4"), ("gone", "gone.jpg")] {
        assert_eq!(delete(&app, uid), false);
        app.logged(&format!("Could not delete {}: ", at(&format!("video/locked/{left}"))));
    }
    lock(&app.root, "video/locked", false);
    assert_eq!(uids(&app), ["gone", "odd", "stuck"]);
    // What only has the name of a picture is nothing of the video's.
    for uid in ["stuck", "gone", "odd"] {
        assert_eq!(delete(&app, uid), true);
    }
    app.logged(&format!("Refusing to delete sidecar {}: ", at("video/odd.jpg")));
    assert_eq!(uids(&app), Vec::<String>::new());
}

#[test]
fn a_file_that_could_be_either_of_two_is_left_alone() {
    let app = App::with_library(&[], |root| {
        for name in ["by path", "by id"] {
            known(root, "video", name, json!({}));
        }
        let moved = |uid: &str, id: &str| json!({"uid": uid, "id": id, "title": uid, "path": root.at(&format!("video/old/{uid}.mp4")), "isAudio": false});
        json!({"files": [moved("by path", "by id"), moved("outside", "../outside"), moved("nameless", "")]})
    });
    // Its record goes, as the file it was of has.
    for uid in ["by path", "outside", "nameless"] {
        assert_eq!(delete(&app, uid), true, "{uid}");
    }
    app.logged("because multiple matching files exist.");
    assert!(app.root.has("video/by path.mp4") && app.root.has("video/by id.mp4"));
}

#[test]
fn a_file_that_cannot_be_forgotten_is_told_of() {
    let app = App::with_library(&[], |root| json!({"files": [known(root, "video", "one", json!({}))]}));
    app.break_database();
    app.post("/api/deleteAllFiles").json(json!({})).send();
    app.logged("Could not delete a file: ");
    app.repair_database();
}

#[test]
fn copies_are_kept_when_they_cannot_be_deleted() {
    let app = App::with_library(&[("ytdl_use_youtubedl_archive", "true")], |root| {
        // From before it was noted where a file came from.
        let link = "https://www.youtube.com/watch?v=aaaaaaaaaaa";
        let files = ["first", "second"].map(|name| known(root, &format!("video/{name}"), name, json!({"url": link})));
        for name in ["first", "second"] {
            root.write(&format!("video/{name}/{name}.info.json"), "{}");
        }
        json!({"files": files})
    });
    let post = |route: &str, body: Value| app.post(&format!("/api/{route}")).json(body).ok();
    let groups = post("getDuplicates", json!({}))["duplicates"].take();
    let key = &list(&groups)[0]["duplicate_key"];
    lock(&app.root, "video/second", true);
    let removed = post("removeNewestDuplicates", json!({"duplicate_key": key}));
    assert_eq!(removed, json!({"success": false, "removed_uids": []}));
    lock(&app.root, "video/second", false);
    let archived = &app.database()["archives"];
    assert_eq!((&archived[0]["extractor"], &archived[0]["id"]), (&json!("youtube"), &json!("aaaaaaaaaaa")));

    // A link to it is not downloaded again, however it is written.
    let queued = post("downloadFiles", json!({"urls": ["https://youtu.be/aaaaaaaaaaa"]}));
    assert_eq!(queued["duplicate_count"], 1);
}

#[test]
fn the_copy_a_download_replaces_can_be_in_the_way() {
    let server = Server::start(&[("ytdl_warn_on_duplicate", "true")]);
    let first = server.fetch(&watch("one"), json!({"customOutput": "old/%(title)s"}));
    let uid = text(&first["file_uids"][0]);
    let replace = |uid: &str| {
        let skipped = server.fetch(&watch("one"), json!({}));
        assert_eq!(skipped["file_uids"], json!([uid]));
        let again = json!({"download_uid": skipped["uid"], "action": "overwrite"});
        text(&server.post("retryDuplicateDownload", again)["download"]["uid"])
    };
    lock(&server.0.root, "video/old", true);
    assert_eq!(server.ended(&replace(&uid))["error"], Value::Null);
    lock(&server.0.root, "video/old", false);
    server.0.logged("could not remove all of its old media and sidecars.");

    // What has become of the link is another video, which takes the place of nothing.
    server.videos(json!({"one": {"fetched": {"id": "two"}}}));
    assert_eq!(server.ended(&replace(&uid))["error_type"], "no_metadata");
    assert_eq!(list(&server.0.database()["files"]).len(), 1);
}
