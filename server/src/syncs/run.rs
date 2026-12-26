//! Syncing a playlist: what left it goes, what joined it is downloaded, and the playlist of the
//! library is given the same order.
//!
//! What is stored of a sync is all there is of it. A run holds on to nothing while it waits for a
//! search or a download, so a download that ends meanwhile, which can be one that failed in an
//! earlier run and was started again, just writes its file to its track.

use super::{Playlist, SOURCES, Source, Track, assign, kind_named, spotify, task, youtube};
use crate::app::App;
use crate::db::{Filter, Sort};
use crate::downloads::create::{self, New};
use crate::downloads::{TABLE, errors, queue};
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::library::{delete, files, playlists};
use crate::log;
use crate::media::Kind;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::pin::pin;
use std::time::{Duration, Instant};
use tokio::sync::MutexGuard;

/// After this many searches in a row that failed, the rest would only fail too.
const MOST_FAILED_SEARCHES: usize = 3;
/// How many links that could not be downloaded are remembered of a track. A search gives fewer.
const MOST_PASSED_OVER: usize = 10;
/// How long a run waits for its downloads. The next one takes up those that end later.
const LONGEST_WAIT: Duration = Duration::from_secs(12 * 60 * 60);
/// The downloads are looked at when the queue changes. This is for what changes without telling.
const IDLE: Duration = Duration::from_secs(60);
/// What changes together is looked at once.
const PAUSE: Duration = Duration::from_millis(200);

/// What the run needs to know of a download.
const FIELDS: [&str; 8] =
    ["uid", "timestamp_start", "finished", "paused", "error", "file_uids", "type", "duplicate_skip_only"];

/// A sync that nothing else changes for as long as this is there.
struct Open {
    app: &'static App,
    source: Source,
    uid: String,
    name: String,
    owner: Option<String>,
    /// What it downloads from now on.
    kind: Kind,
    /// Its playlist in the library.
    playlist: Option<String>,
    tracks: Vec<Value>,
    _turn: MutexGuard<'static, ()>,
}

/// What a look at the downloads came to.
struct Look {
    changed: bool,
    /// Whether any is still to end by itself, which one that is paused does not.
    waiting: bool,
}

fn needs_file(track: &Value) -> bool {
    !track.is_truthy("file_uid") && !track.is_truthy("unavailable") && track.text("status") != Some("queued")
}

/// A track that is in the playlist now, as far as is known.
fn is_listed(track: &Value) -> bool {
    track.is_true("listed")
}

/// Writes what a download came to into its track. Says whether that changed anything.
fn settle(track: &mut Value, download: Option<&Value>) -> bool {
    let Some(download) = download else {
        // It was cleared from the queue before anyone looked. The next run looks again.
        assign(track, json!({"status": "pending", "download_uid": null}));
        return true;
    };
    if !download.is_truthy("finished") {
        return false;
    }
    let file = download.list("file_uids").first().filter(|uid| js::truthy(uid));
    let failed = |reason: Value| json!({"status": "failed", "download_uid": null, "error": reason});
    let changes = match (download.filled("error"), file) {
        (Some(error), _) => failed(error.into()),
        (None, None) => failed("The download made no file.".into()),
        (None, Some(file)) => json!({
            "status": "done",
            "download_uid": null,
            "file_uid": file,
            "file_type": Kind::named(download.text("type").unwrap_or("")).name(),
            // Only what the sync downloaded goes when its track does. What was there stays.
            "downloaded": !download.is_truthy("duplicate_skip_only"),
            "error": null,
        }),
    };
    assign(track, changes);
    true
}

