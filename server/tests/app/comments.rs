//! Who can read the comments of a file, and who can have them retrieved.

use crate::downloads::Server;
use crate::harness::{App, Sample, each, list, text};
use crate::site;
use serde_json::{Value, json};
use std::thread::sleep;
use std::time::Duration;

/// Stands in for yt-dlp reading comments.
///
/// What is in `comments.json` by the address decides what it answers, if anything is.
const YT_DLP: &str = r#"#!/usr/bin/env python3
import json, os, sys, time
if '--write-comments' in sys.argv:
    here = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(here, 'calls.jsonl'), 'a') as calls:
        calls.write(json.dumps(sys.argv[1:]) + '\n')
    def answer():
        if not os.path.exists(os.path.join(here, 'comments.json')):
            return None
        with open(os.path.join(here, 'comments.json')) as file:
            return json.load(file).get(sys.argv[-1])
    while answer() == 'wait':
        time.sleep(0.02)
    if isinstance(answer(), str):
        print(answer(), file=sys.stderr)
        sys.exit(1)
    if answer():
        print(json.dumps(answer()))
        sys.exit()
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

/// One person's library, with what yt-dlp answers for each of its files.
struct Own(App);

const TASK: &str = "retrieve_comments";

fn watch(name: &str) -> String {
    format!("https://www.youtube.com/watch?v={name}")
}

fn comments(count: usize) -> Value {
    let comment = |number| json!({"id": format!("c{number}"), "parent": "root", "text": format!("Comment {number}")});
    json!({"id": "video", "comments": (0..count).map(comment).collect::<Vec<_>>()})
}

impl Own {
    fn start(names: &[&str], env: &[(&str, &str)]) -> Self {
        let env = [&[("ytdl_enable_comments", "true")], env].concat();
        let app = App::prepared(&env, |root| {
            root.write_program("appdata/bin/yt-dlp", YT_DLP);
            root.write("appdata/bin/calls.jsonl", "");
            for name in names {
                let info = json!({"id": name, "title": name, "webpage_url": watch(name)});
                root.add_sample("video", Sample::Video, name, info);
            }
            let elsewhere = json!({"id": "elsewhere", "title": "elsewhere", "webpage_url": "https://example.com/1"});
            root.add_sample("video", Sample::Video, "elsewhere", elsewhere);
        });
        app.post("/api/runTask").json(json!({"task_key": "missing_db_records"})).expect(200);
        Self(app)
    }

    fn post(&self, route: &str, body: Value) -> Value {
        self.0.post(route).json(body).ok()
    }

    fn answers(&self, answers: Value) {
        let new = self.0.root.write_json("appdata/bin/comments.new", &answers);
        std::fs::rename(new, self.0.root.at("appdata/bin/comments.json")).unwrap();
    }

    fn uid(&self, name: &str) -> String {
        let files = self.0.get("/api/getMp4s").ok()["mp4s"].take();
        let file = list(&files).iter().find(|file| file["title"] == name);
        text(&file.unwrap_or_else(|| panic!("{name} is not in {files}"))["uid"])
    }

    /// The texts of the comments kept of a file.
    fn kept(&self, name: &str) -> Vec<String> {
        each(&self.post("/api/getComments", json!({"uid": self.uid(name)}))["comments"], "text")
    }

    /// Runs the task with these options, and gives what came of it and why it failed.
    fn run(&self, options: Value) -> (Value, String) {
        self.post("/api/updateTaskOptions", json!({"task_key": TASK, "new_options": options}));
        let task = || self.post("/api/getTask", json!({"task_key": TASK}))["task"].take();
        let before = task()["last_ran"].take();
        self.post("/api/runTask", json!({"task_key": TASK}));
        self.0.wait("the task ends", || {
            let task = task();
            task["running"] == false && task["last_ran"] != before
        });
        let task = task();
        (task["result"].clone(), task["error"].as_str().unwrap_or_default().to_owned())
    }

