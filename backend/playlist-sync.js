const { v4: uuid } = require('uuid');
const { Mutex } = require('async-mutex');

const db_api = require('./db');
const files_api = require('./files');
const downloader_api = require('./downloader');
const config_api = require('./config');
const logger = require('./logger');
const utils = require('./utils');

/*************************************************
 * Playlists kept in step with a library playlist.
 *
 * A sync belongs to a source: Spotify, whose
 * tracks are each looked up on YouTube, or YouTube
 * itself, whose videos are downloaded as they are.
 * The source reads its playlist and says where to
 * download each item from. Everything else is the
 * same for both, and lives here: the records, the
 * downloads, the library playlist in the source's
 * order, and deleting what the sync downloaded for
 * an item that left.
 *
 * A source is an object with:
 *   key, label         'youtube', 'YouTube'
 *   table, id_field    where its syncs are kept,
 *                      and the playlist's id in one
 *   task_key_prefix    its tasks' keys, then the uid
 *   playlist_marker    the field naming the sync on
 *                      its library playlist
 *   item_noun          'tracks' or 'videos', for the
 *                      log
 *   lists_unavailable  whether its playlists can list
 *                      an item it cannot offer, which
 *                      the run's result then counts
 *   playlistUrl(id)
 *   fetchPlaylist(id)  {id, name, cover_url, tracks,
 *                      listed, total, complete}; a
 *                      track has an id, title, artist
 *                      and duration_ms, and is
 *                      unavailable when the source
 *                      lists it but has nothing to
 *                      download for it
 *   findSource(track, type, passed_over)  the link
 *                      to download, null when
 *                      nothing fits, or undefined
 *                      when the search failed
 *   rematches          optional: whether findSource
 *                      can offer another link when
 *                      one cannot be downloaded. It
 *                      is then given the links passed
 *                      over for the track, to leave
 *   downloadOptions(sync, track)  added to the
 *                      download's options
 *   syncFields(playlist, link)  optional: fields
 *                      kept on the sync, from the link
 *                      it was last synced from
 *   displayTitle(track)
 *   pollInterval()     ms between looks at the queue
 ************************************************/

const TYPES = ['audio', 'video'];

// A search that fails this many times in a row is not going to start working for the rest of
// the run. YouTube refusing searches would otherwise cost one failure per track.
const MAX_SEARCH_FAILURES_IN_A_ROW = 3;
// A run waits for its downloads, but not for ever: a queue held up for half a day is left to
// the next run, which picks up whatever finished meanwhile.
const MAX_DOWNLOAD_WAIT_MS = 12 * 60 * 60 * 1000;

const sources = new Map();
const creation_mutexes = new Map();

// Each sync's lock: held while a finished download is written into the sync, and while a run
// reads the sync to start or writes its last state, so that neither undoes the other.
const sync_locks = new Map();
// The runs under way, by sync. While a run has a sync's tracks in hand, a download that
// finishes is written into them, for the run to save.
const active_runs = new Map();

function runKey(source, sync_uid) {
    return `${source.key}:${sync_uid}`;
}

function syncLock(source, sync_uid) {
    const key = runKey(source, sync_uid);
    if (!sync_locks.has(key)) sync_locks.set(key, new Mutex());
    return sync_locks.get(key);
}

exports.registerSource = (source) => {
    sources.set(source.key, source);
    creation_mutexes.set(source.key, new Mutex());
    return source;
}

exports.getSources = () => [...sources.values()];

// The source a task belongs to, with its sync's uid, or null for any other task.
exports.sourceForTaskKey = (task_key) => {
    for (const source of sources.values()) {
        const sync_uid = exports.syncUidFromTaskKey(source, task_key);
        if (sync_uid) return {source, sync_uid};
    }
    return null;
}

exports.isValidType = (type) => TYPES.includes(type);

// The sync's records

exports.taskKeyFor = (source, sync_uid) => `${source.task_key_prefix}${sync_uid}`;

// A sync's task is titled for its source and its playlist, as in "YouTube: Road trip".
exports.taskTitleFor = (source, name) => `${source.label}: ${name}`;

