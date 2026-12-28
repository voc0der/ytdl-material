//! Playing a file takes away the notifications that say it was downloaded.

use crate::harness::{App, each, sorted};
use serde_json::{Value, json};

fn playing_removes_only_the_viewers_notifications_of_the_file(multi_user: bool) {
    let owner = if multi_user { json!("admin") } else { Value::Null };
    let note = |uid: &str, kind: &str, file: &str, user: &Value, read: bool| json!({"uid": uid, "type": kind, "user_uid": user, "read": read, "timestamp": 1, "data": {"file_uid": file}});
    let notes = json!([
        note("played-unread", "download_complete", "played", &owner, false),
        note("played-read", "download_complete", "played", &owner, true),
        note("unplayed", "download_complete", "unplayed", &owner, false),
        note("error", "download_error", "played", &owner, false),
        note("task", "task_finished", "played", &owner, false),
        note("other-owner", "download_complete", "played", &json!("someone-else"), false),
    ]);
    let app = App::prepared(&[("ytdl_multi_user_mode", if multi_user { "true" } else { "false" })], |root| {
        let file = json!({"uid": "played", "user_uid": owner, "local_view_count": 0, "sharingEnabled": true});
        root.write_json("appdata/local_db.json", &json!({"files": [file], "notifications": notes}));
    });
    let token = multi_user.then(|| app.join("admin"));
    let post = |route: &str| match &token {
        Some(token) => app.post(route).jwt(token),
        None => app.post(route),
    };
    let saved = || app.database()["notifications"].clone();
    let rest = Value::from(notes.as_array().unwrap()[2..].to_vec());

    // They stay when the file cannot be viewed, and when a guest plays a shared one.
    post("/api/incrementViewCount").json(json!({"file_uid": "missing"})).expect(404);
    assert_eq!(saved(), notes);
    if multi_user {
        app.post("/api/incrementViewCount").json(json!({"file_uid": "played", "uuid": owner})).expect(200);
        assert_eq!(saved(), notes);
    }

    let played = post("/api/incrementViewCount").json(json!({"file_uid": "played"})).ok();
    assert_eq!(played["success"], true);
    assert_eq!(saved(), rest);
    let left = post("/api/getNotifications").json(json!({})).ok();
    assert_eq!(sorted(each(&left["notifications"], "uid")), ["error", "task", "unplayed"]);

    // Playing it again finds none to remove.
    post("/api/incrementViewCount").json(json!({"file_uid": "played"})).expect(200);
    assert_eq!(saved(), rest);
}

#[test]
fn in_single_user_mode() {
    playing_removes_only_the_viewers_notifications_of_the_file(false);
}

#[test]
fn in_multi_user_mode() {
    playing_removes_only_the_viewers_notifications_of_the_file(true);
}
