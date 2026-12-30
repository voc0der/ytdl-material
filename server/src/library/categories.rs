//! Categories: rules that sort files by what is known about them.

use super::{files, scoped};
use crate::app::App;
use crate::data;
use crate::db::Filter;
use crate::error::Result;
use crate::js::{self, Fields};
use crate::log;
use crate::media::{Kind, sidecar};
use serde_json::{Map, Value, json};

pub async fn all(app: &App) -> Result<Vec<Value>> {
    app.db.find("categories", &Filter::all()).await
}

pub async fn create(app: &App, name: Value) -> Result<Value> {
    let category = json!({"name": name, "uid": js::uuid(), "rules": [], "show_as_filter": false, "custom_output": ""});
    app.db.insert("categories", category.clone()).await?;
    Ok(category)
}

/// The categories a new install is offered.
pub async fn create_defaults(app: &App) -> Result<Vec<Value>> {
    let templates = data::DEFAULT_CATEGORIES.as_array().into_iter().flatten();
    let categories: Vec<Value> = templates
        .map(|template| {
            let mut rules = template.value("rules");
            rules[0]["preceding_operator"] = Value::Null;
            json!({
                "name": template["name"],
                "uid": js::uuid(),
                "rules": rules,
                "show_as_filter": false,
                "custom_output": "",
            })
        })
        .collect();
    app.db.insert_all("categories", categories.clone()).await?;
    Ok(categories)
}

/// Each category that holds any of an owner's files, as a playlist of them.
pub async fn as_playlists(app: &App, owner: Option<&str>) -> Result<Vec<Value>> {
    let categories = all(app).await?;
    let uids: Vec<&str> = categories.iter().filter_map(|category| category.filled("uid")).collect();
    if uids.is_empty() {
        return Ok(Vec::new());
    }
    let members = app.db.find("files", &scoped(app, Filter::all().any_of("category.uid", uids), owner)).await?;
    let mut playlists = Vec::new();
    for category in categories {
        let is_member = |file: &&Value| js::get_path(file, "category.uid") == category.field("uid");
        let members: Vec<&Value> = members.iter().filter(is_member).collect();
        // A category is not a file. Its picture is borrowed from one, which has to be named.
        let Some(first) = members.first() else { continue };
        let mut playlist = category.clone();
        for (name, value) in [
            ("thumbnailURL", first.field("thumbnailURL")),
            ("thumbnailPath", first.field("thumbnailPath")),
            ("thumbnailFileUid", first.field("uid")),
            ("thumbnail_updated_at", first.field("thumbnail_updated_at")),
        ] {
            if let Some(value) = value {
                playlist[name] = value.clone();
            }
        }
        playlist["duration"] = js::number(members.iter().map(|file| files::seconds(file)).sum());
        playlist["file_count"] = members.len().into();
        playlist["id"] = playlist.value("uid");
        playlist["auto"] = true.into();
        playlists.push(playlist);
    }
    Ok(playlists)
}

/// What a rule looks at. Some things go by more than one name.
fn property<'a>(metadata: &'a Value, name: &str) -> Option<&'a Value> {
    let named = |name: &str| metadata.field(name).filter(|value| !value.is_null());
    let other: &[&str] = match name {
        "fulltitle" => &["title"],
        "webpage_url" => &["url"],
        "_filename" => &["path"],
        "id" => &["source_id", "uid"],
        _ => &[],
    };
    named(name).or_else(|| other.iter().find_map(|name| named(name)))
}

fn texts(value: Option<&Value>) -> Vec<String> {
    match value {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items.iter().flat_map(|item| texts(Some(item))).collect(),
        Some(value @ Value::Object(_)) => vec![js::stringify(value)],
        Some(value) => vec![js::to_text(value)],
    }
}

fn applies(metadata: &Value, category: &Value) -> bool {
    let mut applies = false;
    for (index, rule) in category.list("rules").iter().enumerate() {
        let wanted = rule.field("value").filter(|value| !value.is_null()).map(js::to_text).unwrap_or_default();
        let wanted = js::trim(&wanted);
        let found = texts(property(metadata, rule.text("property").unwrap_or("")));
        let includes = || {
            let wanted = wanted.to_lowercase();
            !wanted.is_empty() && found.iter().any(|text| text.to_lowercase().contains(&wanted))
        };
        let equals = || !wanted.is_empty() && found.iter().any(|text| text == wanted);
        let matches = match rule.text("comparator") {
            Some("includes") => includes(),
            Some("not_includes") => !includes(),
            Some("equals") => equals(),
            Some("not_equals") => !equals(),
            _ => {
                log::warn(format!("Invalid comparison used for category {}", category.text("name").unwrap_or("")));
                false
            }
        };
        applies = match index == 0 || rule.text("preceding_operator") == Some("or") {
            true => applies || matches,
            false => applies && matches,
        };
    }
    applies
}

