//! One value that changes whenever anything a mirror of the library shows does, and only then.
//!
//! It covers every account's files, playlists and subscriptions, and each account's name and
//! whether it shares its library. The fields are listed, so that what changes all the time
//! without changing the library, such as a view count, leaves it alone.

use crate::app::App;
use crate::db::Filter;
use crate::error::Result;
use crate::js::{self, Fields};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

/// The table, the field that names a record in it, and what is covered of one.
const SOURCES: [(&str, &str, &[&str]); 4] = [
    (
        "files",
        "uid",
        &[
            "uid",
            "user_uid",
            "title",
            "description",
            "uploader",
            "url",
            "isAudio",
            "duration",
            "upload_date",
            "registered",
            "sub_id",
            "path",
            "size",
            "height",
            "abr",
            "vcodec",
            "acodec",
            "category",
            "thumbnailURL",
            "thumbnail_updated_at",
            "source_id",
            "source_extractor",
        ],
    ),
    ("playlists", "id", &["id", "user_uid", "name", "uids", "thumbnailURL"]),
    ("subscriptions", "id", &["id", "user_uid", "name", "isPlaylist", "url", "type"]),
    ("users", "uid", &["uid", "name", "library_shared"]),
];

/// With the keys of every object in one order, as not every database gives them back in theirs.
fn canonical(value: &Value) -> Value {
    match value {
        Value::Array(items) => items.iter().map(canonical).collect(),
        Value::Object(fields) => {
            let mut keys: Vec<&String> = fields.keys().collect();
            keys.sort_by(|left, right| js::compare_text(left, right));
            keys.into_iter().map(|key| (key.clone(), canonical(&fields[key]))).collect::<Map<_, _>>().into()
        }
        value => value.clone(),
    }
}

pub async fn compute(app: &App) -> Result<String> {
    let mut hash = Sha256::new();
    for (table, key, fields) in SOURCES {
        let records = app.db.find(table, &Filter::all()).await?;
        let mut rows: Vec<(String, Value)> = records
            .iter()
            .map(|record| {
                let row = fields.iter().map(|field| canonical(&record.value(field))).collect();
                (record.field(key).map_or("undefined".into(), js::to_text), row)
            })
            .collect();
        rows.sort_by(|(left, _), (right, _)| js::compare_text(left, right));
        let rows: Value = rows.into_iter().map(|(_, row)| row).collect();
        hash.update(format!("{table}\n{}\n", js::stringify(&rows)));
    }
    Ok(hash.finalize().iter().map(|byte| format!("{byte:02x}")).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn puts_the_keys_of_an_object_in_one_order() {
        let (one, other) = (json!([{"b": {"d": 1, "c": 2}, "a": 3}]), json!([{"a": 3, "b": {"c": 2, "d": 1}}]));
        assert_eq!(js::stringify(&canonical(&one)), js::stringify(&canonical(&other)));
    }
}
