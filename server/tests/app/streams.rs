//! Playing without a session, without downloading, and what a player cannot decode.

use crate::cleanup::known;
use crate::gpu::Gpu;
use crate::harness::{Answer, App, Folder, HERE, Sample, text};
use crate::service::{Asked, Reply, Service};
use crate::site::{self, watch};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::process::Command;
use std::time::{Duration, SystemTime};

/// Serves the samples, and the parts of them that are asked for.
fn media(asked: &Asked) -> Reply {
    let path = format!("{HERE}/tests/samples{}", asked.path);
    let Ok(content) = std::fs::read(path) else { return (403, None, b"no longer".to_vec()) };
    let Some(range) = asked.headers.get("range") else { return (200, None, content) };
    let (first, last) = range.strip_prefix("bytes=").unwrap().split_once('-').unwrap();
    let (first, last) = (first.parse::<usize>().unwrap(), last.parse().unwrap_or(content.len() - 1));
    if first >= content.len() {
        return (416, Some(("Content-Range", format!("bytes */{}", content.len()))), vec![]);
    }
    let range = format!("bytes {first}-{last}/{}", content.len());
    (206, Some(("Content-Range", range)), content[first..=last].to_vec())
}

/// The codecs of what a player was sent.
fn codecs(app: &App, media: &[u8]) -> Vec<String> {
    let path = app.root.write("sent.mp4", media);
    let arguments = ["-v", "error", "-of", "csv=p=0", "-show_entries", "stream=codec_name"];
    let output = Command::new("ffprobe").args(arguments).arg(path).output().unwrap();
    String::from_utf8(output.stdout).unwrap().lines().map(|line| line.trim_end_matches(',').to_owned()).collect()
}

fn with_site(env: &[(&str, &str)], videos: Value) -> App {
    App::prepared(env, |root| {
        site::install(root);
        site::set(root, videos, json!({"pair": ["one", "two"]}));
    })
}

#[test]
fn a_file_that_browsers_play_is_passed_on_as_it_is() {
    let source = Service::start(media);
    let info = |file: &str| {
        json!({"info": {"url": format!("{}/{file}", source.url), "protocol": "http", "vcodec": "avc1", "acodec": "none",
            "http_headers": {"Referer": "https://example.com/", "Cookie": "secret", "Range": "bytes=0-1",
                "not a name": "x"}}})
    };
    let app = with_site(&[], json!({"one": info("sample_mp4.mp4"), "gone": info("gone.mp4")}));
    let open = |id: &str| app.post("/api/createStream").json(json!({"url": watch(id)})).ok()["stream"].take();
    let stream = open("one");
    let known = ["title", "uploader", "duration", "mode", "type", "is_live"].map(|name| stream[name].clone());
    let expected = [json!("Video one"), json!("Somebody"), json!(1), json!("direct"), json!("video"), json!(false)];
    assert_eq!(known, expected);

    let sample = std::fs::read(format!("{HERE}/tests/samples/sample_mp4.mp4")).unwrap();
    let get = |stream: &Value| app.get(&format!("/api/streamRemote/{}", text(&stream["id"])));
    let whole = get(&stream).expect(200);
    assert_eq!((whole.header("content-type"), &whole.body), ("video/mp4", &sample));
    let part = get(&stream).set("Range", "bytes=10-19").expect(206);
    assert_eq!((part.header("content-range"), &part.body[..]), ("bytes 10-19/2538", &sample[10..20]));
    get(&stream).set("Range", "bytes=99999-").expect(416);
    // The source is told what yt-dlp said to, and nothing that is of another connection.
    let asked = source.asked();
    assert_eq!(asked[0].headers["referer"], "https://example.com/");
    assert!(!asked[0].headers.contains_key("cookie") && !asked[0].headers.contains_key("range"));

    assert!(get(&open("gone")).expect(502).text().contains("Open it again"));
    app.get("/api/streamRemote/nothing").expect(404);
}

