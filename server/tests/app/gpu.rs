//! Encoding on a GPU, with ffmpeg as it is where there is one of every kind.

use crate::harness::{App, Folder, Sample, text};
use serde_json::{Value, json};

/// It writes down what it is asked and does it without a GPU, other than what `rules.json` says it
/// is to fail at: each entry of `broken` is a list of texts that are all in the arguments then. An
/// encoder in `swapped` is used in the place of the one that was asked for. With one of the texts
/// in `held` in its arguments it does nothing until that is not there any more.
const FFMPEG: &str = r#"#!/usr/bin/env python3
import json, os, re, sys, time

here = os.path.dirname(os.path.abspath(__file__))
asked = sys.argv[1:]
with open(here + '/ffmpeg.log', 'a') as log:
    log.write(' '.join(asked) + '\n')
def read_rules():
    with open(here + '/rules.json') as file:
        return json.load(file)
while any(text in ' '.join(asked) for text in read_rules().get('held', [])):
    time.sleep(0.02)
rules = read_rules()
if any(all(text in ' '.join(asked) for text in texts) for texts in rules.get('broken', [])):
    print('No capable devices found', file=sys.stderr)
    sys.exit(1)

SOFTWARE = {'h264': 'libx264', 'hevc': 'libx265', 'av1': 'libsvtav1', 'vp9': 'libvpx-vp9'}
QUALITY = ['-rc', '-qp_i', '-qp_p', '-cq', '-b:v', '-q:v']
gpu = re.search(r'\b(h264|hevc|av1|vp9)_(amf|nvenc|qsv|vaapi)\b', ' '.join(asked))
arguments = []
asked = iter(asked)
for argument in asked:
    if argument in ['-vaapi_device', '-hwaccel'] or gpu and argument in QUALITY:
        next(asked)
        continue
    argument = argument.replace(',hwupload', '')
    if gpu and argument == gpu[0]:
        argument = SOFTWARE[gpu[1]]
    arguments.append(rules.get('swapped', {}).get(argument, argument))
os.execvp(os.path.basename(__file__), [os.path.basename(__file__), *arguments])
"#;

pub struct Gpu(Folder);

impl Gpu {
    pub fn new(rules: Value) -> Self {
        let tools = Folder::new();
        for name in ["ffmpeg", "ffprobe"] {
            tools.write_program(name, FFMPEG);
        }
        tools.write_json("rules.json", &rules);
        tools.write("ffmpeg.log", "");
        Self(tools)
    }

    pub fn set(&self, rules: Value) {
        let new = self.0.write_json("rules.new", &rules);
        std::fs::rename(new, self.0.at("rules.json")).unwrap();
    }

    /// What `FFMPEG_PATH` is to be.
    pub fn program(&self) -> String {
        self.0.at("ffmpeg").to_str().unwrap().into()
    }

    /// What `FFPROBE_PATH` is to be, for one that is told of its questions as well.
    pub fn prober(&self) -> String {
        self.0.at("ffprobe").to_str().unwrap().into()
    }

    /// Whether it was asked something with all of these in it.
    pub fn was_asked(&self, texts: &[&str]) -> bool {
        self.count(texts) > 0
    }

    pub fn count(&self, texts: &[&str]) -> usize {
        self.0.read("ffmpeg.log").lines().filter(|line| texts.iter().all(|text| line.contains(text))).count()
    }
}

/// A server with one video, that has been told of a GPU.
fn with(gpu: &Gpu, mode: &str) -> App {
    let program = gpu.program();
    let app = App::prepared(&[("FFMPEG_PATH", program.as_str()), ("ytdl_transcoding", mode)], |root| {
        root.add_sample("video", Sample::Video, "clip", json!({}));
    });
    app.post("/api/runTask").json(json!({"task_key": "missing_db_records"})).expect(200);
    app
}

