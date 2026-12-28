//! Subscriptions through the routes. Downloads are held at none at a time, so what a check queues
//! stays queued where a test can see it.

use crate::harness::{App, Sample, each, list, sorted, text};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::thread::{self, sleep};
use std::time::Duration;

/// Stands in for yt-dlp and answers from scenario.json: `source` is the channel's own record and
/// `listing` its uploads. A listing that hangs stays until it is killed, and one with a delay ends
/// by itself once that is up. Every call is kept, and so is the process of the latest listing.
const YT_DLP: &str = r#"#!/usr/bin/env python3
import json, os, sys, time
here = os.path.dirname(os.path.abspath(__file__))
args = sys.argv[1:]
if not any(arg.startswith('http') for arg in args):
    print('2026.12.20')
    sys.exit()
with open(os.path.join(here, 'calls.jsonl'), 'a') as calls:
    calls.write(json.dumps(args) + '\n')
source = '--dump-single-json' in args
if not source:
    with open(os.path.join(here, 'listing.pid'), 'w') as pid:
        pid.write(str(os.getpid()))
with open(os.path.join(here, 'scenario.json')) as scenario:
    answer = json.load(scenario).get('source' if source else 'listing', {})
for entry in answer.get('entries', []):
    print(json.dumps(entry), flush=True)
if 'error' in answer:
    sys.exit(answer['error'])
time.sleep(answer.get('delay', 0))
"#;

const BIN: &str = "appdata/bin";

fn channel(name: &str) -> Value {
    json!({"id": name, "title": name, "uploader": name, "channel_id": name, "thumbnails": []})
}

fn upload(id: &str) -> Value {
    titled(id, &format!("Upload {id}"))
}

fn watch(id: &str) -> String {
    format!("https://example.com/watch/{id}")
}

fn titled(id: &str, title: &str) -> Value {
    json!({"id": id, "title": title, "extractor": "generic", "extractor_key": "Generic", "webpage_url": watch(id),
        "url": watch(id)})
}

struct Server(App);

impl Server {
    fn start() -> Self {
        Self::with(json!([]))
    }

    /// Starts with subscriptions in the database, the way an older version left them.
    fn with(subscriptions: Value) -> Self {
        Self(App::prepared(&[("ytdl_max_concurrent_downloads", "0")], |root| {
            root.write_program(&format!("{BIN}/yt-dlp"), YT_DLP);
            root.write(&format!("{BIN}/calls.jsonl"), "");
            root.write_json("appdata/db.json", &json!({"subscriptions": subscriptions}));
        }))
    }

    #[track_caller]
    fn post(&self, route: &str, body: Value) -> Value {
        self.0.post(&format!("/api/{route}")).json(body).ok()
    }

    fn answer(&self, source: Value, listing: Value) {
        self.0.root.write_json(&format!("{BIN}/scenario.json"), &json!({"source": source, "listing": listing}));
    }

    fn has(&self, name: &str, entries: Value) {
        self.answer(json!({"entries": [channel(name)]}), json!({"entries": entries}));
    }

    /// The arguments of every listing of a link so far.
    fn listings(&self, url: &str) -> Vec<Vec<String>> {
        let calls = self.0.root.read(&format!("{BIN}/calls.jsonl"));
        let calls = calls.lines().map(|line| serde_json::from_str::<Vec<String>>(line).unwrap());
        let listing =
            |call: &Vec<String>| call.iter().any(|arg| arg == url) && !call.contains(&"--dump-single-json".into());
        calls.filter(listing).collect()
    }

    /// A subscription without its files.
    #[track_caller]
    fn sub(&self, id: &str) -> Value {
        self.post("getSubscription", json!({"id": id}))["subscription"].take()
    }

    fn status(&self, id: &str, field: &str) -> Value {
        self.sub(id)["refresh_status"][field].take()
    }

    fn all(&self) -> Value {
        self.post("getSubscriptions", json!({}))["subscriptions"].take()
    }

    /// The links a subscription has queued.
    fn queued(&self, id: &str) -> Vec<String> {
        let downloads = self.post("downloads", json!({"page_size": 100}))["downloads"].take();
        let of_it = list(&downloads).iter().filter(|download| download["sub_id"] == id);
        sorted(of_it.map(|download| text(&download["url"])).collect())
    }

    fn finished(&self, id: &str) {
        self.0.wait("the check ends", || {
            let sub = self.sub(id);
            sub["downloading"] != true && sub["refresh_status"]["active"] != true
        });
    }