exports.syncUidFromTaskKey = (source, task_key) => {
    if (typeof task_key !== 'string' || !task_key.startsWith(source.task_key_prefix)) return null;
    const sync_uid = task_key.slice(source.task_key_prefix.length);
    return sync_uid || null;
}

exports.getSync = async (source, sync_uid) => {
    if (typeof sync_uid !== 'string' || !sync_uid) return null;
    return await db_api.getRecord(source.table, {uid: sync_uid});
}

exports.getSyncs = async (source) => await db_api.getRecords(source.table);

// Every sync without its tracks, for the Tasks page, which asks again every few seconds.
const SUMMARY_FIELDS = ['uid', 'url', 'name', 'type', 'cover_url', 'playlist_id', 'user_uid'];
exports.getSyncSummaries = async (source) => await db_api.getRecords(source.table, null, false, null, null, SUMMARY_FIELDS);

function ownerFilter(user_uid) {
    return config_api.getConfigItem('ytdl_multi_user_mode') ? {user_uid: user_uid || null} : {};
}

exports.findSync = async (source, playlist_id, user_uid = null) => {
    const syncs = await db_api.getRecords(source.table, {[source.id_field]: playlist_id, ...ownerFilter(user_uid)});
    return syncs[0] || null;
}

/*************************************************
 * The sync of this playlist for this user, made if
 * there is none. Pasting a playlist already synced
 * finds the sync it has, switched to the type just
 * asked for. Two requests at once make one sync.
 ************************************************/
exports.createOrUpdateSync = async (source, playlist, type, user_uid = null, link = null) => {
    if (!exports.isValidType(type)) throw new source.Error('A sync downloads audio or video.');
    // What a source keeps of the link the playlist was synced from.
    const fields = source.syncFields ? source.syncFields(playlist, link) : {};
    return await creation_mutexes.get(source.key).runExclusive(async () => {
        const existing = await exports.findSync(source, playlist.id, user_uid);
        if (existing) {
            const update = {name: playlist.name, cover_url: playlist.cover_url || existing.cover_url || null, type, ...fields};
            await db_api.updateRecord(source.table, {uid: existing.uid}, update);
            return {sync: {...existing, ...update}, created: false};
        }

        const sync = {
            uid: uuid(),
            [source.id_field]: playlist.id,
            url: source.playlistUrl(playlist.id),
            name: playlist.name,
            cover_url: playlist.cover_url || null,
            user_uid: config_api.getConfigItem('ytdl_multi_user_mode') ? (user_uid || null) : null,
            type,
            playlist_id: null,
            tracks: [],
            last_scan: null,
            created: Date.now(),
            ...fields
        };
        await db_api.insertRecordIntoTable(source.table, sync);
        return {sync, created: true};
    });
}

exports.setType = async (source, sync_uid, type) => {
    if (!exports.isValidType(type)) return false;
    const sync = await exports.getSync(source, sync_uid);
    if (!sync) return false;
    return await db_api.updateRecord(source.table, {uid: sync_uid}, {type});
}

// Stops syncing. The tracks and the library playlist stay where they are, the playlist now an
// ordinary one.
exports.removeSync = async (source, sync_uid) => {
    const sync = await exports.getSync(source, sync_uid);
    if (!sync) return false;
    await db_api.removeRecord(source.table, {uid: sync_uid});
    if (sync.playlist_id) {
        await db_api.removePropertyFromRecord('playlists', {id: sync.playlist_id}, {[source.playlist_marker]: true});
    }
    return true;
}

// What the Tasks page shows of a sync beside its task.
exports.describeSync = (sync, user_name = null) => {
    if (!sync) return null;
    return {
        uid: sync.uid,
        url: sync.url,
        name: sync.name,
        type: sync.type,
        cover_url: sync.cover_url || null,
        playlist_id: sync.playlist_id || null,
        user_uid: sync.user_uid || null,
        user_name: user_name || null
    };
}

// Syncing

function needsFile(track) {
    return !track.file_uid && !track.unavailable && track.status !== 'queued';
}

// How many links passed over for one track are remembered: a search offers fewer than this.
const MAX_PASSED_OVER = 10;

