//! The PostgreSQL database. Each table holds a record per row, as JSON, beside its key.
//!
//! Every value is sent as a parameter and as text. Field names are checked and then written
//! into the query, as only then does an expression match the one an index was made with.

use super::filter::{Filter, Sort, Test};
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::tls::{self, Check};
use deadpool_postgres::{Manager, ManagerConfig, Object, Pool, PoolError, RecyclingMethod, Runtime};
use rustls::ClientConfig;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::fmt::Write;
use std::time::Duration;
use tokio_postgres::NoTls;
use tokio_postgres::config::SslMode;
use tokio_postgres::types::ToSql;
use tokio_postgres_rustls::MakeRustlsConnect;

const POOL_SIZE: usize = 10;
const NUMERIC_PATTERN: &str = "^-?[0-9]+(\\.[0-9]+)?$";
/// The protocol numbers parameters with 16 bits, and a row takes two.
const ROWS_PER_INSERT: usize = 10_000;

/// The settings of a connection string the driver reads. It fails on any other, where pg and
/// libpq have ones of their own.
const DRIVER_SETTINGS: [&str; 17] = [
    "user",
    "password",
    "dbname",
    "options",
    "application_name",
    "host",
    "hostaddr",
    "port",
    "connect_timeout",
    "tcp_user_timeout",
    "keepalives",
    "keepalives_idle",
    "keepalives_interval",
    "keepalives_retries",
    "target_session_attrs",
    "channel_binding",
    "load_balance_hosts",
];

pub struct Postgres {
    pool: Pool,
}

#[derive(Default)]
struct Params(Vec<Box<dyn ToSql + Sync + Send>>);

impl Params {
    fn add(&mut self, value: impl ToSql + Sync + Send + 'static) -> String {
        self.0.push(Box::new(value));
        format!("${}", self.0.len())
    }

    fn json(&mut self, value: &Value) -> String {
        format!("({}::text)::jsonb", self.add(js::stringify(value)))
    }

    fn refs(&self) -> Vec<&(dyn ToSql + Sync)> {
        self.0.iter().map(|value| &**value as &(dyn ToSql + Sync)).collect()
    }
}

/// A table, and how its fields are written in a query.
#[derive(Clone, Copy)]
struct Table {
    name: &'static str,
    meta: &'static Value,
}

impl Table {
    fn named(name: &str) -> Result<Self> {
        super::tables()
            .find(|(known, _)| *known == name)
            .map(|(name, meta)| Self { name, meta })
            .ok_or_else(|| Error::new(format!("There is no table '{name}'")))
    }

