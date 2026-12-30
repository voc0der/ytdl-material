//! Replacing the server with another release, and fetching yt-dlp, from a stand-in for GitHub.

use crate::harness::{App, Folder, HERE, PAGE, PROGRAM, text};
use crate::service::{Asked, Authority, Reply, Service, json};
use serde_json::json;
use std::fs;
use std::io::{Cursor, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use zip::ZipWriter;
use zip::write::SimpleFileOptions;

const NEW_PAGE: &str = "<!doctype html><title>The next web interface</title>";
const RELEASE: &str = "/voc0der/ytdl-material/releases/download/v99.0.0/ytdl-material-v99.0.0.zip";

/// What a release holds. The server in it is this script.
fn release(server: &str) -> Vec<u8> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let program = format!("bin/ytdl-material-{}-{}", std::env::consts::OS, std::env::consts::ARCH);
    let files = [
        ("public/index.html", NEW_PAGE),
        ("version.json", r#"{"type":"release"}"#),
        ("appdata/default.json", "{}"),
        (&program, server),
    ];
    for (name, content) in files {
        zip.start_file(format!("ytdl-material/{name}"), SimpleFileOptions::default()).unwrap();
        zip.write_all(content.as_bytes()).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

/// The hosts a server asks for releases.
const HOSTS: [&str; 3] = ["api.github.com", "github.com", "objects.example"];

struct Installed {
    app: App,
    /// Where the server and the interface are, away from what it keeps.
    folder: Folder,
    program: PathBuf,
    github: Service,
}

/// A server that runs from a copy, and asks this for what it gets from GitHub.
fn install(answer: impl Fn(&Asked) -> Option<Reply> + Send + Sync + 'static) -> Installed {
    let authority = Authority::new();
    let github = Service::secure(&authority, &HOSTS, move |asked| answer(asked).unwrap_or((404, None, vec![])));
    let folder = Folder::with_page();
    folder.write("version.json", "{}");
    let program = folder.at("bin/server");
    fs::create_dir(folder.at("bin")).unwrap();
    fs::copy(PROGRAM, &program).unwrap();
    let root = Folder::new();
    root.write("appdata/default.json", fs::read(Path::new(HERE).join("appdata/default.json")).unwrap());
    root.write("appdata/kept.txt", "kept");
    root.write("restart_general.json", "");
    let certificate = root.write("appdata/authority.pem", &authority.pem);
    let (proxy, place) = (github.proxy(), folder.at(""));
    let env = [
        ("HTTPS_PROXY", proxy.as_str()),
        ("NODE_EXTRA_CA_CERTS", certificate.to_str().unwrap()),
        ("YTDL_APP_DIR", place.to_str().unwrap()),
        ("YTDL_RESTART_IN_PLACE", "true"),
    ];
    let app = App::start_program(&program, root, &env).unwrap_or_else(|error| panic!("{error}"));
    Installed { app, folder, program, github }
}

impl Installed {
    fn update(&self, body: serde_json::Value) {
        self.app.post("/api/updateServer").json(body).expect(200);
    }

    /// Asks for an update that does not work out, for the reason that the log gives.
    fn fails(&self, body: serde_json::Value, why: &str) {
        let logged = self.app.output().len();
        self.update(body);
        let status = || self.app.get("/api/updaterStatus").ok();
        self.app.wait("the update ends", || status()["updating"] == false);
        assert_eq!(status()["error"], true);
        // Everything is as it was.
        assert_eq!(self.app.get("/").expect(200).text(), PAGE);
        assert_eq!(self.folder.list(""), ["bin", "public", "version.json"]);
        assert_eq!(fs::metadata(&self.program).unwrap().len(), fs::metadata(PROGRAM).unwrap().len());
        self.app.wait(why, || self.app.output()[logged..].contains(why));
    }
}

#[test]
fn the_latest_release_takes_the_place_of_the_server() {
    let zip = release(&format!("#!/bin/sh\nexec '{PROGRAM}' \"$@\"\n"));
    let Installed { mut app, folder, program, github } =
        install(move |asked| match (asked.headers["host"].as_str(), asked.path.as_str()) {
            ("api.github.com", "/repos/voc0der/ytdl-material/releases/latest") => {
                Some(json(200, &json!({"tag_name": "v99.0.0"})))
            }
            ("github.com", RELEASE) => Some((302, Some(("Location", "https://objects.example/1".into())), vec![])),
            ("objects.example", "/1") => Some((200, None, zip.clone())),
            _ => None,
        });
    assert_eq!(app.get("/").expect(200).text(), PAGE);
    assert!(!app.root.has("restart_general.json"));
    app.get("/api/updaterStatus").expect(404);
    let pid = app.pid();

    app.started_again(|app| {
        app.post("/api/updateServer").json(json!({})).expect(200);
    });

    let status = app.get("/api/updaterStatus").ok();
    assert_eq!(status["updating"], false);
    assert!(text(&status["details"]).starts_with("Update complete! You are now on v"), "{status}");
    assert_eq!(app.get("/").expect(200).text(), NEW_PAGE);
    assert_eq!(app.pid(), pid);
    assert!(fs::read(&program).unwrap().starts_with(b"#!/bin/sh"));
    assert_eq!(folder.list(""), ["bin", "public", "version.json"]);
    assert_eq!(folder.list("bin"), ["server"]);
    // What it keeps is not part of a release, and was backed up.
    assert_eq!(app.root.read("appdata/kept.txt"), "kept");
    assert_ne!(app.root.read("appdata/default.json"), "{}");
    let [backup] = &app.root.list("appdata/backups")[..] else { panic!("Not one backup") };
    let backup = fs::File::open(app.root.at(&format!("appdata/backups/{backup}"))).unwrap();
    let mut backup = zip::ZipArchive::new(backup).unwrap();
    assert!(backup.by_name("appdata/kept.txt").is_ok() && backup.by_name("appdata/default.json").is_ok());
    assert!(github.asked().iter().all(|asked| !asked.headers.contains_key("referer")));

    // It is done once.
    app.started_again(|app| {
        app.post("/api/restartServer").json(json!({})).expect(200);
    });
    app.get("/api/updaterStatus").expect(404);
}

#[test]
fn one_update_is_made_at_a_time() {
    let turn = Arc::new(Mutex::new(()));
    let kept = turn.clone();
    let installed = install(move |_| kept.lock().map(|_| None).unwrap());
    let held = turn.lock().unwrap();
    installed.update(json!({}));
    installed.app.wait("the release is asked for", || !installed.github.asked().is_empty());
    installed.update(json!({}));
    installed.app.logged("An update is under way already.");
    drop(held);
    installed.fails(json!({"tag": "v96.0.0"}), "404");
}

#[test]
fn an_update_that_cannot_be_used_changes_nothing() {
    let broken = release("#!/bin/sh\necho 'made for another computer' >&2\nexit 1\n");
    let installed = install(move |asked| match asked.path.as_str() {
        "/repos/voc0der/ytdl-material/releases/latest" => Some(json(200, &json!({"tag_name": "v0.0.1"}))),
        RELEASE => Some((200, None, broken.clone())),
        path if path.contains("/v98.0.0/") => Some((200, None, b"no zip".to_vec())),
        path if path.contains("/v97.0.0/") => {
            Some((200, None, ZipWriter::new(Cursor::new(vec![])).finish().unwrap().into_inner()))
        }
        _ => None,
    });
    installed.fails(json!({}), "no update is available");
    installed.fails(json!({"tag": "v99.0.0"}), "made for another computer");
    installed.fails(json!({"tag": "v98.0.0"}), "the zip cannot be read");
    installed.fails(json!({"tag": "v97.0.0"}), "which this server needs");
    installed.fails(json!({"tag": "v96.0.0"}), "404");
    let asked = installed.github.asked().len();
    installed.fails(json!({"tag": "../../elsewhere"}), "is not the tag of a release");
    assert_eq!(installed.github.asked().len(), asked);
}

#[test]
fn yt_dlp_is_fetched_and_kept_up_to_date() {
    let authority = Authority::new();
    let latest = Arc::new(Mutex::new("2026.12.20"));
    let version = latest.clone();
    let github = Service::secure(&authority, &HOSTS, move |asked| {
        let version = *version.lock().unwrap();
        match (asked.headers["host"].as_str(), asked.path.as_str()) {
            (_, path) if version.is_empty() || !path.contains("/yt-dlp/yt-dlp") => (503, None, vec![]),
            ("api.github.com", _) => json(200, &json!({"tag_name": version})),
            (_, path) => (200, None, format!("#!/bin/sh\n# {path}\necho {version}\n").into()),
        }
    });
    let start = |root: Folder, channel: &str| {
        let certificate = root.write("authority.pem", &authority.pem);
        let (proxy, certificate) = (github.proxy(), certificate.to_str().unwrap().to_owned());
        let env = [
            ("HTTPS_PROXY", proxy.as_str()),
            ("NODE_EXTRA_CA_CERTS", &certificate),
            ("ytdl_ytdlp_update_channel", channel),
        ];
        App::start_in(root, &env).unwrap_or_else(|error| panic!("{error}"))
    };
    let binary = "appdata/bin/yt-dlp";
    let has = |app: &App, line: &str| {
        app.wait(line, || app.root.has(binary) && app.root.read(binary).contains(line));
        let mode = fs::metadata(app.root.at(binary)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode & 0o722, 0o700, "{mode:o}");
        app.wait("its version is noted", || app.root.read("appdata/youtube-dl.json").contains(*latest.lock().unwrap()));
        assert_eq!(app.root.list("appdata/bin"), ["yt-dlp"]);
    };

    let root = Folder::new();
    root.write("appdata/default.json", fs::read(Path::new(HERE).join("appdata/default.json")).unwrap());
    let app = start(root, "");
    has(&app, "# /yt-dlp/yt-dlp/releases/latest/download/yt-dlp\necho 2026.12.20");
    let (_, root) = app.stop();

    // A newer one takes its place. Anybody could change the one there was, as before 1.4.3.
    *latest.lock().unwrap() = "2026.12.27";
    fs::set_permissions(root.at(binary), fs::Permissions::from_mode(0o777)).unwrap();
    let app = start(root, "stable");
    has(&app, "echo 2026.12.27");
    let (_, root) = app.stop();

    *latest.lock().unwrap() = "2026.12.28.1";
    let app = start(root, "Nightly");
    has(&app, "# /yt-dlp/yt-dlp-nightly-builds/releases/latest/download/yt-dlp\necho 2026.12.28.1");
    let (_, root) = app.stop();

    // Neither a channel there is none of nor a GitHub that is down takes it away.
    *latest.lock().unwrap() = "2026.12.29";
    let asked = github.asked().len();
    let app = start(root, "newest");
    app.logged("unknown update channel 'newest'");
    assert_eq!(github.asked().len(), asked);
    let (_, root) = app.stop();
    *latest.lock().unwrap() = "";
    let app = start(root, "stable");
    app.logged("Failed to check yt-dlp version for an update");
    assert!(app.root.read(binary).contains("echo 2026.12.28.1"));
}

#[test]
fn yt_dlp_is_fetched_when_a_download_needs_it() {
    let authority = Authority::new();
    // Nothing is answered for as long as this is locked.
    let is_up = Arc::new(Mutex::new(false));
    let up = is_up.clone();
    let github =
        Service::secure(&authority, &HOSTS, move |asked| match (*up.lock().unwrap(), asked.headers["host"].as_str()) {
            (false, _) => (503, None, vec![]),
            (true, "api.github.com") => json(200, &json!({"tag_name": "2026.12.20"})),
            (true, _) => (200, None, b"#!/bin/sh\nexec sleep 60\n".to_vec()),
        });
    let proxy = github.proxy();
    let start = |env: &[(&str, &str)]| {
        let env = [&[("HTTPS_PROXY", proxy.as_str()), ("NODE_EXTRA_CA_CERTS", "appdata/authority.pem")], env].concat();
        App::prepared(&env, |root| {
            root.write("appdata/authority.pem", &authority.pem);
            root.write_json("appdata/youtube-dl.json", &json!({"yt-dlp": "2026.01.01"}));
        })
    };
    start(&[("ytdl_default_downloader", "other")]).logged("Unsupported downloader fork: other");

    let app = start(&[("ytdl_logger_level", "debug")]);
    app.logged("Could not update yt-dlp: could not fetch version");
    let (mut answer, before) = (is_up.lock().unwrap(), github.asked().len());
    *answer = true;
    let download =
        app.post("/api/downloadFile").json(json!({"url": crate::site::watch("one")})).ok()["download"].take();
    app.wait("yt-dlp is asked for", || github.asked().len() > before);
    // Another one finds it there once it has waited for it.
    app.post("/api/downloadFile").json(json!({"url": crate::site::watch("two")})).ok();
    let uid = json!({"download_uid": download["uid"]});
    let post =
        |route: &str, body: serde_json::Value| app.post(&format!("/api/{route}")).json(body).ok()["success"].take();
    std::thread::scope(|scope| {
        // The task waits for that, and its schedule for the task.
        scope.spawn(|| post("runTask", json!({"task_key": "youtubedl_update_check"})));
        app.wait("the task runs", || app.task("youtubedl_update_check")["running"] == true);
        let soon = json!({"type": "timestamp", "data": {"timestamp": chrono::Utc::now().timestamp_millis() + 100}});
        assert_eq!(
            post("updateTaskSchedule", json!({"task_key": "youtubedl_update_check", "new_schedule": soon})),
            true
        );
        app.logged("Skipping running task youtubedl_update_check as it is already in progress.");
        // Nobody waits for the download any more once yt-dlp is there.
        assert_eq!(post("cancelDownload", uid.clone()), true);
        drop(answer);
    });
    app.logged("yt-dlp args:");
    app.wait("the task ends", || app.task("youtubedl_update_check")["running"] == false);
    assert_eq!(app.task("youtubedl_update_check")["error"], serde_json::Value::Null);
    assert_eq!(app.root.read_json("appdata/youtube-dl.json")["yt-dlp"]["version"], "2026.12.20");
    let cancelled = app.post("/api/download").json(uid).ok()["download"].take();
    assert_eq!((&cancelled["cancelled"], &cancelled["running"]), (&json!(true), &json!(false)), "{cancelled}");

    // One that comes as the server stops is not run any more.
    *is_up.lock().unwrap() = false;
    let mut app = start(&[]);
    app.logged("Could not update yt-dlp: could not fetch version");
    let (mut answer, before) = (is_up.lock().unwrap(), github.asked().len());
    *answer = true;
    let request = json!({"url": crate::site::watch("one")}).to_string();
    let mut asking = app.connect();
    let head = "POST /api/getFileFormats HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n";
    write!(asking, "{head}Content-Length: {}\r\n\r\n{request}", request.len()).unwrap();
    app.wait("yt-dlp is asked for", || github.asked().len() > before);
    // SAFETY: the server has not been waited for, so the id is still its own.
    unsafe { libc::kill(app.pid(), libc::SIGTERM) };
    app.logged("Stopping.");
    std::thread::sleep(std::time::Duration::from_millis(200));
    drop(answer);
    assert!(app.ended().success());
    assert!(app.output().contains("The server is stopping."), "{}", app.output());
}
