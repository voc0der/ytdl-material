//! The controls of the database page: checking a connection string, and moving the library from the
//! local database to another and back while the server keeps answering.

use crate::harness::{App, Folder, HERE, sorted, text};
use crate::site::{self, watch};
use mongodb::bson::{Document, doc};
use serde_json::{Value, json};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::{Mutex, MutexGuard, PoisonError};
use tokio::runtime::Runtime;

fn files() -> Value {
    json!({"files": [
        {"uid": "first-file", "title": "First", "isAudio": false, "registered": 1},
        {"uid": "second-file", "title": "Second", "isAudio": false, "registered": 2},
    ]})
}

fn titles(app: &App) -> Vec<String> {
    let files = app.post("/api/getAllFiles").json(json!({})).ok();
    let title = |file: &Value| format!("{}:{}", text(&file["uid"]), text(&file["title"]));
    sorted(files["files"].as_array().unwrap().iter().map(title).collect())
}

/// Changes the title of the second file.
fn rename(app: &App, title: &str) {
    let renamed = json!({"uid": "second-file", "change_obj": {"title": title}});
    assert_eq!(app.post("/api/updateFile").json(renamed).ok(), json!({"success": true}));
}

#[test]
fn it_stays_with_the_database_it_has_when_there_is_no_other() {
    let nowhere = "mongodb://127.0.0.1:1/ytdl?serverSelectionTimeoutMS=200";
    let env = [
        ("ytdl_remote_db_type", "mongo"),
        ("ytdl_mongodb_connection_string", nowhere),
        ("ytdl_db_migrate", "postgres"),
    ];
    let app = App::prepared(&env, |root| {
        root.write_json("appdata/local_db.json", &files());
    });
    app.logged("ytdl_db_migrate does nothing while the local DB is in use.");
    let current = || app.get("/api/getDBInfo").ok()["current_db_type"].take();

    let checked = app.post("/api/testConnectionString").json(json!({"connection_string": nowhere})).ok();
    assert_eq!(checked, json!({"success": false, "error": "Connection string failed."}));
    let to_itself = app.post("/api/transferDB").json(json!({"local_to_remote": false})).ok();
    let error = "Failed to transfer DB as it cannot transition into its current status: Local DB";
    assert_eq!(to_itself, json!({"success": false, "error": error}));
    assert_eq!(app.post("/api/transferDB").json(json!({"local_to_remote": true})).ok()["success"], false);
    app.post("/api/testConnectionString").json(json!({"connection_string": "mysql://a/b"})).ok();
    // What is no backup is not restored.
    app.root.write("appdata/db_backup/local_db.json.1700000000.bak", r#"{"other": []}"#);
    let restored = app.post("/api/restoreDBBackup").json(json!({"file_name": "local_db.json.1700000000.bak"})).ok();
    assert_eq!(restored["success"], false);

    assert_eq!(current(), "local");
    assert_eq!(titles(&app), ["first-file:First", "second-file:Second"]);
}

/// How many records a database holds, which are removed when `clear` is set.
async fn records(address: &str, clear: bool) -> u64 {
    let mut count = 0;
    if address.starts_with("mongodb") {
        let client = mongodb::Client::with_uri_str(address).await.unwrap();
        let database = client.database("ytdl_material");
        for name in database.list_collection_names().await.unwrap() {
            let collection = database.collection::<Document>(&name);
            count += collection.count_documents(doc! {}).await.unwrap();
            if clear {
                collection.delete_many(doc! {}).await.unwrap();
            }
        }
        return count;
    }
    let (client, connection) = tokio_postgres::connect(address, tokio_postgres::NoTls).await.unwrap();
    tokio::spawn(connection);
    let tables = "SELECT table_name::text FROM information_schema.tables WHERE table_schema = 'public'";
    for row in client.query(tables, &[]).await.unwrap() {
        let table: String = row.get(0);
        let counted: i64 = client.query_one(&format!("SELECT count(*) FROM {table}"), &[]).await.unwrap().get(0);
        count += counted as u64;
        if clear {
            client.batch_execute(&format!("TRUNCATE {table}")).await.unwrap();
        }
    }
    count
}

/// The databases named in `YTDL_TEST_DATABASES`, by their address. One that holds anything is left
/// alone, as a move replaces all of it.
struct Databases {
    addresses: Vec<String>,
    runtime: Runtime,
    /// The tests share them.
    _turn: MutexGuard<'static, ()>,
}

impl Databases {
    fn named() -> Option<Self> {
        static TURN: Mutex<()> = Mutex::new(());
        let turn = TURN.lock().unwrap_or_else(PoisonError::into_inner);
        let addresses = std::env::var("YTDL_TEST_DATABASES").ok()?;
        let addresses: Vec<String> = addresses.split_whitespace().map(String::from).collect();
        let runtime = Runtime::new().unwrap();
        for address in &addresses {
            assert_eq!(runtime.block_on(records(address, false)), 0, "{address} is not empty");
        }
        Some(Self { addresses, runtime, _turn: turn })
    }

    /// Empties one, and gives how many records it held.
    fn clear(&self, address: &str) -> u64 {
        self.runtime.block_on(records(address, true))
    }

    /// Runs statements on PostgreSQL, past the server.
    fn execute(&self, address: &str, statements: &str) {
        self.runtime.block_on(async {
            let (client, connection) = tokio_postgres::connect(address, tokio_postgres::NoTls).await.unwrap();
            tokio::spawn(connection);
            client.batch_execute(statements).await.unwrap();
        });
    }

    /// Has PostgreSQL refuse to change a table's records, all or some, until this is dropped.
    fn refuse<'a>(&'a self, address: &'a str, table: &str, some: &str) -> Refusal<'a> {
        let refusal = Refusal(self, address);
        self.execute(
            address,
            &format!(
                "CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS \
                 $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$; \
                 CREATE TRIGGER refuse BEFORE UPDATE ON {table} FOR EACH ROW {some} EXECUTE FUNCTION refuse()"
            ),
        );
        refusal
    }
}

struct Refusal<'a>(&'a Databases, &'a str);

impl Drop for Refusal<'_> {
    fn drop(&mut self) {
        self.0.execute(self.1, "DROP FUNCTION IF EXISTS refuse() CASCADE");
    }
}

