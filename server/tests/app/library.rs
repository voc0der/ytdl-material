//! The library of a server with one user: what the import finds on the disk, and everything the
//! pages do with it.

use crate::harness::{App, Sample, each, list, sorted, text};
use base64::Engine;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

struct Library {
    app: App,
    /// By the name of the file.
    files: HashMap<String, Value>,
}

fn clip(id: &str, title: &str, date: &str) -> Value {
    json!({"id": id, "display_id": id, "title": title, "uploader": format!("{title} uploader"),
        "webpage_url": format!("https://example.com/clips/{id}"), "thumbnail": format!("https://example.com/clips/{id}.jpg"),
        "extractor": "generic", "extractor_key": "Generic", "upload_date": date})
}

fn library() -> Library {
    let app = App::prepared(&[], |root| {
        let first = clip("clip-1", "First clip", "20240101");
        root.add_sample("video", Sample::Video, "first", first.clone());
        // From the same source, so the two are duplicates.
        root.add_sample("video", Sample::Video, "first-again", first);
        root.add_sample("video", Sample::Video, "second", clip("clip-2", "Second clip", "20250101"));
        root.add_sample("audio", Sample::Audio, "song", clip("song-1", "A song", "20230101"));
    });
    app.post("/api/runTask").json(json!({"task_key": "missing_db_records"})).expect(200);
    let mut library = Library { app, files: HashMap::new() };
    let name = |file: &Value| Path::new(&text(&file["path"])).file_stem().unwrap().to_str().unwrap().to_owned();
    let listed = library.list(json!({}));
    library.files = list(&listed["files"]).iter().map(|file| (name(file), file.clone())).collect();
    assert_eq!(library.files.len(), 4);
    library
}

impl Library {
    #[track_caller]
    fn post(&self, route: &str, body: Value) -> Value {
        self.app.post(&format!("/api/{route}")).json(body).ok()
    }

    fn uid(&self, name: &str) -> String {
        text(&self.files[name]["uid"])
    }

    fn path(&self, name: &str) -> PathBuf {
        text(&self.files[name]["path"]).into()
    }

    #[track_caller]
    fn list(&self, options: Value) -> Value {
        self.post("getAllFiles", options)
    }

    fn file(&self, name: &str) -> Value {
        self.post("getFile", json!({"uid": self.uid(name)}))["file"].take()
    }

    fn change(&self, name: &str, change: Value) -> Value {
        self.post("updateFile", json!({"uid": self.uid(name), "change_obj": change}))
    }

    /// Makes a playlist of these files.
    fn playlist(&self, name: &str, files: &[&str]) -> Value {
        let uids: Vec<_> = files.iter().map(|file| self.uid(file)).collect();
        let made = self.post("createPlaylist", json!({"playlistName": name, "uids": uids}));
        assert_eq!((&made["success"], &made["new_playlist"]["name"]), (&json!(true), &json!(name)));
        made["new_playlist"].clone()
    }
}

#[test]
fn it_is_listed_sorted_paged_and_filtered() {
    let library = library();
    let of = |route: &str, kind: &str| sorted(each(&library.app.get(route).ok()[kind], "title"));
    assert_eq!(of("/api/getMp4s", "mp4s"), ["First clip", "First clip", "Second clip"]);
    assert_eq!(of("/api/getMp3s", "mp3s"), ["A song"]);

    let latest = library.list(json!({"sort": {"by": "upload_date", "order": -1}}));
    assert_eq!(latest["file_count"], 4);
    assert_eq!(each(&latest["files"], "title"), ["Second clip", "First clip", "First clip", "A song"]);
    let page = library.list(json!({"sort": {"by": "upload_date", "order": 1}, "range": [0, 2]}));
    assert_eq!(
        (&page["file_count"], each(&page["files"], "title")),
        (&json!(4), vec!["A song".into(), "First clip".into()])
    );

    let audio = library.list(json!({"file_type_filter": "audio_only"}));
    assert_eq!(each(&audio["files"], "uid"), [library.uid("song")]);
    let found = library.list(json!({"text_search": "second"}));
    assert_eq!(each(&found["files"], "uid"), [library.uid("second")]);
}

