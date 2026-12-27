//! The local database: every table in appdata/local_db.json, read once and kept in memory.

use super::filter::{Compiled, Filter, Sort, project, sort_records};
use crate::error::Result;
use crate::js::{self, Fields};
use crate::jsonfile::JsonFile;
use serde_json::{Map, Value};
use std::path::Path;

pub struct Local(JsonFile);

type Tables = Map<String, Value>;

fn rows<'a>(tables: &'a mut Tables, table: &str) -> &'a mut Vec<Value> {
    let rows = tables.entry(table).or_insert_with(|| Value::Array(Vec::new()));
    if !rows.is_array() {
        *rows = Value::Array(Vec::new());
    }
    rows.as_array_mut().expect("just made a list")
}

/// Edits the first record that matches, or each of them.
fn edit_rows(
    tables: &mut Tables,
    table: &str,
    filter: &Compiled,
    every: bool,
    edit: &mut impl FnMut(&mut Map<String, Value>),
) {
    let matches = rows(tables, table).iter_mut().filter(|record| filter.matches(record));
    matches.take(if every { usize::MAX } else { 1 }).filter_map(Value::as_object_mut).for_each(edit);
}

impl Local {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let file = JsonFile::open(path.as_ref())?;
        file.set_defaults(super::tables().map(|(name, _)| (name.to_string(), Value::Array(Vec::new()))).collect())?;
        Ok(Self(file))
    }

    pub fn has_records(&self) -> bool {
        self.0.view(|tables| super::tables().any(|(name, _)| !tables.list(name).is_empty()))
    }

    pub fn find(
        &self,
        table: &str,
        filter: &Filter,
        sort: Option<&Sort>,
        range: Option<(usize, usize)>,
    ) -> Result<Vec<Value>> {
        let filter = filter.compile()?;
        let (start, end) = range.unwrap_or((0, usize::MAX));
        let count = end.saturating_sub(start);
        self.0.view(|tables| {
            let found = tables.list(table).iter().filter(|record| filter.matches(record));
            let Some(sort) = sort else {
                return Ok(found.skip(start).take(count).cloned().collect());
            };
            let mut records = found.cloned().collect();
            sort_records(&mut records, sort);
            Ok(records.into_iter().skip(start).take(count).collect())
        })
    }

    pub fn select(&self, table: &str, filter: &Filter, sort: &Sort, fields: &[&str]) -> Result<Vec<Value>> {
        let filter = filter.compile()?;
        let mut records: Vec<Value> = self.0.view(|tables| {
            let found = tables.list(table).iter().filter(|record| filter.matches(record));
            found.map(|record| project(record, fields)).collect()
        });
        sort_records(&mut records, sort);
        Ok(records)
    }

    pub fn count(&self, table: &str, filter: &Filter) -> Result<usize> {
        let filter = filter.compile()?;
        Ok(self.0.view(|tables| tables.list(table).iter().filter(|record| filter.matches(record)).count()))
    }

    pub fn insert(&self, table: &str, records: Vec<Value>, replacing: Option<&Filter>) -> Result<()> {
        let replaced = replacing.map(Filter::compile).transpose()?;
        self.0.change(|tables| {
            let rows = rows(tables, table);
            if let Some(replaced) = replaced {
                rows.retain(|record| !replaced.matches(record));
            }
            rows.extend(records);
        })
    }

    pub fn edit(
        &self,
        table: &str,
        filter: &Filter,
        every: bool,
        mut edit: impl FnMut(&mut Map<String, Value>),
    ) -> Result<()> {
        let filter = filter.compile()?;
        self.0.change(|tables| edit_rows(tables, table, &filter, every, &mut edit))
    }

    /// The same for the first match, kept in memory until something else is written.
    pub fn note(&self, table: &str, filter: &Filter, mut edit: impl FnMut(&mut Map<String, Value>)) -> Result<()> {
        let filter = filter.compile()?;
        self.0.change_in_memory(|tables| edit_rows(tables, table, &filter, false, &mut edit));
        Ok(())
    }

    pub fn edit_by_key(&self, table: &str, key: &str, changes: &Map<String, Value>) -> Result<()> {
        self.edit(table, &Filter::all(), true, |record| {
            let Some(id) = record.field(key).map(js::to_text) else { return };
            if let Some(changes) = changes.get(&id) {
                super::assign(record, changes);
            }
        })
    }

    pub fn remove(&self, table: &str, filter: &Filter) -> Result<()> {
        let filter = filter.compile()?;
        self.0.change(|tables| rows(tables, table).retain(|record| !filter.matches(record)))
    }

    pub fn all_tables(&self) -> Value {
        self.0.view(|tables| super::tables().map(|(name, _)| (name.to_string(), tables.value(name))).collect())
    }

    /// Replaces everything, in one write.
    pub fn replace_all(&self, new: &Value) -> Result<()> {
        self.0.change(|tables| {
            for (name, _) in super::tables() {
                tables.insert(name.into(), Value::Array(new.list(name).to_vec()));
            }
        })
    }
}
