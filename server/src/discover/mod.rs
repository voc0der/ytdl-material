//! Finds videos to stream or download, a page at a time.
//!
//! `popular` is the YouTube Data API's chart when there is a key for it, and YouTube's chart of
//! music videos otherwise, the one ranking that is left to be read without a key. `recommended`
//! is the home page of the account whose cookies the server has. `search` finds channels among
//! the videos, `channel` lists the uploads of one, and `live` is what is streaming now, for the
//! Live page, which has a setting of its own.
//!
//! The channels that the account with the cookies is subscribed to are read here as well, for the
//! Subscriptions page.
//!
//! All but the API is listed by yt-dlp, without looking into each video. Pages are kept for a
//! while. Which of the videos somebody has already is looked up every time.

mod items;

use crate::app::App;
use crate::config::Config;
use crate::db::{Filter, Sort};
use crate::downloads::list_flat;
use crate::error::{Error, Result};
use crate::http::{client, decode_component, encode_component};
use crate::js::{self, Fields};
use crate::library::{scoped, source};
use crate::media::Kind;
use crate::{log, ytdlp};
use futures_util::FutureExt;
use futures_util::future::{BoxFuture, Shared};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;
use url::Url;

const PAGE: usize = 24;
/// yt-dlp reads a listing from its start each time, so this is as far as it goes.
const LAST_OFFSET: usize = 480;
const LONGEST_QUERY: usize = 200;
const MOST_PAGES: usize = 200;
const PAGE_LIFETIME_MS: i64 = 10 * 60 * 1000;
/// Who is live, and how many watch, is out of date sooner. So are the channels of an account, as
/// somebody may come here right after subscribing to one.
const SHORT_LIFETIME_MS: i64 = 2 * 60 * 1000;

const CHART: &str = "https://www.youtube.com/playlist?list=PL4fGSI1pDJn5kI81J1fYWK5eZRl1zJ5kM";
const RECOMMENDED: &str = ":ytrec";
const SUBSCRIBED: &str = "https://www.youtube.com/feed/channels";
/// A search for nothing in particular among what is live, by how many watch. yt-dlp finds nothing
/// on the page YouTube has for that.
const LIVE: &str = "https://www.youtube.com/results?search_query=+&sp=CAMSAkAB";
const API: &str = "https://www.googleapis.com/youtube/v3/videos";
const API_LIMIT: Duration = Duration::from_secs(30);
const LARGEST_API_ANSWER: usize = 4 * 1024 * 1024;

#[derive(Clone, PartialEq, Eq, Hash)]
enum Feed {
    Popular,
    Recommended,
    /// What to look for.
    Search(String),
    /// The address of its uploads.
    Channel(String),
    Live,
    /// The channels the account is subscribed to, which no request can name.
    Subscribed,
}

/// What tells one page from another. Where the settings make a difference, they are part of it.
#[derive(Clone, PartialEq, Eq, Hash)]
struct Key {
    feed: Feed,
    cursor: Option<String>,
    has_api: bool,
    region: Option<String>,
}

impl Key {
    /// The same for a search however its letters are written, which makes no difference to it.
    fn folded(&self) -> Self {
        let mut key = self.clone();
        if let Feed::Search(query) = &mut key.feed {
            *query = query.to_lowercase();
        }
        key
    }
}

struct Page {
    items: Vec<Value>,
    next: Option<String>,
    source: &'static str,
    channel: Option<Value>,
}

type Fetch = Shared<BoxFuture<'static, Result<Arc<Page>>>>;

#[derive(Default)]
struct Pages {
    /// Each with when it was read.
    kept: HashMap<Key, (i64, Arc<Page>)>,
    /// Those being read, for everybody who asks for them meanwhile.
    fetched: HashMap<Key, Fetch>,
}

#[derive(Default)]
pub struct Discover(Mutex<Pages>);