/// The first category that any of these videos is in, going by what yt-dlp says about them.
pub async fn of_videos(app: &App, videos: &[Value]) -> Result<Option<Value>> {
    let categories = all(app).await?;
    let first = |video| categories.iter().find(|category| applies(video, category));
    Ok(videos.iter().find_map(first).cloned())
}

/// What is known about a file: what was written beside it, and what its record has besides.
fn metadata(file: &Value) -> Value {
    let kind = Kind::of(file.is_truthy("isAudio"));
    let info = file.filled("path").and_then(|path| sidecar::info(path, kind).ok().flatten());
    let info = info.and_then(|info| info.as_object().cloned()).unwrap_or_default();
    let mut merged: Map<String, Value> = file.as_object().cloned().unwrap_or_default();
    merged.extend(info.clone());
    let first = |names: &[(&Map<String, Value>, &str)]| {
        let found = names.iter().find_map(|(from, name)| from.field(name).filter(|value| js::truthy(value)));
        found.cloned().unwrap_or_default()
    };
    let empty = Map::new();
    let file = file.as_object().unwrap_or(&empty);
    for (name, value) in [
        ("title", first(&[(&info, "title"), (file, "title")])),
        ("fulltitle", first(&[(&info, "fulltitle"), (&info, "title"), (file, "title")])),
        ("webpage_url", first(&[(&info, "webpage_url"), (file, "url")])),
        ("url", first(&[(&info, "webpage_url"), (&info, "url"), (file, "url")])),
        ("uploader", first(&[(&info, "uploader"), (file, "uploader")])),
        ("view_count", first(&[(&info, "view_count"), (file, "view_count")])),
        ("_filename", first(&[(&info, "_filename"), (file, "path")])),
        ("path", first(&[(file, "path"), (&info, "_filename")])),
        ("id", first(&[(&info, "id"), (file, "id"), (file, "source_id"), (file, "uid")])),
    ] {
        merged.insert(name.into(), value);
    }
    merged.into()
}

/// The task: sorts every file there is by the categories as they are now.
pub async fn apply_to_all(app: &App) -> Result<()> {
    let categories = all(app).await?;
    let files = app.db.find("files", &Filter::all()).await?;
    let mut changes = Map::new();
    let mut categorized = 0;
    tokio::task::block_in_place(|| {
        for file in &files {
            let metadata = metadata(file);
            let category = categories.iter().find(|category| applies(&metadata, category));
            categorized += usize::from(category.is_some());
            let category = category.map(|category| json!({"name": category["name"], "uid": category["uid"]}));
            changes.insert(file.text("uid").unwrap_or("").into(), json!({"category": category}));
        }
    });
    if !changes.is_empty() {
        app.db.update_by_key("files", "uid", changes).await?;
    }
    log::info(format!(
        "Applied categories to {} existing files ({categorized} categorized, {} uncategorized).",
        files.len(),
        files.len() - categorized
    ));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_missing_is_looked_for_under_its_other_name() {
        let metadata = json!({"path": "video/a.mp4", "uid": "u", "url": "https://a.example", "heatmap": {"value": 1}});
        assert_eq!(property(&metadata, "_filename"), Some(&json!("video/a.mp4")));
        assert_eq!(property(&metadata, "id"), Some(&json!("u")));
        assert_eq!(property(&metadata, "webpage_url"), Some(&json!("https://a.example")));
        assert_eq!(texts(property(&metadata, "heatmap")), [r#"{"value":1}"#]);
        assert!(texts(property(&metadata, "fulltitle")).is_empty());
    }

    #[test]
    fn rules_are_read_in_order() {
        let rule = |operator: &str, comparator: &str, property: &str, value: &str| json!({"preceding_operator": operator, "comparator": comparator, "property": property, "value": value});
        let metadata = json!({"title": "Big News", "tags": ["one", "Two"], "uploader": "Ann"});
        let check = |rules: Vec<Value>| applies(&metadata, &json!({"name": "c", "rules": rules}));
        assert!(check(vec![rule("and", "includes", "fulltitle", " news ")]));
        assert!(check(vec![rule("or", "equals", "tags", "Two")]));
        assert!(!check(vec![rule("or", "equals", "tags", "two")]));
        assert!(!check(vec![rule("or", "includes", "tags", "one"), rule("and", "not_equals", "uploader", "Ann")]));
        assert!(check(vec![rule("or", "includes", "tags", "x"), rule("or", "not_includes", "uploader", "Bob")]));
        assert!(!check(vec![]) && !check(vec![rule("or", "includes", "title", "")]));
    }
}
