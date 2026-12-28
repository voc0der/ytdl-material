//! The check the server runs as it starts, with more subscriptions than it may check at once.

use crate::harness::{App, list, sorted, text};
use serde_json::{Value, json};

/// Stands in for yt-dlp. A listing stays open until a file named after its channel appears.
const YT_DLP: &str = r#"#!/usr/bin/env python3
import json, os, sys, time
here = os.path.dirname(os.path.abspath(__file__))
url = next((arg for arg in sys.argv[1:] if arg.startswith('http')), '')
if '--dump-single-json' in sys.argv:
    print(json.dumps({'entries': []}))
elif not url:
    print('2026.12.20')
else:
    name = url.split('/')[-1]
    with open(os.path.join(here, 'started.txt'), 'a') as started:
        started.write(name + '\n')
    while not os.path.exists(os.path.join(here, 'end-' + name)):
        time.sleep(0.02)
"#;

#[test]
fn as_many_are_checked_at_once_as_the_settings_say() {
    let names = ["alpha", "bravo", "charlie", "delta", "echo"];
    let app = App::prepared(&[("ytdl_max_concurrent_downloads", "0")], |root| {
        root.write_program("appdata/bin/yt-dlp", YT_DLP);
        root.write("appdata/bin/started.txt", "");
        let now = std::time::SystemTime::UNIX_EPOCH.elapsed().unwrap().as_millis() as u64;
        let subscription = |name: &&str| {
            json!({"id": format!("id-{name}"), "name": name, "url": format!("https://example.com/c/{name}"), "type": "video",
                "isPlaylist": false, "paused": false, "source_info_checked_at": now})
        };
        root.write_json(
            "appdata/db.json",
            &json!({"subscriptions": names.iter().map(subscription).collect::<Vec<_>>()}),
        );
        // As an older version left it, without the setting.
        let mut config = root.read_json("appdata/default.json");
        let downloader = config["YtdlMaterial"]["Downloader"].as_object_mut().unwrap();
        downloader.shift_remove("max_concurrent_subscription_checks");
        root.write_json("appdata/default.json", &config);
    });
    // By name: of two started together, either may be the first to get as far as saying so.
    let started = || sorted(app.root.read("appdata/bin/started.txt").lines().map(String::from).collect::<Vec<_>>());
    let end = |name: &str| app.root.write(&format!("appdata/bin/end-{name}"), "");
    let checks = || app.post("/api/getSubscriptionChecks").json(json!({})).ok()["subscriptions"].take();
    let phases = || {
        let phase = |sub: &Value| format!("{}:{}", text(&sub["name"]), text(&sub["refresh_status"]["phase"]));
        list(&checks()).iter().map(phase).collect::<Vec<_>>()
    };

    // Two start and the rest are waiting. The server answers already while they do.
    app.wait("two checks started", || started().len() >= 2);
    assert_eq!(phases(), ["alpha:collecting", "bravo:collecting", "charlie:waiting", "delta:waiting", "echo:waiting"]);
    assert_eq!(started(), ["alpha", "bravo"]);
    let echo = app.post("/api/getSubscription").json(json!({"id": "id-echo"})).ok();
    assert_eq!(echo["subscription"]["refresh_status"]["phase"], "waiting");

    // The next one starts once one ends.
    end("bravo");
    app.wait("a third check started", || started().len() >= 3);
    app.wait("the ended one is gone", || phases().len() == 4);
    assert_eq!(phases(), ["alpha:collecting", "charlie:collecting", "delta:waiting", "echo:waiting"]);

    // The limit is in the settings, and more start as soon as a higher one is saved.
    let mut config = app.get("/api/config").ok()["config_file"].take();
    let limit = &mut config["YtdlMaterial"]["Downloader"]["max_concurrent_subscription_checks"];
    assert_eq!(*limit, 2);
    *limit = json!(3);
    app.post("/api/setConfig").json(json!({"new_config_file": config})).expect(200);
    app.wait("a fourth check started", || started().len() >= 4);
    assert_eq!(phases(), ["alpha:collecting", "charlie:collecting", "delta:collecting", "echo:waiting"]);

    // One that waits is taken out of the line when it is asked to stop.
    let stopped = app.post("/api/cancelCheckSubscription").json(json!({"sub_id": "id-echo"})).ok();
    assert_eq!(stopped["success"], true);
    assert_eq!(phases(), ["alpha:collecting", "charlie:collecting", "delta:collecting"]);
    for name in ["alpha", "charlie", "delta"] {
        end(name);
    }
    app.wait("every check ended", || checks() == json!([]));
    assert_eq!(started(), ["alpha", "bravo", "charlie", "delta"]);
}
