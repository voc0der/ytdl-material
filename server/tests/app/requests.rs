//! How the server answers over HTTP: bodies, pages, headers, limits, uploads and media.

use crate::harness::{App, Folder, HERE, PAGE, Sample, each, list, text};
use serde_json::{Value, json};
use std::io::Write;
use std::path::Path;

const ORIGIN: &str = "access-control-allow-origin";

fn version() -> Value {
    json!({"type": "docker", "tag": "v0.0.0-test", "commit": "abc1234", "date": "2026-01-01"})
}

/// A server with one video and one song. Gives them too.
fn with_files() -> (App, Value, Value) {
    let app = App::prepared(&[("ytdl_enable_rss_feed", "true")], |root| {
        // The & has to be escaped once in the feed.
        let info = json!({"thumbnail": "https://example.com/thumb.jpg?w=1&h=2"});
        root.add_sample("video", Sample::Video, "clip", info);
        root.write("video/clip.jpg", "thumbnail bytes");
        root.add_sample("audio", Sample::Audio, "song", json!({}));
    });
    app.post("/api/runTask").json(json!({"task_key": "missing_db_records"})).expect(200);
    let video = app.get("/api/getMp4s").ok()["mp4s"][0].take();
    let audio = app.get("/api/getMp3s").ok()["mp3s"][0].take();
    (app, video, audio)
}

#[test]
fn it_reads_json_and_forms_and_refuses_what_is_neither() {
    let app = App::start();
    let made = app.post("/api/createCategory").json(json!({"name": "From JSON"})).ok();
    assert_eq!(made["new_category"]["name"], "From JSON");
    let form = app.post("/api/createCategory").set("Content-Type", "application/x-www-form-urlencoded");
    assert_eq!(form.body("name=From+a+form").ok()["new_category"]["name"], "From a form");

    let broken = app.post("/api/createCategory").set("Content-Type", "application/json").body("{not json");
    let refused = broken.expect(400);
    assert_eq!(refused.json()["success"], false);
    assert!(text(&refused.json()["error"]).contains("JSON"), "{}", refused.text());
    assert!(!refused.text().contains(HERE) && !refused.text().contains(app.root.at("").to_str().unwrap()));
    assert_eq!(app.get("/healthz").expect(200).text(), "ok");
}

#[test]
fn a_route_that_fails_says_nothing_about_the_server() {
    let app = App::start();
    // The category to change is not there.
    let failed = app.post("/api/updateCategory").json(json!({})).expect(500);
    assert_eq!(failed.json(), json!({"success": false, "error": "Internal Server Error"}));
    app.get("/healthz").expect(200);
}

/// Every page can be reloaded and bookmarked. Without the web interface, as where only the server
/// is built, it says that it cannot instead.
#[test]
fn every_page_of_the_web_interface_is_served_and_no_other() {
    let routes = std::fs::read_to_string(Path::new(HERE).join("../src/app/app.routes.ts")).unwrap();
    let pages: Vec<_> =
        routes.split("path: '").skip(1).map(|rest| format!("/{}", rest.split('\'').next().unwrap())).collect();
    assert!(pages.contains(&"/live".into()) && pages.len() > 5, "read too few routes: {pages:?}");

    let interface = Folder::with_page();
    let app = App::with(&[("YTDL_APP_DIR", interface.at("").to_str().unwrap())]);
    let page = |path: &str| app.get(path).set("Accept", "text/html").send();
    for path in &pages {
        let answer = page(path);
        assert_eq!((answer.status, answer.text().as_str()), (200, PAGE), "{path}");
        assert!(answer.header("content-type").starts_with("text/html"), "{path}");
    }
    std::fs::remove_file(interface.at("public/index.html")).unwrap();
    let missing = page("/settings");
    assert_eq!((missing.status, missing.json()), (500, json!({"success": false, "error": "Internal Server Error"})));
    for path in ["/home", "/player;uid=old", "/video?id=OldLink1234", "/audio", "/playlist"] {
        assert_eq!(page(path).status, 404, "{path}");
    }
    app.post("/api/noSuchRoute").set("Accept", "application/json").json(json!({})).expect(404);

    let slash = page("/settings/?tab=users");
    assert_eq!((slash.status, slash.header("location")), (308, "../settings?tab=users"));
}

