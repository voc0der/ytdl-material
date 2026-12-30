//! What yt-dlp picked of a link, and how it can reach a browser.

use crate::error::{Error, Result};
use crate::js::{self, Fields};
use serde_json::Value;
use url::Url;

/// What ffmpeg may read. An HLS playlist, which comes from the source, can name its segments with
/// any protocol ffmpeg knows, `file:` and `concat:` among them.
const PROTOCOLS: &str = "http,https,tls,tcp,crypto,httpproxy";
/// Containers where every frame of AAC has an ADTS header. The segments of HLS are mostly MPEG-TS
/// as well, whatever extension yt-dlp gives the format.
const ADTS_EXTENSIONS: [&str; 4] = ["aac", "ts", "m2ts", "mts"];
/// Headers that describe the connection to this server and not the one to the source. No encoding
/// is asked for either, as the bytes are passed on by their number.
const DROPPED_HEADERS: [&str; 8] =
    ["host", "range", "content-length", "connection", "transfer-encoding", "keep-alive", "cookie", "accept-encoding"];

/// The subtype of a file that browsers play as it is, by the extension yt-dlp gives it.
fn playable(extension: &str) -> Option<&'static str> {
    Some(match extension {
        "mp4" | "m4v" | "m4a" | "mov" => "mp4",
        "webm" => "webm",
        "mp3" => "mpeg",
        "ogg" | "oga" => "ogg",
        _ => return None,
    })
}

/// The address, when it is one of the web.
pub fn web_address(address: &str) -> Option<Url> {
    Url::parse(address).ok().filter(|url| matches!(url.scheme(), "http" | "https"))
}

pub struct Input {
    pub url: String,
    pub headers: Vec<(String, String)>,
    has_video: bool,
    has_audio: bool,
    adts_audio: bool,
}

pub struct Source {
    /// One file that a browser can play, which is passed on as it is. Anything else goes through
    /// ffmpeg.
    pub is_direct: bool,
    pub mime: String,
    pub has_video: bool,
    pub is_live: bool,
    /// Never empty.
    pub inputs: Vec<Input>,
}

/// The formats yt-dlp picked: one for each part when video and audio come apart, and otherwise
/// the entry itself, which then has the format's fields.
fn parts(info: &Value) -> Vec<&Value> {
    let parts = info.list("requested_formats");
    if parts.is_empty() { vec![info] } else { parts.iter().collect() }
}

fn headers(given: &Value) -> Vec<(String, String)> {
    let given = given.as_object().into_iter().flatten();
    let texts = given.filter_map(|(name, value)| Some((name, value.as_str()?)));
    // Each becomes a line for ffmpeg, where a line break starts another.
    let is_one_line = |text: &str| !text.contains(['\r', '\n']);
    texts
        .filter(|(name, _)| !DROPPED_HEADERS.contains(&name.to_lowercase().as_str()))
        .filter(|(name, value)| is_one_line(name) && is_one_line(value))
        .map(|(name, value)| (name.clone(), value.to_string()))
        .collect()
}

/// Whether the audio of a part can be AAC with ADTS headers, which MP4 does not take. The filter
/// that removes them refuses any other codec, so one that yt-dlp does not know counts only where
/// AAC would have the headers.
fn may_have_adts(part: &Value, protocol: &str, extension: &str) -> bool {
    let codec = part.text("acodec").unwrap_or("").to_lowercase();
    let is_aac = codec.starts_with("mp4a") || codec.starts_with("aac");
    let is_unknown = codec.is_empty() || codec == "unknown";
    (is_aac || is_unknown) && (protocol.starts_with("m3u8") || ADTS_EXTENSIONS.contains(&extension))
}

