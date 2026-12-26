//! Sharing: the links to files and playlists, and when each ends.

use super::owned;
use crate::app::App;
use crate::config::Config;
use crate::db::{Filter, Test};
use crate::error::Result;
use crate::js::{self, Fields};
use crate::log;
use rand::RngExt;
use serde_json::{Map, Value, json};
use std::cmp::Ordering;
use std::collections::HashMap;

/// Letters and digits only: some chat apps leave a trailing - or _ off a link.
const LETTERS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
/// 65 bits, which is too many to guess and too many for two records ever to draw the same.
const ID_LENGTH: usize = 11;
const DAY_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;
/// A hundred years. Far enough on, a time is no longer one that JavaScript can hold.
const LONGEST_DAYS: f64 = 36500.0;
pub const BURN_LINKS: &str = "burn_links";

/// What can be shared, by what the API calls it.
struct Source {
    name: &'static str,
    table: &'static str,
    key: &'static str,
    title: &'static str,
    audio: &'static str,
}

const SOURCES: [Source; 2] = [
    Source { name: "file", table: "files", key: "uid", title: "title", audio: "isAudio" },
    Source { name: "playlist", table: "playlists", key: "id", title: "name", audio: "audio_only" },
];

pub fn random_id(length: usize) -> String {
    let mut random = rand::rng();
    (0..length).map(|_| LETTERS[random.random_range(0..LETTERS.len())] as char).collect()
}

pub fn new_id() -> String {
    random_id(ID_LENGTH)
}

fn is_id(text: &str) -> bool {
    text.len() == ID_LENGTH && text.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

pub fn has_expired(expires: Option<&Value>) -> bool {
    js::finite(expires).is_some_and(|expires| expires <= js::now_ms() as f64)
}

/// Whether a file or playlist is shared now. Whatever lets somebody in on a share asks this, and
/// never whether sharing is on: past its date there is no share.
pub fn is_shared(record: &Value) -> bool {
    record.is_truthy("sharingEnabled") && !has_expired(record.field("share_expires"))
}

/// The latest a link made now may last until, if the settings limit links.
fn latest_expiry(config: &Config) -> Option<f64> {
    let days = js::to_number(&config.get("ytdl_share_expiry_days"));
    (days > 0.0).then(|| js::now_ms() as f64 + days.min(LONGEST_DAYS) * DAY_MS)
}

/// Whether a request may ask for this: a time still to come, or none.
pub fn is_expiry(value: Option<&Value>) -> bool {
    let Some(value) = value.filter(|value| !value.is_null()) else { return true };
    let now = js::now_ms() as f64;
    js::finite(Some(value)).is_some_and(|time| time > now && time <= now + LONGEST_DAYS * DAY_MS)
}

/// When a link ends: when it was asked to, but never later than the settings allow.
pub fn limit_expiry(config: &Config, expires: Option<&Value>) -> Value {
    let asked = js::finite(expires);
    match latest_expiry(config) {
        Some(latest) => js::number(asked.map_or(latest, |asked| asked.min(latest))),
        None => asked.map_or(Value::Null, js::number),
    }
}

/// Turns sharing on until a time, or off. Says whether there was something to change: what is
/// named has to be the owner's.
pub async fn set(app: &App, id: &str, is_playlist: bool, until: Option<Value>, owner: Option<&str>) -> Result<bool> {
    let source = &SOURCES[usize::from(is_playlist)];
    let filter = owned(app, Filter::by(source.key, id), owner);
    // Single-user mode has always answered that it worked, whether or not anything was there.
    if app.db.get(source.table, &filter).await?.is_none() {
        return Ok(!app.config.multi_user());
    }
    let changes = json!({"sharingEnabled": until.is_some(), "share_expires": until});
    app.db.update(source.table, &filter, changes).await?;
    Ok(true)
}

/// Gives an id to whatever lacks one: everything from before there were short links, and what a
/// backup or an import has put back since.
pub async fn assign_missing(app: &App) -> Result<()> {
    let mut assigned = 0;
    for source in &SOURCES {
        let records = app.db.find(source.table, &Filter::all().when("share_id", Test::Missing)).await?;
        let keys = records.iter().filter_map(|record| record.filled(source.key));
        let changes: Map<String, Value> = keys.map(|key| (key.into(), json!({"share_id": new_id()}))).collect();
        assigned += update(app, source.table, source.key, changes).await?;
    }
    if assigned > 0 {
        log::info(format!("Gave {assigned} files and playlists a short share link."));
    }
    Ok(())
}

async fn update(app: &App, table: &str, key: &str, changes: Map<String, Value>) -> Result<usize> {
    let count = changes.len();
    if count > 0 {
        app.db.update_by_key(table, key, changes).await?;
    }
    Ok(count)
}

/// What a player asks for when a short id is of the library it is in.
pub async fn resolve_in_library(app: &App, id: &str, owner: Option<&str>) -> Result<Option<Value>> {
    if !is_id(id) {
        return Ok(None);
    }
    for (source, field) in SOURCES.iter().zip(["uid", "playlist_id"]) {
        let filter = super::scoped(app, Filter::by("share_id", id), owner);
        if let Some(record) = app.db.get(source.table, &filter).await? {
            return Ok(Some(json!({field: record.value(source.key)})));
        }
    }
    Ok(None)
}

/// A time in seconds, as ?t=90 gives it. Anything else is left off, and the link still opens.
pub fn seconds_of(text: &str) -> Option<f64> {
    let (whole, fraction) = text.split_once('.').unwrap_or((text, "0"));
    let is_digits =
        |part: &str, most: usize| (1..=most).contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_digit());
    let seconds = is_digits(whole, 7) && is_digits(fraction, 3);
    seconds.then(|| js::text_to_number(text)).filter(|seconds| *seconds > 0.0)
}

