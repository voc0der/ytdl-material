//! The controls of the database page: checking a connection string, and moving the library from the
//! local database to another and back while the server keeps answering.

use crate::harness::{App, sorted, text};
use mongodb::bson::{Document, doc};
use serde_json::{Value, json};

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

#[test]
fn it_stays_with_the_database_it_has_when_there_is_no_other() {
    let nowhere = "mongodb://127.0.0.1:1/ytdl?serverSelectionTimeoutMS=200";
    let env = [("ytdl_remote_db_type", "mongo"), ("ytdl_mongodb_connection_string", nowhere)];
    let app = App::prepared(&env, |root| {
        root.write_json("appdata/local_db.json", &files());
    });
    let current = || app.get("/api/getDBInfo").ok()["current_db_type"].take();

    let checked = app.post("/api/testConnectionString").json(json!({"connection_string": nowhere})).ok();
    assert_eq!(checked, json!({"success": false, "error": "Connection string failed."}));
    let to_itself = app.post("/api/transferDB").json(json!({"local_to_remote": false})).ok();
    let error = "Failed to transfer DB as it cannot transition into its current status: Local DB";
    assert_eq!(to_itself, json!({"success": false, "error": error}));
    assert_eq!(app.post("/api/transferDB").json(json!({"local_to_remote": true})).ok()["success"], false);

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

/// On every database named in `YTDL_TEST_DATABASES`, by its address. One that holds anything is
/// left alone, as a move replaces all of it.
#[test]
fn the_library_moves_to_another_database_and_back() {
    let Ok(databases) = std::env::var("YTDL_TEST_DATABASES") else { return };
    let runtime = tokio::runtime::Runtime::new().unwrap();
    for address in databases.split_whitespace() {
        assert_eq!(runtime.block_on(records(address, false)), 0, "{address} is not empty");
        let (kind, setting, label) = match address.starts_with("mongodb") {
            true => ("mongo", "ytdl_mongodb_connection_string", "MongoDB"),
            false => ("postgres", "ytdl_postgresdb_connection_string", "PostgreSQL"),
        };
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

        let renamed = json!({"uid": "second-file", "change_obj": {"title": "Renamed there"}});
        assert_eq!(app.post("/api/updateFile").json(renamed).ok(), json!({"success": true}));
        assert_eq!(move_to(false)["current_db_type"], "local");
        assert_eq!(titles(&app), ["first-file:First", "second-file:Renamed there"]);
        assert!(runtime.block_on(records(address, true)) >= 2);
    }
}