/*************************************************
 * A track whose video failed as one that cannot be
 * downloaded at all, such as one not playable from
 * the server's country, lets it go when its source
 * can offer another: the link is remembered as
 * passed over, and the track is looked for again.
 * Without this, every run queued the same video,
 * and it failed every time. Returns whether it
 * let one go.
 ************************************************/
function passOverUnplayable(source, track) {
    if (!source.rematches || track.status !== 'failed' || !track.source_url) return false;
    if (!downloader_api.isUnplayableVideoError(track.error)) return false;
    const passed_over = (Array.isArray(track.passed_over) ? track.passed_over : []).filter(url => url !== track.source_url);
    passed_over.push(track.source_url);
    Object.assign(track, {passed_over: passed_over.slice(-MAX_PASSED_OVER), source_url: null, source_type: null, status: 'pending', error: null});
    return true;
}

// What a finished download made of a track. Returns whether anything changed.
function applyDownloadOutcome(track, download) {
    if (!download) {
        // Cleared from the queue before its outcome was read. It is looked for again.
        Object.assign(track, {status: 'pending', download_uid: null});
        return true;
    }
    if (!download.finished) return false;

    const file_uid = Array.isArray(download.file_uids) ? download.file_uids[0] : null;
    if (download.error || !file_uid) {
        Object.assign(track, {status: 'failed', download_uid: null, error: download.error || 'The download made no file.'});
        return true;
    }
    Object.assign(track, {
        status: 'done',
        download_uid: null,
        file_uid,
        file_type: download.type === 'audio' ? 'audio' : 'video',
        // Only a file this sync downloaded is deleted with its track. One the library already
        // had stays.
        downloaded: !download.duplicate_skip_only,
        error: null
    });
    return true;
}

async function readDownloads(download_uids) {
    if (download_uids.length === 0) return new Map();
    const downloads = await db_api.getRecords('download_queue', {uid: {$in: download_uids}});
    return new Map(downloads.map(download => [download.uid, download]));
}

async function collectDownloadOutcomes(tracks) {
    const queued = tracks.filter(track => track.status === 'queued' && track.download_uid);
    const downloads = await readDownloads(queued.map(track => track.download_uid));
    let changed = false;
    for (const track of queued) {
        if (applyDownloadOutcome(track, downloads.get(track.download_uid))) changed = true;
    }
    return {changed, downloads};
}

/*************************************************
 * Whether a file a removed track pointed at is
 * still wanted: by a track still in this playlist
 * or in another synced playlist, of any source, or
 * by any other library playlist, which someone
 * made by hand.
 ************************************************/
async function isFileWantedElsewhere(file_uid, source, sync, kept_tracks) {
    if (kept_tracks.some(track => track.file_uid === file_uid)) return true;

    const user_filter = sync.user_uid ? {user_uid: sync.user_uid} : {};
    for (const other_source of sources.values()) {
        const other_syncs = (await db_api.getRecords(other_source.table, user_filter))
            .filter(other => other_source !== source || other.uid !== sync.uid);
        if (other_syncs.some(other => Array.isArray(other.tracks) && other.tracks.some(track => track.file_uid === file_uid))) return true;
    }

    const playlists = await db_api.getRecords('playlists', user_filter);
    return playlists.some(playlist => playlist.id !== sync.playlist_id && Array.isArray(playlist.uids) && playlist.uids.includes(file_uid));
}

async function removeTrack(track, source, sync, kept_tracks) {
    if (track.status === 'queued' && track.download_uid) {
        const download = await db_api.getRecord('download_queue', {uid: track.download_uid});
        if (download && !download.finished) {
            await downloader_api.cancelDownload(track.download_uid);
        } else {
            applyDownloadOutcome(track, download);
        }
    }
    if (!track.file_uid || !track.downloaded) return false;
    if (await isFileWantedElsewhere(track.file_uid, source, sync, kept_tracks)) return false;
    const deleted = await files_api.deleteFile(track.file_uid, false, sync.user_uid || null);
    if (!deleted) logger.warn(`${source.label} sync '${sync.name}': could not delete the file of '${source.displayTitle(track)}', which left the playlist.`);
    return !!deleted;
}

