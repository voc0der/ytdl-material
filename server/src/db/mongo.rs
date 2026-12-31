//! The MongoDB database. Each table is a collection with a document per record, in the types that
//! MongoDB's JavaScript driver gives them, which wrote the databases of releases before 1.5.0.

use super::filter::{Filter, Sort, Test, project};
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use futures_util::TryStreamExt;
use mongodb::bson::{Bson, Document, doc};
use mongodb::options::{IndexOptions, ReturnDocument};
use mongodb::{Client, Collection, Database, IndexModel};
use serde_json::{Map, Value};

const DATABASE: &str = "ytdl_material";
/// How many updates go into one command, which can hold 16 MB.
const UPDATES_PER_COMMAND: usize = 500;

pub struct Mongo {
    database: Database,
}

/// A whole number that fits 32 bits is stored as one, and any other as a double, which is what
/// JavaScript has.
fn to_bson(value: &Value) -> Bson {
    match value {
        Value::Null => Bson::Null,
        Value::Bool(value) => Bson::Boolean(*value),
        Value::Number(number) => match number.as_i64().and_then(|number| i32::try_from(number).ok()) {
            Some(whole) => Bson::Int32(whole),
            None => Bson::Double(js::to_number(value)),
        },
        Value::String(text) => Bson::String(text.clone()),
        Value::Array(items) => Bson::Array(items.iter().map(to_bson).collect()),
        Value::Object(fields) => {
            Bson::Document(fields.iter().map(|(name, value)| (name.clone(), to_bson(value))).collect())
        }
    }
}

/// What a client is sent of a value, including the types only other programs store.
fn to_json(value: Bson) -> Value {
    match value {
        Bson::Boolean(value) => value.into(),
        Bson::Int32(number) => number.into(),
        Bson::Int64(number) => number.into(),
        Bson::Double(number) => js::number(number),
        Bson::String(text) | Bson::Symbol(text) => text.into(),
        Bson::Array(items) => items.into_iter().map(to_json).collect(),
        Bson::Document(fields) => fields.into_iter().map(|(name, value)| (name, to_json(value))).collect(),
        Bson::DateTime(date) => date.try_to_rfc3339_string().map_or(Value::Null, Value::from),
        Bson::ObjectId(id) => id.to_hex().into(),
        Bson::Decimal128(number) => number.to_string().into(),
        _ => Value::Null,
    }
}

/// A record without the id MongoDB gives each, which is nothing to anybody else.
fn to_record(mut document: Document) -> Value {
    document.remove("_id");
    to_json(document.into())
}

fn to_document(record: &Value) -> Document {
    let fields = record.as_object().into_iter().flatten().filter(|(name, _)| *name != "_id");
    fields.map(|(name, value)| (name.clone(), to_bson(value))).collect()
}

/// A field name, once it is safe to write into a query.
fn path(field: &str) -> Result<&str> {
    if field.split('.').any(|part| part.is_empty() || part.starts_with('$')) {
        return Err(Error::new(format!("Unsafe field path {}", crate::log::quote(field))));
    }
    Ok(field)
}

fn condition(field: &str, test: &Test) -> Result<Document> {
    let test = match test {
        Test::Missing => doc! {"$eq": null},
        Test::Present => doc! {"$ne": null},
        Test::Is(value) => doc! {"$eq": to_bson(value)},
        Test::Below(limit) => doc! {"$lt": limit},
        Test::In(values) => doc! {"$in": values.iter().map(to_bson).collect::<Vec<_>>()},
        Test::Matches(pattern) => doc! {"$regex": pattern, "$options": "i"},
        // The text index names the fields that are looked at.
        Test::Words(words) => return Ok(doc! {"$text": {"$search": words}}),
        Test::Within(pattern) => {
            let matches = doc! {"$regex": pattern, "$options": "i"};
            return Ok(doc! {"$or": [{"title": matches.clone()}, {"uploader": matches}]});
        }
        Test::Never => doc! {"$in": []},
    };
    Ok(doc! {path(field)?: test})
}

fn conditions(filter: &Filter) -> Result<Document> {
    let tests: Vec<_> = filter.0.iter().map(|(field, test)| condition(field, test)).collect::<Result<_>>()?;
    Ok(if tests.is_empty() {
        Document::new()
    } else {
        doc! {"$and": tests}
    })
}

