//! What a player is given with a file: its chapters and its subtitles.

use crate::harness::{App, Folder, Sample, each};
use serde_json::{Value, json};
use std::os::unix::fs::symlink;
use std::process::Command;

fn app(prepare: impl FnOnce(&Folder)) -> (App, String) {
    let app = App::prepared(&[], prepare);
    app.post("/api/runTask").json(json!({"task_key": "missing_db_records"})).expect(200);
    let uid = each(&app.get("/api/getMp4s").ok()["mp4s"], "uid").remove(0);
    (app, uid)
}

fn file(app: &App, uid: &str) -> Value {
    app.post("/api/getFile").json(json!({"uid": uid})).ok()["file"].take()
}

#[test]
fn chapters_are_where_the_cuts_leave_them() {
    let chapter = |title: &str, start: Value, end: Value| json!({"title": title, "start_time": start, "end_time": end});
    let info = |cuts: Value| {
        json!({"duration": 100, "sponsorblock_chapters": cuts, "chapters": [
            chapter("Start", json!(0), json!(20)),
            chapter("Within the cut", json!(22), json!(28)),
            chapter(" End ", json!(25), json!(100)),
            chapter(" ", json!(30), json!(40)),
            chapter("Backwards", json!(40), json!(30)),
            chapter("Unknown", json!("later"), json!(50)),
        ]})
    };
    let cut =
        |category: &str, start: i32, end: i32| json!({"category": category, "start_time": start, "end_time": end});
    // The two overlap, and what is only marked was not cut.
    let cuts = json!([cut("sponsor", 20, 27), cut("Sponsor", 25, 30), cut("intro", 50, 60)]);
    let (app, uid) = app(|root| {
        root.add_sample("video", Sample::Video, "clip", info(cuts));
    });
    let shown = file(&app, &uid);
    let expected = json!([chapter("Start", json!(0), json!(20)), chapter("End", json!(20), json!(90))]);
    assert_eq!((&shown["chapters"], &shown["duration"]), (&expected, &json!(90)));

    // Nothing was cut.
    let mut whole = app.root.read_json("video/clip.info.json");
    crate::harness::merge(&mut whole, info(json!([])));
    app.root.write_json("video/clip.info.json", &whole);
    let expected = json!([
        chapter("Start", json!(0), json!(20)),
        chapter("Within the cut", json!(22), json!(28)),
        chapter("End", json!(25), json!(100)),
    ]);
    assert_eq!(file(&app, &uid)["chapters"], expected);
    // What cannot be read has none, and the file still plays.
    app.root.write("video/clip.info.json", "{");
    assert_eq!(file(&app, &uid)["chapters"], json!([]));
}

#[test]
fn subtitles_are_taken_out_of_the_video() {
    let (app, uid) = app(|root| {
        let path = root.add_sample(
            "video",
            Sample::Video,
            "clip",
            json!({
                "requested_subtitles": {"en": {"name": "English"}, "de": {"name": " "}},
            }),
        );
        let [first, second] = ["Hello", "Guten Tag"]
            .map(|words| root.write(&format!("{words}.srt"), format!("1\n00:00:00,000 --> 00:00:01,000\n{words}\n")));
        let made = Command::new("ffmpeg")
            .args(["-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=64x48:rate=5:duration=1"])
            .arg("-i")
            .arg(first)
            .arg("-i")
            .arg(second)
            .args(["-map", "0", "-map", "1", "-map", "2", "-map", "1", "-c:s", "mov_text", "-pix_fmt", "yuv420p"])
            .args(["-metadata:s:s:0", "language=eng", "-metadata:s:s:1", "language=ger"])
            .args(["-metadata:s:s:2", "language=fra", "-metadata:s:s:2", "handler_name=Commentary", "-y"])
            .arg(&path)
            .status()
            .unwrap();
        assert!(made.success());
    });
    let track = |language: &str, label: &str, default: bool| json!({"language": language, "label": label, "kind": "subtitles", "default": default});
    let shown = file(&app, &uid)["subtitles"].take();
    assert_eq!(
        shown,
        json!([track("en", "English", true), track("de", "de", false), track("fra", "Commentary", false)])
    );

    let ask = |index: &str| app.get("/api/streamSubtitle").query("uid", &uid).query("index", index).send();
    let second = ask("1");
    assert_eq!((second.status, second.header("content-type")), (200, "text/vtt; charset=utf-8"));
    assert!(second.text().starts_with("WEBVTT") && second.text().contains("Guten Tag"), "{}", second.text());
    assert!(ask("nothing").text().contains("Hello"));
    assert_eq!(ask("7").status, 404);
    app.get("/api/streamSubtitle").expect(400);
    app.get("/api/streamSubtitle").query("uid", "no-such-file").expect(404);

    // One is made again when it is gone, and never sent from anywhere else.
    let taken = app.root.at("video/clip.player-subtitles.1.vtt");
    std::fs::remove_file(&taken).unwrap();
    assert_eq!(ask("1").status, 200);
    std::fs::remove_file(&taken).unwrap();
    symlink(app.root.write("appdata/secret.vtt", "WEBVTT secret"), &taken).unwrap();
    assert_eq!(ask("1").status, 404);

    // They go with the video, other than what is not of it.
    app.post("/api/deleteFile").json(json!({"uid": uid})).expect(200);
    assert_eq!(app.root.list("video"), ["clip.player-subtitles.1.vtt"]);
    assert!(app.root.has("appdata/secret.vtt"));
}
