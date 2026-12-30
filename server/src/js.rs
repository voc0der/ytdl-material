//! The parts of JavaScript's behavior that stored data and responses depend on.
//!
//! Releases before 1.5.0 were written in it. Their files are read and written on, their clients are
//! answered the same, and the library hash is a digest of JSON text, so numbers and text have to
//! come out as JavaScript writes them.

use serde::Serialize;
use serde_json::ser::Formatter;
use serde_json::{Map, Number, Value};
use std::cmp::Ordering;
use std::io;

/// The largest integer a JavaScript number holds exactly.
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// Writes JSON as `JSON.stringify` does: compact, or indented by two spaces.
struct JsFormatter {
    pretty: bool,
    depth: usize,
    has_value: bool,
}

impl JsFormatter {
    fn newline<W: ?Sized + io::Write>(&self, writer: &mut W) -> io::Result<()> {
        writer.write_all(b"\n")?;
        for _ in 0..self.depth {
            writer.write_all(b"  ")?;
        }
        Ok(())
    }

    fn open<W: ?Sized + io::Write>(&mut self, writer: &mut W, bracket: &[u8]) -> io::Result<()> {
        self.depth += 1;
        self.has_value = false;
        writer.write_all(bracket)
    }

    fn close<W: ?Sized + io::Write>(&mut self, writer: &mut W, bracket: &[u8]) -> io::Result<()> {
        self.depth -= 1;
        if self.pretty && self.has_value {
            self.newline(writer)?;
        }
        self.has_value = true;
        writer.write_all(bracket)
    }

    fn separate<W: ?Sized + io::Write>(&mut self, writer: &mut W, first: bool) -> io::Result<()> {
        if !first {
            writer.write_all(b",")?;
        }
        if self.pretty {
            self.newline(writer)?;
        }
        Ok(())
    }
}

impl Formatter for JsFormatter {
    fn write_u64<W: ?Sized + io::Write>(&mut self, writer: &mut W, value: u64) -> io::Result<()> {
        if value > MAX_SAFE_INTEGER {
            return self.write_f64(writer, value as f64);
        }
        write!(writer, "{value}")
    }

    fn write_i64<W: ?Sized + io::Write>(&mut self, writer: &mut W, value: i64) -> io::Result<()> {
        if value.unsigned_abs() > MAX_SAFE_INTEGER {
            return self.write_f64(writer, value as f64);
        }
        write!(writer, "{value}")
    }

    fn write_f64<W: ?Sized + io::Write>(&mut self, writer: &mut W, value: f64) -> io::Result<()> {
        writer.write_all(ryu_js::Buffer::new().format_finite(value).as_bytes())
    }

    fn begin_array<W: ?Sized + io::Write>(&mut self, writer: &mut W) -> io::Result<()> {
        self.open(writer, b"[")
    }

    fn end_array<W: ?Sized + io::Write>(&mut self, writer: &mut W) -> io::Result<()> {
        self.close(writer, b"]")
    }

    fn begin_array_value<W: ?Sized + io::Write>(&mut self, writer: &mut W, first: bool) -> io::Result<()> {
        self.separate(writer, first)
    }

    fn end_array_value<W: ?Sized + io::Write>(&mut self, _writer: &mut W) -> io::Result<()> {
        self.has_value = true;
        Ok(())
    }

    fn begin_object<W: ?Sized + io::Write>(&mut self, writer: &mut W) -> io::Result<()> {
        self.open(writer, b"{")
    }

    fn end_object<W: ?Sized + io::Write>(&mut self, writer: &mut W) -> io::Result<()> {
        self.close(writer, b"}")
    }

    fn begin_object_key<W: ?Sized + io::Write>(&mut self, writer: &mut W, first: bool) -> io::Result<()> {
        self.separate(writer, first)
    }

    fn begin_object_value<W: ?Sized + io::Write>(&mut self, writer: &mut W) -> io::Result<()> {
        writer.write_all(if self.pretty { b": " } else { b":" })
    }

    fn end_object_value<W: ?Sized + io::Write>(&mut self, _writer: &mut W) -> io::Result<()> {
        self.has_value = true;
        Ok(())
    }
}

