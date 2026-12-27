//! What a failed download says, and what kind of failure it was.

use crate::js;
use regex::Regex;
use std::sync::LazyLock;

const LONGEST: usize = 8 * 1024;
const LEFT_OUT: &str = "\n...[download error truncated]...\n";

/// Colours and other codes meant for a terminal.
static TERMINAL_CODES: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])").expect("the pattern is valid"));

/// yt-dlp solves a site's JavaScript challenges in a process of its own. When that is killed, by
/// the kernel for want of memory most often, the formats are missing though the video is fine.
static RUNTIME_KILLED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\[jsc\][^\n]*?Error running \S+ process \(returncode: -[0-9]+\)").expect("the pattern is valid")
});

/// Failures of a subscription's video that nobody has to hear of.
const SKIPPABLE_KINDS: [&str; 3] = ["join_only", "no_output", "no_downloadable_items"];
const SKIPPABLE: [&str; 10] = [
    "join this channel",
    "members-only",
    "member-only",
    "private video",
    "this video is unavailable",
    "video unavailable",
    "has been removed",
    "premieres in",
    "this live event will begin",
    "no output received for video download",
];
/// Those that will fail each time, whoever asks.
const UNPLAYABLE: [&str; 12] = [
    "video unavailable",
    "this video is unavailable",
    "this video is not available",
    "no longer available",
    "private video",
    "has been removed",
    "not made this video available in your country",
    "not available in your country",
    "join this channel",
    "members-only",
    "member-only",
    "sign in to confirm your age",
];
/// Those that will be there later.
const TRANSIENT: [&str; 2] = ["premieres in", "this live event will begin"];

pub fn without_codes(text: &str) -> String {
    TERMINAL_CODES.replace_all(text, "").into_owned()
}

/// An error at a length worth keeping: its start, and more of its end, where yt-dlp says what
/// went wrong.
pub fn shorten(text: &str) -> String {
    let length = text.chars().count();
    if length <= LONGEST {
        return js::trim(&without_codes(text)).to_string();
    }
    let kept = LONGEST - LEFT_OUT.len();
    let start: String = text.chars().take(kept / 4).collect();
    let end: String = text.chars().skip(length - (kept - kept / 4)).collect();
    js::trim(&without_codes(&format!("{start}{LEFT_OUT}{end}"))).to_string()
}

fn says(message: &str, texts: &[&str]) -> bool {
    let message = message.to_lowercase();
    texts.iter().any(|text| message.contains(text))
}

pub fn is_skippable(message: &str, kind: Option<&str>) -> bool {
    kind.is_some_and(|kind| SKIPPABLE_KINDS.contains(&kind)) || says(message, &SKIPPABLE)
}

pub fn is_unplayable(message: &str) -> bool {
    says(message, &UNPLAYABLE)
}

pub fn is_transient(message: &str) -> bool {
    says(message, &TRANSIENT)
}

/// The line that says the JavaScript runtime was killed, without what comes before the warning.
pub fn killed_runtime(message: &str) -> Option<&str> {
    let found = RUNTIME_KILLED.find(message)?;
    let start = message[..found.start()].rfind('\n').map_or(0, |at| at + 1);
    let end = message[found.start()..].find('\n').map_or(message.len(), |at| found.start() + at);
    let label = "WARNING:";
    let start = message[start..found.start()].rfind(label).map_or(start, |at| start + at + label.len());
    Some(js::trim(&message[start..end]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_error_keeps_its_start_and_more_of_its_end() {
        assert_eq!(shorten(" \x1b[0;31mERROR:\x1b[0m no \n"), "ERROR: no");
        let long = format!("start{}end", "x".repeat(20_000));
        let short = shorten(&long);
        assert_eq!(short.len(), LONGEST);
        assert!(short.starts_with("startx") && short.ends_with("xend") && short.contains(LEFT_OUT));
        assert_eq!(short.find(LEFT_OUT), Some((LONGEST - LEFT_OUT.len()) / 4));
    }

    #[test]
    fn a_killed_runtime_is_told_from_one_that_failed() {
        let line = "[youtube] [jsc] Error running deno process (returncode: -9): Killed";
        let message = format!("ERROR: a\nx WARNING: {line}\nERROR: b");
        assert_eq!(killed_runtime(&message), Some(line));
        assert_eq!(killed_runtime(&message.replace("-9", "1")), None);
    }

    #[test]
    fn what_a_subscription_skips() {
        assert!(is_skippable("ERROR: Private video. Sign in", None));
        assert!(is_skippable("", Some("join_only")) && !is_skippable("HTTP Error 403", Some("unknown_error")));
        assert!(is_transient("Premieres in 3 hours") && !is_transient("Private video"));
    }
}
