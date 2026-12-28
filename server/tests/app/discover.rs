//! Finding videos on the Discover and Live pages.

use crate::harness::{App, each, list, text};
use crate::site;
use serde_json::{Value, json};

const ON: [(&str, &str); 2] = [("ytdl_discover_enabled", "true"), ("ytdl_discover_live", "true")];
const CHART: &str = "https://www.youtube.com/playlist?list=PL4fGSI1pDJn5kI81J1fYWK5eZRl1zJ5kM";
const LIVE: &str = "https://www.youtube.com/results?search_query=+&sp=CAMSAkAB";
const CHANNEL_ID: &str = "UCaaaaaaaaaaaaaaaaaaaaaa";

/// The id of a video by its number.
fn id(number: usize) -> String {
    format!("video{number:06}")
}

fn video(number: usize) -> Value {
    json!({"id": id(number), "ie_key": "Youtube", "title": format!("Video {number}"), "channel": "Somebody",
        "url": format!("https://www.youtube.com/watch?v={}", id(number)), "duration": 60 + number})
}

fn channel() -> Value {
    json!({"id": CHANNEL_ID, "ie_key": "YoutubeTab", "title": "A channel", "channel_follower_count": 1200,
        "url": format!("https://www.youtube.com/channel/{CHANNEL_ID}")})
}

fn start(listings: Value) -> App {
    App::prepared(&ON, |root| {
        site::install(root);
        site::set_listings(root, listings);
        let own = json!({"uid": "own", "url": format!("https://www.youtube.com/watch?v={}", id(1)), "isAudio": false});
        root.write_json("appdata/local_db.json", &json!({"files": [own]}));
    })
}

fn browse(app: &App, request: Value) -> Value {
    app.post("/api/discover").json(request).ok()
}

/// Each refusal has to say why.
fn refused(app: &App, request: Value, status: u16) -> String {
    text(&app.post("/api/discover").json(request).expect(status).json()["error"])
}

#[test]
fn a_search_goes_on_page_by_page() {
    let search = "https://www.youtube.com/results?search_query=two%20words";
    let mut entries: Vec<Value> = (0..30).map(video).collect();
    entries.insert(5, channel());
    entries.insert(27, channel());
    let app = start(json!({search: {"title": "two words", "entries": entries}}));

    let first = browse(&app, json!({"feed": "search", "query": " two  words "}));
    let ids = each(&first["items"], "id");
    assert_eq!((ids.len(), &ids[..2], &ids[23]), (24, &[CHANNEL_ID.to_owned(), id(0)][..], &id(22)));
    let kinds = ["kind", "title", "follower_count"].map(|name| first["items"][0][name].clone());
    assert_eq!(kinds, [json!("channel"), json!("A channel"), json!(1200)]);
    let known: Vec<_> = list(&first["items"]).iter().filter(|item| item["in_library"] == true).collect();
    assert_eq!((known.len(), &known[0]["id"]), (1, &json!(id(1))));
    assert_eq!((&first["next_cursor"], &first["source"]), (&json!("24"), &json!("yt-dlp")));

    // The channels are only at the start.
    let second = browse(&app, json!({"feed": "search", "query": "two words", "cursor": "24"}));
    assert_eq!(each(&second["items"], "id"), (23..30).map(id).collect::<Vec<_>>());
    assert_eq!(second["next_cursor"], Value::Null);

    // It is asked for once, however the words are written.
    let asked = site::calls(&app.root).len();
    assert_eq!(browse(&app, json!({"feed": "search", "query": "TWO words"})), first);
    assert_eq!(site::calls(&app.root).len(), asked);
}

#[test]
fn a_channel_lists_its_uploads() {
    let uploads = "https://www.youtube.com/@somebody/videos";
    let mut untold = video(2);
    untold.as_object_mut().unwrap().remove("channel");
    let listing = json!({"title": "Somebody - Videos", "channel_id": CHANNEL_ID, "channel_follower_count": 7,
        "thumbnails": [{"url": "https://example.com/banner.jpg", "width": 1000, "height": 200},
            {"url": "https://example.com/avatar.jpg", "width": 100, "height": 100}],
        "entries": [untold, channel()]});
    let app = start(json!({uploads: listing}));
    let page = browse(&app, json!({"feed": "channel", "channel": "https://www.youtube.com/@somebody"}));
    let address = format!("https://www.youtube.com/channel/{CHANNEL_ID}");
    let expected = json!({"title": "Somebody", "url": address, "follower_count": 7,
        "thumbnail": "https://example.com/avatar.jpg"});
    assert_eq!(page["channel"], expected);
    let [item] = list(&page["items"]).as_slice() else { panic!("{page}") };
    assert_eq!((&item["uploader"], &item["channel_url"]), (&json!("Somebody"), &json!(address)));
}