/// Lets go of the video found for a track, if it can never be downloaded, as one that is not to
/// be seen from the server's country cannot. Another is looked for then.
fn pass_over(track: &mut Value) -> Option<String> {
    let link = track.filled("source_url")?.to_string();
    let error = track.text("error").unwrap_or("");
    if track.text("status") != Some("failed") || !errors::is_unplayable(error) {
        return None;
    }
    let mut passed_over: Vec<Value> = track.list("passed_over").to_vec();
    passed_over.retain(|other| other.as_str() != Some(&link));
    passed_over.push(link.as_str().into());
    let first = passed_over.len().saturating_sub(MOST_PASSED_OVER);
    let changes = json!({
        "passed_over": passed_over[first..],
        "source_url": null,
        "source_type": null,
        "status": "pending",
        "error": null,
    });
    assign(track, changes);
    Some(link)
}

/// Gives a finished download's file to the track it was for, and to any other found as the same
/// video, unless it has a file.
fn take(tracks: &mut [Value], download: &Value, track_id: &str) -> bool {
    let link = download.filled("url");
    let mut taken = false;
    for track in tracks {
        let is_for = track.text("id") == Some(track_id) || (link.is_some() && track.filled("source_url") == link);
        if is_for && !track.is_truthy("file_uid") {
            taken |= settle(track, Some(download));
        }
    }
    taken
}

/// What was known of each track, brought up to date with the playlist as it is now, and those
/// that are not in it.
fn merge(known: Vec<Value>, now: &[Track]) -> (Vec<Value>, Vec<Value>) {
    let mut order = Vec::new();
    let mut by_id: HashMap<String, Value> = HashMap::new();
    for track in known {
        let id = track.text("id").unwrap_or("").to_string();
        if by_id.insert(id.clone(), track).is_none() {
            order.push(id);
        }
    }
    let listed = now.iter().map(|now| {
        let mut track = by_id.remove(&now.id).unwrap_or_else(|| json!({"status": "pending"}));
        assign(&mut track, json!({"id": now.id, "listed": true}));
        let duration = now.duration_ms.map(js::number);
        if !now.unavailable {
            assign(&mut track, json!({"title": now.title, "artist": now.artist, "duration_ms": duration}));
            js::remove_path(&mut track, "unavailable");
            if track.text("status") == Some("unavailable") {
                track["status"] = "pending".into();
            }
            return track;
        }
        // It goes by the title it had, which is not in the listing any more, and keeps its file.
        for (name, value) in
            [("title", json!(now.title)), ("artist", json!(now.artist)), ("duration_ms", json!(duration))]
        {
            if !track.is_truthy(name) {
                track[name] = value;
            }
        }
        track["unavailable"] = true.into();
        if !track.is_truthy("file_uid") && track.text("status") != Some("queued") {
            track["status"] = "unavailable".into();
        }
        track
    });
    let listed = listed.collect();
    (listed, order.iter().filter_map(|id| by_id.remove(id)).collect())
}

impl Open {
    /// None when it is not synced any more.
    async fn of(app: &'static App, source: Source, uid: &str) -> Result<Option<Self>> {
        let turn = app.syncs.lock().await;
        let Some(mut record) = source.find(app, uid).await? else { return Ok(None) };
        let tracks = match record.get_mut("tracks").map(Value::take) {
            Some(Value::Array(tracks)) => tracks,
            _ => Vec::new(),
        };
        Ok(Some(Self {
            app,
            source,
            uid: uid.into(),
            name: record.text("name").unwrap_or("").into(),
            owner: record.filled("user_uid").map(String::from),
            kind: kind_named(record.text("type")).unwrap_or(Kind::Audio),
            playlist: record.filled("playlist_id").map(String::from),
            tracks,
            _turn: turn,
        }))
    }

    async fn store(&self, changes: Value) -> Result<()> {
        self.app.db.update(self.source.table(), &Filter::by("uid", self.uid.as_str()), changes).await
    }

    async fn save(&self, mut changes: Value) -> Result<()> {
        changes["tracks"] = self.tracks.clone().into();
        self.store(changes).await
    }

