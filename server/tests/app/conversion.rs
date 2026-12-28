//! The task that converts the library to the codec the settings prefer.

use crate::harness::{App, Folder, Sample, each, list, text};
use crate::site::{self, watch};
use serde_json::{Value, json};
use std::fs;
use std::process::Command;

const TASK: &str = "codec_discovery";

/// Makes a video of a second with ffmpeg, with sound unless it is told otherwise.
fn film(root: &Folder, name: &str, arguments: &[&str]) -> String {
    let path = root.write(name, "").to_str().unwrap().to_owned();
    let made = Command::new("ffmpeg")
        .args(["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=duration=1:size=320x180:rate=10"])
        .args(["-f", "lavfi", "-i", "sine=duration=1", "-pix_fmt", "yuv420p"])
        .args(arguments)
        .arg(&path)
        .status();
    assert!(made.unwrap().success(), "{name}");
    path
}

/// The codecs of a file, its video's first, and its tags.
fn probe(path: &str) -> (Vec<String>, Value) {
    let arguments = ["-v", "error", "-of", "json", "-show_format", "-show_streams", path];
    let output = Command::new("ffprobe").args(arguments).output().unwrap();
    let found: Value = serde_json::from_slice(&output.stdout).unwrap();
    (each(&found["streams"], "codec_name"), found["format"]["tags"].clone())
}

struct Library(App);

impl Library {
    /// Starts with what `prepare` puts in the folders, and imports it.
    fn start(codec: &str, prepare: impl FnOnce(&Folder)) -> Self {
        let app = App::prepared(&[("ytdl_preferred_codec", codec)], |root| {
            site::install(root);
            prepare(root);
        });
        app.post("/api/runTask").json(json!({"task_key": "missing_db_records"})).expect(200);
        Self(app)
    }

    fn set(&self, options: Value) {
        self.0.post("/api/updateTaskOptions").json(json!({"task_key": TASK, "new_options": options})).expect(200);
    }

    /// Runs the task and waits for its end. Gives what it failed with, and its line in the log.
    fn convert(&self) -> (Value, String) {
        let before = self.0.output().len();
        assert_eq!(self.0.post("/api/runTask").json(json!({"task_key": TASK})).ok()["success"], true);
        let mut error = Value::Null;
        self.0.wait("the run is over", || {
            let mut task = self.0.post("/api/getTask").json(json!({"task_key": TASK})).ok()["task"].take();
            error = task["error"].take();
            task["running"] == false && !task["last_ran"].is_null()
        });
        let mut summary = String::new();
        self.0.wait("its line is in the log", || {
            let output = self.0.output();
            let mut lines = output[before..].split_inclusive('\n').filter_map(|line| line.strip_suffix('\n'));
            let said = lines.find_map(|line| line.split_once("INFO: Codec discovery recorded "));
            said.inspect(|(_, said)| summary = said.to_string()).is_some()
        });
        (error, summary)
    }

    fn file(&self, title: &str) -> Value {
        let database = self.0.database();
        let file = list(&database["files"]).iter().find(|file| file["title"] == title).cloned();
        file.unwrap_or_else(|| panic!("no {title}: {}", database["files"]))
    }

    /// Nothing of a conversion is left behind.
    fn is_clean(&self) {
        assert!(!self.0.root.has("appdata/codec-work/job.json") && !self.0.root.has("appdata/codec-work/download"));
        let parts: Vec<_> =
            self.0.root.list("video").into_iter().filter(|name| name.ends_with(".codec-part")).collect();
        assert!(parts.is_empty(), "{parts:?}");
    }
}

fn info(title: &str, url: &str) -> Value {
    json!({"id": title, "title": title, "webpage_url": url, "extractor": "generic", "duration": 1})
}

#[test]
fn a_video_is_encoded_in_its_place_when_it_cannot_be_downloaded_in_the_codec() {
    let library = Library::start("h265", |root| {
        site::set(root, json!({"gone": {"lookup_error": "This video has been removed"}}), json!({}));
        let tags = ["-c:v", "libx264", "-c:a", "aac", "-metadata", "title=Its own title"];
        film(root, "video/clip.mp4", &tags);
        root.write_json("video/clip.info.json", &info("clip", &watch("gone")));
        root.add_sample("video", Sample::Video, "local", info("local", ""));
    });
    let before = library.file("clip");
    let (error, summary) = library.convert();
    assert_eq!(error, Value::Null);
    assert!(summary.ends_with("converted 2 to HEVC (0 downloaded again, 2 transcoded)."), "{summary}");

    let file = library.file("clip");
    let path = text(&file["path"]);
    assert_eq!((&file["uid"], &file["path"]), (&before["uid"], &before["path"]));
    assert_eq!((&file["vcodec"], &file["acodec"], &file["height"]), (&json!("hevc"), &json!("aac"), &json!(180)));
    assert_eq!(file["size"], fs::metadata(&path).unwrap().len());
    let (codecs, tags) = probe(&path);
    assert_eq!((codecs, &tags["title"]), (vec!["hevc".into(), "aac".into()], &json!("Its own title")));
    library.is_clean();

    // There is nothing to do the next time.
    let (_, summary) = library.convert();
    assert!(summary.starts_with("the codecs of 0 files, converted 0 to HEVC"), "{summary}");
}

