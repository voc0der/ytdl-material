//! How far a download is: from how large its files are by now, and from what yt-dlp says.

use super::{TABLE, errors};
use crate::app::App;
use crate::db::Filter;
use crate::js::{self, Fields};
use crate::log;
use crate::media::paths;
use crate::ytdlp::OnLine;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::time::Duration;

/// 100% is only said once everything is done.
const MOST: f64 = 99.99;
const INTERVAL: Duration = Duration::from_secs(1);
/// For a download that is over before a second is.
const SHORT_INTERVAL: Duration = Duration::from_millis(250);
const SHORT: f64 = 100.0 * 1024.0 * 1024.0;

static PERCENT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\[download\]\s*([0-9]+(?:\.[0-9]+)?)%").expect("the pattern is valid"));
static OTHER_PERCENT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)([0-9]+(?:\.[0-9]+)?)%\s*(?:of|at|ETA|in|$)").expect("the pattern is valid"));
static ITEM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)Downloading\s+(?:item|video)\s+([0-9]+)\s+of\s+([0-9]+)").expect("the pattern is valid")
});

/// What yt-dlp said last.
#[derive(Default, Clone, Copy, PartialEq, Debug)]
struct Said {
    item: usize,
    items: usize,
    percent: Option<f64>,
}

impl Said {
    fn read(&mut self, line: &str) {
        let line = errors::without_codes(line);
        let numbers = ITEM.captures(&line).map(|found| [1, 2].map(|at| found[at].parse().unwrap_or(0)));
        if let Some([item, items]) = numbers.filter(|numbers| !numbers.contains(&0)) {
            self.items = self.items.max(items);
            self.item = item.min(self.items);
        }
        let percent = PERCENT.captures(&line).or_else(|| OTHER_PERCENT.captures(line.trim()));
        let percent = percent.and_then(|found| found[1].parse::<f64>().ok());
        // At the end of one format's download the next one's starts.
        if let Some(percent) = percent.filter(|percent| *percent < 100.0) {
            self.percent = Some(percent);
        }
    }
}

pub struct Progress {
    uid: String,
    /// Where the files are going to be, without extensions.
    files: Vec<String>,
    expected: f64,
    /// For a playlist, each of its videos.
    items: Vec<Value>,
    percent: Option<f64>,
    said: Arc<Mutex<Said>>,
}

impl Progress {
    pub fn of(download: &Value) -> Self {
        let files = download.list("files_to_check_for_progress").iter();
        Self {
            uid: download.text("uid").unwrap_or("").into(),
            files: files.filter_map(Value::as_str).map(String::from).collect(),
            expected: js::numeric(download.field("expected_file_size")).unwrap_or(0.0),
            items: download.list("playlist_item_progress").to_vec(),
            percent: js::numeric(download.field("percent_complete")),
            said: Default::default(),
        }
    }

    pub fn on_line(&self) -> OnLine {
        let said = self.said.clone();
        Arc::new(move |line| said.lock().unwrap_or_else(PoisonError::into_inner).read(line))
    }

    /// Its videos as they were last seen, for a playlist.
    pub fn into_items(self) -> Vec<Value> {
        self.items
    }

