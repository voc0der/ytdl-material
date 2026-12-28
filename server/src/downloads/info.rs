//! The first step of a download: asking yt-dlp what a link is of, and deciding from that what
//! is downloaded and under which names.

use super::args::{self, Asked};
use super::queue::{Done, Failure, Step, Stop};
use super::{TABLE, batch, choices, playlist, progress, size};
use crate::app::App;
use crate::db::{Filter, Sort};
use crate::js::{self, Fields};
use crate::library::clips::{self, Origin, Range};
use crate::library::{archive, categories, duplicates, files, playlists};
use crate::log;
use crate::media::{Kind, paths};
use crate::ytdlp::{self, Run};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

const MEMBERS_ONLY: &str = "Join this channel to get access to members-only content";

/// What yt-dlp is run with to be asked about a link.
fn question(app: &App, url: &str, arguments: &[String], options: &Value) -> (String, Vec<String>) {
    // What chooses the format and the name stays, so that the answer is of the file there will be.
    let mut arguments = args::for_lookup(arguments);
    if url.contains("list=") && !args::has(&arguments, "--ignore-errors") {
        arguments.push("--ignore-errors".into());
    }
    arguments.push("--dump-json".into());
    (choices::fork(app.config, options), args::with_cookies(arguments))
}

fn answer(url: &str, fork: &str, run: Run) -> Result<Vec<Value>, Failure> {
    if run.found().is_some() {
        return Ok(run.items.unwrap_or_default());
    }
    let problem = run.problem(&format!("{fork} returned no JSON output and did not provide stderr."));
    let kind = if problem.contains(MEMBERS_ONLY) { "join_only" } else { "info_retrieve_failed" };
    let message = format!("Error while retrieving info on video with URL {url} with the following message: {problem}");
    Err(Failure::new(kind, message))
}

/// The videos a link is of, each as yt-dlp describes it, for a download with these arguments.
pub async fn look_up(
    app: &'static App,
    url: &str,
    arguments: &[String],
    options: &Value,
) -> Result<Vec<Value>, Failure> {
    let (fork, arguments) = question(app, url, arguments, options);
    answer(url, &fork, ytdlp::run(app, &fork, arguments, url).await)
}

/// The same, for something that can do without. It is given up on after a while.
pub async fn look_up_within(
    app: &'static App,
    url: &str,
    arguments: &[String],
    limit: Duration,
) -> Result<Vec<Value>, Failure> {
    let (fork, arguments) = question(app, url, arguments, &Value::Null);
    let run = ytdlp::run_within(app, &fork, arguments, url, limit).await;
    let late = || Failure::new("info_retrieve_failed", format!("{fork} took too long to look up {url}"));
    answer(url, &fork, run.ok_or_else(late)?)
}

async fn ask(
    app: &'static App,
    step: &Step,
    url: &str,
    arguments: &[String],
    options: &Value,
) -> Result<Vec<Value>, Stop> {
    let (fork, arguments) = question(app, url, arguments, options);
    Ok(answer(url, &fork, step.run(app, &fork, arguments, url, None).await?)?)
}

fn with_file(mut videos: Vec<Value>) -> Vec<Value> {
    videos.retain(|video| video.is_truthy("_filename"));
    videos
}

fn with_name_suffix(videos: Vec<Value>, suffix: &str) -> Vec<Value> {
    let rename = |mut video: Value| {
        if let Some(name) = video.text("_filename").map(|name| args::name_with_suffix(name, suffix)) {
            video["_filename"] = name.into();
        }
        video
    };
    videos.into_iter().map(rename).collect()
}

/// Arguments that write to exactly this file, whatever its extension comes to be.
fn writing_to(arguments: &[String], file: &str) -> Vec<String> {
    let mut arguments = args::without_values(arguments, &["--download-archive"]);
    let template = format!("{}.%(ext)s", paths::without_extension(file).replace('%', "%%"));
    arguments.extend(["-o".into(), template]);
    arguments
}

/// Whether any of these would be written where something is already: a file, or what another
/// download under way is going to write. yt-dlp names the file it downloads, which for audio is
/// not the MP3 that is kept.
fn is_taken(videos: &[Value], kind: Kind, claimed: &HashSet<String>) -> bool {
    videos.iter().filter_map(|video| video.filled("_filename")).any(|file| {
        let base = paths::without_extension(file);
        let kept = format!("{base}{}", kind.extension());
        Path::new(file).exists() || Path::new(&kept).exists() || claimed.contains(base)
    })
}

