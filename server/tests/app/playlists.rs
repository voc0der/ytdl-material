//! Playlists: what may be changed of them, those from older versions, and those that are kept for a
//! subscription.

use crate::cleanup::known;
use crate::harness::{App, Sample, each, list, sorted, text};
use serde_json::{Value, json};

struct Server(App);

impl Server {
    #[track_caller]
    fn post(&self, route: &str, body: Value) -> Value {
        self.0.post(&format!("/api/{route}")).json(body).ok()
    }

    fn stored(&self, id: &str) -> Value {
        let playlists = self.0.database()["playlists"].take();
        list(&playlists).iter().find(|playlist| playlist["id"] == id).cloned().unwrap_or_default()
    }
}

#[test]
fn one_from_an_older_version_goes_by_the_names_of_its_files() {
    let server = Server(App::with_library(&[], |root| {
        let song = json!({"isAudio": true});
        json!({
            "files": [known(root, "video", "a", json!({})), known(root, "audio", "b", song)],
            "playlists": [
                {"id": "named", "name": "Named", "fileNames": ["b", "lost", "a"]},
                {"id": "songs", "name": "Songs", "uids": ["b"]},
            ],
        })
    }));
    let read = server.post("getPlaylist", json!({"playlist_id": "named"}))["playlist"].take();
    assert_eq!(read["uids"], json!(["b", "a"]));
    assert_eq!(server.stored("named")["uids"], json!(["b", "a"]));
    server.0.logged("Left \"lost\" out of playlist named, as there is no such file.");

    // Whether one is music is worked out once.
    assert_eq!(server.stored("songs")["audio_only"], Value::Null);
    let music = server.post("getPlaylists", json!({"audio_only": true}))["playlists"].take();
    assert_eq!(each(&music, "id"), ["songs"]);
    assert_eq!(server.stored("songs")["audio_only"], true);
    server.post("deleteFile", json!({"uid": "a"}));
    assert_eq!(server.stored("named")["audio_only"], true);
}

#[test]
fn it_is_changed_only_to_what_it_can_be() {
    let server = Server(App::with_library(&[], |root| {
        let pictured = json!({"thumbnailPath": root.write("video/a.jpg", "a picture"), "thumbnail_updated_at": 5});
        json!({
            "files": [known(root, "video", "a", pictured)],
            "playlists": [{"id": "p", "name": "P", "uids": ["a"]}],
        })
    }));
    let change = |playlist: Value| server.post("updatePlaylist", json!({"playlist": playlist}))["success"] == true;
    assert!(change(json!({"id": "p", "name": "Renamed"})));
    assert!(!change(json!({"id": "q", "name": "Renamed"})));
    assert!(!change(json!({"id": "p", "uids": ["a", "somebody else's"]})));
    assert!(!change(json!({"id": "p", "uids": "a"})) && !change(json!("p")));
    let stored = server.stored("p");
    assert_eq!((&stored["name"], &stored["uids"]), (&json!("Renamed"), &json!(["a"])));
    let shown = server.post("getPlaylists", json!({}))["playlists"][0].take();
    assert_eq!((&shown["thumbnailFileUid"], &shown["thumbnail_updated_at"]), (&json!("a"), &json!(5)));

    let gone = json!({"playlist_id": "p", "delete_files": true});
    let deleted = json!({"success": true, "playlist_removed": true, "deleted_file_count": 1, "failed_file_count": 0});
    assert_eq!(server.post("deletePlaylist", gone), deleted);
    assert!(!server.0.root.has("video/a.mp4") && server.0.database()["files"] == json!([]));
}

#[test]
fn a_subscription_has_one_as_soon_as_it_has_files() {
    let folder = "subscriptions/channels/S";
    let server = Server(App::with_library(&[("ytdl_max_concurrent_downloads", "0")], |_| {
        let theirs = json!([{"id": "t", "title": "Theirs", "video_ids": ["aaaaaaaaaaa", "ccccccccccc"]}]);
        json!({"subscriptions": [{"id": "s", "name": "S", "url": "https://example.com/s", "type": "video", "paused": true,
            "isPlaylist": false, "retrieve_channel_playlists": true, "channel_playlists": theirs}]})
    }));
    let update = |on: bool| {
        let mut subscription = server.post("getSubscription", json!({"id": "s"}))["subscription"].take();
        subscription["auto_create_playlist"] = on.into();
        server.post("updateSubscription", json!({"subscription": subscription}));
    };
    let playlists = || {
        let playlists = server.0.database()["playlists"].take();
        sorted(
            list(&playlists).iter().map(|playlist| (text(&playlist["name"]), list(&playlist["uids"]).len())).collect(),
        )
    };
    update(true);
    assert_eq!(playlists(), []);
    // The second is in none of the channel's own, and it is not said where the third is from.
    let videos = [("a", "https://youtu.be/aaaaaaaaaaa"), ("b", "https://youtu.be/bbbbbbbbbbb"), ("c", "")];
    for (count, (name, url)) in videos.into_iter().enumerate() {
        let info = json!({"title": name, "webpage_url": url, "id": null, "extractor": null, "extractor_key": null, "thumbnail": null});
        server.0.root.add_sample(folder, Sample::Video, name, info);
        server.0.run("missing_db_records", json!({}));
        server.0.wait("it is in the playlist", || playlists().contains(&("S".into(), count + 1)));
    }
    assert_eq!(playlists(), [("S".into(), 3), ("Theirs".into(), 1)]);
    update(true);
    assert_eq!(playlists(), [("S".into(), 3), ("Theirs".into(), 1)]);
}