/// The player's address for a short link, from the root of the server.
///
/// The owner goes in only while it is shared in multi-user mode. An address with an owner in it
/// asks for the share and nothing else, which would keep the owner from their own unshared file.
pub async fn resolve(app: &App, id: &str, query: &Map<String, Value>) -> Result<Option<String>> {
    if !is_id(id) {
        return Ok(None);
    }
    for (source, alias, name) in [(&SOURCES[0], "v", "uid"), (&SOURCES[1], "list", "playlist_id")] {
        let Some(record) = app.db.get(source.table, &Filter::by("share_id", id)).await? else { continue };
        let mut address = url::form_urlencoded::Serializer::new(String::new());
        match record.filled("user_uid").filter(|_| app.config.multi_user() && is_shared(&record)) {
            Some(owner) => {
                address.append_pair(name, record.text(source.key).unwrap_or("")).append_pair("uuid", owner);
            }
            None => {
                address.append_pair(alias, id);
            }
        }
        let time = |name| query.text(name).and_then(seconds_of);
        let start = time("t");
        let end = time("end").filter(|end| *end > start.unwrap_or(0.0));
        for (name, time) in [("timestamp", start), ("end", end)] {
            if let Some(time) = time {
                address.append_pair(name, &js::number_to_string(time));
            }
        }
        return Ok(Some(format!("?{}", address.finish())));
    }
    Ok(None)
}

fn describe(source: &Source, record: &Value) -> Value {
    json!({
        "type": source.name,
        "title": record.filled(source.title),
        "is_audio": record.is_truthy(source.audio),
        "user_uid": record.value("user_uid"),
    })
}

/// What a burn link opens: what kind of thing, and its id.
fn target(link: &Value) -> (usize, &str) {
    match link.filled("file_uid") {
        Some(file) => (0, file),
        None => (1, link.text("playlist_id").unwrap_or("")),
    }
}

