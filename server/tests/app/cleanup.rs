//! What deletes files from the library's folders: which ones go, and which have to stay.

use crate::harness::{App, Folder, Sample, each, list, sorted, text};
use serde_json::{Value, json};
use std::os::unix::fs::symlink;
use std::time::{SystemTime, UNIX_EPOCH};

const DAY: u64 = 24 * 60 * 60 * 1000;

fn days_ago(days: u64) -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64 - days * DAY
}

/// A video, and its record as the database holds one.
pub fn known(root: &Folder, folder: &str, name: &str, record: Value) -> Value {
    let path = root.add_sample(folder, Sample::Video, name, json!({"id": name, "extractor": "generic"}));
    let mut file = json!({"uid": name, "id": name, "title": name, "path": path, "isAudio": false, "registered": 1});
    crate::harness::merge(&mut file, record);
    file
}

fn orphans(root: &Folder, folder: &str) {
    root.add_sample(folder, Sample::Video, "orphan", json!({}));
    root.write(&format!("{folder}/orphan.jpg"), "picture");
    // The video of these is gone.
    root.write(&format!("{folder}/left-behind.info.json"), "{}");
    root.write(&format!("{folder}/left-behind.webp"), "picture");
    root.write(&format!("{folder}/notes.txt"), "not of any video");
}

#[test]
fn only_files_without_a_record_are_orphans() {
    let outside = Folder::new();
    let app = App::prepared(&[], |root| {
        let mut files = vec![known(root, "video", "kept", json!({}))];
        root.write("video/kept.jpg", "picture");
        let subscription = json!({"id": "sub", "name": "Somebody", "url": "https://example.com/c/a", "type": "video",
            "isPlaylist": false, "paused": true});
        files.push(known(root, "subscriptions/channels/Somebody", "subscribed", json!({"sub_id": "sub"})));
        orphans(root, "video");
        orphans(root, "subscriptions/channels/Somebody");
        // A link is not a file to delete, wherever it leads.
        symlink(outside.write("elsewhere.mp4", "a video"), root.at("video/link.mp4")).unwrap();
        root.write_json("appdata/local_db.json", &json!({"files": files, "subscriptions": [subscription]}));
    });
    let done = app.post("/api/deleteOrphanFiles").json(json!({})).ok();
    assert_eq!(done, json!({"deleted_count": 4, "failed_count": 1}), "{}", app.output());
    assert_eq!(app.root.list("video"), ["kept.info.json", "kept.jpg", "kept.mp4", "link.mp4", "notes.txt"]);
    let subscribed = app.root.list("subscriptions/channels/Somebody");
    assert!(subscribed.contains(&"subscribed.mp4".into()) && subscribed.contains(&"subscribed.info.json".into()));
    assert!(!subscribed.iter().any(|name| name.contains("orphan") || name.contains("left-behind")), "{subscribed:?}");
    assert!(outside.has("elsewhere.mp4"));
}

#[test]
fn what_belongs_to_others_or_to_nobody_is_no_orphan() {
    let app = App::prepared(&[("ytdl_multi_user_mode", "true")], |root| {
        // From before there were accounts, in the folder it was in then.
        let files = [
            known(root, "video", "nobodys", json!({})),
            known(root, "video", "alices-older", json!({"user_uid": "alice"})),
            known(root, "users/alice/video", "alices", json!({"user_uid": "alice"})),
            known(root, "users/admin/video", "admins", json!({"user_uid": "admin"})),
        ];
        for folder in ["video", "users/alice/video", "users/admin/video"] {
            orphans(root, folder);
        }
        root.write_json("appdata/local_db.json", &json!({"files": files}));
    });
    let (admin, alice) = (app.join("admin"), app.join("alice"));
    app.post("/api/deleteOrphanFiles").jwt(&alice).json(json!({})).expect(403);
    app.post("/api/deleteOrphanFiles").jwt(&admin).json(json!({})).expect(200);
    let videos = |folder: &str| {
        let names = app.root.list(folder).into_iter();
        names.filter(|name| name.ends_with(".mp4")).collect::<Vec<_>>()
    };
    assert_eq!(videos("video"), ["alices-older.mp4", "nobodys.mp4"]);
    assert_eq!(videos("users/admin/video"), ["admins.mp4"]);
    // Somebody else's folder is theirs to clean.
    assert_eq!(videos("users/alice/video"), ["alices.mp4", "orphan.mp4"]);
}

struct Old(App);

