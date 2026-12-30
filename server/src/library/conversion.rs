//! The task that notes which codecs the library's files are in, and has the videos that are not
//! in the one the settings prefer converted to it: downloaded again when their source has it,
//! and otherwise encoded here. One at a time, as either takes all there is.

use super::import;
use crate::app::App;
use crate::db::Filter;
use crate::downloads::create::is_allowed;
use crate::downloads::{args, choices, info};
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::media::codecs::{self, Container, label};
use crate::media::probe::{self, Probed};
use crate::media::transcoding::{EIGHT_BIT, Encoding, Way, strings};
use crate::media::{Kind, Unfinished, paths, sidecar};
use crate::ytdlp::{self, YT_DLP};
use crate::{log, tasks};
use serde_json::{Map, Value, json};
use std::ffi::CString;
use std::fs;
use std::io;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

pub const TASK: &str = "codec_discovery";
const WORK: &str = "appdata/codec-work";
/// No media extension, so that a scan of the library never imports a video that is not finished.
const PART_SUFFIX: &str = ".codec-part";
/// How many files are asked for their codecs at once.
const AT_ONCE: usize = 4;
/// The local database is one file, which is written whole each time.
const WRITTEN_AT_ONCE: usize = 200;
/// How often a video that is encoded says how far it is.
const PROGRESS_EVERY: Duration = Duration::from_secs(60);

fn journal() -> String {
    format!("{WORK}/job.json")
}

fn downloads() -> String {
    format!("{WORK}/download")
}

/// A conversion under way. It is written down before there is any of its files, so that a start
/// after a stop half way through knows what to clean up.
struct Job {
    uid: String,
    codec: &'static str,
    source: String,
    /// Where the converted video goes: in place of the source, or beside it with another
    /// extension.
    target: String,
    /// What it is called until it is checked.
    part: String,
}

impl Job {
    fn write_down(&self) -> Result<()> {
        fs::create_dir_all(WORK)?;
        // A release before 1.5.0 may have left one behind, with the same names in it.
        let job = json!({
            "uid": self.uid,
            "codec": self.codec,
            "source_path": self.source,
            "final_path": self.target,
            "part_path": self.part,
            "started_at": js::now_ms(),
        });
        Ok(crate::jsonfile::write_file(Path::new(&journal()), js::stringify(&job))?)
    }
}

fn remove_if_there(path: &str) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

