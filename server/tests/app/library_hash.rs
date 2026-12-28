//! The hash that tells another program, such as the Jellyfin plugin, that the library changed.

use crate::harness::{App, Sample, text};
use serde_json::json;

const HASH: &str = "/api/getLibraryHash";

fn is_hash(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

#[test]
fn it_is_for_administrators_and_moves_with_the_library() {
    let key = "5d".repeat(32);
    let app = App::with(&[("ytdl_multi_user_mode", "true"), ("ytdl_admin_api_key", &key)]);
    let (admin, alice) = (app.join("admin"), app.join("alice"));
    let hash = || text(&app.get(HASH).bearer(&key).ok()["hash"]);

    app.get(HASH).expect(401);
    app.get(HASH).jwt(&alice).expect(403);
    let answer = app.get(HASH).bearer(&key).expect(200);
    assert_eq!(answer.header("cache-control"), "no-store");
    let first = text(&answer.json()["hash"]);
    assert!(is_hash(&first), "{first}");
    assert_eq!(app.get(HASH).jwt(&admin).ok()["hash"], first);

    app.root.add_sample("users/alice/video", Sample::Video, "sample_mp4", json!({}));
    app.post("/api/runTask").bearer(&key).json(json!({"task_key": "missing_db_records"})).expect(200);
    let imported = hash();
    assert_ne!(imported, first);

    // Watching is not a change to the library.
    let videos = app.get("/api/getMp4s").jwt(&alice).ok();
    let uid = &videos["mp4s"][0]["uid"];
    app.post("/api/incrementViewCount").jwt(&alice).json(json!({"file_uid": uid})).expect(200);
    assert_eq!(hash(), imported);

    app.post("/api/createPlaylist").jwt(&alice).json(json!({"playlistName": "Mix", "uids": [uid]})).expect(200);
    let with_playlist = hash();
    assert_ne!(with_playlist, imported);

    app.post("/api/setLibrarySharing").jwt(&alice).json(json!({"enabled": true})).expect(200);
    assert_ne!(hash(), with_playlist);
}

#[test]
fn it_needs_no_credential_in_single_user_mode() {
    let app = App::start();

    assert!(is_hash(&text(&app.get(HASH).ok()["hash"])));
}