impl Old {
    /// A library with files of 40, 20 and 1 days, one of the oldest from a subscription.
    fn start() -> Self {
        Self(App::prepared(&[("ytdl_use_youtubedl_archive", "true")], |root| {
            let files = [
                known(root, "video", "oldest", json!({"registered": days_ago(40)})),
                known(
                    root,
                    "subscriptions/channels/Somebody",
                    "episode",
                    json!({"registered": days_ago(40), "sub_id": "sub"}),
                ),
                known(root, "video", "older", json!({"registered": days_ago(20)})),
                known(root, "video", "new", json!({"registered": days_ago(1)})),
            ];
            let subscription = json!({"id": "sub", "name": "Somebody", "url": "https://example.com/c/a",
                "type": "video", "isPlaylist": false, "paused": true});
            root.write_json("appdata/local_db.json", &json!({"files": files, "subscriptions": [subscription]}));
        }))
    }

    fn post(&self, route: &str, body: Value) -> Value {
        self.0.post(route).json(body).ok()
    }

    fn task(&self) -> Value {
        self.post("/api/getTask", json!({"task_key": "delete_old_files"}))["task"].take()
    }

    fn run(&self, options: Value) -> Value {
        self.post("/api/updateTaskOptions", json!({"task_key": "delete_old_files", "new_options": options}));
        self.post("/api/runTask", json!({"task_key": "delete_old_files"}));
        self.task()
    }

    fn files(&self) -> Vec<String> {
        sorted(each(&self.0.get("/api/getMp4s").ok()["mp4s"], "uid"))
    }

    fn archive(&self) -> Vec<String> {
        let of = |body: Value| each(&self.post("/api/getArchives", body)["archives"], "id");
        sorted([of(json!({})), of(json!({"sub_id": "sub"}))].concat())
    }
}

#[test]
fn old_files_are_deleted_once_they_were_shown() {
    let old = Old::start();
    let all = ["episode", "new", "older", "oldest"];
    for limit in [json!(""), json!(0), json!(-3), json!("soon")] {
        let task = old.run(json!({"threshold_days": limit}));
        assert!(text(&task["error"]).contains("Failed to do delete check"), "{task}");
    }
    let task = old.run(json!({"threshold_days": 30}));
    assert_eq!(sorted(each(&task["data"]["files_to_remove"], "uid")), ["episode", "oldest"]);
    assert_eq!(old.files(), all);
    assert_eq!(old.post("/api/confirmTask", json!({"task_key": "delete_old_files"}))["success"], true);
    assert_eq!(old.files(), ["new", "older"]);
    assert_eq!(old.0.root.list("video"), ["new.info.json", "new.mp4", "older.info.json", "older.mp4"]);
    // They may be downloaded again.
    assert_eq!(old.archive(), Vec::<String>::new());
}

#[test]
fn they_can_be_kept_from_coming_back_and_kept_to_subscriptions() {
    let old = Old::start();
    let options = json!({"threshold_days": 10, "blacklist_subscription_files": true, "auto_confirm": true});
    let task = old.run(options);
    assert_eq!((&task["error"], &task["data"]), (&Value::Null, &Value::Null));
    assert_eq!(
        (old.files(), old.archive()),
        (["new", "older", "oldest"].map(String::from).into(), vec!["episode".into()])
    );

    old.run(json!({"threshold_days": 10, "blacklist_files": true, "auto_confirm": true}));
    assert_eq!(
        (old.files(), old.archive()),
        (vec!["new".into()], ["episode", "older", "oldest"].map(String::from).into())
    );
}

#[test]
fn a_file_that_was_moved_is_found_before_it_is_deleted() {
    let app = App::prepared(&[], |root| {
        let moved = known(root, "video", "moved", json!({}));
        let twice = known(root, "video", "twice", json!({}));
        for (name, place) in [("moved", "sub/moved"), ("twice", "sub/twice")] {
            std::fs::create_dir_all(root.at("video/sub")).unwrap();
            for extension in ["mp4", "info.json"] {
                std::fs::rename(
                    root.at(&format!("video/{name}.{extension}")),
                    root.at(&format!("video/{place}.{extension}")),
                )
                .unwrap();
            }
        }
        let gone = root.at("video/elsewhere/moved.mp4");
        let mut files = vec![moved, twice];
        files[0]["path"] = json!(gone);
        files[0]["id"] = json!("sub/moved");
        root.write_json("appdata/local_db.json", &json!({"files": files}));
    });
    let delete = |uid: &str| app.post("/api/deleteFile").json(json!({"uid": uid})).ok();
    assert_eq!(delete("moved"), json!(true));
    assert_eq!(app.root.list("video/sub"), ["twice.info.json", "twice.mp4"]);
    // One whose file is nowhere to be found only loses its record.
    delete("twice");
    let left = app.get("/api/getMp4s").ok()["mp4s"].take();
    assert_eq!(list(&left).len(), 0, "{left}");
    assert_eq!(app.root.list("video/sub"), ["twice.info.json", "twice.mp4"]);
}
