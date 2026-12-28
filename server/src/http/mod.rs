//! Requests and responses, as the routes see them.

mod body;
pub mod client;
pub mod files;
pub mod ip;
pub mod limit;
pub mod server;
pub mod upload;

use crate::error::{Error, Result};
use crate::js::{self, Fields};
use base64::Engine;
use bytes::Bytes;
use futures_util::StreamExt;
use http::header::{self, HeaderMap, HeaderName, HeaderValue};
use http::{Method, StatusCode};
use http_body_util::combinators::UnsyncBoxBody;
use hyper::body::Incoming;
use serde_json::{Map, Value};
use sha1::Digest;
use std::io;
use std::net::IpAddr;

/// Whether a path is a mount point or something below it, as `app.use(mount)` sees it.
pub fn is_under(path: &str, mount: &str) -> bool {
    path.get(..mount.len()).is_some_and(|start| start.eq_ignore_ascii_case(mount))
        && matches!(path.as_bytes().get(mount.len()), None | Some(b'/'))
}

pub struct Request {
    pub method: Method,
    /// The path as sent, without the query.
    pub path: String,
    /// The query as sent, with its question mark, or empty.
    pub raw_query: String,
    pub query: Map<String, Value>,
    pub headers: HeaderMap,
    /// None when the request has no body, or one of a type that is not read.
    pub body: Option<Value>,
    /// A body of a type that is not read ahead of the route, for the route to read.
    pub upload: Option<Incoming>,
    /// Whether the client's connection is encrypted, as far as can be told.
    pub secure: bool,
    /// The machine that opened the connection.
    pub peer: IpAddr,
    /// The client, once trusted proxies are looked past.
    pub ip: String,
    pub params: Vec<(&'static str, String)>,

    /// The account the request acts for, once a guard has established it.
    pub user: Option<Value>,
    /// The account that signed in, when it acts for another.
    pub actor: Option<Value>,
    /// What the user may do, when their own record does not decide it.
    pub permissions: Option<Vec<String>>,
    /// A share link was checked, and opens what the request asks for.
    pub shared: bool,
    pub with_api_token: bool,
    pub with_admin_key: bool,
    /// When the sign-in that a session token belongs to began.
    pub signed_in_at: Option<i64>,
    /// Another account's library, checked to be shared.
    pub library_owner: Option<String>,
    /// A playback link was checked, and names this owner and file.
    pub playback: Option<Playback>,
}

#[derive(Clone)]
pub struct Playback {
    pub owner: Option<String>,
    pub uid: String,
    /// Whether it plays the copy that was made for it, and never the file itself.
    pub transcode: bool,
}

impl Request {
    /// The body, for a handler that cannot do without one.
    pub fn body(&self) -> Result<&Value> {
        self.body.as_ref().ok_or_else(|| Error::missing("body"))
    }

    pub fn is_read(&self) -> bool {
        self.method == Method::GET || self.method == Method::HEAD
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name)?.to_str().ok()
    }

    pub fn param(&self, name: &str) -> &str {
        self.params.iter().find(|(known, _)| *known == name).map_or("", |(_, value)| value)
    }

    /// The uid of the account the request acts for.
    pub fn user_uid(&self) -> Option<&str> {
        self.user.as_ref()?.text("uid")
    }

    pub fn is_admin(&self) -> bool {
        self.user.as_ref().is_some_and(|user| user.text("role") == Some("admin"))
    }

    /// Whose records a read route answers from.
    pub fn library_uid(&self) -> Option<&str> {
        self.library_owner.as_deref().or_else(|| self.user_uid())
    }

    /// Whether the best answer for the client is a page, given that it could also have JSON or XML.
    pub fn prefers_html(&self) -> bool {
        let Some(accept) = self.header("accept") else { return true };
        preferred(accept, &["text/html", "application/json", "application/xml"]) == Some(0)
    }
}