    fn key(&self) -> Option<&'static str> {
        self.meta.get("primary_key").and_then(Value::as_str)
    }

    fn type_of(&self, field: &str) -> &'static str {
        self.meta.get("field_types").and_then(|types| types.get(field)).and_then(Value::as_str).unwrap_or("text")
    }

    fn json(&self, field: &str) -> Result<String> {
        if Some(field) == self.key() {
            return Ok("to_jsonb(doc_key)".into());
        }
        Ok(format!("doc #> '{}'", path(field)?))
    }

    fn text(&self, field: &str) -> Result<String> {
        if Some(field) == self.key() {
            return Ok("doc_key".into());
        }
        Ok(format!("doc #>> '{}'", path(field)?))
    }

    /// A digest of the text, as an index cannot hold a long one.
    fn hash(&self, field: &str) -> Result<String> {
        let text = self.text(field)?;
        Ok(format!("CASE WHEN {text} IS NULL THEN NULL ELSE md5({text}) END"))
    }

    fn numeric(&self, field: &str) -> Result<String> {
        let (json, text) = (self.json(field)?, self.text(field)?);
        Ok(format!(
            "CASE WHEN jsonb_typeof({json}) = 'number' THEN ({text})::numeric WHEN jsonb_typeof({json}) = 'string' \
             AND ({text}) ~ '{NUMERIC_PATTERN}' THEN ({text})::numeric ELSE NULL END"
        ))
    }

    fn boolean(&self, field: &str) -> Result<String> {
        let (json, text) = (self.json(field)?, self.text(field)?);
        Ok(format!(
            "CASE WHEN jsonb_typeof({json}) = 'boolean' THEN ({text})::boolean WHEN lower(COALESCE({text}, '')) \
             IN ('true', 'false') THEN ({text})::boolean ELSE NULL END"
        ))
    }

    fn sortable(&self, field: &str) -> Result<String> {
        match self.type_of(field) {
            "numeric" => self.numeric(field),
            "boolean" => self.boolean(field),
            _ => self.text(field),
        }
    }

    fn indexed(&self, field: &str) -> Result<String> {
        match self.type_of(field) {
            "text" => self.hash(field),
            _ => self.sortable(field),
        }
    }

    fn condition(&self, field: &str, test: &Test, params: &mut Params) -> Result<String> {
        let text = self.text(field)?;
        Ok(match test {
            Test::Never | Test::Words(_) => "FALSE".into(),
            Test::Missing => format!("{text} IS NULL"),
            Test::Present => format!("{text} IS NOT NULL"),
            Test::Is(value) => self.equals(field, value, params)?,
            Test::Below(limit) => {
                format!("{} < ({}::text)::numeric", self.numeric(field)?, params.add(decimal(*limit)?))
            }
            Test::In(values) => {
                let texts: Option<Vec<String>> = values.iter().map(|value| value.as_str().map(String::from)).collect();
                match texts {
                    _ if values.is_empty() => "FALSE".into(),
                    Some(texts) if Some(field) == self.key() => format!("doc_key = ANY({}::text[])", params.add(texts)),
                    Some(texts) => {
                        let list = params.add(texts);
                        format!(
                            "{} = ANY(ARRAY(SELECT md5(value) FROM unnest({list}::text[]) AS value)) AND {text} = \
                             ANY({list}::text[])",
                            self.hash(field)?
                        )
                    }
                    None => {
                        let any: Result<Vec<_>> = values
                            .iter()
                            .map(|value| Ok(format!("({})", self.equals(field, value, params)?)))
                            .collect();
                        format!("({})", any?.join(" OR "))
                    }
                }
            }
            Test::Matches(pattern) => format!("{text} IS NOT NULL AND {text} ~* {}::text", params.add(pattern.clone())),
        })
    }

    fn equals(&self, field: &str, value: &Value, params: &mut Params) -> Result<String> {
        if let Some(wanted) = value.as_str() {
            let wanted = params.add(wanted.to_string());
            if Some(field) == self.key() {
                return Ok(format!("doc_key = {wanted}::text"));
            }
            return Ok(format!(
                "{} = md5({wanted}::text) AND {} = to_jsonb({wanted}::text)",
                self.hash(field)?,
                self.json(field)?
            ));
        }
        // Through the index where the field has one, and exactly.
        let typed = match (value, self.type_of(field)) {
            (Value::Bool(value), "boolean") => format!("{} = {value} AND ", self.boolean(field)?),
            _ => String::new(),
        };
        Ok(format!("{typed}{} = {}", self.json(field)?, params.json(value)))
    }

    fn conditions(&self, filter: &Filter, params: &mut Params) -> Result<String> {
        if filter.0.is_empty() {
            return Ok("TRUE".into());
        }
        let conditions: Result<Vec<_>> =
            filter.0.iter().map(|(field, test)| self.condition(field, test, params)).collect();
        Ok(conditions?.join(" AND "))
    }

    /// Writes a changed record, and its key again in case that is what changed.
    fn update(&self, doc: &str, conditions: &str) -> String {
        let key = self.key().map_or("doc_key".into(), |key| format!("({doc}) #>> '{{{key}}}'"));
        format!("UPDATE \"{}\" SET doc = {doc}, doc_key = {key} WHERE {conditions}", self.name)
    }

    fn definitions(&self) -> Result<Vec<String>> {
        let name = self.name;
        let mut statements = vec![format!(
            "CREATE TABLE IF NOT EXISTS \"{name}\" (row_id BIGSERIAL PRIMARY KEY, doc_key TEXT, doc JSONB NOT NULL)"
        )];
        if self.key().is_some() {
            statements.push(format!(
                "CREATE UNIQUE INDEX IF NOT EXISTS \"{}\" ON \"{name}\" (doc_key)",
                index_name(&format!("{name}_doc_key_unique_idx"))
            ));
        }
        for index in self.meta.get("indexes").and_then(Value::as_array).into_iter().flatten() {
            let keys = index["keys"].as_object().expect("an index has keys");
            let columns: Result<Vec<_>> = keys
                .iter()
                .map(|(field, order)| {
                    let direction = if order.as_i64() == Some(-1) { "DESC" } else { "ASC" };
                    Ok(format!("({}) {direction} NULLS LAST", self.indexed(field)?))
                })
                .collect();
            let fields: Vec<_> = keys.keys().map(|field| field.replace('.', "_")).collect();
            statements.push(format!(
                "CREATE INDEX IF NOT EXISTS \"{}\" ON \"{name}\" ({})",
                index_name(&format!("{name}_{}_idx", fields.join("_"))),
                columns?.join(", ")
            ));
        }
        Ok(statements)
    }

    fn insertion(&self, records: &[Value], params: &mut Params) -> String {
        let mut statement = format!("INSERT INTO \"{}\" (doc_key, doc) VALUES ", self.name);
        for (at, record) in records.iter().enumerate() {
            let key = self.key().and_then(|key| record.field(key)).filter(|key| !key.is_null()).map(js::to_text);
            let separator = if at == 0 { "" } else { ", " };
            let _ = write!(statement, "{separator}({}::text, {})", params.add(key), params.json(record));
        }
        statement
    }
}

