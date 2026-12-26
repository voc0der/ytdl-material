//! The second step of a download: having yt-dlp fetch it, and adding what it wrote to the
//! library.

use super::queue::{Done, Step, Stop};
use super::{args, choices, info, progress};
use crate::app::App;
use crate::error::Result;
use crate::js::Fields;
use crate::library::clips::{self, Origin, Range};
use crate::library::comments::{self, Sync};
use crate::library::import::{self, Downloaded};
use crate::library::{archive, chat};
use crate::media::{Kind, crop, cut_audio, id3, nfo, paths};
use crate::{log, notifications};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::Path;
use std::time::Instant;

/// Where the files of a download go.
fn folder(app: &App, download: &Value, kind: Kind) -> String {
    let options = download.value("options");
    match (options.filled("customFileFolderPath"), download.filled("user_uid")) {
        (Some(folder), _) => folder.into(),
        (None, Some(owner)) => paths::join(&app.config.text("ytdl_users_base_path"), &[owner, kind.name()]),
        (None, None) => app.config.text(&format!("ytdl_{}_folder_path", kind.name())),
    }
}

pub async fn run(app: &'static App, step: &Step, download: Value) -> std::result::Result<Done, Stop> {
    let uid = download.text("uid").unwrap_or("");
    let url = download.text("url").unwrap_or("");
    let options = download.value("options");
    let kind = Kind::named(download.text("type").unwrap_or(""));
    log::verbose(format!("Downloading {uid}"));
    std::fs::create_dir_all(folder(app, &download, kind))?;

    let fork = choices::fork(app.config, &options);
    let arguments: Vec<String> = download.list("args").iter().filter_map(Value::as_str).map(String::from).collect();
    let started = Instant::now();
    let mut progress = progress::Progress::of(&download);
    let on_line = progress.on_line();
    let ran = tokio::select! {
        ran = step.run(app, &fork, args::with_progress(&fork, arguments.clone()), url, Some(on_line)) => ran?,
        never = progress.watch(app) => match never {},
    };
    let items = progress.into_items();
    log::debug(|| format!("{} download delay: {} seconds.", kind.name(), started.elapsed().as_secs_f64()));

    let replaced = options.filled("replaceFileUID");
    let is_one = ran.items.as_ref().is_some_and(|videos| videos.len() == 1);
    if replaced.is_some() && (ran.failed || !is_one) {
        let message = "The replacement download did not complete successfully. The original file was kept.";
        return Err(Stop::failed("replacement_failed", message));
    }
    let Some(videos) = &ran.items else {
        return Err(Stop::failed("unknown_error", ran.problem("Downloader failed without an error message.")));
    };
    if videos.is_empty() {
        let message = "No output received for video download, check if it exists in your archive.";
        return Err(Stop::failed("no_output", message));
    }

    step.finish(app).await?;
    let mut files: Vec<(&Value, Value)> = Vec::new();
    let mut paths = HashSet::new();
    let mut problem = None;
    for video in videos {
        let Some(name) = video.filled("_filename") else {
            log::warn(format!("Skipping output item without _filename for download '{uid}'."));
            continue;
        };
        // A playlist can have a video twice.
        if !paths.insert(name) {
            continue;
        }
        match keep(app, &download, video, kind, &arguments).await {
            Ok(Some(file)) => files.push((video, file)),
            Ok(None) => log::warn(format!("Failed to register downloaded file '{name}' in DB.")),
            Err(error) => {
                log::error(format!("Could not add downloaded file '{name}' to the library: {error}"));
                problem = Some(error);
            }
        }
    }

    let uids = progress::uids_in_order(&items, &files);
    if uids.is_empty() {
        return Err(match problem {
            Some(error) => Stop::Broken(error),
            None => Stop::failed("no_metadata", "Downloaded file failed to result in metadata object."),
        });
    }
    let title = download.text("title").unwrap_or("");
    let container = info::container(app, title, &uids, &options, download.filled("user_uid")).await?;
    let items = Some(progress::finished_items(items, videos)).filter(|items| !items.is_empty());
    let changes = json!({
        "playlist_item_progress": items,
        "file_uids": uids,
        "container": container,
    });
    Ok(Done { changes, finished: true })
}