    /// Subscribes and waits for the first check. Gives the id.
    #[track_caller]
    fn subscribe(&self, body: Value) -> String {
        let made = self.post("subscribe", body);
        assert!(made["new_sub"].is_object(), "{made}");
        let id = text(&made["new_sub"]["id"]);
        self.finished(&id);
        id
    }

    /// Subscribes to a channel that has nothing yet. Gives the link too.
    #[track_caller]
    fn channel(&self, name: &str) -> (String, String) {
        let url = format!("https://example.com/c/{}", name.to_lowercase().replace(' ', "-"));
        self.has(name, json!([]));
        (self.subscribe(json!({"url": url, "maxQuality": "best", "audioOnly": false})), url)
    }

    /// Runs a check that finds these uploads.
    fn check(&self, (id, url): &(String, String), entries: Value) {
        let before = self.listings(url).len();
        self.has(&text(&self.sub(id)["name"]), entries);
        self.post("checkSubscription", json!({"sub_id": id}));
        self.0.wait("the uploads are listed", || self.listings(url).len() > before);
        self.finished(id);
    }

    /// Has the server find an upload in a subscription's folder. Gives its uid and where it is.
    fn add_file(&self, id: &str, upload: &Value) -> (String, PathBuf) {
        let folder = format!("subscriptions/channels/{}", text(&self.sub(id)["name"]));
        let path = self.0.root.add_sample(&folder, Sample::Video, &text(&upload["id"]), upload.clone());
        self.post("runTask", json!({"task_key": "missing_db_records"}));
        let files = self.post("getSubscription", json!({"id": id}))["files"].take();
        let file = list(&files).iter().find(|file| file["url"] == upload["webpage_url"]);
        (text(&file.unwrap_or_else(|| panic!("{files}"))["uid"]), path)
    }
}

/// Answers every request with this, and gives its address.
fn site(content_type: &'static str, body: &'static [u8]) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    thread::spawn(move || {
        for connection in listener.incoming() {
            let mut connection = connection.unwrap();
            let mut request = BufReader::new(connection.try_clone().unwrap());
            let mut line = String::new();
            request.read_line(&mut line).unwrap();
            // Cut off before it answers.
            if line.contains("cut-off") {
                continue;
            }
            while line != "\r\n" {
                line.clear();
                request.read_line(&mut line).unwrap();
            }
            let head = format!("HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\n", body.len());
            write!(connection, "{head}Connection: close\r\n\r\n").unwrap();
            connection.write_all(body).unwrap();
        }
    });
    format!("http://{address}")
}

#[test]
fn a_check_the_last_shutdown_cut_off_is_let_go() {
    let url = "https://example.com/c/interrupted";
    let server = Server::with(json!([{
        "id": "interrupted-sub",
        "name": "Interrupted Channel",
        "url": url,
        "type": "video",
        "isPlaylist": false,
        "paused": true,
        "downloading": true,
        "child_process": {"pid": 999999},
        "refresh_status": {"active": true, "phase": "collecting", "discovered_count": 3, "started_at": 1_700_000_000_000_u64},
    }]));

    let sub = server.sub("interrupted-sub");
    assert_eq!(sub["downloading"], false);
    let status = &sub["refresh_status"];
    assert_eq!([&status["active"], &status["phase"]], [&json!(false), &json!("cancelled")]);
    assert_eq!(status["discovered_count"], 3);

    // So it can be checked again.
    server.check(&("interrupted-sub".into(), url.into()), json!([]));
    assert_eq!(server.status("interrupted-sub", "phase"), "complete");
}

#[test]
fn subscribing_names_it_after_its_source_and_queues_what_is_there() {
    let server = Server::start();
    let url = "https://example.com/c/first";
    server.has("First Channel", json!([upload("first-1"), upload("first-2")]));
    let id = server
        .subscribe(json!({"url": url, "timerange": "now-7days", "customFileOutput": "%(upload_date)s %(title)s"}));

    let sub = server.sub(&id);
    assert_eq!([&sub["name"], &sub["timerange"]], ["First Channel", "now-7days"]);
    assert_eq!(sub["custom_output"], "%(upload_date)s %(title)s");
    let status = &sub["refresh_status"];
    assert_eq!((&status["phase"], &status["queued_count"]), (&json!("queued"), &json!(2)));
    assert_eq!(status["pending_download_count"], 2);
    assert_eq!(server.queued(&id), [watch("first-1"), watch("first-2")]);
    assert!(server.listings(url)[0].contains(&"--flat-playlist".into()));

    // One whose name is taken has a folder of its own, and leaves the first one's alone.
    server.has("First Channel", json!([]));
    let second = server.subscribe(json!({"url": "https://example.com/c/second"}));
    let name = text(&server.sub(&second)["name"]);
    assert_eq!(name, format!("First Channel - {second}"));
    for (name, id) in [("First Channel", id), (&name, second)] {
        let kept = format!("subscriptions/channels/{name}/subscription_backup.json");
        assert_eq!(server.0.root.read_json(&kept)["id"], id);
    }
}

