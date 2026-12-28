//! Reading what a request sends: its query, and a JSON or form body.

use crate::error::{Error, Result};
use crate::js;
use bytes::Bytes;
use http::HeaderMap;
use http::header;
use http_body_util::{BodyExt, LengthLimitError, Limited};
use hyper::body::{Body, Incoming};
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::time::Duration;

const LIMIT: usize = 100 * 1024;
const TIMEOUT: Duration = Duration::from_secs(60);
const MOST_DISCARDED: usize = 64 * 1024 * 1024;
const DISCARD_TIMEOUT: Duration = Duration::from_secs(30);
const MOST_PARAMETERS: usize = 1000;

/// Fields of a query or a form. One that is repeated becomes a list.
pub fn parse_query(text: &str) -> Map<String, Value> {
    let decode = |part: &str| -> String {
        let spaced: Cow<str> = if part.contains('+') { part.replace('+', " ").into() } else { part.into() };
        percent_encoding::percent_decode_str(&spaced).decode_utf8_lossy().into_owned()
    };
    let mut fields = Map::new();
    for pair in text.split('&').filter(|pair| !pair.is_empty()).take(MOST_PARAMETERS) {
        let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
        let value = Value::String(decode(value));
        match fields.entry(decode(name)) {
            serde_json::map::Entry::Vacant(entry) => {
                entry.insert(value);
            }
            serde_json::map::Entry::Occupied(mut entry) => match entry.get_mut() {
                Value::Array(values) => values.push(value),
                first => *first = Value::Array(vec![first.take(), value]),
            },
        }
    }
    fields
}

#[derive(PartialEq)]
enum Kind {
    Json,
    Form,
}

/// Reads what is left of a body that was refused, within reason. A client that is still sending
/// would otherwise find the connection closed, and not the answer.
pub async fn discard(body: Incoming) {
    let mut body = Limited::new(body, MOST_DISCARDED);
    let read = async { while let Some(Ok(_)) = body.frame().await {} };
    let _ = tokio::time::timeout(DISCARD_TIMEOUT, read).await;
}

fn too_large() -> Error {
    Error::refused(413, "request entity too large")
}

/// Everything in a body that is no larger than it may be.
async fn contents<B>(body: B) -> Result<Bytes>
where
    B: Body,
    B::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
{
    match tokio::time::timeout(TIMEOUT, Limited::new(body, LIMIT).collect()).await {
        Err(_) => Err(Error::refused(408, "request timed out")),
        Ok(Err(error)) if error.is::<LengthLimitError>() => Err(too_large()),
        Ok(Err(_)) => Err(Error::refused(400, "request aborted")),
        Ok(Ok(body)) => Ok(body.to_bytes()),
    }
}

pub enum Sent {
    /// No body.
    Nothing,
    Fields(Value),
    /// One of a type that only a route can say what to do with. None of it has been read.
    Unread(Incoming),
}

pub async fn read(headers: &HeaderMap, mut body: Incoming) -> Result<Sent> {
    if !headers.contains_key(header::TRANSFER_ENCODING) && !headers.contains_key(header::CONTENT_LENGTH) {
        return Ok(Sent::Nothing);
    }
    let text = |name| headers.get(name).and_then(|value| value.to_str().ok()).unwrap_or("");
    let mut content_type = text(header::CONTENT_TYPE).split(';');
    let kind = match content_type.next().unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "application/json" => Kind::Json,
        "application/x-www-form-urlencoded" => Kind::Form,
        _ => return Ok(Sent::Unread(body)),
    };
    let charset = content_type.find_map(|part| {
        part.trim().to_ascii_lowercase().strip_prefix("charset=").map(|name| name.trim_matches('"').to_string())
    });
    if let Some(charset) = charset.filter(|charset| !["utf-8", "utf8"].contains(&charset.as_str())) {
        return Err(Error { status: 415, exposed: false, message: format!("unsupported charset {charset}") });
    }
    if !["", "identity"].contains(&text(header::CONTENT_ENCODING).to_ascii_lowercase().as_str()) {
        return Err(Error { status: 415, exposed: false, message: "unsupported content encoding".into() });
    }

    let is_large = text(header::CONTENT_LENGTH).parse::<usize>().is_ok_and(|length| length > LIMIT);
    let bytes = if is_large { Err(too_large()) } else { contents(&mut body).await };
    if bytes.as_ref().is_err_and(|error| error.status == 413) {
        discard(body).await;
    }
    let bytes = bytes?;
    let body = String::from_utf8_lossy(&bytes);
    let body = body.strip_prefix('\u{feff}').unwrap_or(&body);
    if kind == Kind::Form {
        if body.matches('&').count() >= MOST_PARAMETERS {
            return Err(Error { status: 413, exposed: false, message: "too many parameters".into() });
        }
        return Ok(Sent::Fields(Value::Object(parse_query(body))));
    }
    if body.is_empty() {
        return Ok(Sent::Fields(Value::Object(Map::new())));
    }
    let refused = |reason: &str| Error::refused(400, format!("The request body is not valid JSON: {reason}"));
    if !js::trim(body).starts_with(['{', '[']) {
        return Err(refused("it is neither an object nor a list"));
    }
    js::parse(body).map(Sent::Fields).map_err(|error| refused(&error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::{Empty, StreamBody};
    use hyper::body::Frame;
    use serde_json::json;
    use std::convert::Infallible;

    #[test]
    fn reads_a_query_as_express_does() {
        let query = parse_query("a=1&b=x+y%26z&a=2&c&=e&&d=%zz&a=3");
        assert_eq!(Value::Object(query), json!({"a": ["1", "2", "3"], "b": "x y&z", "c": "", "": "e", "d": "%zz"}));
    }

    #[tokio::test(start_paused = true)]
    async fn a_body_is_waited_for_only_so_long() {
        let never = futures_util::stream::pending::<std::result::Result<Frame<Bytes>, Infallible>>();
        let error = contents(StreamBody::new(never)).await.unwrap_err();
        assert_eq!((error.status, error.message.as_str()), (408, "request timed out"));
        assert!(contents(Empty::<Bytes>::new()).await.unwrap().is_empty());
    }
}
