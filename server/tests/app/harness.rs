//! Starts the real server for a test, in a folder of its own, and talks to it.

use reqwest::blocking::Client;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde_json::Value;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Arc, LazyLock, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const START_LIMIT: Duration = Duration::from_secs(30);
const STOP_LIMIT: Duration = Duration::from_secs(10);

/// This crate's folder, which has the default settings and the samples.
pub const HERE: &str = env!("CARGO_MANIFEST_DIR");

static CLIENT: LazyLock<Client> = LazyLock::new(|| {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap()
});

/// The server under test.
pub const PROGRAM: &str = env!("CARGO_BIN_EXE_ytdl-material");

/// What stands in for the web interface, which is not there where only the server is built.
pub const PAGE: &str = "<!doctype html><title>The web interface</title>";

/// A folder of a test's own, removed when it ends.
pub struct Folder(PathBuf);

impl Folder {
    pub fn new() -> Self {
        let path = std::env::temp_dir().join(format!("ytdl-app-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&path).unwrap();
        // Resolved, as paths are compared with what the server resolves them to.
        Self(path.canonicalize().unwrap())
    }

    /// What YTDL_APP_DIR names for a server that has a web interface.
    pub fn with_page() -> Self {
        let folder = Self::new();
        folder.write("public/index.html", PAGE);
        folder
    }

    pub fn at(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }

    pub fn has(&self, name: &str) -> bool {
        self.at(name).exists()
    }

    pub fn write(&self, name: &str, content: impl AsRef<[u8]>) -> PathBuf {
        let path = self.at(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, content).unwrap();
        path
    }

    pub fn write_json(&self, name: &str, value: &Value) -> PathBuf {
        self.write(name, value.to_string())
    }

    /// A program that can be run.
    pub fn write_program(&self, name: &str, content: &str) -> PathBuf {
        let path = self.write(name, content);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    pub fn read(&self, name: &str) -> String {
        fs::read_to_string(self.at(name)).unwrap_or_else(|error| panic!("{name}: {error}"))
    }

    pub fn read_json(&self, name: &str) -> Value {
        serde_json::from_str(&self.read(name)).unwrap()
    }

    /// The names of what is in a folder, sorted.
    pub fn list(&self, name: &str) -> Vec<String> {
        let entries = fs::read_dir(self.at(name)).unwrap_or_else(|error| panic!("{name}: {error}"));
        let mut names: Vec<_> = entries.map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        names
    }

    /// Puts a copy of a sample where the server looks for media, beside the yt-dlp metadata that
    /// the import task reads. `info` replaces fields of it. Copies of one sample have the same
    /// source id, which makes them duplicates.
    pub fn add_sample(&self, folder: &str, kind: Sample, name: &str, info: Value) -> PathBuf {
        let (sample, extension) = match kind {
            Sample::Video => ("sample_mp4", "mp4"),
            Sample::Audio => ("sample_mp3", "mp3"),
        };
        let samples = Path::new(HERE).join("tests/samples");
        let media = fs::read(samples.join(format!("{sample}.{extension}"))).unwrap();
        let text = fs::read_to_string(samples.join(format!("{sample}.info.json"))).unwrap();
        let mut metadata: Value = serde_json::from_str(&text).unwrap();
        merge(&mut metadata, info);
        self.write_json(&format!("{folder}/{name}.info.json"), &metadata);
        self.write(&format!("{folder}/{name}.{extension}"), media)
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Clone, Copy, PartialEq)]
pub enum Sample {
    Video,
    Audio,
}

/// Replaces the fields of one object with those of another.
pub fn merge(object: &mut Value, changes: Value) {
    if let Value::Object(changes) = changes {
        object.as_object_mut().unwrap().extend(changes);
    }
}

pub struct App {
    /// Where it runs, with `appdata`, `video`, `audio`, `users` and `subscriptions`.
    pub root: Folder,
    pub url: String,
    child: Child,
    output: Arc<Mutex<String>>,
}

impl App {
    pub fn start() -> Self {
        Self::with(&[])
    }

    /// Starts it with settings in the environment, which is how a container sets them.
    pub fn with(env: &[(&str, &str)]) -> Self {
        Self::prepared(env, |_| ())
    }

    /// Starts it once `prepare` has put what has to be there in its folder.
    pub fn prepared(env: &[(&str, &str)], prepare: impl FnOnce(&Folder)) -> Self {
        Self::try_start(env, prepare).unwrap_or_else(|error| panic!("{error}"))
    }

    /// Fails with how it ended, and what it logged, when it does not start.
    pub fn try_start(env: &[(&str, &str)], prepare: impl FnOnce(&Folder)) -> Result<Self, String> {
        let root = Folder::new();
        for folder in ["video", "audio", "users", "subscriptions"] {
            fs::create_dir(root.at(folder)).unwrap();
        }
        root.write("appdata/default.json", fs::read(Path::new(HERE).join("appdata/default.json")).unwrap());
        prepare(&root);
        Self::start_in(root, env)
    }

    /// Starts it in a folder that is there, such as one that another server ran in.
    pub fn start_in(root: Folder, env: &[(&str, &str)]) -> Result<Self, String> {
        Self::start_program(Path::new(PROGRAM), root, env)
    }

    /// Starts a copy of the server, which can be replaced.
    pub fn start_program(program: &Path, root: Folder, env: &[(&str, &str)]) -> Result<Self, String> {
        let port_file = root.at("port");
        let _ = fs::remove_file(&port_file);
        // Absolute, so that the paths in records are too.
        let media = |folder: &str| format!("{}/", root.at(folder).display());
        let mut child = Command::new(program)
            .current_dir(root.at(""))
            // It looks for a newer yt-dlp as it starts. A proxy that is not there keeps it, and
            // what it runs, from the network.
            .envs([("HTTPS_PROXY", "http://127.0.0.1:9"), ("NO_PROXY", "127.0.0.1,localhost"), ("ytdl_port", "0")])
            .env("YTDL_CONFIG_PATH", root.at("appdata/default.json"))
            .env("YTDL_PORT_FILE", &port_file)
            .env("YTDL_APP_DIR", HERE)
            .env("ytdl_video_folder_path", media("video"))
            .env("ytdl_audio_folder_path", media("audio"))
            .env("ytdl_users_base_path", media("users"))
            .env("ytdl_subscriptions_base_path", media("subscriptions"))
            .envs(env.iter().copied())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let output = Arc::new(Mutex::new(String::new()));
        let mut readers = vec![
            collect(child.stdout.take().unwrap(), &output), //
            collect(child.stderr.take().unwrap(), &output),
        ];

        let started = Instant::now();
        loop {
            // The file is made before the port is in it.
            if let Some(port) = fs::read_to_string(&port_file).ok().filter(|port| !port.is_empty()) {
                return Ok(Self { root, url: format!("http://127.0.0.1:{}", port.trim()), child, output });
            }
            let ended = child.try_wait().unwrap();
            if ended.is_some() || started.elapsed() > START_LIMIT {
                let _ = child.kill();
                let _ = child.wait();
                readers.drain(..).for_each(|reader| reader.join().unwrap());
                let how =
                    ended.map_or("did not start in time".into(), |status| format!("ended as it started ({status})"));
                return Err(format!("The server {how}\n--- its output ---\n{}", output.lock().unwrap()));
            }
            thread::sleep(Duration::from_millis(10));
        }
    }

    /// Everything the server has logged so far.
    pub fn output(&self) -> String {
        self.output.lock().unwrap().clone()
    }

    pub fn pid(&self) -> i32 {
        self.child.id() as i32
    }

    /// Asks it to stop, and gives back how it ended and its folder.
    pub fn stop(mut self) -> (ExitStatus, Folder) {
        let status = self.end();
        (status, std::mem::replace(&mut self.root, Folder(PathBuf::new())))
    }

    /// Waits for it to end by itself.
    pub fn ended(&mut self) -> ExitStatus {
        let started = Instant::now();
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                return status;
            }
            assert!(started.elapsed() < START_LIMIT, "The server did not end\n{}", self.output());
            thread::sleep(Duration::from_millis(10));
        }
    }

    /// Waits until it has started itself again, on a port that is new. `leave` has it do so.
    pub fn started_again(&mut self, leave: impl FnOnce(&Self)) {
        let port_file = self.root.at("port");
        fs::remove_file(&port_file).unwrap();
        leave(self);
        self.wait("the server started again", || fs::read_to_string(&port_file).is_ok_and(|port| !port.is_empty()));
        self.url = format!("http://127.0.0.1:{}", self.root.read("port").trim());
    }

    fn end(&mut self) -> ExitStatus {
        let started = Instant::now();
        if self.child.try_wait().unwrap().is_none() {
            // SAFETY: the child has not been waited for, so the id is still its own.
            unsafe { libc::kill(self.pid(), libc::SIGTERM) };
        }
        loop {
            match self.child.try_wait().unwrap() {
                Some(status) => return status,
                None if started.elapsed() > STOP_LIMIT => {
                    let _ = self.child.kill();
                    return self.child.wait().unwrap();
                }
                None => thread::sleep(Duration::from_millis(5)),
            }
        }
    }

    pub fn call(&self, method: &str, path: &str) -> Call<'_> {
        Call {
            app: self,
            method: method.into(),
            path: path.into(),
            query: vec![],
            headers: HeaderMap::new(),
            body: None,
        }
    }

