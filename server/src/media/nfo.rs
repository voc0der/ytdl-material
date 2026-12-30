//! The description of a video that media centers such as Kodi read.

use crate::js::{self, Fields};
use serde_json::Value;

fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('\r', "&#13;")
}

fn element(name: &str, value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::Array(values)) => values.iter().map(|value| element(name, Some(value))).collect(),
        Some(value) => match js::to_text(value).as_str() {
            "" => format!("  <{name}/>\n"),
            text => format!("  <{name}>{}</{name}>\n", escape(text)),
        },
    }
}

/// The description of what yt-dlp says about a video.
pub fn of(info: &Value) -> String {
    let set = |name: &str| info.field(name).filter(|value| js::truthy(value));
    let text = |name: &str| info.field(name).filter(|value| !value.is_null()).map(js::to_text).unwrap_or_default();
    let date = set("upload_date").map(js::to_text).unwrap_or_default();
    let date = match (date.get(..4), date.get(4..6), date.get(6..8)) {
        (Some(year), Some(month), Some(day)) => format!("{year}-{month}-{day}"),
        _ => "N/A".into(),
    };
    let playlist = set("playlist_title").map(js::to_text).unwrap_or_default();
    let plot = format!("{}\n{}\n{playlist}", text("uploader_url"), text("description"));
    let elements = [
        element("title", info.field("fulltitle")),
        element("episode", set("playlist_index")),
        element("premiered", Some(&date.into())),
        element("plot", Some(&plot.into())),
        element("director", set("artist").or(info.field("uploader"))),
    ];
    format!("<?xml version=\"1.0\"?>\n<episodedetails>\n{}</episodedetails>", elements.concat())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn describes_a_video() {
        let info = json!({
            "fulltitle": "A & <B>",
            "playlist_index": 2,
            "upload_date": "20240102",
            "uploader_url": "https://example.com/?a=1&b=2",
            "description": "One\r\ntwo \"three\"",
            "uploader": "",
        });
        assert_eq!(
            of(&info),
            "<?xml version=\"1.0\"?>\n<episodedetails>\n  <title>A &amp; &lt;B&gt;</title>\n  <episode>2</episode>\n  \
             <premiered>2024-01-02</premiered>\n  <plot>https://example.com/?a=1&amp;b=2\nOne&#13;\ntwo \"three\"\n\
             </plot>\n  <director/>\n</episodedetails>"
        );
        assert!(of(&json!({})).contains("<premiered>N/A</premiered>\n  <plot>\n\n</plot>"));
    }

    #[test]
    fn a_list_is_an_element_for_each() {
        assert_eq!(
            element("genre", Some(&json!(["A & B", null, "C"]))),
            "  <genre>A &amp; B</genre>\n  <genre>C</genre>\n"
        );
    }
}