/// Where the other downloads that are not finished are going to write.
async fn claimed(app: &App, uid: &str) -> crate::error::Result<HashSet<String>> {
    let fields = ["uid", "files_to_check_for_progress", "timestamp_start"];
    let oldest = Sort::ascending("timestamp_start");
    let downloads = app.db.select(TABLE, &Filter::by("finished", false), &oldest, &fields).await?;
    let others = downloads.iter().filter(|download| download.text("uid") != Some(uid));
    let files = others.flat_map(|download| download.list("files_to_check_for_progress"));
    Ok(files.filter_map(Value::as_str).map(String::from).collect())
}

/// Those that the library does not have.
fn unknown(videos: &[Value], known: &[Option<Value>]) -> Vec<Value> {
    let unknown = videos.iter().zip(known).filter(|(_, known)| known.is_none());
    unknown.map(|(video, _)| video.clone()).collect()
}

pub async fn run(app: &'static App, step: &Step, download: Value) -> Result<Done, Stop> {
    let uid = download.text("uid").unwrap_or("");
    let url = download.text("url").unwrap_or("");
    let owner = download.filled("user_uid");
    let kind = Kind::named(download.text("type").unwrap_or(""));
    let mut options = Some(download.value("options")).filter(Value::is_object).unwrap_or_else(|| json!({}));
    log::verbose(format!("Collecting info for download {uid}"));

    if let Some(owner) = owner.filter(|_| !options.is_truthy("customFileFolderPath")) {
        let folder = paths::join(&app.config.text("ytdl_users_base_path"), &[owner, kind.name()]);
        options["customFileFolderPath"] = format!("{folder}/").into();
    }
    let build = |options: &Value| args::build(app.config, &Asked { url, kind: kind.name(), options, owner }, true);
    let mut arguments = build(&options);

    // A subscription's check knows some of a video already, though not always enough.
    let mut videos = with_file(download.list("prefetched_info").to_vec());
    if videos.is_empty() {
        videos = with_file(ask(app, step, url, &arguments, &options).await?);
    }
    if videos.is_empty() {
        let message = format!("No downloadable items were found while retrieving info for URL {url}");
        return Err(Stop::failed("no_downloadable_items", message));
    }

    let mut category = None;
    if videos.len() == 1 || app.config.is_on("ytdl_allow_playlist_categorization") {
        category = categories::of_videos(app, &videos).await?;
    }
    if let Some(output) = category.as_ref().and_then(|category| category.filled("custom_output")) {
        // Asked again, for the name the file gets with that.
        options["customOutput"] = output.into();
        arguments = build(&options);
        videos = with_file(ask(app, step, url, &arguments, &options).await?);
    }
    let category = category.map(|category| json!({"name": category["name"], "uid": category["uid"]}));

    let is_retry = ["copy", "overwrite"].contains(&options.text("duplicateAction").unwrap_or(""));
    if is_retry && videos.len() != 1 {
        return Err(Stop::failed("duplicate_retry_failed", "A duplicate retry must contain exactly one file."));
    }
    let skips_known = !is_retry && (app.config.is_on("ytdl_warn_on_duplicate") || options.is_true("skipDuplicates"));

    // A clip is named for its range, so that it never takes the name the whole video would
    // have, and is only ever a duplicate of the same clip.
    let range = Range::wanted(&options.value("cropFileSettings"));
    if let Some(range) = range {
        let range = if let [video] = videos.as_slice() { range.within(video.field("duration")) } else { range };
        arguments = args::with_output_suffix(arguments, &range.suffix(Origin::Download));
        videos = with_name_suffix(videos, &range.suffix(Origin::Download));
    }
    let mut known: Vec<Option<Value>> = vec![None; videos.len()];
    if skips_known {
        for (video, known) in videos.iter().zip(&mut known) {
            let clip = range.map(|range| clips::info(video, range.within(video.field("duration")), Origin::Download));
            let file = duplicates::existing(app, clip.as_ref().unwrap_or(video), kind, owner).await?;
            *known = file.map(|file| file.value("uid"));
        }
    }

    // What is at a path already and is not a duplicate, such as another song of the same name,
    // keeps its file, and this download gets a name of its own. Two downloads that are looked up
    // at once are not both to find the same name free.
    {
        let _one = app.queue.naming.lock().await;
        if is_retry {
            // Either way there is a new file, and the old one stays until that is in the library.
            videos = with_name_suffix(videos, &format!(" [redownload-{uid}]"));
            arguments = writing_to(&arguments, videos[0].text("_filename").unwrap_or(""));
        } else if is_taken(&unknown(&videos, &known), kind, &claimed(app, uid).await?) {
            let suffix = format!(" [duplicate-{}]", js::slice_to(uid, 8));
            arguments = args::with_output_suffix(arguments, &suffix);
            videos = with_name_suffix(videos, &suffix);
        }
        let files = progress::files_of(&unknown(&videos, &known));
        app.db.update(TABLE, &Filter::by("uid", uid), json!({"files_to_check_for_progress": files})).await?;
    }

    let given = |name: &str| videos[0].filled(name);
    let given = if videos.len() > 1 { given("playlist_title").or(given("playlist")) } else { given("title") };
    let title = playlist::title(url, given, &options, Some(&videos[0]));
    let number = |name| js::numeric(options.field(name)).unwrap_or(0.0);
    let (index, count) = (number("playlistChunkIndex"), number("playlistChunkCount"));
    let title = playlist::chunk_title(&title, options.filled("playlistChunkRange"), index, count);

    let items = Some(progress::items(&videos, &known)).filter(|items| !items.is_empty());
    let known_uids: Vec<&Value> = known.iter().flatten().collect();
    let mut changes = json!({
        "title": title,
        "playlist_item_progress": items,
        "category": category,
        "prefetched_info": null,
        "duplicate_skip_count": known_uids.len(),
    });
    let wanted = unknown(&videos, &known);
    if wanted.is_empty() {
        step.finish(&app.queue).await?;
        let uids: Vec<Value> = known_uids.into_iter().cloned().collect();
        changes["container"] = container(app, &title, &uids, &options, owner).await?;
        changes["file_uids"] = uids.into();
        changes["duplicate_skip_only"] = true.into();
        return Ok(Done { changes, finished: true });
    }

    // The list is of whole videos, so it has nothing to say about a clip of one.
    let heeds_archive = app.config.is_on("ytdl_use_youtubedl_archive") && !options.is_truthy("ignoreArchive");
    if let [video] = videos.as_slice()
        && heeds_archive
        && range.is_none()
    {
        let item = archive::Item {
            extractor: video.value("extractor"),
            id: video.value("id"),
            kind: download.value("type"),
            owner,
            subscription: download.filled("sub_id"),
        };
        if archive::contains(app, &item).await? {
            let title = js::to_text(&video.value("title"));
            let message = format!(
                "File '{title}' already exists in archive! Disable the archive or override to continue downloading."
            );
            return Err(Stop::failed("exists_in_archive", message));
        }
    }

    if wanted.len() < videos.len() {
        arguments = playlist::select(arguments, &wanted);
    }
    changes["args"] = arguments.into();
    changes["options"] = options;
    changes["files_to_check_for_progress"] = progress::files_of(&wanted).into();
    changes["expected_file_size"] = js::number(size::expected(&wanted));
    changes["duplicate_skip_only"] = false.into();
    Ok(Done { changes, finished: false })
}