    fn calls(&self) -> Vec<Vec<String>> {
        let calls = self.0.root.read("appdata/bin/calls.jsonl");
        calls.lines().map(|line| serde_json::from_str(line).unwrap()).collect()
    }
}

fn result(retrieved: u32, updated: u32, skipped: u32, empty: u32, failed: u32) -> Value {
    json!({"retrieved": retrieved, "updated": updated, "skipped": skipped, "empty": empty, "failed": failed})
}

#[test]
fn the_task_retrieves_those_of_the_whole_library() {
    let own = Own::start(&["one", "none", "off", "gone"], &[]);
    own.answers(json!({
        watch("one"): comments(3),
        watch("none"): comments(0),
        watch("off"): {"id": "off", "comments": null},
        watch("gone"): "ERROR: Video unavailable",
    }));
    // What is elsewhere has no comments that can be read.
    assert_eq!(own.run(json!({"max_comments": 2})), (result(1, 0, 1, 2, 1), String::new()));
    assert_eq!(own.kept("one"), ["Comment 0", "Comment 1"]);
    assert!(own.calls()[0].iter().any(|argument| argument.contains("max_comments=2,all,all,10")), "{:?}", own.calls());

    // Those there are stay as they are, until they are to be renewed. Nothing in their place is no
    // reason to drop them.
    own.answers(json!({watch("one"): comments(1)}));
    assert_eq!(own.run(json!({"max_comments": 5})).0, result(3, 0, 2, 0, 0));
    assert_eq!(own.kept("one").len(), 2);
    let update = json!({"max_comments": 5, "update_existing": true, "include_threads": false});
    assert_eq!(own.run(update.clone()).0, result(0, 4, 1, 0, 0));
    assert_eq!(own.kept("one"), ["Comment 0"]);
    assert!(own.calls().last().unwrap().iter().any(|argument| argument.contains("max_comments=5,all,0,0,1")));
    let all = ["one", "none", "off", "gone"];
    own.answers(all.iter().map(|name| (watch(name), comments(0))).collect());
    assert_eq!(own.run(update.clone()).0, result(0, 0, 1, 4, 0));
    assert_eq!(own.kept("one"), ["Comment 0"]);
    own.answers(all.iter().map(|name| (watch(name), json!("ERROR: Not now"))).collect());
    let (counts, error) = own.run(update);
    assert_eq!(counts, result(0, 0, 1, 0, 4));
    assert!(error.contains("could not be retrieved for any of 4 file(s)"), "{error}");
    let (counts, error) = own.run(json!({"max_comments": 0}));
    assert_eq!(counts, Value::Null);
    assert!(error.contains("between 1 and 10000"), "{error}");

    // They are all deleted once, and not again at the next run.
    assert_eq!(own.run(json!({"delete_all": true})).0, json!({"deleted": 4, "failed": 0}));
    assert_eq!(own.kept("one"), Vec::<String>::new());
    let info = own.0.root.read_json("video/one.info.json");
    assert_eq!((&info["title"], info["ytdl_material"].get("comments")), (&json!("one"), None));
    let task = own.post("/api/getTask", json!({"task_key": TASK}))["task"].take();
    assert_eq!(task["options"]["delete_all"], false);
}

