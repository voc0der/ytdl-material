//! What a subscription makes of its channel: a playlist of its own, copies of the channel's, and
//! checks that look no further back than a date.

use crate::harness::{App, Folder, Sample, each, list, sorted, text};
use serde_json::{Value, json};
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

/// Stands in for yt-dlp and lists what `site.json` has for each address, or fails with its text.
/// It passes over what is in the archive it is given, and stops at a date, as yt-dlp does.
const YT_DLP: &str = r#"#!/usr/bin/env python3
import json, os, sys
here = os.path.dirname(os.path.abspath(__file__))
args = sys.argv[1:]
urls = [arg for arg in args if arg.startswith('http')]
if not urls:
    print('2026.12.20')
    sys.exit()
def option(name):
    return args[args.index(name) + 1] if name in args else None
archive = option('--download-archive')
known = open(archive).read().split('\n') if archive and os.path.exists(archive) else []
with open(os.path.join(here, 'calls.jsonl'), 'a') as calls:
    calls.write(json.dumps({'args': args, 'known': sorted(filter(None, known))}) + '\n')
with open(os.path.join(here, 'site.json')) as file:
    site = json.load(file)
if option('--playlist-items') == '0':
    print(json.dumps(site['channel']))
    sys.exit()
oldest = option('--break-match-filters')
for url in urls:
    found = site.get(url, [])
    if isinstance(found, str):
        print(found, file=sys.stderr)
        sys.exit(1)
    if '--dump-single-json' in args:
        print(json.dumps({'entries': found}))
        continue
    for entry in found:
        if entry['extractor'].lower() + ' ' + entry['id'] in known:
            continue
        if oldest and entry.get('timestamp', 1e12) < int(oldest.split('=?')[1]):
            sys.exit(101)
        print(json.dumps(entry), flush=True)
"#;

const BIN: &str = "appdata/bin";
const CHANNEL: &str = "https://www.youtube.com/@somebody";
const CHANNEL_ID: &str = "UCaaaaaaaaaaaaaaaaaaaaaa";
/// The playlist of all of its videos.
const UPLOADS: &str = "https://www.youtube.com/playlist?list=UUaaaaaaaaaaaaaaaaaaaaaa";

fn watch(id: &str) -> String {
    format!("https://www.youtube.com/watch?v={id}")
}

/// An upload from this many days ago.
fn upload(id: &str, days: u64) -> Value {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs();
    json!({"id": id, "title": format!("Upload {id}"), "extractor": "Youtube", "extractor_key": "Youtube",
        "ie_key": "Youtube", "webpage_url": watch(id), "url": watch(id), "timestamp": now - days * 24 * 60 * 60})
}

struct Server(App);

impl Server {
    /// `site` is what there is by address.
    fn start(site: Value) -> Self {
        Self::with(site, &[])
    }

    fn with(mut site: Value, more: &[(&str, &str)]) -> Self {
        site["channel"] =
            json!({"id": CHANNEL_ID, "channel_id": CHANNEL_ID, "title": "Somebody", "uploader": "Somebody"});
        let env = [&[("ytdl_max_concurrent_downloads", "0")], more].concat();
        Self(App::prepared(&env, |root| {
            root.write_program(&format!("{BIN}/yt-dlp"), YT_DLP);
            root.write(&format!("{BIN}/calls.jsonl"), "");
            root.write_json(&format!("{BIN}/site.json"), &site);
        }))
    }

    fn change(&self, address: &str, found: Value) {
        let mut site = self.0.root.read_json(&format!("{BIN}/site.json"));
        site[address] = found;
        self.0.root.write_json(&format!("{BIN}/site.json"), &site);
    }

    #[track_caller]
    fn post(&self, route: &str, body: Value) -> Value {
        self.0.post(&format!("/api/{route}")).json(body).ok()
    }

    fn status(&self, id: &str) -> Value {
        self.post("getSubscription", json!({"id": id}))["subscription"]["refresh_status"].take()
    }

