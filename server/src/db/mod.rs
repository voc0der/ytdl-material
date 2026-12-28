//! The database: a local file, PostgreSQL or MongoDB. Each holds the records in the form they have
//! had since before 1.5.0, when JavaScript wrote them.

mod filter;
mod local;
mod mongo;
mod postgres;
mod remote;

pub use filter::{Filter, Sort, Test, project};

use crate::config::Config;
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::{data, log};
use local::Local;
use remote::Remote;
use serde_json::{Map, Value, json};
use std::fs;
use std::path::Path;
use std::sync::{Arc, RwLock};

const BACKUP_FOLDER: &str = "appdata/db_backup";

/// Each table and what it declares: its primary key, field types and indexes.
pub fn tables() -> impl Iterator<Item = (&'static str, &'static Value)> {
    data::TABLES.as_object().expect("tables are an object").iter().map(|(name, meta)| (name.as_str(), meta))
}

/// Sets each field, where a dotted one is inside another.
fn assign(record: &mut Map<String, Value>, changes: &Value) {
    for (field, value) in changes.as_object().into_iter().flatten().filter(|(field, _)| *field != "_id") {
        js::set_path(record, field, value.clone());
    }
}

/// Changes may hold what a request sent, and a field name is part of a query.
fn check_changes(changes: &Value) -> Result<()> {
    fn check(value: &Value, nested: bool) -> bool {
        match value {
            Value::Array(items) => items.iter().all(|item| check(item, true)),
            Value::Object(fields) => fields.iter().all(|(name, value)| {
                let parts_are_safe = name
                    .split('.')
                    .all(|part| !part.is_empty() && !["__proto__", "prototype", "constructor"].contains(&part));
                let safe = if nested { !name.contains('.') } else { true };
                safe && parts_are_safe && !name.starts_with('$') && check(value, true)
            }),
            _ => true,
        }
    }
    if changes.is_object() && check(changes, false) { Ok(()) } else { Err(Error::new("Refused an unsafe update")) }
}

#[derive(Clone, Copy, PartialEq)]
pub enum Kind {
    Local,
    Mongo,
    Postgres,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Mongo => "mongo",
            Self::Postgres => "postgres",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Local => "Local",
            Self::Mongo => "MongoDB",
            Self::Postgres => "PostgreSQL",
        }
    }

    fn parse(name: &str) -> Option<Self> {
        match name.trim().to_lowercase().as_str() {
            "mongo" | "mongodb" => Some(Self::Mongo),
            "postgres" | "postgresql" => Some(Self::Postgres),
            _ => None,
        }
    }

    fn of_connection_string(text: &str) -> Option<Self> {
        let scheme = text.trim().split_once("://")?.0.to_lowercase();
        match scheme.as_str() {
            "mongodb" | "mongodb+srv" => Some(Self::Mongo),
            "postgres" | "postgresql" => Some(Self::Postgres),
            _ => None,
        }
    }
}

pub struct Db {
    config: &'static Config,
    local: Local,
    /// The remote database in use, or None while the local one is.
    remote: RwLock<Option<Arc<Remote>>>,
}

impl Db {
    pub fn open(config: &'static Config) -> Result<Self> {
        Ok(Self { config, local: Local::open("appdata/local_db.json")?, remote: RwLock::default() })
    }

    fn remote(&self) -> Option<Arc<Remote>> {
        self.remote.read().expect("switching databases never panics").clone()
    }

    fn configured_kind(&self) -> Kind {
        Kind::parse(&self.config.text("ytdl_db_migrate"))
            .or_else(|| Kind::parse(&self.config.text("ytdl_remote_db_type")))
            .unwrap_or_else(|| {
                let postgres = !self.config.text("ytdl_postgresdb_connection_string").trim().is_empty();
                if postgres { Kind::Postgres } else { Kind::Mongo }
            })
    }

    fn connection_string(&self, kind: Kind) -> String {
        self.config.text(match kind {
            Kind::Postgres => "ytdl_postgresdb_connection_string",
            _ => "ytdl_mongodb_connection_string",
        })
    }