impl Source {
    pub fn of(info: &Value) -> Result<Self> {
        let parts = parts(info);
        let extension = |part: &Value| part.text("ext").unwrap_or("").to_lowercase();
        let inputs = parts.iter().map(|part| {
            let url = part.text("url").filter(|url| web_address(url).is_some())?;
            let given = [*part, info].into_iter().find(|holder| holder.is_truthy("http_headers"));
            Some(Input {
                url: url.into(),
                headers: given.map(|holder| headers(&holder.value("http_headers"))).unwrap_or_default(),
                // yt-dlp says none for a stream it knows is absent, and nothing when it does not know.
                has_video: part.text("vcodec") != Some("none"),
                has_audio: part.text("acodec") != Some("none"),
                adts_audio: may_have_adts(part, part.text("protocol").unwrap_or(""), &extension(part)),
            })
        });
        let inputs = inputs
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| Error::refused(422, "This link cannot be streamed: its media is not served over HTTP."))?;
        let has_video = inputs.iter().any(|input| input.has_video);
        let is_live = info.is_truthy("is_live");
        let direct = match parts[..] {
            [only] if !is_live && matches!(only.text("protocol"), Some("http" | "https")) => playable(&extension(only)),
            _ => None,
        };
        let mime = format!("{}/{}", if has_video { "video" } else { "audio" }, direct.unwrap_or("mp4"));
        Ok(Self { is_direct: direct.is_some(), mime, has_video, is_live, inputs })
    }

    /// The arguments for ffmpeg to send it as a fragmented MP4, from this many seconds in.
    ///
    /// Each input is sought by itself, over HTTP, and nothing is encoded again. So video starts on
    /// the key frame at or before the position, and audio stays in time with it.
    pub fn remux(&self, start: f64) -> Vec<String> {
        let mut arguments = ["-hide_banner", "-loglevel", "error", "-nostdin"].map(String::from).to_vec();
        let mut add = |given: &[&str]| arguments.extend(given.iter().map(|argument| argument.to_string()));
        for input in &self.inputs {
            add(&["-protocol_whitelist", PROTOCOLS]);
            if start > 0.0 {
                add(&["-ss", &js::number_to_string(start)]);
            }
            let headers: String = input.headers.iter().map(|(name, value)| format!("{name}: {value}\r\n")).collect();
            if !headers.is_empty() {
                add(&["-headers", &headers]);
            }
            add(&["-i", &input.url]);
        }
        for (index, input) in self.inputs.iter().enumerate() {
            for (kind, is_there) in [("v", input.has_video), ("a", input.has_audio)] {
                if is_there {
                    add(&["-map", &format!("{index}:{kind}:0?")]);
                }
            }
        }
        // The filter takes every audio stream there is and refuses one that is not AAC. ffmpeg
        // adds it by itself only to an MP4 whose index is not at its start.
        let mut audio = self.inputs.iter().filter(|input| input.has_audio).peekable();
        if audio.peek().is_some() && audio.all(|input| input.adts_audio) {
            add(&["-bsf:a", "aac_adtstoasc"]);
        }
        // delay_moov holds the index back until the filter has found what the audio is, which the
        // index has to say. It would then have an edit list too, with which Firefox shows neither
        // a duration nor what is buffered.
        add(&["-c", "copy", "-f", "mp4", "-use_editlist", "0"]);
        add(&["-movflags", "frag_keyframe+delay_moov+default_base_moof"]);
        // Every packet of audio is a key frame, and would be a fragment of its own.
        if !self.has_video {
            add(&["-frag_duration", "1000000"]);
        }
        add(&["pipe:1"]);
        arguments
    }
}

