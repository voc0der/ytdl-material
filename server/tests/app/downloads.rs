//! Downloads from the link to the library.

use crate::harness::{App, Folder, each, list, text};
use crate::repairs::{is_even, sound, squeezed};
use crate::site::{self, playlist, watch};
use serde_json::{Value, json};
use std::process::Command;
use std::thread::sleep;
use std::time::Duration;

const QUEUE_ONLY: (&str, &str) = ("ytdl_max_concurrent_downloads", "0");

pub struct Server(pub App);

impl Server {
    pub fn start(env: &[(&str, &str)]) -> Self {
        Self::with(env, json!({}))
    }

    /// Starts with records in the database.
    pub fn with(env: &[(&str, &str)], database: Value) -> Self {
        Self(App::prepared(env, |root| {
            site::install(root);
            root.write_json("appdata/local_db.json", &database);
        }))
    }

    pub fn site(&self, videos: Value, playlists: Value) {
        site::set(&self.0.root, videos, playlists);
    }

    pub fn videos(&self, videos: Value) {
        self.site(videos, json!({}));
    }

    #[track_caller]
    pub fn post(&self, route: &str, body: Value) -> Value {
        self.0.post(&format!("/api/{route}")).json(body).ok()
    }

    /// Asks for a download, and gives its uid.
    #[track_caller]
    pub fn queue(&self, url: &str, options: Value) -> String {
        let mut request = json!({"url": url});
        crate::harness::merge(&mut request, options);
        text(&self.post("downloadFile", request)["download"]["uid"])
    }

    /// Presses a button of one download.
    #[track_caller]
    pub fn press(&self, button: &str, uid: &str) -> Value {
        self.post(button, json!({"download_uid": uid}))
    }

    /// A download as it is stored.
    pub fn download(&self, uid: &str) -> Value {
        let database = self.0.database();
        let found = list(&database["download_queue"]).iter().find(|download| download["uid"] == uid);
        found.cloned().unwrap_or_default()
    }

    /// Waits until something is so of a download, and gives it.
    pub fn until(&self, uid: &str, what: &str, so: impl Fn(&Value) -> bool) -> Value {
        let mut download = Value::Null;
        self.0.wait(&format!("{uid} is {what}"), || {
            download = self.press("download", uid)["download"].take();
            so(&download)
        });
        self.download(uid)
    }

    /// Waits until a download has ended, well or not.
    pub fn ended(&self, uid: &str) -> Value {
        self.until(uid, "finished", |download| download["finished"] == true)
    }

    /// Downloads something, which has to go well.
    #[track_caller]
    pub fn fetch(&self, url: &str, options: Value) -> Value {
        let download = self.ended(&self.queue(url, options));
        assert_eq!(download["error"], Value::Null, "{}", self.0.output());
        download
    }

    /// Waits until a download is being written.
    pub fn under_way(&self, uid: &str) -> Value {
        self.until(uid, "under way", |download| download["percent_complete"].as_str().is_some_and(|at| at != "0.00"))
    }

    pub fn file(&self, uid: &Value) -> Value {
        let database = self.0.database();
        list(&database["files"]).iter().find(|file| file["uid"] == *uid).cloned().unwrap_or_default()
    }
}

/// What ffprobe says of a file.
fn probe(path: &str) -> Value {
    let arguments = ["-v", "error", "-of", "json", "-show_format", "-show_streams", path];
    let output = Command::new("ffprobe").args(arguments).output().unwrap();
    serde_json::from_slice(&output.stdout).unwrap()
}

fn seconds(path: &str) -> f64 {
    text(&probe(path)["format"]["duration"]).parse().unwrap()
}