    async fn connect_to(&self, kind: Kind) -> Result<Remote> {
        Remote::connect(kind, &self.connection_string(kind)).await
    }

    /// Connects to the remote database when the config asks for one. The server does not start
    /// without it: carrying on with the local one instead would show an empty library, and put
    /// what is saved from then on where nobody will look for it.
    pub async fn connect(&self) -> Result<()> {
        let target = Kind::parse(&self.config.text("ytdl_db_migrate"));
        if self.config.is_on("ytdl_use_local_db") {
            if target.is_some() {
                log::warn("ytdl_db_migrate does nothing while the local DB is in use.");
            }
            return Ok(());
        }
        if let Some(target) = target {
            self.migrate(target).await?;
        }
        let remote = self.connect_to(self.configured_kind()).await?;
        if self.local.has_records() && !remote.has_records().await? {
            let tables = self.local.all_tables();
            let backup = write_backup("local", &tables)?;
            log::info(format!(
                "The configured {} database is empty while the local DB contains data. Filling it from the local \
                 data, which is backed up as '{backup}'.",
                remote.kind().label()
            ));
            remote.replace_all(&tables).await?;
        }
        *self.remote.write().expect("switching databases never panics") = Some(Arc::new(remote));
        Ok(())
    }

    /// Copies everything from one remote database to the other, which has to be empty, and makes
    /// that the one in use. The first is left as it is.
    async fn migrate(&self, target: Kind) -> Result<()> {
        let source = if target == Kind::Mongo { Kind::Postgres } else { Kind::Mongo };
        if [source, target].iter().any(|kind| self.connection_string(*kind).trim().is_empty()) {
            return Err(Error::new(format!(
                "ytdl_db_migrate={} requires both ytdl_mongodb_connection_string and \
                 ytdl_postgresdb_connection_string to be set",
                target.name()
            )));
        }
        let to = self.connect_to(target).await?;
        if to.has_records().await? {
            return Err(Error::new(format!(
                "The migration was not started, as the {} database already contains data. Remove ytdl_db_migrate \
                 after a successful migration, or empty that database before trying again.",
                target.label()
            )));
        }
        let from = self.connect_to(source).await?;
        let what = format!("migration from {} to {}", source.label(), target.label());
        log::info(format!("Beginning the {what}."));
        let copied = async { to.replace_all(&from.all_tables().await?).await };
        copied
            .await
            .map_err(|error| error.context(format!("The {what} failed, and left {} as it was", source.label())))?;
        let settings = [("ytdl_remote_db_type", target.name()), ("ytdl_db_migrate", "")];
        if !self.config.set_all(settings.map(|(key, value)| (key.to_string(), value.into())).to_vec()) {
            return Err(Error::new(format!(
                "The {what} is complete, but could not be saved in the settings. Set ytdl_remote_db_type to {} and \
                 empty ytdl_db_migrate before starting again.",
                target.name()
            )));
        }
        log::info(format!("The {what} is complete."));
        Ok(())
    }

    pub async fn test_connection(&self, connection_string: &str) -> Result<()> {
        match Kind::of_connection_string(connection_string) {
            Some(kind) => Remote::test(kind, connection_string).await,
            None => Err(Error::new("Not a database connection string")),
        }
    }

    /// Whether text is looked for as `Test::Words`, by MongoDB's own search.
    pub fn finds_words(&self) -> bool {
        self.kind() == Kind::Mongo
    }

    fn kind(&self) -> Kind {
        self.remote().map_or(Kind::Local, |remote| remote.kind())
    }

    pub async fn get(&self, table: &str, filter: &Filter) -> Result<Option<Value>> {
        Ok(self.page(table, filter, None, Some((0, 1))).await?.pop())
    }

    pub async fn find(&self, table: &str, filter: &Filter) -> Result<Vec<Value>> {
        self.page(table, filter, None, None).await
    }

    /// Records in an order, and only those from one position up to another.
    pub async fn page(
        &self,
        table: &str,
        filter: &Filter,
        sort: Option<&Sort>,
        range: Option<(usize, usize)>,
    ) -> Result<Vec<Value>> {
        match self.remote() {
            Some(remote) => remote.find(table, filter, sort, range).await,
            None => self.local.find(table, filter, sort, range),
        }
    }

