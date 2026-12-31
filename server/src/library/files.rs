//! The records of the library's files.

use super::{owned, scoped, source};
use crate::app::App;
use crate::db::{Filter, Sort, Test};
use crate::error::Result;
use crate::js::{self, Fields};
use crate::media::paths;
use crate::media::sidecar;
use regex::Regex;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

/// The most files a page of the list may hold.
const LARGEST_PAGE: usize = 250;

pub async fn get(app: &App, uid: &str, owner: Option<&str>) -> Result<Option<Value>> {
    app.db.get("files", &owned(app, Filter::by("uid", uid), owner)).await
}

/// A file a request names, which it may also say is of a subscription.
pub async fn requested(
    app: &App,
    uid: Option<&str>,
    owner: Option<&str>,
    subscription: Option<&str>,
) -> Result<Option<Value>> {
    let Some(uid) = uid.filter(|uid| !uid.is_empty()) else { return Ok(None) };
    let mut filter = owned(app, Filter::by("uid", uid), owner);
    if let Some(subscription) = subscription.filter(|subscription| !subscription.is_empty()) {
        filter = filter.and("sub_id", subscription);
    }
    app.db.get("files", &filter).await
}

/// The files of a list of uids, in its order, leaving out those that are not there.
pub async fn by_uids(app: &App, uids: &[Value], owner: Option<&str>) -> Result<Vec<Value>> {
    let mut seen = HashSet::new();
    let distinct: Vec<Value> =
        uids.iter().filter_map(Value::as_str).filter(|uid| seen.insert(*uid)).map(Value::from).collect();
    if distinct.is_empty() {
        return Ok(Vec::new());
    }
    let files = app.db.find("files", &owned(app, Filter::all().any_of("uid", distinct), owner)).await?;
    let by_uid: HashMap<&str, &Value> = files.iter().filter_map(|file| Some((file.text("uid")?, file))).collect();
    Ok(uids.iter().filter_map(|uid| by_uid.get(uid.as_str()?).map(|file| (*file).clone())).collect())
}

/// What a list of files is asked for.
#[derive(Default)]
pub struct Listing {
    pub sort: Option<Sort>,
    pub range: Option<(usize, usize)>,
    pub search: Option<String>,
    pub kind: Option<String>,
    pub favorites: bool,
    pub watch_later: bool,
    pub subscription: Option<String>,
    pub categories: Vec<String>,
}

/// An order as a request gives it.
pub fn sort_from(value: &Value) -> Option<Sort> {
    let by = value.filled("by")?;
    let descending = js::to_number(&value.value("order")) == -1.0;
    Some(Sort { by: by.into(), descending })
}

/// A page as a request gives it: where it starts and where it ends.
pub fn range_from(value: &Value) -> Option<(usize, usize)> {
    let [start, end] = value.as_array()?.as_slice() else { return None };
    let whole = |value: &Value| {
        let number = js::to_number(value);
        // Capped far beyond any library, so that adding to it cannot overflow.
        if number.is_finite() { Some(number.clamp(0.0, 1e12) as usize) } else { None }
    };
    let start = whole(start).unwrap_or(0);
    Some((start, whole(end).unwrap_or(start).clamp(start, start + LARGEST_PAGE)))
}

/// Limits a filter to one kind of file, when a request names one.
pub fn of_kind(filter: Filter, kind: Option<&str>) -> Filter {
    match kind {
        Some("audio_only") => filter.and("isAudio", true),
        Some("video_only") => filter.and("isAudio", false),
        _ => filter,
    }
}

/// Files whose title contains the text as it is written.
pub fn titled(filter: Filter, text: &str) -> Filter {
    filter.when("title", Test::Matches(regex::escape(text)))
}

/// Each word and its beginnings from three letters on, for a search that finds whole words only.
fn beginnings(text: &str) -> String {
    let length = |text: &str| text.encode_utf16().count();
    if length(text) <= 3 {
        return text.into();
    }
    let of_a_word = |word: &str| -> Vec<String> {
        match length(word) {
            0..=3 => vec![word.into()],
            all => (3..=all).map(|end| js::slice_to(word, end).to_string()).collect(),
        }
    };
    text.split(' ').flat_map(of_a_word).collect::<Vec<_>>().join(" ")
}

/// Any of the words in a text, for MongoDB. Its index has what stands between spaces and
/// punctuation, which is often more than a word in Korean and in scripts without spaces, such as
/// Chinese and Thai. A search with any of those looks through the titles and uploaders instead.
fn any_word(text: &str) -> Test {
    static UNSPACED: LazyLock<Regex> = LazyLock::new(|| {
        // The full stops of the second group are of their script too, but are no words.
        let pattern = r"(?x) [\p{Han}\p{Hiragana}\p{Katakana}\p{Hangul}]
            | [\p{Thai}\p{Lao}\p{Khmer}\p{Myanmar}\p{Tibetan}\p{Yi}&&\w]";
        Regex::new(pattern).expect("a pattern")
    });
    if !UNSPACED.is_match(text) {
        return Test::Words(beginnings(text));
    }
    // A dash between two words is in many titles.
    let words = text.split_whitespace().filter(|word| UNSPACED.is_match(word) || word.contains(char::is_alphanumeric));
    Test::Within(words.map(regex::escape).collect::<Vec<_>>().join("|"))
}