fn clear_work() -> Result<()> {
    remove_if_there(&journal())?;
    match fs::remove_dir_all(downloads()) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

/// Undoes a conversion that a stop cut off. Its record tells what is left to do. One that is of
/// the converted video already only needs the original deleted. Otherwise that stays, and the next
/// run begins again.
pub async fn recover(app: &App) -> Result<()> {
    let job = fs::read_to_string(journal()).ok().and_then(|text| js::parse(&text).ok()).unwrap_or_default();
    let names = ["uid", "source_path", "final_path", "part_path"].map(|name| job.filled(name));
    if let [Some(uid), Some(source), Some(target), Some(part)] = names {
        let record = app.db.get("files", &Filter::by("uid", uid)).await?;
        let moves = target != source;
        let is_saved = moves && record.as_ref().is_some_and(|record| record.text("path") == Some(target));
        if part.ends_with(PART_SUFFIX) {
            remove_if_there(part)?;
        }
        if is_saved {
            remove_if_there(source)?;
        } else if moves && is_since(target, js::opt_to_number(job.field("started_at"))) {
            remove_if_there(target)?;
        }
        if let Some(path) = record.as_ref().and_then(|record| record.filled("path")) {
            let kind = Kind::of(record.as_ref().is_some_and(|record| record.is_truthy("isAudio")));
            let mut now = import::codecs(app.config, path, kind).await;
            if let Ok(metadata) = fs::metadata(path) {
                now.insert("size".into(), metadata.len().into());
            }
            if !now.is_empty() {
                app.db.update("files", &Filter::by("uid", uid), now.into()).await?;
            }
        }
        let outcome = if is_saved {
            "It had been saved already, so only the original was left to delete."
        } else {
            "What there was of it is gone and the original stays. The next run begins it again."
        };
        let codec = label(job.text("codec"));
        log::warn(format!("Converting '{source}' to {codec} was cut off as the server stopped. {outcome}"));
    }
    clear_work()
}

/// Whether a file was written after a time. One that was there before is somebody else's.
fn is_since(path: &str, time: f64) -> bool {
    let modified = fs::metadata(path).and_then(|metadata| metadata.modified()).ok();
    let since = modified.and_then(|modified| modified.duration_since(SystemTime::UNIX_EPOCH).ok());
    since.is_some_and(|since| since.as_millis() as f64 >= time - 1000.0)
}

#[derive(Default)]
struct Tally {
    discovered: usize,
    unreadable: usize,
    fetched: usize,
    encoded: usize,
    already: usize,
    failed: usize,
    skipped: usize,
    remaining: usize,
}

enum Outcome {
    Fetched,
    Encoded,
    /// It turned out to be in the codec.
    Already,
    Failed,
    /// It was left alone without trying.
    Skipped,
    /// Nothing else is to be tried in this run either.
    Stopped(String),
}

fn files(count: usize) -> String {
    format!("{count} file{}", if count == 1 { "" } else { "s" })
}

pub async fn run(app: &'static App) -> Result<()> {
    let options = tasks::options(app, TASK).await?;
    recover(app).await?;
    let mut tally = Tally::default();
    let mut library = app.db.find("files", &Filter::all()).await?;
    discover(app, &mut library, &mut tally).await?;

    let codec = codecs::preferred(&app.config.text("ytdl_preferred_codec"));
    let mut stopped = None;
    match codec {
        None => log::verbose("Codec discovery is not converting anything: no preferred codec is set."),
        Some(_) if options.field("convert_to_preferred") == Some(&Value::Bool(false)) => log::info(
            "Codec discovery is not converting anything: its \"Convert to the preferred codec\" option is off.",
        ),
        Some(codec) => {
            let most = js::opt_to_number(options.field("max_conversions"));
            let most = if most >= 1.0 { most as usize } else { usize::MAX };
            stopped = Conversions { app, codec, looked_up: None }.run(library, most, &mut tally).await?;
        }
    }
    log::info(summary(&tally, codec));

    let mut problems: Vec<String> = stopped.into_iter().collect();
    if tally.failed > 0 {
        problems.push(format!("{} could not be converted. The log says why.", files(tally.failed)));
    }
    if problems.is_empty() { Ok(()) } else { Err(Error::new(problems.join(" "))) }
}

fn summary(tally: &Tally, codec: Option<&str>) -> String {
    let some = |count: usize, what: &str| (count > 0).then(|| format!("{count} {what}"));
    let mut parts = vec![format!("recorded the codecs of {}", files(tally.discovered))];
    parts.extend(some(tally.unreadable, "could not be read"));
    if codec.is_some() {
        let (label, fetched, encoded) = (label(codec), tally.fetched, tally.encoded);
        let converted = fetched + encoded;
        parts.push(format!("converted {converted} to {label} ({fetched} downloaded again, {encoded} transcoded)"));
        let others = [
            some(tally.already, &format!("already were {label}")),
            some(tally.failed, "failed"),
            some(tally.skipped, "skipped"),
            some(tally.remaining, "left for the next run"),
        ];
        parts.extend(others.into_iter().flatten());
    }
    format!("Codec discovery {}.", parts.join(", "))
}

/// Notes the codecs of the files whose records say nothing of them.
async fn discover(app: &App, library: &mut [Value], tally: &mut Tally) -> Result<()> {
    let is_known = |file: &Value| file.field("vcodec").is_some() || file.field("acodec").is_some();
    let mut unknown: Vec<&mut Value> = library.iter_mut().filter(|file| !is_known(file)).collect();
    for files in unknown.chunks_mut(WRITTEN_AT_ONCE) {
        let mut changes = Map::new();
        for files in files.chunks_mut(AT_ONCE) {
            let asked = files.iter().map(async |file| {
                let kind = Kind::of(file.is_truthy("isAudio"));
                match file.filled("path") {
                    Some(path) => import::codecs(app.config, path, kind).await,
                    None => Map::new(),
                }
            });
            let found = futures_util::future::join_all(asked).await;
            for (file, codecs) in files.iter_mut().zip(found) {
                let Some(uid) = file.filled("uid").filter(|_| !codecs.is_empty()).map(String::from) else {
                    tally.unreadable += 1;
                    continue;
                };
                tally.discovered += 1;
                for (name, value) in &codecs {
                    file[name] = value.clone();
                }
                changes.insert(uid, codecs.into());
            }
        }
        if !changes.is_empty() {
            app.db.update_by_key("files", "uid", changes).await?;
        }
    }
    Ok(())
}

struct Conversions {
    app: &'static App,
    codec: &'static str,
    /// When a source was last asked for something.
    looked_up: Option<Instant>,
}

impl Conversions {
    /// Converts what is in another codec, up to a number of tries. Gives why the run is over
    /// before its time, if it is.
    async fn run(&mut self, library: Vec<Value>, most: usize, tally: &mut Tally) -> Result<Option<String>> {
        let is_other =
            |file: &Value| !file.is_truthy("isAudio") && file.filled("vcodec").is_some_and(|codec| codec != self.codec);
        let mut others: Vec<Value> = library.into_iter().filter(is_other).collect();
        // Those that failed go last, or a few that always do would use up a run that is limited.
        let failed_at = |file: &Value| js::finite(file.value("codec_conversion_error").field("at")).unwrap_or(0.0);
        let registered = |file: &Value| js::finite(file.field("registered")).unwrap_or(0.0);
        others.sort_by(|left, right| {
            failed_at(left).total_cmp(&failed_at(right)).then(registered(left).total_cmp(&registered(right)))
        });

        let mut tried = 0;
        for (at, file) in others.iter().enumerate() {
            tally.remaining = others.len() - at;
            if tried >= most {
                return Ok(None);
            }
            match self.convert(file.text("uid").unwrap_or("")).await? {
                Outcome::Fetched => tally.fetched += 1,
                Outcome::Encoded => tally.encoded += 1,
                Outcome::Failed => tally.failed += 1,
                Outcome::Already => {
                    tally.already += 1;
                    continue;
                }
                Outcome::Skipped => {
                    tally.skipped += 1;
                    continue;
                }
                Outcome::Stopped(reason) => return Ok(Some(reason)),
            }
            tried += 1;
        }
        tally.remaining = 0;
        Ok(None)
    }

    /// Notes with a file why it is not converted.
    async fn note(&self, uid: &str, reason: &str) -> Result<()> {
        let problem = json!({"codec": self.codec, "reason": reason, "at": js::now_ms()});
        self.app.db.update("files", &Filter::by("uid", uid), json!({"codec_conversion_error": problem})).await
    }

    async fn convert(&mut self, uid: &str) -> Result<Outcome> {
        let (app, codec) = (self.app, self.codec);
        // Asked for again, as a run can take days.
        let Some(file) = app.db.get("files", &Filter::by("uid", uid)).await? else { return Ok(Outcome::Skipped) };
        let source = file.filled("path").unwrap_or("");
        if !paths::is_servable(app.config, source, file.filled("user_uid")) {
            return Ok(Outcome::Skipped);
        }
        let probed = probe::probe(source).await;
        let Some((probed, video)) =
            probed.as_ref().and_then(|probed| Some((probed, codecs::video_stream(&probed.streams)?)))
        else {
            self.note(uid, "ffprobe found no video stream in it").await?;
            return Ok(Outcome::Skipped);
        };
        let mut current = codecs::of_streams(&probed.streams);
        let current_codec = current.text("vcodec").map(String::from);
        if current_codec.as_deref() == Some(codec) {
            current.insert("codec_conversion_error".into(), Value::Null);
            app.db.update("files", &Filter::by("uid", uid), current.into()).await?;
            return Ok(Outcome::Already);
        }
        let (from, to) = (label(current_codec.as_deref()), label(Some(codec)));
        if codecs::is_hdr(video) {
            let reason = "it is HDR, and converting it would flatten it to SDR";
            log::info(format!("Codec discovery is leaving '{source}' as {from}: {reason}."));
            self.note(uid, reason).await?;
            return Ok(Outcome::Skipped);
        }

        let extension = paths::extension(source);
        let container = Container::after(extension, codec);
        let keeps_its_name = extension.to_lowercase() == container.extension;
        let target = if keeps_its_name {
            source.to_string()
        } else {
            format!("{}{}", paths::without_extension(source), container.extension)
        };
        if !keeps_its_name && fs::symlink_metadata(&target).is_ok() {
            let name = target.rsplit('/').next().unwrap_or(&target);
            let reason = format!("a {to} copy needs a {} file, and '{name}' already exists", container.extension);
            log::warn(format!("Codec discovery is leaving '{source}' alone: {reason}."));
            self.note(uid, &reason).await?;
            return Ok(Outcome::Skipped);
        }
        if let Some(reason) = no_room(source) {
            return Ok(Outcome::Stopped(reason));
        }

        let part = format!("{target}{PART_SUFFIX}");
        let job = Job { uid: uid.into(), codec, source: source.into(), target, part };
        job.write_down()?;
        log::info(format!("Codec discovery is converting '{source}' from {from} to {to}."));
        let converted = self.replace(&file, probed, &job, container).await;
        clear_work()?;
        match converted {
            Ok(outcome) => {
                let how = if matches!(outcome, Outcome::Fetched) { "downloading it again" } else { "transcoding it" };
                log::info(format!("Converted '{}' to {to} by {how}.", job.target));
                Ok(outcome)
            }
            Err(error) => {
                log::error(format!("Codec discovery could not convert '{source}' to {to}: {error}"));
                self.note(uid, &error.to_string()).await?;
                Ok(Outcome::Failed)
            }
        }
    }

    async fn replace(&mut self, file: &Value, probed: &Probed, job: &Job, container: &Container) -> Result<Outcome> {
        let mut unfinished = Unfinished(vec![job.part.clone()]);
        let mut outcome = Outcome::Fetched;
        if let Err(reason) = self.fetch(file, probed, job, container).await {
            log::verbose(format!("Transcoding '{}' rather than downloading it again: {reason}.", job.source));
            encode(self.app, job, probed, container).await?;
            if let Some(problem) = mismatch(&job.part, job.codec, probed).await {
                return Err(Error::new(format!("the transcoded copy {problem}")));
            }
            outcome = Outcome::Encoded;
        }
        commit(self.app, job).await?;
        unfinished.keep();
        Ok(outcome)
    }

    /// Downloads a video again in the codec, when its source has it as tall as the file or
    /// taller. Fails with why it did not, which is never the end: it is encoded then.
    ///
    /// The lengths are compared before anything is downloaded. A file that is shorter than its
    /// source had something cut out, which would be back.
    async fn fetch(
        &mut self,
        file: &Value,
        probed: &Probed,
        job: &Job,
        container: &Container,
    ) -> std::result::Result<(), String> {
        let app = self.app;
        let url = file.text("url").filter(|url| is_allowed(url)).ok_or("it has no source URL")?;
        if choices::fork(app.config, &Value::Null) != YT_DLP {
            return Err("only yt-dlp can choose a format by codec".into());
        }
        self.wait_between_lookups().await;
        let found = info::look_up(app, url, &with_common(app, strings(&["--no-playlist"])), &Value::Null).await;
        let found =
            found.map_err(|failure| format!("its source could not be looked up: {}", complaint(&failure.message)))?;
        let [info] = found.as_slice() else { return Err("its link is not of one video".into()) };

        let length = seconds(probed);
        let source_length = js::numeric(info.field("duration")).unwrap_or(0.0);
        if source_length > 0.0 && !codecs::durations_match(source_length, length) {
            return Err(format!(
                "the source runs {source_length:.0}s but the file runs {length:.0}s, so it was cut after downloading"
            ));
        }
        let height = codecs::video_stream(&probed.streams).and_then(|stream| js::numeric(stream.field("height")));
        let height = height.unwrap_or(0.0);
        let format = codecs::format_to_fetch(info.list("formats"), job.codec, height).ok_or_else(|| {
            let height = if height > 0.0 { format!("{height}p or better") } else { "any resolution".into() };
            format!("the source has no {} at {height}", label(Some(job.codec)))
        })?;
        let video = js::to_text(&format.value("format_id"));
        let is_silent = codecs::audio_tracks(&probed.streams).is_empty();
        let selector = if is_silent || codecs::has_audio(format) {
            video
        } else {
            let known = codecs::audio_format(&sidecar::readable_info(&job.source, Kind::Video));
            let known = known.map(|audio| format!("{video}+{audio}/")).unwrap_or_default();
            format!("{known}{video}+bestaudio")
        };

        let folder = downloads();
        let _ = fs::remove_dir_all(&folder);
        fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
        let template = format!("{folder}/media.%(ext)s");
        let merged = if container.muxer == "matroska" { "mkv" } else { container.muxer };
        // The title, uploader and link go into the file, where an import without metadata finds
        // them.
        let mut arguments = strings(&["--no-playlist", "-o", &template, "--embed-metadata", "--no-progress"]);
        arguments.extend(strings(&["-f", &selector, "--merge-output-format", merged]));
        let run = ytdlp::run(app, YT_DLP, with_common(app, arguments), url).await;
        if run.failed {
            let problem = run.problem("yt-dlp did not say why");
            return Err(format!("the download failed: {}", complaint(&problem)));
        }
        let downloaded = downloaded(&folder).ok_or("the download did not leave exactly one file behind")?;
        if let Some(problem) = mismatch(&downloaded, job.codec, probed).await {
            return Err(format!("the downloaded copy {problem}"));
        }
        put_in_container(&downloaded, &job.part, container).await
    }

    /// Waits as long as the settings want between two downloads.
    async fn wait_between_lookups(&mut self) {
        let wanted = js::numeric(Some(&self.app.config.get("ytdl_min_sleep_between_downloads"))).unwrap_or(0.0);
        let wanted = Duration::try_from_secs_f64(wanted).unwrap_or_default();
        if let Some(before) = self.looked_up {
            tokio::time::sleep(wanted.saturating_sub(before.elapsed())).await;
        }
        self.looked_up = Some(Instant::now());
    }
}

/// The one line of what yt-dlp said that says what went wrong. Warnings can come before it.
fn complaint(text: &str) -> &str {
    let mut lines = text.lines().map(str::trim).filter(|line| !line.is_empty());
    let first = lines.clone().next().unwrap_or("");
    let line = lines.find_map(|line| line.find("ERROR: ").map(|at| &line[at..])).unwrap_or(first);
    js::slice_to(line, 300)
}

/// Adds what the settings want for every download.
fn with_common(app: &App, mut arguments: Vec<String>) -> Vec<String> {
    let config = app.config;
    arguments.extend(args::configured_cookies(config));
    let agent = config.text("ytdl_custom_downloading_agent");
    if !config.is_on("ytdl_use_default_downloading_agent") && !agent.is_empty() {
        arguments.extend(["--external-downloader".into(), agent]);
    }
    let limit = args::rate_limit(config, &arguments);
    arguments.extend(limit);
    args::with_impersonation(config, YT_DLP, arguments)
}

fn seconds(probed: &Probed) -> f64 {
    js::numeric(probed.format.field("duration")).unwrap_or(0.0)
}

/// The one file yt-dlp left, if it is one.
fn downloaded(folder: &str) -> Option<String> {
    let names = fs::read_dir(folder).ok()?.flatten().map(|entry| entry.file_name().to_string_lossy().into_owned());
    let is_media = |name: &String| name.starts_with("media.") && !name.ends_with(".part") && !name.ends_with(".ytdl");
    let mut names = names.filter(is_media);
    let name = names.next()?;
    names.next().is_none().then(|| format!("{folder}/{name}"))
}

/// Moves a download beside the original. One in another container than asked for, as when nothing
/// had to be merged, has its streams copied into the right one.
async fn put_in_container(from: &str, part: &str, container: &Container) -> std::result::Result<(), String> {
    if paths::extension(from).to_lowercase() == container.extension {
        let moved = tokio::fs::rename(from, part).await;
        // The two are often on different disks, where a file cannot be renamed.
        let moved = if moved.is_ok() { moved } else { tokio::fs::copy(from, part).await.map(drop) };
        return moved.map_err(|error| error.to_string());
    }
    let mut arguments = vec!["-y", "-i", from, "-map", "0", "-c", "copy", "-map_metadata", "0"];
    if container.is_mp4() {
        arguments.extend(MP4_FLAGS);
    }
    arguments.extend(["-f", container.muxer, part]);
    let remuxed = probe::ffmpeg(&arguments).await;
    remuxed.map_err(|error| format!("the download could not be put in a {} file ({error})", container.extension))
}

/// Has the index at the front, and tags kept that MP4 has no field for, such as the link.
const MP4_FLAGS: [&str; 2] = ["-movflags", "+faststart+use_metadata_tags"];

/// What keeps a disk from holding a converted video beside its original for as long as both are
/// there, or None when it can, or when nobody can tell.
fn no_room(source: &str) -> Option<String> {
    let size = fs::metadata(source).ok()?.len() as f64;
    let folder = Path::new(source).parent().filter(|folder| !folder.as_os_str().is_empty());
    let folder = CString::new(folder.unwrap_or(Path::new(".")).as_os_str().as_encoded_bytes()).ok()?;
    let mut disk = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: the path ends in a zero and `disk` has room for the answer, which is only read when
    // the call says it wrote one.
    let disk = unsafe { (libc::statvfs(folder.as_ptr(), disk.as_mut_ptr()) == 0).then(|| disk.assume_init()) }?;
    let (free, needed) = (disk.f_bavail as f64 * disk.f_frsize as f64, size * 1.5);
    let in_mib = |bytes: f64| bytes / 1024.0 / 1024.0;
    (free < needed).then(|| {
        format!(
            "Codec discovery stopped converting: only {} MiB are free beside '{source}', which needs about {} MiB.",
            in_mib(free).floor(),
            in_mib(needed).ceil()
        )
    })
}

/// What is wrong with a converted video, if anything is. It has to be in the codec, as long as
/// the original, and have audio when that does. A source can have been edited since, and a
/// download can have ended early.
async fn mismatch(path: &str, codec: &str, original: &Probed) -> Option<String> {
    let Some(probed) = probe::probe(path).await else { return Some("could not be read back".into()) };
    let found = codecs::of_streams(&probed.streams);
    if found.text("vcodec") != Some(codec) {
        return Some(format!("came out as {}", label(found.text("vcodec"))));
    }
    let (length, expected) = (seconds(&probed), seconds(original));
    if expected > 0.0 && !codecs::durations_match(length, expected) {
        return Some(format!("runs {length:.0}s where the original runs {expected:.0}s"));
    }
    let lost_audio = !codecs::audio_tracks(&original.streams).is_empty() && found.text("acodec").is_none();
    lost_audio.then(|| "has no audio".into())
}

/// What encodes to a codec without a GPU. The result takes the place of the original, so these
/// care more for how it looks than for how long it takes.
fn software(codec: &str) -> &'static [&'static str] {
    match codec {
        "hevc" => &["-c:v", "libx265", "-preset", "medium", "-crf", "22", "-x265-params", "log-level=error"],
        "av1" => &["-c:v", "libsvtav1", "-preset", "8", "-crf", "30"],
        "vp9" => {
            &["-c:v", "libvpx-vp9", "-crf", "31", "-b:v", "0", "-row-mt", "1", "-deadline", "good", "-cpu-used", "4"]
        }
        _ => &["-c:v", "libx264", "-preset", "medium", "-crf", "20"],
    }
}