    /// Brings the playlist of the library in line with the tracks. It is made once there is a file
    /// for it, also when it was deleted, and is given a new name only when the other one has one,
    /// so that a name it was given here stays.
    async fn update_playlist(&mut self, new_name: Option<&str>) -> Result<()> {
        let owner = self.owner.as_deref();
        let mut seen = HashSet::new();
        let uids = self.tracks.iter().filter_map(|track| track.filled("file_uid"));
        let uids: Vec<Value> = uids.filter(|uid| seen.insert(*uid)).map(Value::from).collect();
        // A playlist refuses every change to it that names a file the library does not have.
        let files = files::by_uids(self.app, &uids, owner).await?;
        let uids: Vec<Value> = files.iter().map(|file| file.value("uid")).collect();
        let existing = match &self.playlist {
            Some(id) => self.app.db.get("playlists", &Filter::by("id", id.as_str())).await?,
            None => None,
        };
        let id = match existing {
            Some(existing) => {
                if new_name.is_some() || existing.list("uids") != uids {
                    let mut changes = json!({"id": existing.value("id"), "uids": uids});
                    if let Some(name) = new_name {
                        changes["name"] = name.into();
                    }
                    playlists::update(self.app, &changes, owner).await?;
                }
                return Ok(());
            }
            None if uids.is_empty() => None,
            None => {
                let name = new_name.unwrap_or(&self.name).into();
                playlists::create(self.app, name, uids, owner).await?.map(|made| made.text("id").unwrap_or("").into())
            }
        };
        if let Some(id) = &id {
            let marked = json!({self.source.marker(): self.uid});
            self.app.db.update("playlists", &Filter::by("id", String::as_str(id)), marked).await?;
        }
        if id != self.playlist {
            self.store(json!({"playlist_id": id})).await?;
            self.playlist = id;
        }
        Ok(())
    }

    /// Lets go of each file that is gone from the library, and of each that is of the other kind
    /// since the sync changed to this one. Only a track that can get another loses one it has.
    async fn let_go_of_files(&mut self, kind: Kind) -> Result<()> {
        let uids: Vec<Value> =
            self.tracks.iter().filter_map(|track| track.filled("file_uid")).map(Value::from).collect();
        let files = files::by_uids(self.app, &uids, self.owner.as_deref()).await?;
        let kinds: HashMap<&str, Kind> =
            files.iter().filter_map(|file| Some((file.text("uid")?, Kind::of(file.is_truthy("isAudio"))))).collect();
        for track in &mut self.tracks {
            let Some(uid) = track.filled("file_uid") else { continue };
            let is_unavailable = track.is_truthy("unavailable");
            let stays = match kinds.get(uid) {
                Some(of) => *of == kind || is_unavailable || !is_listed(track),
                None => false,
            };
            if !stays {
                let status = if is_unavailable { "unavailable" } else { "pending" };
                let changes = json!({"file_uid": null, "file_type": null, "downloaded": false, "status": status});
                assign(track, changes);
            }
        }
        Ok(())
    }

    /// Reads what became of the downloads that tracks wait for.
    async fn look(&mut self) -> Result<Look> {
        let is_queued = |track: &Value| track.text("status") == Some("queued") && track.is_truthy("download_uid");
        let uids: Vec<&str> = self
            .tracks
            .iter()
            .filter(|track| is_queued(track))
            .filter_map(|track| track.text("download_uid"))
            .collect();
        let mut look = Look { changed: false, waiting: false };
        if uids.is_empty() {
            return Ok(look);
        }
        let filter = Filter::all().any_of("uid", uids);
        let downloads = self.app.db.select(TABLE, &filter, &Sort::ascending(FIELDS[1]), &FIELDS).await?;
        let downloads: HashMap<&str, &Value> =
            downloads.iter().filter_map(|download| Some((download.text("uid")?, download))).collect();
        for track in self.tracks.iter_mut().filter(|track| is_queued(track)) {
            let download = downloads.get(track.text("download_uid").unwrap_or("")).copied();
            let is_settled = settle(track, download);
            look.changed |= is_settled;
            look.waiting |= !is_settled && !download.is_some_and(|download| download.is_truthy("paused"));
        }
        Ok(look)
    }

