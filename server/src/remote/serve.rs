//! Sending a stream to whoever plays it.

use super::Session;
use crate::app::App;
use crate::error::{Error, Result};
use crate::http::{Body, ByteStream, Request, Response, client};
use crate::js::{self, Fields};
use crate::log;
use crate::media::probe;
use bytes::Bytes;
use futures_util::stream::{self, Stream};
use futures_util::{StreamExt, TryStreamExt};
use http::header::{self, HeaderMap, HeaderName, HeaderValue};
use http::{Method, StatusCode};
use http_body_util::{BodyExt, StreamBody};
use hyper::body::Frame;
use regex::Regex;
use std::io;
use std::process::{ExitStatus, Stdio};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::process::Child;
use tokio::sync::Notify;
use tokio_util::io::ReaderStream;

/// Seeking starts a new ffmpeg before the browser lets go of the old one.
const MOST_OF_ONE_OWNER: usize = 3;
const MOST: usize = 16;
const CHUNK: usize = 64 * 1024;

static ADDRESS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"https?://\S+").unwrap());

pub async fn serve(app: &'static App, request: Request) -> Result<Response> {
    let plain = |status, text: &str| Ok(Response::text(text.to_string()).with_status(status));
    let session = app.remote.sessions().get(request.param("id")).cloned();
    // Somebody else's is answered as one that does not exist.
    let Some(session) = session.filter(|session| session.owner.as_deref() == request.user_uid()) else {
        return plain(404, "Stream not found. Open it again.");
    };
    if session.is_over() {
        app.remote.sessions().remove(&session.id);
        return plain(410, "The stream has expired. Open it again.");
    }
    if !session.source.is_direct {
        return remux(app, &request, &session);
    }
    pass_on(&request, &session).await.or_else(|error| {
        log::warn(format!("Stream {}: could not reach the source: {error}", session.id));
        plain(502, "Could not reach the source.")
    })
}

fn media(status: u16, session: &Session) -> Response {
    Response::empty(status)
        .with(header::CONTENT_TYPE, &session.source.mime)
        // Not compressed on the way either, which would do nothing for media.
        .with(header::CACHE_CONTROL, "no-store, no-transform")
}

fn body(chunks: impl Stream<Item = io::Result<Bytes>> + Send + 'static) -> ByteStream {
    StreamBody::new(chunks.map_ok(Frame::data)).boxed_unsync()
}

/// Fetches the part a browser asks for, and passes it on.
async fn pass_on(request: &Request, session: &Session) -> Result<Response> {
    let input = &session.source.inputs[0];
    let mut headers = HeaderMap::new();
    for (name, value) in &input.headers {
        if let (Ok(name), Ok(value)) = (HeaderName::try_from(name), HeaderValue::try_from(value)) {
            headers.insert(name, value);
        }
    }
    if let Some(range) = request.headers.get(header::RANGE) {
        headers.insert(header::RANGE, range.clone());
    }
    let method = if request.method == Method::HEAD { Method::HEAD } else { Method::GET };
    let answer = client::client().request(method, &input.url).headers(headers).send().await?;

    let status = answer.status();
    let given = |mut response: Response, names: &[HeaderName]| {
        for name in names {
            if let Some(value) = answer.headers().get(name) {
                response.headers.insert(name, value.clone());
            }
        }
        response
    };
    if status == StatusCode::RANGE_NOT_SATISFIABLE {
        return Ok(given(Response::empty(416), &[header::CONTENT_RANGE]));
    }
    if !matches!(status, StatusCode::OK | StatusCode::PARTIAL_CONTENT) {
        log::warn(format!("Stream {}: the source answered {}.", session.id, status.as_u16()));
        // This is how a link of YouTube's answers that no longer works.
        let text = match status {
            StatusCode::FORBIDDEN | StatusCode::GONE => "The source refused the stream. Open it again.",
            _ => "The source could not send the stream.",
        };
        return Ok(Response::text(text).with_status(502));
    }
    let response = media(status.as_u16(), session).with(header::ACCEPT_RANGES, "bytes");
    let mut response = given(response, &[header::CONTENT_RANGE, header::CONTENT_ENCODING]);
    let length = answer.headers().get(header::CONTENT_LENGTH).and_then(|length| length.to_str().ok()?.parse().ok());
    let id = session.id.clone();
    // An error cuts the viewer off, who would otherwise take half a video for all of it.
    let chunks = answer.bytes_stream().map_err(move |error| {
        let error = Error::from(error);
        log::warn(format!("Stream {id}: the source stopped sending: {error}"));
        io::Error::other(error)
    });
    response.body = Body::Stream(length, body(chunks));
    Ok(response)
}