#[test]
fn one_file_is_found_by_its_uid_and_by_the_short_id_in_the_players_address() {
    let library = library();
    let file = library.file("second");
    assert_eq!([&file["title"], &file["url"]], ["Second clip", "https://example.com/clips/clip-2"]);
    assert_eq!(library.post("getFile", json!({"uid": "no-such-file"})), json!({"success": false}));

    let id = text(&file["share_id"]);
    assert!(id.len() == 11 && id.chars().all(|letter| letter.is_ascii_alphanumeric()), "{id}");
    assert_eq!(library.app.get(&format!("/api/resolvePlayerLink/{id}")).ok(), json!({"uid": file["uid"]}));
    library.app.get("/api/resolvePlayerLink/NoSuchLink1").expect(404);

    let open = |path: String| library.app.get(&path).expect(302).header("location").to_owned();
    assert_eq!(open(format!("/s/{id}")), format!("../?v={id}"));
    assert_eq!(open(format!("/s/{id}?t=90")), format!("../?v={id}&timestamp=90"));
    let playlist = text(&library.playlist("Linked", &["first"])["share_id"]);
    assert_eq!(open(format!("/s/{playlist}")), format!("../?list={playlist}"));
    library.app.get("/s/NoSuchLink1").expect(404);
}

#[test]
fn a_files_details_can_be_changed_and_nothing_else_of_it() {
    let library = library();
    let saved = json!({"success": true});
    assert_eq!(library.change("second", json!({"title": "Renamed clip", "favorite": true})), saved);
    let file = library.file("second");
    assert_eq!((&file["title"], &file["favorite"]), (&json!("Renamed clip"), &json!(true)));
    let favorites = library.list(json!({"favorite_filter": true}));
    assert_eq!(each(&favorites["files"], "uid"), [library.uid("second")]);

    let refused = library.change("second", json!({"path": "/etc/passwd", "user_uid": "someone-else"}));
    assert_eq!(refused, json!({"success": false, "error": "No editable changes provided"}));
    assert_eq!(library.file("second")["path"], library.files["second"]["path"]);

    let outside = library.app.root.at("appdata/default.json").display().to_string();
    let refused = library.change("second", json!({"thumbnailPath": outside}));
    assert_eq!(refused["success"], false);
    assert!(text(&refused["error"]).contains("inside a configured media folder"), "{refused}");
    let missing = library.post("updateFile", json!({"uid": "no-such-file", "change_obj": {"title": "x"}}));
    assert_eq!(missing, json!({"success": false, "error": "File could not be found"}));
}

#[test]
fn files_can_be_marked_to_watch_later() {
    let library = library();
    let marked = || {
        let marked = library.list(json!({"watch_later_filter": true, "range": [0, 1]}));
        (marked["file_count"].as_u64().unwrap(), each(&marked["files"], "uid"))
    };
    assert_eq!((library.file("song").get("watch_later"), marked()), (None, (0, vec![])));

    library.change("song", json!({"watch_later": true}));
    assert_eq!(library.file("song")["watch_later"], true);
    assert_eq!(marked(), (1, vec![library.uid("song")]));
    // It goes with the other filters, and does nothing when it is off.
    let videos = library.list(json!({"watch_later_filter": true, "file_type_filter": "video_only"}));
    assert_eq!(videos["file_count"], 0);
    assert_eq!(library.list(json!({"watch_later_filter": false}))["file_count"], 4);

    library.change("song", json!({"watch_later": false}));
    assert_eq!(marked(), (0, vec![]));
}

#[test]
fn views_sharing_and_where_a_player_is_are_kept() {
    let library = library();
    let song = library.uid("song");
    library.app.post("/api/incrementViewCount").json(json!({"file_uid": song})).expect(200);
    library.app.post("/api/incrementViewCount").json(json!({"file_uid": song})).expect(200);
    assert_eq!(library.file("song")["local_view_count"], 2);
    library.app.post("/api/incrementViewCount").json(json!({"file_uid": "no-such-file"})).expect(404);

    for (route, on) in [("enableSharing", true), ("disableSharing", false)] {
        library.post(route, json!({"uid": song, "is_playlist": false}));
        assert_eq!(library.file("song")["sharingEnabled"], on);
    }

    let now = std::time::UNIX_EPOCH.elapsed().unwrap().as_secs_f64();
    let at = |time: f64| {
        let state = json!({"uid": song, "playback_timestamp": 42, "unix_timestamp": time, "playing": true});
        library.post("updateConcurrentStream", state);
        library.post("checkConcurrentStream", json!({"uid": song}))
    };
    assert_eq!(at(now)["stream"]["playback_timestamp"], 42);
    // One that has said nothing for a while is dropped.
    assert_eq!(at(now - 60.0).get("stream"), None);
}