    /// The files that a track which left does not take along: those another track or another sync
    /// has, and those that are in a playlist somebody made.
    async fn wanted_files(&self, listed: &[Value]) -> Result<HashSet<String>> {
        let file = |track: &Value| track.filled("file_uid").map(String::from);
        let mut wanted: HashSet<String> = listed.iter().filter_map(file).collect();
        let mut filter = Filter::all();
        if let Some(owner) = &self.owner {
            filter = filter.and("user_uid", owner.as_str());
        }
        for source in SOURCES {
            for sync in self.app.db.find(source.table(), &filter).await? {
                if source != self.source || sync.text("uid") != Some(&self.uid) {
                    wanted.extend(sync.list("tracks").iter().filter_map(file));
                }
            }
        }
        for playlist in self.app.db.find("playlists", &filter).await? {
            if self.playlist.is_none() || playlist.text("id") != self.playlist.as_deref() {
                wanted.extend(playlist.list("uids").iter().filter_map(Value::as_str).map(String::from));
            }
        }
        Ok(wanted)
    }

    /// Drops the tracks that left, with what was downloaded for them. Gives how many were and how
    /// many files went, and those whose download can no longer be stopped, which the next run
    /// drops.
    async fn remove(&self, gone: Vec<Value>, listed: &[Value]) -> Result<(usize, usize, Vec<Value>)> {
        let (mut removed, mut deleted, mut kept) = (0, 0, Vec::new());
        if gone.is_empty() {
            return Ok((removed, deleted, kept));
        }
        let wanted = self.wanted_files(listed).await?;
        for mut track in gone {
            if let Some(uid) = track.filled("download_uid").filter(|_| track.text("status") == Some("queued")) {
                let download = self.app.db.get(TABLE, &Filter::by("uid", uid)).await?;
                let is_under_way = download.as_ref().is_some_and(|download| !download.is_truthy("finished"));
                if is_under_way && !queue::cancel(self.app, uid).await? {
                    kept.push(track);
                    continue;
                }
                if !is_under_way {
                    settle(&mut track, download.as_ref());
                }
            }
            removed += 1;
            let file = track.filled("file_uid").filter(|uid| track.is_truthy("downloaded") && !wanted.contains(*uid));
            let Some(file) = file else { continue };
            if delete::by_uid(self.app, file, false, self.owner.as_deref()).await? {
                deleted += 1;
            } else {
                let (label, title) = (self.source.label(), self.source.title_of(&track));
                log::warn(format!(
                    "{label} sync '{}': could not delete the file of '{title}', which left the playlist.",
                    self.name
                ));
            }
        }
        Ok((removed, deleted, kept))
    }

    /// Puts the tracks that these links were found for in the queue. Two that were found as the
    /// same video share its download, or its file.
    async fn queue(&mut self, found: Vec<(usize, String)>, kind: Kind) -> Result<()> {
        let mut known: HashMap<String, Value> = HashMap::new();
        for track in &self.tracks {
            let is_there = track.text("status") == Some("queued") || track.is_truthy("file_uid");
            if let Some(link) = track.filled("source_url").filter(|_| is_there && is_of(track, kind)) {
                let names = ["status", "download_uid", "file_uid", "file_type", "downloaded"];
                let shared: serde_json::Map<_, _> =
                    names.iter().filter_map(|name| Some((name.to_string(), track.field(name)?.clone()))).collect();
                known.insert(link.into(), shared.into());
            }
        }
        let mut new = Vec::new();
        for (at, link) in found {
            let track = &mut self.tracks[at];
            assign(track, json!({"source_url": link, "source_type": kind.name(), "error": null}));
            if let Some(shared) = known.get(&link) {
                assign(track, shared.clone());
                continue;
            }
            let queued = json!({"status": "queued", "download_uid": js::uuid()});
            assign(track, queued.clone());
            let mut options = self.source.options(&self.uid, track);
            options["skipDuplicates"] = true.into();
            // The file finds its way here by this, also when the download fails and is started
            // again long after the run.
            options["playlistSync"] =
                json!({"source": self.source.key(), "sync_uid": self.uid, "track_id": track.value("id")});
            new.push((link.clone(), options, self.source.title_of(track), queued.value("download_uid")));
            known.insert(link, queued);
        }
        let downloads = new.iter().map(|(url, options, title, uid)| New {
            uid: uid.as_str().map(String::from),
            url,
            kind: kind.name().into(),
            options: options.clone(),
            owner: self.owner.as_deref(),
            title: Some(title.clone()),
            ..New::default()
        });
        create::several(self.app, downloads.collect()).await?;
        Ok(())
    }