/// When every part can be fetched, in milliseconds, for a source that says so.
pub fn available_at(info: &Value) -> Option<f64> {
    let times = parts(info).into_iter().filter_map(|part| js::numeric(part.field("available_at")));
    times.reduce(f64::max).map(|seconds| seconds * 1000.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn split() -> Value {
        json!({
            "title": "A video", "duration": 120, "http_headers": {"User-Agent": "agent"},
            "requested_formats": [
                {"url": "https://media.example/v", "protocol": "https", "ext": "mp4", "vcodec": "avc1", "acodec": "none"},
                {"url": "https://media.example/a", "protocol": "https", "ext": "m4a", "vcodec": "none", "acodec": "mp4a.40.2",
                 "http_headers": {"User-Agent": "other", "Cookie": "a=b", "Range": "bytes=0-", "X-A": "b\r\nX-C: d", "N": 1}},
            ],
        })
    }

    #[test]
    fn one_file_a_browser_plays_is_passed_on() {
        let one = |changes: Value| {
            let mut info = json!({"url": "https://media.example/v.mp4", "protocol": "https", "ext": "MP4"});
            info.as_object_mut().unwrap().extend(changes.as_object().unwrap().clone());
            Source::of(&info).map(|source| (source.is_direct, source.mime))
        };
        assert_eq!(one(json!({})).unwrap(), (true, "video/mp4".into()));
        assert_eq!(one(json!({"vcodec": "none", "ext": "mp3"})).unwrap(), (true, "audio/mpeg".into()));
        assert_eq!(one(json!({"vcodec": "none", "ext": "oga"})).unwrap(), (true, "audio/ogg".into()));
        assert_eq!(one(json!({"ext": "webm"})).unwrap(), (true, "video/webm".into()));
        for change in [json!({"protocol": "m3u8_native"}), json!({"ext": "mkv"}), json!({"is_live": true})] {
            assert_eq!(one(change).unwrap(), (false, "video/mp4".into()));
        }
        for url in [json!("rtmp://media.example/v"), json!(null), json!("/etc/passwd"), json!(5)] {
            assert_eq!(one(json!({"url": url})).unwrap_err().status, 422);
        }
        assert!(Source::of(&Value::Null).is_err());
    }

    #[test]
    fn separate_streams_are_joined() {
        let source = Source::of(&split()).unwrap();
        assert!(!source.is_direct && source.has_video && source.inputs.len() == 2);
        assert_eq!(source.inputs[1].headers, [("User-Agent".to_string(), "other".to_string())]);
        let arguments = source.remux(12.5).join(" ");
        assert!(arguments.contains("-ss 12.5 -headers User-Agent: agent\r\n -i https://media.example/v"));
        assert!(arguments.contains("-map 0:v:0? -map 1:a:0? -c copy") && arguments.matches("-ss").count() == 2);
        assert!(!source.remux(0.0).contains(&"-ss".into()));
        let audio = json!({"url": "https://media.example/a", "protocol": "m3u8", "ext": "m4a", "vcodec": "none"});
        assert!(Source::of(&audio).unwrap().remux(0.0).join(" ").contains("-frag_duration 1000000"));
        assert!(!source.remux(0.0).contains(&"-frag_duration".into()));
    }

    #[test]
    fn headers_are_removed_from_the_aac_that_can_have_them() {
        let is_filtered = |changes: Value| {
            let mut info = split();
            let audio = info["requested_formats"][1].as_object_mut().unwrap();
            audio.extend(changes.as_object().unwrap().clone());
            Source::of(&info).unwrap().remux(0.0).contains(&"aac_adtstoasc".into())
        };
        assert!(!is_filtered(json!({})) && is_filtered(json!({"protocol": "m3u8_native"})));
        assert!(is_filtered(json!({"ext": "aac"})) && is_filtered(json!({"ext": "ts", "acodec": null})));
        assert!(
            !is_filtered(json!({"ext": "ts", "acodec": "opus"}))
                && !is_filtered(json!({"ext": "ts", "acodec": "none"}))
        );
    }

    #[test]
    fn waits_for_the_last_part() {
        let mut info = split();
        assert_eq!(available_at(&info), None);
        info["requested_formats"][0]["available_at"] = json!(5);
        info["requested_formats"][1]["available_at"] = json!("7");
        assert_eq!(available_at(&info), Some(7000.0));
    }
}
