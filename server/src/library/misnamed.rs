//! Clips from before those were marked as such. They have the id, the title and the name of the
//! video they are of, which is then taken when the video itself is downloaded. What tells them
//! is that they run shorter than the metadata beside them says the video does.

use super::clips::{self, Origin, Part, Range};
use super::source::{self, Source};
use super::{archive, duplicates};
use crate::app::App;
use crate::db::Filter;
use crate::downloads;
use crate::error::Result;
use crate::js::{self, Fields};
use crate::log;
use crate::media::moves::{self, Move};
use crate::media::{Kind, codecs, paths, probe, sidecar};
use serde_json::{Value, json};
use std::path::Path;

const MOST_OF_A_NAME: usize = 1000;
/// How soon after a clip was added its video was put on the list of what was downloaded, when
/// that was because of the clip. One that came later was somebody's choice.
const LISTED_WITHIN_MS: f64 = 60_000.0;

fn is_shorter(seconds: f64, whole: f64) -> bool {
    seconds > 0.0 && seconds < whole && !codecs::durations_match(seconds, whole)
}

/// The metadata of the video a file is a clip of without saying so, or None when it is not. The
/// file has to be as short as its record says, or only the record is wrong.
async fn video_of(app: &App, file: &Value) -> Option<Value> {
    let path = file.filled("path").filter(|_| !source::is_clip(file))?;
    let info = sidecar::info(path, Kind::of(file.is_truthy("isAudio"))).ok().flatten().filter(Value::is_object)?;
    let whole = js::opt_to_number(info.field("duration"));
    let recorded = js::opt_to_number(file.field("duration"));
    let is_marked = sidecar::clip_of(&info).is_some() || info.is_truthy("_snip_source_path");
    if is_marked || !is_shorter(recorded, whole) || !paths::is_servable(app.config, path, file.filled("user_uid")) {
        return None;
    }
    let length = js::opt_to_number(probe::probe(path).await?.format.field("duration"));
    is_shorter(length, whole).then_some(info)
}

/// The uids of the clips there are, but for those given.
pub async fn find(app: &App, but: &[Value]) -> Result<Vec<Value>> {
    let mut found = Vec::new();
    for file in app.db.find("files", &Filter::all()).await? {
        if !but.contains(&file.value("uid")) && video_of(app, &file).await.is_some() {
            found.push(file.value("uid"));
        }
    }
    Ok(found)
}

/// The range a clip was cut to, while its download is still listed.
async fn range_of(app: &App, file: &Value, video: &Value) -> Result<Option<Range>> {
    let length = js::opt_to_number(file.field("duration"));
    let downloads = app.db.find(downloads::TABLE, &Filter::all()).await?;
    let ranges = downloads.iter().filter(|download| download.list("file_uids").contains(&file.value("uid")));
    let mut ranges = ranges.filter_map(|download| {
        Some(Range::wanted(&download.value("options").value("cropFileSettings"))?.within(video.field("duration")))
    });
    Ok(ranges.find(|range| range.end.is_some_and(|end| codecs::durations_match(end - range.start, length))))
}

