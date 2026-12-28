//! Cutting a part out of a file in the library.

use crate::cleanup::known;
use crate::gpu::Gpu;
use crate::harness::{App, Folder, text};
use serde_json::{Value, json};

fn start(app: &App, uid: &str) -> Value {
    app.post("/api/snipFile").json(json!({"uid": uid, "start": 0, "end": 1})).ok()
}

/// Waits until one has ended, and gives what became of it.
fn ended(app: &App, started: &Value) -> Value {
    let mut status = Value::Null;
    app.wait("it is cut", || {
        status = app.post("/api/getSnipStatus").json(json!({"job_uid": started["job_uid"]})).ok();
        status["status"] != "snipping"
    });
    status
}

#[test]
fn it_is_said_why_a_part_cannot_be_cut_out() {
    let elsewhere = Folder::new();
    let elsewhere = elsewhere.write("elsewhere.mp4", "a video");
    // With a range at the end of its name, there is no room for it.
    let long = "n".repeat(240);
    let app = App::with_library(&[], |root| {
        let gone = known(root, "video", "gone", json!({}));
        std::fs::remove_file(root.at("video/gone.mp4")).unwrap();
        json!({"files": [gone, known(root, "video", "outside", json!({"path": elsewhere})), known(root, "video", &long, json!({}))]})
    });
    for (uid, error) in [
        ("nothing", "File could not be found"),
        ("gone", "Source file is missing from disk"),
        ("outside", "File could not be found"),
        (&long, "Snip failed unexpectedly"),
    ] {
        let status = ended(&app, &start(&app, uid));
        assert_eq!((&status["status"], &status["error"]), (&json!("failed"), &json!(error)), "{uid}");
    }
    app.logged("Refusing to snip outside: its path is not a regular file inside its owner's media folder.");
    app.logged(&format!("A snip of file {long} failed: File name too long"));
}

#[test]
fn a_part_has_the_picture_of_the_whole() {
    let app = App::with_library(&[], |root| {
        root.write("video/pictured.jpg", "a picture");
        std::fs::create_dir_all(root.at("video/odd.jpg")).unwrap();
        let files = ["pictured", "odd"].map(|name| known(root, "video", name, json!({})));
        json!({"files": files})
    });
    let part = ended(&app, &start(&app, "pictured"));
    let path = text(&part["file"]["path"]);
    assert_eq!(std::fs::read(path.replace(".mp4", ".jpg")).unwrap(), b"a picture");
    // It can do without.
    let part = ended(&app, &start(&app, "odd"));
    assert_eq!(part["status"], "complete", "{part}");
    app.logged("Could not copy thumbnail for snip");
}

#[test]
fn only_so_many_are_cut_at_once() {
    let ffmpeg = Gpu::new(json!({"held": [" [snip"]}));
    let app = App::with_library(
        &[("FFMPEG_PATH", &ffmpeg.program())],
        |root| json!({"files": [known(root, "video", "one", json!({}))]}),
    );
    let started: Vec<_> = (0..3).map(|_| start(&app, "one")).collect();
    assert_eq!(start(&app, "one")["error"], "Too many snips are already running. Please wait for one to finish.");
    ffmpeg.set(json!({}));
    let paths: std::collections::HashSet<_> =
        started.iter().map(|started| text(&ended(&app, started)["file"]["path"])).collect();
    assert_eq!(paths.len(), 3);
}
