const downloader_api = require('./downloader');
const playlist_sync = require('./playlist-sync');

/*************************************************
 * YouTube playlists kept in step with a library
 * playlist.
 *
 * yt-dlp lists the playlist, and each video is
 * queued as an ordinary download, as audio or as
 * video. playlist-sync.js runs the sync itself, as
 * it does for Spotify.
 *
 * yt-dlp asks YouTube to show a playlist's
 * unavailable videos too, so a video made private
 * or deleted is still listed, titled
 * "[Private video]" or "[Deleted video]". It is
 * not one that left the playlist: its file stays,
 * and nothing is downloaded for it. The playlist's
 * header says how many videos it has, so a list
 * read only in part removes nothing.
 ************************************************/

const TASK_KEY_PREFIX = 'youtube_playlist_';
// Playlist ids are letters, digits, - and _, from WL and LL up to the 34 of a PL playlist.
const PLAYLIST_ID_PATTERN = /^[A-Za-z0-9_-]{2,64}$/;
const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_HOSTS = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'];
const UNAVAILABLE_TITLE_PATTERN = /^\[(Private|Deleted|Unavailable) video\]$/;
// Playlists only YouTube Music makes: its curated ones, and an album's.
const YOUTUBE_MUSIC_ID_PREFIXES = ['RDCLAK', 'OLAK5uy_'];

// Swapped out by the tests, which have no time to wait.
exports.download_poll_interval_ms = 3000;

class YouTubePlaylistError extends Error {}
exports.YouTubePlaylistError = YouTubePlaylistError;

/*************************************************
 * A Mix is made for whoever opens it, and is
 * different each time, so a sync would download a
 * new set and delete the last one every day.
 * YouTube Music's own curated playlists also start
 * with RD, but with RDCLAK, and stay put.
 ************************************************/
exports.isMix = (playlist_id) => typeof playlist_id === 'string' && playlist_id.startsWith('RD') && !playlist_id.startsWith('RDCLAK');

/*************************************************
 * The playlist id in a YouTube or YouTube Music
 * link with a list= parameter, whether it opens
 * the playlist or a video in it. Null for any
 * other link.
 ************************************************/
function parseYouTubeLink(input) {
    if (typeof input !== 'string') return null;
    const value = input.trim();
    let url;
    try {
        url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    } catch {
        return null;
    }
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    return YOUTUBE_HOSTS.includes(url.hostname.toLowerCase()) ? url : null;
}

exports.parsePlaylistId = (input) => {
    const url = parseYouTubeLink(input);
    const id = url ? url.searchParams.get('list') : null;
    return id && PLAYLIST_ID_PATTERN.test(id) ? id : null;
}

/*************************************************
 * Whether a playlist synced from this link is a
 * YouTube Music one: the link is to
 * music.youtube.com, or the playlist is one only
 * YouTube Music makes, wherever the link is to.
 * Retrieve comments can leave these out.
 ************************************************/
exports.isYouTubeMusic = (link, playlist_id) => {
    if (typeof playlist_id === 'string' && YOUTUBE_MUSIC_ID_PREFIXES.some(prefix => playlist_id.startsWith(prefix))) return true;
    const url = parseYouTubeLink(link);
    return !!url && url.hostname.toLowerCase() === 'music.youtube.com';
}

// The id is checked against PLAYLIST_ID_PATTERN before it gets here; it is encoded all the same.
exports.playlistUrl = (playlist_id) => `https://www.youtube.com/playlist?list=${encodeURIComponent(playlist_id)}`;

exports.watchUrlFor = (video_id) => `https://www.youtube.com/watch?v=${encodeURIComponent(video_id)}`;

/*************************************************
 * The largest of a playlist's thumbnails that
 * YouTube itself sent. yt-dlp adds a maxresdefault
 * link of its own, unsigned, which YouTube does not
 * always have: for a YouTube Music playlist such as
 * RDCLAK5uy_..., it answers 404 with a grey 120x90
 * placeholder. The links YouTube sent are signed
 * (sqp=), so one of those is taken when there is.
 ************************************************/