#[test]
fn one_whose_link_cannot_be_read_is_kept_so_that_it_can_be_removed() {
    let server = Server::start();
    let url = "https://example.com/c/unreadable";
    server.answer(json!({"error": format!("ERROR: Unsupported URL: {url}")}), json!({}));
    assert_eq!(server.post("subscribe", json!({"url": url, "name": null}))["new_sub"], Value::Null);

    let all = server.all();
    let [sub] = &list(&all)[..] else { panic!("{all}") };
    assert_eq!((&sub["url"], sub["name"].as_str().unwrap_or_default()), (&json!(url), ""));
    let shown = server.post("getSubscription", json!({"id": sub["id"]}));
    assert_eq!((&shown["subscription"]["file_count"], &shown["files"]), (&json!(0), &json!([])));
    assert_eq!(server.post("unsubscribe", json!({"sub_id": sub["id"], "deleteMode": true}))["success"], true);
}

#[test]
fn a_folder_that_cannot_be_made_fails_the_check_and_nothing_else() {
    let server = Server::start();
    // Longer than a folder's name may be, as a channel's can be.
    server.has(&"日本語のプレイリスト".repeat(30), json!([]));
    let id = server.subscribe(json!({"url": "https://example.com/c/long-name"}));

    assert_eq!(server.status(&id, "phase"), "error");
    let error = text(&server.status(&id, "error"));
    assert!(error.to_lowercase().contains("name too long"), "{error}");
    server.0.get("/healthz").expect(200);
}

#[test]
fn one_is_found_by_its_name_and_without_its_files() {
    let server = Server::start();
    let (id, _) = server.channel("Named Channel");
    server.add_file(&id, &upload("named-1"));

    let by_name = server.post("getSubscription", json!({"name": "Named Channel"}));
    assert_eq!((&by_name["subscription"]["id"], &by_name["subscription"]["file_count"]), (&json!(id), &json!(1)));
    assert_eq!(list(&by_name["files"]).len(), 1);

    let without = server.post("getSubscription", json!({"id": id, "include_videos": false}));
    assert_eq!((&without["files"], without["subscription"].get("videos")), (&json!([]), None));
    assert_eq!(without["subscription"]["file_count"], 1);
    server.0.post("/api/getSubscription").json(json!({"id": "no-such-subscription"})).expect(400);
}

#[test]
fn only_uploads_whose_titles_pass_the_filters_are_queued() {
    let server = Server::start();
    let url = "https://example.com/c/filtered";
    let entries = json!([
        titled("host-desk", "The Host at the Desk: Weekly Roundup"),
        titled("host-team", "the host and THE NEWS TEAM on the week"),
        titled("guest", "A Guest Talks Books"),
        // Spaced out and cased otherwise, it still counts.
        titled("host-spaced", "Late night with  the   HOST"),
    ]);
    server.has("Filtered Channel", entries.clone());
    let filters = json!({"url": url, "titleInclude": " the Host ", "titleExclude": "the news team", "customArgs": ""});
    let id = server.subscribe(filters);

    let sub = server.sub(&id);
    assert_eq!([&sub["title_include"], &sub["title_exclude"]], ["the Host", "the news team"]);
    assert_eq!(server.queued(&id), [watch("host-desk"), watch("host-spaced")]);
    // What they turned away is not in the archive, so a filter changed later lets it in.
    assert_eq!(server.post("getArchives", json!({"sub_id": id}))["archives"], json!([]));
    server.post("updateSubscription", json!({"subscription": {"id": id, "title_exclude": ""}}));
    server.check(&(id.clone(), url.into()), entries);
    assert_eq!(server.sub(&id)["title_exclude"], "");
    assert_eq!(server.queued(&id), [watch("host-desk"), watch("host-spaced"), watch("host-team")]);

    // One left blank is not kept.
    server.has("Unfiltered Channel", json!([]));
    let blank = json!({"url": "https://example.com/c/unfiltered", "titleInclude": "   ", "titleExclude": ""});
    let sub = server.sub(&server.subscribe(blank));
    assert_eq!((sub.get("title_include"), sub.get("title_exclude")), (None, None));
}

