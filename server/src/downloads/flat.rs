//! What yt-dlp lists of a playlist or a search, without looking into any of the videos.

use super::args::{with_cookies, with_impersonation};
use crate::app::App;
use crate::js::Fields;
use crate::log;
use crate::ytdlp::{self, YT_DLP};
use serde_json::Value;
use std::ops::RangeInclusive;
use std::time::Duration;

/// A playlist of thousands takes a while.
const LIMIT: Duration = Duration::from_secs(10 * 60);

/// The listing, whole or some of it, which has the playlist's own fields and its `entries`, or else what yt-dlp said.
pub async fn list_flat(app: &'static App, target: &str, part: Option<RangeInclusive<usize>>) -> Result<Value, String> {
    let mut arguments = ["--flat-playlist", "--dump-single-json"].map(String::from).to_vec();
    if let Some(part) = part {
        arguments.extend(["--playlist-items".into(), format!("{}:{}", part.start(), part.end())]);
    }
    let arguments = with_impersonation(app.config, YT_DLP, with_cookies(arguments));
    let Some(run) = ytdlp::run_within(app, YT_DLP, arguments, target, LIMIT).await else {
        return Err(format!("{YT_DLP} took too long to answer."));
    };
    let listing = run.found().and_then(|items| items.iter().find(|item| item.value("entries").is_array())).cloned();
    listing.ok_or_else(|| run.problem(&format!("{YT_DLP} returned no JSON output and did not provide stderr.")))
}

/// What a search finds. None when it failed, which is logged.
pub async fn search(app: &'static App, target: &str, most: Option<usize>) -> Option<Vec<Value>> {
    let listing = list_flat(app, target, most.map(|most| 1..=most))
        .await
        .inspect_err(|reason| log::error(format!("Search failed: {reason}")));
    let is_usable =
        |entry: &&Value| entry.is_truthy("id") && (entry.is_truthy("url") || entry.is_truthy("webpage_url"));
    Some(listing.ok()?.list("entries").iter().filter(is_usable).cloned().collect())
}