    /// Some fields of each record, for a table whose records can be large. The one they are
    /// sorted by has to be among them. A field that is missing can be given as null.
    pub async fn select(&self, table: &str, filter: &Filter, sort: &Sort, fields: &[&str]) -> Result<Vec<Value>> {
        match self.remote() {
            Some(remote) => remote.select(table, filter, sort, fields).await,
            None => self.local.select(table, filter, sort, fields),
        }
    }

    pub async fn count(&self, table: &str, filter: &Filter) -> Result<usize> {
        match self.remote() {
            Some(remote) => remote.count(table, filter).await,
            None => self.local.count(table, filter),
        }
    }

    pub async fn insert(&self, table: &str, record: Value) -> Result<()> {
        self.insert_all(table, vec![record]).await
    }

    pub async fn insert_all(&self, table: &str, records: Vec<Value>) -> Result<()> {
        match self.remote() {
            Some(remote) => remote.insert(table, &records).await,
            None => self.local.insert(table, records, None),
        }
    }

    /// Inserts a record in place of any that match, in one step.
    pub async fn replace(&self, table: &str, replaced: &Filter, record: Value) -> Result<()> {
        match self.remote() {
            Some(remote) => remote.replace(table, replaced, &record).await,
            None => self.local.insert(table, vec![record], Some(replaced)),
        }
    }

    /// Sets fields of the record that matches. A dotted name is a field inside another.
    pub async fn update(&self, table: &str, filter: &Filter, changes: Value) -> Result<()> {
        self.edit(table, filter, changes, false).await
    }

    /// The same for what changes all the time and may be lost, such as the progress of a
    /// download. The local database is one file, which this does not write.
    pub async fn note(&self, table: &str, filter: &Filter, changes: Value) -> Result<()> {
        check_changes(&changes)?;
        match self.remote() {
            Some(remote) => remote.update(table, filter, &changes).await,
            None => self.local.note(table, filter, |record| assign(record, &changes)),
        }
    }

    pub async fn update_all(&self, table: &str, filter: &Filter, changes: Value) -> Result<()> {
        self.edit(table, filter, changes, true).await
    }

    async fn edit(&self, table: &str, filter: &Filter, changes: Value, every: bool) -> Result<()> {
        check_changes(&changes)?;
        match self.remote() {
            Some(remote) => remote.update(table, filter, &changes).await,
            None => self.local.edit(table, filter, every, |record| assign(record, &changes)),
        }
    }

    /// Sets fields of many records, given by the value of their key.
    pub async fn update_by_key(&self, table: &str, key: &str, changes: Map<String, Value>) -> Result<()> {
        changes.values().try_for_each(check_changes)?;
        match self.remote() {
            Some(remote) => remote.update_by_key(table, key, &changes).await,
            None => self.local.edit_by_key(table, key, &changes),
        }
    }

    pub async fn remove(&self, table: &str, filter: &Filter) -> Result<()> {
        match self.remote() {
            Some(remote) => remote.remove(table, filter).await,
            None => self.local.remove(table, filter),
        }
    }

    /// Every record after the first that shares its value of a field with another.
    pub async fn duplicates(&self, table: &str, field: &str) -> Result<Vec<Value>> {
        let mut seen = std::collections::HashSet::new();
        let records = self.find(table, &Filter::all().when(field, Test::Present)).await?;
        Ok(records.into_iter().filter(|record| !seen.insert(js::stringify(&record.value(field)))).collect())
    }

    pub async fn stats(&self) -> Result<Value> {
        let mut by_table = Map::new();
        for (name, _) in tables().filter(|(name, _)| *name != "test") {
            by_table.insert(name.into(), json!({"records_count": self.count(name, &Filter::all()).await?}));
        }
        let current = self.kind();
        let configured = self.configured_kind();
        Ok(json!({
            "stats_by_table": by_table,
            "using_local_db": current == Kind::Local,
            "current_db_type": current.name(),
            "current_db_label": current.label(),
            "configured_remote_db_type": configured.name(),
            "configured_remote_db_label": configured.label(),
        }))
    }

