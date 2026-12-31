//! What a lookup asks of a record, and the order it wants them in.

use crate::error::{Error, Result};
use crate::js;
use serde_json::{Map, Value};
use std::cmp::Ordering;
use std::collections::HashSet;

#[derive(Clone, Debug)]
pub enum Test {
    /// The field is missing or null.
    Missing,
    /// The field has some value.
    Present,
    Is(Value),
    Below(f64),
    In(Vec<Value>),
    /// Text in which the pattern occurs, whatever the case.
    Matches(String),
    /// Any of these words, or one with the same stem, in what MongoDB has indexed of a record.
    /// Whichever field is named, and only there: see `Db::finds_words`.
    Words(String),
    /// A title or an uploader in which the pattern occurs, whatever the case. Whichever field is
    /// named, and only with MongoDB, for text its index does not split into words.
    Within(String),
    /// What an object or a list in a request turns into. No field is stored that way, and a
    /// client must never get to write a test of its own.
    Never,
}

/// Fields and what each must be. All of them have to hold.
#[derive(Clone, Debug, Default)]
pub struct Filter(pub Vec<(String, Test)>);

impl Filter {
    pub fn all() -> Self {
        Self::default()
    }

    /// Starts with one field: null finds records without it.
    pub fn by(field: &str, value: impl Into<Value>) -> Self {
        Self::all().and(field, value)
    }

    pub fn and(self, field: &str, value: impl Into<Value>) -> Self {
        let test = match value.into() {
            Value::Null => Test::Missing,
            Value::Array(_) | Value::Object(_) => Test::Never,
            value => Test::Is(value),
        };
        self.when(field, test)
    }

    pub fn when(mut self, field: &str, test: Test) -> Self {
        self.0.push((field.to_string(), test));
        self
    }

    /// Any of the values.
    pub fn any_of(self, field: &str, values: impl IntoIterator<Item = impl Into<Value>>) -> Self {
        self.when(field, Test::In(values.into_iter().map(Into::into).collect()))
    }

    /// The same, ready to be tried against many records.
    pub fn compile(&self) -> Result<Compiled<'_>> {
        let tests = self.0.iter().map(|(field, test)| {
            let ready = match test {
                Test::Matches(pattern) => {
                    let pattern = regex::RegexBuilder::new(pattern).case_insensitive(true).build();
                    Ready::Pattern(pattern.map_err(|_| Error::refused(400, "The search is not a valid pattern"))?)
                }
                Test::In(values) => match values.iter().map(Value::as_str).collect() {
                    Some(texts) => Ready::Texts(texts),
                    None => Ready::Nothing,
                },
                _ => Ready::Nothing,
            };
            Ok((field.as_str(), test, ready))
        });
        Ok(Compiled(tests.collect::<Result<_>>()?))
    }
}

/// What makes a test quicker to try again and again.
enum Ready<'a> {
    Nothing,
    Pattern(regex::Regex),
    /// All of the values, which can be thousands.
    Texts(HashSet<&'a str>),
}

pub struct Compiled<'a>(Vec<(&'a str, &'a Test, Ready<'a>)>);

impl Compiled<'_> {
    pub fn matches(&self, record: &Value) -> bool {
        self.0.iter().all(|(field, test, ready)| {
            let value = js::get_path(record, field).filter(|value| !value.is_null());
            match (test, ready) {
                (_, Ready::Pattern(pattern)) => {
                    value.and_then(Value::as_str).is_some_and(|text| pattern.is_match(text))
                }
                (_, Ready::Texts(texts)) => value.and_then(Value::as_str).is_some_and(|text| texts.contains(text)),
                (Test::Missing, _) => value.is_none(),
                (Test::Present, _) => value.is_some(),
                (Test::Is(wanted), _) => value.is_some_and(|value| js::strict_equals(value, wanted)),
                (Test::Below(limit), _) => value.is_some_and(|value| js::to_number(value) < *limit),
                (Test::In(values), _) => {
                    value.is_some_and(|value| values.iter().any(|wanted| js::strict_equals(value, wanted)))
                }
                (Test::Matches(_) | Test::Words(_) | Test::Within(_) | Test::Never, _) => false,
            }
        })
    }
}

#[derive(Clone, Debug)]
pub struct Sort {
    pub by: String,
    pub descending: bool,
}

impl Sort {
    pub fn ascending(by: &str) -> Self {
        Self { by: by.into(), descending: false }
    }

    pub fn descending(by: &str) -> Self {
        Self { by: by.into(), descending: true }
    }
}

/// A sortable form of a field. JavaScript's own comparison is not consistent between text and
/// numbers, and a sort needs one that is, so numbers come before text.
enum Key {
    Number(f64),
    Text(Vec<u16>),
}

impl Key {
    fn of(record: &Value, field: &str) -> Option<Self> {
        let value = js::get_path(record, field).filter(|value| !value.is_null())?;
        if field == "upload_date" {
            return normalize_upload_date(&js::to_text(value)).map(|date| Self::Text(date.encode_utf16().collect()));
        }
        Some(match value {
            Value::Number(_) | Value::Bool(_) => Self::Number(js::to_number(value)),
            value => Self::Text(js::to_text(value).encode_utf16().collect()),
        })
    }

    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            // Adding zero turns -0 into 0, which total_cmp tells apart.
            (Self::Number(left), Self::Number(right)) => (left + 0.0).total_cmp(&(right + 0.0)),
            (Self::Text(left), Self::Text(right)) => left.cmp(right),
            (Self::Number(_), Self::Text(_)) => Ordering::Less,
            (Self::Text(_), Self::Number(_)) => Ordering::Greater,
        }
    }
}

