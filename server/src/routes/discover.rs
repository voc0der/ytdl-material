//! Finding videos, and playing links without downloading them.

use super::routes;
use crate::app::App;
use crate::auth::Guard;
use crate::error::{Error, Result};
use crate::http::{Request, Response};
use crate::js::{self, Fields};
use crate::{discover, downloads, log, remote};
use serde_json::{Value, json};

routes! {
    POST "/api/searchVideos" Guard::SIGNED_IN => search;
    POST "/api/createStream" Guard::SIGNED_IN => create_stream;
    GET "/api/streamRemote/:id" Guard::SIGNED_IN => remote::serve;
    POST "/api/getDiscoverOptions" Guard::SIGNED_IN => options;
    POST "/api/discover" Guard::SIGNED_IN => browse;
}

const LONGEST_QUERY: usize = 200;
const RESULTS: usize = 5;

async fn search(app: &'static App, request: Request) -> Result<Response> {
    let query = js::trim(request.body()?.text("query").unwrap_or(""));
    if query.is_empty() || query.encode_utf16().count() > LONGEST_QUERY {
        return Ok(Response::status(400));
    }
    let Some(found) = downloads::search(app, &format!("ytsearch{RESULTS}:{query}"), None).await else {
        return Ok(Response::status(500));
    };
    let results = found.iter().map(|entry| {
        let first = |names: [&str; 2]| names.iter().map(|name| entry.value(name)).find(js::truthy);
        let pictures = entry.list("thumbnails").iter().rev();
        json!({
            "id": entry.value("id"),
            "title": Some(entry.value("title")).filter(js::truthy),
            "channelTitle": first(["channel", "uploader"]),
            "thumbnailUrl": pictures.map(|picture| picture.value("url")).find(js::truthy),
            "videoUrl": first(["url", "webpage_url"]),
        })
    });
    Ok(Response::json(json!({"results": results.collect::<Vec<_>>()})))
}

/// What these pages show when there is nothing to show.
fn problem(status: u16, message: &str) -> Response {
    Response::json(json!({"error": message})).with_status(status)
}

fn answer(result: Result<Value>, otherwise: &str) -> Response {
    match result {
        Ok(value) => Response::json(value),
        Err(Error { exposed: true, status, message }) => problem(status, &message),
        Err(error) => {
            log::error(format!("{otherwise} {error}"));
            problem(500, otherwise)
        }
    }
}

async fn create_stream(app: &'static App, request: Request) -> Result<Response> {
    let stream = remote::create(app, request.body()?, request.user_uid()).await;
    Ok(answer(stream.map(|stream| json!({"stream": stream})), "Could not start the stream."))
}

/// Discover answers as if it did not exist until it is turned on, and so does Live.
fn refusal(app: &App, setting: &str, name: &str) -> Option<Response> {
    (!app.config.is_on(setting)).then(|| problem(404, &format!("{name} is turned off.")))
}

async fn options(app: &'static App, _: Request) -> Result<Response> {
    let refusal = refusal(app, "ytdl_discover_enabled", "Discover");
    Ok(refusal.unwrap_or_else(|| Response::json(discover::options(app.config))))
}

async fn browse(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body.as_ref().unwrap_or(&Value::Null);
    let refusal = match body.text("feed") {
        Some("live") => refusal(app, "ytdl_discover_live", "Live"),
        _ => refusal(app, "ytdl_discover_enabled", "Discover"),
    };
    if let Some(refusal) = refusal {
        return Ok(refusal);
    }
    Ok(answer(discover::discover(app, body, request.user_uid()).await, "Discover failed."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_refusal_is_told_in_its_own_words() {
        let status = |error: Error| answer(Err(error), "Discover failed.").status;
        assert_eq!(status(Error::refused(409, "It needs cookies.")), 409);
        assert_eq!(status(Error::new("the disk is full")), 500);
    }
}
