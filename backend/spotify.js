const axios = require('axios');
const { v4: uuid } = require('uuid');
const { Mutex } = require('async-mutex');

const db_api = require('./db');
const files_api = require('./files');
const downloader_api = require('./downloader');
const config_api = require('./config');
const logger = require('./logger');
const utils = require('./utils');

/*************************************************
 * Spotify playlists kept in step with a library
 * playlist.
 *
 * yt-dlp cannot read a Spotify playlist, so the
 * playlist is read here and each track is looked
 * up on YouTube: as a song on YouTube Music for an
 * audio sync, as a video on YouTube for a video
 * sync. What it finds is queued as an ordinary
 * download, tagged as Spotify lists the track.
 *
 * Spotify's Web API needs an app registered with
 * Spotify, and no longer serves Spotify's own
 * playlists to new apps at all. The embed player's
 * page serves any public playlist without one, but
 * only its first 100 tracks. The playlist's own
 * page says how many it has, so a longer playlist
 * is known to have been read only in part, and a
 * scan read in part removes nothing.
 ************************************************/

const TASK_KEY_PREFIX = 'spotify_playlist_';
const SPOTIFY_ID_PATTERN = /^[A-Za-z0-9]{22}$/;
const YOUTUBE_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
const TYPES = ['audio', 'video'];

// The embed lists a playlist's first 100 tracks and no more.
const EMBED_TRACK_LIMIT = 100;
const FETCH_TIMEOUT_MS = 20000;
const MAX_PAGE_BYTES = 8 * 1024 * 1024;
const SEARCH_RESULT_COUNT = 5;
// A search that fails this many times in a row is not going to start working for the rest of
// the run. YouTube refusing searches would otherwise cost one failure per track.
const MAX_SEARCH_FAILURES_IN_A_ROW = 3;
// A run waits for its downloads, but not for ever: a queue held up for half a day is left to
// the next run, which picks up whatever finished meanwhile.
const MAX_DOWNLOAD_WAIT_MS = 12 * 60 * 60 * 1000;

const NEXT_DATA_PATTERN = /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/;
const TRACK_COUNT_PATTERN = /<meta\s+name="music:song_count"\s+content="(\d+)"/;

const sync_creation_mutex = new Mutex();

// Swapped out by the tests, which have no network and no time to wait.
exports.http = axios;
exports.download_poll_interval_ms = 3000;

class SpotifyPlaylistError extends Error {}
exports.SpotifyPlaylistError = SpotifyPlaylistError;

/*************************************************
 * The playlist id in a link to a playlist: an
 * open.spotify.com link, with or without a market
 * (/intl-de/), an embed link, the older
 * /user/NAME/playlist/ form, or a spotify: URI.
 ************************************************/
exports.parsePlaylistId = (input) => {
    if (typeof input !== 'string') return null;
    const value = input.trim();
    const uri_match = value.match(/^spotify:(?:user:[^:\s]+:)?playlist:([A-Za-z0-9]{22})$/);
    if (uri_match) return uri_match[1];

    let url;
    try {
        url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    } catch {
        return null;
    }
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    if (!['open.spotify.com', 'play.spotify.com'].includes(url.hostname.toLowerCase())) return null;

    const segments = url.pathname.split('/').filter(Boolean);
    const playlist_index = segments.lastIndexOf('playlist');
    const id = playlist_index === -1 ? null : segments[playlist_index + 1];
    return id && SPOTIFY_ID_PATTERN.test(id) ? id : null;
}

// The id is checked to be 22 letters and digits before it gets here; encoding it as a path
// segment all the same means it can never reach anywhere but Spotify's playlist pages.
exports.playlistUrl = (spotify_id) => `https://open.spotify.com/playlist/${encodeURIComponent(spotify_id)}`;

function parseTrackId(uri) {
    const match = typeof uri === 'string' ? uri.match(/^spotify:track:([A-Za-z0-9]{22})$/) : null;
    return match ? match[1] : null;
}

