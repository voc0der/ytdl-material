//! Sharing on a server with accounts: the setting, the routes that make and list links, and what
//! somebody without an account can open. A burn link opens once.

use crate::harness::{App, Call, Sample, list, text};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::thread::{self, sleep};
use std::time::Duration;

/// What is sent for everything under `/s/burn` that is not a link that still works.
const REFUSED: &str =
    "HTTP/1.1 404 Not Found\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
const NO_SUCH_LINK: &str = "/s/burn/AAAAAAAAAAAAAAAAAAAAAA";

const ADMIN: usize = 0;
const ALICE: usize = 1;
const BOB: usize = 2;

struct Server {
    app: App,
    /// The sessions of admin, alice and bob, and the one file of each.
    tokens: [String; 3],
    files: [String; 3],
}

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// The address of a link's media.
fn media(link: &str) -> String {
    link.replace("/s/burn/", "/s/burn/media/")
}

impl Server {
    fn start(burn_links: bool) -> Self {
        let app = App::with(&[("ytdl_multi_user_mode", "true"), ("ytdl_max_concurrent_downloads", "0")]);
        let tokens = ["admin", "alice", "bob"].map(|name| {
            let info = json!({"id": name, "title": format!("of {name}")});
            app.root.add_sample(&format!("users/{name}/video"), Sample::Video, name, info);
            app.join(name)
        });
        app.post("/api/runTask").jwt(&tokens[ADMIN]).json(json!({"task_key": "missing_db_records"})).expect(200);
        let file = |token: &String| text(&app.get("/api/getMp4s").jwt(token).ok()["mp4s"][0]["uid"]);
        let server = Self { files: tokens.each_ref().map(file), app, tokens };
        if burn_links {
            server.set("Extra", "allow_burn_links", json!(true));
        }
        server
    }

    fn post(&self, who: usize, route: &str, body: Value) -> Call<'_> {
        self.app.post(route).jwt(&self.tokens[who]).json(body)
    }

    fn set(&self, group: &str, setting: &str, value: Value) {
        let mut config = self.app.get("/api/config").jwt(&self.tokens[ADMIN]).ok()["config_file"].take();
        config["YtdlMaterial"][group][setting] = value;
        let saved = self.post(ADMIN, "/api/setConfig", json!({"new_config_file": config})).ok();
        assert_eq!(saved, json!({"success": true}));
    }

    /// Makes a burn link to the file of whoever asks.
    fn burn_link(&self, who: usize) -> String {
        let made = self.post(who, "/api/createBurnLink", json!({"uid": self.files[who]})).ok();
        format!("/{}", text(&made["link_path"]))
    }

    /// Opens a link's page, and gives the cookie it comes with.
    fn ask(&self, link: &str) -> String {
        self.app.get(link).expect(200).header("set-cookie").split(';').next().unwrap().to_owned()
    }

    fn links(&self, who: usize, body: Value) -> Value {
        self.post(who, "/api/getSharedLinks", body).ok()["links"].take()
    }

    /// Everything the server sends, but for the time, until it closes the connection.
    fn raw(&self, method: &str, target: &str, headers: &[String], body: &str) -> String {
        let mut stream = TcpStream::connect(self.app.url.trim_start_matches("http://")).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let headers: String = headers.iter().map(|header| format!("{header}\r\n")).collect();
        write!(stream, "{method} {target} HTTP/1.1\r\nHost: localhost\r\n{headers}\r\n{body}").unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap_or_else(|error| panic!("{method} {target} was left open: {error}"));
        let (head, body) = answer.split_once("\r\n\r\n").unwrap();
        // The order of headers means nothing.
        let mut lines: Vec<_> = head.split("\r\n").filter(|line| !line.to_lowercase().starts_with("date: ")).collect();
        lines[1..].sort_by_key(|line| line.to_lowercase());
        format!("{}\r\n\r\n{body}", lines.join("\r\n"))
    }

    fn refuses(&self, method: &str, target: &str, headers: &[String], body: &str) {
        let answer = self.raw(method, target, headers, body);
        assert!(answer.eq_ignore_ascii_case(REFUSED), "{method} {target} answered {answer:?}");
    }
}

#[test]
fn they_are_off_until_they_are_turned_on() {
    let server = Server::start(false);

    server.post(ALICE, "/api/createBurnLink", json!({"uid": server.files[ALICE]})).expect(403);
    server.app.get(NO_SUCH_LINK).expect(404);
}