/// Which of the offered types an Accept header likes best.
fn preferred(accept: &str, offered: &[&str]) -> Option<usize> {
    let ranges: Vec<(&str, f64)> = accept
        .split(',')
        .map(|range| {
            let mut parts = range.split(';').map(str::trim);
            let kind = parts.next().unwrap_or("");
            let quality = parts.find_map(|part| part.strip_prefix("q=")?.parse().ok());
            (kind, quality.unwrap_or(1.0))
        })
        .collect();
    // For each offer the most specific range that covers it decides.
    let best = offered.iter().enumerate().filter_map(|(at, offer)| {
        let (kind, _) = offer.split_once('/')?;
        let covering = ranges.iter().enumerate().filter_map(|(order, (range, quality))| {
            let specific = match range.split_once('/')? {
                _ if range.eq_ignore_ascii_case(offer) => 2,
                (range_kind, "*") if range_kind.eq_ignore_ascii_case(kind) => 1,
                ("*", "*") => 0,
                _ => return None,
            };
            Some((specific, *quality, order))
        });
        let (specific, quality, order) =
            covering.max_by_key(|(specific, _, order)| (*specific, std::cmp::Reverse(*order)))?;
        (quality > 0.0).then_some((quality, specific, std::cmp::Reverse(order), std::cmp::Reverse(at)))
    });
    let best = best.max_by(|left, right| {
        left.0.total_cmp(&right.0).then(left.1.cmp(&right.1)).then(left.2.cmp(&right.2)).then(left.3.cmp(&right.3))
    });
    best.map(|(_, _, _, at)| at.0)
}

pub type ByteStream = UnsyncBoxBody<Bytes, io::Error>;

pub enum Body {
    Bytes(Bytes),
    /// A length, when it is known, and what is read as it is sent.
    Stream(Option<u64>, ByteStream),
}

pub struct Response {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: Body,
    /// Whether the body is given an ETag, and a client that has it already is told so.
    pub tagged: bool,
}

const JSON: &str = "application/json; charset=utf-8";
const HTML: &str = "text/html; charset=utf-8";
const TEXT: &str = "text/plain; charset=utf-8";

impl Response {
    pub fn empty(status: u16) -> Self {
        Self {
            status: StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            headers: HeaderMap::new(),
            body: Body::Bytes(Bytes::new()),
            tagged: false,
        }
    }

    fn sent(content_type: &str, body: impl Into<Bytes>) -> Self {
        let mut response = Self::empty(200).with(header::CONTENT_TYPE, content_type);
        response.body = Body::Bytes(body.into());
        response.tagged = true;
        response
    }

    pub fn json(value: Value) -> Self {
        Self::sent(JSON, js::stringify(&value))
    }

    /// `{success: false, error}`, which is how most routes say why not.
    pub fn refusal(status: u16, error: &str) -> Self {
        Self::json(serde_json::json!({"success": false, "error": error})).with_status(status)
    }

    pub fn html(text: impl Into<Bytes>) -> Self {
        Self::sent(HTML, text)
    }

    pub fn text(text: impl Into<Bytes>) -> Self {
        Self::sent(TEXT, text)
    }

    /// Just a status, with its name as the body.
    pub fn status(status: u16) -> Self {
        let name = StatusCode::from_u16(status).ok().and_then(|status| status.canonical_reason()).unwrap_or("");
        Self::text(name).with_status(status)
    }

    pub fn with_status(mut self, status: u16) -> Self {
        self.status = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        self
    }

    /// Leads to an address, with a line that says so in the form the client likes, as Express does.
    pub fn redirect(request: &Request, status: u16, location: &str) -> Self {
        let response = Self::empty(status);
        let name = response.status.canonical_reason().unwrap_or("");
        let kind = match request.header("accept") {
            None => Some(0),
            Some(accept) => preferred(accept, &["text/plain", "text/html"]),
        };
        let mut response = match kind {
            Some(0) => Self::text(format!("{name}. Redirecting to {location}")),
            Some(_) => Self::html(format!(
                "<!DOCTYPE html><head><title>{name}</title></head><body><p>{name}. Redirecting to {}</p></body>",
                escape(location)
            )),
            None => response,
        };
        response.tagged = false;
        response.with_status(status).with(header::LOCATION, location).with(header::VARY, "Accept")
    }

    /// A line without a type, which is how a sign-in is refused.
    pub fn untyped(status: u16) -> Self {
        let mut response = Self::status(status);
        response.headers.clear();
        response.tagged = false;
        response
    }