/// Everything shared, or all of one owner's: burn links, the newest first, and then the rest by
/// title. A burn link is one that opens once.
pub async fn list(app: &App, owner: Option<&str>) -> Result<Vec<Value>> {
    let of_owner = |filter| owned(app, filter, owner);
    let mut burn_links = app.db.find(BURN_LINKS, &of_owner(Filter::all())).await?;
    // One that was opened has no slug, and is no longer a link.
    burn_links.retain(|link| link.is_truthy("slug") && !has_expired(link.field("expires")));
    let created = |link: &Value| js::finite(link.field("created")).unwrap_or(0.0);
    burn_links.sort_by(|left, right| created(right).total_cmp(&created(left)));

    let mut targets: Vec<HashMap<String, Value>> = Vec::new();
    for (index, source) in SOURCES.iter().enumerate() {
        let ids: Vec<&str> =
            burn_links.iter().map(target).filter(|(kind, _)| *kind == index).map(|(_, id)| id).collect();
        let records = match ids.is_empty() {
            true => Vec::new(),
            false => app.db.find(source.table, &Filter::all().any_of(source.key, ids)).await?,
        };
        let keyed = records.into_iter().filter_map(|record| Some((record.text(source.key)?.to_string(), record)));
        targets.push(keyed.collect());
    }
    let mut links = Vec::new();
    for link in &burn_links {
        let (kind, id) = target(link);
        // Without what it opens, which was deleted since, it opens nothing.
        let Some(record) = targets[kind].get(id) else { continue };
        let mut entry = describe(&SOURCES[kind], record);
        entry["id"] = link.value("uid");
        entry["burn"] = true.into();
        entry["link_path"] = format!("s/burn/{}", link.text("slug").unwrap_or("")).into();
        entry["created"] = link.value("created");
        entry["expires"] = link.value("expires");
        links.push(entry);
    }

    let mut shares = Vec::new();
    for source in &SOURCES {
        for record in app.db.find(source.table, &of_owner(Filter::by("sharingEnabled", true))).await? {
            if !is_shared(&record) {
                continue;
            }
            let mut entry = describe(source, &record);
            entry["id"] = record.value(source.key);
            entry["burn"] = false.into();
            entry["link_path"] = record.filled("share_id").map(|id| format!("s/{id}")).into();
            entry["created"] = Value::Null;
            entry["expires"] = record.value("share_expires");
            shares.push(entry);
        }
    }
    shares.sort_by(|left, right| by_title(left.text("title").unwrap_or(""), right.text("title").unwrap_or("")));
    links.extend(shares);
    Ok(links)
}

/// Close to how a browser sorts text: letters in one order whatever their case.
fn by_title(left: &str, right: &str) -> Ordering {
    left.to_lowercase().cmp(&right.to_lowercase()).then_with(|| right.cmp(left))
}

/// Removes an entry of the list. An ordinary share is sharing turned off, and what was shared
/// keeps its short link for the next time. Nothing is given for a request that names no kind of
/// link, and otherwise whether there was such a link.
pub async fn remove(app: &App, request: &Value, owner: Option<&str>) -> Result<Option<bool>> {
    let source = SOURCES.iter().find(|source| request.text("type") == Some(source.name));
    let (Some(source), Some(id)) = (source, request.filled("id")) else { return Ok(None) };
    let is_burn = request.is_truthy("burn");
    let (table, key) = if is_burn { (BURN_LINKS, "uid") } else { (source.table, source.key) };
    let filter = owned(app, Filter::by(key, id), owner);
    if app.db.get(table, &filter).await?.is_none() {
        return Ok(Some(false));
    }
    if is_burn {
        app.db.remove(table, &filter).await?;
    } else {
        app.db.update(table, &filter, json!({"sharingEnabled": false, "share_expires": null})).await?;
    }
    Ok(Some(true))
}

