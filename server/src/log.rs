//! The server log: the console, appdata/logs/combined.log and appdata/logs/error.log, in the
//! format the Settings page and log watchers already read.

use crate::js;
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU8, Ordering};

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u8)]
pub enum Level {
    Error,
    Warn,
    Info,
    Http,
    Verbose,
    Debug,
    Silly,
}

const LEVELS: [(&str, Level); 7] = [
    ("error", Level::Error),
    ("warn", Level::Warn),
    ("info", Level::Info),
    ("http", Level::Http),
    ("verbose", Level::Verbose),
    ("debug", Level::Debug),
    ("silly", Level::Silly),
];

/// In the order they are read. The first one that is set and not empty is the one in force.
const ENV_VARIABLES: [&str; 4] = ["ytdl_log_level", "YTDL_LOG_LEVEL", "ytdl_logger_level", "YTDL_LOGGER_LEVEL"];

/// The levels the Settings page offers.
const CONFIGURABLE: [&str; 5] = ["error", "warn", "info", "verbose", "debug"];

static LEVEL: AtomicU8 = AtomicU8::new(Level::Info as u8);
static FILES: OnceLock<(Option<File>, Option<File>)> = OnceLock::new();

fn parse_level(name: &str) -> Option<(&'static str, Level)> {
    let name = name.trim().to_lowercase();
    let name = if name == "warning" { "warn" } else { &name };
    LEVELS.into_iter().find(|(known, _)| *known == name)
}

fn env_level() -> Option<(&'static str, String)> {
    ENV_VARIABLES.iter().find_map(|variable| Some((*variable, env::var(variable).ok().filter(|v| !v.is_empty())?)))
}

/// Opens the log files under the working directory and sets the level from the environment.
pub fn init() {
    let folder = Path::new("appdata/logs");
    let _ = fs::create_dir_all(folder);
    let open = |name: &str| OpenOptions::new().create(true).append(true).open(folder.join(name)).ok();
    let _ = FILES.set((open("combined.log"), open("error.log")));

    let level = match env_level() {
        Some((_, raw)) => parse_level(&raw).map(|(_, level)| level),
        None if env::var("YTDL_MODE").as_deref() == Ok("debug") => Some(Level::Debug),
        None => Some(Level::Info),
    };
    LEVEL.store(level.unwrap_or(Level::Info) as u8, Ordering::Relaxed);
    if let (None, Some((_, raw))) = (level, env_level()) {
        warn(format!("Invalid log level '{raw}' from environment. Falling back to 'info'."));
    }
}

/// The level an environment variable holds the log at and which one, or None when the saved
/// setting decides.
pub fn env_override() -> Option<(&'static str, &'static str)> {
    let (variable, raw) = env_level()?;
    Some((parse_level(&raw).map_or("info", |(name, _)| name), variable))
}

/// Applies the saved setting.
pub fn set_configured_level(name: &str) {
    let level = match parse_level(name) {
        Some((known, level)) if known == name && CONFIGURABLE.contains(&name) => level,
        _ => {
            error(format!(
                "{name} is not a valid logger level! Choose one of the following: {}.",
                CONFIGURABLE.join(", ")
            ));
            Level::Info
        }
    };
    LEVEL.store(level as u8, Ordering::Relaxed);
}

fn write(level: Level, label: &str, message: &str) {
    // The unit tests have it refuse thousands of things.
    if level as u8 > LEVEL.load(Ordering::Relaxed) || cfg!(test) {
        return;
    }
    let time = js::now_text();
    let line = format!("{time} {label}: {message}\n");
    let _ = std::io::stdout().lock().write_all(line.as_bytes());
    if let Some((combined, errors)) = FILES.get() {
        // One write per line, on a file opened for appending, so lines never interleave.
        let targets = [combined.as_ref(), errors.as_ref().filter(|_| level == Level::Error)];
        for mut file in targets.into_iter().flatten() {
            let _ = file.write_all(line.as_bytes());
        }
    }
}

pub fn error(message: impl AsRef<str>) {
    write(Level::Error, "ERROR", message.as_ref());
}

pub fn warn(message: impl AsRef<str>) {
    write(Level::Warn, "WARN", message.as_ref());
}

pub fn info(message: impl AsRef<str>) {
    write(Level::Info, "INFO", message.as_ref());
}

pub fn verbose(message: impl AsRef<str>) {
    write(Level::Verbose, "VERBOSE", message.as_ref());
}

/// For what is only worth putting together when somebody is looking.
pub fn debug<T: AsRef<str>>(message: impl FnOnce() -> T) {
    if Level::Debug as u8 <= LEVEL.load(Ordering::Relaxed) {
        write(Level::Debug, "DEBUG", message().as_ref());
    }
}

/// A name a request sent, for a log line: quoted, one line, and never long.
pub fn quote(text: &str) -> String {
    crate::js::stringify(&crate::js::slice_to(text, 100).into())
}