/// Every ffmpeg at work, in the order they were started. Each is stopped by its signal.
#[derive(Default)]
pub struct Remuxes(Mutex<Vec<(Option<String>, Arc<Notify>)>>);

impl Remuxes {
    fn list(&self) -> MutexGuard<'_, Vec<(Option<String>, Arc<Notify>)>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Makes room for one more, by stopping the owner's oldest when they have a few. None when
    /// the server has as many as it will.
    fn start(&'static self, owner: Option<&str>) -> Option<Remux> {
        let mut running = self.list();
        let mut excess = running.iter().filter(|(other, _)| other.as_deref() == owner).count();
        running.retain(|(other, stop)| {
            let is_oldest = excess >= MOST_OF_ONE_OWNER && other.as_deref() == owner;
            if is_oldest {
                excess -= 1;
                stop.notify_one();
            }
            !is_oldest
        });
        if running.len() >= MOST {
            return None;
        }
        let stop = Arc::new(Notify::new());
        running.push((owner.map(String::from), stop.clone()));
        Some(Remux { all: self, stop, is_done: false })
    }

    pub fn stop_all(&self) {
        self.list().drain(..).for_each(|(_, stop)| stop.notify_one());
    }
}

/// One ffmpeg, for as long as its output is wanted.
struct Remux {
    all: &'static Remuxes,
    stop: Arc<Notify>,
    is_done: bool,
}

impl Drop for Remux {
    fn drop(&mut self) {
        self.all.list().retain(|(_, stop)| !Arc::ptr_eq(stop, &self.stop));
        // The viewer left before the end.
        if !self.is_done {
            self.stop.notify_one();
        }
    }
}

/// Where a remux is to start. It cannot be sought in, so a seek asks for another.
fn start_of(session: &Session, given: Option<&str>) -> f64 {
    let Some(duration) = session.duration else { return 0.0 };
    let start = given.map_or(0.0, js::text_to_number);
    if !start.is_finite() || start <= 0.0 {
        return 0.0;
    }
    // At the very end there would be nothing to send.
    ((start * 1000.0).round() / 1000.0).min((duration - 1.0).max(0.0))
}

fn remux(app: &'static App, request: &Request, session: &Session) -> Result<Response> {
    let mut response = media(200, session).with(header::ACCEPT_RANGES, "none");
    if request.method == Method::HEAD {
        response.body = Body::Stream(None, body(stream::empty()));
        return Ok(response);
    }
    let Some(remux) = app.remote.remuxes.start(session.owner.as_deref()) else {
        let text = "Too many streams are playing on this server. Try again shortly.";
        return Ok(Response::text(text).with_status(503).with(header::RETRY_AFTER, "10"));
    };
    let mut command = probe::program("FFMPEG_PATH", "ffmpeg");
    command.args(session.source.remux(start_of(session, request.query.text("start"))));
    let mut child = match command.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn() {
        Ok(child) => child,
        Err(error) => {
            log::error(format!("Stream {}: could not start ffmpeg: {error}", session.id));
            return Ok(Response::text("Could not start the stream.").with_status(500));
        }
    };
    let output = ReaderStream::with_capacity(child.stdout.take().expect("it is piped"), CHUNK);
    tokio::spawn(watch(child, session.id.clone(), remux.stop.clone()));
    let chunks = stream::unfold((remux, output), |(mut remux, mut output)| async {
        let chunk = output.next().await;
        remux.is_done = chunk.is_none();
        Some((chunk?, (remux, output)))
    });
    response.body = Body::Stream(None, body(chunks));
    Ok(response)
}