/// What ffmpeg is told. All but the video comes along as it is: each audio track, unless the
/// container cannot hold it, the tags and the chapters, and the subtitles when the container
/// stays. Cover art does not, as there is no telling it from the video in every container.
fn arguments(way: &Way, job: &Job, tracks: &[Option<String>], container: &Container) -> Vec<String> {
    let keeps_container = job.source == job.target;
    let mut arguments = strings(&["-y"]);
    arguments.extend(strings(&way.input()));
    arguments.extend(strings(&["-i", &job.source, "-map", "0:V:0", "-map", "0:a?"]));
    if keeps_container {
        arguments.extend(strings(&["-map", "0:s?"]));
    }
    arguments.extend(strings(&["-map_metadata", "0", "-map_chapters", "0"]));
    let mut filters = way.filters().to_vec();
    if job.codec == "h264" && !filters.contains(&EIGHT_BIT) {
        filters.insert(0, EIGHT_BIT);
    }
    if !filters.is_empty() {
        arguments.extend(["-vf".into(), filters.join(",")]);
    }
    arguments.extend(way.encoder());
    if job.codec == "hevc" && container.is_mp4() {
        // The only name for it that Apple's players know.
        arguments.extend(strings(&["-tag:v", "hvc1"]));
    }
    let fits = tracks.iter().all(|codec| container.holds_audio(codec.as_deref()));
    arguments.extend(strings(if fits { &["-c:a", "copy"] } else { &["-c:a", "aac", "-b:a", "192k"] }));
    if keeps_container {
        arguments.extend(strings(&["-c:s", "copy"]));
    }
    if container.is_mp4() {
        arguments.extend(strings(&MP4_FLAGS));
    }
    arguments.extend(strings(&["-f", container.muxer, &job.part]));
    arguments
}