#[test]
fn a_video_is_downloaded_again_when_its_source_has_the_codec() {
    let formats = |codec: &str| {
        json!([
            {"format_id": "low", "vcodec": codec, "acodec": "none", "height": 90},
            {"format_id": "right", "vcodec": codec, "acodec": "none", "height": 180},
            {"format_id": "large", "vcodec": codec, "acodec": "none", "height": 1080},
            {"format_id": "old", "vcodec": "avc1.4d401e", "acodec": "none", "height": 180},
            {"format_id": "sound", "vcodec": "none", "acodec": "mp4a.40.2"},
        ])
    };
    let library = Library::start("av1", |root| {
        for name in ["there", "wrong", "cut", "older"] {
            film(root, &format!("video/{name}.mp4"), &["-c:v", "libx264", "-c:a", "aac"]);
            root.write_json(&format!("video/{name}.info.json"), &info(name, &watch(name)));
        }
        let av1 = film(root, "source/av1.mkv", &["-c:v", "libsvtav1", "-preset", "12", "-c:a", "aac"]);
        let h264 = film(root, "source/h264.mp4", &["-c:v", "libx264", "-c:a", "aac"]);
        let videos = json!({
            // It comes in another container than the file is in.
            "there": {"info": {"formats": formats("av01.0.05M.08")}, "file": av1},
            // It is not what it was said to be.
            "wrong": {"info": {"formats": formats("av01.0.05M.08")}, "file": h264},
            // Something was cut out of the file, which a download would bring back.
            "cut": {"info": {"formats": formats("av01.0.05M.08"), "duration": 60}, "file": av1},
            "older": {"info": {"formats": formats("vp09.00.10.08")}, "file": av1},
        });
        site::set(root, videos, json!({}));
    });
    let (error, summary) = library.convert();
    assert_eq!(error, Value::Null, "{}", library.0.output());
    assert!(summary.ends_with("converted 4 to AV1 (1 downloaded again, 3 transcoded)."), "{summary}");
    for name in ["there", "wrong", "cut", "older"] {
        let path = library.0.root.at(&format!("video/{name}.mp4"));
        assert_eq!(library.file(name)["vcodec"], "av1", "{name}");
        assert_eq!(probe(path.to_str().unwrap()).0, ["av1", "aac"], "{name}");
    }
    library.is_clean();

    let calls = site::calls(&library.0.root);
    let is_download = |call: &&Vec<String>| !call.contains(&"--dump-json".into());
    let downloads: Vec<_> = calls.iter().filter(is_download).collect();
    // The lowest that is as tall as the file, with the best sound there is.
    assert_eq!(downloads.len(), 2);
    let selector = |call: &[String]| call[call.iter().position(|argument| argument == "-f").unwrap() + 1].clone();
    assert!(downloads.iter().all(|call| selector(call) == "right+bestaudio"), "{downloads:?}");
}

#[test]
fn a_video_moves_when_its_container_cannot_hold_the_codec() {
    let library = Library::start("h264", |root| {
        for name in ["free", "taken"] {
            film(root, &format!("video/{name}.webm"), &["-c:v", "libvpx-vp9", "-cpu-used", "8", "-c:a", "libopus"]);
        }
        film(root, "video/taken.mp4", &["-c:v", "libx264", "-c:a", "aac"]);
        let record = |name: &str, extension: &str, codec: &str| {
            json!({"uid": format!("{name}{extension}"), "id": name, "title": format!("{name}{extension}"), "url": "",
                "path": root.at(&format!("video/{name}{extension}")), "isAudio": false, "vcodec": codec})
        };
        let files = [record("free", ".webm", "vp9"), record("taken", ".webm", "vp9"), record("taken", ".mp4", "h264")];
        root.write_json("appdata/local_db.json", &json!({"files": files}));
    });
    let (error, summary) = library.convert();
    assert_eq!(error, Value::Null, "{}", library.0.output());
    assert!(summary.contains("converted 1 to H.264 (0 downloaded again, 1 transcoded), 1 skipped"), "{summary}");
    let moved = library.0.root.at("video/free.mp4");
    let file = library.file("free.webm");
    assert_eq!((&file["path"], &file["vcodec"]), (&json!(moved), &json!("h264")));
    assert_eq!(probe(moved.to_str().unwrap()).0, ["h264", "opus"]);
    assert_eq!(library.0.root.list("video"), ["free.mp4", "taken.mp4", "taken.webm"]);

    // It is not put in the place of another file.
    let left = library.file("taken.webm");
    assert_eq!(left["vcodec"], "vp9");
    assert!(text(&left["codec_conversion_error"]["reason"]).contains("'taken.mp4' already exists"), "{left}");
    library.is_clean();
}