fn write_json(value: &Value, pretty: bool) -> String {
    let mut out = Vec::new();
    let formatter = JsFormatter { pretty, depth: 0, has_value: false };
    let mut serializer = serde_json::Serializer::with_formatter(&mut out, formatter);
    value.serialize(&mut serializer).expect("writing JSON to memory cannot fail");
    String::from_utf8(out).expect("JSON text is UTF-8")
}

/// `JSON.stringify(value)`
pub fn stringify(value: &Value) -> String {
    write_json(value, false)
}

/// `JSON.stringify(value, null, 2)`
pub fn stringify_pretty(value: &Value) -> String {
    write_json(value, true)
}

/// `JSON.parse(text)`, except that half of a surrogate pair, which JavaScript strings can hold
/// and Rust's cannot, becomes the replacement character instead of failing the whole document.
pub fn parse(text: &str) -> Result<Value, serde_json::Error> {
    match serde_json::from_str(text) {
        Ok(value) => Ok(value),
        Err(error) => match replace_lone_surrogates(text) {
            Some(repaired) => serde_json::from_str(&repaired),
            None => Err(error),
        },
    }
}

/// None when the text holds no lone surrogate escape, and so has nothing to repair.
fn replace_lone_surrogates(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let unit_at = |at: usize| -> Option<u32> {
        if bytes.get(at) != Some(&b'\\') || bytes.get(at + 1) != Some(&b'u') {
            return None;
        }
        let digits = std::str::from_utf8(bytes.get(at + 2..at + 6)?).ok()?;
        digits.bytes().all(|b| b.is_ascii_hexdigit()).then(|| u32::from_str_radix(digits, 16).ok())?
    };

    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] != b'\\' {
            at += 1;
            continue;
        }
        match unit_at(at) {
            Some(0xD800..=0xDBFF) if matches!(unit_at(at + 6), Some(0xDC00..=0xDFFF)) => at += 12,
            Some(0xD800..=0xDFFF) => {
                out.push_str(&text[copied..at]);
                out.push_str("\\ufffd");
                at += 6;
                copied = at;
            }
            Some(_) => at += 6,
            // Past the escaped character too, so that an escaped backslash starts nothing.
            None => at += 2,
        }
    }
    if copied == 0 {
        return None;
    }
    out.push_str(&text[copied..]);
    Some(out)
}

/// A number the way JavaScript prints it, so 3.0 is `3`. NaN and the infinities have no JSON.
pub fn number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER as f64 {
        return Value::from(value as i64);
    }
    Number::from_f64(value).map_or(Value::Null, Value::Number)
}

pub fn number_to_string(value: f64) -> String {
    ryu_js::Buffer::new().format(value).to_string()
}

/// `Boolean(value)`
pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|number| number != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `String(value)`
pub fn to_text(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(value) => value.to_string(),
        Value::Number(number) => number_to_string(number.as_f64().unwrap_or(f64::NAN)),
        Value::String(text) => text.clone(),
        Value::Array(items) => {
            let parts: Vec<String> =
                items.iter().map(|item| if item.is_null() { String::new() } else { to_text(item) }).collect();
            parts.join(",")
        }
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `Number(text)`
pub fn text_to_number(text: &str) -> f64 {
    let trimmed = trim(text);
    if trimmed.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = trimmed.strip_prefix(prefix) {
            return u64::from_str_radix(digits, radix).map_or(f64::NAN, |value| value as f64);
        }
    }
    match trimmed.trim_start_matches(['+', '-']) {
        "Infinity" => trimmed.parse().unwrap_or(f64::NAN),
        // Rust also reads "inf", "nan" and their other spellings. JavaScript does not.
        rest if rest.starts_with(|c: char| c.is_ascii_digit() || c == '.') => trimmed.parse().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

/// `Number(value)`
pub fn to_number(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Bool(value) => f64::from(u8::from(*value)),
        Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
        Value::String(text) => text_to_number(text),
        Value::Array(_) => text_to_number(&to_text(value)),
        Value::Object(_) => f64::NAN,
    }
}

/// `Number(value)` when the value may be missing, where `Number(undefined)` is NaN.
pub fn opt_to_number(value: Option<&Value>) -> f64 {
    value.map_or(f64::NAN, to_number)
}

/// The number when there is one and it is finite: `Number.isFinite(value) ? value : null`.
pub fn finite(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64).filter(|number| number.is_finite())
}

