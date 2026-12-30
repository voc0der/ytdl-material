mod ai;
mod app;
mod auth;
mod config;
mod data;
mod db;
mod discover;
mod downloads;
mod error;
mod feed;
mod hooks;
mod http;
mod js;
mod jsonfile;
mod library;
mod log;
mod media;
mod migration;
mod notifications;
#[cfg(test)]
mod properties;
mod redis;
mod remote;
mod routes;
mod schedule;
mod subscriptions;
mod syncs;
mod tasks;
#[cfg(test)]
mod testing;
mod tls;
mod update;
mod ytdlp;
mod zip;

use crate::error::{Error, Result};
use crate::http::server::Ended;
use serde_json::Value;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, ExitCode};
use std::time::Duration;
use tokio::runtime::Runtime;

fn main() -> ExitCode {
    if std::env::args_os().nth(1).is_some_and(|argument| argument == "--version") {
        println!("ytdl-material {}", *data::VERSION);
        return ExitCode::SUCCESS;
    }
    // Looked up now, as an update puts another program in its place.
    let program = std::env::current_exe().ok();
    // Before there is a second thread: the umask is the whole process's.
    let process = app::set_up_process();
    log::init();
    match run(process) {
        Ok(Ended::Stopped) => ExitCode::SUCCESS,
        Ok(Ended::ToRestart) => start_again(program),
        Err(error) => {
            log::error(error.to_string());
            ExitCode::FAILURE
        }
    }
}

fn run(process: Value) -> Result<Ended> {
    let failed = |error: Error| error.context("Startup failed");
    let runtime = Runtime::new().map_err(|error| failed(error.into()))?;
    let ended = runtime.block_on(async {
        let app = app::App::start(process).await.map_err(failed)?;
        http::server::run(app).await
    });
    // Ends what is still at work, and with it the programs that were started for it. A thread
    // that is busy, as with a scan of the library, does not hold up a stop for longer than this.
    runtime.shutdown_timeout(Duration::from_secs(2));
    ended
}

/// The process manager starts a server again that did not end well. Where there is none, as in the
/// Docker image, the server does it itself, and stays the same process.
fn start_again(program: Option<PathBuf>) -> ExitCode {
    let in_place = std::env::var("YTDL_RESTART_IN_PLACE").is_ok_and(|value| value == "true");
    if let Some(program) = program.filter(|_| in_place) {
        // This only comes back when it did not work.
        let error = Command::new(program).args(std::env::args_os().skip(1)).exec();
        log::error(format!("The server could not start itself again: {error}"));
    }
    ExitCode::FAILURE
}
