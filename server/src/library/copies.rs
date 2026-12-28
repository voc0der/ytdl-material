//! Copies of videos for players that cannot decode what was downloaded, which in practice means
//! AV1. A link asks for one, and it stays on disk for the next until a task removes it.

use crate::app::App;
use crate::error::Result;
use crate::log;
use crate::media::transcoding::{EIGHT_BIT, Encoding, Way, strings};
use crate::media::{Unfinished, paths};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime};

const FOLDER: &str = "appdata/transcodes";
const SOFTWARE: [&str; 6] = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23"];

#[derive(Clone, Copy, PartialEq)]
enum Job {
    Pending,
    Failed,
}

/// The copies that are waited for, and those that could not be made, by the uid of their file.
/// One that is on disk is not here, so that it outlives a restart.
#[derive(Default)]
pub struct Copies {
    jobs: Mutex<HashMap<String, Job>>,
    /// Held by the one that is made. A graphics card can refuse a second, and without one each
    /// takes all of the CPU.
    turn: tokio::sync::Mutex<()>,
}

pub enum Copy {
    Ready(String),
    Pending,
    Failed,
    Missing,
}

impl Copies {
    fn jobs(&self) -> MutexGuard<'_, HashMap<String, Job>> {
        self.jobs.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn find(&self, uid: &str) -> Copy {
        match self.jobs().get(uid) {
            Some(Job::Pending) => return Copy::Pending,
            Some(Job::Failed) => return Copy::Failed,
            None => {}
        }
        let path = path_of(uid);
        if fs::exists(&path).unwrap_or(false) { Copy::Ready(path) } else { Copy::Missing }
    }
}

/// Of what is made from a file and kept by its uid, which never becomes part of a path itself.
pub fn name_of(uid: &str) -> String {
    Sha256::digest(uid)[..16].iter().map(|byte| format!("{byte:02x}")).collect()
}

fn path_of(uid: &str) -> String {
    format!("{FOLDER}/{}.mp4", name_of(uid))
}

fn modified(path: &str) -> Option<SystemTime> {
    fs::metadata(path).ok()?.modified().ok()
}

/// Has a copy made of a video, unless there is one that is newer than the video, or one on its
/// way. Says whether it can be played already.
pub fn request(app: &'static App, uid: &str, source: &str) -> bool {
    let mut jobs = app.copies.jobs();
    if jobs.get(uid) == Some(&Job::Pending) {
        return false;
    }
    if modified(&path_of(uid)).zip(modified(source)).is_some_and(|(copy, source)| copy >= source) {
        jobs.remove(uid);
        return true;
    }
    jobs.insert(uid.into(), Job::Pending);
    let (uid, source) = (uid.to_string(), source.to_string());
    tokio::spawn(async move {
        let made = {
            let _turn = app.copies.turn.lock().await;
            make(app, &uid, &source).await
        };
        let mut jobs = app.copies.jobs();
        match made {
            Ok(()) => jobs.remove(&uid),
            Err(error) => {
                log::error(format!("Transcoding '{source}' for playback failed: {error}"));
                jobs.insert(uid, Job::Failed)
            }
        };
    });
    false
}

/// What ffmpeg is told: only the video and its first audio track, with the index at the front, so
/// that a player can begin before it has all of it.
fn arguments(way: &Way, source: &str, target: &str) -> Vec<String> {
    let others = way.filters().iter().filter(|filter| **filter != EIGHT_BIT);
    let filters: Vec<&str> = [EIGHT_BIT].iter().chain(others).copied().collect();
    let mut arguments = strings(&["-y"]);
    arguments.extend(strings(&way.input()));
    arguments.extend(strings(&["-i", source, "-map", "0:V:0", "-map", "0:a:0?", "-vf", &filters.join(",")]));
    arguments.extend(way.encoder());
    arguments.extend(strings(&["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-f", "mp4", target]));
    arguments
}

async fn make(app: &App, uid: &str, source: &str) -> Result<()> {
    fs::create_dir_all(FOLDER)?;
    let path = path_of(uid);
    let part = format!("{path}.part");
    let encoding = Encoding {
        source,
        target: &part,
        extension: paths::extension(&path),
        codec: "h264",
        software: &SOFTWARE,
        what: "Transcoding for playback",
    };
    encoding.run(app, |way| arguments(way, source, &part), &|_| {}).await.map_err(crate::error::Error::new)?;
    // It has its name only once it is whole.
    let mut unfinished = Unfinished(vec![part.clone()]);
    fs::rename(&part, &path)?;
    unfinished.keep();
    Ok(())
}

/// Removes the copies that are older than this, except for those of the files given and those
/// that are being made. What a crash left half written goes the same way.
pub fn remove_old(app: &App, age: Duration, in_use: Vec<String>) -> Result<()> {
    let entries = match fs::read_dir(FOLDER) {
        Ok(entries) => entries.collect::<std::io::Result<Vec<_>>>()?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error.into()),
    };
    // Held to the end, so that none of them is asked for and found on disk while it goes.
    let jobs = app.copies.jobs();
    let pending = jobs.iter().filter(|(_, job)| **job == Job::Pending).map(|(uid, _)| uid);
    let in_use: HashSet<String> = in_use.iter().chain(pending).map(|uid| name_of(uid)).collect();
    let mut removed = 0;
    for entry in &entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        let modified = entry.metadata().and_then(|metadata| metadata.modified());
        // One that is from the future, by a clock that was set back since, is not old.
        let is_old = modified.is_ok_and(|time| time.elapsed().is_ok_and(|passed| passed > age));
        if !is_old || name.split('.').next().is_some_and(|name| in_use.contains(name)) {
            continue;
        }
        match fs::remove_file(entry.path()) {
            Ok(()) => removed += 1,
            Err(error) => log::error(format!("Could not delete the playback transcode '{name}': {error}")),
        }
    }
    let copies = if removed == 1 { "transcode" } else { "transcodes" };
    log::info(format!("Deleted {removed} old playback {copies}, kept {}.", entries.len() - removed));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_copy_is_named_so_that_no_uid_leads_elsewhere() {
        // Copies that are there already are found by this name, so it cannot change.
        assert_eq!(path_of("../../etc"), "appdata/transcodes/74ccf3c5b4c19a8167f9a3d1dd63e0e4.mp4");
    }
}
