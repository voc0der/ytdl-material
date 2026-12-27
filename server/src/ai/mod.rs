//! Transcripts of what is in the library, by servers on the local network: one that runs a model,
//! spoken to as llama.cpp, Ollama and the like have it, and a Whisper server, or either of them.

mod network;
mod prompts;
mod server;
mod settings;
mod transcription;
mod whisper;

pub use server::models;
pub use settings::{Settings, check_server, validate};
pub use transcription::{run, start, status};

use crate::app::App;
use crate::error::Result;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::watch;

/// How long a server has to say what it runs.
const QUESTION_LIMIT: Duration = Duration::from_secs(15);
/// How long it has for a stretch of a file. It can have to load its model first.
const WORK_LIMIT: Duration = Duration::from_secs(10 * 60);

const CLOSE_LIMIT: Duration = Duration::from_secs(2);

#[derive(Default)]
pub struct Ai {
    /// Told why work is to stop.
    stop: watch::Sender<&'static str>,
    /// What is being transcribed now, by file.
    jobs: Mutex<HashMap<String, transcription::Job>>,
}

impl Ai {
    /// Nothing goes on with settings that were changed.
    pub fn on_change(&self, key: &str) {
        if key.starts_with("ytdl_ai_") {
            self.stop.send_replace("AI settings changed");
        }
    }

    /// Stops what is under way, as the server is stopping, and waits until it has tidied up.
    pub async fn close(&self) {
        self.stop.send_replace("the server is stopping");
        let _ = tokio::time::timeout(CLOSE_LIMIT, self.stop.closed()).await;
    }
}

/// What the Whisper server runs.
pub async fn whisper_name(app: &App) -> Result<String> {
    whisper::Whisper::at(&Settings::of(app.config).whisper_url)?.name().await
}