/// What a finished download leads to: its file, or a playlist of its files. The parts of a
/// playlist have none of their own when they are of several, as they are put together later.
pub async fn container(
    app: &App,
    title: &str,
    uids: &[Value],
    options: &Value,
    owner: Option<&str>,
) -> crate::error::Result<Value> {
    let is_part = options.is_truthy("playlistBatchId") && options.is_truthy("playlistChunkRange");
    let made = match uids {
        [uid] => files::get(app, uid.as_str().unwrap_or(""), owner).await?,
        _ if is_part => None,
        _ => playlists::create(app, title.into(), uids.to_vec(), owner).await?,
    };
    Ok(made.as_ref().map(batch::reference).unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    #[test]
    fn a_name_is_taken_by_a_file_or_another_download() {
        let folder = TempDir::new();
        let path = |name: &str| folder.path().join(name).to_string_lossy().into_owned();
        std::fs::write(path("song.mp3"), "").unwrap();
        let is_taken = |name: &str, kind, claimed: &[&str]| {
            let claimed = claimed.iter().map(|name| path(name)).collect();
            is_taken(&[json!({"_filename": path(name)})], kind, &claimed)
        };
        assert!(is_taken("song.webm", Kind::Audio, &[]) && !is_taken("song.webm", Kind::Video, &[]));
        assert!(is_taken("other.webm", Kind::Audio, &["other"]) && !is_taken("other.webm", Kind::Audio, &["song"]));
    }

    #[test]
    fn a_retry_writes_to_a_file_of_its_own() {
        let arguments = ["--download-archive", "a", "-f", "b"].map(String::from);
        assert_eq!(writing_to(&arguments, "v/100% x.webm"), ["-f", "b", "-o", "v/100%% x.%(ext)s"]);
        let renamed = with_name_suffix(vec![json!({"_filename": "v/a.mp4"}), json!({"id": 1})], " [x]");
        assert_eq!(renamed, [json!({"_filename": "v/a [x].mp4"}), json!({"id": 1})]);
    }
}
