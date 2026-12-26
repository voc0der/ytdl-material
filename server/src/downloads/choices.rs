//! What the options a download is stored with ask for.

use crate::config::Config;
use crate::js::{self, Fields};
use crate::ytdlp::{self, YT_DLP};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

/// Formats as the download dialog names them for a video with several languages, 251-1+137-0.
static LANGUAGE_FORMATS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9]+-[0-9]+(?:\+[0-9]+-[0-9]+)?$").expect("the pattern is valid"));

pub fn language<'a>(options: &'a Value, name: &str) -> Option<&'a str> {
    options.text(name).map(js::trim).filter(|language| !language.is_empty())
}

pub fn wants_automatic_subtitles(options: &Value) -> bool {
    options.text("selectedSubtitleType").is_some_and(|kind| js::trim(kind).to_lowercase() == "automatic")
}

/// The downloader for a download: the configured one, unless only yt-dlp can do what it asks.
pub fn fork(config: &Config, options: &Value) -> String {
    let format = options.text("customQualityConfiguration").map_or("", js::trim);
    let needs_yt_dlp = options.is_truthy("forceYtDlp")
        || ytdlp::impersonates(config)
        || language(options, "selectedAudioLanguage").is_some()
        || language(options, "selectedSubtitleLanguage").is_some()
        || format.contains("[language=")
        || LANGUAGE_FORMATS.is_match(format);
    if needs_yt_dlp { YT_DLP.into() } else { ytdlp::default_fork(config) }
}
