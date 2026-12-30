//! Writing down what is said and shown, with stand-ins for a Whisper server and a model.

use crate::harness::{App, Sample, each, list, text};
use crate::service::{Service, json};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::thread;

/// Speaks the Wyoming protocol. What it hears is how many seconds it was sent. Gives its address.
fn whisper() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    thread::spawn(move || {
        for stream in listener.incoming() {
            thread::spawn(move || converse(stream.unwrap()));
        }
    });
    format!("tcp://{address}")
}

fn converse(mut stream: TcpStream) -> Option<()> {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut heard = 0;
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).ok().filter(|length| *length > 0)?;
        let event: Value = serde_json::from_str(&line).unwrap();
        let length = event["payload_length"].as_u64().unwrap_or(0);
        reader.read_exact(&mut vec![0; length as usize]).ok()?;
        heard += length;
        let answer = match event["type"].as_str().unwrap() {
            "describe" => {
                let models = json!([{"name": "base-int8", "installed": true}]);
                json!({"type": "info", "data": {"asr": [{"name": "faster-whisper", "installed": true, "models": models}]}})
            }
            "audio-stop" => {
                let words = format!("{} seconds of words", heard / 32_000);
                json!({"type": "transcript", "data": {"text": words}})
            }
            _ => continue,
        };
        return writeln!(stream, "{answer}").ok();
    }
}

/// A film of 65 seconds, of which the second half minute is silent. So is a second on either side,
/// as its encoding smears where sound begins.
fn film(path: &std::path::Path, with_picture: bool) {
    let sound = "aevalsrc='0.5*sin(2764*t)*(lt(t,29)+gt(t,61))':s=8000:d=65";
    let picture = ["-f", "lavfi", "-i", "testsrc=size=64x48:rate=2:duration=65", "-pix_fmt", "yuv420p"];
    let made = Command::new("ffmpeg")
        .args(["-loglevel", "error", "-y", "-f", "lavfi", "-i", sound])
        .args(if with_picture { &picture[..] } else { &[] })
        .arg(path)
        .status()
        .unwrap();
    assert!(made.success());
}

struct Server {
    app: App,
    model: Service,
    /// What the model answers next, or a status it fails with. It does not answer for as long as
    /// this is locked.
    says: Arc<Mutex<Result<String, u16>>>,
}

impl Server {
    fn start() -> Self {
        Self::with(&[])
    }

    /// Has these videos of a moment beside the film.
    fn with(others: &[&str]) -> Self {
        let says = Arc::new(Mutex::new(Ok("What the model wrote.".to_string())));
        let kept = says.clone();
        let model = Service::start(move |_| match &*kept.lock().unwrap() {
            Ok(text) => json(200, &json!({"choices": [{"message": {"role": "assistant", "content": text}}]})),
            Err(status) => json(*status, &json!({"error": {"message": "Out of memory"}})),
        });
        let app = App::prepared(&[("ytdl_logger_level", "debug")], |root| {
            let path = root.add_sample("video", Sample::Video, "film", json!({"id": "film", "title": "Film"}));
            film(&path, true);
            for name in others {
                root.add_sample("video", Sample::Video, name, json!({"id": name, "title": name}));
            }
        });
        app.post("/api/runTask").json(json!({"task_key": "missing_db_records"})).expect(200);
        Self { app, model, says }
    }

    fn post(&self, route: &str, body: Value) -> Value {
        self.app.post(route).json(body).ok()
    }

    /// Turns AI on with these settings, and all others off.
    fn set(&self, settings: Value) {
        let mut ai = json!({"enabled": true, "base_url": self.model.url, "model": "", "api_key": "", "vision": false,
            "audio": false, "whisper_url": ""});
        crate::harness::merge(&mut ai, settings);
        let mut config = self.app.get("/api/config").ok()["config_file"].take();
        config["YtdlMaterial"]["Advanced"]["ai"] = ai;
        self.app.post("/api/setConfig").json(json!({"new_config_file": config})).expect(200);
    }

    fn options(&self, options: Value) {
        self.post("/api/updateTaskOptions", json!({"task_key": "auto_transcribe", "new_options": options}));
    }

    /// Runs the task, and gives what came of it and why it failed.
    fn run(&self) -> (Value, String) {
        let task = || self.post("/api/getTask", json!({"task_key": "auto_transcribe"}))["task"].take();
        let before = task()["last_ran"].take();
        self.post("/api/runTask", json!({"task_key": "auto_transcribe"}));
        self.app.wait("the task ends", || {
            let task = task();
            task["running"] == false && task["last_ran"] != before
        });
        let task = task();
        (task["result"].clone(), task["error"].as_str().unwrap_or_default().to_owned())
    }

