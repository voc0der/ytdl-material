//! The buttons of the downloads page that act on the whole queue, on a multi-user server where
//! everyone has their own. The limit of downloads at once is 0, so that none ever starts: resuming
//! one marks it ready to run.

use crate::harness::{App, list, sorted, text};
use serde_json::{Value, json};

/// One download in each state.
fn downloads(user: &str) -> Vec<Value> {
    let queued = |state: &str, fields: Value| {
        let uid = format!("{user}-{state}");
        let mut download = json!({
            "uid": uid, "user_uid": user, "url": format!("https://example.com/clips/{uid}"), "type": "video", "title": uid,
            "options": {}, "finished_step": true, "finished": false, "running": false, "paused": false, "error": null,
            "timestamp_start": 1_790_000_000_000_u64,
        });
        crate::harness::merge(&mut download, fields);
        download
    };
    vec![
        queued("waiting", json!({})),
        queued("paused", json!({"paused": true})),
        queued(
            "paused-failed",
            json!({"paused": true, "error": "ERROR: the connection dropped", "error_type": "network"}),
        ),
        queued("failed", json!({"finished": true, "error": "ERROR: video unavailable", "error_type": "unavailable"})),
        queued("done", json!({"finished": true, "percent_complete": 100})),
    ]
}

#[test]
fn the_buttons_act_on_the_downloads_of_who_presses_them() {
    let app = App::prepared(&[("ytdl_multi_user_mode", "true"), ("ytdl_max_concurrent_downloads", "0")], |root| {
        let queue = [downloads("admin"), downloads("alice")].concat();
        root.write_json("appdata/local_db.json", &json!({"download_queue": queue}));
    });
    let admin = app.join("admin");
    let press = |route: &str, body: Value| assert_eq!(app.post(route).jwt(&admin).json(body).ok()["success"], true);
    // Every download, as the database has it.
    let queue = || {
        let state = |download: &Value| {
            let state = if download["paused"] == true {
                "paused"
            } else if download["finished"] == true {
                "finished"
            } else {
                "ready"
            };
            format!("{}:{state}", text(&download["uid"]))
        };
        sorted(list(&app.database()["download_queue"]).iter().map(state).collect())
    };
    let alices = [
        "alice-done:finished",
        "alice-failed:finished",
        "alice-paused-failed:paused",
        "alice-paused:paused",
        "alice-waiting:ready",
    ];
    let expected = |admins: &[&'static str]| [admins, &alices].concat();

    press("/api/pauseAllDownloads", json!({}));
    let paused = [
        "admin-done:finished",
        "admin-failed:finished",
        "admin-paused-failed:paused",
        "admin-paused:paused",
        "admin-waiting:paused",
    ];
    assert_eq!(queue(), expected(&paused));

    // All but the one that failed.
    press("/api/resumeAllDownloads", json!({}));
    let resumed = [
        "admin-done:finished",
        "admin-failed:finished",
        "admin-paused-failed:paused",
        "admin-paused:ready",
        "admin-waiting:ready",
    ];
    assert_eq!(queue(), expected(&resumed));

    press("/api/clearDownloads", json!({"clear_paused": true}));
    assert_eq!(
        queue(),
        expected(&["admin-done:finished", "admin-failed:finished", "admin-paused:ready", "admin-waiting:ready"])
    );
    press("/api/clearDownloads", json!({"clear_errors": true}));
    let cleared = expected(&["admin-done:finished", "admin-paused:ready", "admin-waiting:ready"]);
    assert_eq!(queue(), cleared);

    // Someone without the permission cannot use them.
    let bob = app.join("bob");
    for route in ["/api/pauseAllDownloads", "/api/resumeAllDownloads", "/api/clearDownloads"] {
        let all = json!({"clear_paused": true, "clear_errors": true, "clear_finished": true});
        app.post(route).jwt(&bob).json(all).expect(403);
    }
    assert_eq!(queue(), cleared);
}
