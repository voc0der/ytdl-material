//! Cover art for a file that has none, or none that is of use: the picture of its source, or
//! else a frame of the file.

use crate::app::App;
use crate::db::Filter;
use crate::downloads;
use crate::error::Result;
use crate::http::client;
use crate::js::{self, Fields};
use crate::log;
use crate::media::{paths, probe, sidecar};
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;
use std::time::Duration;

/// Past a title card, and early enough to be there in a short video.
const DEFAULT_TIME: f64 = 30.0;
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(20);
const LARGEST_PICTURE: usize = 25 * 1024 * 1024;
/// How many the task makes at once, which is not to get in the way of downloads.
const AT_ONCE: usize = 2;

/// The moment to take a frame at. One past the end is taken from the middle instead, and not
/// from the start, which is often black.
fn moment(wanted: Option<f64>, duration: Option<f64>) -> f64 {
    let wanted = wanted.filter(|time| *time >= 0.0).unwrap_or(DEFAULT_TIME);
    match duration.filter(|duration| *duration > 0.0) {
        Some(duration) if wanted >= duration => duration / 2.0,
        _ => wanted,
    }
}

async fn write_source_picture(app: &'static App, file: &Value, target: &str) -> bool {
    let url = js::trim(file.text("url").unwrap_or(""));
    if url.is_empty() {
        return false;
    }
    let Some(videos) = downloads::look_up_within(app, url, &["--skip-download".into()], LOOKUP_TIMEOUT).await else {
        return false;
    };
    let picture = videos.first().and_then(|video| video.text("thumbnail")).map(js::trim).unwrap_or("");
    let lower = picture.to_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return false;
    }
    let written = match client::get_small(picture, LARGEST_PICTURE, DOWNLOAD_TIMEOUT).await {
        Ok(contents) => tokio::fs::write(target, contents).await.map_err(Into::into),
        Err(error) => Err(error),
    };
    if let Err(error) = &written {
        log::warn(format!("Could not download the source thumbnail from '{picture}': {error}"));
    }
    written.is_ok()
}

/// Writes a frame of a file, and gives the moment it is of.
async fn write_frame(path: &str, target: &str, wanted: Option<f64>) -> Option<f64> {
    let probed = probe::probe(path).await;
    let time = moment(wanted, probed.and_then(|probed| js::numeric(probed.format.field("duration"))));
    let start = time.to_string();
    // Ahead of the input, where it seeks. After it, everything up to there would be decoded.
    let frame = ["-y", "-ss", &start, "-i", path, "-frames:v", "1", "-vf", "scale=1280:-2", target];
    if let Err(error) = probe::ffmpeg(&frame).await {
        log::warn(format!("Could not generate a thumbnail frame for '{path}': {error}"));
        return None;
    }
    Some(time)
}

/// What a file was given, as the request that asked for it is told.
pub struct Cover {
    pub path: String,
    pub made_at: i64,
    /// The moment of the frame it is, or None when it is the source's picture.
    pub frame: Option<f64>,
}

/// Gives a file cover art. None when neither its source nor the file itself has any, and then
/// the art it had is still there.
pub async fn generate(app: &'static App, file: &Value, time: Option<f64>) -> Result<Option<Cover>> {
    let Some(path) = file.filled("path") else { return Ok(None) };
    let (uid, owner) = (file.text("uid").unwrap_or(""), file.text("user_uid"));
    let target = format!("{}.webp", paths::without_extension(path));
    if !paths::is_servable(app.config, path, owner) || !paths::is_inside(app.config, &target, owner) {
        log::error(format!(
            "Refusing to generate a thumbnail for {uid}: its path is not a regular file inside its owner's media \
             folder."
        ));
        return Ok(None);
    }
    let unfinished = format!("{}.{}.webp", paths::without_extension(path), js::uuid());
    let mut frame = None;
    let mut made = write_source_picture(app, file, &unfinished).await;
    if !made {
        frame = write_frame(path, &unfinished, time).await;
        made = frame.is_some();
    }
    if !made {
        let _ = tokio::fs::remove_file(&unfinished).await;
        return Ok(None);
    }
    let _ = tokio::fs::set_permissions(&unfinished, std::fs::Permissions::from_mode(0o644)).await;
    tokio::fs::rename(&unfinished, &target).await?;

    // The time gives the picture a new address, as a browser goes on showing what it has of the
    // old one.
    let made_at = js::now_ms();
    let source = file.filled("thumbnailURL").unwrap_or("local");
    let changes = json!({"thumbnailPath": target, "thumbnailURL": source, "thumbnail_updated_at": made_at});
    app.db.update("files", &Filter::by("uid", uid), changes).await?;
    Ok(Some(Cover { path: target, made_at, frame }))
}

/// Gives cover art to every file that has none.
pub async fn generate_missing(app: &'static App) -> Result<()> {
    let mut files = app.db.find("files", &Filter::all()).await?;
    files.retain(|file| {
        let path = file.filled("path");
        path.is_some_and(|path| file.filled("thumbnailPath").is_none() || sidecar::thumbnail(path).is_none())
    });
    let total = files.len();
    let made = stream::iter(files).map(|file| async move {
        generate(app, &file, None).await.map(|cover| cover.is_some()).unwrap_or_else(|error| {
            log::error(format!("Failed to generate a thumbnail for {}: {error}", js::to_text(&file.value("uid"))));
            false
        })
    });
    let made = made.buffer_unordered(AT_ONCE).filter(|made| std::future::ready(*made)).count().await;
    log::info(format!("Generated cover art for {made} of {total} files missing it."));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_frame_is_taken_from_within_the_video() {
        assert_eq!(moment(None, Some(100.0)), 30.0);
        assert_eq!(moment(Some(0.0), Some(100.0)), 0.0);
        assert_eq!(moment(Some(-4.0), None), 30.0);
        assert_eq!(moment(Some(45.0), None), 45.0);
        assert_eq!(moment(None, Some(12.0)), 6.0);
        assert_eq!(moment(Some(100.0), Some(100.0)), 50.0);
        assert_eq!(moment(Some(5.0), Some(0.0)), 5.0);
    }
}