#[test]
fn a_video_goes_from_its_link_into_the_library() {
    let server = Server::start(&[("ytdl_generate_nfo_files", "true")]);
    let download = server.fetch(&watch("one"), json!({}));

    let uid = &download["file_uids"][0];
    assert_eq!(download["title"], "Video one");
    assert_eq!(download["container"], json!({"uid": uid}));
    assert_eq!(download["percent_complete"], 100);
    let file = server.file(uid);
    let path = server.0.root.at("video/Video one.mp4");
    assert_eq!(file["path"], path.to_str().unwrap());
    let known = ["title", "uploader", "url", "isAudio", "duration", "upload_date", "vcodec"].map(|name| &file[name]);
    let expected = [
        json!("Video one"),
        json!("Somebody"),
        json!(watch("one")),
        json!(false),
        json!(1),
        json!("2026-01-02"),
        json!("h264"),
    ];
    assert_eq!(known, expected.each_ref());
    assert_eq!(file["size"], path.metadata().unwrap().len());
    assert!(server.0.root.read("video/Video one.nfo").contains("<title>Video one</title>"));
    // It is listed, and is there to be played.
    let listed = server.0.get("/api/getMp4s").ok();
    assert_eq!(each(&listed["mp4s"], "uid"), [text(uid)]);
    let media = server.0.get("/api/stream").query("uid", &text(uid)).query("type", "video").expect(200);
    assert_eq!(media.body, std::fs::read(path).unwrap());

    // It was asked about first, which writes nothing.
    let [lookup, fetch] = site::calls(&server.0.root).try_into().unwrap();
    let has = |arguments: &[String], option: &str| arguments.iter().any(|argument| argument == option);
    assert!(has(&lookup, "--dump-json") && !has(&lookup, "--no-simulate") && !has(&lookup, "--write-info-json"));
    assert!(has(&fetch, "--no-simulate") && has(&fetch, "--write-info-json") && has(&fetch, "--newline"));
}

#[test]
fn a_song_is_tagged_and_kept_as_an_mp3() {
    let server = Server::start(&[]);
    let download = server.fetch(&watch("song"), json!({"type": "audio"}));
    let file = server.file(&download["file_uids"][0]);
    let path = text(&file["path"]);
    assert_eq!(path, server.0.root.at("audio/Video song.mp3").to_str().unwrap());
    assert_eq!((&file["isAudio"], &file["title"]), (&json!(true), &json!("Video song")));
    let tags = &probe(&path)["format"]["tags"];
    assert_eq!((&tags["title"], &tags["artist"]), (&json!("Video song"), &json!("Somebody")));
}

#[test]
fn a_clip_is_cut_and_goes_by_its_own_name() {
    let server = Server::start(&[("ytdl_warn_on_duplicate", "true")]);
    let clip = json!({"cropFileSettings": {"cropFileStart": 0, "cropFileEnd": 0.4}});
    let download = server.fetch(&watch("one"), clip.clone());
    let file = server.file(&download["file_uids"][0]);
    let path = text(&file["path"]);
    assert!(path.starts_with(server.0.root.at("video/Video one [").to_str().unwrap()), "{path}");
    assert!(seconds(&path) < 0.6, "{}", seconds(&path));
    assert!(text(&file["title"]).starts_with("Video one ["));
    assert_eq!(file["duration"], 0.4);

    // The whole video is another one, and the same clip is not.
    let whole = server.fetch(&watch("one"), json!({}));
    assert_eq!(server.file(&whole["file_uids"][0])["path"], server.0.root.at("video/Video one.mp4").to_str().unwrap());
    let again = server.fetch(&watch("one"), clip);
    assert_eq!((&again["duplicate_skip_only"], &again["file_uids"]), (&json!(true), &download["file_uids"]));
}

#[test]
fn what_the_archive_has_is_not_downloaded_again() {
    let server = Server::start(&[("ytdl_use_youtubedl_archive", "true")]);
    server.fetch(&watch("one"), json!({}));
    let archived = &server.0.database()["archives"][0];
    let known = ["extractor", "id", "type", "title"].map(|name| text(&archived[name]));
    assert_eq!(known, ["generic", "one", "video", "Video one"]);

    let refused = server.ended(&server.queue(&watch("one"), json!({})));
    assert_eq!(refused["error_type"], "exists_in_archive");
    // As audio it is another one, and the list can be told to be ignored. The first file stays.
    server.fetch(&watch("one"), json!({"type": "audio"}));
    let again = server.fetch(&watch("one"), json!({"ignoreArchive": true}));
    let name = format!("Video one [duplicate-{}].mp4", &text(&again["uid"])[..8]);
    assert_eq!(server.file(&again["file_uids"][0])["path"], server.0.root.at("video").join(name).to_str().unwrap());
    assert!(server.0.root.has("video/Video one.mp4"));
}