/// Records with the same value would come in another order each time, so that pages repeated some
/// and skipped others. Those that are equal are in the order they were added. That takes a sort
/// in memory, which the times do without: they have indexes, and are hardly ever the same.
fn order(table: &str, sort: &Sort) -> Result<Document> {
    let mut order = doc! {path(&sort.by)?: if sort.descending { -1 } else { 1 }};
    let meta = super::tables().find(|(name, _)| *name == table).map(|(_, meta)| meta);
    let is_time = meta.is_some_and(|meta| meta["field_types"][&sort.by] == "numeric");
    if !is_time {
        order.insert("_id", 1);
    }
    Ok(order)
}

/// What sets the fields, or None when there are none. As a pipeline, in which an object that a
/// dotted field is in is made whatever is there instead.
fn setting(changes: &Value) -> Result<Option<Vec<Document>>> {
    let mut set = Document::new();
    for (field, value) in changes.as_object().into_iter().flatten().filter(|(field, _)| *field != "_id") {
        set.insert(path(field)?, doc! {"$literal": to_bson(value)});
    }
    Ok(if set.is_empty() { None } else { Some(vec![doc! {"$set": set}]) })
}

fn indexes(meta: &Value) -> Vec<IndexModel> {
    let index = |keys: Document, is_unique: bool| {
        let options = is_unique.then(|| IndexOptions::builder().unique(true).build());
        IndexModel::builder().keys(keys).options(options).build()
    };
    let key = meta.text("primary_key").map(|key| index(doc! {key: 1}, true));
    let search = meta.field("text_search").map(|fields| index(to_document(fields), false));
    let others = meta.list("indexes").iter().map(|other| index(to_document(&other["keys"]), false));
    key.into_iter().chain(search).chain(others).collect()
}

/// Leaves out the compressors this build does not have. The server would choose one of those that
/// are left, or none.
fn with_known_compressors(connection_string: &str) -> String {
    let Some((address, settings)) = connection_string.split_once('?') else { return connection_string.into() };
    let known = |setting: &str| match setting.split_once('=') {
        Some((name, list)) if name.eq_ignore_ascii_case("compressors") => {
            list.split(',').any(|name| name == "zlib").then(|| "compressors=zlib".to_string())
        }
        _ => Some(setting.to_string()),
    };
    format!("{address}?{}", settings.split('&').filter_map(known).collect::<Vec<_>>().join("&"))
}

impl Mongo {
    /// Connects, and makes the collections and indexes that are missing when asked to.
    pub async fn connect(connection_string: &str, prepare: bool) -> Result<Self> {
        let database = Client::with_uri_str(with_known_compressors(connection_string.trim())).await?.database(DATABASE);
        database.run_command(doc! {"ping": 1}).await?;
        let mongo = Self { database };
        if prepare {
            for (name, meta) in super::tables() {
                mongo.prepare(name, meta).await?;
            }
        }
        Ok(mongo)
    }

    /// Making an index makes the collection too. One without any is made by its first record.
    async fn prepare(&self, collection: &str, meta: &Value) -> Result<()> {
        let indexes = indexes(meta);
        if !indexes.is_empty() {
            self.collection(collection).create_indexes(indexes).await?;
        }
        Ok(())
    }

    fn collection(&self, name: &str) -> Collection<Document> {
        self.database.collection(name)
    }

    pub async fn find(
        &self,
        table: &str,
        filter: &Filter,
        sort: Option<&Sort>,
        range: Option<(usize, usize)>,
    ) -> Result<Vec<Value>> {
        let collection = self.collection(table);
        let mut found = collection.find(conditions(filter)?);
        if let Some(sort) = sort {
            found = found.sort(order(table, sort)?).allow_disk_use(true);
        }
        if let Some((start, end)) = range {
            // A limit of 0 would be none.
            let count = i64::try_from(end.saturating_sub(start)).unwrap_or(i64::MAX);
            if count == 0 {
                return Ok(Vec::new());
            }
            found = found.skip(start as u64).limit(count);
        }
        Ok(found.await?.map_ok(to_record).try_collect().await?)
    }

