//! The AI and Whisper servers in the settings, who can use them, and transcribing a file.

use crate::harness::{App, Call, Sample, each, text};
use crate::service::{Authority, Service};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::thread::{self, sleep};
use std::time::Duration;

/// Listens on a port of its own for as long as the tests run, and handles each connection.
fn listen(handle: impl Fn(TcpStream) + Send + Sync + 'static) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = std::sync::Arc::new(handle);
    thread::spawn(move || {
        for stream in listener.incoming() {
            let handle = handle.clone();
            thread::spawn(move || handle(stream.unwrap()));
        }
    });
    port
}

/// Stands in for a server with the API of OpenAI, which asks for the key "server-key".
fn ai_server() -> String {
    let port = listen(|mut stream| {
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let (mut path, mut authorized, mut length, mut line) = (String::new(), false, 0, String::new());
        while reader.read_line(&mut line).unwrap_or(0) > 2 {
            let lower = line.to_lowercase();
            if path.is_empty() {
                path = line.split(' ').nth(1).unwrap().to_owned();
            }
            authorized |= line.trim_end().ends_with("Bearer server-key");
            if let Some(value) = lower.strip_prefix("content-length:") {
                length = value.trim().parse().unwrap();
            }
            line.clear();
        }
        let _ = reader.read_exact(&mut vec![0; length]);
        let (status, body) = if !authorized {
            ("401 Unauthorized", json!({"error": "Unauthorized"}))
        } else if path.ends_with("/chat/completions") {
            let message = json!({"role": "assistant", "content": "Heard through the server."});
            ("200 OK", json!({"choices": [{"message": message}]}))
        } else {
            ("200 OK", json!({"object": "list", "data": [{"id": "gemma"}, {"id": "qwen"}]}))
        };
        let body = body.to_string();
        let head = format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}", body.len());
        let _ = write!(stream, "{head}\r\nConnection: close\r\n\r\n{body}");
    });
    format!("http://127.0.0.1:{port}")
}

struct Server {
    app: App,
    ai: String,
    admin: String,
    reader: String,
}

impl Server {
    fn start() -> Self {
        let app = App::with(&[("ytdl_multi_user_mode", "true")]);
        Self { ai: ai_server(), admin: app.join("admin"), reader: app.join("reader"), app }
    }

    fn admin(&self, route: &str, body: Value) -> Call<'_> {
        self.app.post(route).jwt(&self.admin).json(body)
    }

    /// Only an administrator may use this route.
    fn is_for_administrators(&self, route: &str, body: &Value) {
        self.app.post(route).json(body.clone()).expect(401);
        self.app.post(route).jwt(&self.reader).json(body.clone()).expect(403);
    }

    fn config(&self) -> Value {
        self.app.get("/api/config").jwt(&self.admin).ok()["config_file"].take()
    }

    fn saved(&self) -> Value {
        self.config()["YtdlMaterial"]["Advanced"]["ai"].take()
    }

    fn save(&self, changes: Value) -> Call<'_> {
        let mut config = self.config();
        crate::harness::merge(&mut config["YtdlMaterial"]["Advanced"]["ai"], changes);
        self.admin("/api/setConfig", json!({"new_config_file": config}))
    }

    fn has_task(&self) -> Option<Value> {
        let tasks = self.admin("/api/getTasks", json!({})).ok();
        tasks["tasks"].as_array().unwrap().iter().find(|task| task["key"] == "auto_transcribe").cloned()
    }
}

#[track_caller]
fn says(answer: &Value, part: &str) {
    assert!(text(&answer["error"]).contains(part), "{answer}");
}

#[test]
fn only_an_administrator_saves_the_server_and_lists_its_models() {
    let server = Server::start();
    let base = server.ai.as_str();
    server.is_for_administrators("/api/setAIServer", &json!({"base_url": base}));
    server.is_for_administrators("/api/getAIModels", &json!({}));

    let with_path = format!("{base}/v1");
    server.admin("/api/setAIServer", json!({"base_url": with_path, "api_key": "server-key"})).expect(200);
    let saved = server.saved();
    assert_eq!((&saved["base_url"], &saved["api_key"]), (&json!(with_path), &json!("server-key")));
    assert_eq!(saved["enabled"], false);
    let models = json!(["gemma", "qwen"]);
    assert_eq!(server.admin("/api/getAIModels", json!({})).ok()["models"], models);
    // Only the saved server is asked, whatever a request names.
    assert_eq!(server.admin("/api/getAIModels", json!({"base_url": "http://127.0.0.1:1"})).ok()["models"], models);

    // It says why one cannot be asked or saved, and saves nothing that it refuses.
    server.admin("/api/setAIServer", json!({"base_url": base, "api_key": "wrong-key"})).expect(200);
    says(&server.admin("/api/getAIModels", json!({})).expect(400).json(), "refused the API key (HTTP 401)");
    let public = server.admin("/api/setAIServer", json!({"base_url": "http://8.8.8.8"})).expect(400).json();
    says(&public, "loopback or private network address");
    says(&server.admin("/api/setAIServer", json!({})).expect(400).json(), "Enter the AI server URL");
    let saved = server.saved();
    assert_eq!((&saved["base_url"], &saved["api_key"]), (&json!(base), &json!("wrong-key")));

    // Nobody that the server knows vouches for this one.
    let stranger = Service::secure(&Authority::new(), &["localhost"], |_| (200, None, vec![]));
    server.admin("/api/setAIServer", json!({"base_url": stranger.url})).expect(200);
    let refused = server.admin("/api/getAIModels", json!({})).expect(400).json();
    says(&refused, "The certificate of localhost:");
    says(&refused, " is not trusted (");
}