/// Sorts records, those without the field last whichever way it goes.
pub fn sort_records(records: &mut Vec<Value>, sort: &Sort) {
    let mut keyed: Vec<_> =
        std::mem::take(records).into_iter().map(|record| (Key::of(&record, &sort.by), record)).collect();
    keyed.sort_by(|(left, _), (right, _)| match (left, right) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(left), Some(right)) if sort.descending => right.cmp(left),
        (Some(left), Some(right)) => left.cmp(right),
    });
    records.extend(keyed.into_iter().map(|(_, record)| record));
}

/// An upload date as year-month-day, from any of the forms they were stored in over the years.
fn normalize_upload_date(value: &str) -> Option<String> {
    let text = js::trim(value);
    if text.is_empty() || text.eq_ignore_ascii_case("N/A") {
        return None;
    }
    let digits = |part: &str, least: usize, most: usize| {
        (least..=most).contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_digit())
    };
    if let Some(start) = text.get(..10) {
        let parts: Vec<_> = start.split('-').collect();
        if let [year, month, day] = parts[..]
            && digits(year, 4, 4)
            && digits(month, 2, 2)
            && digits(day, 2, 2)
        {
            return Some(start.into());
        }
    }
    if digits(text, 8, 8) {
        return Some(format!("{}-{}-{}", &text[..4], &text[4..6], &text[6..]));
    }
    let parts: Vec<_> = text.split('/').collect();
    if let [month, day, year] = parts[..]
        && digits(month, 1, 2)
        && digits(day, 1, 2)
        && (digits(year, 2, 2) || digits(year, 4, 4))
    {
        let number: u32 = year.parse().ok()?;
        let year = match (year.len(), number) {
            (2, 70..) => number + 1900,
            (2, _) => number + 2000,
            _ => number,
        };
        return Some(format!("{year}-{month:0>2}-{day:0>2}"));
    }
    let parsed = chrono::DateTime::parse_from_rfc3339(text).or_else(|_| chrono::DateTime::parse_from_rfc2822(text));
    Some(parsed.map_or_else(|_| text.into(), |date| date.to_utc().format("%Y-%m-%d").to_string()))
}

/// Just the fields asked for, of those a record has.
pub fn project(record: &Value, fields: &[&str]) -> Value {
    let mut projected = Map::new();
    for field in fields {
        if let Some(value) = js::get_path(record, field) {
            js::set_path(&mut projected, field, value.clone());
        }
    }
    Value::Object(projected)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn finds(filter: Filter, record: Value) -> bool {
        filter.compile().unwrap().matches(&record)
    }

    #[test]
    fn a_year_of_two_digits_is_of_the_last_hundred() {
        let dates = ["1/2/69", "1/2/70", "1/2/1950"].map(|date| normalize_upload_date(date).unwrap());
        assert_eq!(dates, ["2069-01-02", "1970-01-02", "1950-01-02"]);
    }

    #[test]
    fn a_null_finds_missing_and_null() {
        assert!(finds(Filter::by("sub_id", Value::Null), json!({})));
        assert!(finds(Filter::by("sub_id", Value::Null), json!({"sub_id": null})));
        assert!(!finds(Filter::by("sub_id", Value::Null), json!({"sub_id": "a"})));
    }

    #[test]
    fn a_request_cannot_write_a_test() {
        for value in [json!({"$ne": null}), json!([]), json!({})] {
            assert!(!finds(Filter::by("uid", value), json!({"uid": "a"})));
        }
    }

    #[test]
    fn compares_without_converting() {
        assert!(finds(Filter::by("n", 1), json!({"n": 1.0})));
        assert!(!finds(Filter::by("n", "1"), json!({"n": 1})));
        assert!(finds(Filter::by("category.uid", "c"), json!({"category": {"uid": "c"}})));
        assert!(finds(Filter::all().when("title", Test::Matches("ÉT".into())), json!({"title": "un été"})));
    }

    #[test]
    fn sorts_records_without_the_field_last() {
        let sorted = |sort: Sort| {
            let mut records = vec![json!({"n": 2}), json!({}), json!({"n": "a"}), json!({"n": 1}), json!({"n": null})];
            sort_records(&mut records, &sort);
            records.iter().map(|record| js::stringify(&record["n"])).collect::<Vec<_>>().join(" ")
        };
        assert_eq!(sorted(Sort::ascending("n")), "1 2 \"a\" null null");
        assert_eq!(sorted(Sort::descending("n")), "\"a\" 2 1 null null");
    }

    #[test]
    fn reads_every_form_of_upload_date() {
        for (stored, date) in [
            ("20240102", "2024-01-02"),
            ("2024-01-02T10:00:00Z", "2024-01-02"),
            ("1/2/24", "2024-01-02"),
            ("1/2/1999", "1999-01-02"),
        ] {
            assert_eq!(normalize_upload_date(stored).as_deref(), Some(date));
        }
        assert_eq!(normalize_upload_date("N/A"), None);
        assert_eq!(normalize_upload_date("été 2024é").as_deref(), Some("été 2024é"));
    }
}