    async fn all_tables(&self) -> Result<Value> {
        match self.remote() {
            Some(remote) => remote.all_tables().await,
            None => Ok(self.local.all_tables()),
        }
    }

    /// Writes every record to a file, and gives its name.
    pub async fn backup(&self) -> Result<String> {
        let kind = if self.remote().is_some() { "remote" } else { "local" };
        let name = write_backup(kind, &self.all_tables().await?)?;
        log::info(format!("Backing up {kind} DB to {BACKUP_FOLDER}/{name}"));
        Ok(name)
    }

    /// Replaces every record with those of a backup. One that cannot be read changes nothing.
    pub async fn restore(&self, name: &str) -> Result<()> {
        if name.is_empty() || name == ".." || name == "." || name.contains(['/', '\\', '\0']) {
            return Err(Error::new(format!("Unsafe backup file name {}", log::quote(name))));
        }
        let tables = js::parse(&fs::read_to_string(Path::new(BACKUP_FOLDER).join(name))?)?;
        if !tables.is_object() || !self::tables().any(|(name, _)| tables.field(name).is_some_and(Value::is_array)) {
            return Err(Error::new("The file holds no database backup"));
        }
        match self.remote() {
            Some(remote) => remote.replace_all(&tables).await,
            None => self.local.replace_all(&tables),
        }
    }

    /// Puts the tables given in place of the ones there are, all of them or none.
    pub async fn adopt(&self, new: Map<String, Value>) -> Result<()> {
        let mut tables = self.all_tables().await?;
        for (name, records) in new {
            tables[name] = records;
        }
        match self.remote() {
            Some(remote) => remote.replace_all(&tables).await,
            None => self.local.replace_all(&tables),
        }
    }

    /// Copies every record to the other database and switches to it, once they are all there.
    pub async fn transfer(&self, to_remote: bool) -> Result<()> {
        let tables = self.all_tables().await?;
        self.backup().await?;
        let remote = if to_remote {
            let remote = self.connect_to(self.configured_kind()).await?;
            remote.replace_all(&tables).await?;
            Some(Arc::new(remote))
        } else {
            self.local.replace_all(&tables)?;
            None
        };
        *self.remote.write().expect("switching databases never panics") = remote;
        if !self.config.set("ytdl_use_local_db", (!to_remote).into()) {
            return Err(Error::new("The records were copied, but which database to use could not be saved"));
        }
        Ok(())
    }
}

fn write_backup(kind: &str, tables: &Value) -> Result<String> {
    fs::create_dir_all(BACKUP_FOLDER)?;
    let name = format!("{kind}_db.json.{}.bak", js::to_text(&js::now_seconds()));
    let text = js::stringify(tables) + "\n";
    tokio::task::block_in_place(|| fs::write(Path::new(BACKUP_FOLDER).join(&name), text))?;
    Ok(name)
}

#[cfg(test)]
mod tests {
    use super::filter::sort_records;
    use super::*;
    use crate::testing::TempDir;

    #[test]
    fn unsafe_updates_are_refused() {
        for changes in [
            json!([]),
            json!({"$set": 1}),
            json!({"a": {"b.c": 1}}),
            json!({"a": [{"$x": 1}]}),
            json!({"__proto__.a": 1}),
            json!({"a..b": 1}),
        ] {
            assert!(check_changes(&changes).is_err(), "{changes}");
        }
        check_changes(&json!({"options.default_max_quality": 1, "a": {"b": [1]}})).unwrap();
    }

