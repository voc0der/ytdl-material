//! Downloading again what was skipped as a duplicate.

use crate::harness::App;
use serde_json::{Value, json};

#[test]
fn a_skipped_duplicate_can_be_downloaded_again_by_its_owner() {
    let env = [
        ("ytdl_max_concurrent_downloads", "0"),
        ("ytdl_multi_user_mode", "true"),
        ("ytdl_header_auth_enabled", "true"),
        ("ytdl_header_auth_trusted_proxies", "127.0.0.1, ::1"),
        ("ytdl_header_auth_groups_header", "Remote-Groups"),
    ];
    let skipped = |uid: &str| {
        json!({"uid": uid, "user_uid": "alice", "finished": true, "duplicate_skip_only": true, "file_uids": ["original"],
            "url": "https://example.com/clip", "type": "video", "options": {"maxHeight": "720"}})
    };
    let app = App::prepared(&env, |root| {
        let database = json!({
            "files": [{"uid": "original", "user_uid": "alice", "isAudio": false}],
            "roles": [{"key": "viewer", "permissions": []}],
            "download_queue": [skipped("copy"), skipped("overwrite"), skipped("restricted")],
        });
        root.write_json("appdata/local_db.json", &database);
    });
    let login = |user: &str, groups: &str| {
        let call = app.post("/api/auth/header/login").set("Remote-User", user).set("Remote-Groups", groups);
        call.ok()["token"].as_str().unwrap().to_owned()
    };
    let (alice, bob, admin) = (login("alice", ""), login("bob", ""), login("admin", "admin"));
    let retry = |uid: &str, action: &str| {
        app.post("/api/retryDuplicateDownload").json(json!({"download_uid": uid, "action": action}))
    };

    // Only its owner can, and only in a way there is.
    retry("overwrite", "overwrite").expect(401);
    retry("overwrite", "overwrite").jwt(&bob).expect(400);
    retry("overwrite", "delete").jwt(&alice).expect(400);

    // It is queued with the options it had, once.
    let queued = retry("overwrite", "overwrite").jwt(&alice).ok();
    assert_eq!(queued["download"]["user_uid"], "alice");
    assert_eq!(queued["download"]["options"]["maxHeight"], "720");
    assert_eq!(queued["download"]["options"]["replaceFileUID"], "original");
    retry("overwrite", "overwrite").jwt(&alice).expect(400);

    // Replacing a file takes the permission to manage files. Keeping a copy does not.
    app.post("/api/updateUser")
        .jwt(&admin)
        .json(json!({"change_object": {"uid": "alice", "role": "viewer"}}))
        .expect(200);
    retry("restricted", "overwrite").jwt(&alice).expect(403);
    let copied = retry("copy", "copy").jwt(&alice).ok();
    assert_eq!(copied["download"]["options"]["duplicateAction"], "copy");
    assert_eq!(copied["download"]["options"]["replaceFileUID"], Value::Null);
}
