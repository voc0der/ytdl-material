//! What a listing tells of when its videos are from, against a subscription's date filter.

use super::filters;
use crate::js::{self, Fields};
use crate::library::source;
use chrono::{DateTime, Days, Months, NaiveDate, Utc};
use regex::Regex;
use serde_json::Value;
use std::collections::HashSet;
use std::sync::LazyLock;

const DAY: i64 = 24 * 60 * 60 * 1000;

static DATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:([0-9]{8})|(now|today|yesterday)(?:-([0-9]+)(day|week|month|year)s?)?)$")
        .expect("the pattern is valid")
});

/// The start of a day as yt-dlp's date options name one, in UTC. None for a form that it refuses.
fn day(text: &str, now: i64) -> Option<i64> {
    let found = DATE.captures(text)?;
    let date = if let Some(date) = found.get(1) {
        NaiveDate::parse_from_str(date.as_str(), "%Y%m%d").ok()?
    } else {
        let today = DateTime::<Utc>::from_timestamp_millis(now)?.date_naive();
        let start = if &found[2] == "yesterday" { today.pred_opt()? } else { today };
        let amount: u32 = found.get(3).map_or(Some(0), |digits| digits.as_str().parse().ok())?;
        // Months are those of the calendar, with the day held to the last there is.
        match found.get(4).map_or("day", |unit| unit.as_str()) {
            "week" => start.checked_sub_days(Days::new(u64::from(amount) * 7)),
            "month" => start.checked_sub_months(Months::new(amount)),
            "year" => start.checked_sub_months(Months::new(amount.checked_mul(12)?)),
            _ => start.checked_sub_days(Days::new(amount.into())),
        }?
    };
    Some(date.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis())
}

/// The value yt-dlp goes by for an option: the last one given, attached or not.
pub fn last_value<'a>(arguments: &'a [String], option: &str) -> Option<&'a str> {
    let mut value = None;
    let mut rest = arguments.iter();
    while let Some(argument) = rest.next() {
        if argument == option {
            value = rest.next().map(String::as_str).or(value);
        } else if let Some(attached) = argument.strip_prefix(option).and_then(|rest| rest.strip_prefix('=')) {
            value = Some(attached);
        }
    }
    value
}

/// When what a check lets through begins, if its arguments say so.
fn lower_bound(arguments: &[String], now: i64) -> Option<i64> {
    // yt-dlp puts this one over the other.
    day(last_value(arguments, "--date").or_else(|| last_value(arguments, "--dateafter"))?, now)
}

/// How old a video has to be by its listing to be passed over without being asked about. The
/// listing says "3 weeks ago" and not a date, which takes a margin that grows with the time.
pub fn threshold(arguments: &[String], now: i64) -> Option<i64> {
    let bound = lower_bound(arguments, now)?;
    Some(bound - (3 * DAY).max((now - bound).max(0) / 10))
}

/// A video of a listing as a line of an archive, in yt-dlp's own form.
pub fn archive_line(entry: &Value) -> Option<String> {
    let extractor = entry.filled("ie_key").or(entry.filled("extractor_key")).map(js::trim)?.to_lowercase();
    let id = entry.field("id").filter(|id| !id.is_null()).map(js::to_text)?;
    let id = js::trim(&id);
    (!extractor.is_empty() && !id.is_empty()).then(|| format!("{extractor} {id}"))
}

/// What tells a video of a listing from the others.
pub fn key(entry: &Value) -> Option<String> {
    let line = archive_line(entry)?;
    line.split_once(' ').and_then(|(extractor, id)| source::key(extractor, id))
}

/// Lines for those that match, each once.
fn lines<'a>(entries: &'a [Value], matches: impl Fn(&Value) -> bool + 'a) -> Vec<String> {
    let mut seen = HashSet::new();
    let lines = entries.iter().filter(|entry| matches(entry)).filter_map(archive_line);
    lines.filter(|line| seen.insert(line.clone())).collect()
}

