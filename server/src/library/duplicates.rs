//! Files that are copies of each other: the same video, from the same place, more than once.

use super::source::{self, Source};
use super::{archive, delete, files, owned};
use crate::app::App;
use crate::db::{Filter, Sort, Test};
use crate::error::Result;
use crate::js::{self, Fields};
use crate::media::{Kind, codecs, sidecar};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

/// Works out where files from before this was kept came from. It is noted for each that this was
/// done, so that a file nothing can be told of is not looked at every time.
async fn work_out_sources(app: &App, owner: Option<&str>) -> Result<()> {
    let filter = owned(app, Filter::all().when("source_metadata_checked", Test::Missing), owner);
    let unknown = app.db.find("files", &filter).await?;
    // Each may read a file from disk.
    let changes: Map<String, Value> = tokio::task::block_in_place(|| {
        let known = |file: &Value| {
            let fields =
                source_of(file).map_or_else(|| json!({"source_metadata_checked": true}), |source| source.fields());
            Some((file.filled("uid")?.to_string(), fields))
        };
        unknown.iter().filter_map(known).collect()
    });
    if changes.is_empty() { Ok(()) } else { app.db.update_by_key("files", "uid", changes).await }
}

fn source_of(file: &Value) -> Option<Source> {
    let kind = Kind::of(file.is_truthy("isAudio"));
    let info = file.filled("path").map(|path| sidecar::readable_info(path, kind)).unwrap_or_default();
    Source::of_info(&info, kind).or_else(|| Source::of_url(file.text("url").unwrap_or(""), kind))
}

/// The files of one key that really are copies. Copies of one clip are. Otherwise clips are left
/// out, along with those from before clips were marked, which run shorter than the rest.
fn copies(files: Vec<Value>) -> Vec<Value> {
    if files.iter().all(source::is_clip) {
        return files;
    }
    let mut whole: Vec<Value> = files.into_iter().filter(|file| !source::is_clip(file)).collect();
    let longest = whole.iter().map(files::seconds).fold(0.0, f64::max);
    whole.retain(|file| {
        let seconds = files::seconds(file);
        !(seconds > 0.0 && seconds < longest) || codecs::durations_match(seconds, longest)
    });
    whole
}

/// Whether a record is of all of a video this long. One that runs clearly shorter is a clip from
/// before those were marked.
fn is_whole(file: &Value, duration: Option<f64>) -> bool {
    let (seconds, duration) = (files::seconds(file), duration.unwrap_or(0.0));
    let is_shorter = seconds > 0.0 && seconds < duration && !codecs::durations_match(seconds, duration);
    !source::is_clip(file) && !is_shorter
}

/// The file an owner has already of the video, or the clip, that this metadata is of.
pub async fn existing(app: &App, info: &Value, kind: Kind, owner: Option<&str>) -> Result<Option<Value>> {
    let is_clip = sidecar::clip_of(info).is_some();
    let duration = js::finite(info.field("duration"));
    let first = async |filter: Filter| -> Result<Option<Value>> {
        let found =
            app.db.page("files", &owned(app, filter, owner), Some(&Sort::ascending("registered")), None).await?;
        let mut same = found.into_iter();
        Ok(same.find(|file| if is_clip { source::is_clip(file) } else { is_whole(file, duration) }))
    };
    if let Some(source) = Source::of_info(info, kind)
        && let Some(file) = first(Filter::by("duplicate_key", source.duplicate_key)).await?
    {
        return Ok(Some(file));
    }
    // A clip has the same address as its video and its other clips.
    match info.text("webpage_url").map(js::trim).filter(|url| !url.is_empty() && !is_clip) {
        Some(url) => first(Filter::by("url", url).and("isAudio", kind == Kind::Audio)).await,
        None => Ok(None),
    }
}

/// Which of these links an owner has the whole video of, as far as the link alone tells.
pub async fn known_links(app: &App, links: &[&str], kind: Kind, owner: Option<&str>) -> Result<HashSet<String>> {
    // The metadata and a link can spell the name of the same site differently.
    let key = |extractor: &str, id: &str| format!("{}:{id}", extractor.to_lowercase());
    let sources: Vec<_> = links.iter().map(|link| (*link, Source::of_url(link, kind))).collect();
    let ids: Vec<&str> =
        sources.iter().filter_map(|(_, source)| source.as_ref()).map(|source| source.id.as_str()).collect();
    let filter = || owned(app, Filter::by("isAudio", kind == Kind::Audio), owner);
    let whole = |files: Vec<Value>| files.into_iter().filter(|file| !source::is_clip(file));
    let by_source = app.db.find("files", &filter().any_of("source_id", ids)).await?;
    let by_source: HashSet<String> = whole(by_source)
        .filter_map(|file| Some(key(file.text("source_extractor")?, file.text("source_id")?)))
        .collect();
    let by_url = app.db.find("files", &filter().any_of("url", links.iter().copied())).await?;
    let by_url: HashSet<String> = whole(by_url).filter_map(|file| file.text("url").map(String::from)).collect();
    let is_known = |(link, source): &(&str, Option<Source>)| {
        by_url.contains(*link)
            || source.as_ref().is_some_and(|source| by_source.contains(&key(&source.extractor, &source.id)))
    };
    Ok(sources.iter().filter(|known| is_known(known)).map(|(link, _)| link.to_string()).collect())
}