#[test]
fn settings_are_saved_other_than_arguments_a_download_may_not_have() {
    let server = Server::start();
    let refused = |route: &str, body: Value| {
        let refused = server.0.post(&format!("/api/{route}")).json(body).expect(400).json();
        assert_eq!(refused["success"], false);
        assert!(text(&refused["error"]).contains("--exec"), "{refused}");
    };
    refused("subscribe", json!({"url": "https://example.com/c/refused", "customArgs": "--exec,,touch /tmp/owned"}));
    assert_eq!(server.all(), json!([]));

    let (id, _) = server.channel("Kept Channel");
    refused("updateSubscription", json!({"subscription": {"id": id, "custom_args": "--exec,,touch /tmp/owned"}}));
    assert_eq!(server.sub(&id).get("custom_args"), None);

    let change = json!({"subscription": {"id": id, "paused": true, "maxQuality": "720"}});
    assert_eq!(server.post("updateSubscription", change)["success"], true);
    let sub = server.sub(&id);
    assert_eq!((&sub["paused"], &sub["maxQuality"]), (&json!(true), &json!("720")));

    // Only a check finds a channel's playlists, so asking for them starts one.
    let (id, url) = server.channel("Collector Channel");
    let before = server.listings(&url).len();
    server.post("updateSubscription", json!({"subscription": {"id": id, "retrieve_channel_playlists": true}}));
    server.0.wait("a check starts", || server.listings(&url).len() > before);
    server.finished(&id);
}

#[test]
fn a_check_under_way_can_be_stopped() {
    let server = Server::start();
    let (id, url) = server.channel("Stoppable Channel");
    let listing = json!({"entries": [upload("stoppable-1")], "delay": 600});
    server.answer(json!({"entries": [channel("Stoppable Channel")]}), listing);

    assert_eq!(server.post("checkSubscription", json!({"sub_id": id}))["success"], true);
    server.0.wait("the upload is found", || {
        server.listings(&url).len() == 2 && server.status(&id, "discovered_count") == 1
    });
    let listing: i32 = server.0.root.read(&format!("{BIN}/listing.pid")).parse().unwrap();

    // A name that only sounds like it stops nothing, and starts nothing either.
    let misnamed = server.0.post("/api/cancelSubscriptionCheck").set("Accept", "application/json");
    misnamed.json(json!({"sub_id": id})).expect(404);
    assert_eq!(server.post("cancelCheckSubscription", json!({"sub_id": id}))["success"], true);

    // SAFETY: signal 0 only asks whether the process is there.
    server.0.wait("the listing is gone", || unsafe { libc::kill(listing, 0) } != 0);
    let sub = server.sub(&id);
    assert_eq!((&sub["downloading"], &sub["refresh_status"]["phase"]), (&json!(false), &json!("cancelled")));
    assert!(server.queued(&id).is_empty());
    assert_eq!(server.listings(&url).len(), 2);
    // Nothing is running now, so there is nothing to stop.
    assert_eq!(server.post("cancelCheckSubscription", json!({"sub_id": id}))["success"], false);
}

#[test]
fn unsubscribing_stops_a_check_so_that_nothing_is_queued_after_it() {
    let server = Server::start();
    let (id, _) = server.channel("Abandoned Channel");
    let listing = json!({"entries": [upload("abandoned-1"), upload("abandoned-2")], "delay": 1});
    server.answer(json!({"entries": [channel("Abandoned Channel")]}), listing);
    server.post("checkSubscription", json!({"sub_id": id}));
    server.0.wait("the uploads are found", || server.status(&id, "discovered_count").as_u64() > Some(0));
    assert_eq!(server.sub(&id)["downloading"], true);

    assert_eq!(server.post("unsubscribe", json!({"sub_id": id, "deleteMode": true}))["success"], true);

    // Past the point where the listing would have ended by itself.
    sleep(Duration::from_millis(1500));
    assert!(server.queued(&id).is_empty());
}

#[test]
fn its_downloads_can_be_started_on_request() {
    let server = Server::start();
    let (id, _) = server.channel("On Request Channel");
    server.has("On Request Channel", json!([upload("on-request-1")]));

    assert_eq!(server.post("downloadVideosForSubscription", json!({"subID": id}))["success"], true);
    server.0.wait("the upload is queued", || server.status(&id, "pending_download_count") == 1);
    let missing = server.post("downloadVideosForSubscription", json!({"subID": "no-such-subscription"}));
    assert_eq!(missing["success"], false);
}