#[test]
fn files_of_the_interface_are_sent_in_parts_and_only_when_they_are_new() {
    let interface = Folder::with_page();
    interface.write("public/assets/letters.txt", "abcdefghij");
    interface.write("public/assets/index.html", "of the folder");
    interface.write("public/.hidden", "secret");
    let app = App::with(&[("YTDL_APP_DIR", interface.at("").to_str().unwrap())]);
    let letters = || app.get("/assets/letters.txt");
    let whole = letters().expect(200);
    let (tag, modified) = (whole.header("etag").to_owned(), whole.header("last-modified").to_owned());
    assert_eq!((whole.text().as_str(), whole.header("accept-ranges")), ("abcdefghij", "bytes"));
    assert_eq!(whole.header("content-type"), "text/plain; charset=utf-8");

    for (name, value) in [("If-None-Match", &tag), ("If-Modified-Since", &modified)] {
        let same = letters().set(name, value).expect(304);
        assert_eq!((same.text().as_str(), same.header("content-type"), same.header("etag")), ("", "", tag.as_str()));
    }
    letters().set("If-None-Match", "\"other\"").expect(200);

    let part = letters().set("Range", "bytes=2-4").expect(206);
    assert_eq!((part.text().as_str(), part.header("content-range")), ("cde", "bytes 2-4/10"));
    assert_eq!(letters().set("Range", "bytes=10-").expect(416).header("content-range"), "bytes */10");
    // The rest of a file that has changed since is no use.
    let rest = |of: &str| letters().set("Range", "bytes=5-").set("If-Range", of).send().text();
    assert_eq!([rest(&tag), rest(&modified)], ["fghij", "fghij"]);
    let old = "Mon, 01 Jan 2024 00:00:00 GMT";
    assert_eq!([rest("\"other\""), rest(old), rest("nonsense")], ["abcdefghij"; 3]);

    let folder = app.get("/assets?a=1").expect(301);
    assert_eq!(folder.header("location"), "/assets/?a=1");
    assert_eq!(app.get("//assets").expect(301).header("location"), "/assets/");
    assert_eq!(app.get("/assets/").expect(200).text(), "of the folder");
    for path in ["/.hidden", "/assets/..%2f.hidden", "/assets/%2e%2e/.hidden", "/assets/%00", "/%ff"] {
        assert!(!app.get(path).send().text().contains("secret"), "{path}");
    }
}

#[test]
fn other_origins_are_told_which_one_the_settings_name() {
    let app = App::start();
    let answer = app.get("/api/versionInfo").expect(200);
    assert_eq!(answer.header(ORIGIN), "http://example.com");
    assert!(answer.header("access-control-allow-headers").contains("Authorization"));
    let asked = app.call("OPTIONS", "/api/deleteFile").expect(200);
    assert_eq!((asked.text().as_str(), asked.header(ORIGIN)), ("OK", "http://example.com"));

    // Saved settings go for the next request.
    let mut config = app.get("/api/config").ok()["config_file"].take();
    config["YtdlMaterial"]["Host"]["url"] = "https://media.example.org:8443".into();
    assert_eq!(app.post("/api/setConfig").json(json!({"new_config_file": config})).ok()["success"], true);
    assert_eq!(app.get("/api/versionInfo").expect(200).header(ORIGIN), "https://media.example.org:8443");
    assert_eq!(app.get("/api/config").ok()["config_file"], config);
    app.post("/api/setConfig").json(json!({"new_config_file": {"Host": {}}})).expect(400);
}

#[test]
fn answers_are_compressed_for_those_who_can_read_that() {
    let app = App::start();
    let packed = app.get("/api/config").set("Accept-Encoding", "gzip").expect(200);
    assert_eq!((packed.header("content-encoding"), &packed.body[..2]), ("gzip", &[0x1f, 0x8b][..]));
    assert!(packed.header("vary").to_lowercase().contains("accept-encoding"));

    let plain = app.get("/api/config").set("Accept-Encoding", "identity").expect(200);
    assert_eq!((plain.header("content-encoding"), &plain.json()["success"]), ("", &json!(true)));
}

