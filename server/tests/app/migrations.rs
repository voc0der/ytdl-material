//! The migrations that moved an install from before 4.3, which kept its library in db.json and
//! users.json, into the database. They run when db.json lacks their flags. So does a new install,
//! or one whose db.json was lost, and the second migration starts by emptying the database.

use crate::harness::{App, each, sorted};
use regex::Regex;
use serde_json::{Value, json};

fn library() -> Value {
    json!({
        "files": [{"uid": "kept-file", "title": "Kept", "isAudio": false, "registered": 1}],
        "playlists": [{"id": "kept-playlist", "name": "Kept", "uids": ["kept-file"]}],
        "users": [{"uid": "alice", "name": "alice", "role": "user"}],
    })
}

#[test]
fn the_library_of_an_install_whose_db_json_is_gone_is_kept() {
    let app = App::prepared(&[], |root| {
        root.write_json("appdata/local_db.json", &library());
    });

    let files = app.post("/api/getAllFiles").json(json!({})).ok();
    assert_eq!(each(&files["files"], "uid"), ["kept-file"]);
    let database = app.database();
    assert_eq!(each(&database["playlists"], "id"), ["kept-playlist"]);
    assert_eq!(each(&database["users"], "uid"), ["alice"]);
    let flags = app.root.read_json("appdata/db.json");
    assert_eq!(flags["simplified_db_migration_complete"], true);
    assert_eq!(flags["new_db_system_migration_complete"], true);
    assert!(!app.output().contains("Beginning migration: 4."), "{}", app.output());
}

#[test]
fn an_install_from_before_4_3_is_moved_into_the_database() {
    let app = App::prepared(&[], |root| {
        // The 4.1 layout, split by type, with one file of alice's.
        let db = json!({
            "files": {"video": [{"uid": "old-video", "title": "Old video"}], "audio": [{"uid": "old-song", "title": "Old song"}]},
            "playlists": {"video": [], "audio": []},
            "subscriptions": [],
            "downloads": {},
        });
        let users = json!({
            "users": [{
                "uid": "alice", "name": "alice", "role": "user",
                "files": {"video": [{"uid": "alices-video", "title": "Alice's video"}], "audio": []},
                "playlists": {"video": [], "audio": []},
                "subscriptions": [],
            }],
            "roles": {"admin": {"permissions": ["settings"]}, "user": {"permissions": ["filemanager"]}},
        });
        root.write_json("appdata/db.json", &db);
        root.write_json("appdata/users.json", &users);
    });

    let database = app.database();
    let owners = database["files"].as_array().unwrap().iter();
    let owners = owners.map(|file| (file["uid"].as_str().unwrap(), file["user_uid"].as_str())).collect();
    assert_eq!(sorted(owners), [("alices-video", Some("alice")), ("old-song", None), ("old-video", None)]);
    assert_eq!(each(&database["users"], "uid"), ["alice"]);
    assert_eq!(database["users"][0].get("files"), None);
    assert!(app.output().contains("4.2->4.3+ migration complete!"), "{}", app.output());
    let backup = Regex::new(r"^db\.json\.[\d.]+\.bak$").unwrap();
    assert!(app.root.list("appdata").iter().any(|name| backup.is_match(name)));
}

#[test]
fn a_library_is_not_replaced_with_old_records_left_in_users_json() {
    let app = App::prepared(&[], |root| {
        root.write_json("appdata/local_db.json", &library());
        let old = json!({"uid": "someone-from-before", "name": "someone-from-before", "files": [], "playlists": [], "subscriptions": []});
        root.write_json("appdata/users.json", &json!({"users": [old]}));
    });

    let database = app.database();
    assert_eq!(each(&database["files"], "uid"), ["kept-file"]);
    assert_eq!(each(&database["users"], "uid"), ["alice"]);
    let output = app.output();
    assert!(output.contains("Skipped migration 4.2->4.3+: the database already holds a library"), "{output}");
    assert_eq!(app.root.read_json("appdata/db.json")["new_db_system_migration_complete"], true);
}