#[test]
fn a_run_does_no_more_than_its_options_say() {
    let library = Library::start("h265", |root| {
        for name in ["one", "two"] {
            root.add_sample("video", Sample::Video, name, info(name, ""));
        }
    });
    library.set(json!({"convert_to_preferred": false, "max_conversions": 0}));
    let (_, summary) = library.convert();
    assert!(summary.contains("converted 0 to HEVC"), "{summary}");
    library.set(json!({"convert_to_preferred": true, "max_conversions": 1}));
    let (_, summary) = library.convert();
    assert!(summary.contains("converted 1 to HEVC") && summary.ends_with("1 left for the next run."), "{summary}");
    let mut codecs = ["one", "two"].map(|name| text(&library.file(name)["vcodec"]));
    codecs.sort();
    assert_eq!(codecs, ["h264", "hevc"]);
}

#[test]
fn hdr_and_what_is_no_video_are_left_alone() {
    let library = Library::start("h264", |root| {
        let hdr = "setparams=color_trc=smpte2084:color_primaries=bt2020:colorspace=bt2020nc";
        film(root, "video/hdr.mp4", &["-vf", hdr, "-c:v", "libx265", "-x265-params", "log-level=error"]);
        root.write("video/broken.mp4", "not a video");
        for name in ["hdr", "broken"] {
            root.write_json(&format!("video/{name}.info.json"), &info(name, ""));
        }
        film(root, "video/sdr.mp4", &["-c:v", "libx265", "-x265-params", "log-level=error"]);
        root.write_json("video/sdr.info.json", &info("sdr", ""));
    });
    let (_, summary) = library.convert();
    assert!(summary.contains("1 could not be read") && summary.contains("converted 1 to H.264"), "{summary}");
    assert!(summary.ends_with("1 skipped."), "{summary}");
    let hdr = library.file("hdr");
    assert_eq!(hdr["vcodec"], "hevc");
    assert!(text(&hdr["codec_conversion_error"]["reason"]).starts_with("it is HDR"), "{hdr}");
    assert_eq!(library.0.root.read("video/broken.mp4"), "not a video");
}

/// A server that starts after another was stopped in the middle of a conversion, whose record is
/// of `path`.
fn after_a_stop(path: &str) -> App {
    let app = App::prepared(&[], |root| {
        site::install(root);
        let at = |name: &str| root.at(name).to_str().unwrap().to_owned();
        for (sample, name) in [("a.webm", "film.webm"), ("b.mp4", "film.mp4"), ("c", "film.mp4.codec-part")] {
            root.add_sample("made", Sample::Video, sample, json!({}));
            fs::rename(root.at(&format!("made/{sample}.mp4")), root.at(&format!("video/{name}"))).unwrap();
        }
        let started = chrono::Utc::now().timestamp_millis() - 500;
        let job = json!({"uid": "film", "codec": "h264", "source_path": at("video/film.webm"), "started_at": started,
            "final_path": at("video/film.mp4"), "part_path": at("video/film.mp4.codec-part")});
        root.write_json("appdata/codec-work/job.json", &job);
        root.write("appdata/codec-work/download/media.mp4", "half a download");
        let record = json!({"uid": "film", "id": "film", "title": "film", "path": at(path), "isAudio": false,
            "vcodec": "vp9"});
        root.write_json("appdata/local_db.json", &json!({"files": [record]}));
    });
    app.wait("the stop is cleaned up after", || !app.root.has("appdata/codec-work/job.json"));
    assert!(!app.root.has("appdata/codec-work/download"));
    app
}

#[test]
fn a_conversion_that_a_stop_cut_off_is_finished_or_undone() {
    // It was saved, so only the original was still to go.
    let app = after_a_stop("video/film.mp4");
    assert_eq!(app.root.list("video"), ["film.mp4"]);
    assert_eq!(app.database()["files"][0]["vcodec"], "h264");
    // It was not, so the original stays.
    let app = after_a_stop("video/film.webm");
    assert_eq!(app.root.list("video"), ["film.webm"]);
}
