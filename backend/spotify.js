const axios = require('axios');

const downloader_api = require('./downloader');
const logger = require('./logger');
const playlist_sync = require('./playlist-sync');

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
 * playlist-sync.js runs the sync itself.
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

// The embed lists a playlist's first 100 tracks and no more.
const EMBED_TRACK_LIMIT = 100;
const FETCH_TIMEOUT_MS = 20000;
const MAX_PAGE_BYTES = 8 * 1024 * 1024;
const SEARCH_RESULT_COUNT = 5;

const NEXT_DATA_PATTERN = /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/;
const TRACK_COUNT_PATTERN = /<meta\s+name="music:song_count"\s+content="(\d+)"/;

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
// undefined when the search itself failed. A result whose link is in passed_over, a video
// that could not be downloaded for this track before, is left for the next one.
async function findSource(track, type, passed_over = []) {
    const {target, max_items} = exports.searchTargetFor(track, type);
    const entries = await downloader_api.searchEntries(target, max_items);
    if (!entries) return undefined;
    // Either kind of link: the sync may have switched between audio and video since.
    const skipped = new Set(passed_over);
    const candidates = entries.filter(entry => entry
        && !skipped.has(exports.watchUrlFor(entry.id, 'audio')) && !skipped.has(exports.watchUrlFor(entry.id, 'video')));
    const entry = exports.pickEntry(candidates, track);
    return entry ? exports.watchUrlFor(entry.id, type) : null;
}

function displayTitle(track) {
    return track.artist ? `${track.artist} - ${track.title}` : track.title;
}

// The sync itself, which playlist-sync.js runs the same way for every source.

/*************************************************
 * Read through this module's exports, so a test
 * that stands in for fetchPlaylist or shortens the
 * wait between looks at the queue reaches the run.
 ************************************************/
const SOURCE = playlist_sync.registerSource({
    key: 'spotify',
    label: 'Spotify',
    table: 'spotify_playlists',
    id_field: 'spotify_id',
    task_key_prefix: TASK_KEY_PREFIX,
    playlist_marker: 'source_spotify_uid',
    item_noun: 'tracks',
    // A search has other results, so a video found for a track that cannot be downloaded is
    // passed over for the next one.
    rematches: true,
    Error: SpotifyPlaylistError,
    playlistUrl: (spotify_id) => exports.playlistUrl(spotify_id),
    fetchPlaylist: (spotify_id) => exports.fetchPlaylist(spotify_id),
    findSource,
    // A track is tagged as Spotify lists it, and marked as the sync's for Retrieve comments.
    downloadOptions: (sync, track) => ({spotifySyncUid: sync.uid, trackMetadata: {title: track.title, artist: track.artist}}),
    displayTitle,
    pollInterval: () => exports.download_poll_interval_ms
});
exports.SOURCE = SOURCE;

exports.taskKeyFor = (sync_uid) => playlist_sync.taskKeyFor(SOURCE, sync_uid);
exports.syncUidFromTaskKey = (task_key) => playlist_sync.syncUidFromTaskKey(SOURCE, task_key);
exports.isValidType = playlist_sync.isValidType;
exports.getSync = (sync_uid) => playlist_sync.getSync(SOURCE, sync_uid);
exports.getSyncs = () => playlist_sync.getSyncs(SOURCE);
exports.getSyncSummaries = () => playlist_sync.getSyncSummaries(SOURCE);
exports.findSync = (spotify_id, user_uid = null) => playlist_sync.findSync(SOURCE, spotify_id, user_uid);
exports.createOrUpdateSync = (playlist, type, user_uid = null) => playlist_sync.createOrUpdateSync(SOURCE, playlist, type, user_uid);
exports.setType = (sync_uid, type) => playlist_sync.setType(SOURCE, sync_uid, type);
exports.removeSync = (sync_uid) => playlist_sync.removeSync(SOURCE, sync_uid);
exports.describeSync = playlist_sync.describeSync;
exports.runSync = (sync_uid) => playlist_sync.runSync(SOURCE, sync_uid);

exports.TASK_KEY_PREFIX = TASK_KEY_PREFIX;
exports.EMBED_TRACK_LIMIT = EMBED_TRACK_LIMIT;