function largestImage(images) {
    if (!Array.isArray(images)) return null;
    const usable = images.filter(image => image && typeof image.url === 'string' && /^https:\/\//.test(image.url));
    if (usable.length === 0) return null;
    const size = image => Number(image.maxWidth || image.width) || 0;
    return usable.reduce((largest, image) => size(image) > size(largest) ? image : largest).url;
}

/*************************************************
 * The playlist the embed player's page describes.
 * listed counts every entry, tracks only the songs:
 * an episode or a local file has nothing to look
 * for on YouTube, but still counts toward the
 * playlist's length when telling whether the whole
 * playlist was read.
 ************************************************/
exports.parseEmbedPage = (html, spotify_id) => {
    const match = typeof html === 'string' ? html.match(NEXT_DATA_PATTERN) : null;
    let next_data;
    try {
        next_data = match ? JSON.parse(match[1]) : null;
    } catch {
        next_data = null;
    }
    const page_props = next_data && next_data.props && next_data.props.pageProps;
    if (!page_props) throw new SpotifyPlaylistError('Spotify sent a page this version cannot read.');

    const entity = page_props.state && page_props.state.data && page_props.state.data.entity;
    if (!entity) {
        if (Number(page_props.status) === 404) {
            throw new SpotifyPlaylistError('Spotify has no public playlist at that link. A private playlist cannot be read.');
        }
        throw new SpotifyPlaylistError('Spotify sent a page this version cannot read.');
    }
    if (entity.type !== 'playlist' || entity.id !== spotify_id) {
        throw new SpotifyPlaylistError('Spotify sent a different playlist than the one asked for.');
    }

    const track_list = Array.isArray(entity.trackList) ? entity.trackList : [];
    const tracks = [];
    const seen = new Set();
    for (const item of track_list) {
        const id = parseTrackId(item && item.uri);
        const title = item && typeof item.title === 'string' ? item.title.trim() : '';
        // A track listed twice is synced once.
        if (!id || !title || seen.has(id)) continue;
        seen.add(id);
        const duration_ms = Number(item.duration);
        tracks.push({
            id,
            title,
            artist: typeof item.subtitle === 'string' ? item.subtitle.trim() : '',
            duration_ms: Number.isFinite(duration_ms) && duration_ms > 0 ? duration_ms : null
        });
    }

    const name = typeof entity.name === 'string' && entity.name.trim() ? entity.name.trim()
        : (typeof entity.title === 'string' && entity.title.trim() ? entity.title.trim() : spotify_id);
    return {
        id: spotify_id,
        url: exports.playlistUrl(spotify_id),
        name,
        owner: typeof entity.subtitle === 'string' && entity.subtitle.trim() ? entity.subtitle.trim() : null,
        cover_url: largestImage(entity.coverArt && entity.coverArt.sources) || largestImage(entity.visualIdentity && entity.visualIdentity.image),
        listed: track_list.length,
        tracks
    };
}

// How many tracks the playlist's own page says it has, or null when it does not say.
exports.parseTrackCount = (html) => {
    const match = typeof html === 'string' ? html.match(TRACK_COUNT_PATTERN) : null;
    return match ? Number(match[1]) : null;
}

async function getPage(url) {
    try {
        return await exports.http.get(url, {
            responseType: 'text',
            timeout: FETCH_TIMEOUT_MS,
            maxContentLength: MAX_PAGE_BYTES,
            validateStatus: () => true
        });
    } catch (err) {
        throw new SpotifyPlaylistError(`Could not reach Spotify: ${err && err.message ? err.message : err}`);
    }
}

/*************************************************
 * Reads a public playlist. complete says whether
 * every track was read: the playlist's page gives
 * its length, and without that, a list cut off at
 * the embed's limit may have more after it.
 ************************************************/
exports.fetchPlaylist = async (spotify_id) => {
    if (!SPOTIFY_ID_PATTERN.test(String(spotify_id))) throw new SpotifyPlaylistError('That is not a Spotify playlist link.');

    const embed = await getPage(`https://open.spotify.com/embed/playlist/${encodeURIComponent(spotify_id)}`);
    if (embed.status === 404) throw new SpotifyPlaylistError('Spotify has no public playlist at that link. A private playlist cannot be read.');
    if (embed.status >= 400) throw new SpotifyPlaylistError(`Spotify answered with HTTP ${embed.status}.`);
    const playlist = exports.parseEmbedPage(embed.data, spotify_id);

    let total = null;
    try {
        const page = await getPage(exports.playlistUrl(spotify_id));
        if (page.status < 400) total = exports.parseTrackCount(page.data);
    } catch (err) {
        logger.verbose(`Could not read how many tracks Spotify playlist ${spotify_id} has: ${err.message}`);
    }

    const complete = total !== null ? playlist.listed >= total : playlist.listed < EMBED_TRACK_LIMIT;
    return {...playlist, total, complete};
}

// The sync's records

exports.taskKeyFor = (sync_uid) => `${TASK_KEY_PREFIX}${sync_uid}`;

exports.syncUidFromTaskKey = (task_key) => {
    if (typeof task_key !== 'string' || !task_key.startsWith(TASK_KEY_PREFIX)) return null;
    const sync_uid = task_key.slice(TASK_KEY_PREFIX.length);
    return sync_uid || null;
}

exports.isValidType = (type) => TYPES.includes(type);

exports.getSync = async (sync_uid) => {
    if (typeof sync_uid !== 'string' || !sync_uid) return null;
    return await db_api.getRecord('spotify_playlists', {uid: sync_uid});
}

exports.getSyncs = async () => await db_api.getRecords('spotify_playlists');

// Every sync without its tracks, for the Tasks page, which asks again every few seconds.
const SUMMARY_FIELDS = ['uid', 'url', 'name', 'type', 'cover_url', 'playlist_id', 'user_uid'];
exports.getSyncSummaries = async () => await db_api.getRecords('spotify_playlists', null, false, null, null, SUMMARY_FIELDS);

function ownerFilter(user_uid) {
    return config_api.getConfigItem('ytdl_multi_user_mode') ? {user_uid: user_uid || null} : {};
}

exports.findSync = async (spotify_id, user_uid = null) => {
    const syncs = await db_api.getRecords('spotify_playlists', {spotify_id, ...ownerFilter(user_uid)});
    return syncs[0] || null;
}

/*************************************************
 * The sync of this playlist for this user, made if
 * there is none. Pasting a playlist already synced
 * finds the sync it has, switched to the type just
 * asked for. Two requests at once make one sync.
 ************************************************/
exports.createOrUpdateSync = async (playlist, type, user_uid = null) => {
    if (!exports.isValidType(type)) throw new SpotifyPlaylistError('A sync downloads audio or video.');
    return await sync_creation_mutex.runExclusive(async () => {
        const existing = await exports.findSync(playlist.id, user_uid);
        if (existing) {
            const update = {name: playlist.name, cover_url: playlist.cover_url || existing.cover_url || null, type};
            await db_api.updateRecord('spotify_playlists', {uid: existing.uid}, update);
            return {sync: {...existing, ...update}, created: false};
        }

        const sync = {
            uid: uuid(),
            spotify_id: playlist.id,
            url: exports.playlistUrl(playlist.id),
            name: playlist.name,
            cover_url: playlist.cover_url || null,
            user_uid: config_api.getConfigItem('ytdl_multi_user_mode') ? (user_uid || null) : null,
            type,
            playlist_id: null,
            tracks: [],
            last_scan: null,
            created: Date.now()
        };
        await db_api.insertRecordIntoTable('spotify_playlists', sync);
        return {sync, created: true};
    });
}

exports.setType = async (sync_uid, type) => {
    if (!exports.isValidType(type)) return false;
    const sync = await exports.getSync(sync_uid);
    if (!sync) return false;
    return await db_api.updateRecord('spotify_playlists', {uid: sync_uid}, {type});
}

// Stops syncing. The tracks and the library playlist stay where they are, the playlist now an
// ordinary one.
exports.removeSync = async (sync_uid) => {
    const sync = await exports.getSync(sync_uid);
    if (!sync) return false;
    await db_api.removeRecord('spotify_playlists', {uid: sync_uid});
    if (sync.playlist_id) {
        await db_api.removePropertyFromRecord('playlists', {id: sync.playlist_id}, {source_spotify_uid: true});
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

// Finding each track on YouTube

function firstArtist(artist = '') {
    return String(artist || '').split(', ')[0].trim();
}

/*************************************************
 * Where to look for a track. A song on YouTube
 * Music for audio: its songs are the recordings
 * themselves, with the artist's name and the
 * album's art. A plain YouTube search for video,
 * where the first result for "Artist - Title" is
 * nearly always the music video.
 ************************************************/
exports.searchTargetFor = (track, type) => {
    const artist = firstArtist(track.artist);
    if (type === 'audio') {
        const query = [artist, track.title].filter(Boolean).join(' ');
        return {target: `https://music.youtube.com/search?q=${encodeURIComponent(query)}#songs`, max_items: SEARCH_RESULT_COUNT};
    }
    const query = artist ? `${artist} - ${track.title}` : track.title;
    return {target: `ytsearch${SEARCH_RESULT_COUNT}:${query}`, max_items: null};
}

/*************************************************
 * The first result that could be the track. A
 * music video often runs longer than the song, so
 * a length only rules a result out when it could
 * not be the song at all: an hour-long loop, or a
 * short. YouTube Music's song results have no
 * length, and its first is taken.
 ************************************************/
exports.pickEntry = (entries, track) => {
    if (!Array.isArray(entries)) return null;
    const seconds = track && track.duration_ms ? track.duration_ms / 1000 : null;
    const fits = entry => {
        const duration = Number(entry.duration);
        if (!seconds || !Number.isFinite(duration) || duration <= 0) return true;
        return duration >= seconds / 2 && duration <= seconds * 2 + 60;
    };
    return entries.find(entry => entry && YOUTUBE_ID_PATTERN.test(String(entry.id)) && fits(entry)) || null;
}

exports.watchUrlFor = (video_id, type) => type === 'audio'
    ? `https://music.youtube.com/watch?v=${video_id}`
    : `https://www.youtube.com/watch?v=${video_id}`;

// The link to download for a track, null when the search found nothing that fits, or
// undefined when the search itself failed.
async function findSource(track, type) {
    const {target, max_items} = exports.searchTargetFor(track, type);
    const entries = await downloader_api.searchEntries(target, max_items);
    if (!entries) return undefined;
    const entry = exports.pickEntry(entries, track);
    return entry ? exports.watchUrlFor(entry.id, type) : null;
}

function displayTitle(track) {
    return track.artist ? `${track.artist} - ${track.title}` : track.title;
}

// Syncing

function needsFile(track) {
    return !track.file_uid && track.status !== 'queued';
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
 * or in another synced playlist, or by any other
 * library playlist, which someone made by hand.
 ************************************************/
async function isFileWantedElsewhere(file_uid, sync, kept_tracks) {
    if (kept_tracks.some(track => track.file_uid === file_uid)) return true;

    const user_filter = sync.user_uid ? {user_uid: sync.user_uid} : {};
    const other_syncs = (await db_api.getRecords('spotify_playlists', user_filter)).filter(other => other.uid !== sync.uid);
    if (other_syncs.some(other => Array.isArray(other.tracks) && other.tracks.some(track => track.file_uid === file_uid))) return true;

    const playlists = await db_api.getRecords('playlists', user_filter);
    return playlists.some(playlist => playlist.id !== sync.playlist_id && Array.isArray(playlist.uids) && playlist.uids.includes(file_uid));
}

async function removeTrack(track, sync, kept_tracks) {
    if (track.status === 'queued' && track.download_uid) {
        const download = await db_api.getRecord('download_queue', {uid: track.download_uid});
        if (download && !download.finished) {
            await downloader_api.cancelDownload(track.download_uid);
        } else {
            applyDownloadOutcome(track, download);
        }
    }
    if (!track.file_uid || !track.downloaded) return false;
    if (await isFileWantedElsewhere(track.file_uid, sync, kept_tracks)) return false;
    const deleted = await files_api.deleteFile(track.file_uid, false, sync.user_uid || null);
    if (!deleted) logger.warn(`Spotify sync '${sync.name}': could not delete the file of '${displayTitle(track)}', which left the playlist.`);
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
 * The library playlist, in Spotify's order, with
 * the tracks a partial scan could not see at the
 * end. Made once there is a file to put in it, and
 * made again if it was deleted. It is renamed only
 * when the Spotify playlist is, so a name given to
 * it in the library stays.
 ************************************************/
async function updateLibraryPlaylist(sync, tracks, renamed) {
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
    await db_api.updateRecord('playlists', {id: created.id}, {source_spotify_uid: sync.uid});
    return created.id;
}

/*************************************************
 * Lets go of each file that is gone from the
 * library, or of the other type since the sync
 * switched, so the track gets a new one. A track a
 * partial scan kept keeps a file of either type.
 ************************************************/
async function dropUnusableFiles(tracks, type, user_uid) {
    const files = await files_api.getVideosByUIDs(tracks.map(track => track.file_uid).filter(Boolean), user_uid);
    const file_by_uid = new Map(files.map(file => [file.uid, file]));
    for (const track of tracks) {
        if (!track.file_uid) continue;
        const file = file_by_uid.get(track.file_uid);
        if (!file || (track.listed && (file.isAudio ? 'audio' : 'video') !== type)) {
            Object.assign(track, {file_uid: null, file_type: null, downloaded: false, status: 'pending'});
        }
    }
}

async function stillSynced(sync_uid) {
    return !!(await exports.getSync(sync_uid));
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
 * 3. Each track without a file is looked for and
 *    queued. A file that went missing, or that is
 *    of the other type since the sync switched, is
 *    replaced; one of the other type stays in the
 *    library.
 * 4. It waits for its downloads, filling in the
 *    library playlist as they finish.
 ************************************************/
exports.runSync = async (sync_uid) => {
    const sync = await exports.getSync(sync_uid);
    if (!sync) throw new Error('This Spotify playlist is no longer synced.');
    const user_uid = sync.user_uid || null;
    if (config_api.getConfigItem('ytdl_multi_user_mode') && user_uid && !(await db_api.getRecord('users', {uid: user_uid}))) {
        throw new Error('The account this playlist was synced for no longer exists.');
    }
    const type = exports.isValidType(sync.type) ? sync.type : 'audio';
    const task_key = exports.taskKeyFor(sync_uid);
    await db_api.updateRecord('tasks', {key: task_key}, {result: null});

    const scan = await exports.fetchPlaylist(sync.spotify_id);
    const renamed = scan.name !== sync.name;
    sync.name = scan.name;

    // Merged with what the last run knew of each track.
    const known = new Map((Array.isArray(sync.tracks) ? sync.tracks : []).map(track => [track.id, track]));
    const listed_ids = new Set(scan.tracks.map(track => track.id));
    const listed = scan.tracks.map(track => ({
        status: 'pending',
        ...(known.get(track.id) || {}),
        id: track.id,
        title: track.title,
        artist: track.artist,
        duration_ms: track.duration_ms,
        listed: true
    }));
    const unlisted = [...known.values()].filter(track => !listed_ids.has(track.id));
    const can_remove = scan.complete && scan.tracks.length > 0;

    const result = {listed: scan.tracks.length, total: scan.total, complete: scan.complete, added: 0, removed: 0, deleted: 0, kept: 0};
    let tracks;
    if (can_remove) {
        for (const track of unlisted) {
            if (await removeTrack(track, sync, listed)) result.deleted++;
            result.removed++;
        }
        tracks = listed;
    } else {
        result.kept = unlisted.length;
        tracks = [...listed, ...unlisted.map(track => ({...track, listed: false}))];
    }

    const save = async (extra = {}) => {
        await db_api.updateRecord('spotify_playlists', {uid: sync_uid}, {tracks, ...extra});
    };
    const refreshPlaylist = async (is_renamed = false) => {
        const playlist_id = await updateLibraryPlaylist(sync, tracks, is_renamed);
        if (playlist_id !== sync.playlist_id) {
            sync.playlist_id = playlist_id;
            await db_api.updateRecord('spotify_playlists', {uid: sync_uid}, {playlist_id});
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
    let search_failures = 0;
    let search_stopped = false;
    for (const track of listed) {
        if (!needsFile(track)) continue;
        if (!(await stillSynced(sync_uid))) return result;

        let source_url = track.source_type === type ? track.source_url : null;
        if (!source_url) {
            const found = await findSource(track, type);
            if (found === undefined) {
                Object.assign(track, {status: 'failed', error: 'The YouTube search failed.'});
                if (++search_failures >= MAX_SEARCH_FAILURES_IN_A_ROW) {
                    search_stopped = true;
                    break;
                }
                continue;
            }
            search_failures = 0;
            if (!found) {
                Object.assign(track, {status: 'not_found', error: null});
                continue;
            }
            source_url = found;
            Object.assign(track, {source_url, source_type: type});
        }
        if (download_by_source.has(source_url)) {
            Object.assign(track, {status: 'queued', download_uid: download_by_source.get(source_url), error: null});
            continue;
        }

        const download = await downloader_api.createDownload(source_url, type,
            {skipDuplicates: true, spotifySyncUid: sync.uid, trackMetadata: {title: track.title, artist: track.artist}},
            user_uid, null, null, null, false, displayTitle(track));
        if (!download) {
            Object.assign(track, {status: 'failed', error: 'The download could not be queued.'});
            continue;
        }
        Object.assign(track, {status: 'queued', download_uid: download.uid, error: null});
        download_by_source.set(source_url, download.uid);
        await save();
    }
    await save();

    const started_waiting = Date.now();
    while (Date.now() - started_waiting < MAX_DOWNLOAD_WAIT_MS) {
        if (!(await stillSynced(sync_uid))) return result;
        const {changed, downloads} = await collectDownloadOutcomes(tracks);
        if (changed) {
            await save();
            await refreshPlaylist();
        }
        // A paused download is not waited for. The next run reads how it went.
        const waiting = tracks.filter(track => track.status === 'queued' && downloads.get(track.download_uid)
            && !downloads.get(track.download_uid).paused);
        if (waiting.length === 0) break;
        await utils.wait(exports.download_poll_interval_ms);
    }
    if (!(await stillSynced(sync_uid))) return result;
    // A file can have gone meanwhile; its track is counted as having none, and gets one next time.
    await dropUnusableFiles(tracks, type, user_uid);
    await save({last_synced: Date.now()});
    await refreshPlaylist();

    result.added = listed.filter(track => track.file_uid && !had_file.has(track.id)).length;
    result.tracks = listed.filter(track => track.file_uid).length;
    result.waiting = listed.filter(track => track.status === 'queued').length;
    result.not_found = listed.filter(track => track.status === 'not_found').length;
    result.failed = listed.filter(track => track.status === 'failed').length;
    await db_api.updateRecord('tasks', {key: task_key}, {result});

    logger.info(`Spotify sync '${sync.name}': ${result.tracks} of ${result.listed} tracks in the library, `
        + `${result.removed} removed, ${result.not_found} not found, ${result.failed} failed`
        + `${scan.complete ? '' : `; Spotify listed ${scan.listed}${scan.total ? ` of ${scan.total}` : ' and may have more'}, so nothing was removed`}.`);
    if (search_stopped) {
        throw new Error('YouTube searches kept failing, so the rest of the tracks wait for the next run. The server log says why.');
    }
    return result;
}

exports.TASK_KEY_PREFIX = TASK_KEY_PREFIX;
exports.EMBED_TRACK_LIMIT = EMBED_TRACK_LIMIT;
