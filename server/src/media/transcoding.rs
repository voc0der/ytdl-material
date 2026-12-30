//! Encoding files, on the GPU where the configured one turns out to work here.

use super::{Unfinished, probe};
use crate::app::App;
use crate::js::{self, Fields};
use crate::log;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

const TIMEOUT: Duration = Duration::from_secs(30);

/// The containers the GPU encoders' video fits in.
const ELIGIBLE: [&str; 5] = [".mp4", ".m4v", ".mkv", ".mov", ".ts"];

/// H.264 of 8 bits a colour, which is all that most players can decode.
pub const EIGHT_BIT: &str = "format=nv12";

struct Mode {
    name: &'static str,
    label: &'static str,
    /// What some GPU of the kind encodes to. Each has an encoder named after the codec and mode.
    codecs: &'static [&'static str],
    input: &'static [&'static str],
    /// What moves decoding onto the GPU as well, which is a capability of its own.
    decode: &'static [&'static str],
    /// What has it decode for something that only wants keyframes. ffmpeg's own QSV decoders have
    /// no such mode and would decode every frame, so there it is VAAPI, whose drivers Quick Sync
    /// needs on Linux as well.
    keyframes: &'static [&'static str],
    filters: &'static [&'static str],
    /// Has it aim for a quality. Left to itself, NVENC makes 2 Mbit/s of everything.
    quality: &'static [&'static str],
}

const MODES: [Mode; 4] = [
    Mode {
        name: "amf",
        label: "AMD AMF",
        codecs: &["h264", "hevc", "av1"],
        input: &[],
        decode: &[],
        keyframes: &[],
        filters: &[],
        quality: &["-rc", "cqp", "-qp_i", "23", "-qp_p", "23"],
    },
    Mode {
        name: "nvenc",
        label: "Nvidia NVENC",
        codecs: &["h264", "hevc", "av1"],
        input: &[],
        decode: &["-hwaccel", "cuda"],
        keyframes: &["-hwaccel", "cuda"],
        filters: &[],
        quality: &["-rc", "vbr", "-cq", "23", "-b:v", "0"],
    },
    Mode {
        name: "qsv",
        label: "Intel Quicksync (QSV)",
        codecs: &["h264", "hevc", "av1", "vp9"],
        input: &[],
        decode: &["-hwaccel", "qsv"],
        keyframes: &["-vaapi_device", "/dev/dri/renderD128", "-hwaccel", "vaapi"],
        filters: &[],
        quality: &["-q:v", "23"],
    },
    Mode {
        name: "vaapi",
        label: "VAAPI",
        codecs: &["h264", "hevc", "av1", "vp9"],
        input: &["-vaapi_device", "/dev/dri/renderD128"],
        decode: &["-hwaccel", "vaapi"],
        keyframes: &["-vaapi_device", "/dev/dri/renderD128", "-hwaccel", "vaapi"],
        filters: &[EIGHT_BIT, "hwupload"],
        quality: &[],
    },
];

impl Mode {
    fn encoder(&self, codec: &str) -> String {
        format!("{codec}_{}", self.name)
    }
}

/// Four frames of nothing, which is enough to open the encoder.
const PATTERN: [&str; 4] = ["-f", "lavfi", "-i", "color=black:size=320x240:rate=30:duration=0.25"];

/// What is known of the configured GPU.
pub struct Transcoding {
    status: Mutex<Value>,
    testing: tokio::sync::Mutex<()>,
    /// Whether it encodes to a codec other than H.264, by its encoder.
    encoders: tokio::sync::Mutex<HashMap<String, bool>>,
}

impl Default for Transcoding {
    fn default() -> Self {
        Self { status: Mutex::new(untested()), testing: Default::default(), encoders: Default::default() }
    }
}

impl Transcoding {
    /// For the settings page.
    pub fn status(&self) -> Value {
        self.status.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    fn set(&self, status: Value) {
        *self.status.lock().unwrap_or_else(PoisonError::into_inner) = status;
    }
}

fn configured(app: &App) -> Option<&'static Mode> {
    let setting = app.config.get("ytdl_transcoding");
    let setting = setting.as_str()?;
    let wanted = setting.trim().to_lowercase();
    if ["", "off", "none", "false", "no", "0", "disabled"].contains(&wanted.as_str()) {
        return None;
    }
    let name = match wanted.as_str() {
        "amd" => "amf",
        "nvidia" | "cuda" => "nvenc",
        "intel" | "quicksync" => "qsv",
        name => name,
    };
    let mode = MODES.iter().find(|mode| mode.name == name);
    if mode.is_none() {
        let valid = MODES.map(|mode| mode.name).join(", ");
        log::warn(format!(
            "Unknown transcoding mode '{setting}'. Falling back to software processing. Valid modes: {valid}"
        ));
    }
    mode
}

