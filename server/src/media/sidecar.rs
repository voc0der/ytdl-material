//! What lies beside a media file: yt-dlp's metadata, a thumbnail, and subtitles taken out of it.

use super::paths::{self, extension, without_extension};
use super::{Kind, probe};
use crate::config::Config;
use crate::error::Result;
use crate::js::{self, Fields};
use crate::log;
use serde_json::{Map, Value, json};
use std::fs;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::Path;

pub const LONGEST_TRANSCRIPT: usize = 2 * 1024 * 1024;

fn exists(path: &String) -> bool {
    Path::new(path).exists()
}

/// Where yt-dlp may have written a file's metadata, the likeliest first.
pub(super) fn info_paths(path: &str, kind: Kind) -> Vec<String> {
    let base = without_extension(path);
    let mut names = vec![format!("{base}.info.json"), format!("{base}{}.info.json", kind.extension())];
    if !["", kind.extension()].contains(&extension(path)) {
        names.push(format!("{path}.info.json"));
    }
    names
}

fn info_path(path: &str, kind: Kind) -> Option<String> {
    paths::keep_siblings(path, info_paths(path, kind)).into_iter().find(exists)
}

/// The metadata beside a file, or None when there is none. Damaged metadata is an error.
pub fn info(path: &str, kind: Kind) -> Result<Option<Value>> {
    let Some(found) = info_path(path, kind) else { return Ok(None) };
    let read = || Ok(js::parse(&fs::read_to_string(&found)?)?);
    read().map(Some).map_err(|error: crate::error::Error| error.context(format!("Could not read {found}")))
}

/// Changes the metadata beside a file, if there is any.
pub fn rewrite_info(path: &str, kind: Kind, change: impl FnOnce(&Value) -> Value) -> Result<()> {
    let Some(found) = info_path(path, kind) else { return Ok(()) };
    let changed = change(&js::parse(&fs::read_to_string(&found)?)?);
    Ok(crate::jsonfile::write_file(Path::new(&found), js::stringify(&changed) + "\n")?)
}

/// The same, for a reader that can do without. Damaged metadata is logged and passed over.
pub fn readable_info(path: &str, kind: Kind) -> Value {
    info(path, kind)
        .unwrap_or_else(|error| {
            log::warn(error.message);
            None
        })
        .unwrap_or_default()
}

/// Where the chat of a stream is kept.
pub fn chat_path(path: &str) -> String {
    format!("{}.twitch_chat.json", without_extension(path))
}

pub fn thumbnail(path: &str) -> Option<String> {
    let base = without_extension(path);
    let names = [".jpg", ".webp", ".png"].map(|extension| format!("{base}{extension}"));
    paths::keep_siblings(path, names).into_iter().find(exists)
}

/// Lets everybody read what yt-dlp wrote beside a file.
pub fn open_permissions(config: &Config, path: &str, kind: Kind) {
    if !paths::is_inside(config, path, None) {
        return log::warn(format!("Refusing to change permissions on metadata outside the media roots: {path}"));
    }
    let base = without_extension(path);
    let mut names = info_paths(path, kind);
    names.truncate(2);
    names.extend([".webp", ".jpg"].map(|extension| format!("{base}{extension}")));
    for name in paths::keep_siblings(path, names).into_iter().filter(exists) {
        let opened = fs::set_permissions(&name, fs::Permissions::from_mode(0o644));
        opened.unwrap_or_else(|error| log::warn(format!("Could not change the permissions of {name}: {error}")));
    }
}

pub fn delete_info(config: &Config, path: &str, kind: Kind) -> Result<()> {
    if !paths::is_inside(config, path, None) {
        log::warn(format!("Refusing to delete metadata outside the media roots: {path}"));
        return Ok(());
    }
    let mut names = info_paths(path, kind);
    names.truncate(2);
    for name in paths::keep_siblings(path, names).into_iter().filter(exists) {
        fs::remove_file(name)?;
    }
    Ok(())
}

/// The sidecars this app and yt-dlp write for a file, as many as there are.
pub fn all(path: &str, kind: Kind) -> Vec<String> {
    let base = without_extension(path);
    let mut names = vec![format!("{path}.info.json")];
    names.extend(info_paths(path, kind));
    names.extend([".webp", ".jpg", ".png", ".nfo"].map(|extension| format!("{base}{extension}")));
    names.push(chat_path(path));
    let folder = paths::resolve(path).parent().map(Path::to_path_buf).unwrap_or_default();
    let name = base.rsplit('/').next().unwrap_or(base);
    for entry in fs::read_dir(&folder).into_iter().flatten().flatten() {
        let entry_name = entry.file_name().to_string_lossy().into_owned();
        if entry_name.strip_prefix(name).is_some_and(is_subtitle_suffix) {
            names.push(folder.join(entry_name).to_string_lossy().into_owned());
        }
    }
    paths::unique(names).into_iter().map(|name| paths::comparable(&name)).filter(exists).collect()
}

