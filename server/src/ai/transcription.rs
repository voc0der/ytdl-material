//! Writing down what is said and shown in the library's files.
//!
//! The model hears a file half a minute at a time and writes it up in the style the task's options
//! ask for. When there is a Whisper server, that writes down what is said, and the model writes
//! from its words, unless they are to be kept as they are. A model that can see gets a few
//! pictures of each stretch too. What is written is kept in the file's metadata.

use super::prompts::{self, Stretch, Style};
use super::settings::Settings;
use super::whisper::Whisper;
use super::{Ai, server};
use crate::app::App;
use crate::db::Filter;
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::media::sidecar::{self, LONGEST_TRANSCRIPT};
use crate::media::{metadata, paths, probe};
use crate::{log, tasks};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{MutexGuard, PoisonError};
use std::time::{Duration, Instant};

const TASK: &str = "auto_transcribe";
/// Models that hear do so for about this long at a time.
const STRETCH: f64 = 30.0;
const PICTURES: f64 = 3.0;
/// How much of the text so far a stretch comes with, for the model to carry on from.
const CONTEXT: usize = 400;
/// Whisper makes words up for silence, so a stretch that stays under -50 dBFS is not sent to it.
const SILENCE: u16 = 104;
const FFMPEG_LIMIT: Duration = Duration::from_secs(5 * 60);
/// Each file somebody asks for goes on beside the task.
const MOST_AT_ONCE: usize = 3;
/// How long whoever asked for one can still find out what became of it. A page in the background
/// does not ask often.
const KEPT: Duration = Duration::from_secs(10 * 60);

pub struct Job {
    percent: u32,
    /// Asked for by itself, and not by the task.
    is_own: bool,
    /// How it ended, and when.
    ended: Option<(Instant, std::result::Result<(), String>)>,
}

impl Job {
    fn new(is_own: bool) -> Self {
        Self { percent: 0, is_own, ended: None }
    }
}

impl Ai {
    /// The files being transcribed, and those that somebody may still ask after.
    fn jobs(&self) -> MutexGuard<'_, HashMap<String, Job>> {
        let mut jobs = self.jobs.lock().unwrap_or_else(PoisonError::into_inner);
        jobs.retain(|_, job| job.ended.as_ref().is_none_or(|(at, _)| at.elapsed() < KEPT));
        jobs
    }

    fn note_percent(&self, uid: &str, percent: u32) {
        if let Some(job) = self.jobs().get_mut(uid) {
            job.percent = percent;
        }
    }
}

/// Work that can be told to stop.
struct Work(tokio::sync::watch::Receiver<&'static str>);

impl Work {
    fn begin(app: &App) -> Self {
        Self(app.ai.stop.subscribe())
    }

    /// Gives up what is under way when it is to stop, and says why.
    async fn unless_stopped<T>(&mut self, work: impl Future<Output = T>) -> std::result::Result<T, &'static str> {
        tokio::select! {
            biased;
            _ = self.0.changed() => Err(*self.0.borrow()),
            result = work => Ok(result),
        }
    }
}

/// What a run is to do.
struct Plan {
    settings: Settings,
    limit: usize,
    speech: Style,
    /// How pictures are written up, for a model that sees.
    cues: Option<Style>,
}

impl Plan {
    fn has_whisper(&self) -> bool {
        !js::trim(&self.settings.whisper_url).is_empty()
    }
}