    pub async fn select(&self, table: &str, filter: &Filter, sort: &Sort, fields: &[&str]) -> Result<Vec<Value>> {
        let mut projection = doc! {"_id": 0};
        for field in fields {
            // An item of a list cannot be asked for, so all of the list is.
            let named: Vec<_> = path(field)?.split('.').take_while(|part| part.parse::<usize>().is_err()).collect();
            projection.insert(named.join("."), 1);
        }
        let collection = self.collection(table);
        let found =
            collection.find(conditions(filter)?).sort(order(table, sort)?).allow_disk_use(true).projection(projection);
        Ok(found.await?.map_ok(|document| project(&to_record(document), fields)).try_collect().await?)
    }

    pub async fn count(&self, table: &str, filter: &Filter) -> Result<usize> {
        let count = self.collection(table).count_documents(conditions(filter)?).await?;
        Ok(usize::try_from(count).unwrap_or(usize::MAX))
    }

    pub async fn insert(&self, table: &str, records: &[Value]) -> Result<()> {
        if !records.is_empty() {
            self.collection(table).insert_many(records.iter().map(to_document)).await?;
        }
        Ok(())
    }

    /// There are no transactions without a replica set. The record takes the place of one of those
    /// it replaces before the others go, so that a stop in between leaves too many and not none.
    pub async fn replace(&self, table: &str, replaced: &Filter, record: &Value) -> Result<()> {
        let (collection, replaced) = (self.collection(table), conditions(replaced)?);
        let placed = collection
            .find_one_and_replace(replaced.clone(), to_document(record))
            .upsert(true)
            .return_document(ReturnDocument::After)
            .projection(doc! {"_id": 1})
            .await?;
        let id = placed.and_then(|placed| placed.get("_id").cloned());
        let id = id.ok_or_else(|| Error::new("The record could not be stored"))?;
        collection.delete_many(doc! {"$and": [replaced, {"_id": {"$ne": id}}]}).await?;
        Ok(())
    }

    pub async fn update(&self, table: &str, filter: &Filter, changes: &Value) -> Result<()> {
        if let Some(set) = setting(changes)? {
            self.collection(table).update_many(conditions(filter)?, set).await?;
        }
        Ok(())
    }

    pub async fn update_by_key(&self, table: &str, key: &str, changes: &Map<String, Value>) -> Result<()> {
        let mut updates = Vec::new();
        for (id, changes) in changes {
            if let Some(set) = setting(changes)? {
                updates.push(doc! {"q": {path(key)?: id}, "u": set, "multi": true});
            }
        }
        for updates in updates.chunks(UPDATES_PER_COMMAND) {
            let answer = self.database.run_command(doc! {"update": table, "updates": updates}).await?;
            if let Some(failed) = answer.get_array("writeErrors").ok().and_then(|errors| errors.first()) {
                let reason = failed.as_document().and_then(|failed| failed.get_str("errmsg").ok());
                return Err(Error::new(reason.unwrap_or("Records could not be updated")));
            }
        }
        Ok(())
    }

    pub async fn remove(&self, table: &str, filter: &Filter) -> Result<()> {
        self.collection(table).delete_many(conditions(filter)?).await?;
        Ok(())
    }