/// `.player-subtitles.vtt`, or with a track's number in it.
fn is_subtitle_suffix(suffix: &str) -> bool {
    let Some(track) = suffix.strip_prefix(".player-subtitles").and_then(|rest| rest.strip_suffix(".vtt")) else {
        return false;
    };
    track.is_empty()
        || track
            .strip_prefix('.')
            .is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit()))
}

/// The media a sidecar belongs to, without its extension, or None for a file that is not one.
pub fn media_of(sidecar: &str, kind: Kind) -> Option<String> {
    let path = paths::comparable(sidecar);
    let lower = path.to_lowercase();
    if lower.ends_with(".info.json") {
        let base = &path[..path.len() - ".info.json".len()];
        let is_named_after_media = extension(base).to_lowercase() == kind.extension();
        return Some(if is_named_after_media { without_extension(base) } else { base }.to_string());
    }
    if let Some(at) = lower.rfind(".player-subtitles").filter(|at| is_subtitle_suffix(&lower[*at..])) {
        return Some(path[..at].to_string());
    }
    let managed = [".webp", ".jpg", ".png", ".nfo"].contains(&extension(&lower));
    managed.then(|| without_extension(&path).to_string())
}

/// A span of time in seconds, when a chapter gives a usable one.
fn span(chapter: &Value) -> Option<(f64, f64)> {
    let time = |name| Some(js::opt_to_number(chapter.field(name))).filter(|time| time.is_finite());
    let (start, end) = (time("start_time")?, time("end_time")?);
    (start >= 0.0 && end > start).then_some((start, end))
}

/// What SponsorBlock cut out of a video, in order and without overlaps.
pub struct Cuts(Vec<(f64, f64)>);

impl Cuts {
    pub fn of(info: &Value) -> Self {
        let is_cut = |chapter: &&Value| {
            chapter.text("category").is_some_and(|category| js::trim(category).to_lowercase() == "sponsor")
        };
        let mut spans: Vec<_> = info.list("sponsorblock_chapters").iter().filter(is_cut).filter_map(span).collect();
        spans.sort_by(|left, right| left.0.total_cmp(&right.0));
        let mut cuts: Vec<(f64, f64)> = Vec::new();
        for (start, end) in spans {
            match cuts.last_mut() {
                Some(last) if start <= last.1 => last.1 = last.1.max(end),
                _ => cuts.push((start, end)),
            }
        }
        Self(cuts)
    }

    /// Where a moment of the original is in what is left.
    fn moved(&self, time: f64) -> f64 {
        let removed: f64 =
            self.0.iter().take_while(|(start, _)| time > *start).map(|(start, end)| time.min(*end) - start).sum();
        if time > 0.0 { (time - removed).max(0.0) } else { 0.0 }
    }

    /// How long a file is after the cuts. One that is not a number stays what it is.
    pub fn duration(&self, original: Option<&Value>) -> Option<Value> {
        let number = js::opt_to_number(original);
        if self.0.is_empty() && original.is_none_or(|value| value.is_number()) {
            return original.cloned();
        }
        if number.is_finite() { Some(js::number(self.moved(number))) } else { original.cloned() }
    }
}

/// The duration to show for a record. One that is neither the original length nor that length
/// less the cuts was set some other way, as for a clip, and is left alone.
fn shown_duration(file: &Value, info: &Value, cuts: &Cuts) -> Option<Value> {
    let stored = file.field("duration").cloned();
    let original = js::opt_to_number(info.field("duration"));
    if cuts.0.is_empty() || !original.is_finite() {
        return stored;
    }
    let adjusted = cuts.moved(original);
    let current = js::opt_to_number(stored.as_ref());
    let is_near = |other: f64| (current - other).abs() <= 0.5;
    if !current.is_finite() || is_near(original) || is_near(adjusted) { Some(js::number(adjusted)) } else { stored }
}