impl Drop for Databases {
    /// They were empty before, so what is in them when a test fails is its own.
    fn drop(&mut self) {
        if std::thread::panicking() {
            for address in &self.addresses {
                self.clear(address);
            }
        }
    }
}

/// What the settings call a database, the setting it is given by, and its name.
fn about(address: &str) -> (&'static str, &'static str, &'static str) {
    match address.starts_with("mongodb") {
        true => ("mongo", "ytdl_mongodb_connection_string", "MongoDB"),
        false => ("postgres", "ytdl_postgresdb_connection_string", "PostgreSQL"),
    }
}

/// A settings file in a folder of its own, with changes to what it says of the database.
fn own_settings(change: impl FnOnce(&mut Value)) -> (Folder, String) {
    let folder = Folder::new();
    let settings = fs::read_to_string(Path::new(HERE).join("appdata/default.json")).unwrap();
    let mut settings: Value = serde_json::from_str(&settings).unwrap();
    change(&mut settings["YtdlMaterial"]["Database"]);
    let path = folder.write_json("default.json", &settings);
    (folder, path.to_str().unwrap().to_owned())
}

/// Keeps the settings in a folder from being changed, or lets them be again. Says whether it could:
/// it does not keep the administrator of the system from anything.
fn lock(folder: &Folder, on: bool) -> bool {
    let mode = |name: &str, mode| fs::set_permissions(folder.at(name), PermissionsExt::from_mode(mode)).unwrap();
    mode("default.json", if on { 0o444 } else { 0o644 });
    mode("", if on { 0o555 } else { 0o755 });
    !on || fs::File::options().append(true).open(folder.at("default.json")).is_err()
}

