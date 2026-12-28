//! Who can read the comments of a file, and who can have them retrieved.

use crate::harness::{App, Sample, each, text};
use serde_json::{Value, json};
use std::thread::sleep;
use std::time::Duration;

/// Stands in for yt-dlp reading comments.
const YT_DLP: &str = r#"#!/usr/bin/env python3
import json, os, sys
if '--write-comments' in sys.argv:
    comments = [{'id': 'first', 'parent': 'root', 'text': 'A comment', 'author': '@someone', 'like_count': 2},
        {'id': 'first.reply', 'parent': 'first', 'text': 'Agreed', 'author': '@another'}]
    print(json.dumps({'id': 'video', 'comments': comments}))
elif '--version' in sys.argv:
    print('2026.12.20')
"#;

struct Library {
    app: App,
    /// The sessions of admin, alice and bob.
    tokens: [String; 3],
    alices: String,
    bobs: String,
}

const ADMIN: usize = 0;
const ALICE: usize = 1;
const BOB: usize = 2;

impl Library {
    fn start() -> Self {
        let env = [
            ("ytdl_multi_user_mode", "true"),
            ("ytdl_max_concurrent_downloads", "0"),
            ("ytdl_enable_comments", "true"),
        ];
        let app = App::prepared(&env, |root| {
            root.write_program("appdata/bin/yt-dlp", YT_DLP);
        });
        let tokens = ["admin", "alice", "bob"].map(|name| app.join(name));
        for user in ["alice", "bob"] {
            let info =
                json!({"id": format!("{user}-clip"), "webpage_url": format!("https://www.youtube.com/watch?v={user}")});
            app.root.add_sample(&format!("users/{user}/video"), Sample::Video, "clip", info);
        }
        app.post("/api/runTask").jwt(&tokens[ADMIN]).json(json!({"task_key": "missing_db_records"})).expect(200);
        let only = |token: &str| text(&app.get("/api/getMp4s").jwt(token).ok()["mp4s"][0]["uid"]);
        Self { alices: only(&tokens[ALICE]), bobs: only(&tokens[BOB]), app, tokens }
    }

    fn post(&self, who: usize, route: &str, body: Value) -> Value {
        self.app.post(route).jwt(&self.tokens[who]).json(body).ok()
    }

    fn read(&self, who: usize, uid: &str) -> Value {
        self.post(who, "/api/getComments", json!({"uid": uid}))
    }

    fn retrieve(&self, who: usize, uid: &str) -> Value {
        let mut answer = self.post(who, "/api/retrieveComments", json!({"uid": uid}));
        if answer["success"] == true {
            self.app.wait("the comments are retrieved", || {
                sleep(Duration::from_millis(20));
                answer = self.post(who, "/api/getCommentRetrievalStatus", json!({"uid": uid}));
                answer["status"] != "running"
            });
        }
        answer
    }

    fn enable(&self, enabled: bool) {
        let mut config = self.app.get("/api/config").jwt(&self.tokens[ADMIN]).ok()["config_file"].take();
        config["YtdlMaterial"]["Extra"]["enable_comments"] = json!(enabled);
        self.post(ADMIN, "/api/setConfig", json!({"new_config_file": config}));
    }
}

#[test]
fn the_owner_has_them_retrieved_and_reads_them() {
    let library = Library::start();
    let none = json!({"success": true, "comments": [], "fetched_at": null, "supported": true, "retrieving": false, "can_retrieve": true});
    assert_eq!(library.read(ALICE, &library.alices), none);

    let status = library.retrieve(ALICE, &library.alices);

    assert_eq!(status["status"], "complete", "{status}");
    assert_eq!(each(&status["comments"], "id"), ["first", "first.reply"]);
    let saved = library.read(ALICE, &library.alices);
    assert_eq!((&saved["comments"][0]["parent"], &saved["comments"][1]["parent"]), (&Value::Null, &json!("first")));
    assert!(!saved["fetched_at"].is_null());

    // A request that names no file of alice's finds none.
    let not_found = json!({"success": false, "error": "File could not be found"});
    for body in [json!({}), json!({"uid": {"$ne": null}}), json!({"uid": "no-such-file"})] {
        assert_eq!(library.post(ALICE, "/api/getComments", body), not_found);
    }
}