fn index_name(name: &str) -> String {
    name.trim_matches('_').chars().take(63).collect()
}

fn decimal(number: f64) -> Result<String> {
    if number.is_finite() { Ok(format!("{number}")) } else { Err(Error::new("Not a number to compare with")) }
}

/// A field name as the path inside a record, once it is safe to write into a query.
fn path(field: &str) -> Result<String> {
    let safe = field
        .split('.')
        .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_'));
    if !safe {
        return Err(Error::new(format!("Unsafe field path {}", crate::log::quote(field))));
    }
    Ok(format!("{{{}}}", field.replace('.', ",")))
}

impl Postgres {
    /// Connects, and makes the tables and indexes that are missing when asked to.
    pub async fn connect(connection_string: &str, prepare: bool) -> Result<Self> {
        let (config, tls) = read_connection_string(connection_string)?;
        let manager_config = ManagerConfig { recycling_method: RecyclingMethod::Fast };
        let manager = match tls {
            Some(tls) => Manager::from_config(config, MakeRustlsConnect::new(tls), manager_config),
            None => Manager::from_config(config, NoTls, manager_config),
        };
        let pool = Pool::builder(manager)
            .max_size(POOL_SIZE)
            .runtime(Runtime::Tokio1)
            .wait_timeout(Some(Duration::from_secs(30)))
            .create_timeout(Some(Duration::from_secs(30)))
            .build()?;
        let postgres = Self { pool };
        let client = postgres.client().await?;
        client.simple_query("SELECT 1").await?;
        if prepare {
            for (name, meta) in super::tables() {
                for statement in (Table { name, meta }).definitions()? {
                    client.batch_execute(&statement).await?;
                }
            }
        }
        Ok(postgres)
    }

    async fn client(&self) -> Result<Object> {
        // The text of the pool says no more than that something failed.
        self.pool
            .get()
            .await
            .map_err(|error| if let PoolError::Backend(error) = error { error.into() } else { error.into() })
    }

    async fn run(&self, statement: &str, params: &Params) -> Result<()> {
        self.client().await?.execute(statement, &params.refs()).await?;
        Ok(())
    }

    pub async fn find(
        &self,
        table: &str,
        filter: &Filter,
        sort: Option<&Sort>,
        range: Option<(usize, usize)>,
    ) -> Result<Vec<Value>> {
        let table = Table::named(table)?;
        let mut params = Params::default();
        let conditions = table.conditions(filter, &mut params)?;
        let order = match sort {
            Some(sort) => {
                let direction = if sort.descending { "DESC" } else { "ASC" };
                format!(" ORDER BY {} {direction} NULLS LAST, row_id", table.sortable(&sort.by)?)
            }
            None => " ORDER BY row_id".into(),
        };
        let limits =
            range.map_or(String::new(), |(start, end)| format!(" OFFSET {start} LIMIT {}", end.saturating_sub(start)));
        let statement = format!("SELECT doc::text FROM \"{}\" WHERE {conditions}{order}{limits}", table.name);
        let rows = self.client().await?.query(&statement, &params.refs()).await?;
        rows.iter().map(|row| Ok(js::parse(row.try_get(0)?)?)).collect()
    }

