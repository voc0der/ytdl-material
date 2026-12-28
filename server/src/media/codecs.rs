//! Codec names, as the library stores them. yt-dlp and ffprobe name the same codec in different
//! ways, so both are folded into one short name.

use crate::js::{self, Fields};
use serde_json::{Map, Value};

/// The part of a codec's name before its profile and level.
fn prefix(name: &str) -> Option<String> {
    let name = js::trim(name).to_lowercase();
    if name.is_empty() || name == "none" { None } else { name.split('.').next().map(String::from) }
}

fn video(name: Option<&str>) -> Option<String> {
    let prefix = prefix(name?)?;
    let known = match prefix.as_str() {
        "avc1" | "avc2" | "avc3" | "avc4" | "avc" | "h264" | "x264" => "h264",
        // dvh1 and dvhe are Dolby Vision carried in HEVC.
        "hvc1" | "hev1" | "hevc" | "h265" | "x265" | "dvh1" | "dvhe" => "hevc",
        "av01" | "av1" | "dav1" => "av1",
        "vp09" | "vp9" => "vp9",
        "vp08" | "vp8" => "vp8",
        "mp4v" | "mpeg4" => "mpeg4",
        _ => return Some(prefix),
    };
    Some(known.into())
}

fn audio(name: Option<&str>) -> Option<String> {
    let name = name?;
    let prefix = prefix(name)?;
    // MP3 can travel in MP4 under an mp4a type, which its prefix would call AAC.
    if ["mp4a.40.34", "mp4a.69", "mp4a.6b"].contains(&js::trim(name).to_lowercase().as_str()) {
        return Some("mp3".into());
    }
    let known = match prefix.as_str() {
        "mp4a" => "aac",
        "ac-3" => "ac3",
        "ec-3" => "eac3",
        "dtsc" => "dts",
        pcm if pcm.starts_with("pcm_") => "pcm",
        _ => return Some(prefix),
    };
    Some(known.into())
}

fn fields(vcodec: Option<String>, acodec: Option<String>) -> Map<String, Value> {
    Map::from_iter([("vcodec".into(), vcodec.into()), ("acodec".into(), acodec.into())])
}

/// The video among the streams of a file. Cover art is a video stream too, and is not it.
pub fn video_stream(streams: &[Value]) -> Option<&Value> {
    let is_cover = |stream: &Value| stream.value("disposition").is_truthy("attached_pic");
    streams.iter().find(|stream| stream.text("codec_type") == Some("video") && !is_cover(stream))
}

/// The codec of each audio track, where ffprobe can name it.
pub fn audio_tracks(streams: &[Value]) -> Vec<Option<String>> {
    let tracks = streams.iter().filter(|stream| stream.text("codec_type") == Some("audio"));
    tracks.map(|stream| audio(stream.text("codec_name"))).collect()
}

/// The codecs of the streams ffprobe found, as fields of a file's record.
pub fn of_streams(streams: &[Value]) -> Map<String, Value> {
    let vcodec = video(video_stream(streams).and_then(|stream| stream.text("codec_name")));
    fields(vcodec, audio_tracks(streams).into_iter().next().flatten())
}

/// The codecs yt-dlp says it downloaded, which only holds while nothing encoded the file again.
/// None when it does not say.
pub fn of_info(info: &Value) -> Option<Map<String, Value>> {
    if info.field("vcodec").is_none() && info.field("acodec").is_none() {
        return None;
    }
    Some(fields(video(info.text("vcodec")), audio(info.text("acodec"))))
}

/// The codec the settings prefer, or None when they prefer none.
pub fn preferred(setting: &str) -> Option<&'static str> {
    let codec = video(Some(setting))?;
    ["h264", "hevc", "av1", "vp9"].into_iter().find(|known| *known == codec)
}

/// What yt-dlp's format sorting calls the codec the settings prefer, or None without one.
pub fn sort_name(setting: &str) -> Option<&'static str> {
    preferred(setting).map(|codec| match codec {
        "hevc" => "h265",
        "av1" => "av01",
        codec => codec,
    })
}

/// The codec as people write it.
pub fn label(codec: Option<&str>) -> String {
    let Some(codec) = codec else { return "no video".into() };
    match codec {
        "h264" => "H.264".into(),
        "mpeg4" => "MPEG-4".into(),
        codec => codec.to_uppercase(),
    }
}

