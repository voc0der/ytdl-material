//! The buttons of the downloads page that act on the whole queue, on a multi-user server where
//! everyone has their own. The limit of downloads at once is 0, so that none ever starts: resuming
//! one marks it ready to run.

use crate::downloads::Server;
use crate::harness::{App, each, list, sorted, text};
use crate::site::{playlist, watch};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const QUEUE_ONLY: (&str, &str) = ("ytdl_max_concurrent_downloads", "0");

/// A download as it is stored when it has just been added, other than these fields.
pub fn stored(uid: &str, fields: Value) -> Value {
    let mut download = json!({
        "uid": uid, "url": watch(uid), "type": "video", "title": uid, "options": {}, "step_index": 0,
        "finished_step": true, "finished": false, "running": false, "paused": false, "error": null,
        "timestamp_start": 1_790_000_000_000_u64,
    });
    crate::harness::merge(&mut download, fields);
    download
}

/// One download in each state.
fn downloads(user: &str) -> Vec<Value> {
    let queued = |state: &str, fields: Value| {
        let mut download = stored(&format!("{user}-{state}"), json!({"user_uid": user}));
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

#[test]
fn a_button_that_makes_no_sense_changes_nothing() {
    let queue = json!([
        stored("waiting", json!({})),
        stored("paused", json!({"paused": true})),
        stored("over", json!({"paused": true, "finished": true})),
        stored("cancelled", json!({"paused": true, "cancelled": true})),
        stored("elsewhere", json!({"url": "file:///etc/passwd", "paused": true})),
    ]);
    let server = Server::with(&[QUEUE_ONLY], json!({"download_queue": queue}));
    let refused = [
        ("pauseDownload", "paused", "Download paused is already paused!"),
        ("resumeDownload", "waiting", "Download waiting is not paused!"),
        ("resumeDownload", "over", "Download over has ended and cannot be resumed."),
        ("resumeDownload", "cancelled", "Download cancelled has ended and cannot be resumed."),
        ("cancelDownload", "over", "Download over could not be cancelled before completing."),
    ];
    for (button, uid, said) in refused {
        assert_eq!(server.press(button, uid)["success"], false, "{button} {uid}");
        server.0.logged(said);
    }
    for button in ["pauseDownload", "resumeDownload", "cancelDownload", "restartDownload", "clearDownload"] {
        assert_eq!(server.press(button, "nothing")["success"], false, "{button}");
    }
    assert_eq!(server.0.database()["download_queue"], queue);
    // Nothing is downloaded from there, however it came to be on the list.
    assert_eq!(server.press("restartDownload", "elsewhere"), json!({"success": false, "new_download_uid": null}));
    server.0.logged("only http and https URLs are accepted");
}

#[test]
fn a_skipped_duplicate_can_only_be_retried_while_there_is_one() {
    let skipped = |uid: &str, fields: Value| {
        let mut download = stored(uid, json!({"finished": true, "duplicate_skip_only": true, "file_uids": ["there"]}));
        crate::harness::merge(&mut download, fields);
        download
    };
    let queue = json!([
        skipped("lost", json!({"file_uids": ["gone"]})),
        skipped("ordinary", json!({"duplicate_skip_only": false})),
        skipped("without", json!({"file_uids": null})),
        skipped("elsewhere", json!({"url": "file:///etc/passwd"})),
        skipped("right", json!({})),
    ]);
    let files = json!([{"uid": "there", "title": "There", "path": "video/There.mp4"}]);
    let server = Server::with(&[QUEUE_ONLY], json!({"download_queue": queue, "files": files}));
    let retry = |uid: &str, action: &str| {
        server.0.post("/api/retryDuplicateDownload").json(json!({"download_uid": uid, "action": action}))
    };
    for uid in ["lost", "ordinary", "without", "elsewhere", "nothing"] {
        let refused = retry(uid, "copy").expect(400).json();
        assert_eq!(refused["error"], "This skipped duplicate is no longer available to retry.", "{uid}");
    }
    retry("right", "something").expect(400);
    assert_eq!(server.0.database()["download_queue"], queue);
    let again = retry("right", "copy").ok()["download"].take();
    assert_eq!((&again["options"]["duplicateAction"], &again["finished"]), (&json!("copy"), &json!(false)));
    assert_eq!(server.download("right"), Value::Null);
}

#[test]
fn one_of_a_subscription_that_is_gone_fails() {
    let queue = [
        stored("orphan", json!({"sub_id": "gone"})),
        stored("failed", json!({"sub_id": "gone", "error": "ERROR: before"})),
        stored("other", json!({})),
    ];
    let server = Server::with(&[], json!({"download_queue": queue}));
    let orphan = server.ended("orphan");
    assert_eq!(orphan["error"], "Download failed as subscription with id 'gone' is missing!");
    assert_eq!(orphan["error_type"], "sub_id_missing");
    assert_eq!(server.ended("other")["error"], Value::Null);
    assert_eq!(server.download("failed")["error"], "ERROR: before");
}

#[test]
fn what_a_subscription_cannot_have_is_not_found_again() {
    let of = |uid: &str, fields: Value| {
        let mut download = stored(uid, json!({"sub_id": "s", "sub_name": "S"}));
        crate::harness::merge(&mut download, fields);
        download
    };
    let failed = |uid: &str, url: &str, error: &str| {
        of(uid, json!({"url": url, "finished": true, "error": error, "error_summary": error}))
    };
    let queue = [
        of("members", json!({"url": playlist("mixed")})),
        of("unnamed", json!({"url": playlist("said")})),
        failed("private", "https://youtu.be/aaaaaaaaaaa", "ERROR: Private video"),
        failed("later", "https://youtu.be/bbbbbbbbbbb", "ERROR: Premieres in 3 hours"),
        failed("broken", "https://youtu.be/ccccccccccc", "ERROR: HTTP Error 500"),
        of("unknown", json!({"url": "https://example.com/what", "paused": true})),
        of("unwanted", json!({"url": "https://youtu.be/ddddddddddd", "paused": true})),
        of("last", json!({"url": "https://youtu.be/eeeeeeeeeee", "paused": true})),
    ];
    let subscription = json!({"id": "s", "name": "S", "url": playlist("s"), "type": "video", "paused": true});
    let database = json!({"download_queue": queue, "subscriptions": [subscription]});
    let server = Server(App::prepared(&[("ytdl_skip_join_only_videos", "true")], |root| {
        crate::site::install(root);
        let members = "Join this channel to get access to members-only content";
        let videos = json!({"one": {"lookup_error": members}});
        crate::site::set(root, videos, json!({"mixed": ["one"], "said": []}));
        root.write_json("appdata/local_db.json", &database);
    }));
    let archived = || sorted(each(&server.0.database()["archives"], "id"));

    // The video that is for members is another than the download is of.
    assert_eq!(server.ended("members")["error_type"], "join_only");
    server.0.logged("Could not archive failed subscription download 'members' because no source id was available.");
    assert_eq!(archived(), ["one"]);
    assert_eq!(server.ended("unnamed")["error_type"], "info_retrieve_failed");

    for uid in ["private", "later", "broken", "unknown", "unwanted"] {
        assert_eq!(server.press("clearDownload", uid)["success"], true);
    }
    server.0.logged("Could not archive failed subscription download 'unknown'");
    assert_eq!(archived(), ["aaaaaaaaaaa", "ddddddddddd", "one"]);

    server.0.break_database();
    server.0.post("/api/clearDownload").json(json!({"download_uid": "last"})).expect(500);
    server.0.logged("Failed to archive skipped subscription video youtube:eeeeeeeeeee for subscription s");
    server.0.repair_database();
}

#[test]
fn downloads_start_some_time_apart() {
    let server = Server::start(&[("ytdl_min_sleep_between_downloads", "0.4")]);
    let started = Instant::now();
    let downloads = ["one", "two"].map(|id| server.queue(&watch(id), json!({})));
    for uid in &downloads {
        assert_eq!(server.ended(uid)["error"], Value::Null);
    }
    // Both are looked up and then fetched.
    assert!(started.elapsed() >= Duration::from_millis(1200), "{:?}", started.elapsed());
}

#[test]
fn a_database_that_cannot_be_written_is_told_of() {
    let server = Server::start(&[]);
    server.0.change("Downloader", "max_concurrent_downloads", json!(1));
    server.videos(json!({"one": {"held": true}}));
    let first = server.queue(&watch("one"), json!({}));
    server.under_way(&first);
    server.queue(&watch("two"), json!({}));
    server.0.break_database();
    // Only now may the second one start.
    server.0.change("Downloader", "max_concurrent_downloads", json!(2));
    server.0.logged("Could not work through the download queue");
    server.videos(json!({}));
    server.0.logged(&format!("Could not store what became of download {first}"));
    server.0.repair_database();
}

#[test]
fn everything_under_way_can_be_killed() {
    let server = Server::start(&[]);
    server.videos(json!({"one": {"held": true}}));
    let uid = server.queue(&watch("one"), json!({}));
    server.under_way(&uid);
    assert_eq!(server.post("killAllDownloads", json!({}))["success"], true);
    let killed = server.ended(&uid);
    assert!(text(&killed["error"]).contains("[download]"), "{killed}");
    assert_eq!(killed["error_type"], "unknown_error");
}