    /// Sets a header. A value that cannot be one, such as a name with a line break, is left out.
    pub fn with(mut self, name: HeaderName, value: impl AsRef<str>) -> Self {
        if let Ok(value) = HeaderValue::from_bytes(value.as_ref().as_bytes()) {
            self.headers.insert(name, value);
        }
        self
    }

    /// For an answer that nothing on the way may keep.
    pub fn uncached(self) -> Self {
        self.with(header::CACHE_CONTROL, "no-store")
    }

    /// The answer to a failed route. Only a message that describes the request is sent back.
    pub fn failure(error: &Error) -> Self {
        if error.status >= 500 {
            crate::log::error(&error.message);
        }
        let status = StatusCode::from_u16(error.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let message = if error.exposed { &error.message } else { status.canonical_reason().unwrap_or("Error") };
        Self::refusal(status.as_u16(), message)
    }
}

/// Text as HTML holds it.
pub fn escape(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for char in text.chars() {
        match char {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#39;"),
            char => escaped.push(char),
        }
    }
    escaped
}

/// The weak ETag Express gives a body.
fn etag_of(body: &[u8]) -> String {
    let digest = base64::engine::general_purpose::STANDARD.encode(sha1::Sha1::digest(body));
    format!("W/\"{:x}-{}\"", body.len(), &digest[..27])
}

/// Whether the client's copy is still good, going by the headers it sent with the request.
pub fn is_fresh(request: &HeaderMap, response: &HeaderMap) -> bool {
    let sent = |name: HeaderName| request.get(name).and_then(|value| value.to_str().ok());
    let given = |name: HeaderName| response.get(name).and_then(|value| value.to_str().ok());
    if sent(header::CACHE_CONTROL).is_some_and(|value| value.split(',').any(|part| part.trim() == "no-cache")) {
        return false;
    }
    if let Some(known) = sent(header::IF_NONE_MATCH) {
        let bare = |tag: &str| tag.trim().trim_start_matches("W/").to_string();
        return known.trim() == "*"
            || given(header::ETAG).is_some_and(|tag| known.split(',').any(|known| bare(known) == bare(tag)));
    }
    let date = |value: Option<&str>| value.and_then(|value| httpdate::parse_http_date(value).ok());
    match (date(sent(header::IF_MODIFIED_SINCE)), date(given(header::LAST_MODIFIED))) {
        (Some(since), Some(modified)) => modified <= since,
        _ => false,
    }
}

/// Reads the body as it comes, for one that is passed through an encoder.
fn into_reader(body: ByteStream) -> impl tokio::io::AsyncRead + Send + 'static {
    let data = http_body_util::BodyExt::into_data_stream(body);
    tokio_util::io::StreamReader::new(data.map(|part| part.map_err(io::Error::other)))
}

/// `decodeURIComponent(text)`
pub fn decode_component(text: &str) -> Result<String> {
    let bytes = text.as_bytes();
    let whole = bytes
        .iter()
        .enumerate()
        .filter(|(_, byte)| **byte == b'%')
        .all(|(at, _)| bytes.get(at + 1..at + 3).is_some_and(|digits| digits.iter().all(u8::is_ascii_hexdigit)));
    let decoded = percent_encoding::percent_decode_str(text).decode_utf8().ok().filter(|_| whole);
    decoded.map(Into::into).ok_or_else(|| Error { status: 400, exposed: false, message: "URI malformed".into() })
}

/// What `encodeURIComponent` leaves alone, besides letters and digits.
const COMPONENT: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

/// `encodeURIComponent(text)`
pub fn encode_component(text: &str) -> String {
    percent_encoding::utf8_percent_encode(text, COMPONENT).to_string()
}