function orderedFileUids(tracks) {
    const uids = [];
    for (const track of tracks) {
        if (track.file_uid && !uids.includes(track.file_uid)) uids.push(track.file_uid);
    }
    return uids;
}

/*************************************************
 * The library playlist, in the source's order,
 * with the tracks a partial scan could not see at
 * the end. Made once there is a file to put in it,
 * and made again if it was deleted. It is renamed
 * only when the source's playlist is, so a name
 * given to it in the library stays.
 ************************************************/
async function updateLibraryPlaylist(source, sync, tracks, renamed) {
    const user_uid = sync.user_uid || null;
    // Only files the library has. The playlist refuses any other, and every change after it.
    const uids = (await files_api.getVideosByUIDs(orderedFileUids(tracks), user_uid)).map(file => file.uid);
    const existing = sync.playlist_id ? await db_api.getRecord('playlists', {id: sync.playlist_id}) : null;

    if (existing) {
        const unchanged = JSON.stringify(existing.uids || []) === JSON.stringify(uids);
        if (unchanged && !renamed) return existing.id;
        const update = {id: existing.id, uids};
        if (renamed) update.name = sync.name;
        await files_api.updatePlaylist(update, user_uid);
        return existing.id;
    }

    if (uids.length === 0) return null;
    const created = await files_api.createPlaylist(sync.name, uids, user_uid);
    if (!created) return null;
    await db_api.updateRecord('playlists', {id: created.id}, {[source.playlist_marker]: sync.uid});
    return created.id;
}

/*************************************************
 * Lets go of each file that is gone from the
 * library, or of the other type since the sync
 * switched, so the track gets a new one. A track a
 * partial scan kept, or one the source can no
 * longer offer, keeps a file of either type: there
 * would be nothing to replace it with.
 ************************************************/
async function dropUnusableFiles(tracks, type, user_uid) {
    const files = await files_api.getVideosByUIDs(tracks.map(track => track.file_uid).filter(Boolean), user_uid);
    const file_by_uid = new Map(files.map(file => [file.uid, file]));
    for (const track of tracks) {
        if (!track.file_uid) continue;
        const file = file_by_uid.get(track.file_uid);
        const replaceable = track.listed && !track.unavailable;
        if (!file || (replaceable && (file.isAudio ? 'audio' : 'video') !== type)) {
            Object.assign(track, {file_uid: null, file_type: null, downloaded: false, status: track.unavailable ? 'unavailable' : 'pending'});
        }
    }
}

/*************************************************
 * Gives a finished download's file to the track it
 * was queued for, and to any other track found as
 * the same video, unless it has a file already.
 * Not when the sync has switched to the other type
 * since. Returns whether any track took it.
 ************************************************/
function takeDownload(tracks, download, mark, type) {
    if (download.type !== type) return false;
    let taken = false;
    for (const track of tracks) {
        const wanted = track.id === mark.track_id || (!!track.source_url && track.source_url === download.url);
        if (!wanted || track.file_uid) continue;
        applyDownloadOutcome(track, download);
        taken = true;
    }
    return taken;
}

/*************************************************
 * A download a sync queued has finished. The run
 * that queued it reads it as well, but a download
 * that failed and was started again, with Restart
 * or Retry failed, is a new download the run knows
 * nothing of, and it can finish long after the run
 * ended. Its options name the sync and the track it
 * was queued for, so the track gets its file, and
 * the library playlist has it, as soon as it is
 * there. The downloader calls this for every
 * download that names a sync.
 ************************************************/