    /// Keeps the record up to date, for as long as it is let.
    pub async fn watch(&mut self, app: &App) -> Infallible {
        let is_short = self.items.len() <= 1 && self.expected > 0.0 && self.expected <= SHORT;
        let mut interval = tokio::time::interval(if is_short { SHORT_INTERVAL } else { INTERVAL });
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            let files = self.files.clone();
            let sizes = tokio::task::spawn_blocking(move || sizes(&files)).await.unwrap_or_default();
            let Some(changes) = self.update(&sizes) else { continue };
            let filter = Filter::by("uid", self.uid.as_str()).and("finished", false);
            let noted = app.db.note(TABLE, &filter, changes).await;
            noted
                .unwrap_or_else(|error| log::warn(format!("Could not note how far download {} is: {error}", self.uid)));
        }
    }

    /// Takes in what is known now, and gives what changed in the record.
    fn update(&mut self, sizes: &Sizes) -> Option<Value> {
        let said = *self.said.lock().unwrap_or_else(PoisonError::into_inner);
        let is_playlist = self.items.len() > 1;
        // yt-dlp counts those it is asked for, which leaves out what the library had already.
        let count = if is_playlist { self.files.len() } else { 1 }.max(said.items);
        let item = said.item.max(1);
        let by_output = said.percent.map(|percent| {
            if count > 1 { ((item - 1) as f64 + percent / 100.0) / count as f64 * 100.0 } else { percent }
        });
        let by_size = (self.expected > 0.0 && !self.files.is_empty()).then_some(sizes.total / self.expected * 100.0);
        let percent = [self.percent, by_output, by_size].into_iter().flatten().reduce(f64::max)?.clamp(0.0, MOST);

        let mut changes = Map::new();
        let shown = |percent: f64| format!("{percent:.2}");
        if self.percent.map(shown) != Some(shown(percent)) {
            changes.insert("percent_complete".into(), shown(percent).into());
        }
        self.percent = Some(percent);
        if is_playlist {
            let output = said.percent.map(|percent| (item, percent));
            let items: Vec<Value> = self.items.iter().map(|item| self.item(item, output, sizes)).collect();
            if items != self.items {
                changes.insert("playlist_item_progress".into(), items.clone().into());
                self.items = items;
            }
        }
        (!changes.is_empty()).then(|| changes.into())
    }

    fn item(&self, item: &Value, output: Option<(usize, f64)>, sizes: &Sizes) -> Value {
        // One the library had already is not downloaded.
        let index = js::numeric(item.field("progress_path_index"));
        let Some(position) = index.map(|index| index as usize + 1) else { return item.clone() };
        let Some(file) = self.files.get(position - 1) else { return item.clone() };
        let number = |name| js::numeric(item.field(name)).unwrap_or(0.0);
        let size = sizes.each.get(file).copied().unwrap_or(0.0).max(number("downloaded_size"));
        let expected = number("expected_file_size");
        let by_size = if expected > 0.0 { (size / expected * 100.0).min(100.0) } else { 0.0 };
        let by_output = match output {
            Some((current, _)) if position < current => 100.0,
            Some((current, percent)) if position == current => percent.min(MOST),
            _ => 0.0,
        };
        let percent = number("percent_complete").max(by_size).max(by_output);
        let is_current = output.is_some_and(|(current, _)| current == position);
        let status = match item.text("status") {
            Some("complete") => "complete",
            _ if percent >= MOST => "complete",
            _ if size > 0.0 || is_current => "downloading",
            _ => "pending",
        };
        let mut item = item.clone();
        item["downloaded_size"] = js::number(size);
        item["percent_complete"] = js::number((percent * 100.0).round() / 100.0);
        item["status"] = status.into();
        item
    }
}

#[derive(Default)]
struct Sizes {
    total: f64,
    each: HashMap<String, f64>,
}

/// How large the files are whose names have one of these in them: the parts of a download, such
/// as "<name>.f137.mp4.part", are named after what they are going to be.
fn sizes(files: &[String]) -> Sizes {
    let mut by_folder: HashMap<&str, Vec<(&str, &String)>> = HashMap::new();
    for file in files {
        let (folder, name) = file.rsplit_once('/').unwrap_or((".", file));
        by_folder.entry(if folder.is_empty() { "/" } else { folder }).or_default().push((name, file));
    }
    let mut sizes = Sizes::default();
    for (folder, names) in by_folder {
        for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            let of: Vec<_> = names.iter().filter(|(part, _)| name.contains(part)).collect();
            if of.is_empty() {
                continue;
            }
            let Ok(metadata) = entry.path().metadata() else { continue };
            if !metadata.is_file() {
                continue;
            }
            sizes.total += metadata.len() as f64;
            for (_, file) in of {
                *sizes.each.entry((*file).clone()).or_default() += metadata.len() as f64;
            }
        }
    }
    sizes
}

/// The paths of these videos' files without their extensions.
pub fn files_of(videos: &[Value]) -> Vec<String> {
    videos
        .iter()
        .filter_map(|video| video.filled("_filename"))
        .map(paths::without_extension)
        .map(String::from)
        .collect()
}