    /// Queues each track that needs a file and whose link is known, and gives the ids of those
    /// that have to be looked for.
    async fn queue_known(&mut self, kind: Kind) -> Result<Vec<String>> {
        let (mut found, mut unknown) = (Vec::new(), Vec::new());
        for (at, track) in self.tracks.iter_mut().enumerate().filter(|(_, track)| is_listed(track)) {
            if self.source == Source::Spotify {
                // One that failed in an earlier run.
                pass_over(track);
            }
            if !needs_file(track) {
                continue;
            }
            let id = track.text("id").unwrap_or("");
            match (self.source, track.filled("source_url").filter(|_| is_of(track, kind))) {
                (Source::YouTube, _) => found.push((at, youtube::video_address(id))),
                (Source::Spotify, Some(link)) => found.push((at, link.into())),
                (Source::Spotify, None) => unknown.push(id.into()),
            }
        }
        if !found.is_empty() {
            self.queue(found, kind).await?;
        }
        Ok(unknown)
    }

    fn position(&self, id: &str) -> Option<usize> {
        self.tracks.iter().position(|track| track.text("id") == Some(id) && is_listed(track) && needs_file(track))
    }
}

/// Whether a track's link was found for this kind.
fn is_of(track: &Value, kind: Kind) -> bool {
    track.text("source_type") == Some(kind.name())
}

/// The searches of a run.
#[derive(Default)]
struct Searches {
    failed_in_a_row: usize,
}

impl Searches {
    fn are_given_up(&self) -> bool {
        self.failed_in_a_row >= MOST_FAILED_SEARCHES
    }

    /// Looks for each of these tracks and queues what it finds. False when it is not synced any
    /// more.
    async fn look_for(
        &mut self,
        app: &'static App,
        source: Source,
        uid: &str,
        ids: Vec<String>,
        kind: Kind,
    ) -> Result<bool> {
        for id in ids {
            if self.are_given_up() {
                break;
            }
            let track = {
                let Some(sync) = Open::of(app, source, uid).await? else { return Ok(false) };
                let Some(at) = sync.position(&id) else { continue };
                sync.tracks[at].clone()
            };
            let found = spotify::find(app, &track, kind).await;

            let Some(mut sync) = Open::of(app, source, uid).await? else { return Ok(false) };
            self.failed_in_a_row = if found.is_err() { self.failed_in_a_row + 1 } else { 0 };
            let Some(at) = sync.position(&id) else { continue };
            match found {
                Ok(Some(link)) => sync.queue(vec![(at, link)], kind).await?,
                Ok(None) => assign(&mut sync.tracks[at], json!({"status": "not_found", "error": null})),
                Err(()) => {
                    let error = "The YouTube search failed.";
                    assign(&mut sync.tracks[at], json!({"status": "failed", "error": error}));
                }
            }
            sync.save(json!({})).await?;
        }
        Ok(true)
    }
}

struct Report {
    /// What the run came to, for the tasks page.
    result: Value,
    /// The listed tracks that had their file before.
    before: HashSet<String>,
    /// Those that have to be looked for.
    unknown: Vec<String>,
}