#[test]
fn a_duplicate_can_be_replaced_or_kept_beside_the_first() {
    let server = Server::start(&[("ytdl_warn_on_duplicate", "true")]);
    let first = server.fetch(&watch("one"), json!({}));
    let uid = &first["file_uids"][0];
    let old = text(&server.file(uid)["path"]);

    let retry = |action: &str| {
        let skipped = server.fetch(&watch("one"), json!({}));
        assert_eq!((&skipped["duplicate_skip_only"], &skipped["file_uids"][0]), (&json!(true), uid));
        let retried = server.post("retryDuplicateDownload", json!({"download_uid": skipped["uid"], "action": action}));
        server.ended(&text(&retried["download"]["uid"]))
    };
    // The record stays with everything that names it, and is of the new file.
    let replaced = retry("overwrite");
    assert_eq!(replaced["error"], Value::Null, "{}", server.0.output());
    assert_eq!(replaced["file_uids"], json!([uid]));
    let new = text(&server.file(uid)["path"]);
    assert_ne!(new, old);
    assert!(std::fs::exists(&new).unwrap() && !std::fs::exists(&old).unwrap());

    // One that cannot be had leaves the file as it is.
    server.videos(json!({"one": {"download_error": "HTTP Error 403: Forbidden"}}));
    assert_eq!(retry("overwrite")["error_type"], "replacement_failed");
    assert_eq!(server.file(uid)["path"], new.as_str());
    assert!(std::fs::exists(&new).unwrap());

    server.videos(json!({}));
    let copy = retry("copy");
    assert_ne!(copy["file_uids"][0], *uid);
    assert!(std::fs::exists(text(&server.file(&copy["file_uids"][0])["path"])).unwrap());
    assert!(std::fs::exists(&new).unwrap());
}

#[test]
fn one_that_fails_says_why_and_can_be_started_again() {
    let server = Server::start(&[]);
    server.videos(json!({
        "gone": {"lookup_error": "This video has been removed"},
        "members": {"lookup_error": "Join this channel to get access to members-only content"},
        "refused": {"download_error": "HTTP Error 403: Forbidden"},
    }));
    let failed = |id: &str| server.ended(&server.queue(&watch(id), json!({})));
    let kinds = ["gone", "members", "refused"].map(|id| {
        let download = failed(id);
        assert_eq!(download["file_uids"], Value::Null);
        (text(&download["error_type"]), text(&download["error"]))
    });
    let expected = [
        ("info_retrieve_failed", "This video has been removed"),
        ("join_only", "members-only"),
        ("unknown_error", "HTTP Error 403"),
    ];
    for ((kind, error), (expected, said)) in kinds.iter().zip(expected) {
        assert_eq!(kind, expected);
        assert!(error.contains(said), "{error}");
    }

    let refused = failed("refused");
    server.videos(json!({}));
    let again = server.press("restartDownload", &text(&refused["uid"]));
    let again = server.ended(&text(&again["new_download_uid"]));
    assert_eq!((&again["error"], list(&again["file_uids"]).len()), (&Value::Null, 1));
    // The new one took its place.
    assert_eq!(server.download(&text(&refused["uid"])), Value::Null);
}

#[test]
fn a_killed_runtime_is_tried_again_later() {
    let server = Server::start(&[]);
    server.videos(json!({"one": {"lookup_error": "[jsc] Error solving challenge requests using \"deno\" provider: Error running deno process (returncode: -9)"}}));
    let uid = server.queue(&watch("one"), json!({}));
    let waiting =
        server.until(&uid, "put off", |download| !download["retry_at"].is_null() || download["finished"] == true);
    assert_eq!((&waiting["finished"], &waiting["retry_count"]), (&json!(false), &json!(1)), "{waiting}");
    assert_eq!((&waiting["error"], &waiting["running"]), (&Value::Null, &json!(false)));
    let wait = waiting["retry_at"].as_i64().unwrap() - waiting["timestamp_start"].as_i64().unwrap();
    assert!((60_000..90_000).contains(&wait), "{wait}");
}

