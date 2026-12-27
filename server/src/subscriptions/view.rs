//! Subscriptions as they are shown.

use super::status::{Phase, Status};
use super::{TABLE, artwork_path, find};
use crate::app::App;
use crate::db::{Filter, Sort, Test};
use crate::error::Result;
use crate::js::{self, Fields};
use crate::library::{files, scoped};
use serde_json::Value;
use std::path::PathBuf;

async fn cover(app: &App, id: &str) -> Result<Value> {
    let filter = Filter::by("sub_id", id).when("thumbnailPath", Test::Present);
    let newest = app.db.page("files", &filter, Some(&Sort::descending("registered")), Some((0, 1))).await?;
    Ok(newest.first().map(|file| file.value("uid")).unwrap_or_default())
}

/// How many of a subscription's downloads are waiting or running, and how many are running.
async fn pending(app: &App, id: &str) -> Result<(usize, usize)> {
    let unfinished = Filter::by("sub_id", id).and("finished", false);
    let waiting = app.db.count("download_queue", &unfinished).await?;
    Ok((waiting, app.db.count("download_queue", &unfinished.and("running", true)).await?))
}

/// Puts how a subscription stands in place of what is stored of it, and leaves out what no page
/// needs: every video of every playlist of a channel, for one. `checks` is from before it was read.
/// On a page of its own, one that has downloads waiting counts as queued without a check, too.
async fn show(app: &App, subscription: &mut Value, checks: &[(String, Status)], alone: bool) -> Result<()> {
    let id = subscription.text("id").unwrap_or("").to_string();
    let (waiting, running) = pending(app, &id).await?;
    let mut status = app.checks.status(checks, &id, Status::read(subscription.field("refresh_status")));
    let is_running = status.active && status.phase != Phase::Waiting;
    if alone && status.phase == Phase::Idle && waiting > 0 {
        status.phase = Phase::Queued;
        status.queued = if status.queued == 0 { waiting as i64 } else { status.queued };
    }
    let mut status = status.json();
    status["pending_download_count"] = waiting.into();
    status["running_download_count"] = running.into();
    for field in ["_id", "child_process", "videos", "channel_playlists"] {
        js::remove_path(subscription, field);
    }
    subscription["downloading"] = (is_running || running > 0).into();
    subscription["refresh_status"] = status;
    subscription["thumbnail_file_uid"] = cover(app, &id).await?;
    Ok(())
}

/// Every subscription of an owner's, with what its card shows.
pub async fn summaries(app: &App, owner: Option<&str>) -> Result<Vec<Value>> {
    let checks = app.checks.list();
    let mut summaries = app.db.find(TABLE, &scoped(app, Filter::all(), owner)).await?;
    for subscription in &mut summaries {
        show(app, subscription, &checks, false).await?;
        let files = Filter::by("sub_id", subscription.value("id"));
        subscription["file_count"] = app.db.count("files", &files).await?.into();
    }
    Ok(summaries)
}

/// One subscription, by its id or its name, and its files when they are asked for.
pub async fn get(
    app: &App,
    id: Option<&str>,
    name: Option<&str>,
    with_files: bool,
    owner: Option<&str>,
) -> Result<Option<(Value, Vec<Value>)>> {
    let checks = app.checks.list();
    let found = match (id.filter(|id| !id.is_empty()), name.filter(|name| !name.is_empty())) {
        (Some(id), _) => find(app, id, owner).await?,
        (None, Some(name)) => app.db.get(TABLE, &scoped(app, Filter::by("name", name), owner)).await?,
        (None, None) => None,
    };
    let Some(mut subscription) = found else { return Ok(None) };
    show(app, &mut subscription, &checks, true).await?;
    let members = scoped(app, Filter::by("sub_id", subscription.value("id")), owner);
    subscription["file_count"] = app.db.count("files", &members).await?.into();
    if !with_files {
        return Ok(Some((subscription, Vec::new())));
    }
    let members = files::with_chapters(app, app.db.find("files", &members).await?);
    let members: Vec<Value> = members.into_iter().map(files::with_chat).collect();
    subscription["videos"] = members.clone().into();
    Ok(Some((subscription, members)))
}

/// The checks under way and then those in line. The toolbar asks for this every second while
/// there are any, so it holds no more than a row of its list needs.
pub async fn checks(app: &App, owner: Option<&str>) -> Result<Vec<Value>> {
    let checks = app.checks.list();
    if checks.is_empty() {
        return Ok(Vec::new());
    }
    let filter = Filter::all().any_of("id", checks.iter().map(|(id, _)| id.as_str()));
    let fields = ["id", "name", "url", "isPlaylist", "artwork_updated_at"];
    let found = app.db.select(TABLE, &scoped(app, filter, owner), &Sort::ascending("id"), &fields).await?;
    let shown = checks.into_iter().filter_map(|(id, status)| {
        let mut shown = found.iter().find(|subscription| subscription.text("id") == Some(&id))?.clone();
        shown["refresh_status"] = status.json();
        Some(shown)
    });
    Ok(shown.collect())
}

/// The picture of a subscription that is the caller's, if it has one.
pub async fn artwork(app: &App, id: &str, owner: Option<&str>) -> Result<Option<PathBuf>> {
    Ok(find(app, id, owner).await?.as_ref().and_then(artwork_path).filter(|path| path.exists()))
}