#[test]
fn requests_are_counted_where_they_change_something() {
    let app = App::start();
    let counted = app.post("/api/createCategory").json(json!({"name": "Counted"})).expect(200);
    assert_eq!((counted.header("ratelimit-limit"), counted.header("ratelimit-policy")), ("300", "300;w=60"));
    assert!(counted.header("ratelimit-remaining").parse::<u32>().unwrap() < 300);
    assert_eq!(app.get("/api/getMp4s").expect(200).header("ratelimit-limit"), "");

    // Neither runs yt-dlp.
    let try_cookies = |body: Value| app.post("/api/testCookies").json(body);
    for _ in 0..5 {
        assert_eq!(try_cookies(json!({})).expect(400).json()["error"], "Missing URL to test.");
        let refused = try_cookies(json!({"url": "ftp://example.com/"})).expect(400);
        assert_eq!(refused.json()["error"], "Invalid URL. Only http/https URLs are allowed.");
    }
    let stopped = try_cookies(json!({})).expect(429);
    let error = "Too many cookie test requests. Please wait a minute and try again.";
    assert_eq!(stopped.json(), json!({"success": false, "error": error}));
    assert!(stopped.header("retry-after").parse::<u32>().unwrap() > 0);
}

#[test]
fn a_cookie_file_is_kept_when_it_is_one_and_not_too_large() {
    const COOKIES: &str = "# Netscape HTTP Cookie File\n.example.com\tTRUE\t/\tFALSE\t0\tname\tvalue\n";
    let app = App::start();
    let before = app.root.list("appdata");
    let upload =
        |field: &str, content: &[u8]| app.post("/api/uploadCookies").upload(field, "cookies.txt", content, &[]).send();

    app.post("/api/uploadCookies").expect(400);
    let large = upload("cookies", &vec![b'a'; 2 * 1024 * 1024 + 1]);
    assert_eq!((large.status, large.json()), (413, json!({"success": false, "error": "File too large"})));
    let misnamed = upload("not_cookies", b"x");
    assert_eq!((misnamed.status, &misnamed.json()["success"]), (400, &json!(false)));
    assert!(text(&misnamed.json()["error"]).to_lowercase().contains("unexpected"));
    // Nothing of them is left.
    assert_eq!(app.root.list("appdata"), before);

    let kept = upload("cookies", COOKIES.as_bytes());
    assert_eq!((kept.status, kept.json()), (200, json!({"success": true})));
    assert_eq!(app.root.read("appdata/cookies.txt"), COOKIES);
}

#[test]
fn the_api_has_a_page_that_describes_it() {
    let app = App::with(&[("ytdl_enable_documentation_api", "true")]);
    let page = app.get("/docs").expect(200);
    assert!(page.header("content-type").contains("text/html"));
    assert!(
        page.text().contains("<title>ytdl-material API Reference</title>") && page.text().contains("/openapi.yaml")
    );

    let spec = app.get("/openapi.yaml").expect(200);
    assert_eq!(spec.header("content-type"), "application/yaml");
    assert_eq!(spec.body, std::fs::read(Path::new(HERE).join("../Public API v1.yaml")).unwrap());
}

#[test]
fn it_says_which_build_it_is_and_that_an_update_is_done() {
    let app = App::prepared(&[], |root| {
        // What a finished update leaves for the next start to report.
        root.write("restart_update.json", "internal use only");
        root.write_json("version.json", &version());
    });
    let details = format!("Update complete! You are now on v{}", env!("CARGO_PKG_VERSION"));
    assert_eq!(app.get("/api/updaterStatus").ok(), json!({"updating": false, "details": details}));
    assert!(!app.root.has("restart_update.json"));
    assert_eq!(app.get("/api/versionInfo").ok()["version_info"], version());

    assert_eq!(app.get("/api/auth/oidc/status").ok()["enabled"], false);
    app.get("/api/auth/oidc/login").expect(404);
    app.get("/api/auth/oidc/callback").expect(404);

    let refused = app.post("/api/generateAPIToken").json(json!({"label": "never issued"})).expect(400).json();
    assert_eq!(refused["success"], false);
    assert!(text(&refused["error"]).contains("multi-user mode"));
    app.post("/api/listAPITokens").json(json!({})).expect(400);
}

#[test]
fn the_end_of_the_log_can_be_read_and_the_log_emptied() {
    let app = App::start();
    let logs = |body: Value| text(&app.post("/api/logs").json(body).ok()["logs"]);
    let kept = || app.root.read("appdata/logs/combined.log");

    let last = logs(json!({"lines": 3}));
    assert_eq!(last.lines().filter(|line| !line.is_empty()).count(), 3);
    assert!(kept().contains(last.trim_end()));
    assert!(logs(json!({})).contains("started on HTTP PORT"));

    assert_eq!(app.post("/api/clearAllLogs").json(json!({})).ok()["success"], true);
    assert!(!kept().contains("started on HTTP PORT"));
}