#[test]
fn one_under_way_can_be_paused_resumed_and_cancelled() {
    let server = Server::start(&[]);
    let held = json!({"one": {"held": true}});
    server.videos(held.clone());
    let uid = server.queue(&watch("one"), json!({}));
    server.under_way(&uid);
    assert_eq!(server.press("pauseDownload", &uid)["success"], true);
    let paused = server.download(&uid);
    assert_eq!(
        (&paused["paused"], &paused["running"], &paused["finished"]),
        (&json!(true), &json!(false), &json!(false))
    );
    let calls = site::calls(&server.0.root).len();

    // Its process is gone, so nothing is written now that the video is let go.
    server.videos(json!({}));
    sleep(Duration::from_millis(200));
    assert!(!server.0.root.has("video/Video one.mp4"));
    assert_eq!(server.press("resumeDownload", &uid)["success"], true);
    assert_eq!(server.ended(&uid)["error"], Value::Null);
    assert!(server.0.root.has("video/Video one.mp4"));
    // Only the step that it was in was done again.
    assert_eq!(site::calls(&server.0.root).len(), calls + 1);

    server.videos(json!({"two": {"held": true}}));
    let uid = server.queue(&watch("two"), json!({}));
    server.under_way(&uid);
    assert_eq!(server.press("cancelDownload", &uid)["success"], true);
    let cancelled = server.download(&uid);
    assert_eq!((&cancelled["error"], &cancelled["error_type"]), (&json!("Cancelled"), &json!("cancelled")));
    assert_eq!((&cancelled["finished"], &cancelled["cancelled"]), (&json!(true), &json!(true)));
    server.videos(json!({}));
    sleep(Duration::from_millis(200));
    assert!(!server.0.root.has("video/Video two.mp4"));
    assert_eq!(server.press("cancelDownload", &uid)["success"], false);
}

#[test]
fn no_more_download_at_once_than_the_settings_allow() {
    let server = Server::start(&[("ytdl_max_concurrent_downloads", "1")]);
    server.videos(json!({"one": {"held": true}}));
    let first = server.queue(&watch("one"), json!({}));
    let second = server.queue(&watch("two"), json!({}));
    server.under_way(&first);
    sleep(Duration::from_millis(200));
    let waiting = server.download(&second);
    assert_eq!((&waiting["running"], &waiting["step_index"]), (&json!(false), &json!(0)));
    server.videos(json!({}));
    assert_eq!(server.ended(&second)["error"], Value::Null);
    assert_eq!(server.ended(&first)["error"], Value::Null);
}

#[test]
fn one_under_way_as_the_server_stops_is_paused_when_it_starts_again() {
    let server = Server::start(&[]);
    server.videos(json!({"one": {"held": true}}));
    let uid = server.queue(&watch("one"), json!({}));
    server.under_way(&uid);
    let (status, root) = server.0.stop();
    assert!(status.success(), "{status}");
    let server = Server(App::start_in(root, &[]).unwrap());
    let paused = server.download(&uid);
    assert_eq!((&paused["paused"], &paused["running"]), (&json!(true), &json!(false)));
    server.videos(json!({}));
    server.press("resumeDownload", &uid);
    assert_eq!(server.ended(&uid)["error"], Value::Null);
}