/// Whether a video is HDR, which looks washed out when it is encoded again as if it were not.
pub fn is_hdr(stream: &Value) -> bool {
    ["smpte2084", "arib-std-b67"].contains(&stream.text("color_transfer").unwrap_or(""))
}

/// A kind of file a video can be kept in.
pub struct Container {
    pub extension: &'static str,
    /// What ffmpeg calls it.
    pub muxer: &'static str,
    video: &'static [&'static str],
    /// None for one that takes whatever ffmpeg can decode.
    audio: Option<&'static [&'static str]>,
}

const MP4: Container = Container {
    extension: ".mp4",
    muxer: "mp4",
    video: &["h264", "hevc", "av1", "vp9"],
    audio: Some(&["aac", "mp3", "opus", "flac", "alac", "ac3", "eac3"]),
};

static CONTAINERS: [Container; 5] = [
    MP4,
    Container { extension: ".m4v", ..MP4 },
    Container {
        extension: ".mov",
        muxer: "mov",
        video: &["h264", "hevc"],
        audio: Some(&["aac", "mp3", "alac", "ac3", "eac3"]),
    },
    Container { extension: ".mkv", muxer: "matroska", audio: None, ..MP4 },
    Container { extension: ".webm", muxer: "webm", video: &["av1", "vp9"], audio: Some(&["opus", "vorbis"]) },
];

impl Container {
    /// What a file is kept in once its video is of a codec: what it is in already when that can
    /// hold it, as that changes the least, and otherwise MP4, which holds all of them.
    pub fn after(extension: &str, codec: &str) -> &'static Self {
        let extension = extension.to_lowercase();
        let own = CONTAINERS.iter().find(|container| container.extension == extension);
        own.filter(|container| container.video.contains(&codec)).unwrap_or(&CONTAINERS[0])
    }

    pub fn holds_audio(&self, codec: Option<&str>) -> bool {
        self.audio.is_none_or(|held| codec.is_some_and(|codec| held.contains(&codec)))
    }

    /// Whether it has its index at the end unless told otherwise, and only the tags it knows.
    pub fn is_mp4(&self) -> bool {
        ["mp4", "mov"].contains(&self.muxer)
    }
}

/// The format to download a video in again for a codec: the lowest that is as tall as the file
/// there is, as one in 720p may be so on purpose. Of those, the smoothest and then the best.
pub fn format_to_fetch<'a>(formats: &'a [Value], codec: &str, height: f64) -> Option<&'a Value> {
    let number = |format: &Value, name| js::numeric(format.field(name)).unwrap_or(0.0);
    let is_right = |format: &&Value| {
        let tall = number(format, "height");
        format.is_truthy("format_id")
            && !format.is_truthy("has_drm")
            && video(format.text("vcodec")).as_deref() == Some(codec)
            && tall > 0.0
            && tall >= height
    };
    formats.iter().filter(is_right).min_by(|left, right| {
        let more = |name| number(right, name).total_cmp(&number(left, name));
        number(left, "height").total_cmp(&number(right, "height")).then(more("fps")).then(more("tbr"))
    })
}

pub fn has_audio(format: &Value) -> bool {
    audio(format.text("acodec")).is_some()
}

/// The audio a file was downloaded with, which can be another language than the source's best.
pub fn audio_format(info: &Value) -> Option<String> {
    let is_audio =
        |format: &&Value| format.is_truthy("format_id") && video(format.text("vcodec")).is_none() && has_audio(format);
    info.list("requested_formats").iter().find(is_audio).map(|format| js::to_text(&format.value("format_id")))
}

