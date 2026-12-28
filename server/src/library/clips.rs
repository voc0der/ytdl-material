//! Part of a video, kept as a file of its own.

use crate::error::Result;
use crate::js::{self, Fields};
use crate::media::{Kind, sidecar};
use serde_json::{Value, json};

/// A range in seconds. Without an end it runs to the end of the video.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Range {
    pub start: f64,
    pub end: Option<f64>,
}

impl Range {
    /// The range a download is to be cut to, or None when nothing is.
    pub fn wanted(settings: &Value) -> Option<Self> {
        settings.as_object()?;
        let start = js::numeric(settings.field("cropFileStart")).unwrap_or(0.0).max(0.0);
        let end = js::numeric(settings.field("cropFileEnd")).filter(|end| *end > start);
        (start > 0.0 || end.is_some()).then_some(Self { start, end })
    }

    /// What it covers of a video this long.
    pub fn within(self, duration: Option<&Value>) -> Self {
        let duration = js::numeric(duration).unwrap_or(0.0);
        let runs_to_end = duration > self.start && self.end.is_none_or(|end| end > duration);
        Self { start: self.start, end: if runs_to_end { Some(duration) } else { self.end } }
    }

    /// What a clip's file name has after the video's.
    pub fn suffix(self, of: Origin) -> String {
        format!(" [{}]", Part::Range(self).label(of))
    }
}

/// What is known of where a clip is in its video.
#[derive(Clone, Copy)]
pub enum Part {
    Range(Range),
    /// Only how long it is, of one that nobody noted the range of.
    Length(f64),
}

impl From<Range> for Part {
    fn from(range: Range) -> Self {
        Self::Range(range)
    }
}

impl Part {
    pub fn label(self, of: Origin) -> String {
        match self {
            Self::Range(Range { start, end }) => {
                format!("{} {}-{}", of.name(), timestamp(start), end.map_or("end".into(), timestamp))
            }
            Self::Length(seconds) => format!("{} {} long", of.name(), timestamp(seconds)),
        }
    }

    fn id_suffix(self, of: Origin) -> String {
        match self {
            Self::Range(Range { start, end }) => {
                let end = end.map(|end| format!("-{}", end.floor())).unwrap_or_default();
                format!("-{}-{}{end}", of.name(), start.floor())
            }
            Self::Length(seconds) => format!("-{}-{}s", of.name(), seconds.round()),
        }
    }
}

/// How a clip came to be, which its name and id tell.
#[derive(Clone, Copy)]
pub enum Origin {
    /// A download that was cut.
    Download,
    /// Made of a file in the library.
    Library,
}

impl Origin {
    fn name(self) -> &'static str {
        match self {
            Self::Download => "clip",
            Self::Library => "snip",
        }
    }
}

/// Without colons, which a file name cannot have everywhere.
fn timestamp(seconds: f64) -> String {
    let seconds = seconds.max(0.0) as u64;
    let (hours, minutes, seconds) = (seconds / 3600, seconds / 60 % 60, seconds % 60);
    if hours > 0 { format!("{hours}.{minutes:02}.{seconds:02}") } else { format!("{minutes:02}.{seconds:02}") }
}

/// The metadata of a clip, made from its video's: an id, a title and a length of its own, and
/// no chapters, which are of the whole video.
pub fn info(video: &Value, clip: impl Into<Part>, of: Origin) -> Value {
    let clip = clip.into();
    let mut info = video.clone();
    let Some(fields) = info.as_object_mut() else { return info };
    let whole = js::numeric(video.field("duration")).filter(|duration| *duration > 0.0);
    let (start, end, duration) = match clip {
        Part::Range(Range { start, end }) => (Some(start), end, end.or(whole).map(|end| end - start)),
        Part::Length(seconds) => (None, None, Some(seconds)),
    };
    if let Some(id) = video.field("id").filter(|id| js::truthy(id)) {
        fields.insert("id".into(), format!("{}{}", js::to_text(id), clip.id_suffix(of)).into());
    }
    if let Some(title) = video.field("title").filter(|title| js::truthy(title)) {
        fields.insert("title".into(), format!("{} [{}]", js::to_text(title), clip.label(of)).into());
    }
    if let Some(duration) = duration {
        fields.insert("duration".into(), js::number(duration));
    }
    fields.shift_remove("chapters");
    fields.shift_remove("sponsorblock_chapters");
    let mut own = video.value("ytdl_material").as_object().cloned().unwrap_or_default();
    own.insert("clip".into(), json!({"start": start.map(js::number), "end": end.map(js::number)}));
    fields.insert("ytdl_material".into(), own.into());
    info
}

/// Makes the metadata yt-dlp wrote beside a clip the clip's own.
pub fn mark(path: &str, kind: Kind, clip: Range) -> Result<()> {
    sidecar::rewrite_info(path, kind, |video| info(video, clip, Origin::Download))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_range_is_only_one_when_it_leaves_something_out() {
        let wanted = |start: Value, end: Value| Range::wanted(&json!({"cropFileStart": start, "cropFileEnd": end}));
        assert_eq!(wanted(10.into(), "25".into()), Some(Range { start: 10.0, end: Some(25.0) }));
        assert_eq!(wanted(10.into(), 5.into()), Some(Range { start: 10.0, end: None }));
        assert_eq!(wanted(0.into(), Value::Null), None);
        assert_eq!(wanted((-3).into(), 0.into()), None);
        assert_eq!(Range::wanted(&Value::Null), None);
    }

    #[test]
    fn a_clip_ends_with_its_video() {
        let range = Range { start: 10.0, end: None };
        assert_eq!(range.within(Some(&60.into())).end, Some(60.0));
        assert_eq!(range.within(None).end, None);
        assert_eq!(range.suffix(Origin::Download), " [clip 00.10-end]");
        assert_eq!(Range { start: 0.0, end: Some(90.0) }.within(Some(&60.5.into())).end, Some(60.5));
        assert_eq!(Range { start: 5.0, end: Some(3725.9) }.suffix(Origin::Library), " [snip 00.05-1.02.05]");
    }

    #[test]
    fn a_clip_is_not_taken_for_its_video() {
        let video = json!({"id": "abc", "title": "T", "duration": 60, "chapters": [1], "ytdl_material": {"a": 1}});
        let clip = info(&video, Range { start: 10.5, end: Some(25.0) }, Origin::Download);
        let expected = json!({
            "id": "abc-clip-10-25",
            "title": "T [clip 00.10-00.25]",
            "duration": 14.5,
            "ytdl_material": {"a": 1, "clip": {"start": 10.5, "end": 25}},
        });
        assert_eq!(js::stringify(&clip), js::stringify(&expected));
        let clip = info(&video, Part::Length(14.6), Origin::Download);
        let expected = json!({
            "id": "abc-clip-15s",
            "title": "T [clip 00.14 long]",
            "duration": 14.6,
            "ytdl_material": {"a": 1, "clip": {"start": null, "end": null}},
        });
        assert_eq!(js::stringify(&clip), js::stringify(&expected));
    }

    #[test]
    fn a_video_without_a_name_or_a_length_gives_its_clip_none() {
        let clip = info(&json!({}), Range { start: 10.0, end: None }, Origin::Download);
        assert_eq!(clip, json!({"ytdl_material": {"clip": {"start": 10, "end": null}}}));
        assert_eq!(info(&Value::Null, Part::Length(1.0), Origin::Download), Value::Null);
    }
}
