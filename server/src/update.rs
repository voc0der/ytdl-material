//! Replacing this server with another release of it.
//!
//! A release is a zip with everything in a folder `ytdl-material`. What this takes from it is the
//! interface in `public`, the files in [`FILES`], and the server for this kind of computer, which
//! is `bin/ytdl-material-<system>-<processor>`, such as `bin/ytdl-material-linux-x86_64`. Nothing
//! that is there is touched before all of it was found to be in order.

use crate::app::App;
use crate::error::{Error, Result};
use crate::http::client;
use crate::js::{self, Fields};
use crate::library::trickplay;
use crate::media::{Unfinished, paths};
use crate::{data, log};
use ::zip::write::SimpleFileOptions;
use ::zip::{CompressionMethod, DateTime, ZipArchive, ZipWriter};
use futures_util::StreamExt;
use regex::Regex;
use serde_json::{Value, json};
use std::fs::{self, File};
use std::io::{self, BufReader, BufWriter};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, PoisonError};
use std::time::Duration;
use tokio::io::AsyncWriteExt;

const LATEST: &str = "https://api.github.com/repos/voc0der/ytdl-material/releases/latest";
const DOWNLOADS: &str = "https://github.com/voc0der/ytdl-material/releases/download";
/// The folder everything in a release is in.
const TOP: &str = "ytdl-material";
const INTERFACE: &str = "public";
/// What goes beside the interface.
const FILES: [&str; 2] = ["Public API v1.yaml", "version.json"];
const BACKUPS: &str = "appdata/backups";
/// Tells the server that starts next that it is a new one.
const MARK: &str = "restart_update.json";
/// How long a new server has to say which one it is.
const TRIAL_LIMIT: Duration = Duration::from_secs(20);

static TAG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^v[0-9A-Za-z][0-9A-Za-z._-]*$").expect("the pattern is valid"));
static VERSION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i-u)^v?(\d+)\.(\d+)\.(\d+)(?:-rc(\d+))?$").expect("the pattern is valid"));

pub struct Updates {
    /// How it goes, for the page that asked for it. Null when there was none.
    status: Mutex<Value>,
    /// Where this server was started from. It cannot be asked once that has been replaced.
    program: Option<PathBuf>,
}

impl Updates {
    /// Accounts for what a server leaves in the working folder as it restarts.
    pub fn new() -> Self {
        let is_updated = Path::new(MARK).exists();
        // The second is from a release before 1.5.0.
        for file in [MARK, "restart_general.json"] {
            let _ = fs::remove_file(file);
        }
        let details = format!("Update complete! You are now on {}", *data::VERSION);
        let status = if is_updated { json!({"updating": false, "details": details}) } else { Value::Null };
        Self { status: Mutex::new(status), program: std::env::current_exe().ok() }
    }

