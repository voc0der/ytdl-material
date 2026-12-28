//! Subscriptions when something is in their way: a source that fails, a check that is stopped,
//! files that cannot be moved or deleted, and a database that takes no changes.

use crate::cleanup::known;
use crate::deleting::lock;
use crate::harness::{App, Folder, each, list, merge, sorted, text};
use serde_json::{Value, json};
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

/// Stands in for yt-dlp and follows the first of `rules.json` whose words are all among its
/// arguments: it prints the entries, waits for a file when it is to be held, and ends with what
/// there is to say of an error. Without a rule it finds nothing.
const YT_DLP: &str = r#"#!/usr/bin/env python3
import json, os, sys, time
here = os.path.dirname(os.path.abspath(__file__))
args = sys.argv[1:]
if not any(arg.startswith('http') for arg in args):
    print('2026.12.20')
    sys.exit()
with open(os.path.join(here, 'calls.jsonl'), 'a') as calls:
    calls.write(json.dumps(args) + '\n')
with open(os.path.join(here, 'rules.json')) as file:
    rules = json.load(file)
answer = next((answer for words, answer in rules if all(word in args for word in words.split())), {})
for entry in answer.get('entries', []):
    print(json.dumps(entry), flush=True)
if 'hold' in answer:
    open(os.path.join(here, 'held-' + answer['hold']), 'w').close()
    while not os.path.exists(os.path.join(here, answer['hold'])):
        time.sleep(0.02)
if 'error' in answer:
    sys.exit(answer['error'])
"#;

const BIN: &str = "appdata/bin";
const CHANNEL_ID: &str = "UCaaaaaaaaaaaaaaaaaaaaaa";

/// What tells the runs of a check apart: the one for the source itself, those that list by date,
/// and the check's own.
const SOURCE: &str = "--dump-single-json";
const DATED: &str = "--print";
const CHECK: &str = "--dump-json";

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs()
}

fn watch(id: &str) -> String {
    format!("https://example.com/watch/{id}")
}

fn upload(id: &str) -> Value {
    json!({"id": id, "title": format!("Upload {id}"), "extractor": "generic", "extractor_key": "Generic",
        "ie_key": "Generic", "webpage_url": watch(id), "url": watch(id)})
}

/// A subscription that only a test has checked, as the database holds one.
fn subscription(id: &str, more: Value) -> Value {
    let mut subscription = json!({"id": id, "name": id, "url": format!("https://example.com/c/{id}"), "type": "video",
        "isPlaylist": false, "paused": true, "source_info_checked_at": now() * 1000});
    merge(&mut subscription, more);
    subscription
}

/// One of a channel that lists its uploads by date, and with a filter for that.
fn dated(id: &str, more: Value) -> Value {
    let mut dated = subscription(
        id,
        json!({"url": "https://www.youtube.com/@somebody", "channel_id": CHANNEL_ID, "timerange": "now-7days"}),
    );
    merge(&mut dated, more);
    dated
}

struct Server(App);

impl Server {
    fn start(env: &[(&str, &str)], prepare: impl FnOnce(&Folder) -> Value) -> Self {
        let env = [&[("ytdl_max_concurrent_downloads", "0")], env].concat();
        Self(App::with_library(&env, |root| {
            for program in ["yt-dlp", "youtube-dl"] {
                root.write_program(&format!("{BIN}/{program}"), YT_DLP);
            }
            root.write(&format!("{BIN}/rules.json"), "[]");
            root.write(&format!("{BIN}/calls.jsonl"), "");
            prepare(root)
        }))
    }

    fn with(subscriptions: Value) -> Self {
        Self::start(&[], |_| json!({"subscriptions": subscriptions}))
    }

    fn rules(&self, rules: Value) {
        self.0.root.write_json(&format!("{BIN}/rules.json"), &rules);
    }

    /// Waits until yt-dlp is held at a place, and has it go on once `meanwhile` is done.
    fn held(&self, place: &str, meanwhile: impl FnOnce()) {
        self.0.wait(&format!("yt-dlp is held at {place}"), || self.0.root.has(&format!("{BIN}/held-{place}")));
        meanwhile();
        self.0.root.write(&format!("{BIN}/{place}"), "");
    }

    #[track_caller]
    fn post(&self, route: &str, body: Value) -> Value {
        self.0.post(&format!("/api/{route}")).json(body).ok()
    }