/// Whether a record's path leads where its owner's media may be. Its sidecars are beside it, so
/// nothing of them is read otherwise.
fn may_read(config: &Config, file: &Value, what: &str) -> bool {
    let allowed = file.filled("path").is_some_and(|path| paths::is_inside(config, path, file.text("user_uid")));
    if !allowed && file.filled("path").is_some() {
        let uid = js::to_text(&file.value("uid"));
        log::error(format!("Refusing to read {what} for {uid}: its path is outside its owner's media folder."));
    }
    allowed
}

fn kind_of(file: &Value) -> Kind {
    Kind::of(file.is_truthy("isAudio"))
}

/// Adds a file's chapters, moved to where the cuts leave them, and its length after the cuts.
pub fn with_chapters(config: &Config, mut file: Value) -> Value {
    let mut chapters = Vec::new();
    if may_read(config, &file, "playback metadata") {
        let info = readable_info(file.text("path").unwrap_or(""), kind_of(&file));
        let cuts = Cuts::of(&info);
        for chapter in info.list("chapters") {
            let title = js::trim(chapter.text("title").unwrap_or(""));
            let Some((start, end)) = span(chapter).filter(|_| !title.is_empty()) else { continue };
            let (start, end) = if cuts.0.is_empty() { (start, end) } else { (cuts.moved(start), cuts.moved(end)) };
            if end > start {
                chapters.push(json!({"title": title, "start_time": js::number(start), "end_time": js::number(end)}));
            }
        }
        if let Some(duration) = shown_duration(&file, &info, &cuts) {
            file["duration"] = duration;
        }
    }
    file["chapters"] = chapters.into();
    file
}

struct Track {
    index: usize,
    language: String,
    label: String,
    default: bool,
}

fn language_of(value: &Value) -> Option<String> {
    let language = if value.is_null() { String::new() } else { js::to_text(value) };
    Some(js::trim(&language).to_lowercase()).filter(|language| !language.is_empty())
}

/// The subtitles yt-dlp was asked for, in the order it lists them.
fn requested_tracks(path: &str) -> Vec<Track> {
    let info = readable_info(path, Kind::Video);
    let requested = info.field("requested_subtitles").and_then(Value::as_object);
    let tracks = requested.into_iter().flatten().enumerate().filter_map(|(index, (language, subtitle))| {
        let language = language_of(&Value::from(language.as_str())).filter(|_| subtitle.is_object())?;
        let label = subtitle.text("name").map(js::trim).filter(|name| !name.is_empty());
        Some(Track { index, label: label.unwrap_or(&language).to_string(), language, default: index == 0 })
    });
    tracks.collect()
}

/// The subtitles a video can be shown with. What is in the file decides, and what was asked for
/// only names it better.
async fn tracks(file: &Value) -> Vec<Track> {
    let Some(path) = file.filled("path").filter(|_| kind_of(file) == Kind::Video) else { return Vec::new() };
    let requested = requested_tracks(path);
    let probed = if Path::new(path).exists() { probe::probe(path).await } else { None };
    let streams: Vec<Value> = probed
        .into_iter()
        .flat_map(|probed| probed.streams)
        .filter(|stream| stream.text("codec_type") == Some("subtitle"))
        .collect();
    if streams.is_empty() {
        return requested;
    }
    let named = streams.iter().enumerate().map(|(index, stream)| {
        let tags = stream.value("tags");
        let language = language_of(&tags.value("language")).unwrap_or_else(|| "und".into());
        let label = ["name", "title", "handler_name"]
            .iter()
            .filter_map(|name| tags.text(name).map(js::trim))
            .find(|name| !name.is_empty());
        let unnamed = || if language == "und" { format!("Subtitle {}", index + 1) } else { language.clone() };
        let label = label.map_or_else(unnamed, String::from);
        let asked = requested
            .iter()
            .find(|track| track.index == index)
            .or_else(|| requested.iter().find(|track| track.language == language));
        let is_default = js::finite(stream.value("disposition").field("default")) == Some(1.0);
        Track {
            index,
            language: asked.map_or(language, |track| track.language.clone()),
            label: asked.map_or(label, |track| track.label.clone()),
            default: is_default || index == 0,
        }
    });
    named.collect()
}

/// Where a track is kept once it has been taken out of its video.
fn subtitle_path(path: &str, track: usize) -> String {
    let base = without_extension(path);
    if track == 0 { format!("{base}.player-subtitles.vtt") } else { format!("{base}.player-subtitles.{track}.vtt") }
}

