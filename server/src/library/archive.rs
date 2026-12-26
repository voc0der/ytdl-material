//! The list of what was downloaded, which keeps it from being downloaded again.

use super::{folders, scoped};
use crate::app::App;
use crate::db::Filter;
use crate::error::Result;
use crate::js::{self, Fields};
use crate::media::paths;
use serde_json::{Value, json};
use std::fs;
use std::path::Path;

pub struct Item<'a> {
    pub extractor: Value,
    pub id: Value,
    pub kind: Value,
    pub owner: Option<&'a str>,
    pub subscription: Option<&'a str>,
}

fn filter(app: &App, item: &Item) -> Filter {
    let filter = Filter::by("extractor", item.extractor.clone())
        .and("id", item.id.clone())
        .and("type", item.kind.clone())
        .and("sub_id", item.subscription);
    scoped(app, filter, item.owner)
}

pub async fn get(app: &App, item: &Item<'_>) -> Result<Option<Value>> {
    app.db.get("archives", &filter(app, item)).await
}

pub async fn contains(app: &App, item: &Item<'_>) -> Result<bool> {
    Ok(get(app, item).await?.is_some())
}

pub async fn add(app: &App, item: &Item<'_>, title: Value) -> Result<()> {
    let record = json!({
        "extractor": item.extractor,
        "id": item.id,
        "type": item.kind,
        "title": title,
        "user_uid": item.owner,
        "sub_id": item.subscription,
        "timestamp": js::now_seconds(),
        "uid": js::uuid(),
    });
    app.db.replace("archives", &filter(app, item), record).await
}

/// What is on it of a subscription's, or of the downloads without one.
pub async fn of(app: &App, subscription: Option<&str>, kind: Option<&str>, owner: Option<&str>) -> Result<Vec<Value>> {
    let mut filter = scoped(app, Filter::by("sub_id", subscription), owner);
    if let Some(kind) = kind.filter(|kind| !kind.is_empty()) {
        filter = filter.and("type", kind);
    }
    app.db.find("archives", &filter).await
}

/// The list as yt-dlp reads one.
pub fn text(items: &[Value]) -> String {
    let line = |item: &Value| format!("{} {}", js::to_text(&item.value("extractor")), js::to_text(&item.value("id")));
    items.iter().map(line).collect::<Vec<_>>().join("\n")
}

pub async fn remove(app: &App, item: &Item<'_>) -> Result<()> {
    app.db.remove("archives", &filter(app, item)).await
}

/// Adds each line of a list, as yt-dlp keeps one: an extractor and an id. Says how many there were.
pub async fn import(
    app: &App,
    text: &str,
    kind: &Value,
    owner: Option<&str>,
    subscription: Option<&str>,
) -> Result<usize> {
    let mut count = 0;
    for line in text.split('\n') {
        let Some((extractor, id)) = js::trim(line).split_once(' ') else { continue };
        if extractor.is_empty() || id.is_empty() || id.contains(' ') {
            continue;
        }
        let item = Item { extractor: extractor.into(), id: id.into(), kind: kind.clone(), owner, subscription };
        add(app, &item, Value::Null).await?;
        count += 1;
    }
    Ok(count)
}

/// The lists that were kept as text beside the downloads, before they moved to the database.
pub fn old_lists(folder: &folders::Folder) -> Vec<String> {
    let name = |list: &str| paths::join(&folder.archive, &[&format!("{list}_{}.txt", folder.kind.name())]);
    ["archive", "blacklist"].into_iter().map(name).filter(|path| Path::new(path).exists()).collect()
}

/// Reads all of those into the database.
pub async fn import_old_lists(app: &App) -> Result<()> {
    for folder in folders::all(app).await? {
        for path in old_lists(&folder) {
            let (owner, subscription) = (folder.owner.as_deref(), folder.subscription.as_deref());
            import(app, &fs::read_to_string(path)?, &folder.kind.name().into(), owner, subscription).await?;
        }
    }
    Ok(())
}