    fn uid(&self) -> String {
        self.uid_of("Film")
    }

    fn uid_of(&self, title: &str) -> String {
        let files = self.app.get("/api/getMp4s").ok()["mp4s"].take();
        text(&list(&files).iter().find(|file| file["title"] == title).unwrap()["uid"])
    }

    /// Asks for one file, and gives why not when that is refused.
    fn ask(&self, uid: &str) -> Option<String> {
        self.post("/api/transcribeFile", json!({"uid": uid}))["error"].as_str().map(String::from)
    }

    /// Waits for the end of what was asked for, and gives why it failed.
    fn why(&self, uid: &str) -> String {
        let status = || self.post("/api/getTranscriptionStatus", json!({"uid": uid}));
        self.app.wait("it ends", || status()["status"] != "transcribing");
        status()["error"].as_str().unwrap_or("").into()
    }

    fn transcript(&self) -> Value {
        self.post("/api/getFile", json!({"uid": self.uid()}))["file"]["transcript"].take()
    }

    /// The parts of the model's latest questions, by their type, and the text among them.
    fn questions(&self, count: usize) -> Vec<(Vec<String>, String)> {
        let asked = self.model.asked();
        let parts = |body: &str| {
            let question: Value = serde_json::from_str(body).unwrap();
            assert_eq!(question["model"], "gemma");
            let parts = question["messages"][1]["content"].clone();
            (each(&parts, "type"), text(&list(&parts).last().unwrap()["text"]))
        };
        asked[asked.len() - count..].iter().map(|asked| parts(&asked.body)).collect()
    }
}

#[test]
fn whisper_writes_down_what_is_said_and_leaves_silence_out() {
    let server = Server::start();
    server.set(json!({"whisper_url": whisper()}));
    let one = |transcribed: u32, skipped: u32| json!({"transcribed": transcribed, "skipped": skipped, "failed": 0});
    assert_eq!(server.run(), (one(1, 0), String::new()));
    server.app.logged("ms answered.");

    let transcript = server.transcript();
    assert_eq!(transcript["text"], "30 seconds of words\n\n5 seconds of words");
    let made_by = [&transcript["whisper_model"], &transcript["model"], &transcript["audio_style"]];
    assert_eq!(made_by, [&json!("faster-whisper base-int8"), &Value::Null, &json!("exact")]);
    let kept = server.app.root.read_json("video/film.info.json")["ytdl_material"]["transcript"].take();
    let segments = json!([
        {"start": 0, "end": 30, "text": "30 seconds of words"},
        {"start": 30, "end": 60, "text": ""},
        {"start": 60, "end": 65, "text": "5 seconds of words"},
    ]);
    assert_eq!(kept["segments"], segments);
    assert!(server.model.asked().is_empty());

    // It is not done again, until there is another file in its place.
    assert_eq!(server.run(), (one(0, 1), String::new()));
    film(&server.app.root.at("video/film.mp4"), false);
    assert_eq!(server.transcript(), Value::Null);
    assert_eq!(server.run(), (one(1, 0), String::new()));
    assert_eq!(server.transcript()["text"], "30 seconds of words\n\n5 seconds of words");
}

#[test]
fn a_model_writes_from_the_words_and_the_pictures() {
    let server = Server::start();
    server.set(json!({"whisper_url": whisper(), "model": "gemma", "vision": true, "audio": true}));
    server.options(json!({"max_files": 5, "audio_style": "detailed", "vision_style": "brief"}));
    assert_eq!(server.run().1, "");
    let transcript = server.transcript();
    assert_eq!(transcript["text"], ["What the model wrote."; 3].join("\n\n"));
    let made_by = [&transcript["model"], &transcript["audio_style"], &transcript["vision_style"]];
    assert_eq!(made_by, ["gemma", "detailed", "brief"]);
    let questions = server.questions(3);
    // Three pictures of half a minute, and one of what is left of it. The words are Whisper's.
    let kinds: Vec<_> = questions.iter().map(|(kinds, _)| kinds.join(" ")).collect();
    let three = "image_url image_url image_url text";
    assert_eq!(kinds, [three, three, "image_url text"]);
    assert!(questions[0].1.contains("\"30 seconds of words\""), "{}", questions[0].1);
    assert!(questions[1].1.contains("heard nothing said"), "{}", questions[1].1);
    assert!(questions[2].1.contains("What the model wrote. What the model wrote."), "{}", questions[2].1);

    // To describe what is no word it has to hear the sound as well, when there is any.
    server.options(json!({"max_files": 5, "audio_style": "descriptive", "vision_style": "off"}));
    assert_eq!(server.run().1, "");
    let kinds: Vec<_> = server.questions(2).into_iter().map(|(kinds, _)| kinds).collect();
    assert_eq!(kinds, [["input_audio", "text"], ["input_audio", "text"]]);
    assert_eq!(server.transcript()["audio_style"], "descriptive");
}