/// The videos of a playlist as they are shown while it downloads. `known` has the file of each
/// that the library had already.
pub fn items(videos: &[Value], known: &[Option<Value>]) -> Vec<Value> {
    if videos.len() <= 1 {
        return Vec::new();
    }
    let mut next = 0;
    let item = |(at, video): (usize, &Value)| {
        let expected = js::number(super::size::expected(std::slice::from_ref(video)));
        let existing = known.get(at).cloned().flatten();
        let is_known = existing.is_some();
        let path = (!is_known).then(|| {
            next += 1;
            next - 1
        });
        let id = video.field("id").filter(|id| js::truthy(id)).cloned();
        let title = video.field("title").filter(|title| js::truthy(title)).cloned();
        json!({
            "index": at + 1,
            "id": id,
            "title": title.unwrap_or_else(|| format!("Item {}", at + 1).into()),
            "expected_file_size": expected,
            "downloaded_size": if is_known { expected } else { 0.into() },
            "percent_complete": if is_known { 100 } else { 0 },
            "status": if is_known { "duplicate" } else { "pending" },
            "progress_path_index": path,
            "existing_file_uid": existing,
        })
    };
    videos.iter().enumerate().map(item).collect()
}

/// The same once it is over, given what yt-dlp downloaded.
pub fn finished_items(items: Vec<Value>, downloaded: &[Value]) -> Vec<Value> {
    let is_in = |item: &Value, name: &str| {
        let value = item.field(name).filter(|value| js::truthy(value));
        value.is_some_and(|value| downloaded.iter().any(|video| video.field(name) == Some(value)))
    };
    let finish = |mut item: Value| {
        let is_known = item.is_truthy("existing_file_uid");
        if !is_known && !is_in(&item, "id") && !is_in(&item, "title") {
            item["status"] = "failed".into();
            return item;
        }
        let number = |name| js::numeric(item.field(name)).unwrap_or(0.0);
        item["downloaded_size"] = js::number(number("downloaded_size").max(number("expected_file_size")));
        item["percent_complete"] = 100.into();
        item["status"] = if is_known { "duplicate" } else { "complete" }.into();
        item
    };
    items.into_iter().map(finish).collect()
}