    #[test]
    fn edits_the_first_match_or_all_of_them() {
        let dir = TempDir::new();
        let path = dir.path().join("local_db.json");
        let local = Local::open(&path).unwrap();
        let records = vec![json!({"uid": "a", "n": 1}), json!({"uid": "b", "n": 1}), json!({"uid": "c", "n": 2})];
        local.insert("files", records, None).unwrap();
        local.edit("files", &Filter::by("n", 1), false, |record| assign(record, &json!({"seen.at": 5}))).unwrap();
        assert_eq!(local.count("files", &Filter::by("seen.at", 5)).unwrap(), 1);
        local.edit("files", &Filter::by("n", 1), true, |record| assign(record, &json!({"n": 3}))).unwrap();
        assert_eq!(local.count("files", &Filter::by("n", 3)).unwrap(), 2);
        local.insert("files", vec![json!({"uid": "d"})], Some(&Filter::by("n", 3))).unwrap();
        local.remove("files", &Filter::by("uid", "c")).unwrap();

        // What a later start reads back.
        let reopened = Local::open(&path).unwrap();
        assert_eq!(reopened.find("files", &Filter::all(), None, None).unwrap(), [json!({"uid": "d"})]);
        assert_eq!(reopened.count("burn_links", &Filter::all()).unwrap(), 0);
    }

    /// What each of these does to records, on every database named in YTDL_TEST_DATABASES, by
    /// their connection strings with a space between. One that holds anything is left alone.
    #[tokio::test]
    async fn every_database_does_the_same() {
        let Ok(databases) = std::env::var("YTDL_TEST_DATABASES") else { return };
        for connection_string in databases.split_whitespace() {
            let kind = Kind::of_connection_string(connection_string).unwrap();
            let remote = Remote::connect(kind, connection_string).await.unwrap();
            assert!(!remote.has_records().await.unwrap(), "the {} database is not empty", kind.label());
            let dir = TempDir::new();
            let local = Local::open(dir.path().join("local_db.json")).unwrap();
            compare_with(&local, &remote).await;
            what_cannot_be_done_is_an_error(&remote).await;
            through_the_server(kind, remote, local).await;
            Remote::test(kind, connection_string).await.unwrap();
            let remote = Remote::connect(kind, connection_string).await.unwrap();
            remote.replace_all(&json!({})).await.unwrap();
        }
    }

    async fn what_cannot_be_done_is_an_error(remote: &Remote) {
        let refused = |tried: Result<()>| {
            let message = tried.unwrap_err().message;
            assert!(!message.is_empty() && !message.contains("db error"), "{message}");
        };
        remote.replace_all(&json!({"files": [{"uid": "a"}, {"uid": "b"}]})).await.unwrap();
        let (one, both) = (Filter::by("uid", "a"), Filter::all().any_of("uid", ["a", "b"]));
        let taken = json!({"uid": "b"});
        refused(remote.insert("files", std::slice::from_ref(&taken)).await);
        refused(remote.update("files", &one, &taken).await);
        let by_key = json!({"a": taken});
        refused(remote.update_by_key("files", "uid", by_key.as_object().unwrap()).await);
        let pattern = Filter::all().when("title", Test::Matches("(".into()));
        refused(remote.count("files", &pattern).await.map(drop));
        assert_eq!(remote.count("files", &both).await.unwrap(), 2);
    }

    /// What a server does with the one it uses, for both that and its own.
    async fn through_the_server(kind: Kind, remote: Remote, local: Local) {
        let config: &'static Config = Box::leak(Box::new(Config::at("/nowhere")));
        let db = Db { config, local, remote: RwLock::new(Some(Arc::new(remote))) };
        assert!(db.remote().is_some_and(|remote| remote.kind() == kind));
        db.adopt(Map::from_iter([("files".into(), json!([{"uid": "a"}, {"uid": "b"}]))])).await.unwrap();
        db.note("files", &Filter::by("uid", "a"), json!({"n": 1})).await.unwrap();
        db.remove("files", &Filter::by("uid", "b")).await.unwrap();
        db.replace("files", &Filter::by("uid", "c"), json!({"uid": "c"})).await.unwrap();
        let found = db.page("files", &Filter::all(), Some(&Sort::ascending("uid")), None).await.unwrap();
        assert_eq!(found, [json!({"uid": "a", "n": 1}), json!({"uid": "c"})]);
    }

