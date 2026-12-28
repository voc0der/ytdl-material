//! Trickplay images: small pictures of a video at regular times, which the player shows over its
//! progress bar. A task makes them, never a download. Each video has a folder of its own, named
//! for its uid, with sheets of up to 100 pictures in it. What is on them is kept with the file.

use super::copies;
use crate::app::App;
use crate::config::Config;
use crate::db::{Filter, Sort};
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::media::{paths, probe, transcoding};
use crate::{log, tasks};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fs;
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

pub const TASK: &str = "generate_trickplay";
pub const FOLDER: &str = "appdata/trickplay";

const DEFAULT_QUALITY: f64 = 7.0;
/// A picture for about every hundredth of the video, but none closer together or further apart
/// than this, in seconds.
const PICTURES: f64 = 100.0;
const CLOSEST: f64 = 2.0;
const FURTHEST: f64 = 10.0;
/// The most a sheet is across and down.
const COLUMNS: u64 = 10;
const ROWS: u64 = 10;

pub fn are_enabled(config: &Config) -> bool {
    config.is_on("ytdl_enable_trickplay")
}

/// From 1 to 10. The setting is a number somebody typed, or text from a variable of the install.
fn quality(setting: &Value) -> u64 {
    js::numeric(Some(setting)).unwrap_or(DEFAULT_QUALITY).round().clamp(1.0, 10.0) as u64
}

/// What is on the sheets of a video.
#[derive(Debug, PartialEq)]
struct Plan {
    /// Seconds from one picture to the next.
    interval: u64,
    count: u64,
    columns: u64,
    rows: u64,
}

impl Plan {
    fn of(seconds: f64) -> Self {
        let interval = (seconds / PICTURES).ceil().clamp(CLOSEST, FURTHEST);
        let count = (seconds / interval).ceil() as u64;
        // Only as large as the first sheet has to be, so that a short video's is not mostly black.
        let columns = count.min(COLUMNS);
        Self { interval: interval as u64, count, columns, rows: count.div_ceil(columns).min(ROWS) }
    }

    fn filters(&self, of_keyframes: bool) -> String {
        let Self { interval, count, columns, rows } = self;
        // Without this, a video shorter than half the interval has no picture at all.
        let at_end = if of_keyframes { "" } else { ":eof_action=pass" };
        [
            format!("fps=1/{interval}:start_time=0{at_end}"),
            // The last frame can be before the last picture's time. It is repeated up to there.
            format!("tpad=stop=-1:stop_mode=clone,trim=end_frame={count}"),
            // By the shape it is shown in, which for some videos is not that of its pixels.
            "scale=w=trunc(min(320\\,320*dar)/2)*2:h=trunc(min(320\\,320/dar)/2)*2".into(),
            format!("setsar=1,format=yuvj420p,tile={columns}x{rows}"),
        ]
        .join(",")
    }
}

/// How a video is read. Decoding is nearly all of the work, so that is what a GPU does here:
/// writing a sheet takes the CPU a few hundredths of a second.
#[derive(Clone, Copy)]
enum Way {
    Gpu(&'static [&'static str]),
    /// Decoding nothing but keyframes takes seconds where the whole video would take minutes.
    Keyframes,
    /// For a clip that is too short to have a second keyframe, and for a file that does not say
    /// which of its frames are keyframes. Either gives no pictures the other ways.
    EveryFrame,
}

fn arguments(way: Way, source: &str, folder: &str, plan: &Plan, quality: u64) -> Vec<String> {
    let mut arguments = transcoding::strings(&["-y"]);
    if let Way::Gpu(options) = way {
        arguments.extend(transcoding::strings(options));
    }
    let of_keyframes = !matches!(way, Way::EveryFrame);
    if of_keyframes {
        arguments.extend(transcoding::strings(&["-skip_frame", "nokey"]));
    }
    // ffmpeg's scale for JPEG goes the other way, from 2, the best, to 31.
    let (scale, sheets) = ((32 - 3 * quality).to_string(), format!("{folder}/%d.jpg"));
    // 0:V skips embedded cover art, which is stored as a second video stream.
    arguments.extend(transcoding::strings(&["-i", source, "-map", "0:V:0", "-vf", &plan.filters(of_keyframes)]));
    arguments.extend(transcoding::strings(&["-q:v", &scale, "-f", "image2", "-start_number", "0", &sheets]));
    arguments
}