/// The uids of a download's files in the order of its videos, those the library had already
/// among them. `files` are the new ones, each with the video it is of.
pub fn uids_in_order(items: &[Value], files: &[(&Value, Value)]) -> Vec<Value> {
    let mut left: Vec<_> = files.iter().collect();
    let mut uids = Vec::new();
    for item in items {
        if let Some(uid) = item.field("existing_file_uid").filter(|uid| js::truthy(uid)) {
            uids.push(uid.clone());
            continue;
        }
        let same = |name: &str| {
            let value = item.field(name).filter(|value| js::truthy(value));
            value.and_then(|value| left.iter().position(|(video, _)| video.field(name) == Some(value)))
        };
        if let Some(at) = same("id").or_else(|| same("title")) {
            uids.push(left.remove(at).1.value("uid"));
        }
    }
    uids.extend(left.iter().map(|(_, file)| file.value("uid")));
    uids
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    #[test]
    fn reads_what_yt_dlp_says() {
        let mut said = Said::default();
        for line in [
            "[youtube] abc: Downloading webpage",
            "[download] Downloading item 2 of 3",
            "\x1b[0;94m[download]\x1b[0m  12.3% of 10.00MiB at 1.00MiB/s",
            "[download] 100% of 10.00MiB",
        ] {
            said.read(line);
        }
        assert_eq!(said, Said { item: 2, items: 3, percent: Some(12.3) });
    }

    #[test]
    fn progress_never_goes_back_or_reaches_the_end() {
        let download = json!({"uid": "u", "files_to_check_for_progress": ["v/a"], "expected_file_size": 200});
        let mut progress = Progress::of(&download);
        let sizes = |total| Sizes { total, each: HashMap::new() };
        assert_eq!(progress.update(&sizes(0.0)), Some(json!({"percent_complete": "0.00"})));
        assert_eq!(progress.update(&sizes(50.0)), Some(json!({"percent_complete": "25.00"})));
        assert_eq!(progress.update(&sizes(20.0)), None);
        progress.on_line()("[download] 40.0% of x");
        assert_eq!(progress.update(&sizes(50.0)), Some(json!({"percent_complete": "40.00"})));
        assert_eq!(progress.update(&sizes(900.0)), Some(json!({"percent_complete": "99.99"})));
        // Without a size to go by, what yt-dlp says is all there is.
        let mut progress = Progress::of(&json!({"uid": "u"}));
        assert_eq!(progress.update(&sizes(50.0)), None);
    }

    #[test]
    fn each_video_of_a_playlist_has_its_own() {
        let video = |id: &str| json!({"id": id, "title": id.to_uppercase(), "filesize": 100});
        let videos = [video("a"), video("b"), video("c")];
        let known = [None, Some("existing".into()), None];
        let download = json!({
            "uid": "u",
            "files_to_check_for_progress": ["v/A", "v/C"],
            "expected_file_size": 200,
            "playlist_item_progress": items(&videos, &known),
        });
        let mut progress = Progress::of(&download);
        let sizes = Sizes { total: 130.0, each: HashMap::from([("v/A".into(), 100.0), ("v/C".into(), 30.0)]) };
        progress.update(&sizes).unwrap();
        let shown = |items: &[Value]| -> Vec<String> {
            items.iter().map(|item| format!("{} {}", item["status"], item["percent_complete"])).collect()
        };
        let items = progress.into_items();
        assert_eq!(shown(&items), ["\"complete\" 100", "\"duplicate\" 100", "\"downloading\" 30"]);
        let finished = finished_items(items, &[json!({"id": "a"})]);
        assert_eq!(shown(&finished), ["\"complete\" 100", "\"duplicate\" 100", "\"failed\" 30"]);
    }

    #[test]
    fn files_are_in_the_order_of_their_playlist() {
        let video = |id: &str| json!({"id": id});
        let videos = ["a", "b", "c", "d"].map(video);
        let items = items(&videos, &[None, Some("known".into()), None, None]);
        let file = |uid: &str| json!({"uid": uid});
        // One failed, and one is not told apart from the rest.
        let (other, files) = (video("?"), ["1", "4", "5"].map(file));
        let [first, last, unknown] = files;
        let files = [(&videos[0], first), (&videos[3], last), (&other, unknown)];
        assert_eq!(uids_in_order(&items, &files), ["1", "known", "4", "5"]);
        assert_eq!(uids_in_order(&[], &files[..1]), ["1"]);
    }

    #[test]
    fn the_parts_of_a_download_are_named_after_it() {
        let folder = TempDir::new();
        for (name, size) in [("a.f1.mp4.part", 5), ("a.f2.m4a", 3), ("b.mp4", 9)] {
            std::fs::write(folder.path().join(name), vec![0; size]).unwrap();
        }
        std::fs::create_dir(folder.path().join("a.frags")).unwrap();
        let file = folder.path().join("a").to_string_lossy().into_owned();
        let sizes = sizes(&[file.clone(), "missing/x".into()]);
        assert_eq!((sizes.total, sizes.each[&file]), (8.0, 8.0));
    }

    #[test]
    fn what_yt_dlp_says_of_a_playlist_is_of_the_video_it_is_at() {
        let video = |id: &str| json!({"id": id, "title": id});
        let videos = ["a", "b", "c"].map(video);
        let mut progress = Progress::of(&json!({
            "uid": "u",
            "files_to_check_for_progress": ["v/a", "v/b", "v/c"],
            "playlist_item_progress": items(&videos, &[None, None, None]),
        }));
        let said = progress.on_line();
        said("[download] Downloading item 2 of 3");
        said("[download] 50.0% of x");
        let shown = |changes: &Value| -> Vec<String> {
            let items = changes["playlist_item_progress"].as_array().unwrap().iter();
            items.map(|item| format!("{} {}", item["status"], item["percent_complete"])).collect()
        };
        let changes = progress.update(&Sizes::default()).unwrap();
        assert_eq!(changes["percent_complete"], "50.00");
        assert_eq!(shown(&changes), ["\"complete\" 100", "\"downloading\" 50", "\"pending\" 0"]);
        // Nothing has changed since.
        assert_eq!(progress.update(&Sizes::default()), None);
        said("[download] Downloading item 3 of 3");
        assert_eq!(shown(&progress.update(&Sizes::default()).unwrap())[0], "\"complete\" 100");
    }
}