#[test]
fn those_of_synced_music_can_be_left_out() {
    let own = Own::start(&["spotify", "music", "video"], &[]);
    let (_, root) = {
        let uids = ["spotify", "music", "video"].map(|name| own.uid(name));
        let (status, root) = own.0.stop();
        let mut database = root.read_json("appdata/local_db.json");
        let track = |uid: &str| json!([{"file_uid": uid, "title": "A song"}]);
        database["spotify_playlists"] = json!([{"uid": "s", "name": "S", "tracks": track(&uids[0]), "paused": true}]);
        database["youtube_playlists"] = json!([
            {"uid": "m", "name": "M", "youtube_music": true, "tracks": track(&uids[1]), "paused": true},
            {"uid": "v", "name": "V", "youtube_music": false, "tracks": track(&uids[2]), "paused": true},
        ]);
        root.write_json("appdata/local_db.json", &database);
        (status, root)
    };
    let own = Own(App::start_in(root, &[("ytdl_enable_comments", "true")]).unwrap_or_else(|error| panic!("{error}")));
    assert_eq!(own.run(json!({"exclude_spotify": true, "exclude_youtube_music": true})).0, result(1, 0, 3, 0, 0));
    assert_eq!(own.kept("video").len(), 2);
    assert_eq!(own.run(json!({"exclude_spotify": true})).0, result(1, 0, 3, 0, 0));
    assert_eq!((own.kept("music").len(), own.kept("spotify").len()), (2, 0));
}

#[test]
fn a_player_can_go_further_down_than_what_is_kept() {
    let own = Own::start(&["one"], &[("ytdl_allow_interactive_comment_scroll", "true")]);
    own.post("/api/updateTaskOptions", json!({"task_key": TASK, "new_options": {"max_comments": 2}}));
    let uid = own.uid("one");
    let ask = |page: Value| own.post("/api/retrieveComments", json!({"uid": uid, "page": page}));
    let came = |page: u32| {
        let mut status = Value::Null;
        own.0.wait("they are retrieved", || {
            status = own.post("/api/getCommentRetrievalStatus", json!({"uid": uid, "page": page}));
            status["status"] != "running"
        });
        status
    };
    own.answers(json!({watch("one"): comments(30)}));
    assert_eq!(ask(json!(1))["success"], true);
    let first = came(1);
    assert_eq!((list(&first["comments"]).len(), &first["has_more"]), (2, &json!(true)));
    // Pages add at least twenty, and only the first is kept.
    assert_eq!(ask(json!(2))["success"], true);
    let second = came(2);
    assert_eq!((list(&second["comments"]).len(), &second["has_more"]), (22, &json!(true)));
    assert_eq!(own.kept("one").len(), 2);
    ask(json!(3));
    assert_eq!(came(3)["has_more"], false);
    for page in [json!(0), json!("x"), json!(1.5)] {
        assert_eq!(ask(page)["error"], "Invalid comment page.");
    }

    own.answers(json!({watch("one"): "ERROR: Sign in at http://me:secret@proxy to go on"}));
    ask(json!(1));
    let failed = came(1);
    assert_eq!(
        (&failed["status"], &failed["error"]),
        (&json!("failed"), &json!("Sign in at http://***@proxy to go on"))
    );
    let elsewhere = own.post("/api/retrieveComments", json!({"uid": own.uid("elsewhere")}));
    assert_eq!(elsewhere["error"], "Comments cannot be retrieved from this source.");
}

#[test]
fn only_so_many_are_retrieved_at_once() {
    let names = ["a", "b", "c", "d"];
    let own = Own::start(&names, &[]);
    own.answers(names.iter().map(|name| (watch(name), json!("wait"))).collect());
    let ask = |name: &str| own.post("/api/retrieveComments", json!({"uid": own.uid(name)}));
    for name in ["a", "b", "c", "a"] {
        assert_eq!(ask(name)["success"], true, "{name}");
    }
    assert!(text(&ask("d")["error"]).contains("Too many comments"));
    let state = own.post("/api/getComments", json!({"uid": own.uid("a")}));
    assert_eq!(state["retrieving"], true);
    let further = own.post("/api/retrieveComments", json!({"uid": own.uid("a"), "page": 2}));
    assert_eq!(further["error"], "Interactive comment scrolling is disabled.");
    own.answers(json!({}));
    own.0.wait("they are retrieved", || names[..3].iter().all(|name| own.kept(name).len() == 2));
    assert_eq!(own.calls().len(), 3);
}

