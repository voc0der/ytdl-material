//! Clips made of files that are in the library already. Each is encoded again, which can take
//! minutes, so they are made on the side while whoever asked looks how it goes.

use super::clips::{self, Origin, Range};
use super::files;
use super::import::{self, Downloaded};
use crate::app::App;
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::log;
use crate::media::{Kind, Unfinished, crop, paths, sidecar};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::Path;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// How many are made at once. Each takes all of the CPU it can get.
const MOST: usize = 3;
/// How long whoever asked for one can still find out what became of it.
const KEPT: Duration = Duration::from_secs(30 * 60);
/// In seconds. Less is a slip of the hand, and too little for ffmpeg to find a frame in.
const SHORTEST: f64 = 1.0;
const MOST_OF_A_NAME: usize = 1000;

struct Job {
    owner: Option<String>,
    percent: f64,
    /// The new file, or why there is none.
    result: Option<std::result::Result<Value, String>>,
    ended: Option<Instant>,
}

/// Those under way, and those that ended a short while ago.
#[derive(Default)]
pub struct Snips(Mutex<HashMap<String, Job>>);

impl Snips {
    fn jobs(&self) -> MutexGuard<'_, HashMap<String, Job>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Starts making a clip, and gives the id to ask after it by.
pub fn start(app: &'static App, uid: &str, range: [Value; 2], owner: Option<&str>) -> Result<String> {
    let id = js::uuid();
    {
        let mut jobs = app.snips.jobs();
        jobs.retain(|_, job| job.ended.is_none_or(|ended| ended.elapsed() < KEPT));
        if jobs.values().filter(|job| job.ended.is_none()).count() >= MOST {
            return refuse("Too many snips are already running. Please wait for one to finish.");
        }
        let job = Job { owner: owner.map(String::from), percent: 0.0, result: None, ended: None };
        jobs.insert(id.clone(), job);
    }
    let (uid, owner, job) = (uid.to_string(), owner.map(String::from), id.clone());
    tokio::spawn(async move {
        let on_percent = |percent| {
            app.snips.jobs().entry(job.clone()).and_modify(|job| job.percent = percent);
        };
        let made = make(app, &uid, &range, owner.as_deref(), &on_percent).await.map_err(|error| {
            if error.exposed {
                return error.message;
            }
            log::error(format!("A snip of file {uid} failed: {error}"));
            "Snip failed unexpectedly".into()
        });
        app.snips.jobs().entry(job).and_modify(|job| {
            job.ended = Some(Instant::now());
            job.percent = if made.is_ok() { 100.0 } else { job.percent };
            job.result = Some(made);
        });
    });
    Ok(id)
}

/// How a clip is coming along, for the account that asked for it.
pub fn status(app: &App, id: &str, owner: Option<&str>) -> Option<Value> {
    let jobs = app.snips.jobs();
    let job = jobs.get(id).filter(|job| job.owner.is_none() || job.owner.as_deref() == owner)?;
    let (status, file, error) = match &job.result {
        None => ("snipping", None, None),
        Some(Ok(file)) => ("complete", Some(file), None),
        Some(Err(error)) => ("failed", None, Some(error)),
    };
    Some(json!({"status": status, "percent": js::number(job.percent), "error": error, "file": file}))
}

/// Why there will be no clip, for whoever asked.
fn refuse<T>(reason: &str) -> Result<T> {
    Err(Error::refused(200, reason))
}

/// The range a request asks for.
fn read_range([start, end]: &[Value; 2], duration: Option<f64>) -> Result<Range> {
    let time = |value: &Value| js::numeric(Some(value));
    let (Some(start), Some(end)) = (time(start), time(end)) else { return refuse("Snip range must be numeric") };
    if start < 0.0 {
        return refuse("Snip cannot start before the beginning of the file");
    }
    if end - start < SHORTEST {
        return refuse("Snip must be at least 1 second(s) long");
    }
    if duration.is_some_and(|duration| duration > 0.0 && start >= duration) {
        return refuse("Snip cannot start after the end of the file");
    }
    Ok(Range { start, end: Some(end) })
}

/// Finds a free name beside the source, and takes it by creating the file, so that two clips of
/// the same range do not get the same.
fn claim(source: &str, range: Range) -> Result<String> {
    let (base, extension) = (paths::without_extension(source), paths::extension(source));
    let name = format!("{base}{}", range.suffix(Origin::Library));
    for count in 1..MOST_OF_A_NAME {
        let count = if count == 1 { String::new() } else { format!(" ({count})") };
        let path = format!("{name}{count}{extension}");
        match fs::File::create_new(&path) {
            Ok(_) => return Ok(path),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
    }
    refuse("Could not find a free filename for the snip")
}

/// What yt-dlp would have written of a file, made of its record, for one whose metadata was not
/// kept.
fn info_of(file: &Value) -> Value {
    let either = |names: &[&str], otherwise: Value| {
        names.iter().map(|name| file.value(name)).find(js::truthy).unwrap_or(otherwise)
    };
    // The record has it with dashes, and it is read without.
    let date = file.text("upload_date").unwrap_or("").replace('-', "");
    let mut info = json!({
        "id": either(&["source_id", "id"], Value::Null),
        "title": either(&["title", "id"], "Snip".into()),
        "webpage_url": either(&["url"], "".into()),
        "uploader": either(&["uploader"], "".into()),
        "upload_date": if date.len() == 8 { date.as_str() } else { "" },
        "description": either(&["description"], "".into()),
        "view_count": either(&["view_count"], 0.into()),
        "height": file.value("height"),
        "abr": file.value("abr"),
        "thumbnail": either(&["thumbnailURL"], "".into()),
        "duration": either(&["duration"], 0.into()),
    });
    if let Some(extractor) = file.filled("source_extractor") {
        info["extractor"] = extractor.into();
    }
    info
}

async fn make(
    app: &App,
    uid: &str,
    range: &[Value; 2],
    owner: Option<&str>,
    on_percent: &(dyn Fn(f64) + Send + Sync),
) -> Result<Value> {
    let Some(file) = files::get(app, uid, owner).await? else { return refuse("File could not be found") };
    let range = read_range(range, js::numeric(file.field("duration")))?;
    let Some(source) = file.filled("path").filter(|path| Path::new(path).exists()) else {
        return refuse("Source file is missing from disk");
    };
    let owner = file.filled("user_uid");
    if !paths::is_servable(app.config, source, owner) {
        log::error(format!("Refusing to snip {uid}: its path is not a regular file inside its owner's media folder."));
        return refuse("File could not be found");
    }
    let kind = Kind::of(file.is_truthy("isAudio"));
    let path = claim(source, range)?;
    let mut unfinished = Unfinished(vec![path.clone()]);
    let length = range.end.map_or(0.0, |end| end - range.start);
    // Of the part that is made. Of the whole file, a short clip would never get anywhere.
    let on_time = |time: f64| on_percent((time / length * 100.0).clamp(0.0, 100.0));
    if !crop::copy(app, source, range, &path, "Snipping", &on_time).await {
        return refuse("Failed to snip file");
    }

    let base = paths::without_extension(&path);
    let info = Some(sidecar::readable_info(source, kind)).filter(js::truthy).unwrap_or_else(|| info_of(&file));
    let mut info = clips::info(&info, range, Origin::Library);
    info["_snip_source_path"] = source.into();
    let beside = format!("{base}.info.json");
    unfinished.0.push(beside.clone());
    fs::write(beside, js::stringify(&info))?;
    if let Some(picture) = sidecar::thumbnail(source) {
        let copy = format!("{base}{}", paths::extension(&picture));
        unfinished.0.push(copy.clone());
        if let Err(error) = fs::copy(picture, copy) {
            log::warn(format!("Could not copy thumbnail for snip of '{source}': {error}"));
        }
    }

    let category = file.field("category").filter(|category| category.is_object());
    let category = category.map(|category| json!({"name": category.value("name"), "uid": category.value("uid")}));
    let clip = Downloaded {
        path: &path,
        kind,
        owner,
        subscription: file.filled("sub_id"),
        category: category.unwrap_or_default(),
        replacing: None,
    };
    let clip = import::register_download(app, &clip).await?;
    let clip = clip.ok_or_else(|| Error::refused(200, "Failed to register the snipped file"))?;
    unfinished.keep();
    log::info(format!("Created snip '{}' from '{uid}'.", clip.text("uid").unwrap_or("")));
    Ok(clip)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    #[test]
    fn a_range_has_to_be_in_the_file() {
        let read = |start: Value, end: Value| read_range(&[start, end], Some(60.0));
        assert_eq!(read(json!(5), json!("9.5")).ok(), Some(Range { start: 5.0, end: Some(9.5) }));
        for (start, end) in [
            (json!(5), Value::Null),
            (json!("x"), json!(9)),
            (json!(-1), json!(9)),
            (json!(5), json!(5.5)),
            (json!(9), json!(5)),
            (json!(60), json!(65)),
        ] {
            assert!(read(start.clone(), end.clone()).is_err(), "{start} {end}");
        }
        assert!(read_range(&[json!(60), json!(65)], None).is_ok());
    }

    #[test]
    fn there_are_only_so_many_names_for_a_range() {
        let folder = TempDir::new();
        let source = folder.path().join("a.mp4").to_string_lossy().into_owned();
        let range = Range { start: 1.0, end: Some(2.0) };
        for _ in 1..MOST_OF_A_NAME {
            claim(&source, range).unwrap();
        }
        assert_eq!(claim(&source, range).unwrap_err().message, "Could not find a free filename for the snip");
    }

    #[test]
    fn two_clips_of_a_range_get_a_name_each() {
        let dir = TempDir::new();
        let source = dir.path().join("a.b.mp4").to_string_lossy().into_owned();
        let range = Range { start: 5.0, end: Some(65.0) };
        let names = [(); 2].map(|()| claim(&source, range).unwrap().replace(&*dir.path().to_string_lossy(), ""));
        assert_eq!(names, ["/a.b [snip 00.05-01.05].mp4", "/a.b [snip 00.05-01.05] (2).mp4"]);
    }

    #[test]
    fn a_record_stands_in_for_metadata() {
        let info = info_of(&json!({"id": "file", "title": "", "upload_date": "2024-01-02", "source_extractor": "x"}));
        assert_eq!((&info["id"], &info["title"]), (&json!("file"), &json!("file")));
        assert_eq!((&info["upload_date"], &info["extractor"]), (&json!("20240102"), &json!("x")));
        assert!(info_of(&json!({"upload_date": "N/A"}))["upload_date"] == "" && info["height"].is_null());
    }
}