/// Lines for the videos from before a time. One without a date is not known to be.
pub fn older(entries: &[Value], threshold: i64) -> Vec<String> {
    let from = |entry: &Value| {
        let stamp = js::numeric(entry.field("timestamp")).map(|seconds| (seconds * 1000.0) as i64);
        stamp.or_else(|| entry.text("upload_date").and_then(|date| day(date, 0)))
    };
    lines(entries, |entry| from(entry).is_some_and(|time| time < threshold))
}

/// Lines for the videos whose titles a subscription turns away. One listed without a title goes
/// on to the check, which reads its title itself.
pub fn turned_away(entries: &[Value], subscription: &Value) -> Vec<String> {
    lines(entries, |entry| entry.text("title").is_some_and(|title| !filters::takes_title(Some(title), subscription)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn utc(year: i32, month: u32, day: u32) -> i64 {
        NaiveDate::from_ymd_opt(year, month, day).unwrap().and_hms_opt(0, 0, 0).unwrap().and_utc().timestamp_millis()
    }

    #[test]
    fn a_date_filter_is_read_as_yt_dlp_does() {
        let now = utc(2026, 3, 31) + DAY / 2;
        let bound = |text: &str| lower_bound(&text.split(' ').map(String::from).collect::<Vec<_>>(), now);
        for (arguments, expected) in [
            ("--dateafter now-1week", Some(utc(2026, 3, 24))),
            ("--dateafter now-3days", Some(utc(2026, 3, 28))),
            ("--dateafter today", Some(utc(2026, 3, 31))),
            ("--dateafter yesterday", Some(utc(2026, 3, 30))),
            ("--dateafter now-1month", Some(utc(2026, 2, 28))),
            ("--dateafter now-1year", Some(utc(2025, 3, 31))),
            ("--dateafter=20260101", Some(utc(2026, 1, 1))),
            ("--dateafter 20250101 --dateafter 20260101", Some(utc(2026, 1, 1))),
            ("--date 20240505 --dateafter 20260101", Some(utc(2024, 5, 5))),
            ("--datebefore 20260101", None),
            ("--dateafter tuesday", None),
            ("--dateafter 20261301", None),
            ("--dateafter now-99999999999days", None),
            ("--dateafter now-4000000000days", None),
            ("--dateafter now-999999999years", None),
            ("", None),
        ] {
            assert_eq!(bound(arguments), expected, "{arguments}");
        }
    }

    #[test]
    fn the_margin_grows_with_the_time() {
        let arguments = |days: i64| ["--dateafter".to_string(), format!("now-{days}days")];
        let now = utc(2026, 9, 26);
        assert_eq!(threshold(&arguments(7), now), Some(now - 10 * DAY));
        assert_eq!(threshold(&arguments(365), now), Some(now - 365 * DAY - 365 * DAY / 10));
    }

    #[test]
    fn a_listing_is_dated_by_what_it_has() {
        let seconds = |time: i64| time / 1000;
        let entries = [
            json!({"ie_key": "Youtube", "id": "by-timestamp", "timestamp": seconds(utc(2025, 12, 1))}),
            json!({"ie_key": "Youtube", "id": "by-upload-date", "timestamp": null, "upload_date": "20251201"}),
            json!({"ie_key": "Youtube", "id": "recent", "timestamp": seconds(utc(2026, 1, 2))}),
            json!({"ie_key": "Youtube", "id": "undated", "timestamp": null, "upload_date": null}),
            json!({"id": "no-extractor", "timestamp": 0}),
            json!({"extractor_key": "Youtube", "id": "by-timestamp", "timestamp": 0}),
        ];
        assert_eq!(older(&entries, utc(2026, 1, 1)), ["youtube by-timestamp", "youtube by-upload-date"]);
    }

    #[test]
    fn only_a_title_that_is_known_rules_a_video_out() {
        let entries = [
            json!({"ie_key": "Youtube", "id": "talk", "title": "Weekly talk"}),
            json!({"ie_key": "Youtube", "id": "roundup", "title": "Weekly roundup"}),
            json!({"ie_key": "Youtube", "id": "untitled"}),
            json!({"id": "no-extractor", "title": "Weekly roundup"}),
        ];
        assert_eq!(turned_away(&entries, &json!({"title_include": "talk"})), ["youtube roundup"]);
    }
}