    pub fn status(&self) -> Value {
        self.status.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    fn say(&self, details: &str) {
        *self.status.lock().unwrap_or_else(PoisonError::into_inner) = json!({"updating": true, "details": details});
    }

    /// Whether this one may go ahead, as there is none under way.
    fn begin(&self) -> bool {
        let mut status = self.status.lock().unwrap_or_else(PoisonError::into_inner);
        if status.is_true("updating") {
            return false;
        }
        *status = json!({"updating": true, "details": "Looking for the release..."});
        true
    }

    fn fail(&self) {
        let status = json!({
            "updating": false,
            "error": true,
            "details": "Update failed. Check error logs for more info.",
        });
        *self.status.lock().unwrap_or_else(PoisonError::into_inner) = status;
    }
}

/// Updates to the release with this tag, or to the latest one, and restarts.
pub fn start(app: &'static App, tag: Option<String>) {
    if !app.updates.begin() {
        return log::warn("An update is under way already.");
    }
    tokio::spawn(async move {
        match update(app, tag).await {
            Ok(()) => {
                log::info("Update complete! Restarting server...");
                app.restart.notify_one();
            }
            Err(error) => {
                log::error(format!("The update failed, and this server stays as it is: {error}"));
                app.updates.fail();
            }
        }
    });
}

async fn update(app: &'static App, tag: Option<String>) -> Result<()> {
    let tag = match tag {
        Some(tag) => tag,
        None => newer_release().await?,
    };
    if !TAG.is_match(&tag) {
        return Err(Error::new(format!("{} is not the tag of a release", log::quote(&tag))));
    }
    let program = app.updates.program.clone().ok_or_else(|| Error::new("it is not known where this server is"))?;
    // Beside what it is to replace, and with a dot, which leaves it out of the backup.
    let work = Work(app.folder.join(format!(".update-{}", js::uuid())));
    fs::create_dir(&work.0).map_err(|error| Error::from(error).context(app.folder.display()))?;

    app.updates.say("Downloading requested release...");
    log::info(format!("Downloading release {tag}..."));
    let archive = work.0.join("release.zip");
    download(&format!("{DOWNLOADS}/{tag}/ytdl-material-{tag}.zip"), &archive).await?;

    let new = work.0.join("new");
    let unpacked = new.clone();
    tokio::task::spawn_blocking(move || unpack(&archive, &unpacked)).await??;
    let new_program = new.join(program_name());
    let needed = [program_name(), format!("{INTERFACE}/index.html")];
    if let Some(name) = needed.iter().find(|name| !new.join(name).is_file()) {
        return Err(Error::new(format!("release {tag} holds no {name}, which this server needs")));
    }
    try_out(&new_program).await?;

    app.updates.say("Backing up key server files...");
    let left_out = left_out(app);
    tokio::task::spawn_blocking(move || back_up(Path::new("."), &left_out)).await??;

    app.updates.say("Installing the new files...");
    log::info(format!("Installing release {tag}..."));
    let folder = app.folder.clone();
    let old = work.0.join("old");
    tokio::task::spawn_blocking(move || replace(&new, &old, &folder, &program)).await??;
    app.updates.say("Update complete! Restarting server...");
    Ok(fs::write(MARK, "internal use only")?)
}

/// A folder to work in, which goes when the work is done, however that ends.
struct Work(PathBuf);

impl Drop for Work {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn program_name() -> String {
    format!("bin/ytdl-material-{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}

/// In the order of releases. A candidate comes before the release it is for.
fn version(tag: &str) -> Option<[u64; 4]> {
    let parts = VERSION.captures(js::trim(tag))?;
    let part = |at| parts.get(at).map_or(Some(u64::MAX), |part: regex::Match| part.as_str().parse().ok());
    Some([part(1)?, part(2)?, part(3)?, part(4)?])
}

async fn newer_release() -> Result<String> {
    let release = client::get(LATEST).await?.json::<Value>().await?;
    let tag = release.text("tag_name").ok_or_else(|| Error::new("GitHub did not say which release is the latest"))?;
    if version(tag) > version(&data::VERSION) {
        return Ok(tag.into());
    }
    Err(Error::new("no update is available"))
}

async fn download(url: &str, path: &Path) -> Result<()> {
    let mut body = client::get(url).await.map_err(|error| error.context(url))?.bytes_stream();
    let mut file = tokio::fs::File::create(path).await?;
    while let Some(chunk) = body.next().await {
        file.write_all(&chunk?).await?;
    }
    Ok(file.sync_all().await?)
}

/// Takes what is needed out of a release.
fn unpack(archive: &Path, folder: &Path) -> Result<()> {
    let mut archive = ZipArchive::new(BufReader::new(File::open(archive)?)).map_err(unreadable)?;
    let program = program_name();
    for at in 0..archive.len() {
        let mut entry = archive.by_index(at).map_err(unreadable)?;
        // None for a name that leads out of the folder.
        let Some(path) = entry.enclosed_name() else { continue };
        let Ok(name) = path.strip_prefix(TOP) else { continue };
        let is_wanted = name.starts_with(INTERFACE)
            || name == Path::new(&program)
            || FILES.iter().any(|file| name == Path::new(file));
        if !entry.is_file() || !is_wanted {
            continue;
        }
        let path = folder.join(name);
        fs::create_dir_all(path.parent().unwrap_or(folder))?;
        let mut file = File::create(&path)?;
        io::copy(&mut entry, &mut file)?;
        file.sync_all()?;
    }
    Ok(())
}

fn unreadable(error: ::zip::result::ZipError) -> Error {
    Error::new(format!("the zip cannot be read or written: {error}"))
}

/// Has the new server say its version, which one for another system could not.
async fn try_out(program: &Path) -> Result<()> {
    // Not every zip keeps that a file is a program.
    fs::set_permissions(program, fs::Permissions::from_mode(0o755))?;
    let run = tokio::process::Command::new(program).arg("--version").kill_on_drop(true).output();
    let cannot = |why: String| Error::new(format!("the new server does not run here: {why}"));
    let output = tokio::time::timeout(TRIAL_LIMIT, run).await.map_err(|_| cannot("it said nothing".into()))?;
    let output = output.map_err(|error| cannot(error.to_string()))?;
    if output.status.success() && output.stdout.starts_with(b"ytdl-material ") {
        return Ok(());
    }
    Err(cannot(js::trim(&String::from_utf8_lossy(&output.stderr)).into()))
}

/// What a backup is not for: media, earlier backups, and conversions that are made again.
fn left_out(app: &App) -> Vec<PathBuf> {
    let media = ["ytdl_subscriptions_base_path", "ytdl_audio_folder_path", "ytdl_video_folder_path"];
    let folders = media.map(|key| app.config.text(key)).into_iter();
    let others = [BACKUPS, "appdata/transcodes", trickplay::FOLDER, "appdata/codec-work"].map(String::from);
    folders.chain(others).filter(|folder| !js::trim(folder).is_empty()).map(paths::resolve).collect()
}

/// Puts the folder the server runs in into a zip, without what is left out and names with a dot.
fn back_up(folder: &Path, left_out: &[PathBuf]) -> Result<()> {
    let backups = folder.join(BACKUPS);
    fs::create_dir_all(&backups)?;
    let path = backups.join(format!("backup-{}.zip", js::now_ms()));
    let mut unfinished = Unfinished(vec![path.to_string_lossy().into()]);
    log::info(format!("Backing up your non-video/audio files to {}.", path.display()));
    let written = (|| {
        let mut zip = ZipWriter::new(BufWriter::new(File::create(&path)?));
        add(&mut zip, folder, "", left_out)?;
        zip.finish().map_err(unreadable)?.into_inner().map_err(io::IntoInnerError::into_error)?.sync_all()?;
        unfinished.keep();
        Ok(())
    })();
    written.map_err(|error: Error| error.context("the backup could not be made"))
}

fn add(zip: &mut ZipWriter<BufWriter<File>>, folder: &Path, prefix: &str, left_out: &[PathBuf]) -> Result<()> {
    let mut entries = fs::read_dir(folder)?.collect::<io::Result<Vec<_>>>()?;
    entries.sort_by_key(fs::DirEntry::file_name);
    for entry in entries {
        let (path, name) = (entry.path(), entry.file_name());
        let name = format!("{prefix}{}", name.to_string_lossy());
        if entry.file_name().as_encoded_bytes().starts_with(b".") || left_out.contains(&paths::resolve(&path)) {
            continue;
        }
        let about = entry.metadata()?;
        let modified = about.modified().ok().map(chrono::DateTime::<chrono::Local>::from);
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .unix_permissions(about.mode() & 0o7777)
            .last_modified_time(
                modified.and_then(|time| DateTime::try_from(time.naive_local()).ok()).unwrap_or_default(),
            )
            .large_file(about.len() >= u32::MAX.into());
        if about.is_dir() {
            zip.add_directory(name.as_str(), options).map_err(unreadable)?;
            add(zip, &path, &format!("{name}/"), left_out)?;
        } else if about.is_file() {
            zip.start_file(name.as_str(), options).map_err(unreadable)?;
            io::copy(&mut File::open(&path)?, zip)?;
        } else if about.is_symlink() {
            zip.add_symlink(name.as_str(), fs::read_link(&path)?.to_string_lossy(), options).map_err(unreadable)?;
        }
    }
    Ok(())
}

/// Puts the new files where the old ones are. When one cannot be, the others are put back.
fn replace(new: &Path, old: &Path, folder: &Path, program: &Path) -> Result<()> {
    fs::create_dir(old)?;
    // This one is copied first, as it may be on another disk, and there may be no room for it.
    let beside = program.with_added_extension("new");
    let copied = fs::copy(new.join(program_name()), &beside);
    let replaced = copied.map(drop).and_then(|()| {
        let mut done = Vec::new();
        for name in FILES.into_iter().chain([INTERFACE]).filter(|name| new.join(name).exists()) {
            if let Err(error) = exchange(&new.join(name), &folder.join(name), &old.join(name)) {
                put_back(&done, folder, old);
                return Err(error);
            }
            done.push(name);
        }
        fs::rename(&beside, program).inspect_err(|_| put_back(&done, folder, old))
    });
    if replaced.is_err() {
        let _ = fs::remove_file(&beside);
    }
    Ok(replaced?)
}

fn put_back(names: &[&str], folder: &Path, old: &Path) {
    for name in names {
        let _ = remove(&folder.join(name));
        let _ = rename(&old.join(name), &folder.join(name));
    }
}

fn exchange(new: &Path, current: &Path, old: &Path) -> io::Result<()> {
    if current.exists() {
        rename(current, old)?;
    }
    fs::rename(new, current).inspect_err(|_| {
        let _ = rename(old, current);
    })
}

/// Moves a file or folder. One that came with a Docker image can be copied and removed, but not
/// renamed.
fn rename(from: &Path, to: &Path) -> io::Result<()> {
    match fs::rename(from, to) {
        Err(error) if error.kind() == io::ErrorKind::CrossesDevices => {
            copy(from, to)?;
            remove(from)
        }
        result => result,
    }
}

fn copy(from: &Path, to: &Path) -> io::Result<()> {
    if !from.is_dir() {
        return fs::copy(from, to).map(drop);
    }
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        copy(&entry.path(), &to.join(entry.file_name()))?;
    }
    Ok(())
}

fn remove(path: &Path) -> io::Result<()> {
    if path.is_dir() { fs::remove_dir_all(path) } else { fs::remove_file(path) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;
    use std::io::{Read, Write};

    fn write(path: PathBuf, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    #[test]
    fn releases_come_in_order() {
        for (newer, older) in [
            ("v2.0.0", "v1.99.99"),
            ("1.10.0", "v1.9.99"),
            ("v1.2.3", "v1.2.3-rc9"),
            ("v1.2.3-RC10", "v1.2.3-rc2"),
            ("v0.0.1", "nightly"),
        ] {
            assert!(version(newer) > version(older), "{newer} {older}");
        }
        assert_eq!(version("v1.2.3"), version("1.2.3"));
        for tag in ["../escape", "v1/../x", "v1?a=b", "", "1.2.3", "v1\n"] {
            assert!(!TAG.is_match(tag), "{tag}");
        }
        assert!(TAG.is_match("v1.2.3-rc1"));
    }

    #[test]
    fn only_what_is_needed_is_taken_from_a_release() {
        let dir = TempDir::new();
        let archive = dir.path().join("release.zip");
        let mut zip = ZipWriter::new(File::create(&archive).unwrap());
        let program = program_name();
        let names = ["public/a/b.js", "public/../../out", "appdata/default.json", "app.js", "version.json", &program];
        for name in names {
            zip.start_file(format!("ytdl-material/{name}"), SimpleFileOptions::default()).unwrap();
            zip.write_all(name.as_bytes()).unwrap();
        }
        zip.finish().unwrap();

        let new = dir.path().join("new");
        unpack(&archive, &new).unwrap();
        let has = |name: &str| fs::read_to_string(new.join(name)).is_ok_and(|text| text == name);
        assert!(has("public/a/b.js") && has("version.json") && has(&program));
        assert!(!new.join("appdata").exists() && !new.join("app.js").exists() && !dir.path().join("out").exists());
    }

    #[test]
    fn a_backup_holds_the_settings_and_not_the_media() {
        let dir = TempDir::new();
        let root = dir.path();
        for name in ["appdata/db.json", "appdata/backups/old.zip", "video/a.mp4", ".env", "public/index.html"] {
            write(root.join(name), name);
        }
        std::os::unix::fs::symlink("appdata/db.json", root.join("link")).unwrap();
        back_up(root, &[root.join("video"), root.join(BACKUPS)]).unwrap();
        let backups = fs::read_dir(root.join(BACKUPS)).unwrap().map(|entry| entry.unwrap().path());
        let backup = backups.into_iter().find(|path| path.file_stem() != Some("old".as_ref())).unwrap();
        let mut zip = ZipArchive::new(File::open(backup).unwrap()).unwrap();
        let names: Vec<String> = zip.file_names().map(|name| name.unwrap().into_owned()).collect();
        assert_eq!(names, ["appdata/", "appdata/db.json", "link", "public/", "public/index.html"]);
        let mut text = String::new();
        zip.by_name("appdata/db.json").unwrap().read_to_string(&mut text).unwrap();
        assert_eq!(text, "appdata/db.json");
    }

    #[test]
    fn everything_is_replaced_or_nothing() {
        let dir = TempDir::new();
        let (new, app) = (dir.path().join("new"), dir.path().join("app"));
        let fill = || {
            write(new.join(INTERFACE).join("index.html"), "new");
            write(new.join("version.json"), "new");
            write(new.join(program_name()), "new");
        };
        fill();
        write(app.join(INTERFACE).join("index.html"), "old");
        write(app.join(INTERFACE).join("gone.js"), "old");
        write(app.join("version.json"), "old");
        write(app.join("server"), "old");
        let read = |name: &str| fs::read_to_string(app.join(name)).unwrap();

        // Its place is taken by a folder, which it cannot replace.
        write(app.join("taken/file"), "old");
        assert!(replace(&new, &dir.path().join("old-1"), &app, &app.join("taken")).is_err());
        assert_eq!((read("public/index.html"), read("version.json")), ("old".into(), "old".into()));
        assert!(app.join("public/gone.js").exists() && !app.join("taken.new").exists());

        fill();
        replace(&new, &dir.path().join("old-2"), &app, &app.join("server")).unwrap();
        for name in ["public/index.html", "version.json", "server"] {
            assert_eq!(read(name), "new", "{name}");
        }
        assert!(!app.join("public/gone.js").exists() && !app.join("server.new").exists());
    }

    #[test]
    fn what_was_replaced_is_put_back_when_the_rest_cannot_be() {
        let dir = TempDir::new();
        let (new, app) = (dir.path().join("new"), dir.path().join("app"));
        for name in ["version.json", "public/index.html", &program_name()] {
            write(new.join(name), "new");
        }
        write(app.join("version.json"), "old");
        write(app.join("server"), "old");
        // A link to nothing, which a folder cannot take the place of.
        std::os::unix::fs::symlink("nowhere", app.join("public")).unwrap();
        assert!(replace(&new, &dir.path().join("old"), &app, &app.join("server")).is_err());
        let read = |name: &str| fs::read_to_string(app.join(name)).unwrap();
        assert_eq!([read("version.json"), read("server")], ["old", "old"]);
        assert_eq!(fs::read_link(app.join("public")).unwrap(), Path::new("nowhere"));
    }

    #[test]
    fn a_folder_moves_to_another_disk() {
        let (here, there) = (TempDir::new(), TempDir::new_in(Path::new("/dev/shm")));
        write(here.path().join("public/a/b.js"), "b");
        write(here.path().join("public/c.js"), "c");
        rename(&here.path().join("public"), &there.path().join("public")).unwrap();
        assert!(!here.path().join("public").exists());
        assert_eq!(fs::read_to_string(there.path().join("public/a/b.js")).unwrap(), "b");
        rename(&there.path().join("public/c.js"), &here.path().join("c.js")).unwrap();
        assert_eq!(fs::read_to_string(here.path().join("c.js")).unwrap(), "c");
    }

    #[test]
    fn a_backup_that_fails_leaves_nothing() {
        let dir = TempDir::new();
        write(dir.path().join("appdata/db.json"), "{}");
        // It is neither a file nor a folder, and reading it would never end.
        let pipe = std::process::Command::new("mkfifo").arg(dir.path().join("appdata/pipe")).status();
        assert!(pipe.unwrap().success());
        back_up(dir.path(), &[]).unwrap();
        assert_eq!(fs::read_dir(dir.path().join(BACKUPS)).unwrap().count(), 1);
        // A path that is too long to be opened, which has to be put together from two that are not.
        let half = vec!["a".repeat(250); 9].join("/");
        for name in ["one", "other"] {
            fs::create_dir_all(dir.path().join(name).join(&half)).unwrap();
        }
        fs::rename(dir.path().join("other"), dir.path().join("one").join(&half).join("other")).unwrap();
        let error = back_up(dir.path(), &[]).unwrap_err();
        assert!(error.message.starts_with("the backup could not be made: "), "{error}");
        assert_eq!(fs::read_dir(dir.path().join(BACKUPS)).unwrap().count(), 1);
    }

    #[test]
    fn there_is_one_update_at_a_time() {
        let updates = Updates { status: Mutex::new(Value::Null), program: None };
        assert!(updates.begin() && !updates.begin());
        updates.fail();
        assert!(updates.status().is_true("error") && updates.begin());
    }
}
