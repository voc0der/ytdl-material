//! What yt-dlp is run with to list what a subscription is of.

use crate::config::Config;
use crate::downloads::{args, choices};
use crate::js::{self, Fields};
use crate::ytdlp::YT_DLP;
use serde_json::{Value, json};

/// What a listing is asked for of each video when only its date and title count.
const DATED_ENTRY: &str = "%(.{ie_key,extractor_key,id,title,timestamp,upload_date})j";

/// The downloader for listings, which no download's options have a say in.
pub fn fork(config: &Config) -> String {
    choices::fork(config, &json!({}))
}

/// Adds the arguments of the settings, and then those of the subscription. Every check replays
/// what it is stored with, which can be from before arguments were checked as they came in.
fn with_own(config: &Config, subscription: &Value, arguments: Vec<String>) -> Vec<String> {
    let arguments = args::inject(&arguments, &args::parse(&config.text("ytdl_custom_args")));
    let own = args::permitted(subscription.text("custom_args"), "subscription");
    args::inject(&arguments, &args::parse(own.unwrap_or("")))
}

fn with_access(config: &Config, fork: &str, arguments: Vec<String>) -> Vec<String> {
    let mut arguments = args::with_impersonation(config, fork, arguments);
    arguments.extend(args::configured_cookies(config));
    arguments
}

fn list(arguments: &[&str]) -> Vec<String> {
    arguments.iter().map(|argument| argument.to_string()).collect()
}

/// For the record of the channel or playlist itself. Asked for none of its videos, yt-dlp stops
/// at the first page, which has the name, the channel's id and the picture.
pub fn of_source(config: &Config, subscription: &Value) -> Vec<String> {
    let arguments = with_own(config, subscription, list(&["--dump-single-json", "--flat-playlist"]));
    let arguments = args::inject(&arguments, &list(&["--playlist-items", "0"]));
    with_access(config, &fork(config), arguments)
}

/// For the videos of a channel's playlists. Downloaded or not, each is listed, so that every
/// playlist is whole and in order.
pub fn of_playlists(config: &Config, subscription: &Value) -> Vec<String> {
    let mut arguments = with_own(config, subscription, Vec::new());
    arguments.extend(list(&["--flat-playlist", "--no-download-archive"]));
    with_access(config, &fork(config), arguments)
}

/// For a listing with the dates it shows, which are such as "3 weeks ago".
pub fn of_dated_listing(config: &Config, subscription: &Value) -> Vec<String> {
    let mut arguments = with_own(config, subscription, Vec::new());
    arguments.extend(list(&["--flat-playlist", "--print", DATED_ENTRY]));
    with_access(config, YT_DLP, with_approximate_dates(arguments))
}

/// A later --extractor-args for an extractor replaces an earlier one, so what is added goes into
/// the one the user set.
pub fn with_approximate_dates(arguments: Vec<String>) -> Vec<String> {
    const OPTION: &str = "--extractor-args";
    let own = |value: &str| {
        let is_own = value.get(..11).is_some_and(|name| name.eq_ignore_ascii_case("youtubetab:"));
        is_own.then(|| value[11..].to_string())
    };
    let mut kept = Vec::new();
    let mut set = String::new();
    let mut rest = arguments.into_iter().peekable();
    while let Some(argument) = rest.next() {
        let attached = argument.strip_prefix(OPTION).and_then(|value| value.strip_prefix('=')).and_then(own);
        let separate = rest.peek().filter(|_| argument == OPTION).and_then(|value| own(value));
        if separate.is_some() {
            rest.next();
        }
        match attached.or(separate) {
            Some(value) => set = value,
            None => kept.push(argument),
        }
    }
    let set = if set.is_empty() { set } else { format!("{set};") };
    kept.extend([OPTION.into(), format!("youtubetab:{set}approximate_date")]);
    kept
}