#[test]
fn one_opens_for_somebody_without_an_account_once() {
    let server = Server::start(true);
    let app = &server.app;
    let alices = &server.files[ALICE];
    for route in ["/api/createBurnLink", "/api/getSharedLinks", "/api/deleteSharedLink"] {
        app.post(route).json(json!({"uid": alices})).expect(401);
    }
    server.post(BOB, "/api/createBurnLink", json!({"uid": alices})).expect(404);
    let link = server.burn_link(ALICE);

    let page = app.get(&link).expect(200);
    assert!(!page.header("ratelimit-limit").is_empty());
    let cookie = page.header("set-cookie").split(';').next().unwrap();
    app.post(&link).set("Cookie", cookie).expect(303);
    app.get(&link).set("Cookie", cookie).expect(200);
    let part = app.get(&media(&link)).set("Cookie", cookie).set("Range", "bytes=0-9").expect(206);
    // Not counted with the rest: a player asks for many parts.
    assert_eq!(part.header("ratelimit-limit"), "");

    app.get(&link).expect(404);
    app.get(&media(&link)).expect(404);
    // It opened that page and no more: not the file in the app, nor its ordinary link.
    app.post("/api/getFile").set("Cookie", cookie).json(json!({"uid": alices, "uuid": "alice"})).expect(401);
    assert_eq!(server.links(ALICE, json!({})), json!([]));
}

#[test]
fn nothing_answers_under_their_address_but_links_that_still_work() {
    let server = Server::start(true);
    let (live, used) = (server.burn_link(ALICE), server.burn_link(ALICE));
    let cookie = server.ask(&used);
    server.app.post(&used).set("Cookie", &cookie).expect(303);
    let with_cookie = [format!("Cookie: {cookie}")];
    let none: &[String] = &[];

    for target in [
        "",
        "/",
        "?jwt=x",
        "/media",
        "/media/",
        "/short",
        "/%",
        "/%2e%2e/api/config",
        "/../../api/config",
        "/index.html",
    ] {
        server.refuses("GET", &format!("/s/burn{target}"), none, "");
    }
    server.refuses("POST", "/s/burn/", none, "");
    // No such link, as whoever and however it is asked for.
    for method in ["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS", "PATCH", "PROPFIND"] {
        server.refuses(method, NO_SUCH_LINK, none, "");
        server.refuses(method, &media(NO_SUCH_LINK), none, "");
    }
    let admin = &server.tokens[ADMIN];
    server.refuses("GET", &format!("{NO_SUCH_LINK}/"), none, "");
    server.refuses("GET", NO_SUCH_LINK, &[format!("Authorization: Bearer {admin}")], "");
    server.refuses("GET", &format!("{NO_SUCH_LINK}?jwt={}", admin.replace(' ', "%20")), none, "");
    server.refuses("GET", NO_SUCH_LINK, &with_cookie, "");
    // Bodies the app would complain about, and one that never comes.
    let broken = "{\"broken";
    let as_json = ["Content-Type: application/json".to_owned(), format!("Content-Length: {}", broken.len())];
    server.refuses("POST", NO_SUCH_LINK, &as_json, broken);
    server.refuses("POST", "/s/burn/", &as_json, broken);
    server.refuses("POST", NO_SUCH_LINK, &["Content-Length: 9999999999".to_owned()], "");
    // A used one, for anybody but the browser that used it.
    for method in ["GET", "HEAD", "POST"] {
        server.refuses(method, &used, none, "");
    }
    server.refuses("GET", &media(&used), none, "");
    // One that works, in any other way than it is meant to be opened.
    server.refuses("GET", &format!("{live}/"), none, "");
    server.refuses("GET", &format!("{live}/x"), none, "");
    server.refuses("GET", &media(&live), none, "");
    server.refuses("GET", &media(&live), &with_cookie, "");
    server.refuses("POST", &media(&live), none, "");
    for method in ["OPTIONS", "PUT", "DELETE", "PATCH"] {
        server.refuses(method, &live, none, "");
    }
    // Which left it as it was.
    server.app.get(&live).expect(200);

    server.set("Extra", "allow_burn_links", json!(false));
    server.refuses("GET", &live, none, "");
    server.refuses("GET", &used, &with_cookie, "");

    server.set("Extra", "allow_burn_links", json!(true));
    for link in list(&server.links(ALICE, json!({}))) {
        server.post(ALICE, "/api/deleteSharedLink", link.clone()).expect(200);
    }
    server.refuses("GET", &live, none, "");
}