/// Says how far a conversion is, in percent, when it is some time since that was said.
fn say_progress(said: &Mutex<Instant>, every: Duration, what: &str, part: f64) -> Option<f64> {
    let mut said = said.lock().expect("nothing panics while it is held");
    if !part.is_finite() || said.elapsed() < every {
        return None;
    }
    *said = Instant::now();
    let percent = (part * 100.0).floor().min(99.0);
    log::info(format!("{what}: {percent:.0}%"));
    Some(percent)
}

async fn encode(app: &App, job: &Job, probed: &Probed, container: &Container) -> Result<()> {
    let (tracks, length) = (codecs::audio_tracks(&probed.streams), seconds(probed));
    let what = format!("Transcoding to {}", label(Some(job.codec)));
    let (said, of_it) = (Mutex::new(Instant::now()), format!("{what} '{}'", job.source));
    let on_time = |time: f64| {
        say_progress(&said, PROGRESS_EVERY, &of_it, time / length);
    };
    let encoding = Encoding {
        source: &job.source,
        target: &job.part,
        extension: container.extension,
        codec: job.codec,
        software: software(job.codec),
        what: &what,
    };
    let encoded = encoding.run(app, |way| arguments(way, job, &tracks, container), &on_time).await;
    encoded.map_err(|error| Error::new(format!("ffmpeg failed: {error}")))
}