impl Discover {
    fn pages(&self) -> MutexGuard<'_, Pages> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl Pages {
    fn keep(&mut self, key: Key, page: Arc<Page>) {
        self.kept.insert(key, (js::now_ms(), page));
        while self.kept.len() > MOST_PAGES {
            let oldest = self.kept.iter().min_by_key(|(_, (at, _))| *at).map(|(key, _)| key.clone());
            oldest.and_then(|key| self.kept.remove(&key));
        }
    }

    fn get(&self, key: &Key) -> Option<Arc<Page>> {
        let is_short = matches!(key.feed, Feed::Live | Feed::Subscribed);
        let lifetime = if is_short { SHORT_LIFETIME_MS } else { PAGE_LIFETIME_MS };
        let (_, page) = self.kept.get(key).filter(|(at, _)| js::now_ms() - at < lifetime)?;
        Some(page.clone())
    }
}

fn api_key(config: &Config) -> Option<String> {
    let key = config.is_on("ytdl_use_youtube_api").then(|| config.text("ytdl_youtube_api_key"))?;
    Some(js::trim(&key).to_string()).filter(|key| !key.is_empty())
}

fn region(config: &Config) -> Option<String> {
    let region = js::trim(&config.text("ytdl_discover_region")).to_uppercase();
    (region.len() == 2 && region.bytes().all(|byte| byte.is_ascii_uppercase())).then_some(region)
}

fn has_cookies() -> bool {
    Path::new(ytdlp::COOKIES).exists()
}

/// What there is besides searching.
pub fn options(config: &Config) -> Value {
    let popular = if api_key(config).is_some() { "youtube_api" } else { "chart" };
    json!({"recommended": has_cookies(), "popular_source": popular})
}

/// The uploads of the channel an address is of. Any other address would have yt-dlp read a page
/// that nobody meant to browse.
fn uploads(address: &str) -> Option<String> {
    if address.encode_utf16().count() > 300 {
        return None;
    }
    let address = js::trim(address);
    let address = if address.starts_with("//") { format!("https:{address}") } else { address.into() };
    let url = Url::parse(&address).ok().filter(|url| matches!(url.scheme(), "http" | "https"))?;
    if !["youtube.com", "www.youtube.com", "m.youtube.com"].contains(&url.host_str()?) {
        return None;
    }
    // A name can be in any script, so it is checked for what would break the path instead.
    let is_name = |name: &str| {
        let has_other = name.contains(|c: char| c.is_whitespace() || matches!(c, '/' | '?' | '#' | '%'));
        !has_other && (1..=100).contains(&name.chars().count())
    };
    let mut parts = url.path().split('/').filter(|part| !part.is_empty());
    let first = parts.next()?;
    let path = if decode_component(first).is_ok_and(|text| text.strip_prefix('@').is_some_and(is_name)) {
        first.to_string()
    } else {
        let name = parts.next().filter(|name| decode_component(name).is_ok_and(|text| is_name(&text)))?;
        ["channel", "c", "user"].contains(&first).then(|| format!("{first}/{name}"))?
    };
    Some(format!("https://www.youtube.com/{path}/videos"))
}

fn query(text: &str) -> Option<String> {
    let words: Vec<&str> = js::trim(text).split(char::is_whitespace).filter(|word| !word.is_empty()).collect();
    let query = words.join(" ");
    (1..=LONGEST_QUERY).contains(&query.encode_utf16().count()).then_some(query)
}

fn no_such_page() -> Error {
    Error::refused(400, "That page does not exist.")
}

fn no_answer() -> Error {
    Error::refused(502, "YouTube did not answer. Try again in a moment.")
}

fn offset(cursor: Option<&str>) -> Result<usize> {
    let offset = js::text_to_number(cursor.unwrap_or(""));
    let is_page = (0.0..=LAST_OFFSET as f64).contains(&offset) && offset % PAGE as f64 == 0.0;
    if is_page { Ok(offset as usize) } else { Err(no_such_page()) }
}