    pub async fn select(&self, table: &str, filter: &Filter, sort: &Sort, fields: &[&str]) -> Result<Vec<Value>> {
        let table = Table::named(table)?;
        let mut params = Params::default();
        let conditions = table.conditions(filter, &mut params)?;
        let columns = fields.iter().map(|field| table.json(field)).collect::<Result<Vec<_>>>()?.join(", ");
        let direction = if sort.descending { "DESC" } else { "ASC" };
        let statement = format!(
            "SELECT jsonb_build_array({columns})::text FROM \"{}\" WHERE {conditions} ORDER BY {} {direction} NULLS \
             LAST, row_id",
            table.name,
            table.sortable(&sort.by)?
        );
        let rows = self.client().await?.query(&statement, &params.refs()).await?;
        let record = |row: &tokio_postgres::Row| {
            let values = js::parse(row.try_get(0)?)?;
            let mut record = Map::new();
            for (field, value) in fields.iter().zip(values.as_array().into_iter().flatten()) {
                js::set_path(&mut record, field, value.clone());
            }
            Ok(record.into())
        };
        rows.iter().map(record).collect()
    }

    pub async fn count(&self, table: &str, filter: &Filter) -> Result<usize> {
        let table = Table::named(table)?;
        let mut params = Params::default();
        let conditions = table.conditions(filter, &mut params)?;
        let statement = format!("SELECT COUNT(*) FROM \"{}\" WHERE {conditions}", table.name);
        let count: i64 = self.client().await?.query_one(&statement, &params.refs()).await?.try_get(0)?;
        Ok(usize::try_from(count).unwrap_or(0))
    }

    pub async fn insert(&self, table: &str, records: &[Value]) -> Result<()> {
        self.insert_replacing(table, None, records).await
    }

    pub async fn replace(&self, table: &str, replaced: &Filter, record: &Value) -> Result<()> {
        self.insert_replacing(table, Some(replaced), std::slice::from_ref(record)).await
    }

    async fn insert_replacing(&self, table: &str, replaced: Option<&Filter>, records: &[Value]) -> Result<()> {
        let table = Table::named(table)?;
        let mut client = self.client().await?;
        let transaction = client.transaction().await?;
        if let Some(filter) = replaced {
            let mut params = Params::default();
            let conditions = table.conditions(filter, &mut params)?;
            transaction.execute(&format!("DELETE FROM \"{}\" WHERE {conditions}", table.name), &params.refs()).await?;
        }
        for records in records.chunks(ROWS_PER_INSERT) {
            let mut params = Params::default();
            let statement = table.insertion(records, &mut params);
            transaction.execute(&statement, &params.refs()).await?;
        }
        transaction.commit().await?;
        Ok(())
    }

    fn update_statement(table: Table, filter: &Filter, changes: &Value) -> Result<Option<(String, Params)>> {
        let mut params = Params::default();
        let changes: Vec<_> = changes.as_object().into_iter().flatten().filter(|(field, _)| *field != "_id").collect();
        // The objects that dotted fields are in have to be there for those to be set, each made
        // once: what it is made from is the record as it was.
        let mut parents: Vec<&str> = Vec::new();
        for (field, _) in &changes {
            for (at, _) in field.match_indices('.') {
                if !parents.contains(&&field[..at]) {
                    parents.push(&field[..at]);
                }
            }
        }
        let mut doc = String::from("doc");
        for parent in parents {
            let at = path(parent)?;
            doc = format!(
                "jsonb_set({doc}, '{at}', CASE WHEN jsonb_typeof(doc #> '{at}') = 'object' THEN doc #> '{at}' ELSE \
                 '{{}}'::jsonb END, true)"
            );
        }
        for (field, value) in changes {
            doc = format!("jsonb_set({doc}, '{}', {}, true)", path(field)?, params.json(value));
        }
        if doc == "doc" {
            return Ok(None);
        }
        let conditions = table.conditions(filter, &mut params)?;
        Ok(Some((table.update(&doc, &conditions), params)))
    }