/// Brings the tracks up to date with the playlist as it was just read, and queues those whose
/// link is known.
async fn begin(sync: &mut Open, now: &Playlist, kind: Kind) -> Result<Report> {
    let new_name = (now.name != sync.name).then_some(now.name.as_str());
    let (listed, gone) = merge(std::mem::take(&mut sync.tracks), &now.tracks);
    let mut result = json!({
        "listed": now.tracks.len(),
        "total": now.total,
        "complete": now.complete,
        "added": 0,
        "removed": 0,
        "deleted": 0,
        "kept": 0,
    });
    // An empty list is more likely a fault than everything having left.
    let kept = if now.complete && !now.tracks.is_empty() {
        let (removed, deleted, kept) = sync.remove(gone, &listed).await?;
        assign(&mut result, json!({"removed": removed, "deleted": deleted}));
        kept
    } else {
        result["kept"] = gone.len().into();
        gone
    };
    sync.tracks = listed;
    sync.tracks.extend(kept.into_iter().map(|mut track| {
        track["listed"] = false.into();
        track
    }));
    sync.let_go_of_files(kind).await?;
    let has_file = |track: &&Value| is_listed(track) && track.is_truthy("file_uid");
    let before = sync.tracks.iter().filter(has_file).filter_map(|track| track.text("id").map(String::from)).collect();
    sync.look().await?;
    let unknown = sync.queue_known(kind).await?;

    let scan = json!({"at": js::now_ms(), "listed": now.listed, "total": now.total, "complete": now.complete});
    let mut changes = json!({"name": now.name, "last_scan": scan});
    if let Some(cover) = &now.cover {
        changes["cover_url"] = cover.as_str().into();
    }
    sync.save(changes).await?;
    if new_name.is_some() {
        task::rename(sync.app, sync.source, &sync.uid, &now.name).await?;
    }
    sync.update_playlist(new_name).await?;
    sync.name = now.name.clone();
    Ok(Report { result, before, unknown })
}

/// Waits for the downloads to end, giving the playlist what they make as they do. A video that
/// cannot be downloaded is looked for again. False when it is not synced any more.
async fn wait(app: &'static App, source: Source, uid: &str, kind: Kind, searches: &mut Searches) -> Result<bool> {
    let started = Instant::now();
    while started.elapsed() < LONGEST_WAIT {
        let mut changed = pin!(app.queue.changes());
        changed.as_mut().enable();
        let (waiting, again) = {
            let Some(mut sync) = Open::of(app, source, uid).await? else { return Ok(false) };
            let look = sync.look().await?;
            let mut again = Vec::new();
            if source == Source::Spotify && !searches.are_given_up() {
                for track in sync.tracks.iter_mut().filter(|track| is_listed(track)) {
                    let Some(link) = pass_over(track) else { continue };
                    let title = source.title_of(track);
                    log::info(format!(
                        "{} sync '{}': {link} cannot be downloaded for '{title}', so another match is looked for.",
                        source.label(),
                        sync.name
                    ));
                    again.extend(track.text("id").map(String::from));
                }
            }
            if look.changed || !again.is_empty() {
                sync.save(json!({})).await?;
                sync.update_playlist(None).await?;
            }
            (look.waiting, again)
        };
        if !again.is_empty() {
            if !searches.look_for(app, source, uid, again, kind).await? {
                return Ok(false);
            }
            continue;
        }
        if !waiting {
            break;
        }
        let _ = tokio::time::timeout(IDLE, changed).await;
        tokio::time::sleep(PAUSE).await;
    }
    Ok(true)
}