    fn sub(&self, id: &str) -> Value {
        self.post("getSubscription", json!({"id": id}))["subscription"].take()
    }

    fn begin(&self, id: &str) {
        assert_eq!(self.post("checkSubscription", json!({"sub_id": id})), json!({"success": true}));
    }

    /// Waits for a check to end, and gives what became of it.
    fn ended(&self, id: &str) -> Value {
        let mut status = Value::Null;
        self.0.wait("the check ends", || {
            status = self.sub(id)["refresh_status"].take();
            status["active"] == false
        });
        status
    }

    fn check(&self, id: &str) -> Value {
        self.begin(id);
        self.ended(id)
    }

    fn queued(&self) -> Vec<String> {
        let downloads = self.post("downloads", json!({"page_size": 100}))["downloads"].take();
        sorted(each(&downloads, "url"))
    }

    fn import(&self, id: &str, archive: &str) {
        use base64::{Engine, engine::general_purpose::STANDARD};
        let archive = format!("data:text/plain;base64,{}", STANDARD.encode(archive));
        self.post("importArchive", json!({"archive": archive, "type": "video", "sub_id": id}));
    }
}

#[test]
fn what_is_on_a_list_that_is_read_in_leaves_the_queue() {
    let server = Server::with(json!([subscription("one", json!({}))]));
    let address = |id: &str| format!("https://www.youtube.com/watch?v={}", id.repeat(11));
    let entry =
        |id: &str| json!({"id": id.repeat(11), "title": id, "extractor": "youtube", "webpage_url": address(id)});
    server.rules(json!([[CHECK, {"entries": [entry("a"), entry("b"), entry("c")]}]]));
    assert_eq!(server.check("one")["queued_count"], 3);
    server.import("one", "youtube aaaaaaaaaaa\n");
    assert_eq!(server.queued(), [address("b"), address("c")]);
    let status = &server.sub("one")["refresh_status"];
    assert_eq!(
        [&status["phase"], &status["queued_count"], &status["skipped_count"]],
        [&json!("queued"), &json!(2), &json!(1)]
    );

    // A check that is under way counts them itself.
    server.rules(json!([[CHECK, {"hold": "listing"}]]));
    server.begin("one");
    server.held("listing", || server.import("one", "youtube bbbbbbbbbbb\n"));
    assert_eq!(server.ended("one")["skipped_count"], 1);
    server.import("one", "youtube ccccccccccc\n");
    assert_eq!(server.queued(), Vec::<String>::new());
    server.import("nobody", "youtube ddddddddddd\n");
}

#[test]
fn what_a_check_finds_is_only_queued_when_it_can_be_had() {
    let server = Server::start(&[("ytdl_skip_join_only_videos", "true")], |root| {
        let mut file = known(root, "subscriptions/channels/one", "known", json!({"sub_id": "one", "id": "before"}));
        file["url"] = watch("before").into();
        let more = json!({"custom_args": "--match-filter,,availability=public", "maxQuality": "720"});
        json!({"subscriptions": [subscription("one", more)], "files": [file]})
    });
    let with = |id: &str, more: Value| {
        let mut upload = upload(id);
        merge(&mut upload, more);
        upload
    };
    let path = server.0.root.at("subscriptions/channels/one/known.mp4");
    let mut entries = vec![
        json!({"id": "untitled", "webpage_url": watch("untitled")}),
        json!({"title": "A talk", "webpage_url": watch("talk"), "availability": "subscriber_only"}),
        with("unlisted", json!({"availability": "unlisted"})),
        with("again", json!({"_filename": path})),
        with("odd", json!({"_filename": "odd.mp4", "formats": "none"})),
    ];
    entries.extend((0..50).map(|number| upload(&format!("more-{number}"))));
    server.rules(json!([[CHECK, {"entries": entries}]]));
    let status = server.check("one");
    let counted = ["discovered", "queued", "skipped"].map(|what| status[format!("{what}_count")].as_i64());
    assert_eq!(counted, [Some(55), Some(52), Some(1)]);
    let queued = server.queued();
    for (id, is_queued) in [("untitled", true), ("odd", true), ("talk", false), ("unlisted", false), ("again", false)] {
        assert_eq!(queued.contains(&watch(id)), is_queued, "{id}");
    }
    let download = &server.0.database()["download_queue"][0]["options"];
    assert_eq!([&download["maxHeight"], &download["additionalArgs"]], ["720", "--match-filter,,availability=public"]);
}