/// The arguments of a check. They are those of a download, less what only a download needs, so
/// that a filter among them passes over the same videos.
pub fn of_check(config: &Config, subscription: &Value, folder: &str, archive: Option<&str>) -> Vec<String> {
    let configured = Some(config.text("ytdl_default_file_output")).filter(|output| !output.is_empty());
    let output = args::output_within(subscription.text("custom_output"), folder).map(String::from);
    let output = output.or(configured).unwrap_or_else(|| "%(title)s".into());
    let height = subscription.field("maxQuality").filter(|height| js::truthy(height)).map(js::to_text);
    let height = height.filter(|height| height != "best");
    let quality = match height {
        _ if subscription.text("type") == Some("audio") => list(&["-f", "bestaudio", "-x", "--audio-format", "mp3"]),
        None => list(&["-f", "bestvideo[ext=mp4]+bestaudio[ext=m4a]/mp4"]),
        Some(height) => {
            let format = format!("bestvideo[height<={height}]+bestaudio/best[height<={height}]");
            vec!["-f".into(), format, "--merge-output-format".into(), "mp4".into()]
        }
    };
    let mut arguments = vec!["-o".into(), format!("{folder}/{output}.%(ext)s"), "-ciw".into()];
    arguments.extend(quality);
    arguments.extend(archive.into_iter().flat_map(|path| ["--download-archive".into(), path.into()]));
    let mut arguments = with_own(config, subscription, arguments);
    let fork = fork(config);
    args::with_safe_names(config, &fork, &mut arguments);
    if let Some(date) = subscription.field("timerange").filter(|date| js::truthy(date)) {
        arguments.extend(["--dateafter".into(), js::to_text(date)]);
    }
    arguments.extend(args::configured_cookies(config));
    arguments.extend(args::rate_limit(config, &arguments));
    let arguments = args::with_impersonation(config, &fork, arguments);

    // A listing mostly has no dates, so each video is looked into for a filter by date. What it
    // then says of its file is right only with what chooses the format and the name.
    let is_dated = ["--date", "--dateafter", "--datebefore"].iter().any(|option| args::has(&arguments, option));
    let mut arguments = for_listing(arguments, is_dated);
    if !is_dated {
        arguments.push("--flat-playlist".into());
    }
    arguments.push("--dump-json".into());
    arguments
}

/// Takes out what writes something, and what shapes the file as well when that does not matter.
fn for_listing(arguments: Vec<String>, with_shape: bool) -> Vec<String> {
    let writes = [
        "--dump-json",
        "--print-json",
        "--write-info-json",
        "--write-thumbnail",
        "--write-all-thumbnails",
        "--write-description",
        "--write-comments",
        "--write-annotations",
        "--write-subs",
        "--write-auto-subs",
        "--all-subs",
        "--embed-subs",
        "--embed-thumbnail",
        "--add-metadata",
        "--xattrs",
        "--no-clean-info-json",
    ];
    let mut kept = Vec::new();
    let mut rest = arguments.into_iter();
    while let Some(argument) = rest.next() {
        if argument.is_empty() {
            continue;
        }
        let shapes = match argument.as_str() {
            "-o" | "-f" | "-S" | "--audio-format" | "--audio-quality" | "--merge-output-format" => Some(1),
            "--replace-in-metadata" => Some(3),
            "-x" | "--windows-filenames" | "--restrict-filenames" => Some(0),
            _ => None,
        };
        // A value can read like one of the options here. Without it, what it belongs to would take
        // the next argument instead.
        let count = shapes.unwrap_or_else(|| args::values_after(&argument));
        let values: Vec<String> = rest.by_ref().take(count).collect();
        if !writes.contains(&argument.as_str()) && (with_shape || shapes.is_none()) {
            kept.push(argument);
            kept.extend(values);
        }
    }
    kept
}

#[cfg(test)]
mod tests {
    use super::*;

    fn split(text: &str) -> Vec<String> {
        text.split(' ').map(String::from).collect()
    }

    #[test]
    fn approximate_dates_go_into_what_is_set_already() {
        let with = |text: &str| with_approximate_dates(split(text)).join(" ");
        assert_eq!(with("-x"), "-x --extractor-args youtubetab:approximate_date");
        let own = "--extractor-args youtube:a=b --extractor-args YoutubeTab:skip=webpage -x";
        let expected = "--extractor-args youtube:a=b -x --extractor-args youtubetab:skip=webpage;approximate_date";
        assert_eq!(with(own), expected);
        assert_eq!(with("--extractor-args=youtubetab:a"), "--extractor-args youtubetab:a;approximate_date");
    }

    #[test]
    fn a_listing_keeps_what_shapes_the_file_only_for_dates() {
        let arguments =
            split("-o a -ciw -f b -x --write-subs --replace-in-metadata a b c --dateafter today --add-metadata");
        assert_eq!(for_listing(arguments.clone(), false).join(" "), "-ciw --dateafter today");
        let with_shape = "-o a -ciw -f b -x --replace-in-metadata a b c --dateafter today";
        assert_eq!(for_listing(arguments, true).join(" "), with_shape);
        let misread = "--match-title -o --dateafter today";
        assert_eq!(for_listing(split(misread), false).join(" "), misread);
    }
}
