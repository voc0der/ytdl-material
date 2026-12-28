//! Many files sent as one.

use crate::harness::{Answer, App, Folder, Sample};
use serde_json::{Value, json};
use std::io::{Cursor, Read};

/// A video of alice's, as the database has one.
fn video(root: &Folder, uid: &str, path: &str, record: Value) -> Value {
    let (folder, name) = path.rsplit_once('/').unwrap();
    let path = root.add_sample(folder, Sample::Video, name, json!({}));
    let mut file = json!({"uid": uid, "id": name, "title": uid, "path": path, "isAudio": false, "user_uid": "alice"});
    crate::harness::merge(&mut file, record);
    file
}

/// The names in a zip and how large each is.
fn content(answer: &Answer) -> Vec<(String, usize)> {
    assert_eq!(answer.header("content-type"), "application/zip");
    let mut zip = zip::ZipArchive::new(Cursor::new(&answer.body)).unwrap();
    let count = zip.len();
    let read = |at| {
        let mut file = zip.by_index(at).unwrap();
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).unwrap();
        (file.name().unwrap().into_owned(), bytes.len())
    };
    (0..count).map(read).collect()
}

#[test]
fn a_playlist_and_a_subscription_are_sent_as_a_zip_to_those_whose_they_are() {
    let outside = Folder::new();
    let app = App::prepared(&[("ytdl_multi_user_mode", "true")], |root| {
        let mine = "users/alice/subscriptions/channels/Somebody";
        let files = [
            video(root, "first", "users/alice/video/clip", json!({})),
            video(root, "second", "users/alice/video/more/clip", json!({})),
            video(root, "upload", &format!("{mine}/upload"), json!({"sub_id": "sub"})),
            // Its record leads to where alice's files are not.
            video(root, "astray", "users/alice/video/astray", json!({"path": outside.write("astray.mp4", "secret")})),
        ];
        let database = json!({
            "files": files,
            "playlists": [{"id": "list", "name": "Größte Hits", "user_uid": "alice", "type": "video",
                "uids": ["second", "astray", "gone", "first"]}],
            "subscriptions": [{"id": "sub", "name": "Somebody", "url": "https://example.com/c/a", "type": "video",
                "user_uid": "alice", "isPlaylist": false, "paused": true}],
        });
        root.write_json("appdata/local_db.json", &database);
    });
    let [_, alice, bob] = ["admin", "alice", "bob"].map(|name| app.join(name));
    let ask = |who: &str, what: Value| app.post("/api/downloadFileFromServer").jwt(who).json(what);
    let size = app.root.at("users/alice/video/clip.mp4").metadata().unwrap().len() as usize;

    // In the playlist's order, and no two by the same name.
    let sent = ask(&alice, json!({"playlist_id": "list"})).expect(200);
    assert_eq!(content(&sent), [("clip.mp4".into(), size), ("clip (2).mp4".into(), size)]);
    let name = sent.header("content-disposition");
    assert!(name.starts_with("attachment; ") && name.contains("Gr%C3%B6%C3%9Fte"), "{name}");
    app.logged("astray.mp4 out of the archive");
    let sent = ask(&alice, json!({"sub_id": "sub"})).expect(200);
    assert_eq!(content(&sent), [("upload.mp4".into(), size)]);
    assert!(sent.header("content-disposition").contains("Somebody.zip"));

    for what in [json!({"playlist_id": "list"}), json!({"sub_id": "sub"}), json!({"uid": "first"})] {
        ask(&bob, what).expect(404);
    }
    for what in [json!({"playlist_id": "other"}), json!({"sub_id": "other"}), json!({"uid": "astray"}), json!({})] {
        ask(&alice, what).expect(404);
    }
}