#[test]
fn a_check_that_fails_says_why_and_keeps_what_it_found() {
    let server = Server::with(json!([subscription("one", json!({})), subscription("two", json!({"name": null}))]));
    let check = |id: &str, entries: Value, error: &str| {
        server.rules(json!([[CHECK, {"entries": entries, "error": error}]]));
        server.check(id)
    };
    let failed = check("one", json!([]), "ERROR: There is no such channel");
    assert_eq!([&failed["phase"], &failed["error"]], ["error", "There is no such channel"]);
    for (id, said, told) in [
        ("a", "ERROR: a is gone", "could not read an upload: a is gone"),
        ("b", "ERROR: a is gone\nERROR: b is private", "could not read 2 uploads, the last: b is private"),
        ("c", "Killed", "may not have finished: "),
    ] {
        assert_eq!(check("one", json!([upload(id)]), said)["phase"], "queued");
        server.0.logged(&format!("Subscription check for 'one' {told}"));
    }
    assert_eq!(server.queued(), [watch("a"), watch("b"), watch("c")]);

    // One whose source did not answer before is named once it does.
    server.rules(json!([[SOURCE, {"entries": [{"uploader": "Somebody"}]}]]));
    assert_eq!(server.check("two")["phase"], "complete");
    assert_eq!(server.sub("two")["name"], "Somebody");
    assert!(server.0.root.has("subscriptions/channels/Somebody/subscription_backup.json"));
}

#[test]
fn a_check_that_cannot_store_anything_ends_all_the_same() {
    let server = Server::with(json!([subscription("one", json!({"name": null}))]));
    let uploads: Vec<_> = (0..60).map(|number| upload(&number.to_string())).collect();
    server.rules(json!([
        [SOURCE, {"entries": [{"uploader": "Somebody"}], "hold": "source"}],
        [CHECK, {"entries": uploads}],
    ]));
    server.begin("one");
    server.held("source", || server.0.break_database());
    server.0.logged("Subscription: could not refresh the channel info of ");
    server.0.logged("Could not store what became of a subscription check: ");
    server.0.repair_database();
    assert_eq!(server.check("one")["phase"], "queued");
}

#[test]
fn subscribing_fails_when_it_cannot_be_stored_or_there_is_one_already() {
    let server = Server::with(json!([]));
    let url = "https://example.com/c/one";
    server.rules(json!([[SOURCE, {"entries": [{"uploader": "Somebody"}]}]]));
    let first = server.post("subscribe", json!({"url": url}))["new_sub"].take();
    let again = server.post("subscribe", json!({"url": url}));
    assert_eq!(again["new_sub"], Value::Null);
    assert!(text(&again["error"]).contains("already exists"), "{again}");
    let named = server.post("subscribe", json!({"url": url, "name": "Another"}))["new_sub"].take();
    assert_eq!([&first["name"], &named["name"]], ["Somebody", "Another"]);

    server.rules(json!([[SOURCE, {"entries": [{"uploader": "Late"}], "hold": "source"}]]));
    std::thread::scope(|scope| {
        let late = scope.spawn(|| {
            let body = json!({"url": "https://example.com/c/late"});
            server.0.post("/api/subscribe").json(body).expect(500);
        });
        server.held("source", || server.0.break_database());
        late.join().unwrap();
    });
    server.0.repair_database();
}

#[test]
fn an_accounts_subscriptions_go_with_it() {
    let server = Server::start(&[("ytdl_multi_user_mode", "true")], |_| json!({}));
    server.0.register("admin");
    let (admin, other) = (server.0.login("admin"), server.0.join("other"));
    server.rules(json!([[SOURCE, {"entries": [{"uploader": "Somebody"}]}], [CHECK, {"hold": "listing"}]]));
    let made = server.0.post("/api/subscribe").jwt(&other).json(json!({"url": "https://example.com/c/one"})).ok();
    let owner = text(&made["new_sub"]["user_uid"]);
    server.0.wait("the check is under way", || server.0.root.has(&format!("{BIN}/held-listing")));
    server.0.post("/api/deleteUser").jwt(&admin).json(json!({"uid": owner})).ok();
    // It is there in case the account comes back, and is not checked any more.
    let left = server.0.database()["subscriptions"][0].take();
    assert_eq!([&left["name"], &left["refresh_status"]["phase"]], ["Somebody", "cancelled"]);
}

