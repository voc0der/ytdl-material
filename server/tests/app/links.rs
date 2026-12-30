//! Links to files and playlists: how long they last, what they open, and the list of them.

use crate::cleanup::known;
use crate::harness::{App, each, list, text};
use serde_json::{Value, json};

const DAY: i64 = 24 * 60 * 60 * 1000;

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn post(app: &App, route: &str, body: Value) -> Value {
    app.post(&format!("/api/{route}")).json(body).ok()
}

/// A server with a film without a title, a song, and a playlist of them.
fn server() -> App {
    App::with_library(&[("ytdl_allow_burn_links", "true")], |root| {
        let song = json!({"isAudio": true, "title": "A <song>"});
        json!({
            "files": [known(root, "video", "film", json!({"title": "", "duration": 60})), known(root, "audio", "song", song)],
            "playlists": [{"id": "p", "name": "Both", "uids": ["film", "gone", "song"]}],
        })
    })
}

/// Opens a link that works once, and gives its address and the cookie of who did.
fn open(app: &App, request: Value) -> (String, String) {
    let link = format!("/{}", text(&post(app, "createBurnLink", request)["link_path"]));
    let page = app.get(&link).expect(200);
    let cookie = page.header("set-cookie").split(';').next().unwrap().to_string();
    app.post(&link).set("Cookie", &cookie).expect(303);
    (link, cookie)
}

#[test]
fn a_playlist_opens_as_a_whole_and_once() {
    let app = server();
    let (link, cookie) = open(&app, json!({"uid": "p", "is_playlist": true}));
    let read = |address: &str, status| app.get(address).set("Cookie", &cookie).expect(status);
    // Pressing Play once more, as with a slow connection, does no harm.
    app.post(&link).set("Cookie", &cookie).expect(303);
    app.get(&link).expect(404);

    let film = read(&link, 200).text();
    let slug = link.rsplit('/').next().unwrap();
    let next = format!("<span>1 of 2</span><a href=\"{slug}?item=2\">Next</a>");
    assert!(film.contains("<video ") && film.contains(&next), "{film}");
    let song = read(&format!("{link}?item=2"), 200).text();
    let previous = format!("<nav><a href=\"{slug}\">Previous</a><span>2 of 2</span></nav>");
    assert!(song.contains("<audio ") && song.contains("<h1>A &lt;song&gt;</h1>") && song.contains(&previous), "{song}");
    let media = link.replace("/s/burn/", "/s/burn/media/");
    assert_eq!(read(&format!("{media}?item=2"), 200).body, std::fs::read(app.root.at("audio/song.mp4")).unwrap());
    read(&format!("{media}?item=1"), 404);
}

#[test]
fn a_link_can_be_to_a_part_of_a_video() {
    let app = server();
    for (request, part) in [
        (json!({"uid": "film", "start": 5, "end": 7.5}), "#t=5,7.5\""),
        (json!({"uid": "film", "start": 5, "end": 3}), "#t=5\""),
        (json!({"uid": "film", "end": 3}), "#t=0,3\""),
    ] {
        let (link, cookie) = open(&app, request);
        let page = app.get(&link).set("Cookie", &cookie).expect(200).text();
        assert!(page.contains(part), "{part}: {page}");
    }
}

#[test]
fn one_that_cannot_be_used_up_is_not_opened() {
    let app = server();
    let link = format!("/{}", text(&post(&app, "createBurnLink", json!({"uid": "film"}))["link_path"]));
    let cookie = app.get(&link).expect(200).header("set-cookie").split(';').next().unwrap().to_string();
    app.break_database();
    app.post(&link).set("Cookie", &cookie).expect(404);
    app.logged("ERROR: ");
    app.repair_database();
}

#[test]
fn the_list_has_burn_links_first_and_then_the_rest_by_title() {
    let app = server();
    let share =
        |uid: &str, is_playlist: bool| post(&app, "enableSharing", json!({"uid": uid, "is_playlist": is_playlist}));
    for (uid, is_playlist) in [("song", false), ("p", true)] {
        assert_eq!(share(uid, is_playlist)["success"], true);
    }
    post(&app, "createBurnLink", json!({"uid": "p", "is_playlist": true}));
    std::thread::sleep(std::time::Duration::from_millis(5));
    post(&app, "createBurnLink", json!({"uid": "song"}));
    let links = post(&app, "getSharedLinks", json!({}))["links"].take();
    let of = |link: &Value| (text(&link["title"]), link["burn"] == true);
    let expected = [("A <song>", true), ("Both", true), ("A <song>", false), ("Both", false)];
    let expected = expected.map(|(title, burns)| (title.to_string(), burns));
    assert_eq!(list(&links).iter().map(of).collect::<Vec<_>>(), expected);
    assert_eq!(list(&links)[1]["type"], "playlist");

    for (link, status) in [
        (json!({}), 400),
        (json!({"type": "file", "id": "nothing"}), 404),
        (json!({"type": "file", "id": "nothing", "burn": true}), 404),
    ] {
        app.post("/api/deleteSharedLink").json(link).expect(status);
    }
    // A server for one has always said that this worked.
    assert_eq!(share("nothing", false)["success"], true);
    for address in ["/s/short", "/api/resolvePlayerLink/short"] {
        app.get(address).expect(404);
    }
}

