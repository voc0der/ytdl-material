//! Links that play one file and do nothing else, for a player that has no session. They are kept
//! in memory, so that a restart ends them all.

use super::{copies, files, source};
use crate::app::App;
use crate::auth::Access;
use crate::auth::tokens;
use crate::db::Filter;
use crate::error::Result;
use crate::http::{Playback, Request, Response};
use crate::js::{self, Fields};
use crate::media::{Kind, paths};
use http::{Method, header};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

const LIFETIME_MS: i64 = 6 * 60 * 60 * 1000;
const MOST: usize = 1000;

#[derive(Clone)]
struct Grant {
    uid: String,
    owner: Option<String>,
    multi_user: bool,
    expires: i64,
    transcode: bool,
}

static GRANTS: LazyLock<Mutex<HashMap<String, Grant>>> = LazyLock::new(Mutex::default);

/// Those that have not run out.
fn grants() -> MutexGuard<'static, HashMap<String, Grant>> {
    let mut grants = GRANTS.lock().unwrap_or_else(PoisonError::into_inner);
    let now = js::now_ms();
    grants.retain(|_, grant| grant.expires > now);
    grants
}

fn is_video_id(text: &str) -> bool {
    text.len() == 11 && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
}

/// The video with an id on the site it came from, and not a clip of it.
async fn by_video_id(app: &App, id: &str, owner: Option<&str>) -> Result<Option<Value>> {
    let is_it = |file: &Value| {
        if !file.field("isAudio").is_some_and(|is_audio| is_audio == &Value::Bool(false)) || source::is_clip(file) {
            return false;
        }
        match source::Source::of_url(file.text("url").unwrap_or(""), Kind::Video) {
            Some(source) => source.extractor == "youtube" && source.id == id,
            None => {
                let extractor = file.text("source_extractor").unwrap_or("").to_lowercase();
                extractor == "youtube" && file.text("source_id") == Some(id)
            }
        }
    };
    let filter = super::scoped(app, Filter::by("isAudio", false), owner);
    let known = app.db.find("files", &filter.clone().and("source_id", id)).await?;
    if let Some(file) = known.into_iter().find(is_it) {
        return Ok(Some(file));
    }
    // From before the id was kept: it is only in the address.
    Ok(app.db.find("files", &filter).await?.into_iter().find(is_it))
}

fn is_playable(app: &App, file: &Value) -> bool {
    let is_video = file.field("isAudio") == Some(&Value::Bool(false));
    is_video && file.filled("path").is_some_and(|path| paths::is_servable(app.config, path, file.filled("user_uid")))
}

/// Makes a link, for a file named by its uid or by its id on the site it came from.
pub async fn create(app: &'static App, request: &Request) -> Result<Response> {
    let (multi_user, owner) = (app.config.multi_user(), request.user_uid());
    // Everyone has files of their own there, and no other.
    let is_known = !multi_user || owner.is_some();
    let Some(()) = is_known.then_some(()) else { return Ok(Response::status(401).uncached()) };
    let nothing = Value::Null;
    let body = request.body().unwrap_or(&nothing);
    let file = match (body.field("uid"), body.field("youtube_id")) {
        (Some(Value::String(uid)), None) if !uid.is_empty() => files::get(app, uid, owner).await?,
        (None, Some(Value::String(id))) if is_video_id(id) => by_video_id(app, id, owner).await?,
        _ => return Ok(Response::status(400).uncached()),
    };
    let transcode = match body.field("transcode") {
        None => false,
        Some(Value::Bool(transcode)) => *transcode,
        Some(_) => return Ok(Response::status(400).uncached()),
    };
    let is_callers = |file: &Value| !multi_user || file.text("user_uid") == owner;
    let Some(file) = file.filter(|file| is_callers(file) && is_playable(app, file)) else {
        return Ok(Response::status(404).uncached());
    };

    let uid = file.text("uid").unwrap_or("").to_string();
    let (token, expires) = (tokens::random_text(), js::now_ms() + LIFETIME_MS);
    {
        let mut grants = grants();
        if grants.len() >= MOST {
            return Ok(Response::status(503).uncached());
        }
        let owner = file.text("user_uid").map(String::from);
        grants.insert(token.clone(), Grant { uid: uid.clone(), owner, multi_user, expires, transcode });
    }
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("uid", &uid)
        .append_pair("playback_token", &token)
        .finish();
    let mut answer = json!({"uid": uid, "expires_at": expires, "stream_path": format!("/api/stream?{query}")});
    if transcode {
        // Only now that there is a link, so that the copy is not taken for one nobody needs.
        let ready = copies::request(app, &uid, file.text("path").unwrap_or(""));
        answer["transcode"] = true.into();
        answer["ready"] = ready.into();
    }
    Ok(Response::json(answer).uncached())
}

/// An answer to a request with a link's token, which is nobody else's.
pub fn private(response: Response) -> Response {
    response.with(header::CACHE_CONTROL, "private, no-store").with(header::REFERRER_POLICY, "no-referrer")
}

/// Lets a request with a link's token at the one file it is for, and at nothing else.
pub async fn authorize(app: &App, request: &mut Request) -> Result<Access> {
    let refused = |status| Ok(Access::Refused(private(Response::status(status))));
    let grant = request.query.text("playback_token").and_then(|token| grants().get(token).cloned());
    let Some(Grant { uid, owner, multi_user, transcode, .. }) = grant else { return refused(401) };
    let names_more =
        ["uuid", "sub_id", "jwt", "playlist_id", "library"].iter().any(|name| request.query.contains_key(*name));
    let is_for_this = [Method::GET, Method::HEAD].contains(&request.method)
        && request.path == "/api/stream"
        && request.query.text("uid") == Some(&uid);
    if !is_for_this || names_more || multi_user != app.config.multi_user() {
        return refused(403);
    }
    // Asked again each time, so that deleting or moving the file ends the link.
    let file = files::get(app, &uid, owner.as_deref()).await?;
    let is_same =
        |file: &Value| file.text("user_uid") == owner.as_deref() && file.field("isAudio") == Some(&Value::Bool(false));
    if !file.as_ref().is_some_and(is_same) {
        return refused(404);
    }
    request.playback = Some(Playback { owner, uid, transcode });
    Ok(Access::Granted)
}

/// Removes the copies made for links that have all run out.
pub fn remove_old_copies(app: &App) -> Result<()> {
    // Held to the end, so that no link is made for a copy as it goes.
    let grants = grants();
    let in_use = grants.values().filter(|grant| grant.transcode).map(|grant| grant.uid.clone()).collect();
    copies::remove_old(app, Duration::from_millis(LIFETIME_MS as u64), in_use)
}