/// Brings every link within the limit in the settings. It is written down, and not worked out as
/// a link is opened, so that the date somebody is shown is the date it ends.
pub async fn apply_expiry_limit(app: &App) -> Result<()> {
    let Some(latest) = latest_expiry(app.config) else { return Ok(()) };
    let outlasts = |expires: Option<&Value>| js::finite(expires).is_none_or(|expires| expires > latest);
    let mut limited = 0;
    for source in &SOURCES {
        let records = app.db.find(source.table, &Filter::by("sharingEnabled", true)).await?;
        let late = records.iter().filter(|record| outlasts(record.field("share_expires")));
        let changes = late.filter_map(|record| record.filled(source.key));
        let changes = changes.map(|key| (key.into(), json!({"share_expires": js::number(latest)}))).collect();
        limited += update(app, source.table, source.key, changes).await?;
    }
    let links = app.db.find(BURN_LINKS, &Filter::all()).await?;
    let late = links.iter().filter(|link| link.is_truthy("slug") && outlasts(link.field("expires")));
    let changes = late.filter_map(|link| link.filled("uid"));
    let changes = changes.map(|uid| (uid.into(), json!({"expires": js::number(latest)}))).collect();
    limited += update(app, BURN_LINKS, "uid", changes).await?;
    if limited > 0 {
        log::info(format!("Gave {limited} shared link(s) an expiry date, to keep to the limit in the settings."));
    }
    Ok(())
}

/// The task: takes links that have ended out of the database, with burn links whose file is gone
/// and what is left of those that were opened.
pub async fn remove_expired(app: &App) -> Result<()> {
    apply_expiry_limit(app).await?;
    let mut removed = 0;
    for source in &SOURCES {
        let records = app.db.find(source.table, &Filter::by("sharingEnabled", true)).await?;
        let ended = records.iter().filter(|record| has_expired(record.field("share_expires")));
        let off = json!({"sharingEnabled": false, "share_expires": null});
        let changes = ended.filter_map(|record| Some((record.filled(source.key)?.to_string(), off.clone()))).collect();
        removed += update(app, source.table, source.key, changes).await?;
    }
    for link in app.db.find(BURN_LINKS, &Filter::all()).await? {
        let (kind, id) = target(&link);
        let source = &SOURCES[kind];
        let opens = app.db.get(source.table, &Filter::by(source.key, id)).await?.is_some();
        if opens && !has_expired(link.field("expires")) {
            continue;
        }
        app.db.remove(BURN_LINKS, &Filter::by("uid", link.value("uid"))).await?;
        // Without a slug it is what is left of a link that was used, not one that expired.
        removed += usize::from(link.is_truthy("slug"));
    }
    if removed > 0 {
        log::info(format!("Deleted {removed} expired shared link(s)."));
    }
    Ok(())
}

/// The burn links still waiting to be opened, by their uid.
pub async fn waiting_burn_links(app: &App) -> Result<Vec<Value>> {
    let links = app.db.find(BURN_LINKS, &Filter::all().when("slug", Test::Present)).await?;
    Ok(links.iter().filter(|link| link.is_truthy("slug")).map(|link| link.value("uid")).collect())
}

/// After a backup is put back: takes out the burn links it brought back that had been opened or
/// deleted since it was made. `waiting` is those that were waiting just before.
pub async fn keep_burned_gone(app: &App, waiting: &[Value]) -> Result<()> {
    for uid in waiting_burn_links(app).await? {
        if !waiting.contains(&uid) {
            app.db.remove(BURN_LINKS, &Filter::by("uid", uid)).await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_id_is_eleven_letters_and_digits() {
        assert!(is_id(&new_id()) && new_id() != new_id());
        assert!(!is_id("abc") && !is_id("abcdefghij-") && !is_id("éabcdefghi"));
    }

    #[test]
    fn a_time_is_plain_seconds() {
        assert_eq!(seconds_of("90"), Some(90.0));
        assert_eq!(seconds_of("1.25"), Some(1.25));
        for text in ["0", "", "-1", "1.", ".5", "1.2345", "12345678", "1e3", " 1"] {
            assert_eq!(seconds_of(text), None, "{text}");
        }
    }

    #[test]
    fn a_share_ends_on_its_date() {
        let shared = |expires: Value| is_shared(&json!({"sharingEnabled": true, "share_expires": expires}));
        assert!(shared(Value::Null) && shared(json!(js::now_ms() + 60_000)));
        assert!(!shared(json!(js::now_ms() - 1)) && !is_shared(&json!({"sharingEnabled": false})));
        assert!(is_expiry(None) && !is_expiry(Some(&json!("soon"))) && !is_expiry(Some(&json!(5))));
    }
}
