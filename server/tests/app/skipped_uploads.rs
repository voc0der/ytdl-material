//! Uploads that a subscription cannot have, or is told not to: which are put on the list of what
//! was downloaded, and which are looked for again.

use crate::harness::{App, each, list, sorted, text};
use crate::site;
use serde_json::{Value, json};

const URL: &str = "https://example.com/playlist/mine";

fn watch(name: &str) -> String {
    format!("https://www.youtube.com/watch?v={name}")
}

/// Uploads, with what sets each apart.
fn uploads<const N: usize>(uploads: [(&str, Value); N]) -> (Value, Value) {
    let ids: Vec<&str> = uploads.iter().map(|(name, _)| *name).collect();
    let videos = uploads.iter().map(|(name, about)| {
        let mut video = about.clone();
        let mut info = json!({"webpage_url": watch(name), "extractor": "youtube", "extractor_key": "Youtube"});
        crate::harness::merge(&mut info, video["info"].take());
        video["info"] = info;
        (name.to_string(), video)
    });
    (videos.collect(), json!({"mine": ids}))
}

struct Server {
    app: App,
    id: String,
}

impl Server {
    /// Subscribes to these uploads and waits for the check.
    fn subscribed((videos, playlists): (Value, Value), env: &[(&str, &str)]) -> Self {
        let app = App::prepared(env, |root| {
            site::install(root);
            site::set(root, videos, playlists);
        });
        let made = app.post("/api/subscribe").json(json!({"url": URL, "name": "Mine", "audioOnly": false})).ok();
        let server = Self { app, id: text(&made["new_sub"]["id"]) };
        server.checked();
        server
    }

    #[track_caller]
    fn post(&self, route: &str, body: Value) -> Value {
        self.app.post(&format!("/api/{route}")).json(body).ok()
    }

    fn status(&self) -> Value {
        self.post("getSubscription", json!({"id": self.id}))["subscription"]["refresh_status"].take()
    }

    fn checked(&self) {
        self.app.wait("the check ends", || {
            let status = self.status();
            !status.is_null() && status["active"] == false
        });
    }

    fn check(&self) {
        self.post("checkSubscription", json!({"sub_id": self.id}));
        self.checked();
    }

    fn downloads(&self) -> Vec<Value> {
        list(&self.post("downloads", json!({"page_size": 100}))["downloads"]).clone()
    }

    fn download(&self, name: &str) -> Option<Value> {
        self.downloads().into_iter().find(|download| download["url"] == watch(name))
    }

    fn settled(&self) {
        self.app.wait("the downloads end", || self.downloads().iter().all(|download| download["finished"] == true));
    }

    /// The uploads that no check finds again.
    fn archived(&self) -> Vec<String> {
        let archives = self.post("getArchives", json!({"sub_id": self.id}))["archives"].take();
        sorted(each(&archives, "id"))
    }

    fn titles(&self) -> Vec<String> {
        sorted(each(&self.app.get("/api/getMp4s").ok()["mp4s"], "title"))
    }
}

#[test]
fn those_that_cannot_be_had_are_passed_over_from_then_on() {
    let members = "Join this channel to get access to members-only content like this video.";
    let site = uploads([
        ("open", json!({})),
        ("listed", json!({"info": {"availability": "subscriber_only"}})),
        ("members", json!({"download_error": members})),
        ("private", json!({"download_error": "Private video. Sign in if you have been granted access."})),
        ("soon", json!({"download_error": "Premieres in 3 hours"})),
        ("broken", json!({"download_error": "Unable to download the webpage: HTTP Error 500"})),
    ]);
    let server = Server::subscribed(site, &[("ytdl_skip_join_only_videos", "true")]);
    server.settled();

    assert_eq!(server.titles(), ["Video open"]);
    assert_eq!(server.archived(), ["listed", "members", "open", "private"]);
    // What is not out yet leaves no trace, and what may work later can be tried again.
    assert!(server.download("soon").is_none() && server.download("listed").is_none());
    assert!(text(&server.download("broken").unwrap()["error"]).contains("HTTP Error 500"));
    assert_eq!(server.status()["skipped_count"], 4, "{}", server.status());
    let told = server.post("getNotifications", json!({}))["notifications"].take();
    assert_eq!(sorted(each(&told, "type")), ["download_complete", "download_error"], "{told}");

    let names = ["open", "listed", "members", "private", "soon", "broken"];
    let (videos, playlists) = uploads(names.map(|name| (name, json!({}))));
    site::set(&server.app.root, videos, playlists);
    server.check();
    server.settled();
    assert_eq!(server.titles(), ["Video broken", "Video open", "Video soon"]);
}

#[test]
fn one_that_was_taken_out_of_the_queue_does_not_come_back() {
    let site = uploads(["kept", "dropped"].map(|name| (name, json!({"held": true}))));
    let server = Server::subscribed(site, &[]);
    let press = |button: &str, name: &str| {
        let uid = server.download(name).unwrap()["uid"].take();
        assert_eq!(server.post(button, json!({"download_uid": uid}))["success"], true, "{button} {name}");
    };
    press("pauseDownload", "dropped");
    press("clearDownload", "dropped");
    assert_eq!(server.archived(), ["dropped"]);

    server.check();
    assert!(server.download("dropped").is_none() && server.download("kept").is_some());
    let (videos, playlists) = uploads(["kept", "dropped"].map(|name| (name, json!({}))));
    site::set(&server.app.root, videos, playlists);
    server.settled();
    assert_eq!(server.titles(), ["Video kept"]);
}