#[test]
fn a_file_that_fails_is_told_of_and_keeps_what_it_had() {
    let server = Server::start();
    server.set(json!({"model": "gemma", "audio": true}));
    assert_eq!(server.run().1, "");
    *server.says.lock().unwrap() = Err(500);
    server.options(json!({"max_files": 5, "audio_style": "novel", "vision_style": "off"}));
    let (result, error) = server.run();
    assert_eq!(result, json!({"transcribed": 0, "skipped": 0, "failed": 1}));
    assert!(error.contains("1 file(s) could not be transcribed"), "{error}");
    assert_eq!(server.transcript()["audio_style"], "exact");

    // Somebody who asks for the one file is told why.
    let uid = server.uid();
    assert_eq!(server.post("/api/transcribeFile", json!({"uid": uid}))["success"], true);
    let status = || server.post("/api/getTranscriptionStatus", json!({"uid": uid}));
    server.app.wait("it ends", || status()["status"] != "transcribing");
    assert_eq!(status()["status"], "failed");
    assert!(text(&status()["error"]).contains("500"), "{}", status());

    // Once it works, it is no longer one that failed.
    let failed_at = || server.app.database()["files"][0]["transcription_failed_at"].take();
    assert!(failed_at().is_number());
    *server.says.lock().unwrap() = Ok("Once upon a time.".into());
    assert_eq!(server.run().0, json!({"transcribed": 1, "skipped": 0, "failed": 0}));
    assert_eq!(failed_at(), Value::Null);
    *server.says.lock().unwrap() = Ok("x".repeat(2 << 20));
    assert_eq!(server.ask(&uid), None);
    assert_eq!(server.why(&uid), "The transcript exceeds the storage limit.");

    // A server that is not there fails the run, and not each file.
    server.set(json!({"whisper_url": "tcp://127.0.0.1:1"}));
    server.options(json!({"max_files": 5, "audio_style": "exact", "vision_style": "off"}));
    let (result, error) = server.run();
    assert_eq!(result, Value::Null);
    assert!(error.contains("127.0.0.1:1"), "{error}");
}

#[test]
fn settings_that_cannot_work_are_refused_with_what_to_change() {
    let server = Server::start();
    let refused = |settings: Value, options: Value, why: &str| {
        server.set(settings);
        let mut all = json!({"max_files": 5, "audio_style": "exact", "vision_style": "off"});
        crate::harness::merge(&mut all, options);
        server.options(all);
        let answer = server.post("/api/transcribeFile", json!({"uid": server.uid()}));
        assert_eq!(answer["success"], false);
        assert!(text(&answer["error"]).contains(why), "{answer}");
    };
    let whisper = whisper();
    let model = json!({"model": "gemma", "audio": true});
    refused(model.clone(), json!({"max_files": 0}), "between 1 and 1000");
    refused(model.clone(), json!({"audio_style": "loud"}), "how Auto-transcribe writes up speech");
    refused(model, json!({"vision_style": "bright"}), "how Auto-transcribe describes visual cues");
    refused(json!({"audio": true}), json!({}), "Choose a model");
    refused(json!({"whisper_url": whisper}), json!({"audio_style": "brief"}), "or choose Exact");
    refused(json!({"model": "gemma"}), json!({}), "has nothing to send the model");
    let deaf = json!({"model": "gemma", "whisper_url": whisper});
    refused(deaf, json!({"audio_style": "descriptive"}), "for a model that can hear");
    assert!(server.model.asked().is_empty());
}

