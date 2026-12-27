//! The download queue as it is shown.

use super::TABLE;
use crate::app::App;
use crate::db::{Filter, Sort, project};
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::library::scoped;
use serde_json::{Value, json};
use std::collections::HashSet;

const DEFAULT_PAGE: f64 = 20.0;
const LARGEST_PAGE: f64 = 100.0;
const MOST_UIDS: usize = 100;
const MOST_ACTIVE: usize = 100;

/// What the list needs of a download. The rest can be large.
const SHOWN: [&str; 31] = [
    "uid",
    "ui_uid",
    "running",
    "finished",
    "paused",
    "cancelled",
    "finished_step",
    "url",
    "type",
    "title",
    "step_index",
    "percent_complete",
    "timestamp_start",
    "error_type",
    "error_summary",
    "retry_at",
    "retry_count",
    "retry_reason",
    "sub_id",
    "sub_name",
    "playlist_item_progress",
    "file_uids",
    "container.id",
    "container.uid",
    "duplicate_skip_only",
    "duplicate_skip_count",
    "options.playlistBatchId",
    "options.playlistChunkRange",
    "options.playlistChunkIndex",
    "options.playlistChunkCount",
    "options.playlistChunkTitle",
];

fn shown(download: &Value) -> Value {
    let mut shown = project(download, &SHOWN);
    let container = download.value("container");
    shown["container"] = if container.is_truthy("uid") {
        json!({"uid": container["uid"]})
    } else if container.is_truthy("id") {
        json!({"id": container["id"], "uids": []})
    } else {
        Value::Null
    };
    let summary = download.text("error_summary").filter(|summary| !js::trim(summary).is_empty());
    let failed = summary.is_some() || download.field("error").is_some_and(|error| !error.is_null());
    let error = || {
        let kind = js::slice_to(js::trim(download.text("error_type").unwrap_or("")), 100);
        let kind = if kind.is_empty() { String::new() } else { format!(" ({kind})") };
        format!("Download failed{kind}. Detailed output is unavailable for this legacy queue entry.")
    };
    shown["error"] = failed.then(|| summary.map_or_else(error, String::from)).into();
    shown["error_details_omitted"] = failed.into();
    shown
}

async fn page(app: &App, filter: &Filter, range: (usize, usize)) -> Result<Vec<Value>> {
    let newest = Sort::descending("timestamp_start");
    Ok(app.db.page(TABLE, filter, Some(&newest), Some(range)).await?.iter().map(shown).collect())
}

fn whole(value: Option<&Value>, fallback: f64, least: f64, most: f64) -> f64 {
    let value = value.filter(|value| !value.is_null() && value.as_str() != Some(""));
    let number = js::opt_to_number(value);
    if number.is_finite() { number.floor().clamp(least, most) } else { fallback }
}

/// The downloads a request asks for: those of a list of uids, all that are not finished, or a
/// page of every one.
pub async fn list(app: &App, request: &Value, owner: Option<&str>) -> Result<Value> {
    let answer = |downloads: Vec<Value>, total: usize, page: usize, size: usize| json!({"downloads": downloads, "total_count": total, "page": page, "page_size": size});
    let filter = scoped(app, Filter::all(), owner);
    match request.field("uids") {
        None | Some(Value::Null) => {}
        Some(Value::Array(uids)) => {
            let mut seen = HashSet::new();
            let uids = uids.iter().filter_map(Value::as_str).map(js::trim);
            let uids: Vec<&str> = uids.filter(|uid| !uid.is_empty() && seen.insert(*uid)).collect();
            if uids.len() > MOST_UIDS {
                return Err(Error::refused(
                    400,
                    format!("A maximum of {MOST_UIDS} download UIDs may be requested at once."),
                ));
            }
            if uids.is_empty() {
                return Ok(answer(Vec::new(), 0, 0, 0));
            }
            let size = uids.len();
            let downloads = page(app, &filter.any_of("uid", uids), (0, size)).await?;
            let total = downloads.len();
            return Ok(answer(downloads, total, 0, size));
        }
        Some(_) => return Err(Error::refused(400, "Download UIDs must be provided as an array.")),
    }
    if request.is_true("only_unfinished") {
        let filter = filter.and("finished", false);
        let downloads = page(app, &filter, (0, MOST_ACTIVE)).await?;
        return Ok(answer(downloads, app.db.count(TABLE, &filter).await?, 0, MOST_ACTIVE));
    }
    let size = whole(request.field("page_size"), DEFAULT_PAGE, 1.0, LARGEST_PAGE) as usize;
    let total = app.db.count(TABLE, &filter).await?;
    let last = total.saturating_sub(1) / size;
    let asked = (whole(request.field("page"), 0.0, 0.0, 1e15) as usize).min(last);
    let downloads = page(app, &filter, (asked * size, (asked + 1) * size)).await?;
    Ok(answer(downloads, total, asked, size))
}

pub async fn get(app: &App, uid: &str, owner: Option<&str>) -> Result<Option<Value>> {
    let filter = scoped(app, Filter::by("uid", uid), owner);
    Ok(app.db.get(TABLE, &filter).await?.as_ref().map(shown))
}