#[test]
fn a_playlist_is_made_changed_and_deleted_without_its_files() {
    let library = library();
    let mut playlist = library.playlist("Mix", &["first"]);
    let id = playlist["id"].clone();
    let add = |uid: &str| library.post("addFileToPlaylist", json!({"playlist_id": id, "file_uid": uid}));
    assert_eq!(add(&library.uid("song"))["success"], true);
    assert_eq!(add("no-such-file"), json!({"success": false}));

    let show = || library.post("getPlaylist", json!({"playlist_id": id, "include_file_metadata": true}));
    let both = [library.uid("first"), library.uid("song")];
    assert_eq!((&show()["playlist"]["uids"], each(&show()["file_objs"], "uid")), (&json!(both), both.to_vec()));
    playlist["uids"] = json!([both[1], both[0]]);
    library.post("updatePlaylist", json!({"playlist": playlist}));
    assert_eq!(show()["playlist"]["uids"], playlist["uids"]);

    // Its cover is that of the file it plays first.
    let cover = library.path("song").with_extension("jpg");
    std::fs::write(&cover, "cover art").unwrap();
    library.change("song", json!({"thumbnailPath": cover.display().to_string()}));
    let listed = library.post("getPlaylists", json!({}))["playlists"].take();
    assert_eq!((each(&listed, "id"), &listed[0]["thumbnailFileUid"]), (vec![text(&id)], &json!(both[1])));
    assert_eq!(library.app.get(&format!("/api/thumbnail/{}", both[1])).expect(200).text(), "cover art");

    let delete = || library.post("deletePlaylist", json!({"playlist_id": id}));
    let deleted = json!({"success": true, "playlist_removed": true, "deleted_file_count": 0, "failed_file_count": 0});
    assert_eq!(delete(), deleted);
    assert!(library.path("first").exists());
    assert_eq!((&show()["success"], &delete()["playlist_removed"]), (&json!(false), &json!(false)));
}

#[test]
fn playlists_of_music_can_be_listed_alone() {
    let library = library();
    let mix = library.playlist("Mix", &["first", "song"]);
    let songs = library.playlist("Songs", &["song"]);
    let category = library.post("createCategory", json!({"name": "A category"}))["new_category"].take();
    let ids = |options: Value| sorted(each(&library.post("getPlaylists", options)["playlists"], "id"));
    let both = sorted(vec![text(&mix["id"]), text(&songs["id"])]);
    assert_eq!(ids(json!({})), both);
    let with_categories = library.post("getPlaylists", json!({"include_categories": true}))["playlists"].take();
    assert!(both.iter().all(|id| list(&with_categories).iter().any(|playlist| playlist["id"] == *id)));

    let music = json!({"audio_only": true, "include_categories": true});
    assert_eq!(ids(music.clone()), [text(&songs["id"])]);
    let shown = library.post("getPlaylist", json!({"playlist_id": songs["id"]}));
    assert_eq!((&shown["playlist"]["audio_only"], &shown["comments_excluded"]), (&json!(true), &json!(false)));
    // It is worked out again when the files change.
    library.post("addFileToPlaylist", json!({"playlist_id": songs["id"], "file_uid": library.uid("first")}));
    assert!(ids(music).is_empty());
    library.post("deleteCategory", json!({"category_uid": category["uid"]}));
}