/// Reads the settings and the task's options, and refuses those that cannot work before any
/// server is asked.
async fn plan(app: &App) -> Result<Plan> {
    let settings = Settings::of(app.config);
    settings.check()?;
    let refuse = |why: &str| Err(Error::refused(200, why));
    let options = tasks::options(app, TASK).await?;
    let limit = options.field("max_files").filter(|limit| !limit.is_null()).map_or(10.0, js::to_number);
    if limit.fract() != 0.0 || !(1.0..=1000.0).contains(&limit) {
        return refuse("Files per run must be between 1 and 1000.");
    }
    let style = |name: &str, otherwise: &str| {
        let given = options.field(name).filter(|style| !style.is_null()).map(js::to_text);
        given.unwrap_or_else(|| otherwise.into())
    };
    let Some(speech) = Style::named(&style("audio_style", "exact")) else {
        return refuse("Choose how Auto-transcribe writes up speech: exact, brief, detailed, descriptive or novel.");
    };
    let cues = style("vision_style", "off");
    let described = Style::named(&cues);
    if described.is_none() && cues != "off" {
        return refuse("Choose how Auto-transcribe describes visual cues, or turn them off.");
    }
    let plan = Plan { limit: limit as usize, speech, cues: described.filter(|_| settings.vision), settings };
    let (has_whisper, hears) = (plan.has_whisper(), plan.settings.audio);
    // Whisper needs no help with writing down what is said.
    let needs_model = !has_whisper || speech != Style::Exact || plan.cues.is_some();
    if needs_model && js::trim(&plan.settings.model).is_empty() {
        return refuse(if has_whisper {
            "Choose a model in Settings → Advanced → Local AI to write in this style, or choose Exact in \
             Auto-transcribe's options to keep what Whisper writes down."
        } else {
            "Choose a model in Settings → Advanced → Local AI before running Auto-transcribe."
        });
    }
    if !has_whisper && !hears && plan.cues.is_none() {
        return refuse(
            "Auto-transcribe has nothing to send the model. Set a Whisper server or turn on Audio for the model in \
             Settings → Advanced, or turn on Vision there and choose Visual cues in Auto-transcribe's options.",
        );
    }
    if has_whisper && speech == Style::Descriptive && !hears {
        return refuse(
            "Descriptive also describes sounds that are not words, which Whisper does not write down. Turn on Audio \
             for a model that can hear in Settings → Advanced, or choose another Speech style.",
        );
    }
    Ok(plan)
}

/// The Whisper server and what it runs, when there is one.
async fn whisper(plan: &Plan) -> Result<Option<(Whisper, String)>> {
    if !plan.has_whisper() {
        return Ok(None);
    }
    let whisper = Whisper::at(&plan.settings.whisper_url)?;
    let name = whisper.name().await?;
    Ok(Some((whisper, name)))
}

/// A folder for the pieces of a file, which goes when it is no longer needed.
struct Folder(PathBuf);