    /// Replaces everything. The new records are all written beside the old ones first, so little
    /// is left to fail once those start to go.
    pub async fn replace_all(&self, tables: &Value) -> Result<()> {
        let suffix = js::uuid();
        let incoming = |name: &str| format!("{name}__incoming_{suffix}");
        let result = async {
            for (name, meta) in super::tables() {
                self.database.create_collection(incoming(name)).await?;
                self.prepare(&incoming(name), meta).await?;
                self.insert(&incoming(name), tables.list(name)).await?;
            }
            for (name, _) in super::tables() {
                let place = |name: &str| format!("{DATABASE}.{name}");
                let rename = doc! {"renameCollection": place(&incoming(name)), "to": place(name), "dropTarget": true};
                self.database.client().database("admin").run_command(rename).await?;
            }
            Ok(())
        }
        .await;
        if result.is_err() {
            for (name, _) in super::tables() {
                // One that is not there is no error.
                let _ = self.collection(&incoming(name)).drop().await;
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn stores_numbers_as_javascript_does() {
        assert_eq!(to_bson(&json!(5)), Bson::Int32(5));
        assert_eq!(to_bson(&json!(1_766_700_000_000_i64)), Bson::Double(1_766_700_000_000.0));
        assert_eq!(to_bson(&json!(1.5)), Bson::Double(1.5));
        let record = json!({"n": 1_766_700_000_000_i64, "list": [1, null, {"deep": -3.25}], "on": true, "text": "é"});
        assert_eq!(to_record(to_document(&record)), record);
        assert_eq!(js::stringify(&to_record(doc! {"_id": 1, "n": 3.0, "big": 5_i64})), r#"{"n":3,"big":5}"#);
    }

    #[test]
    fn reads_what_other_programs_stored() {
        let id = mongodb::bson::oid::ObjectId::from_bytes([1; 12]);
        let date = mongodb::bson::DateTime::from_millis(1_766_700_000_000);
        let decimal: mongodb::bson::Decimal128 = "1.50".parse().unwrap();
        let stored = doc! {"id": id, "date": date, "decimal": decimal, "other": Bson::MaxKey};
        let read = json!({"id": "01".repeat(12), "date": "2025-12-25T22:00:00Z", "decimal": "1.50", "other": null});
        assert_eq!(to_record(stored), read);
    }

    #[test]
    fn words_are_looked_up_in_the_index_of_text() {
        let filter = Filter::all().when("title", Test::Words("cats dogs".into()));
        assert_eq!(
            conditions(&filter).unwrap().to_string(),
            r#"{ "$and": [{ "$text": { "$search": "cats dogs" } }] }"#
        );
        let filter = Filter::all().when("title", Test::Within("a|b".into()));
        let matches = doc! {"$regex": "a|b", "$options": "i"};
        let either = doc! {"$or": [{"title": matches.clone()}, {"uploader": matches}]};
        assert_eq!(conditions(&filter).unwrap(), doc! {"$and": [either]});
    }

    #[test]
    fn uses_the_compressor_it_has() {
        let of = |settings: &str| with_known_compressors(&format!("mongodb://db:1/?{settings}"));
        assert_eq!(of("compressors=zstd,zlib&w=1"), "mongodb://db:1/?compressors=zlib&w=1");
        assert_eq!(of("w=1&compressors=zstd"), "mongodb://db:1/?w=1");
        assert_eq!(with_known_compressors("mongodb://db:1"), "mongodb://db:1");
    }

    #[test]
    fn a_name_cannot_be_an_operator() {
        for field in ["$where", "a.$b", "a..b", ""] {
            assert!(conditions(&Filter::by(field, 1)).is_err());
            assert!(setting(&json!({field: 1})).is_err());
            assert!(order("files", &Sort::ascending(field)).is_err());
        }
        let filter = Filter::by("uid", json!({"$ne": 1})).and("sub_id", Value::Null);
        let asked = doc! {"$and": [{"uid": {"$in": []}}, {"sub_id": {"$eq": null}}]};
        assert_eq!(conditions(&filter).unwrap(), asked);
    }

    #[test]
    fn equal_records_keep_their_order() {
        let order = |field: &str| order("files", &Sort::descending(field)).unwrap();
        assert_eq!(order("upload_date"), doc! {"upload_date": -1, "_id": 1});
        assert_eq!(order("registered"), doc! {"registered": -1});
    }

    #[test]
    fn sets_values_that_look_like_expressions() {
        let set = setting(&json!({"_id": 1, "options.title": "$title"})).unwrap();
        assert_eq!(set, Some(vec![doc! {"$set": {"options.title": {"$literal": "$title"}}}]));
        assert_eq!(setting(&json!({"_id": 1})).unwrap(), None);
    }

    #[test]
    fn makes_the_indexes_a_table_declares() {
        let (_, files) = super::super::tables().find(|(name, _)| *name == "files").unwrap();
        let indexes = indexes(files);
        assert_eq!(indexes[0].keys, doc! {"uid": 1});
        assert_eq!(indexes[0].options.as_ref().unwrap().unique, Some(true));
        assert_eq!(indexes[1].keys, doc! {"title": "text", "uploader": "text", "uid": "text"});
        assert_eq!(indexes[2].keys, doc! {"registered": -1});
    }
}