#[test]
fn categories_are_made_changed_and_deleted() {
    let library = library();
    let all = || library.post("getAllCategories", json!({}))["categories"].take();
    let defaults = || library.post("createDefaultCategories", json!({}));

    let made = defaults();
    assert!(made["success"] == true && !list(&made["categories"]).is_empty());
    assert_eq!(list(&all()).len(), list(&made["categories"]).len());
    // Only where there are none.
    let refused = defaults();
    assert_eq!(refused["success"], false);
    assert!(text(&refused["error"]).contains("no categories exist"), "{refused}");

    let mut first = all()[0].take();
    first["name"] = "Renamed".into();
    library.post("updateCategory", json!({"category": first}));
    assert!(list(&all()).contains(&first));
    let only = json!({"uid": "only", "name": "Only", "rules": [], "show_as_filter": true, "custom_output": ""});
    library.post("updateCategories", json!({"categories": [only]}));
    assert_eq!(each(&all(), "uid"), ["only"]);
    library.post("deleteCategory", json!({"category_uid": "only"}));
    assert_eq!(all(), json!([]));
}

#[test]
fn categories_are_put_on_files_that_are_there_already() {
    let library = library();
    let rule = |operator: Value, comparator: &str, property: &str, value: &str| json!({"preceding_operator": operator, "comparator": comparator, "property": property, "value": value});
    let category = |uid: &str, rules: Value| json!({"uid": uid, "name": uid.to_uppercase(), "rules": rules, "show_as_filter": true, "custom_output": ""});
    let apply = |categories: Value| {
        library.post("updateCategories", json!({"categories": categories}));
        assert_eq!(library.post("runTask", json!({"task_key": "apply_categories"}))["success"], true);
        let files = library.app.get("/api/getMp4s").ok()["mp4s"].take();
        let of = |file: &Value| (text(&file["title"]), file["category"]["uid"].as_str().unwrap_or("none").to_owned());
        sorted(list(&files).iter().map(of).collect::<Vec<_>>())
    };
    let titles: Vec<String> = apply(json!([]))
        .into_iter()
        .map(|(title, category)| {
            assert_eq!(category, "none");
            title
        })
        .collect();
    let expect = |found: Vec<(String, String)>, of: &dyn Fn(&str) -> &'static str| {
        let expected: Vec<_> = titles.iter().map(|title| (title.clone(), of(title).to_owned())).collect();
        assert_eq!(found, expected);
    };
    // The first that takes a file has it. One without rules, or with one that says nothing, has none.
    let categories = json!([
        category("empty", json!([])),
        category("blank", json!([rule(Value::Null, "includes", "title", " ")])),
        category("unknown", json!([rule(Value::Null, "resembles", "title", "First")])),
        category("firsts", json!([rule(Value::Null, "includes", "title", "FIRST")])),
        category(
            "web",
            json!([
                rule(Value::Null, "includes", "webpage_url", "https://"),
                rule(json!("and"), "not_equals", "title", "First"),
            ])
        ),
    ]);
    expect(apply(categories), &|title| if title.contains("First") { "firsts" } else { "web" });
    library.app.logged("Invalid comparison used for category UNKNOWN");

    // Each is shown as a playlist of what is in it, with the picture of a file.
    let all = library.post("getPlaylists", json!({"include_categories": true}))["playlists"].take();
    let firsts = list(&all).iter().find(|playlist| playlist["id"] == "firsts").unwrap();
    let count = titles.iter().filter(|title| title.contains("First")).count();
    assert_eq!((&firsts["auto"], &firsts["file_count"]), (&json!(true), &json!(count)));
    assert!(firsts["thumbnailFileUid"].is_string(), "{firsts}");
    let opened = library.post("getPlaylist", json!({"playlist_id": "firsts", "include_file_metadata": true}));
    assert_eq!(list(&opened["playlist"]["uids"]).len(), count);

    expect(apply(json!([])), &|_| "none");
}