#[test]
fn a_playlist_is_downloaded_in_parts_and_put_together_in_order() {
    let server = Server::start(&[("ytdl_playlist_chunk_size", "2"), ("ytdl_warn_on_duplicate", "true")]);
    // One of it is in the library already, one cannot be had, and the first is the last to end.
    let known = server.fetch(&watch("c"), json!({}));
    let mix = json!({"mix": ["a", "b", "c", "d", "e"]});
    server.site(json!({"a": {"held": true}, "d": {"lookup_error": "Private video"}}), mix.clone());
    let made = server.post("downloadFile", json!({"url": playlist("mix")}));
    let parts = each(&made["downloads"], "uid");
    assert!(parts.len() > 1, "{made}");
    assert!(text(&made["downloads"][0]["title"]).starts_with(&format!("mix [Chunk 1/{}: 1-", parts.len())));
    for part in &parts[1..] {
        server.ended(part);
    }
    assert_eq!(server.0.database()["playlists"], json!([]));
    server.site(json!({}), mix);
    parts.iter().for_each(|part| drop(server.ended(part)));

    server.0.wait("the playlist is there", || !list(&server.0.database()["playlists"]).is_empty());
    let database = server.0.database();
    let [playlist] = list(&database["playlists"]).as_slice() else { panic!("{}", database["playlists"]) };
    assert_eq!(playlist["name"], "mix");
    let titles: Vec<String> = list(&playlist["uids"]).iter().map(|uid| text(&server.file(uid)["title"])).collect();
    assert_eq!(titles, ["Video a", "Video b", "Video c", "Video e"]);
    assert_eq!(playlist["uids"][2], known["file_uids"][0]);
    // Each part leads there.
    let first = server.download(&parts[0]);
    assert_eq!(first["container"]["id"], playlist["id"]);
}

#[test]
fn a_short_playlist_is_one_download() {
    let server = Server::start(&[]);
    server.site(json!({}), json!({"pair": ["a", "b"]}));
    let options = json!({"additionalArgs": "--playlist-items,,1-2"});
    let download = server.fetch(&playlist("pair"), options);
    assert_eq!(download["title"], "pair");
    let items = list(&download["playlist_item_progress"]);
    assert_eq!(items.len(), 2);
    let made = &server.0.database()["playlists"][0];
    assert_eq!((&made["id"], &made["uids"]), (&download["container"]["id"], &download["file_uids"]));
}

#[test]
fn a_category_says_where_a_video_goes() {
    let rules = json!([{"preceding_operator": null, "comparator": "includes", "property": "title", "value": "song"}]);
    let songs = json!({"uid": "songs", "name": "Songs", "rules": rules, "custom_output": "Songs/%(title)s"});
    let server = Server::with(&[], json!({"categories": [songs]}));
    let song = server.fetch(&watch("song"), json!({}));
    let file = server.file(&song["file_uids"][0]);
    assert_eq!(file["path"], server.0.root.at("video/Songs/Video song.mp4").to_str().unwrap());
    assert_eq!(file["category"], json!({"uid": "songs", "name": "Songs"}));
    let other = server.fetch(&watch("other"), json!({}));
    let file = server.file(&other["file_uids"][0]);
    assert_eq!(file["path"], server.0.root.at("video/Video other.mp4").to_str().unwrap());
    assert!(file["category"].is_null());
}

#[test]
fn everyone_downloads_into_a_library_of_their_own() {
    let server = Server::start(&[("ytdl_multi_user_mode", "true"), ("ytdl_warn_on_duplicate", "true")]);
    let tokens = ["admin", "alice"].map(|name| server.0.join(name));
    for (name, token) in ["admin", "alice"].iter().zip(&tokens) {
        server.0.post("/api/downloadFile").jwt(token).json(json!({"url": watch("one")})).expect(200);
        let path = format!("users/{name}/video/Video one.mp4");
        server.0.wait(&path, || list(&server.0.get("/api/getMp4s").jwt(token).ok()["mp4s"]).len() == 1);
        assert!(server.0.root.has(&path));
        assert_eq!(server.0.get("/api/getMp4s").jwt(token).ok()["mp4s"][0]["user_uid"], *name);
    }
}

#[test]
fn nothing_starts_while_no_download_may() {
    let server = Server::start(&[QUEUE_ONLY]);
    let uid = server.queue(&watch("one"), json!({}));
    sleep(Duration::from_millis(200));
    assert_eq!(server.download(&uid)["step_index"], 0);
    assert!(site::calls(&server.0.root).is_empty());
}