/// The same for one that may be written as text, as settings and requests have them. Nothing at
/// all is no number, where `Number` makes it a zero.
pub fn numeric(value: Option<&Value>) -> Option<f64> {
    let number = match value? {
        Value::String(text) if trim(text).is_empty() => return None,
        value @ (Value::String(_) | Value::Number(_)) => to_number(value),
        _ => return None,
    };
    number.is_finite().then_some(number)
}

/// `parseInt(text, 10)`
pub fn parse_int(text: &str) -> f64 {
    let trimmed = trim(text);
    let (sign, digits) = match trimmed.strip_prefix('-') {
        Some(rest) => (-1.0, rest),
        None => (1.0, trimmed.strip_prefix('+').unwrap_or(trimmed)),
    };
    let end = digits.find(|c: char| !c.is_ascii_digit()).unwrap_or(digits.len());
    if end == 0 { f64::NAN } else { sign * digits[..end].parse::<f64>().unwrap_or(f64::NAN) }
}

/// `text.trim()`, which also removes a byte order mark.
pub fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| c.is_whitespace() && c != '\u{85}' || c == '\u{feff}')
}

/// `text.slice(0, length)`, which counts UTF-16 units. A pair is never cut in half.
pub fn slice_to(text: &str, length: usize) -> &str {
    let mut units = 0;
    for (at, c) in text.char_indices() {
        units += c.len_utf16();
        if units > length {
            return &text[..at];
        }
    }
    text
}

/// `left < right` and `left > right` for two strings, which compare by UTF-16 unit.
pub fn compare_text(left: &str, right: &str) -> Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

/// `left === right`. Objects and arrays are only ever equal to themselves.
pub fn strict_equals(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => left.as_f64() == right.as_f64(),
        (Value::Array(_) | Value::Object(_), _) => false,
        _ => left == right,
    }
}

/// `_.get(value, 'dotted.path')`
pub fn get_path<'a>(value: &'a Value, path: &str) -> Option<&'a Value> {
    // A key that itself holds the dots wins, as it does in lodash.
    if let Some(found) = value.as_object().and_then(|object| object.get(path)) {
        return Some(found);
    }
    path.split('.').try_fold(value, |node, part| match node {
        Value::Object(object) => object.get(part),
        Value::Array(items) => items.get(part.parse::<usize>().ok()?),
        _ => None,
    })
}

/// Sets a dotted path, making the objects on the way that are missing.
pub fn set_path(root: &mut Map<String, Value>, path: &str, value: Value) {
    match path.split_once('.') {
        None => {
            root.insert(path.to_string(), value);
        }
        Some((head, rest)) => {
            let child = root.entry(head).or_insert_with(|| Value::Object(Map::new()));
            if !child.is_object() {
                *child = Value::Object(Map::new());
            }
            set_path(child.as_object_mut().expect("just made an object"), rest, value);
        }
    }
}

/// Deletes a dotted path. Says whether it was there.
pub fn remove_path(root: &mut Value, path: &str) -> bool {
    let (parent, field) = match path.rsplit_once('.') {
        Some((parent, field)) => (path_mut(root, parent), field),
        None => (Some(root), path),
    };
    // Not remove(), which moves the last key into the gap.
    parent.and_then(Value::as_object_mut).is_some_and(|object| object.shift_remove(field).is_some())
}

pub fn path_mut<'a>(root: &'a mut Value, path: &str) -> Option<&'a mut Value> {
    path.split('.').try_fold(root, |node, part| node.as_object_mut()?.get_mut(part))
}

/// Milliseconds since the epoch: `Date.now()`.
pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// `new Date().toISOString()`
pub fn now_text() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

/// `Date.now() / 1000`
pub fn now_seconds() -> Value {
    number(now_ms() as f64 / 1000.0)
}

pub fn uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// Reads fields the way handlers do: by name, where a missing one is None.
pub trait Fields {
    fn field(&self, name: &str) -> Option<&Value>;

    fn text(&self, name: &str) -> Option<&str> {
        self.field(name).and_then(Value::as_str)
    }

    /// The text of a field that has some.
    fn filled(&self, name: &str) -> Option<&str> {
        self.text(name).filter(|text| !text.is_empty())
    }

    fn is_true(&self, name: &str) -> bool {
        self.field(name) == Some(&Value::Bool(true))
    }

    fn is_truthy(&self, name: &str) -> bool {
        self.field(name).is_some_and(truthy)
    }