#[test]
fn an_archive_can_be_imported_exported_and_thinned_out() {
    let library = library();
    let ids = || sorted(each(&library.post("getArchives", json!({"type": "audio"}))["archives"], "id"));
    let lines = "generic one\ngeneric two\nnot a valid line at all\n";
    let file = format!("data:text/plain;base64,{}", base64::engine::general_purpose::STANDARD.encode(lines));

    let imported = library.post("importArchive", json!({"archive": file, "type": "audio"}));
    assert_eq!((imported, ids()), (json!({"success": true, "imported_count": 2}), vec!["one".into(), "two".into()]));

    let sent = library.app.post("/api/downloadArchive").json(json!({"type": "audio"})).expect(200);
    assert_eq!(sent.header("content-disposition"), "attachment; filename=archive.txt");
    assert_eq!(sorted(sent.text().lines().collect()), ["generic one", "generic two"]);

    let one = json!([{"extractor": "generic", "id": "one", "type": "audio"}]);
    assert_eq!(library.post("deleteArchiveItems", json!({"archives": one}))["success"], true);
    assert_eq!(ids(), ["two"]);
}

#[test]
fn duplicates_are_found_and_removed_but_for_one() {
    let library = library();
    let summary = || library.post("getDuplicateSummary", json!({}));
    assert_eq!(summary(), json!({"has_duplicates": true, "duplicate_group_count": 1}));
    assert_eq!(list(&library.post("getDuplicates", json!({}))["duplicates"]).len(), 1);

    let removed =
        library.post("removeNewestDuplicates", json!({"duplicate_key": library.files["first"]["duplicate_key"]}));
    assert_eq!(removed["success"], true);
    let [removed] = &list(&removed["removed_uids"])[..] else { panic!("{removed}") };
    assert_eq!(list(&library.list(json!({"text_search": "First"}))["files"]).len(), 1);
    let (gone, kept) =
        if *removed == library.uid("first") { ("first", "first-again") } else { ("first-again", "first") };
    assert_eq!((library.path(gone).exists(), library.path(kept).exists()), (false, true));
    assert_eq!(summary()["has_duplicates"], false);

    let nothing =
        library.post("removeDuplicates", json!({"duplicate_key": "Generic:nothing:video", "removal_mode": "oldest"}));
    assert_eq!(nothing, json!({"success": true, "removed_uids": []}));
    assert_eq!(library.post("removeDuplicates", json!({})), json!({"success": false, "removed_uids": []}));
}

#[test]
fn a_part_of_a_file_can_be_cut_out() {
    let library = library();
    let started = library.post("snipFile", json!({"uid": library.uid("second"), "start": 0, "end": 1}));
    assert_eq!(started["success"], true);
    let status = || library.post("getSnipStatus", json!({"job_uid": started["job_uid"]}));
    library.app.wait("it is cut", || status()["status"] != "snipping");

    let done = status();
    assert_eq!((&done["status"], &done["percent"]), (&json!("complete"), &json!(100)), "{done}");
    let made = library.post("getFile", json!({"uid": done["file"]["uid"]}));
    assert!(Path::new(&text(&made["file"]["path"])).exists());

    assert_eq!(library.post("snipFile", json!({})), json!({"success": false, "error": "uid is required"}));
    assert_eq!(library.post("getSnipStatus", json!({"job_uid": "__proto__"}))["success"], false);
}

#[test]
fn files_are_deleted_one_by_one_or_by_a_search() {
    let library = library();
    assert_eq!(library.post("deleteFile", json!({"uid": library.uid("song")})), true);
    assert!(!library.path("song").exists());
    assert_eq!(library.post("getFile", json!({"uid": library.uid("song")}))["success"], false);

    // It is taken as written, not as a pattern.
    let delete = |search: &str| library.post("deleteAllFiles", json!({"text_search": search}));
    for pattern in ["First.clip", "(", "clip$", ".*"] {
        assert_eq!(delete(pattern), json!({"file_count": 0, "delete_count": 0}), "{pattern}");
    }
    assert_eq!(delete("Second"), json!({"file_count": 1, "delete_count": 1}));
    assert_eq!(library.list(json!({}))["file_count"], 2);
}