fn folder_of(uid: &str) -> String {
    format!("{FOLDER}/{}", copies::name_of(uid))
}

/// The size of the media and when it was written, by which a file that was replaced or converted
/// since is told. The time is in whole seconds, which is all that some disks and backups keep.
fn source_of(path: &str) -> io::Result<(u64, i64)> {
    let metadata = fs::metadata(path)?;
    Ok((metadata.len(), metadata.mtime()))
}

fn is_up_to_date(file: &Value, redo_before: f64) -> bool {
    let made = file.value("trickplay");
    let (Some(path), Some(uid)) = (file.filled("path"), file.text("uid")) else { return false };
    let is_same = |(size, modified): (u64, i64)| {
        made.field("source_size") == Some(&size.into()) && made.field("source_modified") == Some(&modified.into())
    };
    js::finite(made.field("made_at")).is_some_and(|made_at| made_at >= redo_before)
        && Path::new(&folder_of(uid)).join("0.jpg").exists()
        && source_of(path).is_ok_and(is_same)
}

/// Writes the sheets of a video, and gives the size of a picture and whether the GPU did the
/// decoding.
async fn make_sheets(app: &App, uid: &str, path: &str, folder: &str, plan: &Plan) -> Result<(u64, u64, bool)> {
    let quality = quality(&app.config.get("ytdl_trickplay_quality"));
    let gpu = transcoding::keyframe_decoding(app).map(Way::Gpu);
    let mut failed = String::new();
    for way in gpu.into_iter().chain([Way::Keyframes, Way::EveryFrame]) {
        if !failed.is_empty() {
            log::verbose(format!("Could not make trickplay images of file {uid}, so trying another way: {failed}"));
        }
        let arguments = arguments(way, path, folder, plan, quality);
        log::debug(|| format!("ffmpeg {}", arguments.join(" ")));
        let arguments: Vec<&str> = arguments.iter().map(String::as_str).collect();
        if let Err(error) = probe::ffmpeg(&arguments).await {
            failed = error;
            continue;
        }
        let sheet = probe::probe(&format!("{folder}/0.jpg")).await;
        let side = |name| sheet.as_ref()?.streams.first()?.field(name)?.as_u64().filter(|side| *side > 0);
        if let Some((width, height)) = side("width").zip(side("height")) {
            return Ok((width / plan.columns, height / plan.rows, matches!(way, Way::Gpu(_))));
        }
        failed = "ffmpeg found no pictures in it".into();
    }
    Err(Error::new(failed))
}