/// Reads what is asked for, before anything is started for it.
fn read(app: &App, body: &Value) -> Result<Key> {
    let refuse = |why: &str| Error::refused(400, why);
    let feed = match body.text("feed").unwrap_or("") {
        "popular" => Feed::Popular,
        "recommended" => Feed::Recommended,
        "live" => Feed::Live,
        "search" => Feed::Search(
            query(body.text("query").unwrap_or(""))
                .ok_or_else(|| refuse(&format!("Search for 1 to {LONGEST_QUERY} characters.")))?,
        ),
        "channel" => Feed::Channel(
            uploads(body.text("channel").unwrap_or("")).ok_or_else(|| refuse("That is not a YouTube channel."))?,
        ),
        _ => return Err(refuse("Unknown feed.")),
    };
    let cursor = body.field("cursor").filter(|cursor| !cursor.is_null()).map(js::to_text);
    if cursor.as_ref().is_some_and(|cursor| cursor.len() > 100) {
        return Err(no_such_page());
    }
    let is_popular = feed == Feed::Popular;
    Ok(Key {
        feed,
        cursor: cursor.filter(|cursor| !cursor.is_empty()),
        has_api: is_popular && api_key(app.config).is_some(),
        region: region(app.config).filter(|_| is_popular),
    })
}

/// A page of a listing, and the listing's own fields.
async fn listing(app: &'static App, address: &str, cursor: Option<&str>) -> Result<(Page, Value)> {
    let offset = offset(cursor)?;
    let listing = list_flat(app, address, Some(offset + 1..=offset + PAGE)).await.map_err(|reason| {
        let name = Url::parse(address).ok().filter(|url| url.has_host()).map(|url| url.path().to_string());
        log::error(format!("Discover could not read {}: {reason}", name.as_deref().unwrap_or(address)));
        no_answer()
    })?;
    let entries = listing.list("entries");
    let next = offset + PAGE;
    let page = Page {
        items: entries.iter().filter_map(items::listed).collect(),
        next: (entries.len() >= PAGE && next <= LAST_OFFSET).then(|| next.to_string()),
        source: "yt-dlp",
        channel: None,
    };
    Ok((page, listing))
}

/// The most popular videos by the API, whose pages have names of its own. None when it refuses,
/// for a key it does not take or one that is used up.
async fn popular(app: &'static App, api_key: &str, cursor: Option<&str>) -> Result<Option<Page>> {
    let mut url = Url::parse(API).expect("it is an address");
    let size = PAGE.to_string();
    url.query_pairs_mut().extend_pairs([
        ("part", "snippet,contentDetails,statistics"),
        ("chart", "mostPopular"),
        ("maxResults", &size),
        ("key", api_key),
    ]);
    if let Some(region) = region(app.config) {
        url.query_pairs_mut().append_pair("regionCode", &region);
    }
    if let Some(cursor) = cursor {
        if !cursor.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')) {
            return Err(no_such_page());
        }
        url.query_pairs_mut().append_pair("pageToken", cursor);
    }
    let answer = client::get_page(url.as_str(), LARGEST_API_ANSWER, API_LIMIT).await;
    let answer = answer.map(|(status, text)| (status, js::parse(&text).unwrap_or(Value::Null)));
    let reason = match &answer {
        Ok((200, body)) if body.value("items").is_array() => None,
        Ok((status, body)) => {
            let said = body.value("error").filled("message").map(String::from);
            Some(said.unwrap_or_else(|| format!("status {status}")))
        }
        Err(error) => Some(error.to_string()),
    };
    if let Some(reason) = reason {
        log::warn(format!(
            "Discover: the YouTube Data API refused the most popular chart ({reason}). Showing the music chart \
             instead."
        ));
        return Ok(None);
    }
    let (_, body) = answer?;
    Ok(Some(Page {
        items: body.list("items").iter().filter_map(items::from_api).collect(),
        next: body.text("nextPageToken").map(String::from),
        source: "youtube_api",
        channel: None,
    }))
}