#[test]
fn only_what_is_live_is_on_the_live_page() {
    let mut live = video(3);
    crate::harness::merge(&mut live, json!({"live_status": "is_live", "concurrent_view_count": 90}));
    let app = start(json!({LIVE: {"title": "Live", "entries": [video(2), live]}}));
    let page = browse(&app, json!({"feed": "live"}));
    let [item] = list(&page["items"]).as_slice() else { panic!("{page}") };
    assert_eq!((&item["id"], &item["viewer_count"], &item["live"]), (&json!(id(3)), &json!(90), &json!(true)));
}

#[test]
fn popular_is_the_chart_and_recommended_needs_an_account() {
    let recommended = json!({"title": "Recommended", "entries": [video(4)]});
    let app = start(json!({CHART: {"title": "Chart", "entries": [video(1), video(2)]}, ":ytrec": recommended}));
    let options = || app.post("/api/getDiscoverOptions").json(json!({})).ok();
    assert_eq!(options(), json!({"recommended": false, "popular_source": "chart"}));
    let popular = browse(&app, json!({"feed": "popular"}));
    assert_eq!((&popular["source"], each(&popular["items"], "id")), (&json!("chart"), vec![id(1), id(2)]));

    assert!(refused(&app, json!({"feed": "recommended"}), 409).contains("cookies"));
    app.root.write("appdata/cookies.txt", "# Netscape HTTP Cookie File\n");
    assert_eq!(options()["recommended"], true);
    assert_eq!(each(&browse(&app, json!({"feed": "recommended"}))["items"], "id"), [id(4)]);
}

#[test]
fn a_page_that_cannot_be_read_is_asked_for_again_the_next_time() {
    let app = start(json!({}));
    let popular = json!({"feed": "popular"});
    assert!(refused(&app, popular.clone(), 502).contains("did not answer"));
    site::set_listings(&app.root, json!({CHART: {"title": "Chart", "entries": [video(1)]}}));
    assert_eq!(each(&browse(&app, popular)["items"], "id"), [id(1)]);
}

#[test]
fn what_does_not_exist_is_refused() {
    let app = start(json!({}));
    assert!(refused(&app, json!({"feed": "new"}), 400).contains("Unknown feed"));
    assert!(refused(&app, json!({"feed": "search", "query": " "}), 400).contains("1 to 200"));
    assert!(refused(&app, json!({"feed": "channel", "channel": "https://example.com/@a"}), 400).contains("channel"));
    for cursor in [json!("7"), json!("504"), json!("x".repeat(101))] {
        assert!(refused(&app, json!({"feed": "popular", "cursor": cursor}), 400).contains("does not exist"));
    }
    assert!(site::calls(&app.root).is_empty());

    let off = App::start();
    for (feed, name) in [("popular", "Discover"), ("live", "Live")] {
        assert_eq!(refused(&off, json!({"feed": feed}), 404), format!("{name} is turned off."));
    }
    off.post("/api/getDiscoverOptions").json(json!({})).expect(404);
}

#[test]
fn a_quick_search_gives_five_videos() {
    let pictures = json!([{"url": "https://example.com/small.jpg"}, {"url": "https://example.com/large.jpg"}]);
    let mut found = video(1);
    found["thumbnails"] = pictures;
    let app = start(json!({"ytsearch5:some words": {"title": "", "entries": [found, {"id": "no address"}]}}));
    let search = |query: &str| app.post("/api/searchVideos").json(json!({"query": query}));
    let results = search(" some words ").ok()["results"].take();
    let expected = json!([{"id": id(1), "title": "Video 1", "channelTitle": "Somebody",
        "thumbnailUrl": "https://example.com/large.jpg", "videoUrl": format!("https://www.youtube.com/watch?v={}", id(1))}]);
    assert_eq!(results, expected);
    search(" ").expect(400);
    search("something else").expect(500);
}