exports.downloadFinished = async (download_uid) => {
    const download = await db_api.getRecord('download_queue', {uid: download_uid});
    const mark = download && download.options ? download.options.playlistSync : null;
    const source = mark && typeof mark.sync_uid === 'string' ? sources.get(mark.source) : null;
    if (!source || !download.finished || download.error) return false;
    if (!Array.isArray(download.file_uids) || !download.file_uids[0]) return false;

    return await syncLock(source, mark.sync_uid).runExclusive(async () => {
        const run = active_runs.get(runKey(source, mark.sync_uid));
        if (run) {
            // The run is reading the playlist and has no tracks yet. It takes this once it does.
            if (!run.tracks) {
                run.pending.push(download_uid);
                return true;
            }
            const taken = takeDownload(run.tracks, download, mark, run.type);
            if (taken) run.dirty = true;
            return taken;
        }

        const sync = await exports.getSync(source, mark.sync_uid);
        if (!sync || !Array.isArray(sync.tracks)) return false;
        const type = exports.isValidType(sync.type) ? sync.type : 'audio';
        if (!takeDownload(sync.tracks, download, mark, type)) return false;
        await db_api.updateRecord(source.table, {uid: sync.uid}, {tracks: sync.tracks});
        const playlist_id = await updateLibraryPlaylist(source, sync, sync.tracks, false);
        if (playlist_id !== sync.playlist_id) await db_api.updateRecord(source.table, {uid: sync.uid}, {playlist_id});
        logger.verbose(`${source.label} sync '${sync.name}': a download started again finished, and its file joined the playlist.`);
        return true;
    });
}

async function stillSynced(source, sync_uid) {
    return !!(await exports.getSync(source, sync_uid));
}

/*************************************************
 * What the last run knew of each track, brought up
 * to date with this scan. A track the source now
 * lists as unavailable, such as a video made
 * private, keeps the title it had, and its file.
 ************************************************/
function mergeScan(known_tracks, scan_tracks) {
    const known = new Map((Array.isArray(known_tracks) ? known_tracks : []).map(track => [track.id, track]));
    const listed = scan_tracks.map(track => {
        const before = known.get(track.id) || {};
        const merged = {status: 'pending', ...before, id: track.id, listed: true};
        if (track.unavailable) {
            Object.assign(merged, {
                title: before.title || track.title,
                artist: before.artist || track.artist || '',
                duration_ms: before.duration_ms || track.duration_ms || null,
                unavailable: true
            });
            if (!merged.file_uid && merged.status !== 'queued') merged.status = 'unavailable';
        } else {
            Object.assign(merged, {title: track.title, artist: track.artist, duration_ms: track.duration_ms});
            delete merged.unavailable;
            if (merged.status === 'unavailable') merged.status = 'pending';
        }
        return merged;
    });
    const listed_ids = new Set(scan_tracks.map(track => track.id));
    const unlisted = [...known.values()].filter(track => !listed_ids.has(track.id));
    return {listed, unlisted};
}

/*************************************************
 * One sync of one playlist: the run of its task.
 *
 * 1. Read the playlist. If that fails, nothing
 *    changes and the task shows why.
 * 2. Tracks that left it are dropped, and a file
 *    the sync downloaded for one is deleted. Only
 *    when the whole playlist was read and it had
 *    tracks: a partial or empty read keeps them.
 *    A track still listed but unavailable is not
 *    one that left.
 * 3. Each track without a file is looked for and
 *    queued. A file that went missing, or that is
 *    of the other type since the sync switched, is
 *    replaced; one of the other type stays in the
 *    library.
 * 4. It waits for its downloads, filling in the
 *    library playlist as they finish.
 ************************************************/
exports.runSync = async (source, sync_uid) => {
    const key = runKey(source, sync_uid);
    // Read and marked as running at once, so a download finishing meanwhile is either in what
    // is read or waits for the run to take it.
    const sync = await syncLock(source, sync_uid).runExclusive(async () => {
        const found = await exports.getSync(source, sync_uid);
        if (found) active_runs.set(key, {tracks: null, type: null, dirty: false, pending: []});
        return found;
    });
    if (!sync) throw new Error(`This ${source.label} playlist is no longer synced.`);
    const run = active_runs.get(key);
    try {
        return await runSyncSteps(source, sync_uid, sync, run);
    } finally {
        if (active_runs.get(key) === run) active_runs.delete(key);
        // Downloads that finished while the playlist was being read, in a run that then failed.
        if (!run.tracks) {
            for (const download_uid of run.pending) await exports.downloadFinished(download_uid);
        }
    }
}