/// Syncs a playlist once. What it fails with is shown with its task.
pub async fn run(app: &'static App, source: Source, uid: &str) -> Result<()> {
    let label = source.label();
    let Some(sync) = source.find(app, uid).await? else {
        return Err(Error::new(format!("This {label} playlist is no longer synced.")));
    };
    let owner = sync.filled("user_uid").filter(|_| app.config.multi_user());
    if let Some(owner) = owner
        && app.db.get("users", &Filter::by("uid", owner)).await?.is_none()
    {
        return Err(Error::new("The account this playlist was synced for no longer exists."));
    }
    let kind = kind_named(sync.text("type")).unwrap_or(Kind::Audio);
    task::note(app, source, uid, json!({"result": null})).await?;
    let now = source.read(app, sync.text(source.id_field()).unwrap_or("")).await?;

    let mut searches = Searches::default();
    let Report { mut result, before, unknown } = {
        let Some(mut sync) = Open::of(app, source, uid).await? else { return Ok(()) };
        begin(&mut sync, &now, kind).await?
    };
    if !searches.look_for(app, source, uid, unknown, kind).await?
        || !wait(app, source, uid, kind, &mut searches).await?
    {
        return Ok(());
    }

    let Some(mut sync) = Open::of(app, source, uid).await? else { return Ok(()) };
    // One can have been deleted meanwhile. Its track gets another next time.
    sync.let_go_of_files(kind).await?;
    sync.save(json!({"last_synced": js::now_ms()})).await?;
    sync.update_playlist(None).await?;
    let count =
        |test: &dyn Fn(&Value) -> bool| sync.tracks.iter().filter(|track| is_listed(track) && test(track)).count();
    let is = |status: &'static str| move |track: &Value| track.text("status") == Some(status);
    let has_file = |track: &Value| track.is_truthy("file_uid");
    let is_new = |track: &Value| has_file(track) && !track.text("id").is_some_and(|id| before.contains(id));
    let (tracks, not_found, failed) = (count(&has_file), count(&is("not_found")), count(&is("failed")));
    let unavailable = count(&|track| track.is_truthy("unavailable") && !has_file(track));
    let counts = json!({
        "added": count(&is_new),
        "tracks": tracks,
        "waiting": count(&is("queued")),
        "not_found": not_found,
        "failed": failed,
    });
    assign(&mut result, counts);
    if source == Source::YouTube {
        result["unavailable"] = unavailable.into();
    }
    let mut report = format!(
        "{label} sync '{}': {tracks} of {} {} in the library, {} removed, {not_found} not found, {failed} failed",
        sync.name,
        now.tracks.len(),
        source.tracks(),
        result.value("removed"),
    );
    if source == Source::YouTube && unavailable > 0 {
        report.push_str(&format!(", {unavailable} unavailable"));
    }
    if !now.complete {
        let of = now.total.map_or(" and may have more".into(), |total| format!(" of {total}"));
        report.push_str(&format!("; {label} listed {}{of}, so nothing was removed", now.listed));
    }
    log::info(format!("{report}."));
    task::note(app, source, uid, json!({"result": result})).await?;
    if searches.are_given_up() {
        return Err(Error::new(
            "YouTube searches kept failing, so the rest of the tracks wait for the next run. The server log says why.",
        ));
    }
    Ok(())
}

