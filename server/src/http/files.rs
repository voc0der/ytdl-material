//! Sending files, whole or the part a request asks for.

use super::{Body, Request, Response, is_fresh};
use crate::data;
use crate::error::Result;
use futures_util::StreamExt;
use http::HeaderMap;
use http::header;
use http_body_util::{BodyExt, StreamBody};
use hyper::body::Frame;
use std::fs::Metadata;
use std::io::SeekFrom;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

const CHUNK: usize = 64 * 1024;

/// What a Range header asks of a file. One that is not a single range of bytes is ignored, as
/// a server that does not understand it must.
#[derive(Debug, PartialEq)]
pub enum Part {
    Whole,
    /// The first byte and how many there are.
    Range(u64, u64),
    /// There is nothing there.
    Beyond,
}

pub fn parse_range(range: Option<&str>, size: u64) -> Part {
    let parsed = (|| {
        let (start, end) = range?.trim().strip_prefix("bytes=")?.split_once('-')?;
        let number = |digits: &str| {
            let is_number = digits.bytes().all(|byte| byte.is_ascii_digit());
            // One too long to count is past the end of anything.
            is_number.then(|| if digits.is_empty() { None } else { Some(digits.parse().unwrap_or(u64::MAX)) })
        };
        Some((number(start)?, number(end)?))
    })();
    let (start, end) = match parsed {
        None | Some((None, None)) => return Part::Whole,
        Some((None, Some(0))) => return Part::Beyond,
        Some((None, Some(length))) => (size.saturating_sub(length), u64::MAX),
        Some((Some(start), end)) => (start, end.unwrap_or(u64::MAX)),
    };
    if start >= size || start > end {
        return Part::Beyond;
    }
    Part::Range(start, end.min(size - 1) - start + 1)
}

/// The bytes of an open file from one position on, read as they are sent.
async fn stream(mut file: File, start: u64, length: u64) -> Result<Body> {
    if start > 0 {
        file.seek(SeekFrom::Start(start)).await?;
    }
    let chunks = ReaderStream::with_capacity(file.take(length), CHUNK);
    Ok(Body::Stream(Some(length), StreamBody::new(chunks.map(|chunk| chunk.map(Frame::data))).boxed_unsync()))
}

/// Answers with a media file. The caller has checked who asks and that it may be served.
pub async fn send_media(request: &Request, path: &Path, content_type: &str) -> Result<Response> {
    let file = File::open(path).await?;
    let size = file.metadata().await?.len();
    let mut response = Response::empty(200).with(header::ACCEPT_RANGES, "bytes");
    let (start, length) = match parse_range(request.header("range"), size) {
        Part::Beyond => return Ok(response.with_status(416).with(header::CONTENT_RANGE, format!("bytes */{size}"))),
        Part::Whole => (0, size),
        Part::Range(start, length) => {
            let range = format!("bytes {start}-{}/{size}", start + length - 1);
            response = response.with_status(206).with(header::CONTENT_RANGE, range);
            (start, length)
        }
    };
    response.body = stream(file, start, length).await?;
    Ok(response.with(header::CONTENT_TYPE, content_type))
}

fn validators(metadata: &Metadata) -> HeaderMap {
    // Rounded, as JavaScript does.
    let modified_ms = metadata.mtime() * 1000 + (metadata.mtime_nsec() + 500_000) / 1_000_000;
    let mut headers = Response::empty(200)
        .with(header::ETAG, format!("W/\"{:x}-{:x}\"", metadata.len(), modified_ms))
        .with(header::ACCEPT_RANGES, "bytes")
        .with(header::CACHE_CONTROL, "public, max-age=0")
        .headers;
    let modified = metadata.modified().ok().and_then(|modified| httpdate::fmt_http_date(modified).parse().ok());
    headers.extend(modified.map(|modified| (header::LAST_MODIFIED, modified)));
    headers
}

/// Whether a range still means what it did when the client got the rest of the file.
fn range_is_current(request: &Request, headers: &HeaderMap) -> bool {
    let Some(condition) = request.header("if-range") else { return true };
    let given = |name| headers.get(name).and_then(|value: &http::HeaderValue| value.to_str().ok());
    if condition.contains('"') {
        return given(header::ETAG) == Some(condition);
    }
    let date = |value| httpdate::parse_http_date(value).ok();
    match (given(header::LAST_MODIFIED).and_then(date), date(condition)) {
        (Some(modified), Some(known)) => modified <= known,
        _ => false,
    }
}