/// Waits until ffmpeg has ended or is to stop, and says so when it failed.
async fn watch(mut child: Child, id: String, stop: Arc<Notify>) {
    let errors = child.stderr.take().expect("it is piped");
    let ended = tokio::select! {
        biased;
        () = stop.notified() => None,
        ended = async { tokio::join!(child.wait(), first_and_last_line(errors)) } => Some(ended),
    };
    match ended {
        None => drop(child.kill().await),
        Some((Ok(status), said)) if !status.success() => {
            log::warn(format!("Stream {id}: ffmpeg stopped: {}", failure(said, status)));
        }
        Some(_) => {}
    }
}

async fn first_and_last_line(output: impl AsyncRead + Unpin) -> Option<(String, String)> {
    let mut lines = BufReader::new(output).split(b'\n');
    let mut said: Option<(String, String)> = None;
    while let Ok(Some(line)) = lines.next_segment().await {
        let line = String::from_utf8_lossy(&line).trim().to_string();
        if !line.is_empty() {
            let first = said.map_or_else(|| line.clone(), |(first, _)| first);
            said = Some((first, line));
        }
    }
    said
}

/// The first thing ffmpeg says is usually the cause and the last is how it ended, which alone can
/// mislead. The links of the source can be in either, and are not for the log.
fn failure(said: Option<(String, String)>, status: ExitStatus) -> String {
    let text = match said {
        None => return status.to_string(),
        Some((first, last)) if first == last => first,
        Some((first, last)) => format!("{first} (then: {last})"),
    };
    ADDRESS.replace_all(&text, "<url>").into_owned()
}

#[cfg(test)]
mod tests {
    use super::super::source::Source;
    use super::*;
    use serde_json::json;
    use std::os::unix::process::ExitStatusExt;

    fn remuxes() -> &'static Remuxes {
        Box::leak(Box::default())
    }

    #[tokio::test]
    async fn an_owner_s_oldest_makes_room_for_one_more() {
        let all = remuxes();
        let started: Vec<Remux> = (0..MOST_OF_ONE_OWNER).map(|_| all.start(Some("a")).unwrap()).collect();
        let _other = all.start(Some("b")).unwrap();
        let _fourth = all.start(Some("a")).unwrap();
        // The signal was given before anybody waited for it.
        started[0].stop.notified().await;
        assert_eq!(all.list().len(), MOST_OF_ONE_OWNER + 1);
        assert!(all.list().iter().any(|(_, stop)| Arc::ptr_eq(stop, &started[1].stop)));
        drop(started);
        assert_eq!(all.list().len(), 2);
    }

    #[test]
    fn the_server_plays_only_so_many() {
        let all = remuxes();
        let owners: Vec<String> = (0..MOST).map(|number| number.to_string()).collect();
        let started: Vec<Remux> = owners.iter().map(|owner| all.start(Some(owner)).unwrap()).collect();
        assert!(all.start(Some("one more")).is_none());
        drop(started);
        assert!(all.start(Some("one more")).is_some());
    }

    #[test]
    fn starts_within_the_stream() {
        let session = |duration| Session {
            id: String::new(),
            owner: None,
            created: 0,
            title: String::new(),
            uploader: None,
            thumbnail: None,
            duration,
            webpage_url: String::new(),
            source: Source::of(&json!({"url": "https://example.com/v"})).unwrap(),
        };
        let start = |given| start_of(&session(Some(30.0)), given);
        assert_eq!([Some("12.34567"), Some("-1"), Some("x"), None].map(start), [12.346, 0.0, 0.0, 0.0]);
        assert_eq!([Some("30"), Some("Infinity")].map(start), [29.0, 0.0]);
        assert_eq!(start_of(&session(None), Some("5")), 0.0);
    }

    #[tokio::test]
    async fn a_failure_is_told_without_the_links() {
        let status = ExitStatus::from_raw(256);
        let said = async |text: &'static str| failure(first_and_last_line(text.as_bytes()).await, status);
        assert_eq!(
            said("\n [a] refused https://x.example/v?key=1\nmore\nconversion failed\n").await,
            "[a] refused <url> (then: conversion failed)"
        );
        assert_eq!((said("one").await, said(" \n").await), ("one".into(), "exit status: 1".into()));
    }
}