#[test]
fn video_and_audio_that_come_apart_are_put_together() {
    let source = Service::start(media);
    let part = |file: &str, vcodec: &str, acodec: &str, extension: &str| {
        json!({"url": format!("{}/{file}", source.url), "protocol": "http", "vcodec": vcodec, "acodec": acodec,
            "ext": extension})
    };
    let parts = json!([part("sample_mp4.mp4", "avc1", "none", "mp4"), part("sample_mp3.mp3", "none", "mp3", "mp3")]);
    let app = with_site(&[], json!({"one": {"info": {"requested_formats": parts, "duration": 10}}}));
    let stream = app.post("/api/createStream").json(json!({"url": watch("one"), "maxHeight": "720"})).ok();
    assert_eq!(stream["stream"]["mode"], "remux");
    let path = format!("/api/streamRemote/{}", text(&stream["stream"]["id"]));
    let sent = app.get(&path).expect(200);
    assert_eq!((sent.header("content-type"), sent.header("accept-ranges")), ("video/mp4", "none"));
    assert_eq!(codecs(&app, &sent.body), ["h264", "mp3"]);
    assert!(app.call("HEAD", &path).expect(200).body.is_empty());
    let lookup = &site::calls(&app.root)[0];
    assert!(lookup.contains(&"res:720,vcodec:h264,acodec:aac".into()), "{lookup:?}");
}

#[test]
fn a_link_that_cannot_be_streamed_says_why() {
    let held = chrono::Utc::now().timestamp() + 600;
    let local = json!({"info": {"url": "file:///etc/passwd", "protocol": "file"}});
    let held = json!({"info": {"url": "http://127.0.0.1:9/a.mp4", "protocol": "http", "available_at": held}});
    let app = with_site(&[], json!({"gone": {"lookup_error": "Private video"}, "local": local, "held": held}));
    let refused = |url: &str, status: u16| {
        let answer = app.post("/api/createStream").json(json!({"url": url})).expect(status);
        text(&answer.json()["error"])
    };
    assert!(refused("file:///etc/passwd", 400).contains("http or https"));
    assert!(refused("ytsearch:a", 400).contains("http or https"));
    assert!(refused(&watch("gone"), 422).contains("nothing to play"));
    assert!(refused(&site::playlist("pair"), 422).contains("is a playlist"));
    assert!(refused(&watch("local"), 422).contains("not served over HTTP"));
    assert!(refused(&watch("held"), 503).contains("Download it instead"));
}

#[test]
fn a_stream_is_only_for_who_opened_it() {
    let source = Service::start(media);
    let info = json!({"url": format!("{}/sample_mp4.mp4", source.url), "protocol": "http"});
    let app = with_site(&[("ytdl_multi_user_mode", "true")], json!({"one": {"info": info}}));
    let [admin, alice] = ["admin", "alice"].map(|name| app.join(name));
    let stream = app.post("/api/createStream").jwt(&alice).json(json!({"url": watch("one")})).ok();
    let path = format!("/api/streamRemote/{}", text(&stream["stream"]["id"]));
    app.get(&path).jwt(&alice).expect(200);
    app.get(&path).jwt(&admin).expect(404);
}

#[test]
fn a_source_that_fails_is_told_of() {
    let service = Service::start(|_| (500, None, vec![]));
    // Has more to send than it does.
    let cut_off = TcpListener::bind("127.0.0.1:0").unwrap();
    let short = format!("http://{}/a.mp4", cut_off.local_addr().unwrap());
    let info = |url: String, more: Value| {
        let mut info = json!({"url": url, "protocol": "http", "vcodec": "avc1", "acodec": "none"});
        crate::harness::merge(&mut info, more);
        json!({ "info": info })
    };
    let app = with_site(&[], json!({}));
    // Not before it is running, as that can take as long.
    let soon = chrono::Utc::now().timestamp() + 2;
    let videos = json!({
        "failing": info(format!("{}/a.mp4", service.url), json!({"available_at": soon})),
        "nowhere": info("http://127.0.0.1:9/a.mp4".into(), json!({})),
        "short": info(short, json!({})),
    });
    site::set(&app.root, videos, json!({}));
    let open = |id: &str| {
        let stream = app.post("/api/createStream").json(json!({"url": watch(id)})).ok();
        format!("/api/streamRemote/{}", text(&stream["stream"]["id"]))
    };
    assert_eq!(app.get(&open("failing")).expect(502).text(), "The source could not send the stream.");
    assert!(chrono::Utc::now().timestamp() >= soon);
    assert_eq!(app.get(&open("nowhere")).expect(502).text(), "Could not reach the source.");
    let path = open("short");
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let (mut connection, _) = cut_off.accept().unwrap();
            let _ = connection.read(&mut [0; 4096]);
            connection.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nthe start").unwrap();
        });
        app.raw(format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"));
    });
    app.logged("the source stopped sending: ");
}