    pub fn get(&self, path: &str) -> Call<'_> {
        self.call("GET", path)
    }

    pub fn post(&self, path: &str) -> Call<'_> {
        self.call("POST", path)
    }

    /// Makes an account whose password is its name and "-password".
    pub fn register(&self, name: &str) {
        let account = serde_json::json!({"userid": name, "username": name, "password": format!("{name}-password")});
        self.post("/api/auth/register").json(account).expect(200);
    }

    /// Signs in to an account made by `register`, and gives the session's token.
    pub fn login(&self, name: &str) -> String {
        let account = serde_json::json!({"username": name, "password": format!("{name}-password")});
        text(&self.post("/api/auth/login").json(account).ok()["token"])
    }

    /// An account and its session.
    pub fn join(&self, name: &str) -> String {
        self.register(name);
        self.login(name)
    }

    /// A connection of its own, to send anything over.
    pub fn connect(&self) -> TcpStream {
        TcpStream::connect(self.url.split_once("://").unwrap().1).unwrap()
    }

    /// Sends exactly this, and gives all that comes back until the server closes the connection.
    pub fn raw(&self, request: impl AsRef<[u8]>) -> String {
        let mut stream = self.connect();
        // It need not read all of a request to answer it.
        let _ = stream.write_all(request.as_ref());
        let mut answer = Vec::new();
        let _ = stream.read_to_end(&mut answer);
        String::from_utf8_lossy(&answer).into_owned()
    }

    /// Makes every change to the local database fail from now on. It is still read, from memory.
    pub fn break_database(&self) {
        let file = self.root.at("appdata/local_db.json");
        // The server can write it again before there is a folder in its place.
        self.wait("the database is out of the way", || {
            fs::rename(&file, self.root.at("local_db.json")).unwrap();
            fs::create_dir(&file).is_ok()
        });
    }

    pub fn repair_database(&self) {
        let file = self.root.at("appdata/local_db.json");
        fs::remove_dir(&file).unwrap();
        // One that the server has written meanwhile is newer, and stays.
        let kept = self.root.at("local_db.json");
        assert!(fs::hard_link(&kept, &file).is_ok() || file.is_file());
        fs::remove_file(kept).unwrap();
    }

    /// Starts with what `prepare` gives in the database.
    pub fn with_library(env: &[(&str, &str)], prepare: impl FnOnce(&Folder) -> Value) -> Self {
        Self::prepared(env, |root| {
            let database = prepare(root);
            root.write_json("appdata/local_db.json", &database);
        })
    }

    pub fn task(&self, key: &str) -> Value {
        self.post("/api/getTask").json(serde_json::json!({"task_key": key})).ok()["task"].take()
    }

    pub fn start_task(&self, key: &str, options: Value) {
        let options = serde_json::json!({"task_key": key, "new_options": options});
        self.post("/api/updateTaskOptions").json(options).expect(200);
        self.post("/api/runTask").json(serde_json::json!({"task_key": key})).expect(200);
    }

    /// Runs a task with these options to its end, and gives it as it is then.
    pub fn run(&self, key: &str, options: Value) -> Value {
        let before = self.task(key)["last_ran"].take();
        self.start_task(key, options);
        let mut task = Value::Null;
        self.wait(&format!("{key} ends"), || {
            task = self.task(key);
            task["running"] == false && task["last_ran"] != before
        });
        task
    }

    /// Changes one setting of a server without accounts.
    pub fn change(&self, group: &str, setting: &str, value: Value) {
        let mut config = self.get("/api/config").ok()["config_file"].take();
        config["YtdlMaterial"][group][setting] = value;
        self.post("/api/setConfig").json(serde_json::json!({"new_config_file": config})).expect(200);
    }

    /// Waits until something is so.
    pub fn wait(&self, what: &str, mut so: impl FnMut() -> bool) {
        let started = Instant::now();
        while !so() {
            assert!(
                started.elapsed() < Duration::from_secs(15),
                "Not in time: {what}\n--- output ---\n{}",
                self.output()
            );
            thread::sleep(Duration::from_millis(20));
        }
    }

    /// Waits until the log says something. A line of it can come after the answer it is about.
    pub fn logged(&self, line: &str) {
        self.wait(line, || self.output().contains(line));
    }

    /// The local database as it is on the disk.
    pub fn database(&self) -> Value {
        self.root.read_json("appdata/local_db.json")
    }
}