#[test]
fn a_check_can_be_stopped_wherever_it_is() {
    // Takes a connection, and never says anything.
    let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let picture = format!("http://{}/avatar.png", silent.local_addr().unwrap());
    let playlists = json!({"channel_id": CHANNEL_ID, "retrieve_channel_playlists": true});
    let server = Server::with(json!([
        subscription("one", playlists),
        subscription("two", json!({"source_info_checked_at": 0})),
    ]));
    let cancel = |id: &str| server.post("cancelCheckSubscription", json!({"sub_id": id}))["success"].take();
    let address = format!("https://www.youtube.com/channel/{CHANNEL_ID}/playlists");
    server.rules(json!([[address, {"hold": "playlists"}], [CHECK, {"entries": [upload("a")]}]]));
    server.begin("one");
    server.held("playlists", || assert_eq!(cancel("one"), true));
    assert_eq!(server.ended("one")["phase"], "cancelled");
    assert_eq!(server.queued(), Vec::<String>::new());

    server.rules(json!([[SOURCE, {"entries": [{"thumbnails": [{"id": "avatar", "url": picture}]}]}]]));
    server.begin("two");
    let _connection = silent.accept().unwrap();
    assert_eq!(cancel("two"), true);
    assert_eq!(server.ended("two")["phase"], "cancelled");

    // There is nothing to stop any more, and nothing of what there is not.
    assert_eq!([cancel("two"), cancel("nobody"), cancel("")], [false, false, false]);
    assert_eq!(server.post("checkSubscription", json!({"sub_id": "nobody"})), json!({"success": false}));
    server.0.post("/api/getSubscription").json(json!({})).expect(400);
}

#[test]
fn playlists_that_cannot_be_listed_leave_the_others() {
    let more = json!({"channel_id": CHANNEL_ID, "retrieve_channel_playlists": true});
    let server = Server::with(json!([subscription("one", more)]));
    let of = |playlist: &str, id: &str| {
        let mut entry = upload(id);
        entry["playlist_id"] = playlist.into();
        entry
    };
    let address = |id: &str| format!("https://example.com/list/{id}");
    let listed = ["kept", "private"].map(|id| json!({"id": id, "title": id, "url": address(id)}));
    server.rules(json!([
        [format!("https://www.youtube.com/channel/{CHANNEL_ID}/playlists"), {"entries": [{"entries": listed}]}],
        [address("kept"), {"entries": [of("kept", "a"), of("kept", "a"), upload("b")], "error": "ERROR: It is private"}],
    ]));
    assert_eq!(server.check("one")["phase"], "queued");
    server.0.logged("Subscription: some playlists of one could not be listed: ");
    let kept = &server.0.database()["subscriptions"][0]["channel_playlists"];
    assert_eq!(kept[0]["video_ids"], json!(["a"]));
    assert_eq!(kept[1]["video_ids"], json!([]));
    assert_eq!(server.queued(), [watch("a")]);

    // A channel can have none.
    server.rules(json!([[
        format!("https://www.youtube.com/channel/{CHANNEL_ID}/playlists"),
        {"entries": [{"entries": []}]}
    ]]));
    assert_eq!(server.check("one")["phase"], "complete");
}

#[test]
fn files_that_cannot_be_deleted_are_not_downloaded_again() {
    let server = Server::start(&[], |root| {
        let of =
            |name: &str, id: &str| known(root, &format!("subscriptions/channels/{id}"), name, json!({"sub_id": id}));
        json!({"subscriptions": [subscription("one", json!({})), subscription("two", json!({}))],
            "files": [of("a", "one"), of("b", "one"), of("c", "two")]})
    });
    let redownload = |id: &str| server.post("redownloadSubscription", json!({"sub_id": id}));
    let folder = "subscriptions/channels/one";
    assert_eq!(redownload("nobody")["success"], false);
    lock(&server.0.root, folder, true);
    let told = |answer: &Value| (answer["failed_count"].as_i64().unwrap(), text(&answer["error"]));
    assert_eq!(told(&redownload("one")), (2, "Failed to delete 2 subscription files before redownload.".into()));
    lock(&server.0.root, folder, false);
    lock(&server.0.root, "subscriptions/channels/two", true);
    assert_eq!(told(&redownload("two")), (1, "Failed to delete 1 subscription file before redownload.".into()));
    lock(&server.0.root, "subscriptions/channels/two", false);
    server.0.break_database();
    assert_eq!(redownload("one")["failed_count"], 2);
    server.0.logged("Could not delete subscription file 'a' before redownload: ");
    server.0.repair_database();
}