async fn extract_subtitle(path: &str, target: &str, track: usize) -> bool {
    let _ = fs::remove_file(target);
    let map = format!("0:s:{track}");
    if let Err(error) = probe::ffmpeg(&["-y", "-i", path, "-map", &map, "-f", "webvtt", target]).await {
        let _ = fs::remove_file(target);
        log::warn(format!("Failed to extract subtitle sidecar for '{path}': {error}"));
        return false;
    }
    let _ = fs::set_permissions(target, fs::Permissions::from_mode(0o644));
    true
}

async fn ensure_track(config: &Config, file: &Value, known: &[Track], track: usize) -> Option<String> {
    let path = file.filled("path").filter(|_| kind_of(file) == Kind::Video)?;
    let owner = file.text("user_uid");
    if !paths::is_servable(config, path, owner) {
        log::error(format!(
            "Refusing to extract subtitles from {path}: it is not a regular file inside its owner's media folder."
        ));
        return None;
    }
    known.iter().find(|known| known.index == track)?;
    let target = subtitle_path(path, track);
    // Asked of one that is there already too: a link of that name would be sent from anywhere.
    if !paths::is_inside(config, &target, owner) {
        let uid = js::to_text(&file.value("uid"));
        log::error(format!(
            "Refusing the subtitle sidecar for {uid}: {target} resolves outside its owner's media folder."
        ));
        return None;
    }
    if Path::new(&target).exists() || extract_subtitle(path, &target, track).await { Some(target) } else { None }
}

/// The file to send for a subtitle track, taken out of the video the first time it is asked for.
pub async fn subtitle(config: &Config, file: &Value, track: usize) -> Option<String> {
    ensure_track(config, file, &tracks(file).await, track).await
}

/// Adds the subtitles a file can be shown with, and takes them out of the video.
pub async fn with_subtitles(config: &Config, mut file: Value) -> Value {
    let mut listed = Vec::new();
    if may_read(config, &file, "subtitles") {
        let tracks = tracks(&file).await;
        for track in &tracks {
            ensure_track(config, &file, &tracks, track.index).await;
            listed.push(json!({
                "language": track.language,
                "label": track.label,
                "kind": "subtitles",
                "default": track.default,
            }));
        }
    }
    file["subtitles"] = listed.into();
    file
}

/// Adds the transcript kept in a file's metadata, as long as it was made from the file as it is.
pub fn with_transcript(config: &Config, mut file: Value) -> Value {
    if let Some(transcript) = transcript(config, &file) {
        file["transcript"] = transcript;
    }
    file
}

/// What tells a file from another at the same place: its size, and when it was written in
/// milliseconds.
pub fn version_of(metadata: &fs::Metadata) -> Value {
    let modified = metadata.mtime() as f64 * 1000.0 + metadata.mtime_nsec() as f64 / 1e6;
    json!({"size": metadata.len(), "mtime_ms": js::number(modified)})
}

/// Whether something noted earlier is of the file as it is.
pub fn is_version(noted: &Value, metadata: &fs::Metadata) -> bool {
    let current = version_of(metadata);
    let number = |version: &Value, name| js::finite(version.field(name));
    // A time is noted as milliseconds and a fraction, which a float does not always hold to the
    // last digit.
    let is_close = |(noted, current): (f64, f64)| (noted - current).abs() < 0.01;
    number(noted, "size") == number(&current, "size")
        && number(noted, "mtime_ms").zip(number(&current, "mtime_ms")).is_some_and(is_close)
}

/// Whether a transcript is one this server can make sense of, and of the file as it is.
pub fn is_transcript_of(transcript: &Value, metadata: &fs::Metadata) -> bool {
    js::finite(transcript.field("version")) == Some(1.0)
        && transcript.value("segments").is_array()
        && transcript.text("text").is_some_and(|text| text.encode_utf16().count() <= LONGEST_TRANSCRIPT)
        && is_version(&transcript.value("source"), metadata)
}

/// Has a transcript stay with a file that was encoded again, which it would not be of otherwise.
pub fn carry_transcript(path: &str, kind: Kind, before: &fs::Metadata) -> Result<()> {
    let has_one = |info: &Value| {
        js::get_path(info, "ytdl_material.transcript").is_some_and(|transcript| is_transcript_of(transcript, before))
    };
    if !info(path, kind)?.is_some_and(|info| has_one(&info)) {
        return Ok(());
    }
    let now = version_of(&fs::metadata(path)?);
    rewrite_info(path, kind, |info| {
        let mut info = info.clone();
        info["ytdl_material"]["transcript"]["source"] = now;
        info
    })
}