/// Answers with a file as `res.sendFile` does, or None when there is no regular file there.
/// A type in the extra headers wins over the one the name stands for.
pub async fn send_file(request: &Request, path: &Path, extra: HeaderMap) -> Result<Option<Response>> {
    let Ok(file) = File::open(path).await else { return Ok(None) };
    let metadata = file.metadata().await?;
    if !metadata.is_file() {
        return Ok(None);
    }
    let mut response = Response::empty(200);
    response.headers = validators(&metadata);
    let content_type = data::mime_content_type(&path.to_string_lossy()).unwrap_or("application/octet-stream");
    response = response.with(header::CONTENT_TYPE, content_type);
    response.headers.extend(extra);

    if request.is_read() && is_fresh(&request.headers, &response.headers) {
        response.headers.remove(header::CONTENT_TYPE);
        return Ok(Some(response.with_status(304)));
    }
    let size = metadata.len();
    let range = request.header("range").filter(|_| range_is_current(request, &response.headers));
    let (start, length) = match parse_range(range, size) {
        Part::Beyond => {
            return Ok(Some(Response::empty(416).with(header::CONTENT_RANGE, format!("bytes */{size}"))));
        }
        Part::Whole => (0, size),
        Part::Range(start, length) => {
            let range = format!("bytes {start}-{}/{size}", start + length - 1);
            response = response.with_status(206).with(header::CONTENT_RANGE, range);
            (start, length)
        }
    };
    response.body = stream(file, start, length).await?;
    Ok(Some(response))
}

/// Answers with a file of the interface, or None when the path is not one of them.
pub async fn send_public(request: &Request, public: &Path) -> Result<Option<Response>> {
    if !request.is_read() {
        return Ok(None);
    }
    let Ok(path) = super::decode_component(&request.path) else { return Ok(None) };
    // Nothing hidden, and nothing that climbs out of the folder.
    if path.contains(['\0', '\\']) || path.split('/').any(|part| part.starts_with('.')) {
        return Ok(None);
    }
    let mut file = public.join(path.trim_start_matches('/'));
    if tokio::fs::metadata(&file).await.is_ok_and(|metadata| metadata.is_dir()) {
        if !path.ends_with('/') {
            let location = format!("{}/{}", collapse_slashes(&request.path), request.raw_query);
            return Ok(Some(Response::empty(301).with(header::LOCATION, location)));
        }
        file.push("index.html");
    }
    send_file(request, &file, HeaderMap::new()).await
}

/// A path that starts with two slashes would be read as another host's.
fn collapse_slashes(path: &str) -> String {
    format!("/{}", path.trim_start_matches('/'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{TempDir, request};

    #[test]
    fn reads_ranges() {
        for (range, part) in [
            ("bytes=0-", Part::Range(0, 10)),
            ("bytes=2-4", Part::Range(2, 3)),
            ("bytes=2-400", Part::Range(2, 8)),
            ("bytes=-3", Part::Range(7, 3)),
            ("bytes=-30", Part::Range(0, 10)),
            ("bytes=-0", Part::Beyond),
            ("bytes=10-", Part::Beyond),
            ("bytes=5-2", Part::Beyond),
            ("bytes=99999999999999999999999-", Part::Beyond),
            ("bytes=-", Part::Whole),
            ("bytes=0-1,3-4", Part::Whole),
            ("items=0-1", Part::Whole),
            ("bytes=a-1", Part::Whole),
        ] {
            assert_eq!(parse_range(Some(range), 10), part, "{range}");
        }
        assert_eq!(parse_range(Some("bytes=0-"), 0), Part::Beyond);
        assert_eq!(parse_range(None, 0), Part::Whole);
    }

    #[tokio::test]
    async fn a_folder_is_not_sent() {
        let dir = TempDir::new();
        std::fs::write(dir.path().join("a.txt"), "a").unwrap();
        let send = async |path: &Path| send_file(&request("/", &[]), path, HeaderMap::new()).await.unwrap().is_some();
        assert!(send(&dir.path().join("a.txt")).await);
        assert!(!send(dir.path()).await && !send(&dir.path().join("b.txt")).await);
    }
}