#[test]
fn there_are_only_so_many_streams_at_once() {
    let tools = Folder::new();
    // It fails, or goes on without an end.
    let ffmpeg = tools.write_program(
        "ffmpeg",
        "#!/bin/sh\ncase \"$*\" in *endless*) exec sleep 600;; esac\necho one >&2\necho two >&2\nexit 1\n",
    );
    let live = |name: &str| json!({"info": {"url": format!("http://127.0.0.1:9/{name}.m3u8"), "protocol": "m3u8", "is_live": true}});
    let env = [("ytdl_multi_user_mode", "true"), ("FFMPEG_PATH", ffmpeg.to_str().unwrap())];
    let app = with_site(&env, json!({"failing": live("failing"), "endless": live("endless")}));
    let accounts = ["admin", "alice", "bob", "carol", "dan", "eve", "frank"].map(|name| app.join(name));
    let [admin, viewers @ ..] = &accounts;
    let open = |who: &str, id: &str| {
        let stream = app.post("/api/createStream").jwt(who).json(json!({"url": watch(id)})).ok();
        format!("/api/streamRemote/{}?jwt={who}", text(&stream["stream"]["id"]))
    };
    app.get(&open(admin, "failing")).send();
    app.logged("ffmpeg stopped: one");

    let watch = |endless: &str| {
        let mut viewer = app.connect();
        write!(viewer, "GET {endless} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").unwrap();
        // The headers come before anything is sent.
        let mut head = [0; 4096];
        let length = viewer.read(&mut head).unwrap();
        assert!(head.starts_with(b"HTTP/1.1 200 "), "{}", String::from_utf8_lossy(&head[..length]));
        viewer
    };
    // The fourth of one viewer's stops the first.
    let own = open(&viewers[0], "endless");
    let mut watched: Vec<_> = (0..4).map(|_| watch(&own)).collect();
    watched[0].read_to_end(&mut Vec::new()).unwrap();
    for viewer in &viewers[1..] {
        let own = open(viewer, "endless");
        let count = if viewer == viewers.last().unwrap() { 1 } else { 3 };
        watched.extend((0..count).map(|_| watch(&own)));
    }
    let others = open(admin, "endless");
    let refused = app.get(&others).expect(503);
    assert_eq!((refused.header("retry-after"), refused.text().starts_with("Too many streams")), ("10", true));

    std::fs::remove_file(ffmpeg).unwrap();
    drop(watched);
    let mut answer = Value::Null;
    app.wait("there is room again", || {
        let sent = app.get(&others).send();
        answer = json!([sent.status, sent.text()]);
        sent.status != 503
    });
    assert_eq!(answer, json!([500, "Could not start the stream."]));
}

/// A server with one video, in a codec that some players cannot decode.
fn with_video(env: &[(&str, &str)], folder: &str) -> App {
    App::prepared(env, |root| {
        let made = Command::new("ffmpeg")
            .args(["-v", "error", "-f", "lavfi", "-i", "testsrc=duration=1:size=320x180:rate=10", "-pix_fmt"])
            .args(["yuv420p", "-c:v", "libvpx-vp9", "-cpu-used", "8"])
            .arg(root.write(&format!("{folder}/.keep"), "").with_file_name("film.mp4"))
            .status();
        assert!(made.unwrap().success());
        let info = json!({"id": "aaaaaaaaaaa", "webpage_url": "https://www.youtube.com/watch?v=aaaaaaaaaaa",
            "extractor": "youtube", "title": "Film", "duration": 1});
        root.write_json(&format!("{folder}/film.info.json"), &info);
    })
}