/// The arguments a download of a video would get, without where it goes.
fn arguments(app: &App, options: Value) -> String {
    let mut request = json!({"url": "https://www.youtube.com/watch?v=aaaaaaaaaaa", "type": "video"});
    crate::harness::merge(&mut request, options);
    let made = app.post("/api/generateArgs").json(request).ok()["args"].take();
    let made: Vec<_> = list(&made).iter().map(text).collect();
    let output = made.iter().position(|argument| argument == "-o");
    output.map_or(made.clone(), |at| [&made[..at], &made[at + 2..]].concat()).join(" ")
}

#[test]
fn each_option_of_a_download_becomes_an_argument() {
    let app = App::with(&[("ytdl_use_sponsorblock_api", "true"), ("ytdl_download_rate_limit", "2M")]);
    let has = |options: Value, wanted: &str| {
        let made = arguments(&app, options.clone());
        assert!(made.contains(wanted), "{options}: {made}");
        made
    };
    let usual = has(json!({}), "-f bestvideo+bestaudio");
    assert!(usual.contains("--sponsorblock-remove sponsor") && usual.contains("-r 2M"), "{usual}");
    has(json!({"maxHeight": 720}), "-S res:720");
    has(json!({"selectedHeight": "720"}), "-f best[height=720]+bestaudio");
    let german = "-f best[height<=720][language=de]/bestvideo[height<=720]+bestaudio[language=de]/bestvideo[height<=720]\
                  +bestaudio/best[height<=720] -S lang:de,res:720";
    has(json!({"maxHeight": "720", "selectedAudioLanguage": " de "}), german);
    has(json!({"customQualityConfiguration": "22"}), "-f 22 --merge-output-format mp4");
    let audio = json!({"type": "audio", "maxBitrate": "192", "selectedAudioLanguage": "de"});
    has(audio, "-x --audio-format mp3");
    has(json!({"type": "audio", "selectedAudioLanguage": "de"}), "-f best[language=de]/bestaudio[language=de]");

    let subtitles = "--sub-langs en --sub-format srt/vtt/best --embed-subs";
    has(json!({"selectedSubtitleLanguage": "en"}), &format!("--write-subs {subtitles}"));
    let automatic = json!({"selectedSubtitleLanguage": "en", "selectedSubtitleType": "Automatic"});
    has(automatic, &format!("--write-auto-subs {subtitles}"));
    has(json!({"youtubeUsername": "me", "youtubePassword": "secret"}), "--username me --password secret");
    let unblocked = arguments(&app, json!({"disableSponsorBlock": true}));
    assert!(!unblocked.contains("sponsorblock"), "{unblocked}");

    // What is added takes the place of the usual, and what replaces all is all there is.
    let added = has(json!({"additionalArgs": "-r,,1M,,--sponsorblock-mark,,all"}), "-r 1M");
    assert!(!added.contains("2M") && !added.contains("--sponsorblock-remove"), "{added}");
    assert_eq!(arguments(&app, json!({"customArgs": "-f,,best"})), "-f best");
}

#[test]
fn the_settings_shape_every_download() {
    let own = App::prepared(
        &[
            ("ytdl_custom_args", "-o,,%(id)s,,--write-subs,,--sub-langs,,de"),
            ("ytdl_use_cookies", "true"),
            ("ytdl_include_thumbnail", "true"),
            ("ytdl_replace_invalid_filename_chars", "true"),
            ("ytdl_invalid_filename_chars", "?]?^"),
            ("ytdl_invalid_filename_replacement", "-"),
            ("ytdl_use_default_downloading_agent", "false"),
            ("ytdl_custom_downloading_agent", "aria2c"),
            ("ytdl_preferred_codec", "h264"),
        ],
        |root| {
            root.write("appdata/cookies.txt", "# Netscape HTTP Cookie File\n");
        },
    );
    let made = arguments(&own, json!({"selectedSubtitleLanguage": "en"}));
    for wanted in [
        "--external-downloader aria2c",
        "--cookies appdata/cookies.txt",
        "--write-thumbnail",
        "[?\\]\\^] -",
        "-S res,vcodec:h264",
        "--sub-langs en",
    ] {
        assert!(made.contains(wanted), "{wanted}: {made}");
    }
    assert!(!made.contains("--sub-langs de"), "{made}");
    // Without the file there is nothing to name.
    std::fs::remove_file(own.root.at("appdata/cookies.txt")).unwrap();
    assert!(!arguments(&own, json!({})).contains("--cookies"));
    own.logged("Cookies file could not be found.");

    // Only yt-dlp can do some of it, and it is used when it is needed.
    let old = [("ytdl_default_downloader", "youtube-dl"), ("ytdl_replace_invalid_filename_chars", "true")];
    let app = App::with(&old);
    let made = arguments(&app, json!({"maxHeight": "720"}));
    assert!(made.contains("--windows-filenames") && made.contains("-f best[height<=720]+bestaudio"), "{made}");
    let made = arguments(&app, json!({"selectedAudioLanguage": "de"}));
    assert!(made.contains("--replace-in-metadata"), "{made}");
}