async fn fetch(app: &'static App, key: Key) -> Result<Page> {
    let cursor = key.cursor.as_deref();
    match &key.feed {
        Feed::Popular => {
            // The pages of the chart are numbers, which those of the API are not.
            let is_of_api = cursor.is_none_or(|cursor| !cursor.bytes().all(|byte| byte.is_ascii_digit()));
            if let Some(api_key) = api_key(app.config).filter(|_| is_of_api) {
                if let Some(page) = popular(app, &api_key, cursor).await? {
                    return Ok(page);
                }
                if cursor.is_some() {
                    return Err(Error::refused(502, "The YouTube API stopped answering. Start Popular again."));
                }
            }
            let (page, _) = listing(app, CHART, cursor).await?;
            Ok(Page { source: "chart", ..page })
        }
        Feed::Recommended => {
            if !has_cookies() {
                return Err(Error::refused(409, "Recommended needs a cookies file on the server."));
            }
            Ok(listing(app, RECOMMENDED, cursor).await?.0)
        }
        Feed::Search(query) => {
            let address = format!("https://www.youtube.com/results?search_query={}", encode_component(query));
            let (mut page, _) = listing(app, &address, cursor).await?;
            // Channels go first. Those a later page finds would be half way down the grid.
            let is_first = offset(cursor)? == 0;
            let items = std::mem::take(&mut page.items);
            let (channels, videos): (Vec<_>, Vec<_>) =
                items.into_iter().partition(|item| item.text("kind") == Some("channel"));
            page.items = channels.into_iter().filter(|_| is_first).chain(videos).collect();
            Ok(page)
        }
        Feed::Live => {
            let (mut page, _) = listing(app, LIVE, cursor).await?;
            page.items.retain(|item| item.is_true("live"));
            Ok(page)
        }
        Feed::Channel(uploads) => {
            let (mut page, listing) = listing(app, uploads, cursor).await?;
            let channel = items::channel(&listing, uploads);
            page.items.retain(|item| item.text("kind") == Some("video"));
            // The videos of a channel's own listing do not say whose they are.
            for item in &mut page.items {
                for (name, own) in [("uploader", "title"), ("channel_url", "url")] {
                    if item.value(name).is_null() {
                        item[name] = channel.value(own);
                    }
                }
            }
            page.channel = Some(channel);
            Ok(page)
        }
        Feed::Subscribed => {
            let listing = list_flat(app, SUBSCRIBED, None).await.map_err(|reason| {
                log::error(format!("Could not read the subscriptions of the account with the cookies: {reason}"));
                no_answer()
            })?;
            let items = listing.list("entries").iter().filter_map(items::subscribed).collect();
            Ok(Page { items, next: None, source: "yt-dlp", channel: None })
        }
    }
}

/// A page as it is kept, or else read, once for everybody who asks for it.
async fn page(app: &'static App, asked: Key) -> Result<Arc<Page>> {
    let key = asked.folded();
    let fetched = {
        let mut pages = app.discover.pages();
        if let Some(page) = pages.get(&key) {
            return Ok(page);
        }
        let start = move |key: &Key| {
            let key = key.clone();
            let work = async move {
                // On a task of its own, for a panic not to leave the page under way for good.
                let fetched = tokio::spawn(fetch(app, asked)).await;
                let page = fetched.map_err(Error::from).and_then(|page| page).map(Arc::new);
                let mut pages = app.discover.pages();
                pages.fetched.remove(&key);
                if let Ok(page) = &page {
                    pages.keep(key, page.clone());
                }
                page
            };
            work.boxed().shared()
        };
        pages.fetched.entry(key).or_insert_with_key(start).clone()
    };
    fetched.await
}

/// The YouTube videos somebody has already. A clip of a video is not the video.
async fn in_library(app: &App, owner: Option<&str>) -> Result<HashSet<String>> {
    let fields = ["source_id", "source_extractor", "url", "clip"];
    let filter = scoped(app, Filter::all(), owner);
    let files = app.db.select("files", &filter, &Sort::ascending("source_id"), &fields).await?;
    let id = |file: &Value| {
        let is_known = file.text("source_extractor").is_some_and(|name| name.eq_ignore_ascii_case("youtube"));
        file.text("source_id").filter(|_| is_known).map(String::from).or_else(|| {
            let source = source::Source::of_url(file.text("url")?, Kind::Video)?;
            (source.extractor == "youtube").then_some(source.id)
        })
    };
    Ok(files.iter().filter(|file| !source::is_clip(file)).filter_map(id).collect())
}