    /// Subscribes and waits for the first check. Gives the id.
    fn subscribe(&self, options: Value) -> String {
        let mut body = json!({"url": CHANNEL, "audioOnly": false});
        crate::harness::merge(&mut body, options);
        let id = text(&self.post("subscribe", body)["new_sub"]["id"]);
        self.finished(&id);
        id
    }

    fn check(&self, id: &str) {
        self.post("checkSubscription", json!({"sub_id": id}));
        self.finished(id);
    }

    fn finished(&self, id: &str) {
        self.0.wait("the check ends", || {
            let phase = self.status(id)["phase"].take();
            ["queued", "complete", "error"].iter().any(|ended| phase == *ended)
        });
    }

    /// The videos that wait to be downloaded.
    fn queued(&self) -> Vec<String> {
        let downloads = self.post("downloads", json!({"page_size": 100}))["downloads"].take();
        sorted(each(&downloads, "url"))
    }

    fn calls(&self) -> Vec<Value> {
        let calls = self.0.root.read(&format!("{BIN}/calls.jsonl"));
        calls.lines().map(|line| serde_json::from_str(line).unwrap()).collect()
    }

    /// Has the server find these uploads in the subscription's folder.
    fn add_files(&self, uploads: &[Value]) {
        for upload in uploads {
            self.0.root.add_sample(
                "subscriptions/channels/Somebody",
                Sample::Video,
                &text(&upload["id"]),
                upload.clone(),
            );
        }
        self.post("runTask", json!({"task_key": "missing_db_records"}));
    }

    /// The playlists by name, with the titles of their files in order.
    fn playlists(&self) -> Vec<(String, Vec<String>)> {
        let playlists = self.post("getPlaylists", json!({}))["playlists"].take();
        let files = self.0.get("/api/getMp4s").ok()["mp4s"].take();
        let title = |uid: &Value| {
            let file = list(&files).iter().find(|file| file["uid"] == *uid);
            text(&file.unwrap_or_else(|| panic!("{uid} is not in {files}"))["title"])
        };
        let of = |playlist: &Value| (text(&playlist["name"]), list(&playlist["uids"]).iter().map(title).collect());
        sorted(list(&playlists).iter().map(of).collect())
    }
}

fn titles(ids: &[&str]) -> Vec<String> {
    ids.iter().map(|id| format!("Upload {id}")).collect()
}

#[test]
fn it_keeps_a_playlist_of_what_was_downloaded() {
    let server = Server::start(json!({}));
    let id = server.subscribe(json!({"autoCreatePlaylist": true}));
    assert!(server.playlists().is_empty());
    server.add_files(&[upload("a", 1)]);
    assert_eq!(server.playlists(), [("Somebody".into(), titles(&["a"]))]);
    server.add_files(&[upload("b", 1), upload("c", 1)]);
    let (name, members) = server.playlists().remove(0);
    assert_eq!((name.as_str(), sorted(members)), ("Somebody", titles(&["a", "b", "c"])));

    // One that was taken out by hand comes back with the next change of the subscription.
    let playlist = server.post("getPlaylists", json!({}))["playlists"][0].take();
    let mut changed = playlist.clone();
    changed["uids"].as_array_mut().unwrap().pop();
    server.post("updatePlaylist", json!({"playlist": changed}));
    assert_eq!(server.playlists()[0].1.len(), 2);
    server.post("updateSubscription", json!({"subscription": {"id": id, "auto_create_playlist": true}}));
    assert_eq!(server.playlists()[0].1.len(), 3);

    // Without the subscription there is no playlist of it.
    assert_eq!(server.post("unsubscribe", json!({"sub_id": id, "deleteMode": true}))["success"], true);
    assert!(server.playlists().is_empty());
}