#[test]
fn links_are_listed_and_removed_by_whose_they_are() {
    let server = Server::start(true);
    let bobs = &server.files[BOB];
    let shared = server.post(BOB, "/api/enableSharing", json!({"uid": bobs})).ok();
    assert_eq!(shared, json!({"success": true, "expires": null}));
    server.burn_link(ALICE);

    let own = server.links(BOB, json!({}));
    assert_eq!((list(&own).len(), &own[0]["id"], &own[0]["burn"]), (1, &json!(bobs), &json!(false)));
    server.post(BOB, "/api/getSharedLinks", json!({"all": true})).expect(403);
    let all = server.links(ADMIN, json!({"all": true}));
    let of = |link: &Value| (text(&link["title"]), text(&link["user_name"]), link["burn"] == true);
    let expected = [("of alice".into(), "alice".into(), true), ("of bob".into(), "bob".into(), false)];
    assert_eq!(list(&all).iter().map(of).collect::<Vec<_>>(), expected);

    for link in list(&all) {
        assert_eq!(server.post(ADMIN, "/api/deleteSharedLink", link.clone()).ok(), json!({"success": true}));
    }
    assert_eq!(server.links(ADMIN, json!({"all": true})), json!([]));
    server.app.get(&format!("/{}", text(&all[0]["link_path"]))).expect(404);
    server.app.post("/api/getFile").json(json!({"uid": bobs, "uuid": "bob"})).expect(401);

    // Those of an account go when it is deleted, and a new one of its name has none.
    let link = server.burn_link(BOB);
    assert_eq!(server.post(ADMIN, "/api/deleteUser", json!({"uid": "bob"})).ok(), json!({"success": true}));
    server.app.get(&link).expect(404);
    let account = json!({"userid": "bob", "username": "bob", "password": "bob-password"});
    server.post(ADMIN, "/api/auth/register", account).expect(200);
    let bob = server.app.login("bob");
    assert_eq!(server.app.post("/api/getSharedLinks").jwt(&bob).json(json!({})).ok()["links"], json!([]));
}

#[test]
fn a_share_ends_on_time() {
    let server = Server::start(false);
    let app = &server.app;
    let alices = &server.files[ALICE];
    let open = || app.post("/api/getFile").json(json!({"uid": alices, "uuid": "alice"}));
    let stream = || app.get("/api/stream").query("uid", alices).query("uuid", "alice");
    let share = |body: Value| server.post(ALICE, "/api/enableSharing", body);

    let expires = now() + 1500;
    let shared = share(json!({"uid": alices, "expires": expires})).ok();
    assert_eq!(shared, json!({"success": true, "expires": expires}));
    open().expect(200);
    stream().set("Range", "bytes=0-9").expect(206);
    sleep(Duration::from_millis((expires - now()).max(0) as u64 + 50));
    open().expect(401);
    stream().expect(401);
    share(json!({"uid": alices, "expires": now() - 1})).expect(400);
    open().expect(401);

    // The links there are get a date as soon as Settings puts a limit on them.
    assert_eq!(share(json!({"uid": alices})).ok(), json!({"success": true, "expires": null}));
    server.set("Extra", "share_expiry_days", json!(3));
    let expires = server.links(ALICE, json!({}))[0]["expires"].as_i64().unwrap();
    assert!((expires - (now() + 3 * 24 * 60 * 60 * 1000)).abs() < 10_000);
}

#[test]
fn too_many_requests_and_an_address_that_is_not_let_in_are_refused_the_same_way() {
    let server = Server::start(true);
    let link = server.burn_link(ALICE);
    server.app.get(&link).expect(200);

    thread::scope(|scope| {
        for _ in 0..10 {
            scope.spawn(|| (0..30).for_each(|_| drop(server.raw("GET", NO_SUCH_LINK, &[], ""))));
        }
    });
    server.refuses("GET", &link, &[], "");

    server.set("Host", "reverse_proxy_whitelist", json!("203.0.113.7"));
    server.app.get("/").expect(403);
    // The media, which is not counted.
    server.refuses("GET", &media(&link), &[], "");
}