#[test]
fn a_file_deleted_for_good_does_not_come_back() {
    let server = Server::start();
    let sub = server.channel("Deleting Channel");
    let delete = |uid: &str, forever: bool, status: u16| {
        let body = json!({"file_uid": uid, "deleteForever": forever});
        server.0.post("/api/deleteSubscriptionFile").json(body).expect(status);
    };
    // One of a family of extractors, as yt-dlp names those of some sites.
    let mut vod = upload("vod-1");
    crate::harness::merge(&mut vod, json!({"extractor": "twitch:vod", "extractor_key": "TwitchVod"}));
    let kept_out = server.add_file(&sub.0, &upload("deleting-1"));
    let family = server.add_file(&sub.0, &vod);
    let allowed_back = server.add_file(&sub.0, &upload("deleting-2"));

    delete(&kept_out.0, true, 200);
    delete(&family.0, true, 200);
    delete(&allowed_back.0, false, 200);
    for (_, path) in [&kept_out, &family, &allowed_back] {
        assert!(!path.exists());
    }
    assert_eq!(server.sub(&sub.0)["file_count"], 0);

    server.check(&sub, json!([upload("deleting-1"), vod, upload("deleting-2")]));
    assert_eq!(server.queued(&sub.0), [watch("deleting-2")]);
    delete(&kept_out.0, true, 404);
}

#[test]
fn files_that_were_deleted_by_hand_are_no_obstacle() {
    let server = Server::start();
    let (id, _) = server.channel("By Hand Channel");
    let (deleted, first) = server.add_file(&id, &upload("by-hand-1"));
    let (_, second) = server.add_file(&id, &upload("by-hand-2"));
    std::fs::remove_file(first).unwrap();
    std::fs::remove_file(second).unwrap();

    let done = server.post("deleteSubscriptionFile", json!({"file_uid": deleted, "deleteForever": false}));
    assert_eq!((&done["success"], &server.sub(&id)["file_count"]), (&json!(true), &json!(1)));

    server.has("By Hand Channel", json!([upload("by-hand-1"), upload("by-hand-2")]));
    let again = server.post("redownloadSubscription", json!({"sub_id": id}));
    assert_eq!(again, json!({"success": true, "deleted_count": 1, "failed_count": 0, "refresh_started": true}));
    server.0.wait("both are queued again", || server.status(&id, "pending_download_count") == 2);
}

#[test]
fn all_of_its_files_can_be_downloaded_again() {
    let server = Server::start();
    let (id, _) = server.channel("Again Channel");
    let (_, path) = server.add_file(&id, &upload("again-1"));
    server.has("Again Channel", json!([upload("again-1")]));

    let again = server.post("redownloadSubscription", json!({"sub_id": id}));
    assert_eq!(again, json!({"success": true, "deleted_count": 1, "failed_count": 0, "refresh_started": true}));
    assert!(!path.exists());
    server.0.wait("it is queued again", || server.status(&id, "pending_download_count") == 1);
}

/// Deleting any other file takes a permission this route does not ask for.
#[test]
fn the_route_for_its_files_deletes_no_other() {
    let server = Server::start();
    let path = server.0.root.add_sample("video", Sample::Video, "other", upload("not-subscribed"));
    server.post("runTask", json!({"task_key": "missing_db_records"}));
    let uid = each(&server.0.get("/api/getMp4s").ok()["mp4s"], "uid").remove(0);

    let delete = json!({"file_uid": uid, "deleteForever": false});
    server.0.post("/api/deleteSubscriptionFile").json(delete).expect(404);
    assert!(path.exists());
}

#[test]
fn unsubscribing_can_delete_what_was_downloaded() {
    let server = Server::start();
    let (id, _) = server.channel("Leaving Channel");
    let (_, path) = server.add_file(&id, &upload("leaving-1"));

    let leave = || server.post("unsubscribe", json!({"sub_id": id, "deleteMode": true}));
    assert_eq!(leave()["success"], true);
    assert!(!path.exists());
    assert_eq!(server.all(), json!([]));
    let again = leave();
    assert_eq!(again["success"], false);
    assert!(text(&again["error"]).contains("not found"), "{again}");
}