#[test]
fn a_hook_is_told_of_every_new_file() {
    let folder = Folder::new();
    let hook = |name: &str, script: &str| folder.write_program(&format!("hooks/download-finished.d/{name}"), script);
    let tell = "env | grep -E '^YTDL_(EVENT|FILE|USER|SUBSCRIPTION|DOWNLOAD)' | sort > told; echo; echo noted";
    hook("10-tell", &format!("#!/bin/sh\n{tell}\n"));
    hook("20-broken", "#!/bin/sh\necho 'no luck' >&2\nexit 3\n");
    hook("30-lost", "#!/not/there\n");
    hook("40-last", "#!/bin/sh\nmv told \"told-$YTDL_FILE_TYPE\"\n");
    let server = Server::start(&[("YTDL_APP_DIR", folder.at("").to_str().unwrap())]);
    let root = &server.0.root;
    for (kind, name) in [("video", "one.mp4"), ("audio", "one.mp3")] {
        let download = server.fetch(&watch("one"), json!({"type": kind}));
        server.0.wait("the hooks ran", || root.has(&format!("told-{kind}")));
        let told = [
            format!("YTDL_DOWNLOAD_UID={}", text(&download["uid"])),
            "YTDL_EVENT=download-finished".into(),
            format!("YTDL_FILE_PATH={}", root.at(&format!("{kind}/Video {name}")).display()),
            "YTDL_FILE_TITLE=Video one".into(),
            format!("YTDL_FILE_TYPE={kind}"),
            format!("YTDL_FILE_UID={}", text(&download["file_uids"][0])),
            format!("YTDL_FILE_URL={}", watch("one")),
            "YTDL_SUBSCRIPTION_ID=".into(),
            "YTDL_USER_UID=".into(),
        ];
        assert_eq!(root.read(&format!("told-{kind}")).lines().collect::<Vec<_>>(), told);
    }
    for said in ["10-tell] noted", "20-broken] no luck", "20-broken] failed with exit status: 3", "30-lost] could not"]
    {
        server.0.logged(said);
    }
}

/// Stands in for the program that downloads the chat of a stream, and knows that of stream 12.
const CHAT_PROGRAM: &str = r#"#!/bin/sh
[ "$1 $2 $4" = "chatdownload -u -o" ] || exit 2
[ "$3" = 12 ] || { echo "There is no stream $3" >&2; exit 1; }
echo '{"comments": [{"content_offset_seconds": 61, "commenter": {"name": "somebody"}, "message": {"body": "Hi"}}]}' > "$5"
"#;

