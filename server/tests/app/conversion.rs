//! The task that converts the library to the codec the settings prefer.

use crate::gpu::Gpu;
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

/// The record of a video in the folder of videos.
fn record(root: &Folder, name: &str, codec: Value, url: &str) -> Value {
    json!({"uid": name, "id": name, "title": name, "url": url, "path": root.at(&format!("video/{name}")),
        "isAudio": false, "vcodec": codec})
}

impl Library {
    /// Starts with what `prepare` puts in the folders, and imports it.
    fn start(codec: &str, prepare: impl FnOnce(&Folder)) -> Self {
        let library = Self::with(&[("ytdl_preferred_codec", codec)], |root| {
            prepare(root);
            json!([])
        });
        library.0.post("/api/runTask").json(json!({"task_key": "missing_db_records"})).expect(200);
        library
    }

    /// Starts with the records that `prepare` gives, once it has put what they are of in the folders.
    fn with(env: &[(&str, &str)], prepare: impl FnOnce(&Folder) -> Value) -> Self {
        Self(App::prepared(env, |root| {
            site::install(root);
            let files = prepare(root);
            root.write_json("appdata/local_db.json", &json!({"files": files}));
        }))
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
    let library = Library::with(&[("ytdl_preferred_codec", "h264")], |root| {
        for name in ["free", "taken"] {
            film(root, &format!("video/{name}.webm"), &["-c:v", "libvpx-vp9", "-cpu-used", "8", "-c:a", "libopus"]);
        }
        film(root, "video/taken.mp4", &["-c:v", "libx264", "-c:a", "aac"]);
        let of = |name: &str, codec: &str| record(root, name, json!(codec), "");
        json!([of("free.webm", "vp9"), of("taken.webm", "vp9"), of("taken.mp4", "h264")])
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

#[test]
fn files_whose_codecs_are_not_known_are_looked_at() {
    let library = Library::with(&[("ytdl_preferred_codec", "")], |root| {
        root.add_sample("video", Sample::Video, "one", json!({}));
        root.add_sample("audio", Sample::Audio, "song", json!({}));
        json!([
            {"uid": "one", "title": "one", "isAudio": false, "path": root.at("video/one.mp4")},
            {"uid": "song", "title": "song", "isAudio": true, "path": root.at("audio/song.mp3")},
            {"uid": "lost", "title": "lost", "isAudio": false},
        ])
    });
    let (error, summary) = library.convert();
    assert_eq!((error, summary.as_str()), (Value::Null, "the codecs of 2 files, 1 could not be read."));
    assert_eq!((&library.file("one")["vcodec"], &library.file("song")["acodec"]), (&json!("h264"), &json!("mp3")));
}

/// A place in a video where nothing is, which takes no room on the disk.
fn lengthen(path: &str, length: u64) {
    fs::File::options().write(true).open(path).unwrap().set_len(length).unwrap();
}

#[test]
fn what_cannot_be_converted_is_left_as_it_is() {
    let library = Library::with(&[("ytdl_preferred_codec", "h265")], |root| {
        root.add_sample("video", Sample::Video, "done", json!({}));
        film(root, "video/done.mp4", &["-c:v", "libx265", "-x265-params", "log-level=error"]);
        root.add_sample("elsewhere", Sample::Video, "outside", json!({}));
        let song = root.add_sample("audio", Sample::Audio, "song", json!({}));
        fs::copy(song, root.at("video/song.mp4")).unwrap();
        let mut outside = record(root, "outside", json!("h264"), "");
        outside["path"] = json!(root.at("elsewhere/outside.mp4"));
        json!([record(root, "done.mp4", json!("h264"), ""), record(root, "song.mp4", json!("h264"), ""), outside])
    });
    let (error, summary) = library.convert();
    assert_eq!(error, Value::Null);
    assert!(summary.ends_with("1 already were HEVC, 2 skipped."), "{summary}");
    assert_eq!(library.file("done.mp4")["vcodec"], "hevc");
    let reason = &library.file("song.mp4")["codec_conversion_error"]["reason"];
    assert_eq!(*reason, "ffprobe found no video stream in it");

    // With no room for a copy of one there may be none for the others.
    let library = Library::with(&[("ytdl_preferred_codec", "h265")], |root| {
        lengthen(root.add_sample("video", Sample::Video, "large", json!({})).to_str().unwrap(), 15 << 40);
        root.add_sample("video", Sample::Video, "small", json!({}));
        json!([record(root, "large.mp4", json!("h264"), ""), record(root, "small.mp4", json!("h264"), "")])
    });
    let (error, summary) = library.convert();
    assert!(!text(&error).is_empty());
    assert!(summary.ends_with("2 left for the next run."), "{summary}");
}

#[test]
fn a_conversion_that_did_not_work_out_leaves_the_original() {
    // Of one nothing can be made, and of another something else is made than was asked for.
    let rules = json!({"broken": [["libsvtav1", "one.mp4"]], "swapped": {"libsvtav1": "libx264"}});
    let gpu = Gpu::new(rules);
    let program = gpu.program();
    let library = Library::with(&[("ytdl_preferred_codec", "av1"), ("FFMPEG_PATH", &program)], |root| {
        for name in ["one", "two"] {
            root.add_sample("video", Sample::Video, name, json!({}));
        }
        json!([record(root, "one.mp4", json!("h264"), ""), record(root, "two.mp4", json!("h264"), "")])
    });
    let (error, summary) = library.convert();
    assert_eq!(error, "2 files could not be converted. The log says why.");
    assert!(summary.ends_with("2 failed."), "{summary}");
    let reason = |name: &str| text(&library.file(name)["codec_conversion_error"]["reason"]);
    assert_eq!(reason("one.mp4"), "ffmpeg failed: No capable devices found");
    assert_eq!(reason("two.mp4"), "the transcoded copy came out as H.264");
    library.is_clean();
}

#[test]
fn a_gpu_encodes_to_the_codecs_it_has() {
    let convert = |codec: &str, rules: Value| {
        let gpu = Gpu::new(rules);
        let program = gpu.program();
        let env = [("ytdl_preferred_codec", codec), ("ytdl_transcoding", "nvenc"), ("FFMPEG_PATH", &program)];
        let library = Library::with(&env, |root| {
            for name in ["one", "two"] {
                film(root, &format!("video/{name}.mkv"), &["-c:v", "mpeg4", "-c:a", "aac"]);
            }
            json!([record(root, "one.mkv", json!("mpeg4"), ""), record(root, "two.mkv", json!("mpeg4"), "")])
        });
        library.0.logged("Decoding will use the GPU.");
        let (error, summary) = library.convert();
        assert_eq!(error, Value::Null, "{}", library.0.output());
        assert!(summary.contains("2 transcoded"), "{summary}");
        library.0.output()
    };
    let output = convert("h265", json!({}));
    assert_eq!(output.matches("using Nvidia NVENC (hevc_nvenc) with hardware decoding.").count(), 4, "{output}");
    assert_eq!(output.matches("Hardware flight test succeeded for hevc_nvenc.").count(), 1, "{output}");
    let output = convert("av1", json!({"broken": [["av1_nvenc"]]}));
    assert!(output.contains("Hardware flight test failed for av1_nvenc") && output.contains("(libsvtav1)"), "{output}");
    // No GPU of the kind has this one.
    let output = convert("vp9", json!({}));
    assert!(!output.contains("vp9_nvenc") && output.contains("software encoding (libvpx-vp9)"), "{output}");
}

/// The source of the video has it with its sound, and sends it when it is not held.
fn hold(root: &Folder, on: bool) {
    let formats = json!([{"format_id": "all", "vcodec": "avc1.4d401e", "acodec": "mp4a.40.2", "height": 180}]);
    let film = json!({"info": {"formats": formats}, "file": root.at("source/again.mp4"), "held": on});
    site::set(root, json!({"film": film}), json!({}));
}

/// A library whose video is on its way from its source again, in H.264.
fn on_its_way(name: &str, arguments: &[&str], info: &str) -> Library {
    let library = Library::with(&[("ytdl_preferred_codec", "h264")], |root| {
        film(root, &format!("video/{name}"), arguments);
        root.write("video/film.info.json", info);
        film(root, "source/again.mp4", &["-c:v", "libx264", "-c:a", "aac"]);
        hold(root, true);
        json!([record(root, name, json!("other"), &watch("film"))])
    });
    library.0.post("/api/runTask").json(json!({"task_key": TASK})).expect(200);
    library.0.wait("it is on its way", || site::calls(&library.0.root).len() == 2);
    // The format has sound already.
    let call = site::calls(&library.0.root).remove(1);
    assert!(call.contains(&"all".to_owned()), "{call:?}");
    library
}

#[test]
fn a_video_that_goes_while_it_is_converted_stays_gone() {
    let library = on_its_way("film.mp4", &["-c:v", "mpeg4", "-c:a", "aac"], "{}");
    library.0.post("/api/deleteFile").json(json!({"uid": "film.mp4"})).expect(200);
    hold(&library.0.root, false);
    library.0.logged("could not convert");
    library.0.logged("it was moved or deleted while it was converted");
    library.0.logged("1 failed");
    assert!(!library.0.root.has("video/film.mp4"));
}

#[test]
fn a_record_that_cannot_be_changed_is_right_afterwards() {
    // One that stays in its place is there, in the codec.
    let library = on_its_way("film.mp4", &["-c:v", "mpeg4", "-c:a", "aac"], "not a description");
    library.0.break_database();
    hold(&library.0.root, false);
    library.0.logged("but its record could not be updated");
    library.0.logged("Task 'codec_discovery' failed");
    library.0.repair_database();
    assert_eq!(probe(library.0.root.at("video/film.mp4").to_str().unwrap()).0, ["h264", "aac"]);

    // The other has its old name, where its record says it is.
    let library = on_its_way("film.webm", &["-c:v", "libvpx-vp9", "-cpu-used", "8", "-c:a", "libopus"], "{}");
    library.0.break_database();
    hold(&library.0.root, false);
    library.0.logged("so the original was kept");
    library.0.repair_database();
    assert_eq!(library.0.root.list("video"), ["film.info.json", "film.webm"]);
}

#[test]
fn a_transcript_that_cannot_be_kept_is_only_logged() {
    let library = on_its_way("film.mp4", &["-c:v", "mpeg4", "-c:a", "aac"], "not a description");
    hold(&library.0.root, false);
    library.0.logged("Could not keep the transcript of");
    library.0.wait("the record is changed", || library.file("film.mp4")["vcodec"] == "h264");
}

#[test]
fn the_settings_say_how_it_is_downloaded_again() {
    let formats = json!([{"format_id": "all", "vcodec": "av01.0.05M.08", "acodec": "none", "height": 180}]);
    let convert = |env: &[(&str, &str)], video: Value| {
        let library = Library::with(&[&[("ytdl_preferred_codec", "av1")], env].concat(), |root| {
            film(root, "video/film.mkv", &["-c:v", "libx264"]);
            let av1 = film(root, "source/av1.mp4", &["-c:v", "libsvtav1", "-preset", "12", "-c:a", "aac"]);
            let mut found = json!({"info": {"formats": formats}, "file": av1});
            crate::harness::merge(&mut found, video);
            site::set(root, json!({"film": found}), json!({}));
            json!([record(root, "film.mkv", json!("h264"), &watch("film"))])
        });
        let (error, summary) = library.convert();
        assert_eq!(error, Value::Null, "{}", library.0.output());
        (summary, site::calls(&library.0.root))
    };
    let agent = [("ytdl_use_default_downloading_agent", "false"), ("ytdl_custom_downloading_agent", "aria2c")];
    let (summary, calls) = convert(&agent, json!({}));
    assert!(summary.contains("1 downloaded again"), "{summary}");
    assert!(calls[1].windows(2).any(|pair| pair == ["--external-downloader", "aria2c"]), "{calls:?}");
    // youtube-dl cannot be asked for a codec.
    let (summary, calls) = convert(&[("ytdl_default_downloader", "youtube-dl")], json!({}));
    assert!(summary.contains("1 transcoded") && calls.is_empty(), "{summary}");
    let (summary, _) = convert(&[], json!({"download_error": "HTTP Error 403"}));
    assert!(summary.contains("1 transcoded"), "{summary}");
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

#[test]
fn a_stop_is_only_cleaned_up_after_where_the_conversion_was() {
    let app = App::prepared(&[], |root| {
        for name in ["film.mp4", "other.mp4"] {
            root.write(&format!("video/{name}"), "of somebody else");
        }
        let at = |name: &str| root.at(name).to_str().unwrap().to_owned();
        // It names a part that is none, and its record is of a file that is not there.
        let job = json!({"uid": "film", "codec": "h264", "source_path": at("video/film.mp4"), "started_at": 1,
            "final_path": at("video/film.mp4"), "part_path": at("video/other.mp4")});
        root.write_json("appdata/codec-work/job.json", &job);
        let record = json!({"uid": "film", "path": at("video/gone.mp4"), "isAudio": false, "vcodec": "vp9"});
        root.write_json("appdata/local_db.json", &json!({"files": [record]}));
    });
    app.logged("was cut off as the server stopped");
    assert_eq!(app.root.list("video"), ["film.mp4", "other.mp4"]);
    assert_eq!(app.database()["files"][0]["vcodec"], "vp9");
    // The record can be gone too.
    let (_, root) = app.stop();
    let at = |name: &str| root.at(name).to_str().unwrap().to_owned();
    let job = json!({"uid": "nobody", "codec": "h264", "source_path": at("video/film.webm"), "started_at": 32503680000000_i64,
        "final_path": at("video/film.mp4"), "part_path": at("video/film.mp4.codec-part")});
    root.write_json("appdata/codec-work/job.json", &job);
    let app = App::start_in(root, &[]).unwrap();
    app.wait("it is cleaned up after", || !app.root.has("appdata/codec-work/job.json"));
    assert_eq!(app.root.list("video"), ["film.mp4", "other.mp4"]);

    // It starts all the same when the part cannot be deleted, and tries again the next time.
    let (_, root) = app.stop();
    root.write("video/film.mp4.codec-part/a", "in the way");
    root.write_json("appdata/codec-work/job.json", &job);
    let app = App::start_in(root, &[]).unwrap();
    app.logged("Could not clean up a codec conversion that was cut off: ");
    assert!(app.root.has("appdata/codec-work/job.json"));
}