async function runSyncSteps(source, sync_uid, sync, run) {
    const user_uid = sync.user_uid || null;
    if (config_api.getConfigItem('ytdl_multi_user_mode') && user_uid && !(await db_api.getRecord('users', {uid: user_uid}))) {
        throw new Error('The account this playlist was synced for no longer exists.');
    }
    const type = exports.isValidType(sync.type) ? sync.type : 'audio';
    run.type = type;
    const task_key = exports.taskKeyFor(source, sync_uid);
    await db_api.updateRecord('tasks', {key: task_key}, {result: null});

    const scan = await source.fetchPlaylist(sync[source.id_field]);
    const renamed = scan.name !== sync.name;
    sync.name = scan.name;
    if (renamed) await db_api.updateRecord('tasks', {key: task_key}, {title: exports.taskTitleFor(source, scan.name)});

    const {listed, unlisted} = mergeScan(sync.tracks, scan.tracks);
    const can_remove = scan.complete && scan.tracks.length > 0;

    const result = {listed: scan.tracks.length, total: scan.total, complete: scan.complete, added: 0, removed: 0, deleted: 0, kept: 0};
    let tracks;
    if (can_remove) {
        for (const track of unlisted) {
            if (await removeTrack(track, source, sync, listed)) result.deleted++;
            result.removed++;
        }
        tracks = listed;
    } else {
        result.kept = unlisted.length;
        tracks = [...listed, ...unlisted.map(track => ({...track, listed: false}))];
    }
    // From here on, a download finishing is written into these tracks.
    run.tracks = tracks;
    for (const download_uid of run.pending.splice(0)) {
        const download = await db_api.getRecord('download_queue', {uid: download_uid});
        if (download) takeDownload(tracks, download, download.options.playlistSync, type);
    }

    const save = async (extra = {}) => {
        await db_api.updateRecord(source.table, {uid: sync_uid}, {tracks, ...extra});
    };
    const refreshPlaylist = async (is_renamed = false) => {
        const playlist_id = await updateLibraryPlaylist(source, sync, tracks, is_renamed);
        if (playlist_id !== sync.playlist_id) {
            sync.playlist_id = playlist_id;
            await db_api.updateRecord(source.table, {uid: sync_uid}, {playlist_id});
        }
    };

    // A file still there, of the type the sync downloads, stays. Anything else is replaced.
    await dropUnusableFiles(tracks, type, user_uid);
    const had_file = new Set(listed.filter(track => track.file_uid).map(track => track.id));

    await collectDownloadOutcomes(tracks);
    await save({name: scan.name, cover_url: scan.cover_url || sync.cover_url || null,
        last_scan: {at: Date.now(), listed: scan.listed, total: scan.total, complete: scan.complete}});
    await refreshPlaylist(renamed);

    // Two tracks found as the same video share its download.
    const download_by_source = new Map(tracks.filter(track => track.status === 'queued' && track.download_uid && track.source_url)
        .map(track => [track.source_url, track.download_uid]));
    // Looks for one track, unless it has its link already, and queues its download. Says
    // 'searched' or 'search_failed' when it searched, 'kept' when it did not need to.
    const queueTrack = async (track) => {
        let outcome = 'kept';
        let source_url = track.source_type === type ? track.source_url : null;
        if (!source_url) {
            const passed_over = Array.isArray(track.passed_over) ? track.passed_over : [];
            const found = await source.findSource(track, type, passed_over);
            if (found === undefined) {
                Object.assign(track, {status: 'failed', error: 'The YouTube search failed.'});
                return 'search_failed';
            }
            outcome = 'searched';
            // A link passed over again means there is nothing else to offer.
            if (!found || passed_over.includes(found)) {
                Object.assign(track, {status: 'not_found', error: null});
                return outcome;
            }
            source_url = found;
            Object.assign(track, {source_url, source_type: type});
        }
        if (download_by_source.has(source_url)) {
            Object.assign(track, {status: 'queued', download_uid: download_by_source.get(source_url), error: null});
            return outcome;
        }

        // playlistSync names the sync and the track, so the file finds its way here even when the
        // download fails and is started again later.
        const download = await downloader_api.createDownload(source_url, type,
            {skipDuplicates: true, ...source.downloadOptions(sync, track), playlistSync: {source: source.key, sync_uid: sync.uid, track_id: track.id}},
            user_uid, null, null, null, false, source.displayTitle(track));
        if (!download) {
            Object.assign(track, {status: 'failed', error: 'The download could not be queued.'});
            return outcome;
        }
        Object.assign(track, {status: 'queued', download_uid: download.uid, error: null});
        download_by_source.set(source_url, download.uid);
        await save();
        return outcome;
    };
    // A video that cannot be downloaded for a track is let go, and another looked for.
    const passOver = (track) => {
        const source_url = track.source_url;
        if (!passOverUnplayable(source, track)) return false;
        download_by_source.delete(source_url);
        logger.info(`${source.label} sync '${sync.name}': ${source_url} cannot be downloaded for '${source.displayTitle(track)}', so another match is looked for.`);
        return true;
    };

    let search_failures = 0;
    let search_stopped = false;
    for (const track of listed) {
        // One that failed in an earlier run, before its video was let go.
        passOver(track);
        if (!needsFile(track)) continue;
        if (!(await stillSynced(source, sync_uid))) return result;

        const outcome = await queueTrack(track);
        if (outcome === 'search_failed') {
            if (++search_failures >= MAX_SEARCH_FAILURES_IN_A_ROW) {
                search_stopped = true;
                break;
            }
            continue;
        }
        if (outcome === 'searched') search_failures = 0;
    }
    await save();

    const started_waiting = Date.now();
    while (Date.now() - started_waiting < MAX_DOWNLOAD_WAIT_MS) {
        if (!(await stillSynced(source, sync_uid))) return result;
        const {changed, downloads} = await collectDownloadOutcomes(tracks);
        let requeued = false;
        if (!search_stopped) {
            for (const track of listed) {
                if (!passOver(track)) continue;
                if (!(await stillSynced(source, sync_uid))) return result;
                await queueTrack(track);
                requeued = true;
            }
        }
        if (changed || run.dirty || requeued) {
            run.dirty = false;
            await save();
            await refreshPlaylist();
        }
        // A paused download is not waited for. The next run reads how it went. One queued just
        // now is read on the next look.
        const waiting = tracks.filter(track => track.status === 'queued' && downloads.get(track.download_uid)
            && !downloads.get(track.download_uid).paused);
        if (waiting.length === 0 && !requeued) break;
        await utils.wait(source.pollInterval());
    }
    if (!(await stillSynced(source, sync_uid))) return result;
    // The last state, written with the run marked as over, so a download finishing meanwhile is
    // either in it or written after it.
    await syncLock(source, sync_uid).runExclusive(async () => {
        // A file can have gone meanwhile; its track is counted as having none, and gets one next time.
        await dropUnusableFiles(tracks, type, user_uid);
        await save({last_synced: Date.now()});
        await refreshPlaylist();
        active_runs.delete(runKey(source, sync_uid));
    });

    result.added = listed.filter(track => track.file_uid && !had_file.has(track.id)).length;
    result.tracks = listed.filter(track => track.file_uid).length;
    result.waiting = listed.filter(track => track.status === 'queued').length;
    result.not_found = listed.filter(track => track.status === 'not_found').length;
    result.failed = listed.filter(track => track.status === 'failed').length;
    if (source.lists_unavailable) result.unavailable = listed.filter(track => track.unavailable && !track.file_uid).length;
    await db_api.updateRecord('tasks', {key: task_key}, {result});

    logger.info(`${source.label} sync '${sync.name}': ${result.tracks} of ${result.listed} ${source.item_noun} in the library, `
        + `${result.removed} removed, ${result.not_found} not found, ${result.failed} failed`
        + `${result.unavailable ? `, ${result.unavailable} unavailable` : ''}`
        + `${scan.complete ? '' : `; ${source.label} listed ${scan.listed}${scan.total ? ` of ${scan.total}` : ' and may have more'}, so nothing was removed`}.`);
    if (search_stopped) {
        throw new Error('YouTube searches kept failing, so the rest of the tracks wait for the next run. The server log says why.');
    }
    return result;
}
