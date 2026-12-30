//! Where somebody is in what they are playing, for those who follow along.

use crate::js::{self, Fields};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, PoisonError};

/// How long, in seconds, one stays without word from its player.
const LONGEST_SILENCE: f64 = 10.0;
/// More than a server ever has at once. Anybody signed in can start one under any name.
const MOST: usize = 1000;

static STREAMS: LazyLock<Mutex<HashMap<String, Value>>> = LazyLock::new(Mutex::default);

fn is_alive(stream: &Value) -> bool {
    let silence = js::now_ms() as f64 / 1000.0 - js::opt_to_number(stream.field("unix_timestamp"));
    // A time that is no number has always counted as alive.
    silence.partial_cmp(&LONGEST_SILENCE).is_none_or(|order| order.is_le())
}

pub fn get(uid: &str) -> Option<Value> {
    let mut streams = STREAMS.lock().unwrap_or_else(PoisonError::into_inner);
    if streams.get(uid).is_some_and(|stream| !is_alive(stream)) {
        streams.remove(uid);
    }
    streams.get(uid).cloned()
}

pub fn set(uid: &str, request: &Value) -> Value {
    let given = ["playback_timestamp", "unix_timestamp", "playing"].into_iter();
    let given = given.filter_map(|name| Some((name.to_string(), request.field(name)?.clone())));
    let stream = Value::Object(given.collect());
    let mut streams = STREAMS.lock().unwrap_or_else(PoisonError::into_inner);
    if streams.len() >= MOST {
        streams.retain(|_, stream| is_alive(stream));
    }
    if streams.len() < MOST || streams.contains_key(uid) {
        streams.insert(uid.into(), stream.clone());
    }
    stream
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_so_many_are_kept() {
        let now = js::now_ms() / 1000;
        let at = |time: i64| json!({"unix_timestamp": time, "playing": true, "other": 1});
        assert_eq!(set("old", &at(now - 60)), json!({"unix_timestamp": now - 60, "playing": true}));
        for number in 1..MOST {
            set(&number.to_string(), &at(now));
        }
        // The one that fell silent makes room for one more.
        set("new", &at(now));
        assert!(get("old").is_none() && get("new").is_some());
        set("another", &at(now));
        assert!(get("another").is_none());
        set("new", &at(now - 60));
        assert!(get("new").is_none());
    }
}