/// None of these is waiting to run, so the queue never starts one. Each has fields that the page
/// is not given.
fn with_downloads() -> App {
    let download = |name: &str, title: &str, time: u32| {
        json!({"uid": format!("download-{name}"), "url": format!("https://example.com/clips/{name}"), "type": "video",
            "title": title, "finished": true, "running": false, "paused": false, "error": null, "timestamp_start": time,
            "options": {"customArgs": "secret"}, "logs": ["private"]})
    };
    let mut downloads =
        [download("done", "Done", 3000), download("failed", "Failed", 2000), download("paused", "Paused", 1000)];
    downloads[1]["error"] = "ERROR: a long yt-dlp error with paths in it".into();
    downloads[1]["error_type"] = "network".into();
    crate::harness::merge(&mut downloads[2], json!({"finished": false, "paused": true, "finished_step": true}));
    let note = |uid: &str| json!({"uid": uid, "type": "download_complete", "user_uid": null, "read": false, "timestamp": 1, "data": {}});
    App::prepared(&[], |root| {
        let database = json!({"download_queue": downloads, "notifications": [note("note-1"), note("note-2")]});
        root.write_json("appdata/local_db.json", &database);
    })
}

#[test]
fn the_downloads_page_is_given_what_it_shows_and_no_more() {
    let app = with_downloads();
    let page = |options: Value| app.post("/api/downloads").json(options).ok();

    let first = page(json!({"page_size": 2}));
    assert_eq!((&first["total_count"], &first["page_size"]), (&json!(3), &json!(2)));
    assert_eq!(each(&first["downloads"], "uid"), ["download-done", "download-failed"]);
    let done = &first["downloads"][0];
    assert_eq!((done.get("logs"), done.get("options")), (None, None));
    let last = page(json!({"page_size": 2, "page": 99}));
    assert_eq!((&last["page"], each(&last["downloads"], "uid")), (&json!(1), vec!["download-paused".into()]));
    assert_eq!(each(&page(json!({"only_unfinished": true}))["downloads"], "uid"), ["download-paused"]);

    let failed = page(json!({"uids": ["download-failed"]}))["downloads"].take();
    let error = "Download failed (network). Detailed output is unavailable for this legacy queue entry.";
    assert_eq!((list(&failed).len(), &failed[0]["error"]), (1, &json!(error)));
    assert_eq!(failed[0]["error_details_omitted"], true);

    let too_many: Vec<_> = (0..101).map(|number| format!("download-{number}")).collect();
    for uids in [json!("download-done"), json!(too_many)] {
        app.post("/api/downloads").json(json!({"uids": uids})).expect(400);
    }
    for uids in [json!([]), json!([" ", 7])] {
        assert_eq!(page(json!({"uids": uids})), json!({"downloads": [], "total_count": 0, "page": 0, "page_size": 0}));
    }
    let one = |uid: &str| app.post("/api/download").json(json!({"download_uid": uid})).ok();
    assert_eq!(one("download-done")["download"]["title"], "Done");
    assert_eq!(one("no-such-download"), json!({"download": null}));
}

#[test]
fn finished_downloads_are_cleared_and_ones_that_are_not_there_are_refused() {
    let app = with_downloads();
    for route in ["clearDownload", "pauseDownload", "resumeDownload", "restartDownload", "cancelDownload"] {
        let answer = app.post(&format!("/api/{route}")).json(json!({"download_uid": "no-such-download"})).ok();
        assert_eq!(answer["success"], false, "{route}");
    }
    assert_eq!(app.post("/api/clearDownloads").json(json!({"clear_finished": true})).ok()["success"], true);
    let left = app.post("/api/downloads").json(json!({})).ok();
    assert_eq!(sorted(each(&left["downloads"], "uid")), ["download-failed", "download-paused"]);
}

#[test]
fn notifications_are_read_and_deleted() {
    let app = with_downloads();
    let post = |route: &str, body: Value| app.post(&format!("/api/{route}")).json(body).ok();
    let notes = || post("getNotifications", json!({}))["notifications"].take();
    let has = |uid: &str| each(&notes(), "uid").contains(&uid.to_owned());

    assert!(has("note-1") && has("note-2"));
    post("setNotificationsToRead", json!({}));
    assert!(list(&notes()).iter().all(|note| note["read"] == true));
    assert_eq!(post("deleteNotification", json!({})), json!({"success": false}));
    post("deleteNotification", json!({"uid": "note-1"}));
    assert!(!has("note-1") && has("note-2"));
    post("deleteAllNotifications", json!({}));
    assert_eq!(notes(), json!([]));
}