fn import(app: &App, session: Option<&str>) -> String {
    let run = app.post("/api/runTask").json(json!({"task_key": "missing_db_records"}));
    match session {
        Some(session) => run.jwt(session).expect(200),
        None => run.expect(200),
    };
    text(&app.database()["files"][0]["uid"])
}

#[test]
fn a_link_for_a_player_plays_one_file_and_nothing_else() {
    let app = with_video(&[("ytdl_multi_user_mode", "true")], "users/alice/video");
    let [admin, alice] = ["admin", "alice"].map(|name| app.join(name));
    let uid = import(&app, Some(&admin));
    let ask = |session: &str, body: Value| app.post("/api/createPlaybackLink").jwt(session).json(body);
    let link = ask(&alice, json!({"uid": uid})).ok();
    let path = text(&link["stream_path"]);
    let played = app.get(&path).expect(200);
    assert_eq!(played.body, std::fs::read(app.root.at("users/alice/video/film.mp4")).unwrap());
    assert_eq!(
        (played.header("cache-control"), played.header("referrer-policy")),
        ("private, no-store", "no-referrer")
    );
    let hour = Duration::from_secs(60 * 60).as_millis() as i64;
    let left = link["expires_at"].as_i64().unwrap() - chrono::Utc::now().timestamp_millis();
    assert!((5 * hour..=6 * hour).contains(&left), "{left}");

    // By its id on the site it is from, too.
    assert_eq!(ask(&alice, json!({"youtube_id": "aaaaaaaaaaa"})).ok()["uid"], json!(uid));
    ask(&alice, json!({"youtube_id": "bbbbbbbbbbb"})).expect(404);
    ask(&alice, json!({"youtube_id": "short"})).expect(400);
    ask(&alice, json!({"uid": uid, "transcode": "yes"})).expect(400);
    ask(&admin, json!({"uid": uid})).expect(404);

    let token = path.split("playback_token=").nth(1).unwrap();
    app.get("/api/stream").query("uid", "another").query("playback_token", token).expect(403);
    app.get("/api/getMp4s").query("playback_token", token).expect(401);
    app.get("/api/stream").query("uid", &uid).query("playback_token", "guess").expect(401);
    app.post("/api/deleteFile").jwt(&alice).json(json!({"uid": uid, "blacklistMode": false})).expect(200);
    app.get(&path).expect(404);
}

#[test]
fn a_copy_is_made_for_a_player_that_cannot_decode_the_file() {
    let app = with_video(&[], "video");
    let uid = import(&app, None);
    let ask = || app.post("/api/createPlaybackLink").json(json!({"uid": uid, "transcode": true})).ok();
    let link = ask();
    assert_eq!((&link["transcode"], &link["ready"]), (&json!(true), &json!(false)));
    let path = text(&link["stream_path"]);
    let mut played: Option<Answer> = None;
    app.wait("the copy is made", || {
        let answer = app.get(&path).send();
        assert!([200, 503].contains(&answer.status), "{}", answer.text());
        let is_ready = answer.status == 200;
        played = Some(answer);
        is_ready
    });
    assert_eq!(codecs(&app, &played.unwrap().body), ["h264"]);
    // The next link has it at once, and it stays for as long as there is a link for it.
    assert_eq!(ask()["ready"], true);
    app.post("/api/runTask").json(json!({"task_key": "delete_old_transcodes"})).expect(200);
    assert_eq!(app.root.list("appdata/transcodes").len(), 1);
    app.get(&path).expect(200);
}

