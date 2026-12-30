//! Playlists that are downloaded in parts, and how those are put together.

use crate::download_queue::stored;
use crate::downloads::Server;
use crate::harness::{each, list, text};
use crate::site::{self, playlist, watch};
use serde_json::{Value, json};

const QUEUE_ONLY: (&str, &str) = ("ytdl_max_concurrent_downloads", "0");
/// Has a playlist of four be one of two parts.
const TWO: (&str, &str) = ("ytdl_max_concurrent_downloads", "2");

/// A part of a playlist, by its number.
fn part(uid: &str, number: usize, fields: Value) -> Value {
    let options = json!({"playlistBatchId": "b", "playlistChunkRange": "1-2", "playlistChunkIndex": number,
        "playlistChunkCount": 3, "playlistChunkTitle": "Mix"});
    let mut part = stored(uid, json!({"url": playlist("mix"), "options": options}));
    crate::harness::merge(&mut part, fields);
    part
}

fn file(uid: &str) -> Value {
    json!({"uid": uid, "id": uid, "title": uid, "path": format!("video/{uid}.mp4"), "isAudio": false})
}

fn titles(server: &Server, playlist: &Value) -> Vec<String> {
    list(&playlist["uids"]).iter().map(|uid| text(&server.file(uid)["title"])).collect()
}

#[test]
fn a_part_that_failed_joins_the_playlist_once_it_is_downloaded() {
    let server = Server::start(&[TWO]);
    let mix = json!({"mix": ["a", "b", "c", "d"]});
    let private = json!({"lookup_error": "Private video. Sign in"});
    server.site(json!({"c": private, "d": private}), mix.clone());
    let made = server.post("downloadFile", json!({"url": playlist("mix")}));
    let [first, second] = &each(&made["downloads"], "uid")[..] else { panic!("{made}") };
    assert_eq!(server.ended(second)["error_type"], "info_retrieve_failed");
    assert_eq!(server.ended(first)["error"], Value::Null);
    let made = || server.0.database()["playlists"].clone();
    server.0.wait("there is a playlist of the first part", || !list(&made()).is_empty());
    assert_eq!(titles(&server, &made()[0]), ["Video a", "Video b"]);

    server.site(json!({}), mix);
    let again = server.press("restartDownload", second);
    let again = text(&again["new_download_uid"]);
    assert_eq!(server.ended(&again)["error"], Value::Null);
    server.0.wait("it has the second part", || list(&made()[0]["uids"]).len() == 4);
    assert_eq!(titles(&server, &made()[0]), ["Video a", "Video b", "Video c", "Video d"]);
    server.until(&again, "part of it", |download| download["container"]["id"] == made()[0]["id"]);
    // Nothing is added by one that has nothing new.
    let known = server.press("restartDownload", &again);
    let known = server.ended(&text(&known["new_download_uid"]));
    assert_eq!((&known["error"], list(&made()).len()), (&Value::Null, 1));
}

#[test]
fn no_playlist_is_made_of_parts_that_all_failed() {
    let server = Server::start(&[TWO]);
    let refused = ["a", "b", "c", "d"].map(|id| (id.to_string(), json!({"download_error": "HTTP Error 403"})));
    server.site(refused.into_iter().collect(), json!({"mix": ["a", "b", "c", "d"]}));
    let made = server.post("downloadFile", json!({"url": playlist("mix")}));
    let parts = each(&made["downloads"], "uid");
    assert_eq!(parts.len(), 2);
    for part in &parts {
        assert_eq!(server.ended(part)["error_type"], "unknown_error");
        server.0.wait("it is done with", || server.download(part)["playlist_batch_finalized"] == true);
        assert_eq!(server.download(part)["container"], Value::Null);
    }
    assert_eq!(server.0.database()["playlists"], json!([]));
}

#[test]
fn the_last_part_to_go_lets_the_others_be_put_together() {
    let done = |uid: &str, number, files: Value, own: &str| {
        part(uid, number, json!({"finished": true, "file_uids": files, "container": {"id": own, "uids": []}}))
    };
    // Each has a playlist of its own, as older versions made them, and one video is in both.
    let queue = [
        part("last", 3, json!({"paused": true})),
        done("second", 2, json!(["b", "c"]), "own-2"),
        done("first", 1, json!(["a", "b"]), "own-1"),
        stored("alone", json!({"options": {"playlistBatchId": "b"}, "paused": true})),
    ];
    let own = |id: &str, uids: Value| json!({"id": id, "name": id, "uids": uids});
    let files = ["a", "b", "c"].map(file);
    let database = json!({
        "download_queue": queue,
        "files": files,
        "playlists": [own("own-1", json!(["a", "b"])), own("own-2", json!(["b", "c"])), own("mine", json!(["c"]))],
    });
    let server = Server::with(&[QUEUE_ONLY], database);
    // This one says that it is a part, and is of a single video.
    assert_eq!(server.press("cancelDownload", "alone")["success"], true);
    assert_eq!(list(&server.0.database()["playlists"]).len(), 3);
    assert_eq!(server.press("cancelDownload", "last")["success"], true);
    let playlists = server.0.database()["playlists"].clone();
    assert_eq!(each(&playlists, "name"), ["mine", "Mix"]);
    assert_eq!(playlists[1]["uids"], json!(["a", "b", "c"]));
    let leads_to = |uid: &str| server.download(uid)["container"]["id"].clone();
    assert_eq!([leads_to("first"), leads_to("second")], [playlists[1]["id"].clone(), playlists[1]["id"].clone()]);
}