#[test]
fn others_only_read_what_is_shared_with_them() {
    let library = Library::start();
    let app = &library.app;
    let alices = &library.alices;
    library.retrieve(ALICE, alices);

    // Nothing is.
    assert_eq!(library.read(BOB, alices)["success"], false);
    assert_eq!(library.retrieve(BOB, alices)["success"], false);
    assert_eq!(library.post(BOB, "/api/getCommentRetrievalStatus", json!({"uid": alices}))["success"], false);
    app.post("/api/getComments").json(json!({"uid": alices})).expect(401);
    app.post("/api/retrieveComments").json(json!({"uid": alices})).expect(401);

    // The library is.
    library.post(ALICE, "/api/setLibrarySharing", json!({"enabled": true}));
    let in_library = |route: &str| {
        app.post(route).jwt(&library.tokens[BOB]).query("library", "alice").json(json!({"uid": alices})).ok()
    };
    let shared = in_library("/api/getComments");
    assert_eq!((shared["comments"].as_array().unwrap().len(), &shared["can_retrieve"]), (2, &json!(false)));
    assert_eq!(in_library("/api/retrieveComments")["success"], false);
    library.post(ALICE, "/api/setLibrarySharing", json!({"enabled": false}));

    // The file is, with a link.
    library.post(ALICE, "/api/enableSharing", json!({"uid": alices, "is_playlist": false}));
    let share = json!({"uuid": "alice", "uid": alices});
    let shared = app.post("/api/getComments").json(share.clone()).ok();
    assert_eq!((shared["comments"].as_array().unwrap().len(), &shared["can_retrieve"]), (2, &json!(false)));
    app.post("/api/retrieveComments").json(share.clone()).expect(401);
    app.post("/api/getCommentRetrievalStatus").json(share).expect(401);
    app.post("/api/getComments").json(json!({"uuid": "alice", "uid": library.bobs})).expect(401);
    let refused = |answer: crate::harness::Answer| {
        assert!(answer.status == 401 || answer.json()["success"] == false, "{} {}", answer.status, answer.text());
    };
    let elsewhere = app.post("/api/getComments").query("uuid", "alice").query("uid", alices);
    refused(elsewhere.json(json!({"uid": alices})).send());
    for uuid in [json!({"$ne": null}), json!(["alice"])] {
        refused(app.post("/api/getComments").json(json!({"uuid": uuid, "uid": alices})).send());
    }
}

#[test]
fn a_shadow_that_only_reads_cannot_have_them_retrieved() {
    let library = Library::start();
    let alices = &library.alices;
    library.retrieve(ALICE, alices);
    let assign = |shadow: Value| {
        library.post(ADMIN, "/api/updateUser", json!({"change_object": {"uid": "bob", "shadow": shadow}}))
    };

    assign(json!({"target_uid": "alice", "access": "read_only"}));
    let shadowed = library.read(BOB, alices);
    assert_eq!((shadowed["comments"].as_array().unwrap().len(), &shadowed["can_retrieve"]), (2, &json!(false)));
    library.app.post("/api/retrieveComments").jwt(&library.tokens[BOB]).json(json!({"uid": alices})).expect(403);

    assign(json!({"target_uid": "alice", "access": "full"}));
    assert_eq!(library.read(BOB, alices)["can_retrieve"], true);
    assert_eq!(library.retrieve(BOB, alices)["status"], "complete");
}

#[test]
fn nothing_shows_of_them_while_they_are_off() {
    let library = Library::start();
    let alices = &library.alices;
    library.retrieve(ALICE, alices);
    let has_task = || {
        let tasks = library.post(ADMIN, "/api/getTasks", json!({}));
        each(&tasks["tasks"], "key").contains(&"retrieve_comments".into())
    };
    assert!(has_task());

    library.enable(false);

    assert!(!has_task());
    assert_eq!(library.read(ALICE, alices)["success"], false);
    assert_eq!(library.retrieve(ALICE, alices)["success"], false);
    assert_eq!(library.post(ADMIN, "/api/runTask", json!({"task_key": "retrieve_comments"}))["success"], false);
    library.enable(true);
    assert_eq!(library.read(ALICE, alices)["comments"].as_array().unwrap().len(), 2);
}