/// The addresses that a source of comments has been asked about, in their order.
fn asked(server: &Server) -> Vec<String> {
    let calls = site::calls(&server.0.root);
    let calls = calls.iter().filter(|call| call.contains(&"--write-comments".into()));
    calls.map(|call| call.last().unwrap().clone()).collect()
}

/// Downloads some videos while the comments of the first are withheld, so that the others wait.
fn downloaded(ids: &[&str]) -> (Server, Vec<String>) {
    let server = Server::start(&[
        ("ytdl_enable_comments", "true"),
        ("ytdl_auto_retrieve_comments", "true"),
        ("ytdl_warn_on_duplicate", "true"),
    ]);
    let_go(&server, ids, Some(ids[0]));
    let uids = ids.iter().map(|id| text(&server.fetch(&watch(id), json!({}))["file_uids"][0])).collect();
    server.0.wait("the first is under way", || asked(&server) == [watch(ids[0])]);
    (server, uids)
}

fn let_go(server: &Server, ids: &[&str], but: Option<&str>) {
    let comment = json!([{"id": "c", "text": "A comment"}]);
    let of = |id: &&str| (id.to_string(), json!({"comments": comment, "withheld": but == Some(id)}));
    server.videos(ids.iter().map(of).collect());
}

const IDS: [&str; 4] = ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc", "ddddddddddd"];

#[test]
fn those_of_new_downloads_are_retrieved_one_after_the_other() {
    let (server, uids) = downloaded(&IDS);
    let count = |uid: &String| list(&server.post("getComments", json!({"uid": uid}))["comments"]).len();
    // A player does not wait for its turn.
    assert_eq!(server.post("retrieveComments", json!({"uid": uids[1]}))["success"], true);
    server.0.wait("the second has them", || count(&uids[1]) == 1);
    // One is replaced in the meantime, and keeps its place.
    let skipped = server.fetch(&watch(IDS[2]), json!({}));
    let again = json!({"download_uid": skipped["uid"], "action": "overwrite"});
    let again = server.post("retryDuplicateDownload", again)["download"].take();
    assert_eq!(server.ended(&text(&again["uid"]))["error"], Value::Null);
    assert_eq!(uids.iter().map(count).collect::<Vec<_>>(), [0, 1, 0, 0]);
    let_go(&server, &IDS, None);
    server.0.wait("all have them", || uids.iter().all(|uid| count(uid) == 1));
    assert_eq!(asked(&server), [IDS[0], IDS[1], IDS[2], IDS[3]].map(watch));
}

#[test]
fn those_of_a_download_are_left_out_when_the_task_cannot_say_how_many() {
    let (server, uids) = downloaded(&IDS[..2]);
    server.0.post("/api/updateTaskOptions").json(json!({"task_key": TASK, "new_options": {"max_comments": 0}})).ok();
    let_go(&server, &IDS, None);
    server.0.logged(&format!("Could not retrieve the comments of file {}", uids[1]));
    assert_eq!(asked(&server).len(), 1);
}

#[test]
fn none_are_put_back_while_all_are_deleted() {
    let (server, uids) = downloaded(&IDS[..3]);
    let path = |uid: &String| text(&server.file(&json!(uid))["path"]);
    // One that waits for its turn has them already, as a player did not.
    assert_eq!(server.post("retrieveComments", json!({"uid": uids[1]}))["success"], true);
    server
        .0
        .wait("the second has them", || server.post("getComments", json!({"uid": uids[1]}))["comments"] != json!([]));
    std::fs::remove_file(path(&uids[2])).unwrap();
    server.0.start_task(TASK, json!({"delete_all": true}));
    server.0.wait("it has begun", || server.0.task(TASK)["running"] == true);
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(server.0.task(TASK)["running"], true);
    let_go(&server, &IDS, None);
    server.0.wait("it ends", || server.0.task(TASK)["running"] == false);
    assert_eq!(server.0.task(TASK)["result"], json!({"deleted": 2, "failed": 0}));
    assert_eq!(asked(&server).len(), 2);

    std::fs::write(path(&uids[0]).replace(".mp4", ".info.json"), "{").unwrap();
    let task = server.0.run(TASK, json!({"delete_all": true}));
    assert_eq!(task["result"], json!({"deleted": 0, "failed": 1}));
    assert!(text(&task["error"]).starts_with("The comments of 1 file(s) could not be deleted."), "{task}");
}

