//! The database on a server, of either kind.

use super::Kind;
use super::filter::{Filter, Sort};
use super::mongo::Mongo;
use super::postgres::Postgres;
use crate::error::{Error, Result};
use crate::log;
use serde_json::{Map, Value};
use std::time::Duration;

const CONNECTION_RETRIES: usize = 5;
const RETRY_DELAY: Duration = Duration::from_secs(2);

pub enum Remote {
    Mongo(Mongo),
    Postgres(Postgres),
}

macro_rules! either {
    ($remote:ident, $db:ident => $call:expr) => {
        match $remote {
            Self::Mongo($db) => $call.await,
            Self::Postgres($db) => $call.await,
        }
    };
}

impl Remote {
    async fn connect_once(kind: Kind, connection_string: &str, prepare: bool) -> Result<Self> {
        Ok(match kind {
            Kind::Postgres => Self::Postgres(Postgres::connect(connection_string, prepare).await?),
            Kind::Mongo => Self::Mongo(Mongo::connect(connection_string, prepare).await?),
            Kind::Local => return Err(Error::new("The local DB is not on a server")),
        })
    }

    /// Whether a connection string can be used, by using it once.
    pub async fn test(kind: Kind, connection_string: &str) -> Result<()> {
        Self::connect_once(kind, connection_string, false).await.map(|_| ())
    }

    /// Connects, and makes the tables that are missing. A database that is only starting too is
    /// waited for.
    pub async fn connect(kind: Kind, connection_string: &str) -> Result<Self> {
        if connection_string.trim().is_empty() {
            return Err(Error::new(format!("No {} connection string has been configured", kind.label())));
        }
        let mut attempt = 0;
        loop {
            match Self::connect_once(kind, connection_string, true).await {
                Ok(remote) => return Ok(remote),
                Err(error) if attempt == CONNECTION_RETRIES => {
                    return Err(error.context(format!("Could not connect to {}", kind.label())));
                }
                Err(error) => log::warn(format!("{} connection failed, and is tried again: {error}", kind.label())),
            }
            attempt += 1;
            tokio::time::sleep(RETRY_DELAY).await;
        }
    }

    pub fn kind(&self) -> Kind {
        match self {
            Self::Mongo(_) => Kind::Mongo,
            Self::Postgres(_) => Kind::Postgres,
        }
    }

    pub async fn find(
        &self,
        table: &str,
        filter: &Filter,
        sort: Option<&Sort>,
        range: Option<(usize, usize)>,
    ) -> Result<Vec<Value>> {
        either!(self, db => db.find(table, filter, sort, range))
    }

    pub async fn select(&self, table: &str, filter: &Filter, sort: &Sort, fields: &[&str]) -> Result<Vec<Value>> {
        either!(self, db => db.select(table, filter, sort, fields))
    }

    pub async fn count(&self, table: &str, filter: &Filter) -> Result<usize> {
        either!(self, db => db.count(table, filter))
    }

    pub async fn insert(&self, table: &str, records: &[Value]) -> Result<()> {
        either!(self, db => db.insert(table, records))
    }

    pub async fn replace(&self, table: &str, replaced: &Filter, record: &Value) -> Result<()> {
        either!(self, db => db.replace(table, replaced, record))
    }

    pub async fn update(&self, table: &str, filter: &Filter, changes: &Value) -> Result<()> {
        either!(self, db => db.update(table, filter, changes))
    }

    pub async fn update_by_key(&self, table: &str, key: &str, changes: &Map<String, Value>) -> Result<()> {
        either!(self, db => db.update_by_key(table, key, changes))
    }

    pub async fn remove(&self, table: &str, filter: &Filter) -> Result<()> {
        either!(self, db => db.remove(table, filter))
    }

    pub async fn replace_all(&self, tables: &Value) -> Result<()> {
        either!(self, db => db.replace_all(tables))
    }

    pub async fn has_records(&self) -> Result<bool> {
        for (name, _) in super::tables() {
            if self.count(name, &Filter::all()).await? > 0 {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub async fn all_tables(&self) -> Result<Value> {
        let mut tables = Map::new();
        for (name, _) in super::tables() {
            tables.insert(name.into(), self.find(name, &Filter::all(), None, None).await?.into());
        }
        Ok(tables.into())
    }
}