#[test]
fn a_download_runs_with_the_arguments_that_were_chosen() {
    let app = App::start();
    let arguments = |options: Value| {
        let made = app.post("/api/generateArgs").json(options).ok()["args"].take();
        list(&made).iter().map(text).collect::<Vec<_>>()
    };
    let output = |arguments: &[String]| {
        let option = arguments.iter().position(|argument| argument == "-o").unwrap();
        PathBuf::from(&arguments[option + 1])
    };

    let audio = arguments(json!({"url": "https://example.com/clips/new", "type": "audio"}));
    assert!(audio.contains(&"-x".into()) && output(&audio).starts_with(app.root.at("audio")), "{audio:?}");
    let video = json!({"url": "https://example.com/clips/new", "type": "video", "selectedHeight": "720"});
    let video = arguments(video);
    assert!(video.contains(&"best[height=720]+bestaudio".into()), "{video:?}");
    assert!(output(&video).starts_with(app.root.at("video")), "{video:?}");

    // Only the web is downloaded from, by a subscription too.
    let file = "file:///etc/passwd";
    app.post("/api/downloadFile").json(json!({"url": file, "type": "video"})).expect(400);
    let refused = app.post("/api/subscribe").json(json!({"name": "Refused", "url": file})).expect(400);
    assert_eq!(refused.json()["error"], "Only http and https URLs can be downloaded");
    assert_eq!(app.post("/api/getSubscriptions").json(json!({})).ok(), json!({"subscriptions": []}));
}

#[test]
fn the_telegram_route_checks_the_secret_the_message_and_the_chat() {
    let app = App::start();
    let message = json!({"message": {"text": "https://example.com/clips/9", "chat": {"id": 7}}});
    let ask = |secret: Option<&str>, body: &Value, status: u16| {
        let call = app.post("/api/telegramRequest").json(body.clone());
        let call = if let Some(secret) = secret { call.set("X-Telegram-Bot-Api-Secret-Token", secret) } else { call };
        call.expect(status);
    };
    ask(None, &message, 404);

    let mut config = app.get("/api/config").ok()["config_file"].take();
    let changes = json!({"use_telegram_API": true, "telegram_webhook_secret": "hook-secret", "telegram_chat_id": "42"});
    crate::harness::merge(&mut config["YtdlMaterial"]["API"], changes);
    app.post("/api/setConfig").json(json!({"new_config_file": config})).expect(200);

    ask(None, &message, 401);
    ask(Some("wrong"), &message, 401);
    ask(Some("hook-secret"), &json!({}), 400);
    ask(Some("hook-secret"), &message, 403);
}

#[test]
fn media_without_metadata_is_known_by_what_it_says_of_itself() {
    let app = App::prepared(&[], |root| {
        let sample = root.add_sample("unused", Sample::Video, "sample", json!({}));
        let told = ["title=A talk ", "artist=Somebody", "comment=https://example.com/watch/1", "date=20240203"];
        let told = told.iter().flat_map(|tag| ["-metadata", tag]);
        let mut ffmpeg = std::process::Command::new("ffmpeg");
        ffmpeg.args(["-v", "error", "-i"]).arg(&sample).args(["-c", "copy"]).args(told);
        assert!(ffmpeg.arg(root.at("video/told.mp4")).status().unwrap().success());
        root.write("video/broken.mp4", "not a video");
    });
    app.post("/api/runTask").json(json!({"task_key": "missing_db_records"})).expect(200);
    let database = app.database();
    let file = |id: &str| list(&database["files"]).iter().find(|file| file["id"] == id).cloned().unwrap();
    let known = |file: &Value| {
        ["title", "uploader", "url", "upload_date", "imported_without_metadata"].map(|name| file[name].clone())
    };
    let told = file("told");
    assert_eq!(
        known(&told),
        [json!("A talk"), json!("Somebody"), json!("https://example.com/watch/1"), json!("2024-02-03"), json!(false)]
    );
    assert!(told["duration"].as_f64().unwrap() > 0.5 && told["height"].as_f64().unwrap() > 0.0, "{told}");
    assert_eq!(told["vcodec"], "h264");
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    assert_eq!(known(&file("broken")), [json!("broken"), json!(""), json!(""), json!(today), json!(true)]);
}