#[test]
fn the_feed_lists_every_file() {
    let (app, video, audio) = with_files();
    let feed = app.get("/api/rss").expect(200);
    assert!(feed.header("content-type").starts_with("application/rss+xml"));
    let feed = feed.text();
    assert!(feed.starts_with("<?xml") && feed.contains(r#"<rss version="2.0">"#));
    assert_eq!(feed.matches("<item>").count(), 2);
    for file in [&video, &audio] {
        assert!(feed.contains(&format!("/?v={}", text(&file["share_id"]))));
        assert!(feed.contains(&format!("<title><![CDATA[{}]]></title>", text(&file["title"]))));
        assert!(feed.contains(&format!("<author>{}</author>", text(&file["uploader"]))));
        let added = chrono::DateTime::from_timestamp_millis(file["registered"].as_i64().unwrap()).unwrap();
        assert!(feed.contains(&format!("<pubDate>{}</pubDate>", added.format("%a, %d %b %Y %H:%M:%S GMT"))), "{feed}");
    }
    assert!(feed.contains(r#"<enclosure url="https://example.com/thumb.jpg?w=1&amp;h=2""#), "{feed}");
    assert!(!feed.contains("&amp;amp;"));

    let mut config = app.get("/api/config").ok()["config_file"].take();
    config["YtdlMaterial"]["Extra"]["enable_rss_feed"] = false.into();
    app.post("/api/setConfig").json(json!({"new_config_file": config})).expect(200);
    app.get("/api/rss").expect(403);
}

#[test]
fn media_is_streamed_whole_or_in_parts() {
    let (app, video, audio) = with_files();
    let uid = text(&video["uid"]);
    let content = std::fs::read(text(&video["path"])).unwrap();
    let stream = || app.get("/api/stream").query("uid", &uid);

    let whole = stream().query("type", "video").expect(200);
    assert_eq!((whole.header("content-type"), whole.header("accept-ranges")), ("video/mp4", "bytes"));
    assert_eq!(whole.header("content-length"), content.len().to_string());
    assert!(whole.body == content);

    let part = stream().set("Range", "bytes=10-19").expect(206);
    assert_eq!(part.header("content-range"), format!("bytes 10-19/{}", content.len()));
    assert_eq!(part.body, content[10..20]);
    let past = stream().set("Range", &format!("bytes={}-", content.len() + 100)).expect(416);
    assert_eq!(past.header("content-range"), format!("bytes */{}", content.len()));

    let song = app.call("HEAD", "/api/stream").query("uid", &text(&audio["uid"])).expect(200);
    assert_eq!(song.header("content-type"), "audio/mpeg");
    let length = std::fs::metadata(text(&audio["path"])).unwrap().len();
    assert_eq!(song.header("content-length"), length.to_string());

    app.get("/api/stream").expect(400);
    app.get("/api/stream").query("uid", "no-such-file").expect(404);
}

#[test]
fn a_thumbnail_and_a_file_to_keep_are_sent_as_they_are() {
    let (app, video, audio) = with_files();
    let thumbnail = |file: &Value| app.get(&format!("/api/thumbnail/{}", text(&file["uid"])));
    let sent = thumbnail(&video).expect(200);
    assert_eq!((sent.header("content-type"), sent.text().as_str()), ("image/jpeg", "thumbnail bytes"));
    thumbnail(&audio).expect(404);

    let keep = |uid: &Value| app.post("/api/downloadFileFromServer").json(json!({"uid": uid}));
    let sent = keep(&audio["uid"]).expect(200);
    assert_eq!(sent.header("content-type"), "audio/mpeg");
    assert!(sent.body == std::fs::read(text(&audio["path"])).unwrap());
    keep(&json!("no-such-file")).expect(404);
}

#[test]
fn the_database_is_backed_up_and_restored() {
    let (app, video, _) = with_files();
    assert_eq!(app.post("/api/runTask").json(json!({"task_key": "backup_local_db"})).ok()["success"], true);

    let backups = app.post("/api/getDBBackups").json(json!({})).ok()["db_backups"].take();
    let [backup] = &list(&backups)[..] else { panic!("{backups}") };
    assert_eq!(backup["source"], "local");
    assert!(backup["size"].as_u64().unwrap() > 0 && backup["timestamp"].is_u64());

    app.post("/api/deleteFile").json(json!({"uid": video["uid"]})).expect(200);
    let restore = |name: &Value| app.post("/api/restoreDBBackup").json(json!({"file_name": name})).ok();
    assert_eq!(restore(&backup["name"])["success"], true);
    assert_eq!(each(&app.get("/api/getMp4s").ok()["mp4s"], "uid"), [text(&video["uid"])]);
    // Only from the folder of backups.
    assert_eq!(restore(&json!("../default.json"))["success"], false);
}

#[test]
fn restarting_ends_it_for_whatever_keeps_it_running_to_start_it_again() {
    let mut app = App::start();
    assert_eq!(app.post("/api/restartServer").json(json!({})).ok(), json!({"success": true}));
    assert_eq!(app.ended().code(), Some(1));
}

#[test]
fn what_a_body_says_about_itself_has_to_be_so() {
    let app = App::start();
    let sent = |headers: &str, body: &[u8]| {
        let head = format!("POST /api/createCategory HTTP/1.1\r\nHost: a\r\nConnection: close\r\n{headers}\r\n");
        let answer = app.raw([head.as_bytes(), body].concat());
        answer.split(' ').nth(1).unwrap_or_default().to_owned()
    };
    let json = "Content-Type: application/json";
    let form = "Content-Type: application/x-www-form-urlencoded";
    let named = br#"{"name":"A"}"#;
    assert_eq!(sent(&format!("{json}; charset=utf-8\r\nContent-Length: 12\r\n"), named), "200");
    assert_eq!(sent(&format!("{json}; charset=latin1\r\nContent-Length: 12\r\n"), named), "415");
    assert_eq!(sent(&format!("{json}\r\nContent-Encoding: pack\r\nContent-Length: 12\r\n"), named), "415");
    // More than is read, both when it is said and when it turns out.
    let large = vec![b' '; 100 * 1024 + 1];
    assert_eq!(sent(&format!("{json}\r\nContent-Length: {}\r\n", large.len()), &large), "413");
    let chunk = [b"a00000\r\n", vec![b' '; 0xa0_0000].as_slice(), b"\r\n"].concat();
    let chunks = [chunk.repeat(6), b"0\r\n\r\n".to_vec()].concat();
    assert_eq!(sent(&format!("{json}\r\nTransfer-Encoding: chunked\r\n"), &chunks), "413");
    // Whoever asks can leave before the end.
    let cut = format!("POST /api/createCategory HTTP/1.1\r\nHost: a\r\n{json}\r\nContent-Length: 20\r\n\r\n{{");
    app.connect().write_all(cut.as_bytes()).unwrap();
    let many = vec!["a=1"; 1001].join("&");
    assert_eq!(sent(&format!("{form}\r\nContent-Length: {}\r\n", many.len()), many.as_bytes()), "413");
    assert_eq!(sent(&format!("{json}\r\nContent-Length: 6\r\n"), b"\"text\""), "400");
}

#[test]
fn an_upload_that_is_cut_off_is_refused() {
    let app = App::start();
    let upload = |body: &str, length: usize| {
        app.raw(format!(
            "POST /api/uploadCookies HTTP/1.1\r\nHost: a\r\nConnection: close\r\nContent-Length: {length}\r\n\
             Content-Type: multipart/form-data; boundary=part\r\n\r\n{body}"
        ))
    };
    let cut = "--part\r\nContent-Disposition: form-data; name=\"cookies\"; filename=\"a\"\r\n\r\n# Netsc";
    let answer = upload(cut, cut.len());
    assert!(answer.starts_with("HTTP/1.1 400") && answer.contains("The upload could not be read"), "{answer}");
    let answer = upload("no part", 7);
    assert!(answer.starts_with("HTTP/1.1 400"), "{answer}");
    let sent = app.post("/api/uploadCookies").upload("cookies", "a", b"# Netscape HTTP Cookie File\n", &[("a", "b")]);
    sent.expect(200);
}

#[test]
fn what_a_browser_has_already_is_not_sent_again() {
    let interface = Folder::with_page();
    interface.write("public/script.js", "// a script\n".repeat(500));
    let app = App::with(&[("YTDL_APP_DIR", interface.at("").to_str().unwrap())]);
    let settings = app.get("/api/versionInfo").expect(200);
    let tag = settings.header("etag").to_owned();
    assert_eq!(app.get("/api/versionInfo").set("If-None-Match", &tag).expect(304).text(), "");

    let script = app.get("/script.js").set("Accept-Encoding", "br, gzip").expect(200);
    assert_eq!(script.header("content-encoding"), "br");
    assert!(script.body.len() < 500);
}

#[test]
fn a_path_that_cannot_be_read_is_refused() {
    let app = App::start();
    assert_eq!(app.get("/api/thumbnail/%ff").send().status, 400);
}

#[test]
fn what_cannot_be_done_with_the_log_is_said() {
    let app = App::start();
    let log = app.root.at("appdata/logs/combined.log");
    std::fs::remove_file(&log).unwrap();
    std::fs::create_dir(&log).unwrap();
    assert_eq!(app.post("/api/logs").json(json!({})).ok(), json!({"logs": null, "success": false}));
    app.logged("Failed to find logs file at the expected location");
    assert_eq!(app.post("/api/clearAllLogs").json(json!({})).ok()["success"], false);
    app.logged("Could not clear appdata/logs/combined.log");
}

#[test]
fn a_setting_that_is_none_does_no_harm() {
    let app = App::start();
    app.change("Advanced", "logger_level", json!("loud"));
    app.logged("loud is not a valid logger level! Choose one of the following: ");
    app.get("/api/config").ok();

    // Nor do settings without those of accounts, or a file without what the environment sets.
    let mut config = app.get("/api/config").ok()["config_file"].take();
    let accounts = config["YtdlMaterial"].as_object_mut().unwrap().remove("Users").unwrap();
    let save = |config: &Value| app.post("/api/setConfig").json(json!({"new_config_file": config})).ok();
    assert_eq!(save(&config)["success"], true);
    // What is sent of header sign-in is not taken, also when somebody took it out of the file.
    let accounts_of = || app.root.read_json("appdata/default.json")["YtdlMaterial"]["Users"].take();
    let mut file = app.root.read_json("appdata/default.json");
    file["YtdlMaterial"]["Users"].as_object_mut().unwrap().remove("header_auth");
    app.root.write_json("appdata/default.json", &file);
    config["YtdlMaterial"]["Users"] = accounts;
    config["YtdlMaterial"]["Users"]["header_auth"] = json!({"enabled": true});
    assert_eq!(save(&config)["success"], true);
    assert!(accounts_of()["header_auth"].is_null(), "{}", accounts_of());
    let (_, root) = app.stop();
    let mut config = root.read_json("appdata/default.json");
    config["YtdlMaterial"]["Users"].as_object_mut().unwrap().remove("header_auth");
    root.write_json("appdata/default.json", &config);
    let app = App::start_in(root, &[]).unwrap_or_else(|error| panic!("{error}"));
    app.break_database();
    app.change("Extra", "file_manager_enabled", json!(false));
    app.repair_database();
    assert_eq!(app.root.read_json("appdata/default.json")["YtdlMaterial"]["Extra"]["file_manager_enabled"], false);
}

#[test]
fn a_body_of_nothing_is_one_without_fields() {
    let app = App::start();
    let sent = app.post("/api/getMp4s").set("Content-Type", "application/json").body("\u{feff}").send();
    assert_ne!(sent.status, 400);
}

#[test]
fn connections_are_taken_again_once_there_is_room() {
    let app = App::start();
    let limit = |most: &str| {
        let set = std::process::Command::new("prlimit").arg(format!("--pid={}", app.pid())).arg(most).status();
        assert!(set.unwrap().success());
    };
    limit("--nofile=3:4096");
    let waiting = std::thread::scope(|scope| {
        let waiting = scope.spawn(|| app.get("/api/config").send().status);
        app.logged("Could not accept a connection: ");
        limit("--nofile=1024:4096");
        waiting.join().unwrap()
    });
    assert_eq!(waiting, 200);
}

#[test]
fn a_page_with_nothing_to_show_says_why_not() {
    let env = [("ytdl_multi_user_mode", "true"), ("ytdl_allow_burn_links", "true")];
    let app = App::with(&env);
    let admin = app.join("admin");
    let post = |route: &str, body: Value| app.post(route).jwt(&admin).json(body);
    post("/api/createBurnLink", json!({})).expect(400);
    // Nobody is signed in, and no owner is named.
    app.post("/api/getComments").json(json!({"uid": "a"})).expect(401);

    let (app, video, _) = with_files();
    assert_eq!(app.post("/api/getPlaylists").json(json!({"include_categories": true})).ok()["playlists"], json!([]));
    let status = app.post("/api/getCommentRetrievalStatus").json(json!({"uid": video["uid"]})).ok();
    assert_eq!(status["error"], "File could not be found");
    let chat = |sub: Value| app.post("/api/getFullTwitchChat").json(json!({"id": "a", "type": "video", "sub": sub}));
    assert_eq!(chat(json!({"name": "S"})).ok()["chat"], Value::Null);
    chat(json!({"isPlaylist": true})).expect(500);
    app.logged("The request has no sub.name");
}
