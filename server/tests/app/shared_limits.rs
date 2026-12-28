//! Rate limits that servers count together in Redis, with a stand-in for one.

use crate::harness::App;
use serde_json::json;
use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread;

#[derive(Default)]
struct State {
    counts: HashMap<String, u64>,
    /// Whether the script that counts was sent.
    knows_script: bool,
    signed_in: Vec<String>,
    connections: Vec<TcpStream>,
    refuses: bool,
    /// It takes commands, and answers none.
    is_silent: bool,
}

#[derive(Clone, Default)]
struct Redis(Arc<Mutex<State>>);

impl Redis {
    fn start() -> (Self, String) {
        let redis = Self::default();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("redis://:pass%20word@{}/2", listener.local_addr().unwrap());
        let serving = redis.clone();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let (stream, redis) = (stream.unwrap(), serving.clone());
                redis.0.lock().unwrap().connections.push(stream.try_clone().unwrap());
                thread::spawn(move || redis.serve(stream));
            }
        });
        (redis, address)
    }

    fn serve(&self, mut stream: TcpStream) -> Option<()> {
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        loop {
            let command = read(&mut reader)?;
            stream.write_all(self.answer(&command).as_bytes()).ok()?;
        }
    }

    fn answer(&self, command: &[String]) -> String {
        let mut state = self.0.lock().unwrap();
        match command[0].to_uppercase().as_str() {
            "EVALSHA" if state.is_silent => return String::new(),
            "AUTH" => state.signed_in = command[1..].to_vec(),
            "SELECT" | "CLIENT" => {}
            "PING" => return "+PONG\r\n".into(),
            "EVALSHA" if state.refuses => return "-OOM command not allowed when used memory > 'maxmemory'.\r\n".into(),
            "EVALSHA" if !state.knows_script => return "-NOSCRIPT No matching script.\r\n".into(),
            "EVALSHA" => {
                let count = state.counts.entry(command[3].clone()).or_default();
                *count += 1;
                return format!("*2\r\n:{count}\r\n:{}\r\n", command[4]);
            }
            "SCRIPT" => {
                state.knows_script = true;
                let hash = Sha1::digest(&command[2]).iter().map(|byte| format!("{byte:02x}")).collect::<String>();
                return format!("$40\r\n{hash}\r\n");
            }
            "DEL" => return format!(":{}\r\n", u8::from(state.counts.remove(&command[1]).is_some())),
            command => return format!("-ERR unknown command '{command}'\r\n"),
        }
        "+OK\r\n".into()
    }

    fn change<T>(&self, change: impl FnOnce(&mut State) -> T) -> T {
        change(&mut self.0.lock().unwrap())
    }
}

/// A list of texts, which is what a command is.
fn read(reader: &mut impl BufRead) -> Option<Vec<String>> {
    let mut length = || {
        let mut line = String::new();
        reader.read_line(&mut line).ok().filter(|read| *read > 0)?;
        line.trim_end()[1..].parse::<usize>().ok()
    };
    let count = length()?;
    let mut texts = Vec::new();
    for _ in 0..count {
        let mut line = String::new();
        reader.read_line(&mut line).ok().filter(|read| *read > 0)?;
        let mut text = vec![0; line.trim_end()[1..].parse::<usize>().ok()? + 2];
        reader.read_exact(&mut text).ok()?;
        text.truncate(text.len() - 2);
        texts.push(String::from_utf8(text).unwrap());
    }
    Some(texts)
}

/// Asks for something that is counted, and gives how many more may be.
fn remaining(app: &App) -> String {
    let answer = app.post("/api/testConnectionString").json(json!({})).expect(200);
    answer.header("ratelimit-remaining").to_owned()
}

#[test]
fn servers_count_together_and_alone_when_it_is_away() {
    let (redis, address) = Redis::start();
    let env = [("ytdl_redis_connection_string", address.as_str())];
    let apps = [App::with(&env), App::with(&env)];
    for app in &apps {
        app.logged("Redis-backed rate limiting enabled.");
    }
    let [first, second] = &apps;
    assert_eq!([first, second, first].map(remaining), ["299", "298", "297"]);
    assert_eq!(redis.change(|state| state.signed_in.clone()), ["default", "pass word"]);
    let key = "ytdl:rate-limit:api:127.0.0.1";
    assert_eq!(redis.change(|state| state.counts.get(key).copied()), Some(3));

    // Over the limit for one is over it for the other.
    redis.change(|state| state.counts.insert(key.into(), 300));
    let refused = second.post("/api/testConnectionString").json(json!({})).expect(429);
    assert_eq!((refused.header("retry-after"), refused.header("ratelimit-remaining")), ("60", "0"));

    // One that refuses to count is told of once, and the requests are counted in memory.
    redis.change(|state| state.refuses = true);
    assert_eq!([first, first].map(remaining), ["299", "298"]);
    first.logged("so it is counted in memory");
    assert_eq!(first.output().matches("so it is counted in memory").count(), 1);
    redis.change(|state| {
        state.refuses = false;
        state.counts.clear();
    });
    assert_eq!(remaining(first), "299");
    first.logged("Redis counts the requests for the rate limits again.");

    // It connects again when the connection is lost.
    redis.change(|state| {
        for connection in state.connections.drain(..) {
            let _ = connection.shutdown(std::net::Shutdown::Both);
        }
    });
    first.logged("The connection to Redis was lost.");
    first.wait("it is back", || first.output().matches("Redis-backed rate limiting enabled.").count() == 2);
    assert_eq!(remaining(first), "298");
}

#[test]
fn one_that_gives_no_answer_is_not_waited_for_again() {
    let (redis, address) = Redis::start();
    let app = App::with(&[("ytdl_redis_connection_string", &address), ("ytdl_multi_user_mode", "true")]);
    app.logged("Redis-backed rate limiting enabled.");
    let alice = app.join("alice");
    // A password that was right is forgotten, and with it the tries before.
    let change = |current: &str| {
        let body = json!({"new_password": "alice-password", "current_password": current});
        app.post("/api/auth/changePassword").jwt(&alice).json(body).send().status
    };
    assert_eq!([change("wrong"), change("alice-password")], [403, 200]);
    assert!(!redis.change(|state| state.counts.keys().any(|key| key.ends_with(":alice"))));

    redis.change(|state| state.is_silent = true);
    app.post("/api/auth/login").json(json!({"username": "alice", "password": "alice-password"})).expect(200);
    app.logged("The connection to Redis was lost.");
}

#[test]
fn an_address_is_tried_before_it_is_saved() {
    let (_redis, address) = Redis::start();
    let app = App::with(&[("ytdl_redis_connection_string", "redis://127.0.0.1:1")]);
    // Without it the server works, and says why it is not used.
    app.logged("Redis cannot be used. Using in-memory rate limiting instead.");
    assert_eq!(remaining(&app), "299");
    let test = |address: &str| app.post("/api/testConnectionString").json(json!({"connection_string": address})).ok();
    assert_eq!(test(&address), json!({"success": true, "error": ""}));
    let failed = test("redis://127.0.0.1:1");
    assert_eq!(failed["success"], false);
    assert!(failed["error"].as_str().unwrap().starts_with("Could not connect to 127.0.0.1:1"), "{failed}");
}