/// Cuts a second out of the video, and gives what became of that.
fn cut(app: &App) -> Value {
    let uid = app.get("/api/getMp4s").ok()["mp4s"][0]["uid"].take();
    let started = app.post("/api/snipFile").json(json!({"uid": uid, "start": 0.5, "end": 1.5})).ok();
    let mut status = Value::Null;
    app.wait("the clip is cut", || {
        status = app.post("/api/getSnipStatus").json(json!({"job_uid": started["job_uid"]})).ok();
        status["status"] != "snipping"
    });
    status
}

#[test]
fn a_clip_is_cut_on_each_kind_of_gpu() {
    let kinds = [
        ("cuda", "Nvidia NVENC (h264_nvenc) with hardware decoding", "-hwaccel cuda"),
        ("amd", "AMD AMF (h264_amf) with software decoding", "-qp_i 23"),
        ("Intel", "Intel Quicksync (QSV) (h264_qsv) with hardware decoding", "-hwaccel qsv"),
        ("vaapi", "VAAPI (h264_vaapi) with hardware decoding", "-vf format=nv12,hwupload"),
    ];
    for (mode, used, option) in kinds {
        let gpu = Gpu::new(json!({}));
        let app = with(&gpu, mode);
        let told = if mode == "amd" { "Decoding will use the CPU." } else { "Decoding will use the GPU." };
        app.logged(told);
        assert_eq!(cut(&app)["status"], "complete", "{mode}\n{}", app.output());
        app.logged(&format!("using {used}."));
        assert!(gpu.was_asked(&["clip.mp4", option, "-ss 0.5"]), "{mode}");
    }
}

#[test]
fn what_a_gpu_cannot_do_is_done_without_it() {
    // It decodes most files, but not this one, and another it does not encode either.
    let cannot = json!([["-hwaccel", "clip.mp4"]]);
    let gpu = Gpu::new(json!({"broken": cannot}));
    let app = with(&gpu, "nvenc");
    app.logged("Decoding will use the GPU.");
    assert_eq!(cut(&app)["status"], "complete");
    app.logged("with hardware decoding failed: No capable devices found. Trying it again with Nvidia NVENC");

    let gpu = Gpu::new(json!({"broken": [["-hwaccel"], ["h264_qsv", "clip.mp4"]]}));
    let app = with(&gpu, "quicksync");
    app.logged("Hardware decoding is unavailable for Intel Quicksync (QSV), so decoding will use the CPU.");
    assert_eq!(cut(&app)["status"], "complete");
    app.logged("Trying it again with software encoding.");

    // What nothing can do fails, and leaves nothing.
    let gpu = Gpu::new(json!({"broken": [["clip.mp4"]]}));
    let app = with(&gpu, "off");
    let failed = cut(&app);
    assert_eq!((&failed["status"], &failed["error"]), (&json!("failed"), &json!("Failed to snip file")));
    assert_eq!(app.root.list("video"), ["clip.info.json", "clip.mp4"]);
}

#[test]
fn a_gpu_is_tried_again_when_the_settings_name_another() {
    let gpu = Gpu::new(json!({"broken": [["h264_vaapi"], ["libx264", "hwdecode-probe"]]}));
    let app = with(&gpu, "vaapi");
    app.logged("Hardware transcoding flight test failed for VAAPI. Falling back to software processing.");
    let status = || app.get("/api/config").ok()["transcoding_status"].take();
    let name = |mode: &str| {
        let mut config = app.get("/api/config").ok()["config_file"].take();
        config["YtdlMaterial"]["Downloader"]["transcoding"] = json!(mode);
        app.post("/api/setConfig").json(json!({"new_config_file": config})).expect(200);
    };
    name("nvidia");
    app.logged("could not build a probe file (No capable devices found)");
    name("fast");
    app.logged("Unknown transcoding mode 'fast'. Falling back to software processing. Valid modes: amf, nvenc");
    app.wait("no GPU is shown", || status()["mode"].is_null());
    assert_eq!(text(&cut(&app)["status"]), "complete");
}