#[test]
fn the_library_moves_to_another_database_and_back() {
    let Some(databases) = Databases::named() else { return };
    for address in &databases.addresses {
        let (kind, setting, label) = about(address);
        let app = App::prepared(&[("ytdl_remote_db_type", kind), (setting, address)], |root| {
            root.write_json("appdata/local_db.json", &files());
        });
        let move_to = |remote: bool| {
            let moved = app.post("/api/transferDB").json(json!({"local_to_remote": remote})).ok();
            assert_eq!((&moved["success"], &moved["error"]), (&json!(true), &json!("")), "{address}");
            let saved = app.root.read_json("appdata/default.json");
            assert_eq!(saved["YtdlMaterial"]["Database"]["use_local_db"], !remote);
            app.get("/api/getDBInfo").ok()
        };

        let info = move_to(true);
        assert_eq!(info["current_db_label"], label);
        assert_eq!(info["stats_by_table"]["files"]["records_count"], 2);
        assert_eq!(titles(&app), ["first-file:First", "second-file:Second"]);
        for (search, found) in [("SECOND", 1), ("ir", usize::from(kind != "mongo"))] {
            let listed = app.post("/api/getAllFiles").json(json!({"text_search": search})).ok();
            assert_eq!(listed["file_count"], found, "{label}: {search}");
        }

        // A backup is one of the database in use, and goes back into it.
        app.post("/api/runTask").json(json!({"task_key": "backup_local_db"})).expect(200);
        rename(&app, "Renamed there");
        let backups = app.post("/api/getDBBackups").json(json!({})).ok();
        let restored = app.post("/api/restoreDBBackup").json(json!({"file_name": backups["db_backups"][0]["name"]}));
        assert_eq!(restored.ok()["success"], true);
        assert_eq!(titles(&app), ["first-file:First", "second-file:Second"]);

        rename(&app, "Renamed there");
        assert_eq!(move_to(false)["current_db_type"], "local");
        assert_eq!(titles(&app), ["first-file:First", "second-file:Renamed there"]);
        assert!(databases.clear(address) >= 2);

        // Which one to use has to be saved, or the next start would go back to the other.
        drop(app);
        let (folder, settings) = own_settings(|_| ());
        let app = App::with(&[("ytdl_remote_db_type", kind), (setting, address), ("YTDL_CONFIG_PATH", &settings)]);
        if lock(&folder, true) {
            let moved = app.post("/api/transferDB").json(json!({"local_to_remote": true})).ok();
            lock(&folder, false);
            assert_eq!(moved["success"], false);
            app.logged("which database to use could not be saved");
        }
        drop(app);
        databases.clear(address);
    }
}

/// Many scripts have no spaces between words, and Korean writes endings onto them.
#[test]
fn a_word_is_found_inside_a_phrase() {
    let Some(databases) = Databases::named() else { return };
    let file = |uid: &str, title: &str, uploader: &str| json!({"uid": uid, "title": title, "uploader": uploader});
    let files = json!({"files": [
        file("chinese", "天氣預報說明天下雨，記得帶傘：「真的嗎？」", "每日氣象台"),
        file("japanese", "今日のニュースまとめ (1)", "News"),
        file("korean", "오늘의 날씨는 맑음", "News"),
        file("thai", "พยากรณ์อากาศวันพรุ่งนี้", "สถานีข่าวเช้า"),
        file("lao", "ພະຍາກອນອາກາດມື້ອື່ນ", "News"),
        file("khmer", "ការព្យាករណ៍អាកាសធាតុថ្ងៃស្អែក", "News"),
        file("burmese", "မနက်ဖြန်မိုးလေဝသခန့်မှန်းချက်", "News"),
        file("tibetan", "སང་ཉིན་གྱི་གནམ་གཤིས་སྔོན་བརྡ", "News"),
        file("yi", "ꆈꌠꁱꂷ", "News"),
        file("english", "Weather - tomorrow", "News"),
    ]});
    for address in &databases.addresses {
        let (kind, setting, label) = about(address);
        let env = [("ytdl_use_local_db", "false"), ("ytdl_remote_db_type", kind), (setting, address)];
        let app = App::prepared(&env, |root| {
            root.write_json("appdata/local_db.json", &files);
        });
        let finds = |search: &str, uids: &[&str]| {
            let listed = app.post("/api/getAllFiles").json(json!({"text_search": search})).ok();
            let found = listed["files"].as_array().unwrap().iter().map(|file| text(&file["uid"])).collect();
            assert_eq!(sorted::<String>(found), uids, "{label}: {search}");
            assert_eq!(listed["file_count"], uids.len(), "{label}: {search}");
        };
        finds("明天", &["chinese"]);
        finds("ニュースまとめ (1", &["japanese"]);
        finds("날씨", &["korean"]);
        finds("อากาศ", &["thai"]);
        finds("ອາກາດ", &["lao"]);
        finds("អាកាសធាតុ", &["khmer"]);
        finds("မိုးလေဝသ", &["burmese"]);
        finds("གནམ་གཤིས", &["tibetan"]);
        finds("ꁱꂷ", &["yi"]);
        finds("昨天", &[]);
        if kind == "mongo" {
            // Its search is for any of the words, and in the uploader too.
            finds("氣象", &["chinese"]);
            finds("ข่าว", &["thai"]);
            finds("明天 - 날씨", &["chinese", "korean"]);
            finds("WEATHER 明天", &["chinese", "english"]);
            finds("weather อากาศ ອາກາດ", &["english", "lao", "thai"]);
        }
        drop(app);
        databases.clear(address);
    }
}