fn transcript(config: &Config, file: &Value) -> Option<Value> {
    let (path, owner) = (file.filled("path")?, file.text("user_uid"));
    if !paths::is_servable(config, path, owner) {
        return None;
    }
    let info = readable_info(path, kind_of(file));
    let transcript = info.field("ytdl_material")?.field("transcript")?;
    if !is_transcript_of(transcript, &fs::metadata(path).ok()?) {
        return None;
    }
    let mut shown = Map::new();
    shown.insert("text".into(), transcript.value("text"));
    for name in ["model", "whisper_model", "audio_style"] {
        shown.insert(name.into(), transcript.value(name));
    }
    let vision = transcript.field("vision_style").filter(|style| !style.is_null()).cloned();
    shown.insert("vision_style".into(), vision.unwrap_or_else(|| "off".into()));
    if let Some(created) = transcript.field("created_at") {
        shown.insert("created_at".into(), created.clone());
    }
    Some(shown.into())
}

/// The clip a file's metadata says it is, as `{start, end}`, or None for a whole video.
pub fn clip_of(info: &Value) -> Option<Value> {
    let clip = info.field("ytdl_material")?.field("clip").filter(|clip| clip.is_object())?;
    let time = |name| {
        let given = clip.field(name).filter(|value| !value.is_null() && value.as_str() != Some(""));
        given.map(js::to_number).filter(|time| time.is_finite()).map(js::number)
    };
    Some(json!({"start": time("start"), "end": time("end")}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    #[test]
    fn cuts_move_what_comes_after_them() {
        let info = json!({"duration": 100, "sponsorblock_chapters": [
            {"category": "sponsor", "start_time": 20, "end_time": 30},
            {"category": "sponsor", "start_time": 10, "end_time": 25},
            {"category": "intro", "start_time": 0, "end_time": 5},
            {"category": " Sponsor ", "start_time": 50, "end_time": 55.5},
        ]});
        let cuts = Cuts::of(&info);
        assert_eq!(cuts.0, [(10.0, 30.0), (50.0, 55.5)]);
        assert_eq!([5.0, 15.0, 40.0, 100.0].map(|time| cuts.moved(time)), [5.0, 10.0, 20.0, 74.5]);
        assert_eq!(cuts.duration(info.field("duration")), Some(json!(74.5)));
        for (stored, shown) in [(json!(100), json!(74.5)), (json!(74.2), json!(74.5)), (json!(12), json!(12))] {
            assert_eq!(shown_duration(&json!({"duration": stored}), &info, &cuts), Some(shown));
        }
    }

    #[test]
    fn a_transcript_stays_with_a_file_that_is_encoded_again() {
        let dir = crate::testing::TempDir::new();
        let path = dir.path().join("a.mp4").to_string_lossy().into_owned();
        let info_file = dir.path().join("a.info.json");
        fs::write(&path, "first").unwrap();
        let before = fs::metadata(&path).unwrap();
        let transcript = json!({"version": 1, "segments": [], "text": "words", "source": version_of(&before)});
        fs::write(&info_file, json!({"ytdl_material": {"transcript": transcript}}).to_string()).unwrap();
        fs::write(&path, "another length").unwrap();
        let is_of_file = || {
            let info = readable_info(&path, Kind::Video);
            is_transcript_of(&info["ytdl_material"]["transcript"], &fs::metadata(&path).unwrap())
        };
        assert!(!is_of_file());
        carry_transcript(&path, Kind::Video, &before).unwrap();
        assert!(is_of_file());
        // One that was of an earlier file already is not made to look current.
        fs::write(&path, "yet another").unwrap();
        carry_transcript(&path, Kind::Video, &before).unwrap();
        assert!(!is_of_file());
    }

    #[test]
    fn a_sidecar_names_its_media() {
        for (sidecar, media) in [
            ("/v/a.info.json", Some("/v/a")),
            ("/v/a.mp4.info.json", Some("/v/a")),
            ("/v/a.b.info.json", Some("/v/a.b")),
            ("/v/a.player-subtitles.vtt", Some("/v/a")),
            ("/v/a.player-subtitles.2.vtt", Some("/v/a")),
            ("/v/a.player-subtitles.x.vtt", None),
            ("/v/a.webp", Some("/v/a")),
            ("/v/a.json", None),
            ("/v/a.vtt", None),
        ] {
            assert_eq!(media_of(sidecar, Kind::Video).as_deref(), media, "{sidecar}");
        }
    }

    fn library(dir: &TempDir) -> (Config, String) {
        let folder = dir.path().join("video").to_string_lossy().into_owned();
        fs::create_dir(&folder).unwrap();
        fs::write(dir.path().join("config.json"), "{}").unwrap();
        let config = Config::at(dir.path().join("config.json"));
        config.set_all(vec![("ytdl_video_folder_path".into(), folder.clone().into())]);
        (config, folder)
    }

    #[test]
    fn metadata_is_only_changed_in_the_media_folders() {
        let dir = TempDir::new();
        let (config, folder) = library(&dir);
        let elsewhere = dir.path().join("a.webm").to_string_lossy().into_owned();
        let inside = format!("{folder}/a.webm");
        let names = |path: &str| [format!("{}.info.json", without_extension(path)), format!("{path}.info.json")];
        for path in [&elsewhere, &inside] {
            for name in names(path) {
                fs::write(&name, "{}").unwrap();
                fs::set_permissions(&name, fs::Permissions::from_mode(0o600)).unwrap();
            }
            open_permissions(&config, path, Kind::Video);
        }
        let mode = |name: &str| fs::metadata(name).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(&names(&elsewhere)[0]), mode(&names(&inside)[0])), (0o600, 0o644));
        for path in [&elsewhere, &inside] {
            delete_info(&config, path, Kind::Video).unwrap();
        }
        assert!(exists(&names(&elsewhere)[0]) && !exists(&names(&inside)[0]));
        // The likeliest is read, and every name there can be is looked at.
        assert_eq!(info_path(&inside, Kind::Video).as_deref(), Some(names(&inside)[1].as_str()));
    }

    #[tokio::test]
    async fn nothing_is_read_for_a_file_outside_the_media_folders() {
        let dir = TempDir::new();
        let (config, folder) = library(&dir);
        let info = json!({"title": "a", "chapters": [{"title": "One", "start_time": 0, "end_time": 5}],
            "ytdl_material": {"transcript": {"version": 1, "segments": [], "text": "words"}}});
        let elsewhere = dir.path().join("a.mp4").to_string_lossy().into_owned();
        let inside = format!("{folder}/a.mp4");
        for path in [&elsewhere, &inside] {
            fs::write(path, "video").unwrap();
            let mut info = info.clone();
            info["ytdl_material"]["transcript"]["source"] = version_of(&fs::metadata(path).unwrap());
            fs::write(format!("{}.info.json", without_extension(path)), info.to_string()).unwrap();
        }
        let shown = async |path: &str| {
            let file = json!({"uid": "u", "path": path, "isAudio": false});
            let file = with_transcript(&config, with_chapters(&config, file));
            with_subtitles(&config, file).await
        };
        let file = shown(&elsewhere).await;
        assert_eq!((&file["chapters"], &file["subtitles"], file.get("transcript")), (&json!([]), &json!([]), None));
        let file = shown(&inside).await;
        assert_eq!(file["chapters"], json!([{"title": "One", "start_time": 0, "end_time": 5}]));
        assert_eq!(file["transcript"]["text"], "words");
        assert_eq!((file.get("duration"), file["transcript"].get("created_at")), (None, None));
    }

    #[tokio::test]
    async fn a_track_without_a_name_is_called_by_its_language_or_number() {
        let dir = TempDir::new();
        let (config, folder) = library(&dir);
        let words = dir.path().join("a.srt");
        fs::write(&words, "1\n00:00:00,000 --> 00:00:01,000\nHello\n").unwrap();
        let path = format!("{folder}/a.mkv");
        let made = std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-f", "lavfi", "-i", "color=size=64x64:duration=1", "-i"])
            .arg(&words)
            .args(["-map", "0", "-map", "1", "-map", "1", "-metadata:s:s:1", "language=ger", "-c:s", "srt", &path])
            .status();
        assert!(made.unwrap().success());
        let file = json!({"uid": "u", "path": path, "isAudio": false});
        let shown = with_subtitles(&config, file.clone()).await;
        let labels: Vec<_> = shown.list("subtitles").iter().map(|track| track.text("label").unwrap()).collect();
        assert_eq!(labels.len(), 2, "{shown}");
        assert_eq!(labels[0], "Subtitle 1");

        // One that is not there is not left half made, and one of a file that is gone is not looked for.
        let target = format!("{folder}/a.player-subtitles.9.vtt");
        assert!(!extract_subtitle(&path, &target, 9).await && !Path::new(&target).exists());
        let known = tracks(&file).await;
        fs::remove_file(&path).unwrap();
        assert_eq!(ensure_track(&config, &file, &known, 0).await, None);
    }
}