/// Finishes one video yt-dlp downloaded and adds it to the library. None when it cannot be added.
async fn keep(
    app: &'static App,
    download: &Value,
    video: &Value,
    kind: Kind,
    arguments: &[String],
) -> Result<Option<Value>> {
    let options = download.value("options");
    let owner = download.filled("user_uid");
    let subscription = download.filled("sub_id");
    let written = video.text("_filename").unwrap_or("");
    let base = paths::without_extension(written);
    let path = format!("{base}{}", kind.extension());
    let name = base.rsplit('/').next().unwrap_or(base);

    // Merging formats leaves this extension on at times.
    let misnamed = format!("{written}.webm");
    if !Path::new(written).exists() && Path::new(&misnamed).exists() {
        match std::fs::rename(&misnamed, written) {
            Ok(()) => log::info(format!("Renamed {name}.webm to {name}")),
            Err(error) => {
                log::error(format!("Failed to rename file {written} to its appropriate extension: {error}"));
            }
        }
    }

    // A clip goes by its own title and length, here and in what is beside it.
    let clip = Range::wanted(&options.value("cropFileSettings")).map(|range| range.within(video.field("duration")));
    let described = clip.map(|clip| clips::info(video, clip, Origin::Download));
    let described = described.as_ref().unwrap_or(video);

    if kind == Kind::Audio {
        // A song of a playlist from elsewhere is tagged as it is listed there, rather than as
        // the video it was found as.
        let listed = options.value("trackMetadata");
        let title = listed.filled("title").or(described.filled("title"));
        let artist = listed.filled("artist").or(video.filled("artist")).or(video.filled("uploader"));
        let tagged = tokio::task::block_in_place(|| id3::write(&path, title, artist));
        if let Err(error) = tagged {
            log::error(format!("Failed to apply ID3 tag to audio file {path}: {error}"));
        }
    }
    if app.config.is_on("ytdl_generate_nfo_files")
        && let Err(error) = std::fs::write(format!("{base}.nfo"), nfo::of(described))
    {
        log::error(format!("Could not write the NFO file of '{path}': {error}"));
    }

    // Before it is cropped, which would encode the lag that cuts leave into the file for good.
    if kind == Kind::Video && cut_audio::cuts_ranges(arguments) {
        match cut_audio::resync(&path).await {
            Ok(0) => {}
            Ok(dropped) => log::verbose(format!(
                "Dropped {dropped} audio packets that cutting left in '{path}', putting its audio back in sync."
            )),
            Err(error) => {
                log::warn(format!("Could not put the audio of '{path}' back in sync after cutting it: {error}"));
            }
        }
    }
    // Left whole when this fails, it is registered as the video it is.
    let mut is_clip = false;
    if let Some(clip) = clip {
        is_clip = crop::in_place(app, &path, clip).await;
        if is_clip && let Err(error) = clips::mark(&path, kind, clip) {
            log::warn(format!("Could not mark '{path}' as a clip in its info JSON: {error}"));
        }
    }

    let file = Downloaded {
        path: &path,
        kind,
        owner,
        subscription,
        category: download.value("category"),
        replacing: options.filled("replaceFileUID"),
    };
    let Some(file) = import::register_download(app, &file).await? else { return Ok(None) };

    // The list is of whole videos. A clip on it would keep the video from being downloaded.
    if !is_clip {
        let item = archive::Item {
            extractor: video.value("extractor"),
            id: video.value("id"),
            kind: kind.name().into(),
            owner,
            subscription,
        };
        if let Err(error) = archive::add(app, &item, video.value("title")).await {
            // It is in the library all the same.
            log::error(format!("Could not add '{path}' to the archive: {error}"));
        }
    }
    notifications::download_complete(app, &file, owner).await;
    app.hooks.download_finished(app, &file, download);
    chat::follow(app, download.text("url").unwrap_or(""), &file);
    let sync = options.value("playlistSync");
    let youtube = sync.filled("sync_uid").filter(|_| sync.text("source") == Some("youtube"));
    let sync = Sync { spotify: options.is_truthy("spotifySyncUid"), youtube: youtube.map(String::from) };
    comments::queue(app, &file, sync);
    Ok(Some(file))
}