/// Makes a video's images in place of any it has, which stay until the new ones are done. Gives
/// whether the GPU did the decoding.
async fn generate(app: &App, file: &Value) -> Result<bool> {
    let (uid, path) = (file.text("uid").unwrap_or(""), file.text("path").unwrap_or(""));
    // ffmpeg is handed this path, so it is checked where that happens.
    if !paths::is_servable(app.config, path, file.filled("user_uid")) {
        return Err(Error::new("its path is not a regular file inside its owner's media folder"));
    }
    let (size, modified) = source_of(path)?;
    let probed = probe::probe(path).await;
    let seconds = probed.and_then(|probed| js::numeric(probed.format.field("duration")));
    let seconds = seconds.filter(|seconds| *seconds > 0.0);
    let plan = Plan::of(seconds.ok_or_else(|| Error::new("its length could not be read"))?);

    let folder = folder_of(uid);
    let unfinished = format!("{folder}.new");
    let made = async {
        remove(&unfinished)?;
        fs::create_dir_all(&unfinished)?;
        let (width, height, used_gpu) = make_sheets(app, uid, path, &unfinished, &plan).await?;
        let now = app.db.get("files", &Filter::by("uid", uid)).await?;
        if now.is_none_or(|now| now.text("path") != Some(path)) {
            return Err(Error::new("the file changed while its images were being made"));
        }
        remove(&folder)?;
        fs::rename(&unfinished, &folder)?;
        let trickplay = json!({
            "made_at": js::now_ms(),
            "interval": plan.interval,
            "count": plan.count,
            "columns": plan.columns,
            "rows": plan.rows,
            "width": width,
            "height": height,
            "source_size": size,
            "source_modified": modified,
        });
        app.db.update("files", &Filter::by("uid", uid), json!({"trickplay": trickplay})).await?;
        Ok(used_gpu)
    };
    let made = made.await;
    remove(&unfinished)?;
    made
}

/// Removes a folder, if it is there.
fn remove(folder: &str) -> io::Result<()> {
    match fs::remove_dir_all(folder) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// The images go with the file they were made for.
pub fn remove_for_file(uid: &str) -> io::Result<()> {
    remove(&folder_of(uid))
}

/// Where a sheet of a file's images is, by its number. There may be none by that number.
pub fn sheet(app: &App, file: &Value, number: &str) -> Option<PathBuf> {
    let is_number = (1..=6).contains(&number.len()) && number.bytes().all(|byte| byte.is_ascii_digit());
    let number: u32 = number.parse().ok().filter(|_| is_number)?;
    let uid = file.text("uid").filter(|_| are_enabled(app.config) && file.is_truthy("trickplay"))?;
    Some(Path::new(&folder_of(uid)).join(format!("{number}.jpg")))
}

async fn delete_all(app: &App) -> Result<usize> {
    let mut files = app.db.find("files", &Filter::all()).await?;
    files.retain(|file| file.is_truthy("trickplay"));
    for file in &files {
        app.db.update("files", &Filter::by("uid", file.value("uid")), json!({"trickplay": null})).await?;
    }
    remove(FOLDER)?;
    log::info(format!("Trickplay: deleted the images of {} video(s).", files.len()));
    Ok(files.len())
}

/// Files leave the library in more ways than being deleted from it, as with their subscription.
fn remove_leftovers(files: &[Value]) -> io::Result<()> {
    let with_images = files.iter().filter(|file| file.is_truthy("trickplay"));
    let in_use: HashSet<String> = with_images.filter_map(|file| file.text("uid")).map(copies::name_of).collect();
    let entries = match fs::read_dir(FOLDER) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        entries => entries?,
    };
    for entry in entries {
        let entry = entry?;
        if in_use.contains(entry.file_name().to_string_lossy().as_ref()) {
            continue;
        }
        if entry.file_type()?.is_dir() { fs::remove_dir_all(entry.path())? } else { fs::remove_file(entry.path())? }
    }
    Ok(())
}