#[test]
fn a_playlist_with_other_files_in_it_outlives_the_subscription() {
    let server = Server::start(json!({}));
    let id = server.subscribe(json!({"autoCreatePlaylist": true}));
    let mut own = upload("own", 1);
    own["thumbnail"] = json!("https://example.com/own.jpg");
    server.0.root.add_sample("video", Sample::Video, "own", own);
    server.add_files(&[upload("a", 1)]);
    let files = server.0.get("/api/getMp4s").ok()["mp4s"].take();
    let mut playlist = server.post("getPlaylists", json!({}))["playlists"][0].take();
    playlist["uids"] = json!(each(&files, "uid"));
    server.post("updatePlaylist", json!({"playlist": playlist}));
    assert_eq!(server.playlists()[0].1.len(), 2);

    assert_eq!(server.post("unsubscribe", json!({"sub_id": id, "deleteMode": false}))["success"], true);
    assert_eq!(server.playlists(), [("Somebody".into(), titles(&["own"]))]);
    let playlist = server.0.database()["playlists"][0].take();
    let expected = (&Value::Null, &json!("https://example.com/own.jpg"));
    assert_eq!((&playlist["source_sub_id"], &playlist["thumbnailURL"]), expected);
}

#[test]
fn a_playlist_keeps_its_picture_when_nothing_is_known_of_another() {
    let subscription = json!({"id": "s", "name": "Somebody", "url": CHANNEL, "type": "video", "paused": true});
    let file = |uid: &str, of: Value| json!({"uid": uid, "title": uid, "isAudio": false, "sub_id": of});
    let playlist = json!({"id": "p", "name": "Somebody", "uids": ["a", "own"], "source_sub_id": "s",
        "thumbnailURL": "https://example.com/a.jpg"});
    let database = json!({"subscriptions": [subscription], "playlists": [playlist],
        "files": [file("a", json!("s")), file("own", Value::Null)]});
    let app = App::with_library(&[], |_| database);
    app.post("/api/unsubscribe").json(json!({"sub_id": "s", "deleteMode": false})).expect(200);
    let left = app.database()["playlists"][0].take();
    assert_eq!((&left["uids"], &left["source_sub_id"]), (&json!(["own"]), &Value::Null));
    assert_eq!(left["thumbnailURL"], "https://example.com/a.jpg");
}

#[test]
fn a_channels_playlists_are_copied_in_its_order() {
    let listed = |id: &str, playlist: &str| {
        let mut entry = upload(id, 1);
        entry["playlist_id"] = json!(playlist);
        entry
    };
    let first = "https://www.youtube.com/playlist?list=PL1";
    let second = "https://www.youtube.com/playlist?list=PL2";
    let of_channel = format!("https://www.youtube.com/channel/{CHANNEL_ID}/playlists");
    let server = Server::start(json!({
        CHANNEL: [upload("a", 1), upload("b", 1)],
        &of_channel: [{"id": "PL1", "title": "First"}, {"id": "PL2", "title": "Second", "url": second}],
        first: [listed("b", "PL1"), listed("a", "PL1"), listed("b", "PL1")],
        second: [listed("c", "PL2")],
    }));
    let id = server.subscribe(json!({"retrieveChannelPlaylists": true}));
    // A video that is only in a playlist is downloaded too.
    assert_eq!(server.queued(), ["a", "b", "c"].map(watch));
    // What was downloaded is what they hold.
    server.add_files(&[upload("a", 1)]);
    assert_eq!(server.playlists(), [("First".into(), titles(&["a"]))]);
    server.add_files(&[upload("b", 1), upload("c", 1)]);
    let both = [("First".into(), titles(&["b", "a"])), ("Second".into(), titles(&["c"]))];
    assert_eq!(server.playlists(), both);

    // It follows the channel, and what cannot be listed leaves things as they are.
    server.change(first, json!([listed("a", "PL1"), listed("b", "PL1")]));
    server.check(&id);
    assert_eq!(server.playlists()[0].1, titles(&["a", "b"]));
    server.change(&of_channel, json!("ERROR: Not now"));
    server.check(&id);
    assert_eq!(server.status(&id)["phase"], "complete");
    assert_eq!(server.playlists()[0].1, titles(&["a", "b"]));
    server.0.logged("could not retrieve the playlists of Somebody: ERROR: Not now");

    assert_eq!(server.post("unsubscribe", json!({"sub_id": id, "deleteMode": true}))["success"], true);
    assert!(server.playlists().is_empty());
}