#[test]
fn its_files_move_with_a_new_name_or_folder() {
    let server = Server::start(&[], |root| {
        let of = |id: &str| json!({"sub_id": id});
        let one = known(root, "subscriptions/channels/one", "a", of("one"));
        // Two records of the same file, which moves once.
        let mut again = one.clone();
        again["uid"] = "again".into();
        let files = [one, again, known(root, "subscriptions/channels/two", "b", of("two"))];
        json!({"subscriptions": [subscription("one", json!({})), subscription("two", json!({})), subscription("three", json!({}))],
            "files": files})
    });
    let root = &server.0.root;
    let update = |change: Value| server.post("updateSubscription", json!({"subscription": change}))["success"].take();
    assert_eq!(update(json!({"id": "one", "name": "New"})), true);
    assert_eq!(root.list("subscriptions/channels/New"), ["a.info.json", "a.mp4", "subscription_backup.json"]);
    assert!(!root.has("subscriptions/channels/one"));
    // It shares the folder of all channels, and what is written about it is kept apart.
    assert_eq!(update(json!({"id": "one", "use_subfolder": false})), true);
    assert!(root.has("subscriptions/channels/a.mp4") && root.has("subscriptions/channels/.metadata/New"));
    assert_eq!(update(json!({"id": "one", "use_subfolder": true})), true);
    assert!(root.has("subscriptions/channels/New/a.mp4") && !root.has("subscriptions/channels/.metadata"));
    let path = root.at("subscriptions/channels/New/a.mp4");
    assert_eq!(server.0.database()["files"][1]["path"], *path.to_string_lossy());
    // There is nothing to move of one without files.
    assert_eq!(update(json!({"id": "three", "name": "Empty"})), true);

    let url = json!({"subscription": {"id": "two", "url": "file:///etc/passwd"}});
    server.0.post("/api/updateSubscription").json(url).expect(400);
    assert_eq!(update(json!({"id": "nobody", "name": "New"})), false);
    lock(root, "subscriptions/channels/two", true);
    assert_eq!(update(json!({"id": "two", "name": "Stuck"})), false);
    lock(root, "subscriptions/channels/two", false);
    server.0.logged("Could not move the files of subscription 'two': ");
    assert_eq!(server.sub("two")["name"], "two");
}

#[test]
fn what_is_left_of_a_subscription_is_deleted_with_it() {
    let server = Server::with(json!([
        subscription("one", json!({"use_subfolder": false})),
        subscription("two", json!({"artwork_file": "two.png"})),
    ]));
    let root = &server.0.root;
    let unsubscribe = |id: &str| server.0.post("/api/unsubscribe").json(json!({"sub_id": id, "deleteMode": true}));
    assert!(root.has("subscriptions/channels/.metadata/one"));
    assert_eq!(unsubscribe("one").ok()["success"], true);
    assert!(!root.has("subscriptions/channels/.metadata"));

    // Neither its picture nor its folder can be removed.
    root.write("appdata/subscription_artwork/two.png/odd", "");
    lock(root, "subscriptions/channels", true);
    unsubscribe("two").expect(500);
    lock(root, "subscriptions/channels", false);
    server.0.logged("subscription_artwork/two.png': ");
    assert_eq!(unsubscribe("two").ok()["success"], false);
}