/// The header that has a browser save an answer under a name.
pub fn attachment(name: &str) -> String {
    let name = name.rsplit('/').next().unwrap_or(name);
    let is_ascii = name.bytes().all(|byte| matches!(byte, b' '..=b'~'));
    // A reader could take one of these for an encoded character.
    let has_escape =
        name.split('%').skip(1).any(|rest| rest.len() >= 2 && rest.as_bytes()[..2].iter().all(u8::is_ascii_hexdigit));
    let plain = |char: char| match char {
        ' '..='~' => char.to_string(),
        char => "?".repeat(char.len_utf16()),
    };
    let quoted = name.chars().map(plain).collect::<String>().replace('\\', "\\\\").replace('"', "\\\"");
    let is_token = |byte: u8| byte.is_ascii_alphanumeric() || b"!#$%&'*+.^_`|~-".contains(&byte);
    let mut header = match !quoted.is_empty() && quoted.bytes().all(is_token) {
        true => format!("attachment; filename={quoted}"),
        false => format!("attachment; filename=\"{quoted}\""),
    };
    if !is_ascii || has_escape {
        let encoded = encode_component(name).replace('\'', "%27").replace('(', "%28").replace(')', "%29");
        header += &format!("; filename*=UTF-8''{}", encoded.replace('*', "%2A"));
    }
    header
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::request;

    #[test]
    fn names_a_download_for_every_browser() {
        for (name, header) in [
            ("a.zip", "filename=a.zip"),
            ("My list.zip", "filename=\"My list.zip\""),
            ("a/b \"c\" \\.zip", "filename=\"b \\\"c\\\" \\\\.zip\""),
            ("Käse (1).zip", "filename=\"K?se (1).zip\"; filename*=UTF-8''K%C3%A4se%20%281%29.zip"),
            ("100%25.zip", "filename=100%25.zip; filename*=UTF-8''100%2525.zip"),
            ("🎵.zip", "filename=\"??.zip\"; filename*=UTF-8''%F0%9F%8E%B5.zip"),
        ] {
            assert_eq!(attachment(name), format!("attachment; {header}"), "{name}");
        }
    }

    #[test]
    fn mounts_end_at_a_slash() {
        assert!(is_under("/api", "/api") && is_under("/API/x", "/api"));
        assert!(!is_under("/apis", "/api") && !is_under("/ap", "/api") && !is_under("/apé", "/api"));
    }

    #[test]
    fn chooses_a_page_as_express_does() {
        let html = |accept| preferred(accept, &["text/html", "application/json", "application/xml"]) == Some(0);
        assert!(html("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"));
        assert!(html("*/*"));
        assert!(!html("application/json, text/plain, */*"));
        assert!(!html("text/html;q=0.5, application/json"));
        assert!(!html("image/png"));
    }

    #[test]
    fn tags_match_express() {
        assert_eq!(etag_of(b""), "W/\"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk\"");
    }

    #[test]
    fn components_round_trip() {
        assert_eq!(encode_component("a b/é&(x)"), "a%20b%2F%C3%A9%26(x)");
        assert_eq!(decode_component("a%20b%2F%C3%A9").unwrap(), "a b/é");
        assert!(decode_component("100%").is_err() && decode_component("%ff").is_err());
    }

    #[test]
    fn a_header_that_cannot_be_one_is_left_out() {
        let response = Response::empty(200).with(header::LOCATION, "/a\nSet-Cookie: b").with(header::VARY, "Accept");
        assert_eq!((response.headers.get(header::LOCATION), response.headers.len()), (None, 1));
    }

    #[test]
    fn a_redirect_says_so_in_the_form_the_client_likes() {
        let body = |headers| {
            let response = Response::redirect(&request("/a", headers), 301, "/a?<b>");
            assert_eq!(response.status.as_u16(), 301);
            assert_eq!(response.headers[header::LOCATION], "/a?<b>");
            let Body::Bytes(body) = response.body else { panic!("it is not a stream") };
            String::from_utf8(body.to_vec()).unwrap()
        };
        assert_eq!(body(&[]), "Moved Permanently. Redirecting to /a?<b>");
        assert!(body(&[("accept", "text/html")]).contains("<p>Moved Permanently. Redirecting to /a?&lt;b&gt;</p>"));
        assert_eq!(body(&[("accept", "application/json")]), "");
    }

    #[test]
    fn a_client_can_ask_for_a_new_copy() {
        let known = [("if-none-match", "\"a\"")];
        let answer = Response::empty(200).with(header::ETAG, "W/\"a\"").headers;
        assert!(is_fresh(&request("/", &known).headers, &answer));
        assert!(!is_fresh(&request("/", &[known[0], ("cache-control", "max-age=0, no-cache")]).headers, &answer));
    }
}