/// Puts a converted video in the place of its original.
///
/// One that keeps its container replaces it in a single step. Otherwise it is put beside it, then
/// the record names it, which is what `recover` goes by, and only then the original goes.
async fn commit(app: &App, job: &Job) -> Result<()> {
    let own = Filter::by("uid", job.uid.as_str());
    let record = app.db.get("files", &own).await?;
    if !record.is_some_and(|record| record.text("path") == Some(&job.source)) {
        return Err(Error::new("it was moved or deleted while it was converted"));
    }
    let original = fs::metadata(&job.source)?;
    let part = fs::File::options().write(true).open(&job.part)?;
    part.set_permissions(original.permissions())?;
    // yt-dlp can give a file the time its source was uploaded, and `recover` goes by this too.
    part.set_modified(SystemTime::now())?;
    // It is about to be all there is of the video.
    tokio::task::spawn_blocking(move || part.sync_all()).await??;

    let probed = probe::probe(&job.part).await;
    let mut changes = probed.as_ref().map(|probed| codecs::of_streams(&probed.streams)).unwrap_or_default();
    changes.insert("size".into(), fs::metadata(&job.part)?.len().into());
    changes.insert("codec_conversion_error".into(), Value::Null);
    let video = probed.as_ref().and_then(|probed| codecs::video_stream(&probed.streams));
    let height = video.and_then(|video| js::numeric(video.field("height"))).filter(|height| *height > 0.0);
    changes.extend(height.map(|height| ("height".into(), js::number(height))));
    let moves = job.target != job.source;
    if moves {
        changes.insert("path".into(), job.target.as_str().into());
    }

    fs::rename(&job.part, &job.target)?;
    if let Err(error) = app.db.update("files", &own, changes.into()).await {
        if !moves {
            // The original is gone, so it is the record that is wrong, and the next run sees that.
            log::warn(format!("Converted '{}', but its record could not be updated: {error}", job.target));
            return Ok(());
        }
        fs::remove_file(&job.target)?;
        return Err(error.context("its record could not be updated, so the original was kept"));
    }
    if moves {
        fs::remove_file(&job.source)?;
    }
    // What was said in it is the same, and is not to be worked out again.
    if let Err(error) = sidecar::carry_transcript(&job.target, Kind::Video, &original) {
        log::warn(format!("Could not keep the transcript of '{}': {error}", job.target));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_now_and_then_how_far_it_is() {
        let said = Mutex::new(Instant::now());
        let say = |every: Duration, part: f64| say_progress(&said, every, "Transcoding", part);
        assert_eq!(say(Duration::from_secs(60), 0.5), None);
        assert_eq!(say(Duration::ZERO, 0.507), Some(50.0));
        assert_eq!(say(Duration::ZERO, 1.0), Some(99.0));
        // One without a length is at no part of it.
        assert_eq!(say(Duration::ZERO, 5.0 / 0.0), None);
    }

    #[tokio::test]
    async fn a_result_has_to_be_like_its_original() {
        let dir = crate::testing::TempDir::new();
        let film = |name: &str, seconds: u32, more: &[&str]| {
            let path = dir.path().join(name).to_string_lossy().into_owned();
            let picture = format!("testsrc=duration={seconds}:size=64x36:rate=5");
            let sound = format!("sine=duration={seconds}");
            let made = std::process::Command::new("ffmpeg")
                .args(["-v", "error", "-f", "lavfi", "-i", &picture, "-f", "lavfi", "-i", &sound])
                .args(["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"])
                .args(more)
                .arg(&path)
                .status();
            assert!(made.unwrap().success(), "{name}");
            path
        };
        let whole = film("whole.mp4", 6, &[]);
        let original = probe::probe(&whole).await.unwrap();
        for (path, codec, wrong) in [
            (whole, "h264", None),
            (dir.path().join("none.mp4").to_string_lossy().into_owned(), "h264", Some("could not be read back")),
            (film("other.mp4", 6, &[]), "hevc", Some("came out as H.264")),
            (film("short.mp4", 1, &[]), "h264", Some("runs 1s where the original runs 6s")),
            (film("silent.mp4", 6, &["-an"]), "h264", Some("has no audio")),
        ] {
            assert_eq!(mismatch(&path, codec, &original).await.as_deref(), wrong, "{path}");
        }
    }

    #[test]
    fn says_what_a_run_came_to() {
        let tally = Tally { discovered: 1, ..Default::default() };
        assert_eq!(summary(&tally, None), "Codec discovery recorded the codecs of 1 file.");
        let tally = Tally { unreadable: 2, fetched: 1, encoded: 2, skipped: 3, remaining: 4, ..Default::default() };
        let expected = "Codec discovery recorded the codecs of 0 files, 2 could not be read, converted 3 to HEVC \
                        (1 downloaded again, 2 transcoded), 3 skipped, 4 left for the next run.";
        assert_eq!(summary(&tally, Some("hevc")), expected);
    }

    #[test]
    fn finds_what_went_wrong_after_the_warnings() {
        assert_eq!(complaint("WARNING: slow\n ERROR: [x] gone \nmore"), "ERROR: [x] gone");
        assert_eq!(complaint("Could not ask: ERROR: gone"), "ERROR: gone");
        assert_eq!(complaint("\nkilled\n"), "killed");
    }

    #[test]
    fn only_one_downloaded_file_will_do() {
        let dir = crate::testing::TempDir::new();
        let folder = dir.path().to_string_lossy().into_owned();
        let add = |name: &str| fs::write(dir.path().join(name), "").unwrap();
        for name in ["media.f1.mp4.part", "media.mp4.ytdl", "other.mp4"] {
            add(name);
        }
        assert_eq!(downloaded(&folder), None);
        add("media.mp4");
        assert_eq!(downloaded(&folder), Some(format!("{folder}/media.mp4")));
        add("media.webm");
        assert_eq!(downloaded(&folder), None);
    }

    #[test]
    fn there_is_room_for_a_small_file() {
        let dir = crate::testing::TempDir::new();
        let path = dir.path().join("a.mp4");
        fs::write(&path, "x").unwrap();
        assert_eq!(no_room(&path.to_string_lossy()), None);
        // It takes no space, but would when it is converted.
        fs::File::options().write(true).open(&path).unwrap().set_len(1 << 43).unwrap();
        assert!(no_room(&path.to_string_lossy()).is_some_and(|reason| reason.contains("needs about 12582912 MiB")));
        assert_eq!(no_room("/nowhere/a.mp4"), None);
    }
}