function largestThumbnail(thumbnails) {
    if (!Array.isArray(thumbnails)) return null;
    const usable = thumbnails.filter(thumbnail => thumbnail && typeof thumbnail.url === 'string' && /^https:\/\//.test(thumbnail.url));
    if (usable.length === 0) return null;
    const signed = usable.filter(thumbnail => /[?&]sqp=/.test(thumbnail.url));
    const candidates = signed.length > 0 ? signed : usable;
    const size = thumbnail => (Number(thumbnail.width) || 0) * (Number(thumbnail.height) || 0);
    // yt-dlp lists them smallest first, and sizes are not always given.
    return candidates.reduce((largest, thumbnail) => size(thumbnail) >= size(largest) ? thumbnail : largest).url;
}

function text(value) {
    return typeof value === 'string' ? value.trim() : '';
}

/*************************************************
 * The playlist yt-dlp's flat listing describes.
 * listed counts every entry, tracks the videos: an
 * entry that is not a video, such as a short or a
 * channel in a mixed list, is left out but still
 * counts toward telling whether the whole list was
 * read.
 ************************************************/
exports.parseListing = (listing, playlist_id) => {
    if (!listing || !Array.isArray(listing.entries)) throw new YouTubePlaylistError('yt-dlp sent a list this version cannot read.');
    if (listing.id && listing.id !== playlist_id) throw new YouTubePlaylistError('YouTube sent a different playlist than the one asked for.');

    const tracks = [];
    const seen = new Set();
    for (const entry of listing.entries) {
        const id = entry && typeof entry.id === 'string' ? entry.id : null;
        // A video listed twice is synced once.
        if (!id || !VIDEO_ID_PATTERN.test(id) || seen.has(id)) continue;
        if (entry.ie_key && entry.ie_key !== 'Youtube') continue;
        seen.add(id);
        const title = text(entry.title) || id;
        const duration = Number(entry.duration);
        const track = {
            id,
            title,
            artist: text(entry.channel) || text(entry.uploader),
            duration_ms: Number.isFinite(duration) && duration > 0 ? Math.round(duration * 1000) : null
        };
        if (UNAVAILABLE_TITLE_PATTERN.test(title) && !track.duration_ms && !track.artist) track.unavailable = true;
        tracks.push(track);
    }

    const total = Number.isInteger(listing.playlist_count) && listing.playlist_count >= 0 ? listing.playlist_count : null;
    const listed = listing.entries.length;
    const first_available = tracks.find(track => !track.unavailable);
    return {
        id: playlist_id,
        url: exports.playlistUrl(playlist_id),
        name: text(listing.title) || playlist_id,
        owner: text(listing.channel) || text(listing.uploader) || null,
        cover_url: largestThumbnail(listing.thumbnails)
            || (first_available ? `https://i.ytimg.com/vi/${first_available.id}/hqdefault.jpg` : null),
        listed,
        tracks,
        total,
        // Without a count from YouTube there is no telling a whole list from a cut-off one.
        complete: total !== null && listed >= total
    };
}

/*************************************************
 * Reads a playlist with yt-dlp, using the server's
 * cookies file when there is one, so Watch later
 * and Liked videos can be read for that account.
 ************************************************/
exports.fetchPlaylist = async (playlist_id) => {
    if (!PLAYLIST_ID_PATTERN.test(String(playlist_id))) throw new YouTubePlaylistError('That is not a YouTube playlist link.');
    if (exports.isMix(playlist_id)) {
        throw new YouTubePlaylistError('A Mix is different every time it is opened, so it cannot be synced. Download it once instead.');
    }
    const {playlist, error} = await downloader_api.readFlatPlaylist(exports.playlistUrl(playlist_id));
    if (!playlist) throw new YouTubePlaylistError(`yt-dlp could not read the playlist: ${error}`);
    return exports.parseListing(playlist, playlist_id);
}

async function findSource(track) {
    return VIDEO_ID_PATTERN.test(String(track.id)) ? exports.watchUrlFor(track.id) : null;
}

const SOURCE = playlist_sync.registerSource({
    key: 'youtube',
    label: 'YouTube',
    table: 'youtube_playlists',
    id_field: 'youtube_id',
    task_key_prefix: TASK_KEY_PREFIX,
    playlist_marker: 'source_youtube_uid',
    item_noun: 'videos',
    lists_unavailable: true,
    Error: YouTubePlaylistError,
    playlistUrl: (playlist_id) => exports.playlistUrl(playlist_id),
    fetchPlaylist: (playlist_id) => exports.fetchPlaylist(playlist_id),
    findSource,
    // The link it was last synced from decides, so syncing it again from another link can change it.
    syncFields: (playlist, link) => ({youtube_music: exports.isYouTubeMusic(link, playlist.id)}),
    // A video is downloaded as YouTube has it, with yt-dlp's own metadata.
    downloadOptions: () => ({}),
    displayTitle: (track) => track.title,
    pollInterval: () => exports.download_poll_interval_ms
});
exports.SOURCE = SOURCE;

exports.taskKeyFor = (sync_uid) => playlist_sync.taskKeyFor(SOURCE, sync_uid);
exports.syncUidFromTaskKey = (task_key) => playlist_sync.syncUidFromTaskKey(SOURCE, task_key);
exports.isValidType = playlist_sync.isValidType;
exports.getSync = (sync_uid) => playlist_sync.getSync(SOURCE, sync_uid);
exports.getSyncs = () => playlist_sync.getSyncs(SOURCE);
exports.getSyncSummaries = () => playlist_sync.getSyncSummaries(SOURCE);
exports.findSync = (playlist_id, user_uid = null) => playlist_sync.findSync(SOURCE, playlist_id, user_uid);
exports.createOrUpdateSync = (playlist, type, user_uid = null, link = null) => playlist_sync.createOrUpdateSync(SOURCE, playlist, type, user_uid, link);
exports.setType = (sync_uid, type) => playlist_sync.setType(SOURCE, sync_uid, type);
exports.removeSync = (sync_uid) => playlist_sync.removeSync(SOURCE, sync_uid);
exports.describeSync = playlist_sync.describeSync;
exports.runSync = (sync_uid) => playlist_sync.runSync(SOURCE, sync_uid);

exports.TASK_KEY_PREFIX = TASK_KEY_PREFIX;
