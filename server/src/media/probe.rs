//! Asking ffprobe and ffmpeg.

use crate::js::Fields;
use serde_json::{Map, Value};
use std::io;
use std::process::{Output, Stdio};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

/// One of the two, which a variable of the install can name. It does not outlive who started it.
pub fn program(variable: &str, name: &str) -> Command {
    let path = std::env::var_os(variable).filter(|path| !path.is_empty()).unwrap_or_else(|| name.into());
    let mut command = Command::new(path);
    command.stdin(Stdio::null()).kill_on_drop(true);
    command
}

pub struct Probed {
    pub streams: Vec<Value>,
    pub format: Value,
    /// The container's tags. Their names are lowercase here, whatever the container writes.
    pub tags: Map<String, Value>,
}

/// What ffprobe prints, or None when it fails.
pub async fn ffprobe(arguments: &[&str]) -> Option<String> {
    let output = program("FFPROBE_PATH", "ffprobe").args(arguments).output().await.ok()?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

/// What ffprobe says about a file, or None when it cannot say.
pub async fn probe(path: &str) -> Option<Probed> {
    // A name that starts with a dash would be read as an option.
    let path = if path.starts_with('-') { format!("./{path}") } else { path.to_string() };
    let options = ["-v", "quiet", "-print_format", "json", "-show_streams", "-show_format", &path];
    let found: Value = serde_json::from_str(&ffprobe(&options).await?).ok()?;
    let format = found.value("format");
    let tags = format.field("tags").and_then(Value::as_object);
    let tags = tags.into_iter().flatten().map(|(name, value)| (name.to_lowercase(), value.clone())).collect();
    Some(Probed { streams: found.list("streams").to_vec(), format, tags })
}

/// The first line of ffmpeg's output, which is what went wrong when it only logs errors.
fn reason(output: &Output) -> String {
    let text = String::from_utf8_lossy(&output.stderr);
    // x265 says this in a container each time, and it is nothing that it needs.
    let mut lines = text.lines().map(str::trim).filter(|line| !line.is_empty() && !line.starts_with("set_mempolicy"));
    match lines.next() {
        None => format!("ffmpeg exited with code {}", output.status.code().unwrap_or(-1)),
        Some(line) => crate::js::slice_to(line, 300).to_string(),
    }
}

/// Told how many seconds of the output are there.
pub type OnTime<'a> = &'a (dyn Fn(f64) + Send + Sync);

/// Runs ffmpeg to its end, and says what went wrong if anything did.
pub async fn ffmpeg(arguments: &[&str]) -> Result<(), String> {
    ffmpeg_watched(arguments, &|_| {}).await
}

pub async fn ffmpeg_watched(arguments: &[&str], on_time: OnTime<'_>) -> Result<(), String> {
    let run = async {
        let mut command = program("FFMPEG_PATH", "ffmpeg");
        command.args(["-hide_banner", "-v", "error", "-nostats", "-progress", "pipe:1"]).args(arguments);
        let mut child = command.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
        let mut lines = BufReader::new(child.stdout.take().expect("it is piped")).lines();
        let watch = async {
            while let Ok(Some(line)) = lines.next_line().await {
                // In microseconds. It is N/A until there is something.
                if let Some(Ok(time)) = line.strip_prefix("out_time_us=").map(str::parse::<i64>) {
                    on_time(time.max(0) as f64 / 1e6);
                }
            }
        };
        let (output, ()) = tokio::join!(child.wait_with_output(), watch);
        output as io::Result<Output>
    };
    match run.await {
        Ok(output) if output.status.success() => Ok(()),
        Ok(output) => Err(reason(&output)),
        Err(error) => Err(error.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::process::ExitStatusExt;
    use std::process::ExitStatus;

    #[test]
    fn a_failure_that_ffmpeg_says_nothing_of_has_its_code() {
        let output =
            |stderr: &str| Output { status: ExitStatus::from_raw(3 << 8), stdout: vec![], stderr: stderr.into() };
        assert_eq!(reason(&output("\n")), "ffmpeg exited with code 3");
        assert_eq!(reason(&output("set_mempolicy: no\n\n It broke \nand more")), "It broke");
    }
}