/// Turned on in the settings of an install that had the local one, as with a new container.
#[test]
fn an_empty_database_is_filled_from_the_local_one_as_the_server_starts() {
    let Some(databases) = Databases::named() else { return };
    for address in &databases.addresses {
        let (kind, setting, label) = about(address);
        let env = [("ytdl_use_local_db", "false"), ("ytdl_remote_db_type", kind), (setting, address)];
        let app = App::prepared(&env, |root| {
            root.write_json("appdata/local_db.json", &files());
        });
        assert_eq!(app.get("/api/getDBInfo").ok()["current_db_label"], label);
        assert_eq!(titles(&app), ["first-file:First", "second-file:Second"]);
        assert_eq!(app.root.list("appdata/db_backup").len(), 1);
        rename(&app, "Renamed there");
        let (_, root) = app.stop();

        // Only an empty one is: what is in it by now stays.
        let app = App::start_in(root, &env).unwrap_or_else(|error| panic!("{error}"));
        assert_eq!(titles(&app), ["first-file:First", "second-file:Renamed there"]);
        drop(app);
        databases.clear(address);
    }
}

#[test]
fn everything_is_copied_from_one_kind_of_database_to_the_other() {
    let Some(databases) = Databases::named() else { return };
    let of = |kind| databases.addresses.iter().find(|address| about(address).0 == kind);
    let (Some(postgres), Some(mongo)) = (of("postgres"), of("mongo")) else { return };
    let connections = [("ytdl_use_local_db", "false"), (about(postgres).1, postgres), (about(mongo).1, mongo)];
    let start = |root, more: &[(&str, &str)]| App::start_in(root, &[&connections, more].concat());
    let app = App::prepared(&[&connections[..], &[("ytdl_remote_db_type", "postgres")]].concat(), |root| {
        root.write_json("appdata/local_db.json", &files());
    });
    let (_, root) = app.stop();
    fs::remove_file(root.at("appdata/local_db.json")).unwrap();

    let app = start(root, &[("ytdl_db_migrate", "MongoDB")]).unwrap_or_else(|error| panic!("{error}"));
    assert_eq!(app.get("/api/getDBInfo").ok()["current_db_label"], "MongoDB");
    assert_eq!(titles(&app), ["first-file:First", "second-file:Second"]);
    let tested = app.post("/api/testConnectionString").json(json!({"connection_string": postgres})).ok();
    assert_eq!(tested, json!({"success": true, "error": ""}));
    // The settings are of the new one, and the old one still has everything.
    let saved = app.root.read_json("appdata/default.json")["YtdlMaterial"]["Database"].take();
    assert_eq!((&saved["remote_db_type"], &saved["db_migrate"]), (&json!("mongo"), &json!("")));
    let (_, root) = app.stop();

    // It is not done over something, and neither with one of them missing.
    let fails = |started: Result<App, String>, why: &str| {
        let error = started.err().unwrap_or_else(|| panic!("It started without: {why}"));
        assert!(error.contains(why), "{error}");
    };
    fails(start(root, &[("ytdl_db_migrate", "postgres")]), "the PostgreSQL database already contains data");
    let without = [("ytdl_use_local_db", "false"), (about(mongo).1, mongo), ("ytdl_db_migrate", "postgres")];
    fails(App::try_start(&without, |_| ()), "requires both");
    assert!(databases.clear(postgres) >= 2);
    // Settings that cannot be changed name the old one still.
    let (folder, settings) = own_settings(|database| {
        database["use_local_db"] = json!(false);
        database["mongodb_connection_string"] = json!(mongo);
        database["postgresdb_connection_string"] = json!(postgres);
        database["db_migrate"] = json!("postgres");
    });
    if lock(&folder, true) {
        let started = App::try_start(&[("YTDL_CONFIG_PATH", &settings)], |_| ());
        lock(&folder, false);
        fails(started, "is complete, but could not be saved in the settings");
        assert!(databases.clear(postgres) >= 2);
    }
    // PostgreSQL has no text with this character in it.
    databases.runtime.block_on(async {
        let client = mongodb::Client::with_uri_str(mongo).await.unwrap();
        let files = client.database("ytdl_material").collection::<Document>("files");
        files.insert_one(doc! {"uid": "third-file", "title": "a\0b"}).await.unwrap();
    });
    let migrate = [&connections[..], &[("ytdl_db_migrate", "postgres")]].concat();
    fails(App::try_start(&migrate, |_| ()), "failed, and left MongoDB as it was");
    databases.clear(postgres);
    assert!(databases.clear(mongo) >= 2);
}