/// Whether two lengths in seconds are of the same recording, give or take how it was encoded.
pub fn durations_match(left: f64, right: f64) -> bool {
    left > 0.0 && right > 0.0 && (left - right).abs() <= (left.max(right) * 0.01).max(2.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn folds_names_together() {
        let info = json!({"vcodec": "avc1.640028", "acodec": "mp4a.40.2"});
        assert_eq!(Value::from(of_info(&info).unwrap()), json!({"vcodec": "h264", "acodec": "aac"}));
        let info = json!({"vcodec": "none", "acodec": "mp4a.69"});
        assert_eq!(Value::from(of_info(&info).unwrap()), json!({"vcodec": null, "acodec": "mp3"}));
        assert!(of_info(&json!({})).is_none());
        let streams = [
            json!({"codec_type": "video", "codec_name": "mjpeg", "disposition": {"attached_pic": 1}}),
            json!({"codec_type": "audio", "codec_name": "pcm_s16le"}),
        ];
        assert_eq!(Value::from(of_streams(&streams)), json!({"vcodec": null, "acodec": "pcm"}));
        let names = ["av01", " AVC1.4d ", "h265", "vp8", "false", ""].map(preferred);
        assert_eq!(names, [Some("av1"), Some("h264"), Some("hevc"), None, None, None]);
        assert_eq!([Some("h264"), Some("vp9"), None].map(label), ["H.264", "VP9", "no video"]);
    }

    #[test]
    fn a_file_keeps_its_container_when_that_holds_the_codec() {
        let after = |extension, codec| Container::after(extension, codec).extension;
        assert_eq!([after(".webm", "av1"), after(".webm", "h264"), after(".MKV", "h264")], [".webm", ".mp4", ".mkv"]);
        assert_eq!([after(".mov", "vp9"), after(".avi", "hevc"), after("", "hevc")], [".mp4"; 3]);
        let holds = |extension, codec| Container::after(extension, "av1").holds_audio(Some(codec));
        assert!(holds(".mp4", "opus") && holds(".mkv", "pcm") && !holds(".webm", "aac") && !holds(".mp4", "vorbis"));
    }

    #[test]
    fn a_video_is_fetched_no_taller_than_it_has_to_be() {
        let format = |id: &str, vcodec: &str, height: Value, fps: Value, tbr: Value| json!({"format_id": id, "vcodec": vcodec, "height": height, "fps": fps, "tbr": tbr});
        let formats = [
            format("2160", "avc1.1", 2160.into(), 60.into(), 9000.into()),
            format("vp9", "vp9", 1080.into(), 60.into(), 3000.into()),
            format("30", "avc1.2", 1080.into(), 30.into(), 5000.into()),
            format("60", "avc1.3", 1080.into(), 60.into(), 4000.into()),
            format("60+", "avc1.3", 1080.into(), 60.into(), 4500.into()),
            format("720", "avc1.4", 720.into(), 60.into(), 2000.into()),
            format("?", "avc1.4", Value::Null, Value::Null, Value::Null),
        ];
        let id = |codec, height| format_to_fetch(&formats, codec, height).map(|format| format["format_id"].clone());
        assert_eq!(id("h264", 1080.0), Some("60+".into()));
        assert_eq!(id("h264", 1100.0), Some("2160".into()));
        assert_eq!(id("h264", 0.0), Some("720".into()));
        assert_eq!(id("vp9", 1440.0), None);
        let info = json!({"requested_formats": [
            {"format_id": 401, "vcodec": "av01", "acodec": "none"},
            {"format_id": 140, "vcodec": "none", "acodec": "mp4a.40.2"},
        ]});
        assert_eq!(audio_format(&info).as_deref(), Some("140"));
        assert_eq!(audio_format(&json!({})), None);
    }

    #[test]
    fn knows_the_rarer_names() {
        let of =
            |vcodec: &str, acodec: &str| Value::from(of_info(&json!({"vcodec": vcodec, "acodec": acodec})).unwrap());
        assert_eq!(of("mp4v.20.9", "ac-3"), json!({"vcodec": "mpeg4", "acodec": "ac3"}));
        assert_eq!(of("theora", "ec-3"), json!({"vcodec": "theora", "acodec": "eac3"}));
        assert_eq!(of("dvh1.05", "dtsc"), json!({"vcodec": "hevc", "acodec": "dts"}));
        assert_eq!(
            ["h265", "av01", "vp9", "h264", "mpeg4"].map(sort_name),
            [Some("h265"), Some("av01"), Some("vp9"), Some("h264"), None]
        );
        assert_eq!([Some("mpeg4"), Some("av1"), Some("h264"), None].map(label), ["MPEG-4", "AV1", "H.264", "no video"]);
    }
}