pub async fn discover(app: &'static App, body: &Value, owner: Option<&str>) -> Result<Value> {
    let key = read(app, body)?;
    let page = page(app, key).await?;
    let known = in_library(app, owner).await?;
    let mark = |item: &Value| {
        let mut item = item.clone();
        let is_known = item.text("kind") == Some("video") && item.text("id").is_some_and(|id| known.contains(id));
        item["in_library"] = is_known.into();
        item
    };
    let mut answer = json!({
        "feed": body.value("feed"),
        "source": page.source,
        "items": page.items.iter().map(mark).collect::<Vec<_>>(),
        "next_cursor": page.next,
    });
    if let Some(channel) = &page.channel {
        answer["channel"] = channel.clone();
    }
    Ok(answer)
}

/// The channels that the account whose cookies the server has is subscribed to. None without any.
pub async fn subscribed(app: &'static App) -> Result<Vec<Value>> {
    if !has_cookies() {
        return Ok(Vec::new());
    }
    let key = Key { feed: Feed::Subscribed, cursor: None, has_api: false, region: None };
    Ok(page(app, key).await?.items.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browses_only_channels() {
        let videos = |path: &str| Some(format!("https://www.youtube.com/{path}/videos"));
        let handle = "@%E3%83%86%E3%82%B9";
        for (address, expected) in [
            ("https://www.youtube.com/@name", videos("@name")),
            ("//m.youtube.com/@name/featured", videos("@name")),
            ("https://YouTube.com/channel/UCabc/featured", videos("channel/UCabc")),
            (&format!("https://www.youtube.com/{handle}"), videos(handle)),
            ("https://example.com/@name", None),
            ("https://www.youtube.com/watch?v=abc", None),
            ("https://www.youtube.com/user", None),
            ("https://www.youtube.com/@a%2Fb", None),
            ("https://www.youtube.com/@%E3%83", None),
            ("https://www.youtube.com/@", None),
            ("ftp://www.youtube.com/@name", None),
            (":ytrec", None),
        ] {
            assert_eq!(uploads(address), expected, "{address}");
        }
    }

    #[test]
    fn a_page_is_a_multiple_of_its_size() {
        assert_eq!([None, Some("24"), Some("480")].map(|cursor| offset(cursor).unwrap()), [0, 24, 480]);
        assert!(["7", "-24", "504", "x", "24.5", "Infinity"].iter().all(|cursor| offset(Some(cursor)).is_err()));
    }

    #[test]
    fn a_query_is_one_line() {
        assert_eq!(query("  a \n\t b ").as_deref(), Some("a b"));
        assert!(query(" ").is_none() && query(&"x".repeat(201)).is_none() && query(&"x".repeat(200)).is_some());
    }

    #[test]
    fn keeps_the_latest_pages_for_a_while() {
        let key = |feed| Key { feed, cursor: None, has_api: false, region: None };
        let page = || Arc::new(Page { items: Vec::new(), next: None, source: "", channel: None });
        let mut pages = Pages::default();
        let (old, live) = (js::now_ms() - SHORT_LIFETIME_MS, key(Feed::Live));
        pages.kept.insert(live.clone(), (old, page()));
        pages.kept.insert(key(Feed::Subscribed), (old, page()));
        pages.kept.insert(key(Feed::Popular), (old, page()));
        assert!(pages.get(&live).is_none() && pages.get(&key(Feed::Subscribed)).is_none());
        assert!(pages.get(&key(Feed::Popular)).is_some());
        for number in 0..MOST_PAGES - 1 {
            pages.keep(key(Feed::Search(number.to_string())), page());
        }
        assert_eq!(pages.kept.len(), MOST_PAGES);
        assert!(pages.get(&key(Feed::Search("0".into()))).is_some());
        assert!(key(Feed::Search("Two WORDS".into())).folded() == key(Feed::Search("two words".into())));
    }
}