impl Drop for App {
    fn drop(&mut self) {
        self.end();
    }
}

fn collect(mut from: impl Read + Send + 'static, output: &Arc<Mutex<String>>) -> thread::JoinHandle<()> {
    let output = output.clone();
    thread::spawn(move || {
        let mut part = [0; 4096];
        while let Ok(length @ 1..) = from.read(&mut part) {
            output.lock().unwrap().push_str(&String::from_utf8_lossy(&part[..length]));
        }
    })
}

/// A request that is being put together.
#[must_use]
pub struct Call<'a> {
    app: &'a App,
    method: String,
    path: String,
    query: Vec<(String, String)>,
    headers: HeaderMap,
    body: Option<Vec<u8>>,
}

impl Call<'_> {
    pub fn query(mut self, name: &str, value: &str) -> Self {
        self.query.push((name.into(), value.into()));
        self
    }

    /// Asks as the one whose session this is.
    pub fn jwt(self, token: &str) -> Self {
        self.query("jwt", token)
    }

    pub fn bearer(self, token: &str) -> Self {
        self.set("Authorization", &format!("Bearer {token}"))
    }

    pub fn set(mut self, name: &str, value: &str) -> Self {
        self.headers.append(name.parse::<HeaderName>().unwrap(), HeaderValue::from_bytes(value.as_bytes()).unwrap());
        self
    }

    pub fn json(self, value: Value) -> Self {
        self.set("Content-Type", "application/json").body(value.to_string())
    }

    pub fn body(mut self, body: impl Into<Vec<u8>>) -> Self {
        self.body = Some(body.into());
        self
    }

    /// Sends one file in a form, with fields before it.
    pub fn upload(self, field: &str, name: &str, content: &[u8], fields: &[(&str, &str)]) -> Self {
        let mut body = Vec::new();
        for (name, value) in fields {
            body.extend(
                format!("--part\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n").bytes(),
            );
        }
        let head = format!("--part\r\nContent-Disposition: form-data; name=\"{field}\"; filename=\"{name}\"\r\n");
        body.extend(format!("{head}Content-Type: application/octet-stream\r\n\r\n").bytes());
        body.extend(content);
        body.extend(b"\r\n--part--\r\n");
        self.set("Content-Type", "multipart/form-data; boundary=part").body(body)
    }

    pub fn send(self) -> Answer {
        let mut url = format!("{}{}", self.app.url, self.path);
        if !self.query.is_empty() {
            let query = url::form_urlencoded::Serializer::new(String::new()).extend_pairs(&self.query).finish();
            url = format!("{url}{}{query}", if url.contains('?') { '&' } else { '?' });
        }
        let what = format!("{} {}", self.method, self.path);
        let mut request = CLIENT.request(self.method.parse().unwrap(), url).headers(self.headers);
        if let Some(body) = self.body {
            request = request.body(body);
        }
        let response = request.send().unwrap_or_else(|error| panic!("{what}: {error:?}\n{}", self.app.output()));
        let (status, headers) = (response.status().as_u16(), response.headers().clone());
        let body = response.bytes().unwrap_or_else(|error| panic!("{what}: {error:?}")).to_vec();
        Answer { what, status, headers, body }
    }

    /// Sends it, and fails unless the answer has this status.
    #[track_caller]
    pub fn expect(self, status: u16) -> Answer {
        let app = self.app;
        let answer = self.send();
        assert_eq!(
            answer.status,
            status,
            "{} answered {}\n--- output ---\n{}",
            answer.what,
            answer.text(),
            app.output()
        );
        answer
    }

    /// Sends it, and gives the JSON of an answer that has to be 200.
    #[track_caller]
    pub fn ok(self) -> Value {
        self.expect(200).json()
    }
}

pub struct Answer {
    what: String,
    pub status: u16,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}

impl Answer {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    #[track_caller]
    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or_else(|error| panic!("{}: {error}: {}", self.what, self.text()))
    }

    /// A header of it, or nothing.
    pub fn header(&self, name: &str) -> &str {
        self.headers.get(name).map_or("", |value| value.to_str().unwrap())
    }
}

/// A string in JSON.
#[track_caller]
pub fn text(value: &Value) -> String {
    value.as_str().unwrap_or_else(|| panic!("Not a string: {value}")).to_owned()
}

/// A list in JSON.
#[track_caller]
pub fn list(value: &Value) -> &Vec<Value> {
    value.as_array().unwrap_or_else(|| panic!("Not a list: {value}"))
}

/// One string field of everything in a list.
#[track_caller]
pub fn each(value: &Value, field: &str) -> Vec<String> {
    list(value).iter().map(|item| text(&item[field])).collect()
}

pub fn sorted<T: Ord>(mut items: Vec<T>) -> Vec<T> {
    items.sort();
    items
}