#[test]
fn a_run_ends_as_the_settings_change() {
    let server = Server::start();
    let (sender, receiver) = std::sync::mpsc::channel::<()>();
    let receiver = Mutex::new(receiver);
    let slow = Service::start(move |_| {
        let _ = receiver.lock().unwrap().recv();
        (500, None, vec![])
    });
    server.set(json!({"base_url": slow.url, "model": "gemma", "audio": true}));
    let task = || server.post("/api/getTask", json!({"task_key": "auto_transcribe"}))["task"].take();
    server.post("/api/runTask", json!({"task_key": "auto_transcribe"}));
    server.app.wait("the model is asked", || !slow.asked().is_empty());
    // One at a time for each file.
    let again = server.post("/api/transcribeFile", json!({"uid": server.uid()}));
    assert!(text(&again["error"]).contains("already being transcribed"), "{again}");

    server.set(json!({"model": "gemma", "audio": true}));
    server.app.wait("the run ends", || task()["running"] == false);
    assert!(text(&task()["error"]).contains("stopped because AI settings changed"), "{}", task());
    drop(sender);
    assert_eq!(server.transcript(), Value::Null);
}

#[test]
fn so_many_files_are_written_up_at_once() {
    let others = ["a", "b", "c", "d"];
    let server = Server::with(&others);
    server.set(json!({"model": "gemma", "vision": true}));
    server.options(json!({"max_files": 5, "audio_style": "exact", "vision_style": "brief"}));
    let uids = others.map(|title| server.uid_of(title));
    let asked = |count: usize| server.app.wait("the model is asked", || server.model.asked().len() == count);
    let answer = server.says.lock().unwrap();
    for uid in &uids[..3] {
        assert_eq!(server.ask(uid), None);
    }
    asked(3);
    let refused = server.ask(&uids[3]).unwrap();
    assert!(refused.starts_with("Too many files are being transcribed at once."), "{refused}");
    // The task leaves those that somebody asked for.
    server.app.start_task("auto_transcribe", json!({"max_files": 1, "audio_style": "exact", "vision_style": "brief"}));
    asked(4);
    drop(answer);
    let mut task = Value::Null;
    server.app.wait("the run ends", || {
        task = server.app.task("auto_transcribe");
        task["running"] == false
    });
    // One is as many as it is to do.
    assert_eq!((&task["result"]["transcribed"], &task["error"]), (&json!(1), &Value::Null), "{task}");
    for uid in &uids[..3] {
        assert_eq!(server.why(uid), "");
    }
    let (result, _) = server.run();
    assert_eq!((&result["transcribed"], &result["failed"]), (&json!(1), &json!(0)));
}

#[test]
fn a_file_that_changes_meanwhile_is_left_alone() {
    let server = Server::with(&["a"]);
    let settings = json!({"model": "gemma", "vision": true});
    server.set(settings.clone());
    server.options(json!({"max_files": 5, "audio_style": "exact", "vision_style": "brief"}));
    let (uid, path) = (server.uid_of("a"), server.app.root.at("video/a.mp4"));
    let asked_and = |change: &dyn Fn()| {
        let (answer, before) = (server.says.lock().unwrap(), server.model.asked().len());
        assert_eq!(server.ask(&uid), None);
        server.app.wait("the model is asked", || server.model.asked().len() > before);
        change();
        drop(answer);
        server.why(&uid)
    };
    let why = asked_and(&|| film(&path, false));
    assert_eq!(why, "Media changed during transcription; the result was discarded.");

    // What it is by now has only sound, which nothing hears.
    server.ask(&uid);
    assert!(server.why(&uid).starts_with("Nothing can hear this file's sound, and it has no picture"));
    let words = server.app.root.write("words.srt", "1\n00:00:00,000 --> 00:00:01,000\nHello\n");
    let mut made = Command::new("ffmpeg");
    made.args(["-loglevel", "error", "-y", "-i"]).arg(&words).args(["-c:s", "mov_text"]).arg(&path);
    assert!(made.status().unwrap().success());
    server.ask(&uid);
    assert_eq!(server.why(&uid), "This file has no sound, and no picture to describe.");

    // Changing the settings ends what somebody asked for, too.
    film(&path, true);
    let why = asked_and(&|| server.set(json!({"model": "other", "vision": true})));
    assert_eq!(why, "Transcription stopped because AI settings changed.");
    server.set(settings);
    // It leads out of the library.
    let why = asked_and(&|| {
        let elsewhere = server.app.root.at("elsewhere.mp4");
        std::fs::rename(&path, &elsewhere).unwrap();
        std::os::unix::fs::symlink(&elsewhere, &path).unwrap();
    });
    assert_eq!(why, "Media is no longer available.");
}
