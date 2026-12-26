//! Which of the videos a source lists a subscription is to have.
//!
//! What yt-dlp would do with a video's full metadata is done here with what a listing says of it,
//! as fetching the rest of thousands of videos to pass over most takes hours.

use crate::downloads::args;
use crate::js::{self, Fields};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

/// A title as it is read by eye, without case and runs of spaces.
fn plain(title: Option<&str>) -> String {
    title.unwrap_or("").split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// Whether a title has the text a subscription asks for, if it asks for any, and not the text it
/// leaves out. A missing title has neither.
///
/// A video that is turned away is not put on the list of what was downloaded, so a filter that is
/// changed later applies to it at the next check.
pub fn takes_title(title: Option<&str>, subscription: &Value) -> bool {
    let (include, exclude) = (plain(subscription.text("title_include")), plain(subscription.text("title_exclude")));
    let title = plain(title);
    title.contains(&include) && (exclude.is_empty() || !title.contains(&exclude))
}

/// Who may watch a video, when the source says so.
fn availability(entry: &Value) -> Option<String> {
    let stated = entry.field("availability").filter(|value| !value.is_null()).map(js::to_text);
    let stated = stated.map(|text| unquoted(&text)).filter(|text| !text.is_empty());
    // A listing of this site says so of those that are kept from somebody, and nothing of others.
    stated.or_else(|| (entry.text("_type") == Some("url") && is_of_youtube(entry)).then(|| "public".into()))
}

fn is_of_youtube(entry: &Value) -> bool {
    let names = ["extractor", "extractor_key", "ie_key", "webpage_url", "url"];
    let names = names.iter().filter_map(|name| entry.text(name)).map(str::to_lowercase);
    names.into_iter().any(|name| name.contains("youtube") || name.contains("youtu.be"))
}

fn unquoted(text: &str) -> String {
    let quote = |char: char| char == '"' || char == '\'';
    let text = js::trim(text);
    let text = text.strip_prefix(quote).unwrap_or(text);
    js::trim(text.strip_suffix(quote).unwrap_or(text)).to_lowercase()
}

/// Whether only the paying members of a channel can watch a video. One whose source says nothing
/// of that is judged by its wording, and never by its description: channels with memberships end
/// every one with "Join this channel to get access to perks".
pub fn is_for_members(entry: &Value) -> bool {
    if let Some(availability) = availability(entry) {
        return availability == "subscriber_only";
    }
    let said = ["title", "reason", "message"].map(|name| entry.text(name).unwrap_or("").to_lowercase()).join(" ");
    let wordings = [
        "join this channel",
        "members-only",
        "member-only",
        "member exclusive",
        "member, supporter",
        "patron-exclusive",
    ];
    wordings.iter().any(|wording| said.contains(wording))
}

static CONDITION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^availability\s*(!=|==?)\??\s*(.+)$").expect("the pattern is valid"));

/// The parts of a filter as yt-dlp takes one: all of them have to hold.
fn conditions(filter: &str) -> impl Iterator<Item = &str> {
    filter.split('&').map(js::trim).filter(|condition| !condition.is_empty())
}

/// What a condition asks of who may watch a video: whether that is to be so, and who.
fn of_availability(condition: &str) -> Option<(bool, String)> {
    let found = CONDITION.captures(condition)?;
    let wanted = unquoted(&found[2]);
    (!wanted.is_empty()).then(|| (&found[1] != "!=", wanted))
}

/// Whether a filter holds, as far as a listing can tell.
fn holds(entry: &Value, filter: &str) -> Option<bool> {
    let actual = availability(entry);
    let mut results = conditions(filter).map(|condition| {
        let (is_wanted, wanted) = of_availability(condition)?;
        Some((*actual.as_ref()? == wanted) == is_wanted)
    });
    let (mut all_known, mut any) = (true, false);
    let failed = results.any(|result| {
        any = true;
        all_known &= result.is_some();
        result == Some(false)
    });
    if failed { Some(false) } else { (any && all_known).then_some(true) }
}

/// The filters among a check's arguments that ask who may watch a video, which a listing mostly
/// does not say in the way yt-dlp would need.
pub struct Availability(Vec<String>);

const FILTERS: [&str; 2] = ["--match-filter", "--match-filters"];
const BREAKING: [&str; 2] = ["--break-match-filter", "--break-match-filters"];

impl Availability {
    /// Takes them out of the arguments.
    pub fn take(arguments: Vec<String>) -> (Self, Vec<String>) {
        let mut filters = Vec::new();
        let mut kept = Vec::new();
        let mut rest = arguments.into_iter();
        while let Some(argument) = rest.next() {
            if ["--no-match-filter", "--no-match-filters"].contains(&argument.as_str()) {
                filters.clear();
            }
            let (option, attached) = match argument.split_once('=') {
                Some((option, value)) => (option, Some(value.to_string())),
                None => (argument.as_str(), None),
            };
            let is_filter = FILTERS.contains(&option);
            if !is_filter && !BREAKING.contains(&option) {
                kept.push(argument);
                continue;
            }
            let separate = if attached.is_none() { rest.next() } else { None };
            let filter = attached.as_deref().or(separate.as_deref()).map_or("", js::trim).to_string();
            if is_filter && !["", "-"].contains(&filter.as_str()) {
                filters.push(filter.clone());
            }
            if !conditions(&filter).any(|condition| of_availability(condition).is_some()) {
                kept.push(argument);
                kept.extend(separate);
            }
        }
        (Self(filters), kept)
    }

    /// One of several filters is enough, and one that cannot be told lets a video through.
    pub fn takes(&self, entry: &Value) -> bool {
        let results: Vec<_> = self.0.iter().map(|filter| holds(entry, filter)).collect();
        results.contains(&Some(true)) || !results.contains(&Some(false))
    }
}

/// Options that decide already where a check stops, or which videos it goes through in what
/// order. A subscription with one is checked as it was set up.
pub fn decides_extent(arguments: &[String]) -> bool {
    let options = [
        "--break-on-existing",
        "--break-on-reject",
        "--break-match-filter",
        "--break-match-filters",
        "--max-downloads",
        "--playlist-items",
        "--playlist-start",
        "--playlist-end",
        "--playlist-reverse",
        "--playlist-random",
    ];
    // The short one can have its value joined on, as -I1:10.
    options.iter().any(|option| args::has(arguments, option)) || arguments.iter().any(|text| text.starts_with("-I"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_title_goes_by_what_it_contains() {
        let filtered = json!({"title_include": " Weekly  Talk ", "title_exclude": "TRAILER"});
        for (title, expected) in [
            (Some("The weekly talk, part 3"), true),
            (Some("Weekly\ttalk"), true),
            (Some("Weekly roundup"), false),
            (Some("Weekly Talk: the trailer"), false),
            (None, false),
        ] {
            assert_eq!(takes_title(title, &filtered), expected, "{title:?}");
        }
        assert!(takes_title(None, &json!({"title_exclude": "trailer"})));
        for blank in [json!({}), json!({"title_include": "", "title_exclude": "   "}), json!({"title_include": 42})] {
            assert!(takes_title(Some("Anything"), &blank));
        }
    }

    #[test]
    fn members_only_goes_by_what_the_source_says_first() {
        assert!(is_for_members(&json!({"title": "A", "availability": "subscriber_only"})));
        assert!(is_for_members(&json!({"title": "[Members-only] A"})));
        assert!(!is_for_members(&json!({"title": "Members-only", "availability": "public"})));
        let listed = json!({"_type": "url", "ie_key": "Youtube", "title": "Join this channel", "availability": null});
        assert!(!is_for_members(&listed));
        assert!(!is_for_members(&json!({"title": "A", "description": "Join this channel to get access to perks"})));
    }

    #[test]
    fn filters_by_who_may_watch_are_taken_out_and_kept_to() {
        let take = |text: &str| Availability::take(text.split(",,").map(String::from).collect());
        let (filters, left) = take("--match-filters,,availability=public,,-x,,--break-match-filters,,availability!=a");
        assert_eq!(left, ["-x"]);
        let listed =
            |availability: Value| json!({"_type": "url", "ie_key": "Youtube", "id": "a", "availability": availability});
        assert!(filters.takes(&listed(Value::Null)) && !filters.takes(&listed("private".into())));
        // From elsewhere, so nobody knows.
        assert!(filters.takes(&json!({"extractor": "generic", "id": "a"})));

        let text = "--match-filter=duration>60,,--no-match-filters,,--match-filter=availability=public,,\
                    --match-filter=title~=talk";
        let (filters, left) = take(text);
        assert_eq!(left, ["--match-filter=duration>60", "--no-match-filters", "--match-filter=title~=talk"]);
        assert_eq!(filters.0, ["availability=public", "title~=talk"]);
        assert!(!filters.takes(&listed("private".into())));

        let both = |filter: &str, entry: Value| holds(&entry, filter);
        assert_eq!(both("availability != 'private' & duration > 60", listed("private".into())), Some(false));
        assert_eq!(both("availability != private & duration > 60", listed(Value::Null)), None);
        assert_eq!(both("availability == public", listed(Value::Null)), Some(true));
        assert_eq!(both("", listed(Value::Null)), None);
    }

    #[test]
    fn what_says_how_far_a_check_goes_is_left_alone() {
        let decides = |text: &str| decides_extent(&text.split(' ').map(String::from).collect::<Vec<_>>());
        assert!(decides("-I1:10") && decides("--playlist-end=5") && decides("-x --max-downloads 3"));
        assert!(!decides("--dateafter now-1week"));
    }
}