    /// The field, or null when it is missing.
    fn value(&self, name: &str) -> Value {
        self.field(name).cloned().unwrap_or(Value::Null)
    }

    fn list(&self, name: &str) -> &[Value] {
        self.field(name).and_then(Value::as_array).map_or(&[], Vec::as_slice)
    }
}

impl Fields for Value {
    fn field(&self, name: &str) -> Option<&Value> {
        self.as_object().and_then(|object| object.get(name))
    }
}

impl Fields for Map<String, Value> {
    fn field(&self, name: &str) -> Option<&Value> {
        self.get(name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn numbers_print_as_in_javascript() {
        let text = "[1.0,0.1,1e21,1e-7,100000000000000000000,9007199254740993,-0.0,1734567890.123]";
        assert_eq!(
            stringify(&parse(text).unwrap()),
            "[1,0.1,1e+21,1e-7,100000000000000000000,9007199254740992,0,1734567890.123]"
        );
    }

    #[test]
    fn pretty_output_matches_json_stringify() {
        let value = json!({"a": [], "b": {}, "c": [1, {"d": "x"}]});
        let expected = "{\n  \"a\": [],\n  \"b\": {},\n  \"c\": [\n    1,\n    {\n      \"d\": \"x\"\n    }\n  ]\n}";
        assert_eq!(stringify_pretty(&value), expected);
    }

    #[test]
    fn a_lone_surrogate_does_not_fail_the_document() {
        assert_eq!(parse(r#"{"a":"x\ud83dy"}"#).unwrap(), json!({"a": "x\u{fffd}y"}));
        assert_eq!(parse(r#"["\ud83d\ude00","\ude00"]"#).unwrap(), json!(["😀", "\u{fffd}"]));
        // An escaped backslash before the letters is text, not an escape.
        assert_eq!(parse(r#"["\\ud83d","\ud83d"]"#).unwrap(), json!(["\\ud83d", "\u{fffd}"]));
        assert!(parse("{not json").is_err());
    }

    #[test]
    fn conversions_follow_javascript() {
        assert_eq!(text_to_number(" 12.5 "), 12.5);
        assert_eq!(text_to_number(""), 0.0);
        assert!(text_to_number("inf").is_nan() && text_to_number("12px").is_nan());
        assert_eq!(parse_int("12px"), 12.0);
        assert!(parse_int("px").is_nan());
        assert!(!truthy(&json!(0)) && !truthy(&json!("")) && truthy(&json!([])) && truthy(&json!("0")));
        assert_eq!(to_text(&json!([1, null, "a"])), "1,,a");
        assert_eq!(slice_to("a😀b", 2), "a");
    }

    #[test]
    fn paths_keep_the_order_of_what_is_left() {
        let mut value = json!({"a": {"x": 1, "y": 2, "z": 3}});
        assert!(remove_path(&mut value, "a.x"));
        assert!(!remove_path(&mut value, "a.b.c"));
        assert_eq!(stringify(&value), r#"{"a":{"y":2,"z":3}}"#);
        assert_eq!(get_path(&value, "a.z"), Some(&json!(3)));
        assert_eq!(get_path(&json!({"a.z": 4, "a": {"z": 3}}), "a.z"), Some(&json!(4)));
    }

    #[test]
    fn converts_what_no_text_is_made_of() {
        assert_eq!(
            [json!(true), json!({}), json!([1, null, "a"])].map(|value| to_text(&value)),
            ["true", "[object Object]", "1,,a"]
        );
        assert_eq!([json!(true), json!(["7"])].map(|value| to_number(&value)), [1.0, 7.0]);
        assert!(to_number(&json!({})).is_nan() && text_to_number("0x").is_nan());
        assert_eq!((text_to_number("0b11"), parse_int("-12px"), parse_int("+3")), (3.0, -12.0, 3.0));
        assert!(!strict_equals(&json!([]), &json!([])) && strict_equals(&json!(1), &json!(1.0)));
        assert_eq!(stringify(&json!([u64::MAX, i64::MIN])), "[18446744073709552000,-9223372036854776000]");
        // An escape that is no surrogate is passed over on the way to one that is.
        assert_eq!(parse(r#""\u0041\\\ud800""#).unwrap(), json!("A\\\u{fffd}"));
    }
}
