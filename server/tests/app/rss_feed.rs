//! Private RSS feeds, each of which is opened by a token of its own.

use crate::harness::{Answer, App, Call, text};
use regex::Regex;
use serde_json::json;
use std::sync::LazyLock;

/// Each file's uid and the id its player link has.
const FILES: [(&str, &str); 5] = [
    ("alice-video", "RssFile0001"),
    ("alice-audio", "RssFile0002"),
    ("alice-latest", "RssFile0003"),
    ("bob-video", "RssFile0004"),
    ("unowned-video", "RssFile0005"),
];

static ITEM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<item>.*?<link>([^<]+)</link>.*?</item>").unwrap());

/// The uids of a feed's items, by the player link that each has to have.
fn uids(answer: &Answer) -> Vec<&'static str> {
    assert!(answer.header("content-type").starts_with("application/rss+xml"));
    let feed = answer.text();
    assert_eq!(ITEM.captures_iter(&feed).count(), feed.matches("<item>").count());
    let uid = |link: &str| {
        let link = url::Url::parse(link).unwrap();
        assert_eq!((link.path(), link.fragment()), ("/", None));
        let query: Vec<_> = link.query_pairs().into_owned().collect();
        let [(name, id)] = &query[..] else { panic!("{link}") };
        assert_eq!(name, "v");
        FILES.iter().find(|file| file.1 == id).expect("a file of this test").0
    };
    ITEM.captures_iter(&feed).map(|item| uid(&item[1])).collect()
}

struct Feeds {
    app: App,
    alices_session: String,
    /// The tokens of admin, alice and bob.
    tokens: [String; 3],
}

impl Feeds {
    fn start() -> Self {
        let app = App::prepared(&[("ytdl_multi_user_mode", "true"), ("ytdl_enable_rss_feed", "true")], |root| {
            let file = |index: usize, fields: serde_json::Value| {
                let (uid, share_id) = FILES[index];
                let mut file = json!({"uid": uid, "share_id": share_id, "description": "A saved item", "uploader": "Example author",
                    "url": format!("https://example.com/clips/{uid}"), "registered": 1000 * (index + 1)});
                crate::harness::merge(&mut file, fields);
                file
            };
            let (one, two) = (json!({"uid": "cat-one"}), json!({"uid": "cat-two"}));
            let sub = "subscription & one";
            let files = json!([
                file(
                    0,
                    json!({"user_uid": "alice", "title": "First clip", "isAudio": false, "favorite": true, "category": one})
                ),
                file(
                    1,
                    json!({"user_uid": "alice", "title": "100% café & music + #1", "isAudio": true, "sub_id": sub, "category": two})
                ),
                file(
                    2,
                    json!({"user_uid": "alice", "title": "Latest clip", "isAudio": false, "sub_id": sub, "category": two})
                ),
                file(
                    3,
                    json!({"user_uid": "bob", "title": "Private Bob clip", "isAudio": false, "favorite": true, "category": one})
                ),
                file(4, json!({"user_uid": null, "title": "Unowned clip", "isAudio": false})),
            ]);
            root.write_json("appdata/local_db.json", &json!({"files": files}));
        });
        let sessions = ["admin", "alice", "bob"].map(|name| app.join(name));
        let issue = |session: &String| {
            let token = json!({"label": "Feed reader", "type": "rss"});
            text(&app.post("/api/generateAPIToken").jwt(session).json(token).ok()["token"])
        };
        let tokens = sessions.each_ref().map(issue);
        Self { alices_session: sessions[1].clone(), app, tokens }
    }

    fn alices(&self) -> Call<'_> {
        self.app.get("/api/rss").bearer(&self.tokens[1])
    }
}

const ALICES: [&str; 3] = ["alice-latest", "alice-audio", "alice-video"];

#[test]
fn a_feed_lists_the_library_of_its_tokens_owner() {
    let feeds = Feeds::start();
    let read = |route: &str, token: &str| uids(&feeds.app.get(route).bearer(token).expect(200));
    let [admin, alice, bob] = &feeds.tokens;

    // Newest first.
    assert_eq!(read("/api/rss", alice), ALICES);
    assert_eq!(read("/api/rss", bob), ["bob-video"]);
    assert!(read("/api/rss", admin).is_empty());
    // With the slash that links used to have, and in any case.
    assert_eq!(read("/api/rss/", alice), ALICES);
    assert_eq!(read("/API/RSS/", alice), ALICES);
    // The query cannot name another account.
    let named = feeds.alices().query("uuid", "bob").query("user_uid", "bob").query("library", "bob").expect(200);
    assert_eq!(uids(&named), ALICES);
}

#[test]
fn a_feed_needs_its_token_in_the_header_and_the_token_opens_nothing_else() {
    let feeds = Feeds::start();
    let app = &feeds.app;
    let alice = &feeds.tokens[1];

    app.get("/api/rss").expect(401);
    app.get("/api/rss").query("apiToken", alice).query("token", alice).query("uuid", "alice").expect(401);
    app.get("/api/rss").bearer("ytdl_invalid").expect(401);
    for route in ["/api/getMp4s", "/api/getMp4s/"] {
        app.get(route).bearer(alice).expect(401);
    }
    app.post("/api/generateAPIToken").bearer(alice).json(json!({"label": "Replacement"})).expect(401);

    // A revoked one opens neither form of the address.
    let as_alice = |route: &str| app.post(route).jwt(&feeds.alices_session);
    let issued = as_alice("/api/generateAPIToken").json(json!({"label": "Temporary reader", "type": "rss"})).ok();
    let token = text(&issued["token"]);
    app.get("/api/rss/").bearer(&token).expect(200);
    assert_eq!(as_alice("/api/revokeAPIToken").json(json!({"token_id": issued["id"]})).ok()["success"], true);
    app.get("/api/rss").bearer(&token).expect(401);
    app.get("/api/rss/").bearer(&token).expect(401);
}

#[test]
fn a_feed_can_be_filtered() {
    let feeds = Feeds::start();
    let filtered = |filters: &[(&str, &str)]| {
        uids(&filters.iter().fold(feeds.alices(), |call, (name, value)| call.query(name, value)).expect(200))
    };
    // The dialog that makes the link encodes these once more.
    let encoded =
        |text: &str| url::form_urlencoded::byte_serialize(text.as_bytes()).collect::<String>().replace('+', "%20");
    let sub = encoded("subscription & one");

    assert_eq!(filtered(&[("text_search", &encoded("100% café & music + #1"))]), ["alice-audio"]);
    assert!(filtered(&[("text_search", "no matching title")]).is_empty());
    assert_eq!(filtered(&[("file_type_filter", "audio_only")]), ["alice-audio"]);
    assert_eq!(filtered(&[("file_type_filter", "video_only")]), ["alice-latest", "alice-video"]);
    assert_eq!(filtered(&[("favorite_filter", "true")]), ["alice-video"]);
    assert_eq!(filtered(&[("sub_id", &sub)]), ["alice-latest", "alice-audio"]);
    let categories = "category_filter_uids";
    assert_eq!(filtered(&[(categories, "cat-one"), (categories, "cat-two")]), ALICES);
    assert_eq!(filtered(&[(categories, "cat-one,cat-two")]), ALICES);
    assert_eq!(filtered(&[(categories, "cat-two")]), ["alice-latest", "alice-audio"]);

    // The filters come first, then the order, and then how many are listed.
    let sort = encoded(r#"{"by":"title","order":1}"#);
    assert_eq!(filtered(&[("sub_id", &sub), ("sort", &sort), ("range", "0"), ("range", "1")]), ["alice-audio"]);
}