#[test]
fn none_lasts_longer_than_the_settings_allow() {
    let app = server();
    app.change("Extra", "share_expiry_days", json!(3));
    let share = |expires: Value| {
        let shared = post(&app, "enableSharing", json!({"uid": "film", "expires": expires}));
        (shared["expires"].as_i64().unwrap() - now()) as f64 / DAY as f64
    };
    assert!((2.9..=3.0).contains(&share(Value::Null)));
    assert!((2.9..=3.0).contains(&share(json!(now() + 9 * DAY))));
    assert!((0.9..=1.0).contains(&share(json!(now() + DAY))));
}

#[test]
fn those_that_have_ended_are_cleared_away() {
    let app = App::with_library(&[("ytdl_allow_burn_links", "true")], |root| {
        let shared = |name: &str, until: i64| {
            known(root, "video", name, json!({"sharingEnabled": true, "share_expires": until}))
        };
        let burn = |uid: &str, slug: Value, file: &str, expires: Value| json!({"uid": uid, "slug": slug, "file_uid": file, "expires": expires, "created": 1});
        let slug = |letter: &str| json!(letter.repeat(22));
        json!({
            "files": [shared("late", now() - DAY), shared("still", now() + DAY)],
            "burn_links": [
                burn("over", slug("a"), "still", json!(now() - DAY)),
                burn("lost", slug("b"), "gone", Value::Null),
                burn("watched", Value::Null, "still", json!(now() - DAY)),
                burn("good", slug("c"), "still", Value::Null),
            ],
        })
    });
    let ids = |links: &Value| each(links, "id");
    assert_eq!(ids(&post(&app, "getSharedLinks", json!({}))["links"]), ["good", "still"]);
    app.run("delete_expired_links", json!({}));
    app.logged("Deleted 3 expired shared link(s).");
    let database = app.database();
    assert_eq!(each(&database["burn_links"], "uid"), ["good"]);
    let sharing = list(&database["files"]).iter().map(|file| file["sharingEnabled"] == true).collect::<Vec<_>>();
    assert_eq!(sharing, [false, true]);
}

#[test]
fn a_view_is_counted_for_who_was_sent_a_playlist() {
    let app = App::with_library(&[("ytdl_multi_user_mode", "true"), ("ytdl_enable_trickplay", "true")], |root| {
        let own = |name: &str| known(root, "users/alice/video", name, json!({"user_uid": "alice"}));
        json!({
            "files": [own("in"), own("out")],
            "playlists": [
                {"id": "p", "name": "P", "uids": ["in"], "user_uid": "alice", "sharingEnabled": true, "share_id": "AAAAAAAAAAA"},
                {"id": "q", "name": "Q", "uids": ["in"], "user_uid": "alice", "share_id": "BBBBBBBBBBB"},
            ],
        })
    });
    let count = |file: &str, playlist: &str, status| {
        let body = json!({"file_uid": file, "playlist_id": playlist, "uuid": "alice"});
        app.post("/api/incrementViewCount").json(body).expect(status);
    };
    count("in", "p", 200);
    count("out", "p", 401);
    count("in", "q", 401);
    app.post("/api/incrementViewCount").json(json!({"file_uid": "in"})).expect(401);
    assert_eq!(app.database()["files"][0]["local_view_count"], 1);
    // The address of what is shared names its owner, and that of something else does not.
    let player = |id: &str| app.get(&format!("/s/{id}")).expect(302).header("location").to_string();
    assert_eq!(player("AAAAAAAAAAA"), "../?playlist_id=p&uuid=alice");
    assert_eq!(player("BBBBBBBBBBB"), "../?list=BBBBBBBBBBB");
    let alice = app.join("alice");
    let share = json!({"uid": "nothing"});
    assert_eq!(app.post("/api/enableSharing").jwt(&alice).json(share).ok()["success"], false);
}

#[test]
fn a_backup_does_not_bring_back_a_link_that_was_deleted() {
    let app = server();
    let addresses = || each(&app.database()["burn_links"], "slug");
    for _ in 0..2 {
        post(&app, "createBurnLink", json!({"uid": "film"}));
    }
    app.run("backup_local_db", json!({}));
    let backups = post(&app, "getDBBackups", json!({}));
    let slugs = addresses();
    let links = post(&app, "getSharedLinks", json!({}))["links"].take();
    let first = list(&links).iter().find(|link| link.to_string().contains(&slugs[0])).unwrap().clone();
    assert_eq!(post(&app, "deleteSharedLink", first)["success"], true);
    let restored = post(&app, "restoreDBBackup", json!({"file_name": backups["db_backups"][0]["name"]}));
    assert_eq!(restored["success"], true);
    assert_eq!(addresses(), slugs[1..]);
}

#[test]
fn a_limit_that_cannot_be_applied_is_told_of() {
    let app = server();
    post(&app, "enableSharing", json!({"uid": "film", "is_playlist": false}));
    app.break_database();
    app.change("Extra", "share_expiry_days", json!(1));
    app.logged("Could not apply the shared link expiry: ");
    app.repair_database();
}