impl Folder {
    fn new() -> Result<Self> {
        let folder = std::env::temp_dir().join(format!("ytdl-transcription-{}", js::uuid()));
        fs::DirBuilder::new().create(&folder)?;
        Ok(Self(folder))
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// A stretch of a file, in seconds.
#[derive(Clone, Copy)]
struct Range {
    start: f64,
    length: f64,
}

/// Has ffmpeg make something of a stretch of a file. It reads no other files, whatever is in
/// that one.
async fn extract(path: &str, range: Range, what: &[&str]) -> Result<()> {
    let (start, length) = (js::number_to_string(range.start), js::number_to_string(range.length));
    let path = paths::resolve(path).to_string_lossy().into_owned();
    let source = ["-y", "-ss", &start, "-protocol_whitelist", "file,pipe,data", "-i", &path, "-t", &length];
    let run = tokio::time::timeout(FFMPEG_LIMIT, probe::ffmpeg(&[&source, what].concat())).await;
    Ok(run.unwrap_or_else(|_| Err("ffmpeg took too long to read the file.".into()))?)
}

/// The sound of a stretch, as Whisper listens to it: 16 kHz, 16 bit and mono.
async fn sound(path: &str, range: Range, folder: &Folder) -> Result<Vec<u8>> {
    let target = folder.0.join("audio.pcm");
    let format = ["-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "s16le"];
    extract(path, range, &[&format[..], &[&target.to_string_lossy()]].concat()).await?;
    Ok(tokio::fs::read(&target).await?)
}

/// The same with a header, as models take it.
fn wave(sound: &[u8]) -> Vec<u8> {
    let length = sound.len() as u32;
    let mut wave = Vec::with_capacity(44 + sound.len());
    wave.extend(b"RIFF");
    wave.extend((36 + length).to_le_bytes());
    wave.extend(b"WAVEfmt ");
    wave.extend(16u32.to_le_bytes());
    // Uncompressed, and one channel.
    wave.extend([1u16, 1].map(u16::to_le_bytes).concat());
    wave.extend([16_000u32, 32_000].map(u32::to_le_bytes).concat());
    wave.extend([2u16, 16].map(u16::to_le_bytes).concat());
    wave.extend(b"data");
    wave.extend(length.to_le_bytes());
    wave.extend(sound);
    wave
}

fn is_silent(sound: &[u8]) -> bool {
    let (samples, _) = sound.as_chunks::<2>();
    samples.iter().all(|sample| i16::from_le_bytes(*sample).unsigned_abs() <= SILENCE)
}

/// Pictures spread over a stretch, small enough for a few of them to cost the model little. The
/// cover is not one of them, which the capital V leaves out.
async fn pictures(path: &str, range: Range, folder: &Folder) -> Result<Vec<String>> {
    let count = (PICTURES * range.length / STRETCH).round().max(1.0);
    let place = |number: &str| folder.0.join(format!("frame-{number}.jpg"));
    let places: Vec<PathBuf> = (1..=count as usize).map(|number| place(&number.to_string())).collect();
    // Those of the stretch before.
    places.iter().for_each(|place| drop(fs::remove_file(place)));
    let filter = format!(
        "fps={:.6},scale='min(768,iw)':'min(768,ih)':force_original_aspect_ratio=decrease",
        count / range.length
    );
    let (count, target) = (count.to_string(), place("%d"));
    let target = target.to_string_lossy();
    extract(path, range, &["-map", "0:V:0", "-vf", &filter, "-frames:v", &count, "-q:v", "4", &target]).await?;
    // The picture can end before the sound does.
    Ok(places.iter().filter_map(|place| fs::read(place).ok()).map(|picture| STANDARD.encode(picture)).collect())
}

/// The end of the text so far, from the start of a word.
fn tail(text: &str) -> &str {
    let text = js::trim(text);
    let Some((cut, _)) = text.char_indices().rev().nth(CONTEXT - 1).filter(|(at, _)| *at > 0) else { return text };
    let end = &text[cut..];
    end.split_once(' ').filter(|(word, _)| !word.is_empty()).map_or(end, |(_, rest)| rest)
}

/// Why a file that somebody asked for cannot be written up with these settings.
fn nothing_to_send(has_sound: bool, plan: &Plan) -> &'static str {
    if has_sound {
        "Nothing can hear this file's sound, and it has no picture to describe. Set a Whisper server or turn on \
         Audio for the model in Settings → Advanced."
    } else if plan.cues.is_some() {
        "This file has no sound, and no picture to describe."
    } else {
        "This file has no sound. To describe what it shows instead, turn on Vision in Settings → Advanced and choose \
         Visual cues in Auto-transcribe's options."
    }
}

/// Writes a file up. Says whether it did: one that has a transcript of the same kind is passed
/// over, and so is one with nothing in it for these settings, unless somebody asked for it.
async fn transcribe(
    app: &App,
    file: &Value,
    plan: &Plan,
    by: Option<&(Whisper, String)>,
    is_own: bool,
) -> Result<bool> {
    let (uid, path) = (file.text("uid").unwrap_or(""), file.text("path").unwrap_or(""));
    let version = fs::metadata(path)?;
    let existing = metadata::kept(app.config, file, "transcript")?;
    let probed = probe::probe(path).await.ok_or_else(|| Error::new("Could not probe the media file."))?;
    let has = |kind: &str| {
        let is_cover = |stream: &Value| js::get_path(stream, "disposition.attached_pic") == Some(&json!(1));
        let mut streams = probed.streams.iter().filter(|stream| stream.text("codec_type") == Some(kind));
        streams.any(|stream| !is_cover(stream))
    };
    let settings = &plan.settings;
    let has_sound = probed.streams.iter().any(|stream| stream.text("codec_type") == Some("audio"));
    let speech = (has_sound && (by.is_some() || settings.audio)).then_some(plan.speech);
    let cues = plan.cues.filter(|_| has("video"));
    if speech.is_none() && cues.is_none() {
        return if is_own { Err(Error::new(nothing_to_send(has_sound, plan))) } else { Ok(false) };
    }
    let by = by.filter(|_| speech.is_some());
    // From the words of Whisper, the model needs the sound only to describe what is not words.
    let model_hears = has_sound && settings.audio && (by.is_none() || plan.speech == Style::Descriptive);
    let model_writes = by.is_none() || plan.speech != Style::Exact || cues.is_some();
    let recipe = json!({
        "model": model_writes.then_some(&settings.model),
        "whisper_model": by.map(|(_, name)| name),
        "audio_style": speech.map(Style::name),
        "vision_style": cues.map_or("off", Style::name),
    });
    let is_same = |transcript: &Value| {
        let made_by = |name: &str| match transcript.value(name) {
            Value::Null if name == "vision_style" => "off".into(),
            value => value,
        };
        let recipe = recipe.as_object().expect("it was just made");
        sidecar::is_transcript_of(transcript, &version) && recipe.iter().all(|(name, value)| made_by(name) == *value)
    };
    if !is_own && existing.as_ref().is_some_and(is_same) {
        return Ok(false);
    }
    let duration = js::numeric(probed.format.field("duration")).filter(|duration| *duration > 0.0);
    let duration = duration.ok_or_else(|| Error::new("The media duration is unavailable."))?;

    let folder = Folder::new()?;
    let (mut segments, mut length, mut previous) = (Vec::new(), 0, String::new());
    let style = speech.or(cues).expect("one of them is there");
    let stretches = (0..).map(|number| f64::from(number) * STRETCH).take_while(|start| *start < duration);
    for start in stretches {
        app.ai.note_percent(uid, (start / duration * 100.0) as u32);
        if !paths::is_servable(app.config, path, file.text("user_uid")) {
            return Err(Error::new("Media is no longer available."));
        }
        let range = Range { start, length: STRETCH.min(duration - start) };
        let heard = if speech.is_some() { sound(path, range, &folder).await? } else { Vec::new() };
        let is_silent = by.is_some() && is_silent(&heard);
        let words = match by {
            Some((whisper, _)) if !is_silent => Some(whisper.listen(&heard).await?),
            Some(_) => Some(String::new()),
            None => None,
        };
        let mut parts = Vec::new();
        if model_hears && !is_silent {
            let data = STANDARD.encode(wave(&heard));
            parts.push(json!({"type": "input_audio", "input_audio": {"data": data, "format": "wav"}}));
        }
        let seen = if cues.is_some() { pictures(path, range, &folder).await? } else { Vec::new() };
        for picture in &seen {
            let url = format!("data:image/jpeg;base64,{picture}");
            parts.push(json!({"type": "image_url", "image_url": {"url": url}}));
        }
        let text = match &words {
            // The words stand when they are to be kept, and when there are none to write from.
            Some(words) if parts.is_empty() && (plan.speech == Style::Exact || words.is_empty()) => words.clone(),
            None if parts.is_empty() => continue,
            words => {
                let stretch = Stretch {
                    speech,
                    words: words.as_deref(),
                    cues: cues.filter(|_| !seen.is_empty()),
                    pictures: seen.len(),
                    previous: &previous,
                };
                parts.push(json!({"type": "text", "text": stretch.prompt()}));
                let messages = json!([
                    {"role": "system", "content": prompts::SYSTEM},
                    {"role": "user", "content": parts},
                ]);
                server::chat(settings, messages, if style == Style::Novel { 0.7 } else { 0.2 }).await?
            }
        };
        length += text.encode_utf16().count() + 2;
        if length > LONGEST_TRANSCRIPT {
            return Err(Error::new("The transcript exceeds the storage limit."));
        }
        if !text.is_empty() {
            previous = tail(&format!("{previous} {text}")).to_string();
        }
        segments.push(json!({"start": js::number(start), "end": js::number(start + range.length), "text": text}));
    }

    let current = app.db.get("files", &Filter::by("uid", uid)).await?;
    let current = current.filter(|current| current.text("path") == Some(path));
    let is_unchanged = fs::metadata(path).is_ok_and(|now| sidecar::is_version(&sidecar::version_of(&version), &now));
    let Some(current) = current.filter(|_| is_unchanged) else {
        return Err(Error::new("Media changed during transcription; the result was discarded."));
    };
    let texts: Vec<&str> = segments.iter().filter_map(|segment| segment.filled("text")).collect();
    let mut transcript = json!({"version": 1, "text": texts.join("\n\n"), "segments": segments});
    let details = recipe.as_object().cloned().unwrap_or_default();
    transcript.as_object_mut().expect("it was just made").extend(details);
    transcript["created_at"] = js::now_text().into();
    transcript["source"] = sidecar::version_of(&version);
    metadata::keep(app.config, &current, "transcript", Some(transcript))?;
    Ok(true)
}

/// Takes a file, unless it is being transcribed already. It is let go of as this is dropped.
struct Claim<'a>(&'a App, &'a str);

impl<'a> Claim<'a> {
    fn of(app: &'a App, uid: &'a str) -> Option<Self> {
        let mut jobs = app.ai.jobs();
        if jobs.get(uid).is_some_and(|job| job.ended.is_none()) {
            return None;
        }
        jobs.insert(uid.into(), Job::new(false));
        Some(Self(app, uid))
    }
}

impl Drop for Claim<'_> {
    fn drop(&mut self) {
        self.0.ai.jobs().remove(self.1);
    }
}

/// The task: writes up the files that have no transcript of the kind that is asked for.
pub async fn run(app: &App) -> Result<()> {
    if !Settings::of(app.config).enabled {
        return Ok(());
    }
    tasks::note(app, TASK, json!({"result": null})).await?;
    let mut work = Work::begin(app);
    let plan = plan(app).await?;
    // Asked once, so that a wrong address fails the run and not every file.
    let whisper = work.unless_stopped(whisper(&plan)).await;
    let whisper = whisper.map_err(|why| Error::new(format!("Auto-transcribe stopped because {why}.")))??;

    let mut files = app.db.find("files", &Filter::all()).await?;
    // Files that failed come after those that have not been tried, or a few bad ones would take
    // every run.
    let failed_at = |file: &Value| js::numeric(file.field("transcription_failed_at")).unwrap_or(0.0);
    files.sort_by(|left, right| failed_at(left).total_cmp(&failed_at(right)));
    let (mut transcribed, mut skipped, mut failed) = (0, 0, 0);
    let mut stopped = None;
    for file in &files {
        if transcribed + failed >= plan.limit {
            break;
        }
        let uid = file.text("uid").unwrap_or("");
        let Some(claim) = Claim::of(app, uid) else {
            skipped += 1;
            continue;
        };
        let result = work.unless_stopped(transcribe(app, file, &plan, whisper.as_ref(), false)).await;
        drop(claim);
        let itself = Filter::by("uid", uid);
        match result {
            Err(why) => {
                stopped = Some(why);
                break;
            }
            Ok(Ok(is_new)) => {
                *(if is_new { &mut transcribed } else { &mut skipped }) += 1;
                if file.is_truthy("transcription_failed_at") {
                    app.db.update("files", &itself, json!({"transcription_failed_at": null})).await?;
                }
            }
            Ok(Err(error)) => {
                failed += 1;
                app.db.update("files", &itself, json!({"transcription_failed_at": js::now_ms()})).await?;
                log::warn(format!("Auto-transcribe failed for file {uid}: {error}"));
            }
        }
    }
    let result = json!({"transcribed": transcribed, "skipped": skipped, "failed": failed});
    tasks::note(app, TASK, json!({"result": result})).await?;
    log::info(format!("Auto-transcribe: {transcribed} transcribed, {skipped} skipped, {failed} failed."));
    if let Some(why) = stopped {
        return Err(Error::new(format!("Auto-transcribe stopped because {why}. Completed transcripts were kept.")));
    }
    if failed > 0 {
        return Err(Error::new(format!("{failed} file(s) could not be transcribed. See the server log for details.")));
    }
    Ok(())
}

/// Starts writing up a file that somebody asked for, whatever there is of it already. It can take
/// many minutes, so nobody waits for its end.
pub async fn start(app: &'static App, file: Value) -> Result<()> {
    let refuse = |why: &str| Err(Error::refused(200, why));
    if !Settings::of(app.config).enabled {
        return refuse("AI integration is disabled.");
    }
    let uid = file.text("uid").unwrap_or("").to_string();
    {
        let mut jobs = app.ai.jobs();
        if jobs.get(&uid).is_some_and(|job| job.ended.is_none()) {
            return refuse("This file is already being transcribed.");
        }
        if jobs.values().filter(|job| job.is_own && job.ended.is_none()).count() >= MOST_AT_ONCE {
            return refuse("Too many files are being transcribed at once. Try again when one finishes.");
        }
        jobs.insert(uid.clone(), Job::new(true));
    }
    let mut work = Work::begin(app);
    let plan = match plan(app).await {
        Ok(plan) => plan,
        Err(error) => {
            app.ai.jobs().remove(&uid);
            return Err(error);
        }
    };
    tokio::spawn(async move {
        let written = async {
            let whisper = whisper(&plan).await?;
            transcribe(app, &file, &plan, whisper.as_ref(), true).await
        };
        let result = match work.unless_stopped(written).await {
            Err(why) => Err(format!("Transcription stopped because {why}.")),
            Ok(result) => result.map(drop).map_err(|error| error.message),
        };
        match &result {
            Ok(()) => log::info(format!("Transcribed file {uid}.")),
            Err(reason) => log::warn(format!("Could not transcribe file {uid}: {reason}")),
        }
        if let Some(job) = app.ai.jobs().get_mut(&uid) {
            job.percent = if result.is_ok() { 100 } else { job.percent };
            job.ended = Some((Instant::now(), result));
        }
    });
    Ok(())
}

/// How a file is coming along, if somebody is at it or was a short while ago.
pub fn status(app: &App, uid: &str) -> Value {
    let jobs = app.ai.jobs();
    let job = jobs.get(uid);
    let (status, error) = match job.map(|job| &job.ended) {
        None => (None, None),
        Some(None) => (Some("transcribing"), None),
        Some(Some((_, Ok(())))) => (Some("complete"), None),
        Some(Some((_, Err(error)))) => (Some("failed"), Some(error)),
    };
    json!({"status": status, "percent": job.map(|job| job.percent), "error": error})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wave_has_its_length_in_its_header() {
        let wave = wave(&[1, 2, 3, 4]);
        assert_eq!((wave.len(), &wave[..4], &wave[36..40]), (48, &b"RIFF"[..], &b"data"[..]));
        assert_eq!((&wave[4..8], &wave[40..44]), (&40u32.to_le_bytes()[..], &4u32.to_le_bytes()[..]));
    }

    #[test]
    fn silence_is_not_quite_nothing() {
        let sound = |samples: &[i16]| samples.iter().flat_map(|sample| sample.to_le_bytes()).collect::<Vec<u8>>();
        assert!(is_silent(&sound(&[0, 104, -104])) && is_silent(&[]));
        assert!(!is_silent(&sound(&[0, 105])) && !is_silent(&sound(&[i16::MIN])));
    }

    #[test]
    fn carries_on_from_whole_words() {
        assert_eq!(tail(" a b "), "a b");
        let text = format!("{} word {}", "é".repeat(500), "x".repeat(390));
        assert_eq!(tail(&text), format!("word {}", "x".repeat(390)));
        assert_eq!(tail(&"x".repeat(500)).len(), CONTEXT);
    }
}