#[test]
fn a_listing_by_date_that_fails_leaves_the_exact_check() {
    let server = Server::start(&[("ytdl_logger_level", "debug")], |_| {
        let shorts = json!({"url": "https://www.youtube.com/@somebody/shorts"});
        let elsewhere = json!({"url": "https://example.com/c/elsewhere", "channel_id": null,
            "custom_args": "--break-on-existing"});
        let decided = json!({"custom_args": "--playlist-items,,1:5"});
        json!({"subscriptions": [dated("one", json!({})), dated("shorts", shorts), dated("elsewhere", elsewhere),
            dated("decided", decided)]})
    });
    let failing = json!([DATED, {"error": "ERROR: It is down"}]);
    server.rules(json!([failing, [CHECK, {"entries": [upload("a")]}]]));
    assert_eq!(server.check("one")["phase"], "queued");
    server.0.logged("Subscription: could not list the recent uploads of one: ");
    server.0.logged("Subscription: could not list the uploads of one by date, so each one is fetched");
    // The arguments of these decide already what is gone through.
    for id in ["elsewhere", "decided"] {
        assert_eq!(server.check(id)["phase"], "queued", "{id}");
    }

    let mut recent = upload("b");
    recent["timestamp"] = now().into();
    server.rules(json!([[DATED, {"entries": [recent]}], [CHECK, {"entries": [recent]}]]));
    assert_eq!(server.check("one")["phase"], "queued");
    server.0.logged("Subscription: one has 1 uploads inside its date filter");

    // Shorts are listed apart, once it is known how many uploads there were.
    let window = "--print https://www.youtube.com/@somebody/shorts";
    server.rules(json!([[window, {"error": "ERROR: It is down"}], [DATED, {"entries": [upload("a")]}]]));
    assert_eq!(server.check("shorts")["phase"], "complete");
    server.0.logged("Subscription: could not list the recent Shorts of shorts: ");
    server.rules(json!([[DATED, {"entries": [upload("a")]}]]));
    assert_eq!(server.check("shorts")["phase"], "complete");
}

#[test]
fn the_list_of_what_was_downloaded_is_cut_down_to_recent_uploads() {
    let archived = |id: &str| json!({"extractor": "generic", "id": id, "type": "video", "sub_id": "one", "uid": id});
    let server = Server::start(
        &[],
        |_| json!({"subscriptions": [dated("one", json!({}))], "archives": [archived("new"), archived("old")]}),
    );
    let folder = "subscriptions/channels/one";
    let at = |id: &str, days: u64| {
        let mut upload = upload(id);
        upload["timestamp"] = (now() - days * 24 * 60 * 60).into();
        upload
    };
    let listed = json!([at("new", 1)]);
    server.rules(json!([[DATED, {"entries": listed}], [CHECK, {"hold": "check"}]]));
    server.begin("one");
    server.held("check", || assert_eq!(server.0.root.read(&format!("{folder}/archive.txt")), "generic new"));
    server.ended("one");
    assert!(!server.0.root.has(&format!("{folder}/archive.txt")));

    // Without the list there is nothing to cut down or to add to, and it is no obstacle either.
    server.rules(json!([["--no-match-filters", {"hold": "recent"}], [DATED, {"entries": [at("older", 100)]}]]));
    server.begin("one");
    server.held("recent", || {
        let list = server.0.root.at(&format!("{folder}/archive.txt"));
        fs::remove_file(&list).unwrap();
        fs::create_dir(&list).unwrap();
    });
    assert_eq!(server.ended("one")["phase"], "complete");
    for told in ["could not list the recent uploads of one: ", "could not skip the uploads of one that predate"] {
        server.0.logged(told);
    }
    server.0.logged("archive.txt': ");
}

#[test]
fn another_downloader_goes_through_every_upload() {
    let server = Server::start(
        &[("ytdl_default_downloader", "youtube-dl")],
        |_| json!({"subscriptions": [dated("one", json!({"maxQuality": "720"}))]}),
    );
    assert_eq!(server.check("one")["phase"], "complete");
    let calls = server.0.root.read(&format!("{BIN}/calls.jsonl"));
    assert_eq!(calls.lines().count(), 1);
    assert!(calls.contains("bestvideo[height<=720]+bestaudio/best[height<=720]"), "{calls}");
}