#[test]
fn a_check_stops_at_the_first_upload_that_is_too_old() {
    let server = Server::start(json!({
        UPLOADS: [upload("new", 1), upload("trailer", 2), upload("old", 60), upload("older", 90)],
    }));
    server.change(UPLOADS, {
        let mut trailer = upload("trailer", 2);
        trailer["title"] = json!("A trailer");
        json!([upload("new", 1), trailer, upload("old", 60), upload("older", 90)])
    });
    let id = server.subscribe(json!({"timerange": "now-7days", "titleExclude": "trailer"}));
    assert_eq!(server.queued(), [watch("new")]);
    let calls = server.calls();
    let [_, listing, check] = &calls[..] else { panic!("{calls:?}") };
    for call in [listing, check] {
        let arguments = call["args"].as_array().unwrap();
        assert!(arguments.contains(&json!(UPLOADS)) && arguments.contains(&json!("--lazy-playlist")), "{call}");
    }
    // The check looks up only what may be wanted, and has nothing of its own left behind.
    assert_eq!(check["known"], json!(["youtube trailer"]));
    assert!(!server.0.root.list("subscriptions/channels/Somebody").contains(&"archive.txt".into()));

    // The Shorts tab is not dated, so its check goes a little past those that are inside.
    let shorts = format!("{CHANNEL}/shorts");
    let undated = |id: &str| {
        let mut entry = upload(id, 0);
        entry.as_object_mut().unwrap().remove("timestamp");
        entry
    };
    server.change(&shorts, json!([undated("new"), undated("old")]));
    server.post("updateSubscription", json!({"subscription": {"id": id, "url": shorts}}));
    let before = server.calls().len();
    server.check(&id);
    let calls = server.calls().split_off(before);
    let check = calls.last().unwrap();
    let arguments = each_argument(check);
    assert_eq!(arguments[arguments.iter().position(|argument| argument == "--playlist-items").unwrap() + 1], "1:12");
    assert_eq!(check["known"], json!(["youtube old"]));
    assert_eq!(server.queued(), [watch("new")]);
}

fn each_argument(call: &Value) -> Vec<String> {
    list(&call["args"]).iter().map(text).collect()
}

#[test]
fn elsewhere_what_is_too_old_is_passed_over() {
    let url = "https://example.com/c/somebody";
    let uploads = json!([upload("old", 60), upload("new", 1), upload("undated", 0)]);
    let checked = |more: &[(&str, &str)]| {
        let server = Server::with(json!({url: uploads}), more);
        // One without an id that its uploads could be listed by.
        server.change("channel", json!({"id": "somebody", "title": "Somebody"}));
        server.subscribe(json!({"url": url, "timerange": "now-7days"}));
        (server.queued(), server.calls().last().unwrap()["known"].clone())
    };
    assert_eq!(checked(&[]), (["new", "undated"].map(watch).into(), json!(["youtube old"])));

    // An archive of the user's own is not added to. yt-dlp then looks at each date itself.
    let own = Folder::new();
    let archive = own.write("mine.txt", "youtube undated");
    let arguments = format!("--download-archive,,{}", archive.display());
    let known = checked(&[("ytdl_custom_args", &arguments)]);
    assert_eq!(known, (["new", "old"].map(watch).into(), json!(["youtube undated"])));
    assert_eq!(fs::read_to_string(&archive).unwrap(), "youtube undated");
}
