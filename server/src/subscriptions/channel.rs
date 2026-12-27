//! The playlists of a channel, which a subscription can keep as playlists here.

use super::line::Check;
use super::{Halt, arguments, recent, source};
use crate::app::App;
use crate::error::Error;
use crate::js::{self, Fields};
use crate::library::playlists;
use crate::log;
use crate::ytdlp::Listener;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};

fn text(value: &Value, name: &str) -> Option<String> {
    value.text(name).map(js::trim).filter(|text| !text.is_empty()).map(String::from)
}

struct Playlist {
    id: String,
    title: String,
    url: String,
    videos: Vec<String>,
}

fn playlists_of(channel: &Value) -> Vec<Playlist> {
    let mut seen = HashSet::new();
    let entries = channel.list("entries").iter().filter_map(|entry| Some((entry, text(entry, "id")?)));
    let entries = entries.filter(|(_, id)| seen.insert(id.clone()));
    entries
        .map(|(entry, id)| {
            let encoded: String = url::form_urlencoded::byte_serialize(id.as_bytes()).collect();
            Playlist {
                title: text(entry, "title").unwrap_or_else(|| id.clone()),
                url: text(entry, "url").unwrap_or_else(|| format!("https://www.youtube.com/playlist?list={encoded}")),
                videos: Vec::new(),
                id,
            }
        })
        .collect()
}

/// Lists the channel's playlists and keeps them with the subscription, and gives the videos of
/// each. Those that were downloaded already are put in their playlists; the rest join theirs as
/// they are.
///
/// One run lists the playlists, and one more goes through them all, so that a channel with many
/// costs two runs and not one for each.
pub async fn retrieve(app: &'static App, check: &Check, subscription: &mut Value) -> Result<Vec<Value>, Halt> {
    let name = subscription.text("name").unwrap_or("").to_string();
    let Some(id) = recent::channel_id(subscription) else {
        log::verbose(format!(
            "Subscription: {name} has no channel id yet, so its playlists are left for a later check."
        ));
        return Ok(Vec::new());
    };
    let url = format!("https://www.youtube.com/channel/{id}/playlists");
    let fork = arguments::fork(app.config);
    let shared = arguments::of_playlists(app.config, subscription);
    let listing = [shared.clone(), vec!["--dump-single-json".into()]].concat();
    let run = check.work.run(app, &fork, listing, &[&url], Listener::default()).await?;
    let channel = run.found().and_then(|found| found.iter().find(|item| item.value("entries").is_array()));
    let Some(channel) = channel else {
        return Err(Halt::Failed(Error::new(run.problem("the downloader gave no answer, and no reason."))));
    };

    let mut found = playlists_of(channel);
    let mut videos = Vec::new();
    if !found.is_empty() {
        // Each as it comes, so that a playlist that is private costs only itself.
        let entries = Arc::new(Mutex::new(Vec::new()));
        let taken = entries.clone();
        let item = Box::new(move |entry: Value| taken.lock().unwrap_or_else(PoisonError::into_inner).push(entry));
        let urls: Vec<&str> = found.iter().map(|playlist| playlist.url.as_str()).collect();
        let listing = [shared, vec!["--dump-json".into()]].concat();
        let run = check.work.run(app, &fork, listing, &urls, Listener { line: None, item: Some(item) }).await?;
        if run.failed {
            let reason = run.problem("the downloader gave no reason.");
            log::warn(format!("Subscription: some playlists of {name} could not be listed: {reason}"));
        }
        let entries = std::mem::take(&mut *entries.lock().unwrap_or_else(PoisonError::into_inner));
        for entry in entries {
            let playlist = found.iter_mut().find(|playlist| entry.text("playlist_id") == Some(&playlist.id));
            if let (Some(video), Some(playlist)) = (text(&entry, "id"), playlist) {
                if !playlist.videos.contains(&video) {
                    playlist.videos.push(video);
                }
                videos.push(entry);
            }
        }
    }
    let count = found.len();
    let kept: Vec<Value> = found
        .into_iter()
        .map(|playlist| json!({"id": playlist.id, "title": playlist.title, "video_ids": playlist.videos}))
        .collect();
    source::change(app, subscription, json!({"channel_playlists": kept})).await?;
    let id = subscription.text("id").unwrap_or("");
    playlists::sync_subscription(app, id, subscription.filled("user_uid"), None).await;
    log::verbose(format!("Subscription: found {count} playlists on {name}."));
    Ok(videos)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_playlist_is_listed_once_and_has_a_title() {
        let channel = json!({"entries": [
            {"id": " a&b ", "title": " "}, {"id": "c", "title": "C", "url": "https://example.com/c"}, {"id": "c"}, null,
        ]});
        let found: Vec<_> =
            playlists_of(&channel).into_iter().map(|found| (found.id, found.title, found.url)).collect();
        let first = ("a&b".into(), "a&b".into(), "https://www.youtube.com/playlist?list=a%26b".into());
        assert_eq!(found, [first, ("c".into(), "C".into(), "https://example.com/c".into())]);
    }
}