/// A download has ended. If a sync queued it, its file goes to the track it was for.
pub async fn download_finished(app: &'static App, uid: &str) -> Result<()> {
    let Some(download) = app.db.get(TABLE, &Filter::by("uid", uid)).await? else { return Ok(()) };
    let mark = download.value("options").value("playlistSync");
    let source = SOURCES.into_iter().find(|source| Some(source.key()) == mark.text("source"));
    let (Some(source), Some(sync)) = (source, mark.filled("sync_uid")) else { return Ok(()) };
    let has_file = download.list("file_uids").first().is_some_and(js::truthy);
    if !download.is_truthy("finished") || download.is_truthy("error") || !has_file {
        return Ok(());
    }
    let Some(mut sync) = Open::of(app, source, sync).await? else { return Ok(()) };
    // It is of no use to a sync that has changed to the other kind since.
    let is_wanted = kind_named(download.text("type")) == Some(sync.kind);
    if is_wanted && take(&mut sync.tracks, &download, mark.text("track_id").unwrap_or("")) {
        sync.save(json!({})).await?;
        sync.update_playlist(None).await?;
        log::verbose(format!("{} sync '{}': a download's file joined the playlist.", source.label(), sync.name));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listed(id: &str, title: &str) -> Track {
        Track { id: id.into(), title: title.into(), ..Track::default() }
    }

    #[test]
    fn a_download_settles_its_track() {
        let settled = |download: Option<Value>| {
            let mut track = json!({"status": "queued", "download_uid": "d"});
            settle(&mut track, download.as_ref()).then_some(track)
        };
        assert_eq!(settled(None), Some(json!({"status": "pending", "download_uid": null})));
        assert_eq!(settled(Some(json!({"finished": false}))), None);
        let failed = settled(Some(json!({"finished": true, "error": "No", "file_uids": ["f"]}))).unwrap();
        assert_eq!((failed.text("status"), failed.text("error")), (Some("failed"), Some("No")));
        let empty = settled(Some(json!({"finished": true, "file_uids": []}))).unwrap();
        assert_eq!(empty.text("error"), Some("The download made no file."));
        let finished = json!({"finished": true, "file_uids": ["f"], "type": "audio", "duplicate_skip_only": true});
        let done = json!({
            "status": "done", "download_uid": null, "file_uid": "f", "file_type": "audio", "downloaded": false,
            "error": null,
        });
        assert_eq!(settled(Some(finished)), Some(done));
    }

    #[test]
    fn a_video_that_can_never_be_downloaded_is_passed_over() {
        let mut track = json!({
            "status": "failed", "error": "ERROR: Video unavailable", "source_url": "new", "source_type": "audio",
            "passed_over": ["new", "old"],
        });
        assert_eq!(pass_over(&mut track).as_deref(), Some("new"));
        let expected = json!({
            "status": "pending", "error": null, "source_url": null, "source_type": null, "passed_over": ["old", "new"],
        });
        assert_eq!(track, expected);
        assert_eq!(pass_over(&mut track), None);
        assert_eq!(pass_over(&mut json!({"status": "failed", "error": "HTTP Error 500", "source_url": "x"})), None);
        let many: Vec<String> = (0..12).map(|at| at.to_string()).collect();
        let mut track = json!({"status": "failed", "error": "private video", "source_url": "x", "passed_over": many});
        pass_over(&mut track);
        assert_eq!((track.list("passed_over").len(), &track["passed_over"][9]), (MOST_PASSED_OVER, &"x".into()));
    }

    #[test]
    fn a_file_goes_to_every_track_it_is_for() {
        let download = json!({"finished": true, "file_uids": ["f"], "type": "video", "url": "link"});
        let mut tracks = [
            json!({"id": "a"}),
            json!({"id": "b", "source_url": "link"}),
            json!({"id": "c", "source_url": "link", "file_uid": "own"}),
            json!({"id": "d"}),
        ];
        assert!(take(&mut tracks, &download, "a"));
        let files: Vec<_> = tracks.iter().map(|track| track.text("file_uid")).collect();
        assert_eq!(files, [Some("f"), Some("f"), Some("own"), None]);
        assert!(!take(&mut tracks, &download, "a"));
    }

    #[test]
    fn a_scan_is_merged_with_what_was_known() {
        let known = vec![
            json!({"id": "a", "title": "Old", "status": "done", "file_uid": "f"}),
            json!({"id": "gone", "status": "done"}),
            json!({"id": "p", "title": "Seen", "status": "done", "file_uid": "g"}),
            json!({"id": "back", "status": "unavailable", "unavailable": true}),
        ];
        let private = |id| Track { unavailable: true, ..listed(id, "[Private video]") };
        let now = [private("p"), listed("a", "New"), listed("back", "Back"), private("never")];
        let (tracks, gone) = merge(known, &now);
        let of = |at: usize| (tracks[at].text("title").unwrap(), tracks[at].text("status").unwrap());
        assert_eq!(
            [of(0), of(1), of(2), of(3)],
            [("Seen", "done"), ("New", "done"), ("Back", "pending"), ("[Private video]", "unavailable"),]
        );
        assert!(tracks[0].is_true("unavailable") && tracks[2].field("unavailable").is_none());
        assert!(tracks.iter().all(is_listed));
        assert_eq!(gone, [json!({"id": "gone", "status": "done"})]);
    }
}