#[test]
fn a_file_that_goes_or_cannot_be_read_gets_none() {
    let own = Own::start(&["one", "two"], &[]);
    own.answers(json!({watch("one"): "wait"}));
    let uid = own.uid("one");
    assert_eq!(own.post("/api/retrieveComments", json!({"uid": uid}))["success"], true);
    own.0.wait("it is under way", || own.calls().len() == 1);
    own.post("/api/deleteFile", json!({"uid": uid}));
    own.answers(json!({}));
    own.0.logged("The file changed while its comments were being retrieved.");

    std::fs::write(own.0.root.at("video/two.info.json"), "{").unwrap();
    assert_eq!(own.kept("two"), Vec::<String>::new());
    assert_eq!(own.run(json!({})).0, result(0, 0, 2, 0, 0));
}

#[test]
fn turning_them_off_ends_a_run() {
    let own = Own::start(&["one", "two"], &[]);
    own.answers([watch("one"), watch("two")].into_iter().map(|url| (url, json!("wait"))).collect());
    own.0.start_task(TASK, json!({}));
    own.0.wait("it is under way", || own.calls().len() == 1);
    own.0.change("Extra", "enable_comments", json!(false));
    own.answers(json!({}));
    own.0.logged("Retrieve comments: 1 retrieved, 0 updated");
    assert_eq!(own.calls().len(), 1);
}

#[test]
fn a_synced_playlist_says_that_its_songs_have_none() {
    let sync = |uid: &str, is_music: bool| json!({"uid": uid, "name": uid, "youtube_music": is_music, "tracks": []});
    let id = "aaaaaaaaaaa";
    let waiting = json!({"url": watch(id), "paused": true,
        "options": {"playlistSync": {"sync_uid": "music", "source": "youtube"}}});
    let server = Server::with(
        &[("ytdl_enable_comments", "true"), ("ytdl_auto_retrieve_comments", "true")],
        json!({
            "playlists": [
                {"id": "own", "name": "Own", "uids": []},
                {"id": "spotify", "name": "S", "uids": [], "source_spotify_uid": "s"},
                {"id": "music", "name": "M", "uids": [], "source_youtube_uid": "music"},
                {"id": "videos", "name": "V", "uids": [], "source_youtube_uid": "videos"},
            ],
            "youtube_playlists": [sync("music", true), sync("videos", false)],
            "download_queue": [crate::download_queue::stored("song", waiting)],
        }),
    );
    let left_out = || {
        ["own", "spotify", "music", "videos"]
            .map(|id| server.post("getPlaylist", json!({"playlist_id": id}))["comments_excluded"].as_bool().unwrap())
    };
    let options = |options: Value| {
        server.post("updateTaskOptions", json!({"task_key": TASK, "new_options": options}));
    };
    options(json!({"exclude_spotify": true}));
    assert_eq!(left_out(), [false, true, false, false]);
    options(json!({"exclude_youtube_music": true}));
    assert_eq!(left_out(), [false, false, true, false]);

    // Nor are they retrieved after a download.
    server.press("resumeDownload", "song");
    assert_eq!(server.ended("song")["error"], Value::Null);
    server.fetch(&watch("bbbbbbbbbbb"), json!({}));
    server.0.wait("those of the next are", || !asked(&server).is_empty());
    assert_eq!(asked(&server), [watch("bbbbbbbbbbb")]);
}
