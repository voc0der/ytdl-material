//! A pasted list of links. With a limit of 0 downloads at once the server queues what it is sent
//! and starts none of it, so nothing is ever downloaded.

use crate::harness::{App, each, sorted};
use serde_json::json;

const QUEUE_ONLY: &[(&str, &str)] = &[("ytdl_max_concurrent_downloads", "0")];

fn links(count: usize) -> Vec<String> {
    (0..count).map(|index| format!("https://example.com/clips/{index}")).collect()
}

#[test]
fn each_link_is_queued_once() {
    let app = App::with(QUEUE_ONLY);
    let urls = links(12);
    let mut pasted = urls.clone();
    pasted.extend([urls[0].clone(), "file:///etc/passwd".into()]);

    let first = app.post("/api/downloadFiles").json(json!({"urls": pasted})).ok();
    assert_eq!(first, json!({"success": true, "queued_count": 12, "duplicate_count": 1, "invalid_count": 1}));

    let again = app.post("/api/downloadFiles").json(json!({"urls": urls})).ok();
    assert_eq!(again, json!({"success": true, "queued_count": 0, "duplicate_count": 12, "invalid_count": 0}));

    let listed = app.post("/api/downloads").json(json!({})).ok();
    assert_eq!(sorted(each(&listed["downloads"], "url")), sorted(urls));
}

#[test]
fn a_list_has_to_be_there_and_not_too_long() {
    let app = App::with(QUEUE_ONLY);

    app.post("/api/downloadFiles").json(json!({"url": "https://example.com/clips/1"})).expect(400);
    app.post("/api/downloadFiles").json(json!({"urls": []})).expect(400);
    let refused = app.post("/api/downloadFiles").json(json!({"urls": links(1001)})).expect(400).json();
    assert_eq!(refused["error"], "A maximum of 1000 URLs may be queued at once.");
}