/// What goes before the source to have the configured GPU decode its keyframes, or None when the
/// CPU has to: with no mode set, or when the GPU was found not to decode here. One that decodes a
/// codec may not decode the next, so a run that fails is to be tried again without this.
pub fn keyframe_decoding(app: &App) -> Option<&'static [&'static str]> {
    let status = app.transcoding.status();
    let mode = configured(app).filter(|mode| status.text("mode") == Some(mode.name))?;
    status.is_true("decode_available").then_some(mode.keyframes)
}

/// Whether a GPU that is known to work encodes to a codec. That it does H.264 says nothing of
/// the others, so each is tried when it is first needed.
async fn encodes_to(app: &App, mode: &Mode, codec: &str) -> bool {
    if codec == "h264" || !mode.codecs.contains(&codec) {
        return codec == "h264";
    }
    let encoder = mode.encoder(codec);
    let mut encoders = app.transcoding.encoders.lock().await;
    if let Some(works) = encoders.get(&encoder) {
        return *works;
    }
    let tried = encodes(mode, codec, &PATTERN).await;
    encoders.insert(encoder.clone(), tried.is_ok());
    match &tried {
        Ok(()) => log::info(format!("Hardware flight test succeeded for {encoder}. It is what encodes to that codec.")),
        Err(error) => log::warn(format!(
            "Hardware flight test failed for {encoder}, so encoding to that codec will use the CPU. Error: {error}"
        )),
    }
    tried.is_ok()
}

/// One way to encode a video: on the GPU, decoding there as well or not, or without it.
pub struct Way {
    gpu: Option<(&'static Mode, bool)>,
    codec: &'static str,
    /// The encoder without the GPU and its options, or nothing for the one ffmpeg would take.
    software: &'static [&'static str],
}

impl Way {
    /// What goes before the source.
    pub fn input(&self) -> Vec<&'static str> {
        let Some((mode, decode)) = self.gpu else { return Vec::new() };
        [mode.input, if decode { mode.decode } else { &[] }].concat()
    }

    pub fn filters(&self) -> &'static [&'static str] {
        self.gpu.map_or(&[], |(mode, _)| mode.filters)
    }

    /// The encoder, and what it aims for.
    pub fn encoder(&self) -> Vec<String> {
        let Some((mode, _)) = self.gpu else { return strings(self.software) };
        [strings(&["-c:v", &mode.encoder(self.codec)]), strings(mode.quality)].concat()
    }

    fn describe(&self) -> String {
        match (self.gpu, self.software) {
            (Some((mode, decode)), _) => {
                let decoding = if decode { "hardware" } else { "software" };
                format!("{} ({}) with {decoding} decoding", mode.label, mode.encoder(self.codec))
            }
            (None, [_, encoder, ..]) => format!("software encoding ({encoder})"),
            (None, _) => "software encoding".into(),
        }
    }
}

pub fn strings(arguments: &[&str]) -> Vec<String> {
    arguments.iter().map(|argument| argument.to_string()).collect()
}

/// A video that is made into another.
pub struct Encoding<'a> {
    pub source: &'a str,
    pub target: &'a str,
    /// What the target is called in the end, which says what it is kept in.
    pub extension: &'a str,
    pub codec: &'static str,
    /// The encoder for when the GPU cannot, with its options.
    pub software: &'static [&'static str],
    /// What is being done, for the log.
    pub what: &'a str,
}

impl Encoding<'_> {
    /// The ways to do it, the best first. The last is without the GPU. One that cannot decode a
    /// file can often still encode it, so that is tried in between.
    async fn ways(&self, app: &App) -> Vec<Way> {
        let status = app.transcoding.status();
        let usable = |mode: &&Mode| {
            ELIGIBLE.contains(&self.extension.to_lowercase().as_str())
                && status.is_true("available")
                && status.text("mode") == Some(mode.name)
        };
        let way = |gpu| Way { gpu, codec: self.codec, software: self.software };
        let mut ways = Vec::new();
        if let Some(mode) = configured(app).filter(usable)
            && encodes_to(app, mode, self.codec).await
        {
            if status.is_true("decode_available") && !mode.decode.is_empty() {
                ways.push(way(Some((mode, true))));
            }
            ways.push(way(Some((mode, false))));
        }
        ways.push(way(None));
        ways
    }

    /// Goes down the ways to do it until one works, each with the arguments for ffmpeg that are
    /// made for it. Nothing is left of a target that was not finished. Fails with what the last
    /// way did.
    pub async fn run(
        &self,
        app: &App,
        arguments: impl Fn(&Way) -> Vec<String>,
        on_time: probe::OnTime<'_>,
    ) -> Result<(), String> {
        let started = Instant::now();
        let (what, source) = (self.what, self.source);
        let mut unfinished = Unfinished(vec![self.target.into()]);
        let mut ways = self.ways(app).await.into_iter().peekable();
        // It can take minutes without a word, which looks like a download that hangs.
        let first = ways.peek().map(Way::describe).unwrap_or_default();
        log::info(format!("{what} '{source}' using {first}. This can take a while for large files."));
        let mut failed = String::new();
        while let Some(way) = ways.next() {
            let arguments = arguments(&way);
            log::debug(|| format!("ffmpeg {}", arguments.join(" ")));
            let arguments: Vec<&str> = arguments.iter().map(String::as_str).collect();
            let used = way.describe();
            match probe::ffmpeg_watched(&arguments, on_time).await {
                Ok(()) => {
                    let seconds = started.elapsed().as_secs_f64();
                    log::info(format!("{what} '{source}' took {seconds:.1}s using {used}."));
                    unfinished.keep();
                    return Ok(());
                }
                Err(error) => failed = error,
            }
            if let Some(next) = ways.peek() {
                let next = next.describe();
                log::warn(format!("{what} '{source}' using {used} failed: {failed}. Trying it again with {next}."));
            }
        }
        Err(failed)
    }
}

