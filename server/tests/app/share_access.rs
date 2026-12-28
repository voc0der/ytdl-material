//! A share link opens one file, or one playlist, to somebody who is not signed in. The share is
//! checked first and the route then acts on the request, so the two have to read the same values.

use crate::harness::{App, Call, Sample, each, list, text};
use serde_json::{Value, json};
use std::collections::HashMap;

struct Shared {
    app: App,
    /// Two files each of alice and bob, by title.
    files: HashMap<String, String>,
    bobs_playlist: String,
    file: Value,
    playlist: Value,
}

/// alice shares her first file, and a playlist it is in. bob shares nothing.
fn shared() -> Shared {
    let app = App::with(&[("ytdl_multi_user_mode", "true"), ("ytdl_max_concurrent_downloads", "0")]);
    let tokens = ["admin", "alice", "bob"].map(|name| app.join(name));
    for user in ["alice", "bob"] {
        for name in ["one", "two"] {
            let id = format!("{user}-{name}");
            app.root.add_sample(&format!("users/{user}/video"), Sample::Video, name, json!({"id": id, "title": id}));
        }
    }
    app.post("/api/runTask").jwt(&tokens[0]).json(json!({"task_key": "missing_db_records"})).expect(200);
    let mut files = HashMap::new();
    let mut playlists = vec![];
    for (user, token) in [("alice", &tokens[1]), ("bob", &tokens[2])] {
        let videos = app.get("/api/getMp4s").jwt(token).ok();
        assert_eq!(list(&videos["mp4s"]).len(), 2);
        files.extend(each(&videos["mp4s"], "title").into_iter().zip(each(&videos["mp4s"], "uid")));
        let playlist = json!({"playlistName": format!("{user}-list"), "uids": [files[&format!("{user}-one")]]});
        playlists.push(text(&app.post("/api/createPlaylist").jwt(token).json(playlist).ok()["new_playlist"]["id"]));
    }
    let share = |uid: &str, is_playlist: bool| {
        app.post("/api/enableSharing").jwt(&tokens[1]).json(json!({"uid": uid, "is_playlist": is_playlist})).expect(200)
    };
    share(&files["alice-one"], false);
    share(&playlists[0], true);
    let file = json!({"uuid": "alice", "uid": files["alice-one"]});
    let playlist = json!({"uuid": "alice", "playlist_id": playlists[0]});
    Shared { app, files, bobs_playlist: playlists[1].clone(), file, playlist }
}

fn with(object: &Value, field: &str, value: impl Into<Value>) -> Value {
    let mut object = object.clone();
    object[field] = value.into();
    object
}

trait Ask<'a> {
    fn ask(self, query: &Value) -> Call<'a>;
}

impl<'a> Ask<'a> for Call<'a> {
    /// Puts the fields of an object in the query.
    fn ask(self, query: &Value) -> Call<'a> {
        query.as_object().unwrap().iter().fold(self, |call, (name, value)| call.query(name, value.as_str().unwrap()))
    }
}

const POSTED: [&str; 3] = ["/api/getFile", "/api/getPlaylist", "/api/downloadFileFromServer"];

#[test]
fn it_opens_what_was_shared() {
    let shared = shared();
    let app = &shared.app;

    assert_eq!(app.post("/api/getFile").json(shared.file.clone()).ok()["file"]["title"], "alice-one");
    app.post("/api/downloadFileFromServer").json(shared.file.clone()).expect(200);
    app.get("/api/stream").ask(&shared.file).set("Range", "bytes=0-0").expect(206);
    app.call("HEAD", "/api/stream").ask(&shared.file).expect(200);

    let listed = app.post("/api/getPlaylist").json(with(&shared.playlist, "include_file_metadata", true)).ok();
    assert_eq!(listed["playlist"]["name"], "alice-list");
    assert_eq!(each(&listed["file_objs"], "title"), ["alice-one"]);
    let in_playlist = with(&shared.playlist, "uid", shared.files["alice-one"].as_str());
    app.get("/api/stream").ask(&in_playlist).set("Range", "bytes=0-0").expect(206);
}

#[test]
fn a_share_in_one_part_of_a_request_does_not_open_what_another_part_names() {
    let shared = shared();
    let app = &shared.app;
    let others = [&shared.files["bob-one"], &shared.files["alice-two"]];

    for query in [&shared.file, &shared.playlist] {
        for uid in others {
            app.post("/api/getFile").ask(query).json(json!({"uid": uid})).expect(401);
            app.post("/api/downloadFileFromServer").ask(query).json(json!({"uid": uid})).expect(401);
        }
        let playlist = json!({"playlist_id": shared.bobs_playlist});
        app.post("/api/getPlaylist").ask(query).json(playlist.clone()).expect(401);
        app.post("/api/downloadFileFromServer").ask(query).json(playlist).expect(401);
    }
    // Nor does one in the body of a GET.
    for body in [shared.file.clone(), with(&shared.playlist, "uid", shared.files["alice-one"].as_str())] {
        for uid in others {
            for route in ["/api/stream", "/api/streamSubtitle"] {
                app.get(route).query("uid", uid).json(body.clone()).expect(401);
            }
        }
    }
}

/// A database can read an object such as `{"$ne": null}` as an operator, which matches records
/// whose ids the caller does not know.
#[test]
fn it_takes_ids_and_not_database_operators() {
    let shared = shared();
    let app = &shared.app;

    for operator in [json!({"$ne": "nothing"}), json!({"$ne": null}), json!({"$regex": "."}), json!(["alice"])] {
        for body in [
            with(&shared.file, "uuid", operator.clone()),
            with(&shared.file, "uid", operator.clone()),
            with(&shared.playlist, "uuid", operator.clone()),
            with(&shared.playlist, "playlist_id", operator.clone()),
            with(&shared.file, "sub_id", operator.clone()),
        ] {
            for route in POSTED {
                app.post(route).json(body.clone()).expect(401);
            }
        }
    }
    app.get("/api/stream").ask(&shared.file).query("uid", &shared.files["bob-one"]).expect(401);
}

#[test]
fn it_has_to_name_a_file_or_a_playlist_and_opens_no_more_than_that() {
    let shared = shared();
    let app = &shared.app;

    for route in POSTED {
        app.post(route).json(json!({"uuid": "alice"})).expect(401);
        app.post(route).json(json!({"uuid": "alice", "sub_id": "any"})).expect(401);
    }
    let not_in_playlist = with(&shared.playlist, "uid", shared.files["alice-two"].as_str());
    app.post("/api/downloadFileFromServer").json(not_in_playlist.clone()).expect(401);
    app.get("/api/stream").ask(&not_in_playlist).expect(401);
}