#[test]
fn only_an_administrator_asks_the_whisper_server_what_it_runs() {
    let server = Server::start();
    // Answers as a Wyoming server does, with its data after the line of the header.
    let port = listen(|mut stream| {
        let _ = BufReader::new(stream.try_clone().unwrap()).read_line(&mut String::new());
        let model = json!({"name": "base-int8", "installed": true});
        let info = json!({"asr": [{"name": "faster-whisper", "installed": true, "models": [model]}]}).to_string();
        let _ = write!(stream, "{}\n{info}", json!({"type": "info", "data_length": info.len()}));
        sleep(Duration::from_secs(1));
    });
    let ask = |body: Value| server.admin("/api/getWhisperInfo", body);

    server.is_for_administrators("/api/getWhisperInfo", &json!({}));
    says(&ask(json!({})).expect(400).json(), "Enter the Whisper server's address");
    let public = server.save(json!({"enabled": true, "whisper_url": "tcp://8.8.8.8:10300"})).expect(400).json();
    says(&public, "Whisper servers must use a loopback or private network address");
    // It can be asked before AI is turned on, and only the saved one is.
    server.save(json!({"enabled": false, "whisper_url": format!("tcp://127.0.0.1:{port}")})).expect(200);
    assert_eq!(ask(json!({"whisper_url": "tcp://127.0.0.1:1"})).ok(), json!({"name": "faster-whisper base-int8"}));
}

#[test]
fn the_task_is_there_only_while_ai_is_on() {
    let server = Server::start();
    let off = json!({"enabled": false, "base_url": "", "model": "", "api_key": "", "vision": false, "audio": false, "whisper_url": ""});
    let mut saved = server.saved();
    saved["base_url"] = json!("");
    assert_eq!(saved, off);
    assert_eq!(server.has_task(), None);
    assert_eq!(server.admin("/api/runTask", json!({"task_key": "auto_transcribe"})).ok()["success"], false);

    let on = json!({"enabled": true, "model": "gemma", "api_key": "ai-test-value", "audio": true, "base_url": "https://8.8.8.8"});
    says(&server.save(on.clone()).expect(400).json(), "loopback or private");
    let mut config = server.config();
    config["YtdlMaterial"]["Advanced"]["ai"] = on.clone();
    server.app.post("/api/setConfig").jwt(&server.reader).json(json!({"new_config_file": config})).expect(403);
    let mut on = on;
    on["base_url"] = json!(server.ai);
    server.save(on).expect(200);
    let task = server.has_task().expect("the task");
    assert_eq!(task["schedule"], Value::Null);
    let options = json!({"auto_confirm": false, "max_files": 10, "audio_style": "exact", "vision_style": "off"});
    assert_eq!(task["options"], options);

    // Nobody else sees the key.
    for call in [server.app.get("/api/config").jwt(&server.reader), server.app.get("/api/config")] {
        assert!(!call.expect(200).text().contains("ai-test-value"));
    }

    server.save(json!({"enabled": false})).expect(200);
    assert_eq!(server.has_task(), None);
}

#[test]
fn those_who_may_run_tasks_have_their_own_files_transcribed() {
    let server = Server::start();
    let app = &server.app;
    app.root.add_sample("users/admin/audio", Sample::Audio, "song", json!({"id": "admin-song"}));
    app.root.add_sample("users/admin/video", Sample::Video, "clip", json!({"id": "admin-clip"}));
    server.admin("/api/runTask", json!({"task_key": "missing_db_records"})).expect(200);
    let song = each(&app.get("/api/getMp3s").jwt(&server.admin).ok()["mp3s"], "uid").remove(0);
    let clip = each(&app.get("/api/getMp4s").jwt(&server.admin).ok()["mp4s"], "uid").remove(0);
    let transcribe = |uid: Value| server.admin("/api/transcribeFile", json!({"uid": uid})).ok();
    let status = |uid: &str| server.admin("/api/getTranscriptionStatus", json!({"uid": uid})).ok();
    let settled = |uid: &str| {
        app.wait("the transcription ends", || status(uid)["status"] != "transcribing");
        status(uid)
    };

    // It takes the permission to run tasks, and then reaches only the caller's own files.
    let missing = json!({"success": false, "error": "File could not be found"});
    let routes = ["/api/transcribeFile", "/api/getTranscriptionStatus"];
    for route in routes {
        server.is_for_administrators(route, &json!({"uid": song}));
    }
    let permission = json!({"user_uid": "reader", "permission": "tasks_manager", "new_value": "yes"});
    server.admin("/api/changeUserPermissions", permission).expect(200);
    for route in routes {
        assert_eq!(app.post(route).jwt(&server.reader).json(json!({"uid": song})).ok(), missing);
    }
    assert_eq!(transcribe(json!({"$ne": null})), missing);
    assert_eq!(transcribe(json!(song)), json!({"success": false, "error": "AI integration is disabled."}));
    assert_eq!(status(&song), json!({"success": true, "status": null, "percent": null, "error": null}));

    let on = json!({"enabled": true, "base_url": server.ai, "model": "gemma", "api_key": "server-key", "audio": true});
    server.save(on).expect(200);
    assert_eq!(transcribe(json!(song)), json!({"success": true}));
    assert_eq!(settled(&song), json!({"success": true, "status": "complete", "percent": 100, "error": null}));
    let transcript = server.admin("/api/getFile", json!({"uid": song})).ok()["file"]["transcript"].take();
    assert_eq!((&transcript["text"], &transcript["model"]), (&json!("Heard through the server."), &json!("gemma")));

    // The sample video has no sound.
    assert_eq!(transcribe(json!(clip)), json!({"success": true}));
    let failed = settled(&clip);
    assert_eq!(failed["status"], "failed");
    assert!(text(&failed["error"]).starts_with("This file has no sound."), "{failed}");
}