/// Two subscriptions, each with a file, and with a file beside theirs that the library does not
/// know. The first is ended with its files, and what is left on the disk is given.
fn left_after(first: Value, second: Value) -> Vec<String> {
    let app = App::prepared(&[("ytdl_max_concurrent_downloads", "0")], |root| {
        let made = |id: &str, folder: &str, about: Value| {
            let folder = format!("subscriptions/channels/{folder}");
            let path = root.add_sample(&folder, Sample::Video, id, json!({}));
            root.write(&format!("{folder}/{id}.jpg"), "picture");
            let mut subscription = json!({"id": id, "url": format!("https://example.com/c/{id}"), "type": "video",
                "isPlaylist": false, "paused": true});
            crate::harness::merge(&mut subscription, about);
            let file = json!({"uid": id, "id": id, "title": id, "path": path, "isAudio": false, "sub_id": id});
            (subscription, file)
        };
        let folder = |about: &Value| if about["use_subfolder"] == false { "" } else { "Shared" };
        let (first_folder, second_folder) = (folder(&first), folder(&second));
        let (first, file) = made("first", first_folder, first);
        let (second, other) = made("second", second_folder, second);
        root.write("subscriptions/channels/Shared/unknown.mp4", "of nobody");
        root.write("subscriptions/playlists/Kept/kept.mp4", "of another kind");
        root.write("subscriptions/channels/.metadata/first/subscription_backup.json", "{}");
        root.write_json("appdata/local_db.json", &json!({"subscriptions": [first, second], "files": [file, other]}));
    });
    let answer = app.post("/api/unsubscribe").json(json!({"sub_id": "first", "deleteMode": true})).ok();
    assert_eq!(answer["success"], true, "{answer}");
    let database = app.database();
    assert_eq!(
        (each(&database["files"], "uid"), each(&database["subscriptions"], "id")),
        (vec!["second".into()], vec!["second".into()])
    );
    assert!(app.root.has("subscriptions/playlists/Kept/kept.mp4") && app.root.has("video"));
    let folders = ["", "/Shared", "/.metadata"].map(|folder| format!("subscriptions/channels{folder}"));
    let names = folders.iter().filter(|folder| app.root.has(folder)).flat_map(|folder| app.root.list(folder));
    // The server writes files of its own there.
    sorted(names.filter(|name| ["first", "second", "unknown"].iter().any(|made| name.starts_with(made))).collect())
}

#[test]
fn only_what_is_its_own_is_deleted_along_with_a_subscription() {
    let second = ["second.info.json", "second.jpg", "second.mp4", "unknown.mp4"];
    // The folder is that of another as well, though it is written another way.
    let left = left_after(json!({"name": "Shared"}), json!({"name": "shared"}));
    assert_eq!(left, [&["first"], &second[..]].concat());
    // Its downloads are among those of others, and only what is written about it has a folder.
    let flat = |name: &str| json!({"name": name, "use_subfolder": false});
    assert_eq!(left_after(flat("first"), flat("other")), second);
    // No name leads out of the folder, or to all of it.
    for name in ["..", ".", "../..", "/", "../playlists/Kept", ""] {
        let left = left_after(json!({"name": name}), json!({"name": "Shared"}));
        for kept in second {
            assert!(left.contains(&kept.into()), "{name:?}: {left:?}");
        }
    }
}

#[test]
fn its_artwork_is_kept_when_it_is_an_image() {
    const IMAGE: &[u8] = b"\x89PNG\r\n\x1a\n";
    let server = Server::start();
    let artwork = |id: &str, status: u16| server.0.get(&format!("/api/subscriptionArtwork/{id}")).expect(status);
    let (plain, _) = server.channel("Plain Channel");
    artwork(&plain, 404);

    let subscribe = |name: &str, picture: String| {
        let mut source = channel(name);
        source["thumbnails"] = json!([{"id": "avatar_uncropped", "url": picture, "width": 88, "height": 88}]);
        server.answer(json!({"entries": [source]}), json!({"entries": []}));
        server.subscribe(json!({"url": format!("https://example.com/c/{name}")}))
    };
    let pictured = artwork(&subscribe("pictured", format!("{}/avatar.png", site("image/png", IMAGE))), 200);
    assert_eq!((pictured.header("content-type"), &pictured.body[..]), ("image/png", IMAGE));

    let page = site("text/html", b"<html><body>Not an image</body></html>");
    for name in ["avatar", "cut-off.png"] {
        let id = subscribe(name, format!("{page}/{name}"));
        artwork(&id, 404);
        assert_eq!(server.sub(&id).get("artwork_file"), None);
    }
}
