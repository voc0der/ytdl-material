//! The server's own admin key: made once, kept only as a hash, and replaced by one from the
//! environment while that is set.

use crate::harness::{App, Sample, text};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::thread;

const KEY: &str = "/api/adminAPIKey";
const RECORD: &str = "appdata/users.json";

fn hash(token: &str) -> String {
    Sha256::digest(token).iter().map(|byte| format!("{byte:02x}")).collect()
}

#[test]
fn it_is_made_once_kept_as_a_hash_and_revoked_by_its_id() {
    let app = App::with(&[("ytdl_admin_api_key", "")]);
    assert_eq!(app.get(KEY).ok(), json!({"source": "unset"}));
    // Of two asked for at once, one is made.
    let mut answers = thread::scope(|scope| {
        let asked = [scope.spawn(|| app.post(KEY).send()), scope.spawn(|| app.post(KEY).send())];
        asked.map(|answer| answer.join().unwrap())
    });
    answers.sort_by_key(|answer| answer.status);
    let [made, refused] = answers;
    assert_eq!((made.status, refused.status), (201, 409));
    assert_eq!(made.header("cache-control"), "no-store");
    let (token, id) = (text(&made.json()["token"]), text(&made.json()["id"]));
    let secret = token.strip_prefix("ytdl_admin_").unwrap();
    assert_eq!(URL_SAFE_NO_PAD.decode(secret).unwrap().len(), 32);
    let saved = app.root.read_json(RECORD);
    assert_eq!(saved["admin_api_key"], json!({"id": id, "hash": hash(&token)}));
    assert!(!saved.to_string().contains(&token));
    drop(app);

    // It works on a server with accounts, before there is any.
    let app = App::prepared(&[("ytdl_multi_user_mode", "true"), ("ytdl_admin_api_key", "")], |root| {
        root.write_json(RECORD, &saved);
    });
    app.get(KEY).expect(401);
    app.get(KEY).bearer(&hash(&token)).expect(401);
    app.get(KEY).query("apiKey", &token).expect(401);
    assert_eq!(app.get(KEY).bearer(&token).ok(), json!({"source": "generated", "id": id}));
    let config = app.get("/api/config").bearer(&token).expect(200);
    assert!(config.json()["server_runtime"].is_object());
    assert!(!config.text().contains(&hash(&token)) && !config.text().contains(&token));
    app.post("/api/getUsers").bearer(&token).expect(200);
    app.post("/api/getDuplicates").bearer(&token).json(json!({})).expect(200);
    app.post("/api/generateAPIToken").bearer(&token).json(json!({})).expect(400);
    // A late request of an old Settings page cannot revoke another key.
    let revoke = |id: &str| app.call("DELETE", &format!("{KEY}/{id}"));
    revoke("old-id").bearer(&token).expect(409);
    revoke(&id).bearer(&token).expect(204);
    app.post("/api/getUsers").bearer(&token).expect(401);
    assert_eq!(app.root.read_json(RECORD)["admin_api_key"], Value::Null);

    // An administrator makes and revokes the next one.
    let admin = app.join("admin");
    let next = app.post(KEY).jwt(&admin).expect(201).json();
    revoke(&id).jwt(&admin).expect(409);
    app.post("/api/getUsers").bearer(&text(&next["token"])).expect(200);
    revoke(&text(&next["id"])).jwt(&admin).expect(204);
    app.get(KEY).bearer(&text(&next["token"])).expect(401);
}

#[test]
fn one_from_the_environment_is_the_only_one_while_it_is_set() {
    let key = "c4".repeat(32);
    let saved_key = format!("ytdl_admin_{}", URL_SAFE_NO_PAD.encode([7; 32]));
    let record = json!({"id": "saved", "hash": hash(&saved_key)});
    let app = App::prepared(&[("ytdl_multi_user_mode", "true"), ("ytdl_admin_api_key", &key)], |root| {
        root.write_json(RECORD, &json!({"admin_api_key": record}));
    });
    let revoke = || app.call("DELETE", &format!("{KEY}/saved"));

    app.post("/api/getUsers").bearer(&saved_key).expect(401);
    app.post("/api/getUsers").bearer(&format!("{}x", &key[..63])).expect(401);
    assert_eq!(app.get(KEY).bearer(&key).ok(), json!({"source": "environment"}));
    app.post(KEY).bearer(&key).expect(409);
    revoke().bearer(&key).expect(409);
    // It is written nowhere, and the saved one is left as it was.
    assert_eq!(app.root.read_json(RECORD)["admin_api_key"], record);
    assert!(!app.root.read("appdata/default.json").contains(&key));
    assert!(!app.get("/api/config").bearer(&key).send().text().contains(&key));
    assert!(!app.output().contains(&key));

    // An administrator's own token is not the server's.
    let (admin, alice) = (app.join("admin"), app.join("alice"));
    app.get(KEY).jwt(&alice).expect(403);
    let own = text(&app.post("/api/generateAPIToken").jwt(&admin).json(json!({})).ok()["token"]);
    app.get(KEY).bearer(&own).expect(403);
    app.post(KEY).bearer(&own).expect(403);
    revoke().bearer(&own).expect(403);

    // The key reaches every account's library by name.
    let as_key = |route: &str| app.post(route).bearer(&key);
    let in_alices = |route: &str| as_key(route).query("library", "alice");
    let permission = json!({"user_uid": "alice", "permission": "filemanager", "new_value": "no"});
    as_key("/api/changeUserPermissions").json(permission).expect(200);
    app.post("/api/getDuplicates").jwt(&alice).expect(403);
    in_alices("/api/getDuplicates").json(json!({})).expect(200);
    app.root.add_sample("users/alice/video", Sample::Video, "clip", json!({}));
    as_key("/api/runTask").json(json!({"task_key": "missing_db_records"})).expect(200);
    let videos = app.get("/api/getMp4s").bearer(&key).query("library", "alice").ok();
    let playlist = json!({"playlistName": "Private playlist", "uids": [videos["mp4s"][0]["uid"]]});
    let made = in_alices("/api/createPlaylist").json(playlist).ok();
    let read = in_alices("/api/getPlaylist").json(json!({"playlist_id": made["new_playlist"]["id"]})).ok();
    assert_eq!(read["playlist"]["user_uid"], "alice");
    app.post("/api/getPlaylists").bearer(&own).query("library", "alice").json(json!({})).expect(403);
    as_key("/api/getPlaylists").query("library", "missing-account").json(json!({})).expect(400);
    assert_eq!(in_alices("/api/stopShadow").ok(), json!({"success": true}));
    let password = json!({"new_password": "another-password"});
    assert_eq!(as_key("/api/auth/changePassword").json(password).ok(), json!({"success": true}));
}