    pub async fn update(&self, table: &str, filter: &Filter, changes: &Value) -> Result<()> {
        match Self::update_statement(Table::named(table)?, filter, changes)? {
            Some((statement, params)) => self.run(&statement, &params).await,
            None => Ok(()),
        }
    }

    pub async fn update_by_key(&self, table: &str, key: &str, changes: &Map<String, Value>) -> Result<()> {
        let table = Table::named(table)?;
        let mut client = self.client().await?;
        let transaction = client.transaction().await?;
        for (id, changes) in changes {
            if let Some((statement, params)) = Self::update_statement(table, &Filter::by(key, id.as_str()), changes)? {
                transaction.execute(&statement, &params.refs()).await?;
            }
        }
        transaction.commit().await?;
        Ok(())
    }

    pub async fn remove(&self, table: &str, filter: &Filter) -> Result<()> {
        let table = Table::named(table)?;
        let mut params = Params::default();
        let conditions = table.conditions(filter, &mut params)?;
        self.run(&format!("DELETE FROM \"{}\" WHERE {conditions}", table.name), &params).await
    }

    /// Replaces everything, or nothing when any of it fails.
    pub async fn replace_all(&self, tables: &Value) -> Result<()> {
        let mut client = self.client().await?;
        let transaction = client.transaction().await?;
        for (name, meta) in super::tables() {
            transaction.batch_execute(&format!("DELETE FROM \"{name}\"")).await?;
            for records in tables.list(name).chunks(ROWS_PER_INSERT) {
                let mut params = Params::default();
                let statement = (Table { name, meta }).insertion(records, &mut params);
                transaction.execute(&statement, &params.refs()).await?;
            }
        }
        transaction.commit().await?;
        Ok(())
    }
}