#[test]
fn a_copy_is_made_once_and_can_be_lost() {
    let ffmpeg = Gpu::new(json!({"held": ["appdata/transcodes"]}));
    let app = with_video(&[("FFMPEG_PATH", &ffmpeg.program())], "video");
    let uid = import(&app, None);
    let ask = || app.post("/api/createPlaybackLink").json(json!({"uid": uid, "transcode": true})).ok();
    let path = text(&ask()["stream_path"]);
    app.wait("it is being made", || ffmpeg.was_asked(&["appdata/transcodes"]));
    assert_eq!(ask()["ready"], false);
    assert_eq!(app.get(&path).expect(503).header("retry-after"), "10");
    ffmpeg.set(json!({}));
    app.wait("it is made", || app.get(&path).send().status == 200);
    assert_eq!(ffmpeg.count(&["appdata/transcodes"]), 1);
    let [copy] = &app.root.list("appdata/transcodes")[..] else { panic!("there is more than one") };
    std::fs::remove_file(app.root.at("appdata/transcodes").join(copy)).unwrap();
    assert_eq!(app.get(&path).expect(404).text(), "Transcoded copy not found");
}

#[test]
fn copies_that_nobody_has_a_link_for_go_in_the_end() {
    let app = App::start();
    let task = "delete_old_transcodes";
    assert_eq!(app.run(task, json!({}))["error"], Value::Null);
    app.logged("Deleted 0 old playback transcodes, kept 0.");
    let old = SystemTime::now() - Duration::from_secs(24 * 60 * 60);
    for (name, is_old) in [("old.mp4", true), ("half.mp4.part", true), ("new.mp4", false), ("folder/file", false)] {
        let path = app.root.write(&format!("appdata/transcodes/{name}"), "a copy");
        if is_old {
            std::fs::File::open(path).unwrap().set_modified(old).unwrap();
        }
    }
    std::fs::File::open(app.root.at("appdata/transcodes/folder")).unwrap().set_modified(old).unwrap();
    assert_eq!(app.run(task, json!({}))["error"], Value::Null);
    app.logged("Could not delete the playback transcode 'folder'");
    app.logged("Deleted 2 old playback transcodes, kept 2.");
    assert_eq!(app.root.list("appdata/transcodes"), ["folder", "new.mp4"]);

    std::fs::remove_dir_all(app.root.at("appdata/transcodes")).unwrap();
    app.root.write("appdata/transcodes", "not a folder");
    assert!(text(&app.run(task, json!({}))["error"]).contains("Not a directory"));
}

#[test]
fn a_video_is_found_by_its_id_where_it_came_from() {
    let app = App::with_library(&[], |root| {
        let video = |name: &str, record| known(root, "video", name, record);
        let link = "https://www.youtube.com/watch?v=aaaaaaaaaaa";
        let from = |id: &str| json!({"url": "", "source_extractor": "Youtube", "source_id": id});
        json!({"files": [
            video("audio", json!({"url": link, "isAudio": true})),
            video("clip", json!({"url": link, "clip": {"start": 1, "end": 2}})),
            video("other", from("bbbbbbbbbbb")),
            video("linked", json!({"url": link})),
            video("noted", from("ccccccccccc")),
        ]})
    });
    let find = |id: &str| app.post("/api/createPlaybackLink").json(json!({"youtube_id": id}));
    assert_eq!(find("aaaaaaaaaaa").ok()["uid"], "linked");
    assert_eq!(find("ccccccccccc").ok()["uid"], "noted");
    find("ddddddddddd").expect(404);
}

#[test]
fn there_are_only_so_many_links_at_once() {
    let app = App::with_library(
        &[("ytdl_trust_proxy", "loopback")],
        |root| json!({"files": [known(root, "video", "one", json!({}))]}),
    );
    // More than one address may ask for in a minute.
    let ask = |number: usize| {
        let address = format!("203.0.113.{}", number / 250);
        app.post("/api/createPlaybackLink").set("X-Forwarded-For", &address).json(json!({"uid": "one"}))
    };
    (0..1000).for_each(|number| drop(ask(number).expect(200)));
    ask(1000).expect(503);
}

#[test]
fn a_copy_that_cannot_be_made_is_given_up_on() {
    let app = App::prepared(&[], |root| {
        root.add_sample("video", Sample::Video, "broken", json!({}));
        root.write("video/broken.mp4", "not a video");
    });
    let uid = import(&app, None);
    let link = app.post("/api/createPlaybackLink").json(json!({"uid": uid, "transcode": true})).ok();
    app.wait("the copy is given up on", || app.get(&text(&link["stream_path"])).send().status == 500);
}