#[test]
fn a_scheduled_check_leaves_out_what_is_not_to_be_checked() {
    let env = [
        ("ytdl_max_concurrent_downloads", "1"),
        ("ytdl_max_concurrent_subscription_checks", "-1"),
        ("ytdl_logger_level", "verbose"),
    ];
    let server = Server::start(&env, |_| {
        let on = |more: Value| {
            let mut more = more;
            more["paused"] = false.into();
            more
        };
        json!({"subscriptions": [
            subscription("nameless", on(json!({"name": null}))),
            subscription("streamed", on(json!({"streamingOnly": true}))),
            subscription("busy", on(json!({}))),
        ]})
    });
    server.0.logged("Checking 2 subscription(s), all at once.");
    server.0.logged("Skipped the check of subscription nameless, whose name is not known yet.");
    server.ended("busy");
    let subs = server.0.database()["subscriptions"].take();
    let paused = |id: &str| list(&subs).iter().find(|sub| sub["id"] == id).unwrap()["paused"].clone();
    assert_eq!([paused("streamed"), paused("busy")], [true, false]);

    let video = watch("a");
    server.rules(json!([[&video, {"hold": "download"}], [CHECK, {"entries": [upload("a")]}]]));
    server.check("busy");
    server.0.wait("the download runs", || server.0.root.has(&format!("{BIN}/held-download")));
    server.0.run("subscriptions_check", json!({}));
    server.0.logged("Skipped the check of busy as it is downloading videos.");
    assert_eq!(server.sub("busy")["downloading"], true);
    assert_eq!(server.post("cancelCheckSubscription", json!({"sub_id": "busy"}))["success"], true);
    assert_eq!(server.sub("busy")["downloading"], false);
}

#[test]
fn nothing_is_checked_while_subscriptions_are_turned_off() {
    let env = [("ytdl_allow_subscriptions", "false"), ("ytdl_max_concurrent_subscription_checks", "many")];
    let server = Server::start(&env, |_| {
        let download = json!({"uid": "a", "sub_id": "one", "url": watch("a"), "type": "video", "title": "A",
            "finished": false, "running": false, "paused": true, "error": null, "step_index": 0,
            "finished_step": true, "timestamp_start": 1, "options": {}});
        json!({"subscriptions": [subscription("one", json!({"paused": false}))], "download_queue": [download]})
    });
    server.0.run("subscriptions_check", json!({}));
    server.0.logged("Skipping subscription check as subscriptions are disabled.");
    // On its own page it counts as queued while its downloads wait.
    let status = &server.sub("one")["refresh_status"];
    assert_eq!([&status["phase"], &status["queued_count"]], [&json!("queued"), &json!(1)]);
    // Asked for by somebody, it is checked all the same.
    assert_eq!(server.check("one")["phase"], "complete");
}

#[test]
fn an_entry_that_is_not_on_the_web_is_not_queued() {
    let server = Server::with(json!([subscription("one", json!({}))]));
    let mut local = upload("b");
    local["webpage_url"] = "file:///etc/passwd".into();
    local["url"] = "file:///etc/passwd".into();
    server.rules(json!([[CHECK, {"entries": [upload("a"), local]}]]));
    server.check("one");
    server.0.logged("Refusing to queue a download for ");
    assert_eq!(server.queued(), [watch("a")]);
}

#[test]
fn its_artwork_is_replaced_and_kept_small() {
    use crate::service::Service;
    let site = Service::start(|asked| {
        let (kind, size) = match asked.path.as_str() {
            "/large.png" => ("image/png", (10 << 20) + 1),
            "/new.webp" => ("Image/WebP; charset=binary", 9),
            _ => ("image/jpeg", 9),
        };
        (200, Some(("Content-Type", kind.into())), vec![7; size])
    });
    let server = Server::start(&[], |root| {
        root.write("appdata/subscription_artwork/one.png", "the one before");
        let of = |id: &str| subscription(id, json!({"artwork_file": format!("{id}.png"), "source_info_checked_at": 0}));
        json!({"subscriptions": [of("one"), of("two"), of("three")]})
    });
    let picture = |name: &str| {
        let address = format!("{}/{name}", site.url);
        json!({"entries": [{"thumbnails": [{"url": address, "width": 9, "height": 9}]}]})
    };
    let of = |id: &str| format!("{SOURCE} https://example.com/c/{id}");
    server.rules(json!([
        [of("one"), picture("new.webp")],
        [of("two"), picture("a.jpg")],
        [of("three"), picture("large.png")]
    ]));
    for id in ["one", "two", "three"] {
        server.check(id);
    }
    server.0.logged("Could not keep the artwork of subscription 'three': it is too large");
    assert_eq!(server.0.root.list("appdata/subscription_artwork"), ["one.webp", "two.jpg"]);
}