/// Makes the images of every video that has none, or whose media changed since, and does what
/// else the options say.
pub async fn run(app: &App) -> Result<()> {
    let task = app.db.get("tasks", &Filter::by("key", TASK)).await?.unwrap_or_default();
    let options = task.value("options");
    let (redo_all, delete_first) = (options.is_true("redo_all"), options.is_true("delete_all"));
    // Each is for one run, and switched off before it starts: a run that is cut short must not
    // leave a schedule doing it again and again. When everything was to be redone is kept, so
    // that the next run goes on from where such a one got to.
    let now = js::now_ms();
    let redo_before = if redo_all { now as f64 } else { js::finite(task.field("redo_before")).unwrap_or(0.0) };
    let changes = json!({
        "result": null,
        "redo_before": js::number(redo_before),
        "options.redo_all": false,
        "options.delete_all": false,
    });
    tasks::note(app, TASK, changes).await?;

    let mut result = json!({});
    if delete_first {
        result["deleted"] = delete_all(app).await?.into();
        tasks::note(app, TASK, json!({"result": result})).await?;
        if !redo_all {
            return Ok(());
        }
    }
    let (mut generated, mut with_gpu, mut skipped, mut failed) = (0, 0, 0, 0);
    // The newest first, as those are the most likely to be watched before a long run is over.
    let files = app.db.page("files", &Filter::all(), Some(&Sort::descending("registered")), None).await?;
    remove_leftovers(&files)?;
    for file in files.iter().filter(|file| !file.is_truthy("isAudio")) {
        if !are_enabled(app.config) {
            break;
        }
        if is_up_to_date(file, redo_before) {
            skipped += 1;
            continue;
        }
        match generate(app, file).await {
            Ok(used_gpu) => {
                generated += 1;
                with_gpu += usize::from(used_gpu);
            }
            Err(error) => {
                failed += 1;
                let uid = js::to_text(&file.value("uid"));
                log::warn(format!("Could not make trickplay images of file {uid}: {error}"));
            }
        }
    }
    result["generated"] = generated.into();
    result["skipped"] = skipped.into();
    result["failed"] = failed.into();
    tasks::note(app, TASK, json!({"result": result})).await?;
    log::info(format!(
        "Trickplay: made the images of {generated} video(s), {with_gpu} of them on the GPU. {skipped} had theirs, \
         {failed} failed."
    ));
    // A video or two that cannot be read is no reason to call every later run a failure.
    if failed > 0 && generated + skipped == 0 {
        return Err(Error::new(format!(
            "Trickplay images could not be made for any of {failed} video(s). See the server log for details."
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plans_about_a_hundred_pictures_a_sheet_at_a_time() {
        let plan = |seconds| {
            let Plan { interval, count, columns, rows } = Plan::of(seconds);
            [interval, count, columns, rows]
        };
        assert_eq!(plan(0.4), [2, 1, 1, 1]);
        assert_eq!(plan(9.0), [2, 5, 5, 1]);
        assert_eq!(plan(95.5), [2, 48, 10, 5]);
        assert_eq!(plan(300.0), [3, 100, 10, 10]);
        assert_eq!(plan(300.5), [4, 76, 10, 8]);
        assert_eq!(plan(1000.0), [10, 100, 10, 10]);
        assert_eq!(plan(36_000.0), [10, 3600, 10, 10]);
    }

    #[test]
    fn reads_a_quality_from_1_to_10() {
        for (setting, expected) in [
            (json!(1), 1),
            (json!(10), 10),
            (json!("4"), 4),
            (json!(6.6), 7),
            (json!(0), 1),
            (json!(-3), 1),
            (json!(99), 10),
            (json!(""), 7),
            (json!(null), 7),
            (json!("best"), 7),
        ] {
            assert_eq!(quality(&setting), expected, "{setting}");
        }
    }

    #[test]
    fn decodes_on_the_gpu_and_only_what_it_needs() {
        let plan = Plan::of(95.5);
        let gpu = arguments(Way::Gpu(&["-hwaccel", "cuda"]), "in.mp4", "out", &plan, 10);
        assert_eq!(gpu[..7], ["-y", "-hwaccel", "cuda", "-skip_frame", "nokey", "-i", "in.mp4"]);
        assert!(gpu.windows(2).any(|pair| pair == ["-q:v", "2"]));
        assert_eq!(gpu.last().unwrap(), "out/%d.jpg");
        assert_eq!(arguments(Way::Keyframes, "in.mp4", "out", &plan, 1)[..4], ["-y", "-skip_frame", "nokey", "-i"]);
        let all = arguments(Way::EveryFrame, "in.mp4", "out", &plan, 1);
        assert_eq!(all[..2], ["-y", "-i"]);
        assert!(all.windows(2).any(|pair| pair == ["-q:v", "29"]));
    }
}
