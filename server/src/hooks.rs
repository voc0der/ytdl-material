//! Scripts an administrator puts in hooks/, beside appdata/: those in started.d run once the
//! server listens, and those in download-finished.d after each new file. Nothing in the app or
//! its API can add or change one. The scripts of init.d are the container's.

use crate::app::App;
use crate::js::{self, Fields};
use crate::log;
use crate::media::paths;
use serde_json::Value;
use std::io;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

const DOWNLOAD_FINISHED: &str = "download-finished.d";

type Environment = Vec<(&'static str, String)>;

/// The scripts to run after downloads, one at a time in the order the files finished, so that a
/// playlist of hundreds does not start hundreds at once.
pub struct Queue(mpsc::UnboundedSender<Environment>);

impl Queue {
    pub fn start(folder: PathBuf) -> Self {
        let (sender, mut waiting) = mpsc::unbounded_channel::<Environment>();
        tokio::spawn(async move {
            while let Some(environment) = waiting.recv().await {
                run_stage(&folder, DOWNLOAD_FINISHED, &environment).await;
            }
        });
        Self(sender)
    }

    pub fn download_finished(&self, app: &App, file: &Value, download: &Value) {
        if !folder(app).join(DOWNLOAD_FINISHED).exists() {
            return;
        }
        let text = |name: &str| file.field(name).filter(|value| js::truthy(value)).map(js::to_text).unwrap_or_default();
        let either = |name: &str| file.filled(name).or(download.filled(name)).unwrap_or("").to_string();
        let path = file.filled("path").map(paths::comparable).unwrap_or_default();
        let _ = self.0.send(vec![
            ("YTDL_FILE_PATH", path),
            ("YTDL_FILE_UID", text("uid")),
            ("YTDL_FILE_TITLE", text("title")),
            ("YTDL_FILE_URL", text("url")),
            ("YTDL_FILE_TYPE", if file.is_truthy("isAudio") { "audio" } else { "video" }.into()),
            ("YTDL_USER_UID", either("user_uid")),
            ("YTDL_SUBSCRIPTION_ID", either("sub_id")),
            ("YTDL_DOWNLOAD_UID", download.text("uid").unwrap_or("").into()),
        ]);
    }
}

pub fn folder(app: &App) -> PathBuf {
    app.folder.join("hooks")
}

pub async fn started(app: &App, port: u16) {
    let environment = vec![("YTDL_PORT", port.to_string()), ("YTDL_URL", app.config.text("ytdl_url"))];
    run_stage(&folder(app), "started.d", &environment).await;
}

/// The scripts of a stage, by name. One that cannot be run is said so, as a missing chmod +x is
/// the usual reason that a hook does nothing.
fn scripts(folder: &Path, stage: &str) -> Vec<PathBuf> {
    let folder = folder.join(stage);
    let entries = match std::fs::read_dir(&folder) {
        Ok(entries) => entries,
        Err(error) if matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => return vec![],
        Err(error) => {
            log::warn(format!("Could not read the hooks in {}: {error}", folder.display()));
            return vec![];
        }
    };
    let mut names: Vec<_> = entries.flatten().map(|entry| entry.file_name()).collect();
    names.sort();
    let is_script = |path: &PathBuf| {
        let Ok(metadata) = std::fs::metadata(path) else { return false };
        let is_executable = metadata.permissions().mode() & 0o111 != 0;
        if metadata.is_file() && !is_executable {
            let name = path.file_name().unwrap_or_default().to_string_lossy();
            log::warn(format!("Skipping hook {stage}/{name}: it is not executable (chmod +x it)."));
        }
        metadata.is_file() && is_executable
    };
    let visible = names.into_iter().filter(|name| !name.to_string_lossy().starts_with('.'));
    visible.map(|name| folder.join(name)).filter(is_script).collect()
}

async fn log_lines(prefix: &str, output: Option<impl AsyncRead + Unpin>, write: fn(String)) {
    let Some(output) = output else { return };
    let mut lines = BufReader::new(output);
    let mut line = Vec::new();
    while lines.read_until(b'\n', &mut line).await.is_ok_and(|read| read > 0) {
        let text = String::from_utf8_lossy(&line);
        if !text.trim_end().is_empty() {
            write(format!("{prefix} {}", text.trim_end()));
        }
        line.clear();
    }
}

async fn run_stage(folder: &Path, stage: &str, environment: &Environment) {
    let event = stage.trim_end_matches(".d");
    for script in scripts(folder, stage) {
        let prefix = format!("[hook {stage}/{}]", script.file_name().unwrap_or_default().to_string_lossy());
        let start = |mut command: Command| {
            command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
            command.env("YTDL_EVENT", event).envs(environment.iter().map(|(name, value)| (name, value)));
            command.spawn()
        };
        let started = start(Command::new(&script)).or_else(|error| {
            // A script that does not say what runs it is for the shell.
            if error.raw_os_error() != Some(libc::ENOEXEC) {
                return Err(error);
            }
            let mut shell = Command::new("/bin/sh");
            shell.arg(paths::resolve(&script));
            start(shell)
        });
        let mut child = match started {
            Ok(child) => child,
            Err(error) => {
                log::error(format!("{prefix} could not start: {error}"));
                continue;
            }
        };
        let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
        tokio::join!(log_lines(&prefix, stdout, log::info), log_lines(&prefix, stderr, log::warn));
        let ended = child.wait().await;
        if !ended.as_ref().is_ok_and(ExitStatus::success) {
            let how = ended.map_or_else(|error| error.to_string(), |status| status.to_string());
            log::error(format!("{prefix} failed with {how}."));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    fn script(folder: &Path, name: &str, text: &str, mode: u32) {
        std::fs::write(folder.join(name), text).unwrap();
        std::fs::set_permissions(folder.join(name), std::fs::Permissions::from_mode(mode)).unwrap();
    }

    #[tokio::test]
    async fn scripts_run_in_order_with_or_without_a_first_line() {
        let folder = TempDir::new();
        let stage = folder.path().join("started.d");
        std::fs::create_dir(&stage).unwrap();
        let line = "echo \"$YTDL_EVENT $YTDL_PORT $0\" >> \"$YTDL_URL\"\n";
        script(&stage, "20-b", line, 0o755);
        script(&stage, "10-a", &format!("#!/bin/sh\n{line}"), 0o755);
        script(&stage, ".hidden", line, 0o755);
        script(&stage, "30-c", line, 0o644);
        let written = folder.path().join("written");
        let environment = vec![("YTDL_PORT", "80".into()), ("YTDL_URL", written.to_string_lossy().into_owned())];
        run_stage(folder.path(), "started.d", &environment).await;
        run_stage(folder.path(), "missing.d", &environment).await;
        let lines = std::fs::read_to_string(written).unwrap();
        let expected = ["10-a", "20-b"].map(|name| format!("started 80 {}\n", stage.join(name).display()));
        assert_eq!(lines, expected.concat());
    }

    #[tokio::test]
    async fn a_queue_ends_with_the_server_and_a_folder_that_cannot_be_read_holds_nothing() {
        let dir = TempDir::new();
        let ran = dir.path().join("ran");
        let folder = dir.path().join(DOWNLOAD_FINISHED);
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("note"), "echo \"$YTDL_EVENT $NAME\" >> \"$RAN\"\nexit 3\n").unwrap();
        std::fs::set_permissions(folder.join("note"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let queue = Queue::start(dir.path().into());
        for name in ["one", "two"] {
            queue.0.send(vec![("NAME", name.into()), ("RAN", ran.to_string_lossy().into())]).unwrap();
        }
        let sender = queue.0.clone().downgrade();
        drop(queue);
        while sender.upgrade().is_some() || std::fs::read_to_string(&ran).unwrap_or_default().lines().count() < 2 {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert_eq!(std::fs::read_to_string(&ran).unwrap(), "download-finished one\ndownload-finished two\n");
        // Let it hear that there is nobody left to send it anything.
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;

        std::os::unix::fs::symlink("started.d", dir.path().join("started.d")).unwrap();
        assert!(scripts(dir.path(), "started.d").is_empty() && scripts(dir.path(), "other.d").is_empty());
    }
}