/// What identifies the video a file is of, whether that was noted with it or not.
pub fn key_of(file: &Value) -> Option<String> {
    file.filled("duplicate_key").map(String::from).or_else(|| source_of(file).map(|source| source.duplicate_key))
}

fn registered(file: &Value) -> f64 {
    js::finite(file.field("registered")).unwrap_or(0.0)
}

/// Every group of copies, the one that grew last first, each with its files from the oldest on.
pub async fn groups(app: &App, owner: Option<&str>) -> Result<Vec<Value>> {
    work_out_sources(app, owner).await?;
    let filter = owned(app, Filter::all().when("duplicate_key", Test::Present), owner);
    let mut order = Vec::new();
    let mut by_key: HashMap<String, Vec<Value>> = HashMap::new();
    for file in app.db.find("files", &filter).await? {
        let Some(key) = file.filled("duplicate_key").map(String::from) else { continue };
        let group = by_key.entry(key.clone()).or_default();
        if group.is_empty() {
            order.push(key);
        }
        group.push(file);
    }
    let mut groups = Vec::new();
    for key in order {
        let mut files = copies(by_key.remove(&key).unwrap_or_default());
        files.sort_by(|left, right| registered(left).total_cmp(&registered(right)));
        let [oldest, .., newest] = files.as_slice() else { continue };
        let or_null = |file: &Value, name: &str| file.field(name).filter(|value| js::truthy(value)).cloned();
        let group = json!({
            "duplicate_key": key,
            "source_id": or_null(oldest, "source_id"),
            "source_extractor": or_null(oldest, "source_extractor"),
            "isAudio": oldest.is_truthy("isAudio"),
            "duplicate_count": files.len() - 1,
            "total_count": files.len(),
            "kept_file": oldest,
            "duplicate_files": files,
            "newest_registered": or_null(newest, "registered"),
        });
        groups.push((registered(newest), group));
    }
    groups.sort_by(|(left, _), (right, _)| right.total_cmp(left));
    Ok(groups.into_iter().map(|(_, group)| group).collect())
}

/// Deletes all copies but the oldest, or but the newest.
pub async fn remove(app: &App, key: Option<&str>, keep_newest: bool, owner: Option<&str>) -> Result<Value> {
    let Some(key) = key.map(js::trim).filter(|key| !key.is_empty()) else {
        return Ok(json!({"success": false, "removed_uids": []}));
    };
    let filter = owned(app, Filter::by("duplicate_key", key), owner);
    let mut files = copies(app.db.page("files", &filter, Some(&Sort::ascending("registered")), None).await?);
    if files.len() <= 1 {
        return Ok(json!({"success": true, "removed_uids": []}));
    }
    let kept = files.remove(if keep_newest { files.len() - 1 } else { 0 });
    let mut removed = Vec::new();
    for file in &files {
        let uid = file.text("uid").unwrap_or("");
        if delete::by_uid(app, uid, false, owner).await? {
            removed.push(uid);
        }
    }
    keep_in_archive(app, &kept).await?;
    Ok(json!({"success": removed.len() == files.len(), "removed_uids": removed}))
}

/// Deleting the copies took the video off the list of what was downloaded. One is still here.
async fn keep_in_archive(app: &App, file: &Value) -> Result<()> {
    let (mut extractor, mut id) = (file.value("source_extractor"), file.value("source_id"));
    if !js::truthy(&extractor) || !js::truthy(&id) {
        let Some(source) = source_of(file) else { return Ok(()) };
        (extractor, id) = (source.extractor.into(), source.id.into());
    }
    let item = archive::Item {
        extractor,
        id,
        kind: Kind::of(file.is_truthy("isAudio")).name().into(),
        owner: file.filled("user_uid"),
        subscription: file.filled("sub_id"),
    };
    if archive::contains(app, &item).await? { Ok(()) } else { archive::add(app, &item, file.value("title")).await }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_clip_is_no_copy_of_its_video() {
        let file = |uid: &str, duration: f64, clip: Value| json!({"uid": uid, "duration": duration, "clip": clip});
        let uids = |files: Vec<Value>| -> Vec<String> {
            copies(files).iter().filter_map(|file| file.text("uid").map(String::from)).collect()
        };
        let whole = file("whole", 600.0, Value::Null);
        let clip = file("clip", 10.0, json!({"start": 0, "end": 10}));
        assert_eq!(uids(vec![whole.clone(), clip.clone()]), ["whole"]);
        assert_eq!(uids(vec![clip.clone(), clip]), ["clip", "clip"]);
        // One from before clips were marked, and one that only differs by how it was encoded.
        assert_eq!(uids(vec![whole.clone(), file("short", 90.0, Value::Null)]), ["whole"]);
        assert_eq!(uids(vec![whole, file("same", 598.5, Value::Null)]), ["whole", "same"]);
    }
}