    #[tokio::test]
    async fn a_database_is_named_by_its_connection_string() {
        let kind = |text: &str| Kind::of_connection_string(text).map(Kind::name);
        assert_eq!([kind("mongodb+srv://a/b"), kind(" PostgreSQL://a/b")], [Some("mongo"), Some("postgres")]);
        assert_eq!([kind("mysql://a/b"), kind("a/b")], [None; 2]);
        let error = Remote::connect(Kind::Mongo, " ").await.err().unwrap();
        assert_eq!(error.message, "No MongoDB connection string has been configured");
        assert!(Remote::test(Kind::Local, "").await.is_err());
    }

    #[test]
    fn a_table_that_holds_something_else_is_empty() {
        let dir = TempDir::new();
        let path = dir.path().join("local_db.json");
        std::fs::write(&path, r#"{"files": {"uid": "a"}}"#).unwrap();
        let local = Local::open(&path).unwrap();
        assert_eq!(local.count("files", &Filter::all()).unwrap(), 0);
        local.insert("files", vec![json!({"uid": "b"})], None).unwrap();
        assert_eq!(local.count("files", &Filter::all()).unwrap(), 1);
    }

    async fn compare_with(local: &Local, remote: &Remote) {
        const TABLE: &str = "files";
        let all = Filter::all;
        let records = vec![
            json!({"uid": "a", "title": "Été (1)", "registered": 1_766_700_000_001_i64, "category": null, "n": 1}),
            json!({"uid": "b", "title": "été 2", "registered": 1_766_700_000_002_i64, "category": {"uid": "x", "old": 1}}),
            json!({"uid": "c", "title": "Third $1", "registered": 1_766_700_000_003_i64, "category": "text", "n": 2.5}),
            json!({"uid": "d", "title": "same", "registered": 5, "favorite": true, "list": [{"id": "one", "x": [1]}]}),
            json!({"uid": "e", "title": "same", "registered": 4, "favorite": false, "n": null, "list": []}),
            json!({"uid": "f", "title": "same", "registered": 3, "n": -0.125, "path": "/a \u{1f600}", "deep": {"er": {"x": 1}}}),
        ];
        local.insert(TABLE, records.clone(), None).unwrap();
        remote.insert(TABLE, &records).await.unwrap();
        remote.insert(TABLE, &[]).await.unwrap();

        let of_filters = async |step: &str| {
            for filter in [
                all(),
                Filter::by("uid", "b"),
                Filter::by("uid", json!({"$ne": null})),
                Filter::by("n", Value::Null),
                Filter::by("n", 1),
                Filter::by("n", "1"),
                Filter::by("favorite", false),
                Filter::by("category.uid", "x"),
                all().when("n", Test::Present),
                all().when("registered", Test::Below(5.0)),
                all().when("title", Test::Matches(regex::escape("ÉTÉ (1"))),
                all().when("title", Test::Matches(regex::escape("$1"))),
                all().any_of("uid", ["f", "a", "none"]),
                all().any_of("uid", Vec::<String>::new()),
                all().any_of("n", [json!(1), json!("x")]),
                Filter::by("title", "same").and("favorite", true).when("title", Test::Present),
            ] {
                let expected = local.find(TABLE, &filter, None, None).unwrap();
                let mut found = remote.find(TABLE, &filter, None, None).await.unwrap();
                sort_records(&mut found, &Sort::ascending("uid"));
                assert_eq!(found, expected, "{step}: {filter:?}");
                assert_eq!(remote.count(TABLE, &filter).await.unwrap(), expected.len(), "{step}: {filter:?}");
            }
        };
        of_filters("as inserted").await;

        for sort in [Sort::ascending("title"), Sort::descending("registered"), Sort::ascending("registered")] {
            for range in [None, Some((0, 2)), Some((3, 5)), Some((5, 50)), Some((9, 10)), Some((4, 4)), Some((4, 1))] {
                let expected = local.find(TABLE, &all().any_of("uid", ["d", "e", "f"]), Some(&sort), range).unwrap();
                let filter = all().any_of("uid", ["d", "e", "f"]);
                assert_eq!(
                    remote.find(TABLE, &filter, Some(&sort), range).await.unwrap(),
                    expected,
                    "{sort:?} {range:?}"
                );
            }
        }
        let fields = ["uid", "registered", "list.0.id", "deep.er"];
        let sort = Sort::ascending("registered");
        let without_nulls = |records: Vec<Value>| {
            let kept = |record: &Value| fields.map(|field| js::get_path(record, field).cloned().unwrap_or_default());
            records.iter().map(kept).collect::<Vec<_>>()
        };
        let selected = remote.select(TABLE, &all(), &sort, &fields).await.unwrap();
        assert_eq!(without_nulls(selected), without_nulls(local.select(TABLE, &all(), &sort, &fields).unwrap()));

        // An object is replaced and not merged, and one is made where there was something else.
        for (uid, changes) in [
            ("a", json!({"category.uid": "made", "title": "$title", "_id": 5})),
            ("b", json!({"category": {"uid": "y"}, "n": null})),
            ("c", json!({"category.deeper.still": [1, {"a": null}], "registered": 1_766_700_000_009_i64})),
            ("d", json!({"list": [], "favorite": null, "new.one": 1, "new.two": 2})),
            ("none", json!({"title": "nobody"})),
            ("e", json!({})),
        ] {
            local.edit(TABLE, &Filter::by("uid", uid), true, |record| assign(record, &changes)).unwrap();
            remote.update(TABLE, &Filter::by("uid", uid), &changes).await.unwrap();
        }
        of_filters("updated").await;

        let changes = json!({"a": {"title": "by key"}, "f": {"deep.er": {"y": 1}}, "none": {"title": "x"}, "b": {}});
        local.edit_by_key(TABLE, "uid", changes.as_object().unwrap()).unwrap();
        remote.update_by_key(TABLE, "uid", changes.as_object().unwrap()).await.unwrap();
        of_filters("updated by key").await;

        for (replaced, record) in [
            (Filter::by("title", "same"), json!({"uid": "d", "title": "for three"})),
            (Filter::by("uid", "a"), json!({"uid": "a2", "title": "for one"})),
            (Filter::by("uid", "none"), json!({"uid": "g", "title": "for none"})),
        ] {
            local.insert(TABLE, vec![record.clone()], Some(&replaced)).unwrap();
            remote.replace(TABLE, &replaced, &record).await.unwrap();
        }
        local.remove(TABLE, &Filter::by("uid", "c")).unwrap();
        remote.remove(TABLE, &Filter::by("uid", "c")).await.unwrap();
        let by_uid = |mut records: Vec<Value>| {
            sort_records(&mut records, &Sort::ascending("uid"));
            records
        };
        let left = by_uid(remote.find(TABLE, &all(), None, None).await.unwrap());
        assert_eq!(left, by_uid(local.find(TABLE, &all(), None, None).unwrap()));
        assert_eq!(left.len(), 4);

        let twice = json!({"files": [{"uid": "z"}, {"uid": "z"}]});
        assert!(remote.replace_all(&twice).await.is_err());
        assert_eq!(remote.count(TABLE, &all()).await.unwrap(), 4, "a failed replacement changes nothing");
        let tables = json!({"files": [{"uid": "z", "n": 1}], "users": [{"uid": "u"}], "downloads": [{"key": "k"}]});
        remote.replace_all(&tables).await.unwrap();
        let there = remote.all_tables().await.unwrap();
        assert_eq!([&there["files"], &there["users"]], [&tables["files"], &tables["users"]]);
        assert_eq!(there["downloads"], tables["downloads"]);
        assert_eq!(there["tasks"], json!([]));
    }

    #[test]
    fn pages_through_sorted_records() {
        let dir = TempDir::new();
        let local = Local::open(dir.path().join("local_db.json")).unwrap();
        local.insert("files", (0..5).map(|n| json!({"n": n})).collect(), None).unwrap();
        let page = |range| local.find("files", &Filter::all(), Some(&Sort::descending("n")), Some(range)).unwrap();
        assert_eq!(page((1, 3)), [json!({"n": 3}), json!({"n": 2})]);
        assert!(page((3, 1)).is_empty());
    }
}
