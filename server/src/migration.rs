//! Installs from before 4.3 kept their records in `db.json` and `users.json`. This moves them
//! into the database, once.

use crate::app::App;
use crate::db::{Db, Filter};
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::jsonfile::JsonFile;
use crate::log;
use serde_json::{Map, Value, json};

const FLAGS: [&str; 2] = ["simplified_db_migration_complete", "new_db_system_migration_complete"];
/// What somebody made, as opposed to what the server writes by itself.
const LIBRARY: [&str; 5] = ["files", "playlists", "categories", "subscriptions", "users"];

/// Whether there is a record in it. The defaults of such a file hold none.
fn holds_records(value: &Value) -> bool {
    match value {
        Value::Array(items) => !items.is_empty(),
        Value::Object(fields) => fields.values().any(holds_records),
        _ => false,
    }
}

/// The records of a kind. Before 4.2 there was one list of videos and one of audio.
fn records(holder: &Value, name: &str) -> Vec<Value> {
    let found = holder.value(name);
    match (found.field("video"), found.field("audio")) {
        (Some(Value::Array(video)), Some(Value::Array(audio))) => [video.as_slice(), audio].concat(),
        _ => holder.list(name).to_vec(),
    }
}

/// Records that are kept by their name, as a list.
fn keyed(records: &Value) -> Vec<Value> {
    let with_key = |(key, record): (&String, &Value)| {
        let mut keyed = json!({"key": key});
        for (name, value) in record.as_object().into_iter().flatten() {
            keyed[name] = value.clone();
        }
        keyed
    };
    records.as_object().into_iter().flatten().map(with_key).collect()
}

fn set_all(records: &mut [Value], name: &str, value: Option<&Value>) {
    let Some(value) = value else { return };
    for record in records.iter_mut().filter(|record| record.is_object()) {
        record[name] = value.clone();
    }
}

/// The tables of the database with what was kept in the two files.
fn tables(db: &Value, users: &Value) -> Map<String, Value> {
    let kinds = ["files", "playlists", "categories", "subscriptions"];
    let mut found = kinds.map(|kind| records(db, kind));
    let mut accounts = users.list("users").to_vec();
    for account in &mut accounts {
        for (kind, all) in kinds.iter().zip(&mut found) {
            let mut own = records(account, kind);
            set_all(&mut own, "user_uid", account.field("uid"));
            all.extend(own);
            js::remove_path(account, kind);
        }
    }
    let [mut files, playlists, categories, mut subscriptions] = found;
    for subscription in &mut subscriptions {
        let mut videos = subscription.list("videos").to_vec();
        set_all(&mut videos, "sub_id", subscription.field("id"));
        set_all(&mut videos, "user_uid", subscription.field("user_uid").filter(|owner| js::truthy(owner)));
        files.extend(videos);
        js::remove_path(subscription, "videos");
    }
    [
        ("files", files),
        ("playlists", playlists),
        ("categories", categories),
        ("subscriptions", subscriptions),
        ("users", accounts),
        ("roles", keyed(&users.value("roles"))),
        ("downloads", keyed(&db.value("downloads"))),
    ]
    .into_iter()
    .map(|(name, records)| (name.to_string(), records.into()))
    .collect()
}

async fn has_library(db: &Db) -> Result<bool> {
    for table in LIBRARY {
        if db.count(table, &Filter::all()).await? > 0 {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Copies one of the files, with who may read it.
fn back_up(name: &str, backup: &str) -> Result<()> {
    let backup = format!("appdata/{backup}.{}.bak", js::to_text(&js::now_seconds()));
    std::fs::copy(format!("appdata/{name}"), &backup)
        .map(drop)
        .map_err(|error| Error::from(error).context(format!("Could not write {backup}")))
}

/// Moves the records, if there are any that were not moved yet. The files keep theirs, and say
/// that it is done. When it fails, the database is left as it was, for the next start to try.
pub async fn run(app: &App, db_file: &JsonFile) -> Result<()> {
    if FLAGS.iter().all(|flag| js::truthy(&db_file.get(flag))) {
        return Ok(());
    }
    let (db, users) = (db_file.view(Value::clone), app.users_file.view(Value::clone));
    let has_records =
        LIBRARY[..4].iter().any(|kind| holds_records(&db.value(kind))) || holds_records(&users.value("users"));
    if has_records {
        if has_library(&app.db).await? {
            // As when db.json went missing, and the accounts from before stayed in users.json.
            log::error(
                "Skipped migration 4.2->4.3+: the database already holds a library, which it would replace. The \
                 records from before 4.3 stay in appdata/db.json and appdata/users.json.",
            );
        } else {
            log::info("Beginning migration: 4.2->4.3+");
            back_up("db.json", "db.json")?;
            back_up("users.json", "users_db.json")?;
            let moved = app.db.adopt(tables(&db, &users)).await;
            moved.map_err(|error| error.context("Migration failed: 4.2->4.3+"))?;
            log::info("4.2->4.3+ migration complete!");
        }
    }
    db_file.change(|data| {
        for flag in FLAGS {
            data.insert(flag.into(), true.into());
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_hold_no_records() {
        assert!(!holds_records(&json!({"video": [], "audio": []})) && !holds_records(&json!([])));
        assert!(!holds_records(&json!(null)) && holds_records(&json!({"video": [], "audio": [{}]})));
    }

    #[test]
    fn records_get_their_owner_and_their_subscription() {
        let db = json!({
            "files": {"video": [{"uid": "a"}], "audio": [{"uid": "b"}]},
            "subscriptions": [{"id": "s", "videos": [{"uid": "c"}]}],
            "downloads": {"session": {"x": 1}},
        });
        let users = json!({
            "users": [{
                "uid": "ann", "name": "ann", "files": [{"uid": "d"}], "playlists": {"video": [{"id": "p"}], "audio": []},
                "subscriptions": [{"id": "t", "videos": [{"uid": "e"}]}],
            }],
            "roles": {"admin": {"permissions": ["settings"]}},
        });
        let tables = tables(&db, &users);
        let expected = json!([
            {"uid": "a"}, {"uid": "b"}, {"uid": "d", "user_uid": "ann"}, {"uid": "c", "sub_id": "s"},
            {"uid": "e", "sub_id": "t", "user_uid": "ann"},
        ]);
        assert_eq!(tables["files"], expected);
        assert_eq!(tables["playlists"], json!([{"id": "p", "user_uid": "ann"}]));
        assert_eq!(tables["subscriptions"], json!([{"id": "s"}, {"id": "t", "user_uid": "ann"}]));
        assert_eq!(tables["users"], json!([{"uid": "ann", "name": "ann"}]));
        assert_eq!(tables["roles"], json!([{"key": "admin", "permissions": ["settings"]}]));
        assert_eq!(tables["downloads"], json!([{"key": "session", "x": 1}]));
    }

    #[test]
    fn a_file_that_cannot_be_copied_is_said_so() {
        let error = back_up("no-such-file.json", "no-such-file").unwrap_err();
        assert!(error.message.starts_with("Could not write appdata/no-such-file."), "{error}");
    }
}
