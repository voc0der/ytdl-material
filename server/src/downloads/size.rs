//! How large a download is going to be.

use crate::js::{self, Fields};
use serde_json::Value;

fn positive(value: Option<&Value>) -> Option<f64> {
    js::numeric(value).filter(|number| *number > 0.0)
}

/// From the bitrate, which yt-dlp gives in kilobits, when it does not know the size.
fn by_bitrate(format: &Value, duration: Option<f64>) -> Option<f64> {
    let bitrate = ["tbr", "vbr", "abr"].iter().find_map(|name| positive(format.field(name)))?;
    Some(bitrate * 1000.0 / 8.0 * duration?)
}

fn stated(format: &Value) -> Option<f64> {
    ["filesize", "filesize_approx"].iter().find_map(|name| positive(format.field(name)))
}

fn of_video(info: &Value) -> f64 {
    let duration = positive(info.field("duration"));
    let of_format = |format: &Value| {
        stated(format).or_else(|| by_bitrate(format, positive(format.field("duration")).or(duration))).unwrap_or(0.0)
    };
    let chosen = info.text("format_id").unwrap_or("").split('/').next().unwrap_or("");
    let chosen = chosen.split('+').map(js::trim).filter(|id| !id.is_empty());
    let formats = info.list("formats");
    let chosen = chosen.flat_map(|id| formats.iter().filter(move |format| format.text("format_id") == Some(id)));
    let sums = [
        chosen.map(of_format).sum(),
        info.list("requested_formats").iter().map(of_format).sum(),
        info.list("requested_downloads").iter().map(of_format).sum(),
        stated(info).unwrap_or(0.0),
    ];
    sums.into_iter().find(|size| *size > 0.0).or_else(|| by_bitrate(info, duration)).unwrap_or(0.0)
}

pub fn expected(videos: &[Value]) -> f64 {
    videos.iter().map(of_video).sum()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn adds_up_the_formats_that_were_chosen() {
        let formats = json!([
            {"format_id": "1", "filesize": 100},
            {"format_id": "2", "filesize_approx": 20},
            {"format_id": "3", "tbr": 8},
        ]);
        let info = |id: &str| json!({"format_id": id, "formats": formats, "duration": 10});
        assert_eq!(of_video(&info("1+2")), 120.0);
        assert_eq!(of_video(&info("2+3/1")), 20.0 + 10_000.0);
        assert_eq!(expected(&[info("1"), info("4")]), 100.0);
        assert_eq!(of_video(&json!({"requested_formats": [{"filesize": 5}], "filesize": 9})), 5.0);
        assert_eq!(of_video(&json!({"tbr": 8, "duration": 1})), 1000.0);
    }
}