#[test]
fn parts_of_one_video_lead_to_that_video() {
    let done = json!({"finished": true, "file_uids": ["a"]});
    let queue = [part("first", 1, done.clone()), part("second", 2, done), part("last", 3, json!({"paused": true}))];
    let server = Server::with(&[QUEUE_ONLY], json!({"download_queue": queue, "files": [file("a")]}));
    assert_eq!(server.press("cancelDownload", "last")["success"], true);
    assert_eq!(server.download("first")["container"]["uid"], "a");
    assert_eq!(server.0.database()["playlists"], json!([]));
}

#[test]
fn a_playlist_with_a_file_that_is_gone_is_left_as_it_is() {
    let done = json!({"finished": true, "file_uids": ["a", "gone"], "playlist_batch_finalized": true,
        "playlist_batch_container_id": "p"});
    let late = json!({"options": {"playlistBatchId": "b", "playlistChunkRange": "3-3", "playlistChunkIndex": 2,
        "additionalArgs": "--playlist-items,,3"}});
    let database = json!({
        "download_queue": [part("first", 1, done), part("late", 2, late)],
        "files": [file("a")],
        "playlists": [{"id": "p", "name": "Mix", "uids": ["a", "gone"]}],
    });
    let server = Server(crate::harness::App::prepared(&[], |root| {
        site::install(root);
        site::set(root, json!({}), json!({"mix": ["a", "b", "c"]}));
        root.write_json("appdata/local_db.json", &database);
    }));
    assert_eq!(server.ended("late")["error"], Value::Null);
    server.0.logged("Could not add the files of a playlist chunk started again to playlist 'Mix'.");
    assert_eq!(server.0.database()["playlists"][0]["uids"], json!(["a", "gone"]));
}

#[test]
fn a_playlist_is_one_download_where_there_is_nothing_to_split() {
    let server = Server::start(&[QUEUE_ONLY]);
    server.site(json!({}), json!({"one": ["a"], "none": []}));
    let made = |url: &str, options: Value| {
        let mut request = json!({"url": url});
        crate::harness::merge(&mut request, options);
        server.post("downloadFile", request)["downloads"].take()
    };
    let titles = |made: &Value| each(made, "title");
    assert_eq!(titles(&made(&playlist("one"), json!({}))), ["one"]);
    // What cannot be listed is found out by the download itself.
    for name in ["none", "nothing"] {
        assert_eq!(list(&made(&playlist(name), json!({}))).len(), 1);
    }
    let account = json!({"youtubeUsername": "me", "youtubePassword": "secret"});
    assert_eq!(titles(&made("https://example.com/watch?v=a&list=one", account)), ["one"]);
    let calls = site::calls(&server.0.root);
    let asked = calls.last().unwrap().join(" ");
    assert!(asked.contains("--yes-playlist --username me --password secret"), "{asked}");

    // Some sites are listed as videos by themselves, which say where in the playlist they are.
    let each_by_itself = json!([{"id": "a", "playlist_title": "Some", "playlist_index": 1},
        {"id": "b", "playlist_index": 45}]);
    let alone = json!([{"id": "a"}]);
    site::set_listings(&server.0.root, json!({playlist("some"): each_by_itself, playlist("alone"): alone}));
    let parts = titles(&made(&playlist("some"), json!({})));
    assert_eq!(parts, ["Some [Chunk 1/3: 1-20]", "Some [Chunk 2/3: 21-40]", "Some [Chunk 3/3: 41-45]"]);
    assert_eq!(list(&made(&playlist("alone"), json!({}))).len(), 1);
}

#[test]
fn a_pasted_playlist_is_queued_like_any_other() {
    let server = Server::start(&[QUEUE_ONLY]);
    server.site(json!({}), json!({"mix": ["a", "b"]}));
    let urls = [playlist("mix"), watch("a")];
    let answer = server.post("downloadFiles", json!({"urls": urls}));
    assert_eq!(answer["queued_count"], 2);
    let queue = &server.0.database()["download_queue"];
    assert_eq!(each(queue, "url"), [watch("a"), playlist("mix")]);
    assert!(list(queue).iter().all(|download| download["options"]["skipDuplicates"] == true));
}