/// Gives a clip the name, record and metadata of one. Says whether it could, or None when it is
/// no such clip, as when it was renamed or deleted since it was found.
pub async fn rename(app: &App, uid: &str) -> Result<Option<bool>> {
    let Some(file) = app.db.get("files", &Filter::by("uid", uid)).await? else { return Ok(None) };
    let Some(video) = video_of(app, &file).await else { return Ok(None) };
    let refuse = |reason: String| {
        log::warn(format!("Left the clip '{uid}' as it is: {reason}"));
        Ok(Some(false))
    };
    let (path, kind) = (file.text("path").unwrap_or(""), Kind::of(file.is_truthy("isAudio")));
    if app.db.count("files", &Filter::by("path", path)).await? > 1 {
        return refuse(format!("another record uses '{path}'."));
    }
    let part = match range_of(app, &file, &video).await? {
        Some(range) => Part::Range(range),
        None => Part::Length(js::opt_to_number(file.field("duration"))),
    };
    let label = part.label(Origin::Download);

    let base = paths::without_extension(path);
    let resolved = paths::comparable(base);
    let beside = sidecar::all(path, kind);
    let mut endings = vec![paths::extension(path)];
    endings.extend(beside.iter().filter_map(|path| path.strip_prefix(&resolved)));
    let is_free =
        |base: &String| endings.iter().all(|ending| Path::new(&format!("{base}{ending}")).symlink_metadata().is_err());
    let mut names = (1..MOST_OF_A_NAME).map(|count| {
        let count = if count == 1 { String::new() } else { format!(" ({count})") };
        format!("{base} [{label}]{count}")
    });
    let Some(new_base) = names.find(is_free) else {
        return refuse(format!("there is no free name for it beside '{path}'."));
    };
    let step = |ending: &&str| {
        let [from, to] = [&resolved, &new_base].map(|base| paths::resolve(format!("{base}{ending}")));
        Move { from, to }
    };
    let there: Vec<Move> = endings.iter().map(step).collect();
    if let Err(error) = moves::make(&there) {
        return refuse(format!("{error}."));
    }

    // As the record had it, relative or not.
    let stored = format!("{new_base}{}", paths::extension(path));
    let info = clips::info(&video, part, Origin::Download);
    let title = file.filled("title").or_else(|| video.filled("title"));
    let title = title.unwrap_or_else(|| base.rsplit('/').next().unwrap_or(base));
    let mut changes = json!({
        "path": stored,
        "id": new_base.rsplit('/').next().unwrap_or(&new_base),
        "title": format!("{title} [{label}]"),
        "clip": sidecar::clip_of(&info),
        "source_metadata_checked": true,
    });
    if let Some(Value::Object(fields)) = Source::of_info(&info, kind).map(|source| source.fields()) {
        changes.as_object_mut().expect("it is one").extend(fields);
    }
    if file.filled("thumbnailPath").is_some_and(|picture| beside.contains(&paths::comparable(picture))) {
        changes["thumbnailPath"] = sidecar::thumbnail(&stored).into();
    }
    if let Err(error) = app.db.update("files", &Filter::by("uid", uid), changes).await {
        let back: Vec<Move> = there.into_iter().rev().map(|step| Move { from: step.to, to: step.from }).collect();
        if let Err(error) = moves::make(&back) {
            log::error(error.to_string());
        }
        return refuse(format!("its record could not be updated: {error}"));
    }
    // Without this, it is taken for the video again when the database is rebuilt.
    if let Err(error) = sidecar::rewrite_info(&stored, kind, |_| info) {
        log::warn(format!("Renamed the clip '{uid}', but could not mark it as one in its metadata: {error}"));
    }
    if let Err(error) = unlist(app, &file, &video, kind).await {
        log::warn(format!("Renamed the clip '{uid}', but could not check the archive for its video: {error}"));
    }
    log::info(format!("Renamed the clip '{path}' to '{stored}'."));
    Ok(Some(true))
}

/// Takes the video off the list of what was downloaded, when only its clip put it there. It could
/// not be downloaded otherwise.
async fn unlist(app: &App, file: &Value, video: &Value, kind: Kind) -> Result<()> {
    let text = |name| video.field(name).filter(|value| js::truthy(value)).map(js::to_text);
    let (Some(extractor), Some(id)) = (text("extractor"), text("id")) else { return Ok(()) };
    if duplicates::existing(app, video, kind, file.filled("user_uid")).await?.is_some() {
        return Ok(());
    }
    let item = archive::Item {
        extractor: extractor.as_str().into(),
        id: id.as_str().into(),
        kind: kind.name().into(),
        owner: file.filled("user_uid"),
        subscription: file.filled("sub_id"),
    };
    let Some(listed) = archive::get(app, &item).await? else { return Ok(()) };
    let listed_at = js::opt_to_number(listed.field("timestamp")) * 1000.0;
    if (listed_at - js::opt_to_number(file.field("registered"))).abs() > LISTED_WITHIN_MS {
        return Ok(());
    }
    archive::remove(app, &item).await?;
    let uid = file.text("uid").unwrap_or("");
    log::info(format!("Took {extractor} {id} out of the archive, which its clip '{uid}' had put there."));
    Ok(())
}
