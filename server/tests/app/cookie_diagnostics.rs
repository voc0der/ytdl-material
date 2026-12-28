//! Trying the cookies on a link, and what is said of a file or a yt-dlp that does not work. The
//! route takes ten requests a minute, so each test has a server of its own.

use crate::harness::{App, text};
use serde_json::{Value, json};

const URL: &str = "https://example.test/clips/one";
const SECRET: &str = "fixture-cookie-value";
const TRY: &str = "/api/testCookies";
const FILE: &str = "appdata/cookies.txt";

/// Stands in for yt-dlp: notes what it was asked, and does what the test says.
const YT_DLP: &str = r#"#!/usr/bin/env python3
import json, os, sys
here = os.path.dirname(os.path.abspath(__file__))
if '--cookies' in sys.argv:
    with open(os.path.join(here, 'call.json'), 'w') as call:
        json.dump(sys.argv[1:], call)
    with open(os.path.join(here, 'answer.json')) as answer:
        answer = json.load(answer)
    sys.stdout.write(answer.get('stdout', ''))
    sys.stderr.write(answer.get('stderr', ''))
    sys.exit(answer.get('code', 0))
print('2026.12.20')
"#;

fn cookies() -> String {
    let rows = [
        "# Netscape HTTP Cookie File".to_owned(),
        String::new(),
        format!(".example.test\tTRUE\t/\tTRUE\t0\tsession\t{SECRET}"),
        format!("#HttpOnly_.example.test\tTRUE\t/\tTRUE\t0\ttoken\t{SECRET}"),
        "malformed row".to_owned(),
        String::new(),
    ];
    rows.join("\r\n")
}

fn start(use_cookies: &str) -> App {
    let app = App::prepared(&[("ytdl_use_cookies", use_cookies)], |root| {
        root.write_program("appdata/bin/yt-dlp", YT_DLP);
        root.write(FILE, cookies());
    });
    answer(&app, json!({"stdout": json!({"title": "Test clip", "extractor": "generic"}).to_string()}));
    app
}

fn answer(app: &App, answer: Value) {
    app.root.write_json("appdata/bin/answer.json", &answer);
}

fn diagnose(app: &App, body: Value, status: u16) -> Value {
    let answer = app.post(TRY).json(body).expect(status);
    assert!(!answer.text().contains(SECRET), "the diagnostics have a cookie's value in them");
    let answer = answer.json();
    assert!(answer["logs"].is_array());
    answer
}

fn asked(app: &App) -> bool {
    app.root.has("appdata/bin/call.json")
}

#[test]
fn a_link_is_needed_and_has_to_be_a_web_address() {
    let app = start("true");
    let not_a_link = "Invalid URL. Only http/https URLs are allowed.";

    for (body, error) in [
        (json!({}), "Missing URL to test."),
        (json!({"url": "   "}), "Missing URL to test."),
        (json!({"url": "not a URL"}), not_a_link),
        (json!({"url": "file:///etc/passwd"}), not_a_link),
    ] {
        let refused = diagnose(&app, body, 400);
        assert_eq!((&refused["success"], &refused["error"]), (&json!(false), &json!(error)));
        assert_eq!(refused["cookie_file_found"], false);
    }
    assert!(!asked(&app));
}

#[test]
fn the_file_is_looked_at_before_anything_is_run() {
    let app = start("true");
    let link = || json!({"url": URL});

    let tried = diagnose(&app, json!({"url": format!("  {URL}  ")}), 200);
    assert_eq!(tried["success"], true, "{tried}");
    assert_eq!((&tried["use_cookies_enabled"], &tried["cookie_file_found"]), (&json!(true), &json!(true)));
    assert_eq!(tried["cookie_file_size"], cookies().len());
    assert_eq!(tried["cookie_summary"], json!({"total_lines": 4, "cookie_entries": 3, "invalid_entries": 1}));
    assert_eq!(tried["result"], json!({"title": "Test clip", "extractor": "generic"}));
    assert!(tried["logs"].to_string().contains("1 entries that may not be valid"));
    let call = app.root.read_json("appdata/bin/call.json");
    let call: Vec<_> = call.as_array().unwrap().iter().map(|arg| arg.as_str().unwrap()).collect();
    let options = ["--skip-download", "--no-warnings", "--no-playlist", "--dump-single-json", "--cookies", FILE];
    assert!(call.contains(&URL) && call.windows(options.len()).any(|args| args == options), "{call:?}");
    assert_eq!(app.root.read(FILE), cookies());

    std::fs::remove_file(app.root.at("appdata/bin/call.json")).unwrap();
    app.root.write(FILE, "");
    let empty = diagnose(&app, link(), 200);
    assert_eq!((&empty["success"], &empty["error"]), (&json!(false), &json!("Cookies file is empty.")));
    assert_eq!((&empty["cookie_file_found"], &empty["cookie_file_size"]), (&json!(true), &json!(0)));

    std::fs::remove_file(app.root.at(FILE)).unwrap();
    let missing = diagnose(&app, link(), 200);
    assert_eq!((&missing["success"], &missing["error"]), (&json!(false), &json!("Cookies file not found.")));
    assert_eq!(missing["cookie_file_found"], false);
    assert!(!asked(&app));
}

#[test]
fn cookies_can_be_tried_while_downloads_do_not_use_them() {
    let app = start("false");
    app.root.write(FILE, ".example.test\tTRUE\t/\tTRUE\t0\tsession\tvalue\n");
    answer(&app, json!({"stdout": r#"{"id": "clip"}"#}));

    let tried = diagnose(&app, json!({"url": "http://example.test/clip"}), 200);

    assert_eq!((&tried["success"], &tried["use_cookies_enabled"]), (&json!(true), &json!(false)));
    assert_eq!(tried["result"], json!({"title": null, "extractor": null}));
    assert_eq!(tried["cookie_summary"], json!({"total_lines": 1, "cookie_entries": 1, "invalid_entries": 0}));
    assert!(tried["logs"].to_string().contains("Metadata fetch succeeded."));

    // What yt-dlp warned of does not matter when it has the metadata.
    answer(&app, json!({"stdout": json!({"title": "Found"}).to_string(), "stderr": "WARNING: slow site"}));
    let warned = diagnose(&app, json!({"url": URL}), 200);
    assert_eq!((&warned["success"], &warned["result"]["title"]), (&json!(true), &json!("Found")));
    assert_eq!(warned.get("error"), None);
}

#[test]
fn what_went_wrong_is_said_and_kept_short() {
    let app = start("true");
    let failed = |stderr: &str| {
        answer(&app, json!({"stderr": stderr, "code": 1}));
        let failed = diagnose(&app, json!({"url": URL}), 200);
        assert_eq!((&failed["success"], &failed["cookie_file_found"]), (&json!(false), &json!(true)));
        failed["error"].as_str().unwrap().to_owned()
    };

    assert!(failed("ERROR: Access denied").contains("Access denied"));
    assert_eq!(failed(&"x".repeat(1300)), format!("{}...", "x".repeat(1200)));
    assert!(!failed("").is_empty());

    std::fs::remove_file(app.root.at("appdata/bin/yt-dlp")).unwrap();
    let gone = diagnose(&app, json!({"url": URL}), 200);
    assert_eq!((&gone["success"], &gone["cookie_file_found"]), (&json!(false), &json!(true)));
    assert!(text(&gone["error"]).contains("Could not find path for yt-dlp"), "{gone}");
}