/// As it is before anything has been tried, and stays while no mode is configured.
fn untested() -> Value {
    json!({
        "mode": null,
        "label": null,
        "in_progress": false,
        "checked": false,
        "available": null,
        "decode_available": false,
        "decode_error": null,
        "error": null,
        "last_checked": null,
    })
}

async fn attempt(arguments: &[&str]) -> Result<(), String> {
    let too_long = |_| Err(format!("Flight test timed out after {} seconds", TIMEOUT.as_secs()));
    tokio::time::timeout(TIMEOUT, probe::ffmpeg(arguments)).await.unwrap_or_else(too_long)
}

async fn encodes(mode: &Mode, codec: &str, source: &[&str]) -> Result<(), String> {
    let (filters, encoder) = (mode.filters.join(","), mode.encoder(codec));
    let mut arguments = [mode.input, source].concat();
    if !filters.is_empty() {
        arguments.extend(["-vf", &filters]);
    }
    arguments.extend(["-c:v", &encoder, "-frames:v", "4", "-f", "null", "-"]);
    attempt(&arguments).await
}

/// A pattern exercises no codec, so a real file is encoded first and decoded again.
async fn decodes(mode: &Mode) -> Result<(), String> {
    let sample = std::env::temp_dir().join(format!("ytdl-material-hwdecode-probe-{}.mp4", js::uuid()));
    let path = sample.to_string_lossy();
    let encode = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-frames:v", "4", &path];
    let result = match attempt(&[&["-y"][..], &PATTERN, &encode].concat()).await {
        Ok(()) => encodes(mode, "h264", &[mode.decode, &["-i", &path]].concat()).await,
        Err(error) => Err(format!("could not build a probe file ({error})")),
    };
    let _ = tokio::fs::remove_file(&sample).await;
    result
}

/// Tries the configured mode and keeps what came of it for the settings page.
pub async fn run_flight_test(app: &App) {
    let _one = app.transcoding.testing.lock().await;
    app.transcoding.encoders.lock().await.clear();
    let set = |status: Value| app.transcoding.set(status);
    let mut status = untested();
    let Some(mode) = configured(app) else { return set(status) };
    status["mode"] = mode.name.into();
    status["label"] = mode.label.into();
    status["in_progress"] = true.into();
    set(status.clone());
    let label = mode.label;
    log::info(format!("Running hardware transcoding flight test for {label}..."));

    let encoded = encodes(mode, "h264", &PATTERN).await;
    status["in_progress"] = false.into();
    status["checked"] = true.into();
    status["available"] = encoded.is_ok().into();
    status["error"] = encoded.as_ref().err().cloned().into();
    status["last_checked"] = js::now_ms().into();
    set(status.clone());
    if let Err(error) = encoded {
        return log::warn(format!(
            "Hardware transcoding flight test failed for {label}. Falling back to software processing. Error: {error}"
        ));
    }
    log::info(format!("Hardware transcoding flight test succeeded for {label}. Hardware acceleration enabled."));
    if mode.decode.is_empty() {
        return log::info(format!("{label} has no hardware decoding support. Decoding will use the CPU."));
    }

    let decoded = decodes(mode).await;
    status["decode_available"] = decoded.is_ok().into();
    status["decode_error"] = decoded.as_ref().err().cloned().into();
    set(status);
    log::info(match decoded {
        Ok(()) => format!("Hardware decoding flight test succeeded for {label}. Decoding will use the GPU."),
        Err(error) => format!(
            "Hardware decoding is unavailable for {label}, so decoding will use the CPU. Encoding is still hardware \
             accelerated. Reason: {error}"
        ),
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    // The clock runs ahead for as long as there is nothing to do but wait.
    #[tokio::test(start_paused = true)]
    async fn a_flight_test_does_not_go_on_without_an_end() {
        let endless = ["-v", "error", "-re", "-f", "lavfi", "-i", "anullsrc", "-f", "null", "-"];
        assert_eq!(attempt(&endless).await.unwrap_err(), "Flight test timed out after 30 seconds");
    }
}
