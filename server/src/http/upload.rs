//! Reading a file that a request uploads.

use super::{Request, body};
use crate::error::{Error, Result};
use http_body_util::BodyExt;
use multer::Multipart;
use std::time::Duration;

/// As long as a slow connection may take over an upload.
const TIMEOUT: Duration = Duration::from_secs(300);

fn unreadable(error: multer::Error) -> Error {
    Error::refused(400, format!("The upload could not be read: {error}"))
}

/// The one file of a form, held in memory, or None when there is none. The guard of the route
/// has run by the time this reads anything.
pub async fn file(request: &mut Request, name: &str, most: usize) -> Result<Option<Vec<u8>>> {
    let boundary = request.header("content-type").and_then(|value| multer::parse_boundary(value).ok());
    let (Some(mut incoming), Some(boundary)) = (request.upload.take(), boundary) else { return Ok(None) };
    let form = Multipart::new((&mut incoming).into_data_stream(), boundary);
    let read = tokio::time::timeout(TIMEOUT, read(form, name, most)).await;
    let read = read.unwrap_or_else(|_| Err(Error::refused(408, "The upload took too long")));
    if read.is_err() {
        // Refused while it was still being sent. A client reads the answer once it is done.
        body::discard(incoming).await;
    }
    read
}

async fn read(mut form: Multipart<'_>, name: &str, most: usize) -> Result<Option<Vec<u8>>> {
    let mut found = None;
    while let Some(mut field) = form.next_field().await.map_err(unreadable)? {
        // Without a file name it is an ordinary field, which nothing here reads.
        let is_file = field.file_name().is_some();
        if is_file && (field.name() != Some(name) || found.is_some()) {
            return Err(Error::refused(400, "Unexpected field"));
        }
        let mut contents = Vec::new();
        while let Some(chunk) = field.chunk().await.map_err(unreadable)? {
            if contents.len() + chunk.len() > most {
                return Err(Error::refused(413, if is_file { "File too large" } else { "Field value too long" }));
            }
            contents.extend_from_slice(&chunk);
        }
        if is_file {
            found = Some(contents);
        }
    }
    Ok(found)
}