#[test]
fn it_does_not_start_without_the_database_it_is_set_to() {
    let nowhere = "postgres://ytdl@127.0.0.1:1/ytdl";
    let env = [("ytdl_use_local_db", "false"), ("ytdl_postgresdb_connection_string", nowhere)];
    let error = App::try_start(&env, |root| {
        root.write_json("appdata/local_db.json", &files());
    });
    assert!(error.err().unwrap().contains("Startup failed"));
}

#[test]
fn changes_that_the_database_refuses_are_told_of() {
    let Some(databases) = Databases::named() else { return };
    let Some(address) = databases.addresses.iter().find(|address| about(address).0 == "postgres") else { return };
    let (kind, setting, _) = about(address);
    let env = [("ytdl_use_local_db", "false"), ("ytdl_remote_db_type", kind), (setting, address)];
    let songs = |held: bool| json!({"one": {"held": held}, "aaaaaaaaaaa": {"held": held}});
    let list = json!({"PLaaaaaaaaaa": ["aaaaaaaaaaa"]});
    let app = App::prepared(&env, |root| {
        site::install(root);
        site::set(root, songs(true), list.clone());
        let file = |uid: &str, of: Value| json!({"uid": uid, "title": uid, "path": format!("video/{uid}.mp4"), "isAudio": false, "sub_id": of});
        let database = json!({
            "files": [file("of-it", json!("s")), file("own", Value::Null)],
            "subscriptions": [{"id": "s", "name": "Channel", "url": "https://example.com/c", "type": "video",
                "paused": true}],
            "playlists": [{"id": "p", "name": "Channel", "uids": ["of-it", "own"], "source_sub_id": "s"}],
        });
        root.write_json("appdata/local_db.json", &database);
    });
    let post = |route: &str, body: Value| app.post(&format!("/api/{route}")).json(body).ok();

    // How far a download is may be lost.
    let some = "WHEN (NEW.doc ->> 'finished' = 'false' AND NEW.doc -> 'percent_complete' IS DISTINCT FROM \
                OLD.doc -> 'percent_complete')";
    let refusal = databases.refuse(address, "download_queue", some);
    let uid = post("downloadFile", json!({"url": watch("one")}))["download"]["uid"].take();
    app.logged(&format!("Could not note how far download {} is: ", text(&uid)));
    site::set(&app.root, songs(false), list.clone());
    let download = || post("download", json!({"download_uid": uid}))["download"].take();
    app.wait("it ends", || download()["finished"] == true);
    assert_eq!(download()["error"], Value::Null);
    drop(refusal);

    // A synced playlist gets what it can the next time.
    site::set(&app.root, songs(true), list.clone());
    let link = "https://www.youtube.com/playlist?list=PLaaaaaaaaaa";
    let task = post("syncYouTubePlaylist", json!({"url": link, "type": "video"}))["task_key"].take();
    let state = || post("getTask", json!({"task_key": task}))["task"].take();
    let is_fetched = |call: &Vec<String>| {
        call.iter().any(|argument| argument.contains("aaaaaaaaaaa")) && !call.contains(&"--dump-json".into())
    };
    app.wait("its song is downloaded", || site::calls(&app.root).iter().any(is_fetched));
    let refusal = databases.refuse(address, "youtube_playlists", "");
    site::set(&app.root, songs(false), list);
    app.logged("Could not give download ");
    app.wait("the sync ends", || state()["running"] == false);
    drop(refusal);
    let run = |task: &Value| {
        let before = state()["last_ran"].take();
        assert_eq!(post("runTask", json!({"task_key": task}))["success"], true);
        app.wait("the sync ends", || state()["running"] == false && state()["last_ran"] != before);
        state()["error"].take()
    };
    assert_eq!(run(&task), Value::Null);
    databases.execute(address, "TRUNCATE youtube_playlists");
    assert!(text(&run(&task)).contains("playlist is no longer synced."));

    // A subscription ends, whatever becomes of its playlist.
    let refusal = databases.refuse(address, "playlists", "");
    app.post("/api/unsubscribe").json(json!({"sub_id": "s", "deleteMode": false})).send();
    app.logged("Could not release the playlists of subscription s: ");
    assert_eq!(post("getSubscriptions", json!({}))["subscriptions"], json!([]));
    drop(refusal);

    drop(app);
    databases.clear(address);
}