/// A page of the caller's files, and how many there are in all.
pub async fn list(app: &App, listing: &Listing, owner: Option<&str>) -> Result<(Vec<Value>, usize)> {
    let mut filter = scoped(app, Filter::all(), owner);
    let search = listing.search.as_deref().map(js::trim).filter(|text| !text.is_empty());
    if let Some(text) = search {
        filter = if app.db.finds_words() { filter.when("title", any_word(text)) } else { titled(filter, text) };
    }
    if listing.favorites {
        filter = filter.and("favorite", true);
    }
    if listing.watch_later {
        filter = filter.and("watch_later", true);
    }
    if !listing.categories.is_empty() {
        filter = filter.any_of("category.uid", listing.categories.iter().map(String::as_str));
    }
    if let Some(subscription) = listing.subscription.as_deref().filter(|subscription| !subscription.is_empty()) {
        filter = filter.and("sub_id", subscription);
    }
    filter = of_kind(filter, listing.kind.as_deref());
    let files = app.db.page("files", &filter, listing.sort.as_ref(), listing.range).await?;
    Ok((files, app.db.count("files", &filter).await?))
}

/// Changes a file, if there is one and it is the owner's. Says whether there was.
pub async fn update(app: &App, uid: &str, changes: Value, owner: Option<&str>) -> Result<bool> {
    let filter = owned(app, Filter::by("uid", uid), owner);
    if uid.is_empty() || app.db.get("files", &filter).await?.is_none() {
        return Ok(false);
    }
    app.db.update("files", &filter, changes).await?;
    Ok(true)
}

/// Adds whether a chat was saved beside a stream's recording.
pub fn with_chat(mut file: Value) -> Value {
    if file.text("url").is_some_and(|url| url.contains("twitch.tv")) {
        let chat = file.filled("path").map(sidecar::chat_path);
        file["chat_exists"] = chat.is_some_and(|chat| std::path::Path::new(&chat).exists()).into();
    }
    file
}

pub fn with_chapters(app: &App, files: Vec<Value>) -> Vec<Value> {
    // Each reads a file from disk, which a long list should not hold others up with.
    tokio::task::block_in_place(|| files.into_iter().map(|file| sidecar::with_chapters(app.config, file)).collect())
}

/// The picture a caller may see for a file. It is found by the file, never by a path from the
/// request, and the record's word for where it is still has to lead into the caller's media.
pub async fn thumbnail(app: &App, uid: &str, owner: Option<&str>) -> Result<Option<String>> {
    let Some(file) = get(app, uid, owner).await? else { return Ok(None) };
    let stored = file.filled("thumbnailPath").map(String::from);
    let path = stored.or_else(|| file.filled("path").and_then(sidecar::thumbnail)).map(|path| paths::comparable(&path));
    Ok(path.filter(|path| {
        [".jpg", ".jpeg", ".png", ".webp"].contains(&paths::extension(path).to_lowercase().as_str())
            && paths::is_inside(app.config, path, owner)
    }))
}

/// The id a file has where it came from.
pub fn source_id(file: &Value) -> Option<String> {
    if file.is_truthy("source_id") {
        return Some(js::to_text(&file.value("source_id")));
    }
    let kind = crate::media::Kind::of(file.is_truthy("isAudio"));
    source::Source::of_url(file.text("url").unwrap_or(""), kind).map(|source| source.id)
}

/// How long a file runs, in seconds. Records from long ago hold it as text, such as 1:02:03.
pub fn seconds(file: &Value) -> f64 {
    match file.field("duration") {
        Some(Value::String(text)) => text.split(':').fold(0.0, |total, part| total * 60.0 + js::parse_int(part)),
        value => js::finite(value).unwrap_or(0.0),
    }
}

pub fn total_seconds(files: &[Value]) -> Value {
    js::number(files.iter().map(seconds).sum())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_word_is_found_by_its_beginning() {
        assert_eq!(beginnings("cat"), "cat");
        assert_eq!(beginnings("a songs"), "a son song songs");
        assert_eq!(beginnings("été été2"), "été été été2");
    }

    #[test]
    fn a_word_is_looked_for_in_the_text_where_none_are_apart() {
        let within = |text: &str| match any_word(text) {
            Test::Within(pattern) => Some(pattern),
            _ => None,
        };
        for (text, pattern) in [
            ("明天", "明天"),
            ("ニュース (1)", r"ニュース|\(1\)"),
            ("ｶﾅ - 날씨", "ｶﾅ|날씨"),
            ("BTS\u{3000}⺀", "BTS|⺀"),
            ("อากาศ ວັນ", "อากาศ|ວັນ"),
            ("ភាសា ។ မိုး ။", "ភាសា|မိုး"),
            ("བོད་ཡིག ། ꁱꂷ", "བོད་ཡིག|ꁱꂷ"),
        ] {
            assert_eq!(within(text).as_deref(), Some(pattern));
        }
        assert!(["cats - dogs", "été", "погода", "मौसम", "ሁኔታ", "។"].iter().all(|text| within(text).is_none()));
    }

    #[test]
    fn a_page_is_never_larger_than_allowed() {
        for (range, expected) in [
            (json!([0, 20]), Some((0, 20))),
            (json!(["5", 1000]), Some((5, 255))),
            (json!([10, 2]), Some((10, 10))),
            (json!([-3, null]), Some((0, 0))),
            (json!([1e300, 1e300]), Some((1_000_000_000_000, 1_000_000_000_000))),
            (json!([1]), None),
            (json!(null), None),
        ] {
            assert_eq!(range_from(&range), expected, "{range}");
        }
    }

    #[test]
    fn reads_old_durations() {
        let total: f64 = [json!("1:02:03"), json!(5.5), json!(null), json!("20")]
            .into_iter()
            .map(|duration| seconds(&json!({"duration": duration})))
            .sum();
        assert_eq!(total, 3723.0 + 25.5);
    }
}