/// The driver's settings and those for TLS, with each sslmode meaning what libpq has it mean.
/// Without one the connection is not encrypted.
fn read_connection_string(text: &str) -> Result<(tokio_postgres::Config, Option<ClientConfig>)> {
    // The text may hold a password, so no error repeats it.
    let mut url = url::Url::parse(text.trim()).map_err(|_| Error::new("Not a PostgreSQL connection string"))?;
    if !["postgres", "postgresql"].contains(&url.scheme()) {
        return Err(Error::new("Not a PostgreSQL connection string"));
    }
    let settings: HashMap<String, String> = url.query_pairs().into_owned().collect();
    url.set_query(None);
    let kept: Vec<_> = settings.iter().filter(|(name, _)| DRIVER_SETTINGS.contains(&name.as_str())).collect();
    if !kept.is_empty() {
        url.query_pairs_mut().extend_pairs(kept);
    }
    // The driver decodes %20 but takes a plus as it is.
    let address = url.as_str().replace('+', "%20");
    let mut config: tokio_postgres::Config =
        address.parse().map_err(|_| Error::new("The PostgreSQL connection string cannot be read"))?;
    if config.get_connect_timeout().is_none() {
        config.connect_timeout(Duration::from_secs(10));
    }

    let setting = |name: &str| settings.get(name).map(String::as_str).filter(|value| !value.is_empty());
    let root = setting("sslrootcert");
    let (mode, check) = match setting("sslmode") {
        None | Some("disable") => {
            config.ssl_mode(SslMode::Disable);
            return Ok((config, None));
        }
        Some("allow" | "prefer") => (SslMode::Prefer, Check::Nothing),
        Some("no-verify") => (SslMode::Require, Check::Nothing),
        // libpq checks the authority too once it is told which one to trust.
        Some("require") if root.is_none() => (SslMode::Require, Check::Nothing),
        Some("require" | "verify-ca") => (SslMode::Require, Check::Authority),
        Some("verify-full") => (SslMode::Require, Check::Everything),
        Some(mode) => return Err(Error::new(format!("Unknown sslmode {}", crate::log::quote(mode)))),
    };
    config.ssl_mode(mode);
    Ok((config, Some(tls::client_with_files(check, root, setting("sslcert"), setting("sslkey"))?)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conditions(table: &str, filter: Filter) -> (String, usize) {
        let mut params = Params::default();
        let sql = Table::named(table).unwrap().conditions(&filter, &mut params).unwrap();
        (sql, params.0.len())
    }

    #[test]
    fn a_lookup_uses_the_expression_its_index_was_made_with() {
        let index = Table::named("files").unwrap().definitions().unwrap();
        let index = index.iter().find(|statement| statement.contains("files_share_id_idx")).unwrap();
        let expression = "CASE WHEN doc #>> '{share_id}' IS NULL THEN NULL ELSE md5(doc #>> '{share_id}') END";
        assert!(index.contains(&format!("({expression}) ASC NULLS LAST")), "{index}");
        let (sql, _) = conditions("files", Filter::by("share_id", "x"));
        assert!(sql.starts_with(&format!("{expression} = md5($1::text)")), "{sql}");
        assert_eq!(conditions("files", Filter::by("uid", "x")).0, "doc_key = $1::text");
    }

    #[test]
    fn only_a_table_that_is_declared_is_asked() {
        assert_eq!(Table::named("files; --").err().unwrap().message, "There is no table 'files; --'");
    }

    /// Which a server without TLS answers too, when it is only preferred.
    #[tokio::test]
    async fn a_connection_can_be_over_tls() {
        let Ok(databases) = std::env::var("YTDL_TEST_DATABASES") else { return };
        for address in databases.split_whitespace().filter(|address| address.starts_with("postgres")) {
            let postgres = Postgres::connect(&format!("{address}?sslmode=prefer"), false).await.unwrap();
            assert_eq!(postgres.count("files", &Filter::all()).await.unwrap(), 0);
        }
    }

    #[test]
    fn values_are_only_ever_parameters() {
        let hostile = "'; DROP TABLE files; --";
        for filter in [
            Filter::by("url", hostile),
            Filter::all().any_of("url", [hostile]),
            Filter::all().when("title", Test::Matches(hostile.into())),
        ] {
            let (sql, params) = conditions("files", filter);
            assert!(!sql.contains("DROP") && params == 1, "{sql}");
        }
        let mut params = Params::default();
        assert!(Table::named("files").unwrap().conditions(&Filter::by("a' OR 1", 1), &mut params).is_err());
    }

    #[test]
    fn connection_strings_are_read_as_libpq_does() {
        let read =
            |text: &str| read_connection_string(text).map(|(config, tls)| (config.get_ssl_mode(), tls.is_some()));
        assert_eq!(read("postgres://u:p@h/db").unwrap(), (SslMode::Disable, false));
        assert_eq!(
            read("postgresql://u:p@h/db?sslmode=require&uselibpqcompat=true").unwrap(),
            (SslMode::Require, true)
        );
        assert_eq!(read("postgres://u:p@h/db?sslmode=prefer").unwrap(), (SslMode::Prefer, true));
        assert_eq!(read("postgres://u:p@h/db?sslmode=verify-full").unwrap(), (SslMode::Require, true));
        for refused in ["mongodb://h/db", "nonsense", "postgres://u:secret@h/db?sslmode=maybe"] {
            assert!(!read(refused).unwrap_err().message.contains("secret"));
        }
        assert_eq!(read("postgres://u:p@h/db?sslmode=no-verify").unwrap(), (SslMode::Require, true));
        assert_eq!(read("postgres://u:p@h/db?sslmode=verify-ca").unwrap(), (SslMode::Require, true));
        let (config, _) = read_connection_string("postgres://u@h/db?connect_timeout=3").unwrap();
        assert_eq!(config.get_connect_timeout(), Some(&Duration::from_secs(3)));
        let (config, _) = read_connection_string("postgres://u:a%2Bb%20c@h:5433/db?application_name=my+app").unwrap();
        assert_eq!(config.get_password(), Some(&b"a+b c"[..]));
        assert_eq!(config.get_application_name(), Some("my app"));
        assert_eq!(config.get_ports(), [5433]);
    }
}