#[test]
fn the_chat_of_a_stream_is_kept_with_it() {
    let programs = Folder::new();
    programs.write_program("TwitchDownloaderCLI", CHAT_PROGRAM);
    let path = format!("{}:{}", programs.at("").display(), std::env::var("PATH").unwrap());
    let server = Server::start(&[("PATH", &path), ("ytdl_twitch_auto_download_chat", "true")]);
    let chat = json!([{"timestamp": 61, "timestamp_str": "00:01:01", "name": "somebody", "message": "Hi"}]);
    let kept = |name: &str| format!("video/Video {name}.twitch_chat.json");

    server.fetch("https://www.twitch.tv/videos/12", json!({}));
    server.0.wait("the chat is there", || server.0.root.has(&kept("12")));
    let read = |id: &str| server.post("getFullTwitchChat", json!({"id": id, "type": "video"}))["chat"].take();
    server.0.wait("it is whole", || server.0.root.read(&kept("12")).ends_with('\n'));
    assert_eq!((read("Video 12"), read("Video 13")), (chat.clone(), Value::Null));

    // That of a stream which was downloaded before can be asked for.
    let ask = |id: &str, stream: &str| {
        let body = json!({"id": id, "type": "video", "vodId": stream});
        server.post("downloadTwitchChatByVODID", body)["chat"].take()
    };
    assert_eq!((ask("Video 13", "13"), server.0.root.has(&kept("13"))), (Value::Null, false));
    server.0.logged("There is no stream 13");
    assert_eq!(ask("Video 13", "--help"), Value::Null);
    assert_eq!(ask("Video 13", "12"), chat);
    assert_eq!(read("Video 13"), chat);
    // What is kept is not asked for again.
    programs.write_program("TwitchDownloaderCLI", "#!/bin/sh\nexit 1\n");
    assert_eq!(ask("Video 13", "12"), chat);
    std::fs::remove_file(programs.at("TwitchDownloaderCLI")).unwrap();
    assert_eq!(ask("Video 14", "12"), Value::Null);
    server.0.logged("TwitchDownloaderCLI does not exist.");
    assert!(!server.0.root.list("appdata").iter().any(|name| name.starts_with("twitch-chat")));

    // A download is none the worse for what goes wrong with its chat.
    let program = programs.write_program("TwitchDownloaderCLI", "#!/bin/sh\necho 'It is gone' >&2\nexit 1\n");
    server.fetch("https://www.twitch.tv/videos/15", json!({}));
    server.0.logged("It is gone");
    std::fs::set_permissions(program, std::os::unix::fs::PermissionsExt::from_mode(0o600)).unwrap();
    server.fetch("https://www.twitch.tv/videos/16", json!({}));
    server.0.logged("Could not download the Twitch chat of VOD 16: TwitchDownloaderCLI could not be started");
    std::fs::create_dir(server.0.root.at(&kept("17"))).unwrap();
    server.0.post("/api/getFullTwitchChat").json(json!({"id": "Video 17", "type": "video"})).expect(500);
}

#[test]
fn comments_are_retrieved_after_a_download() {
    let server = Server::start(&[("ytdl_enable_comments", "true"), ("ytdl_auto_retrieve_comments", "true")]);
    let comments = json!([{"id": "a", "parent": "root", "text": "First", "author": "@somebody"}]);
    server.videos(json!({"aaaaaaaaaaa": {"comments": comments}}));
    let elsewhere = server.fetch(&watch("one"), json!({}));
    let download = server.fetch("https://www.youtube.com/watch?v=aaaaaaaaaaa", json!({}));
    let of = |download: &Value| server.post("getComments", json!({"uid": download["file_uids"][0]}));
    server.0.wait("they are there", || !list(&of(&download)["comments"]).is_empty());
    assert_eq!(each(&of(&download)["comments"], "text"), ["First"]);
    assert_eq!(of(&elsewhere)["supported"], false);
    let asked = site::calls(&server.0.root);
    assert_eq!(asked.iter().filter(|call| call.contains(&"--write-comments".into())).count(), 1);
}

#[test]
fn the_sound_is_put_right_where_a_part_was_cut_out() {
    let server = Server::start(&[]);
    let source = server.0.root.at("squeezed.mp4");
    squeezed(&source);
    server.videos(json!({"one": {"file": source}, "two": {"file": source}}));
    let sound_of = |name: &str| sound(&server.0.root.at(&format!("video/Video {name}.mp4")));

    server.fetch(&watch("one"), json!({"additionalArgs": "--sponsorblock-remove,,sponsor"}));
    let (before, after) = (sound(&source), sound_of("one"));
    assert!(is_even(&after) && after.len() == before.len() - 10, "{before:?}\n{after:?}");
    server.fetch(&watch("two"), json!({}));
    assert_eq!(sound_of("two"), before);
}
