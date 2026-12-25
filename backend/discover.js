const fs = require('fs-extra');
const path = require('path');

const config_api = require('./config');
const db_api = require('./db');
const files_api = require('./files');
const downloader_api = require('./downloader');
const youtubedl_api = require('./youtube-dl');
const logger = require('./logger');

/*************************************************
 * Finds YouTube videos to stream or download.
 *
 * Feeds, each read a page at a time:
 *
 *   popular     -- the YouTube Data API's chart of
 *                  most popular videos when a key
 *                  is set. Without one, YouTube's
 *                  global top music videos chart:
 *                  YouTube took its Trending page
 *                  down in 2025, so that chart is
 *                  the one ranking yt-dlp can still
 *                  read without a key.
 *   recommended -- the home feed of the account in
 *                  the server's cookies file, so
 *                  only offered when there is one.
 *   search      -- YouTube's own search page, which
 *                  lists channels among the videos.
 *                  The channels go first.
 *   channel     -- one channel's uploads.
 *   live        -- what is streaming now, the most
 *                  watched first, for the Live page,
 *                  which has a setting of its own.
 *                  yt-dlp finds nothing on YouTube's
 *                  own Live page, so this is a search
 *                  for nothing in particular, with
 *                  YouTube's Live filter, by views.
 *
 * Everything but the API goes through yt-dlp with
 * --flat-playlist, which reads the listing without
 * looking up each video. Pages are cached for a
 * while, so flipping between feeds is quick, and
 * marked with whether the asker's library already
 * has each video, which is never cached.
 ************************************************/

const PAGE_SIZE = 24;
// yt-dlp reads a listing from its start each time, so later pages get slower. Past this many
// videos the cursor stops.
const MAX_OFFSET = 480;
const CACHE_TTL_MS = 10 * 60 * 1000;
// Who is live, and how many are watching, goes out of date sooner.
const LIVE_CACHE_TTL_MS = 2 * 60 * 1000;
const CACHE_MAX_ENTRIES = 200;
const MAX_QUERY_LENGTH = 200;
const POPULAR_CHART_URL = 'https://www.youtube.com/playlist?list=PL4fGSI1pDJn5kI81J1fYWK5eZRl1zJ5kM';
const RECOMMENDED_URL = ':ytrec';
const LIVE_URL = 'https://www.youtube.com/results?search_query=+&sp=CAMSAkAB';
const YOUTUBE_API_VIDEOS_URL = 'https://www.googleapis.com/youtube/v3/videos';
const FEEDS = new Set(['popular', 'recommended', 'search', 'channel', 'live']);
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);

class DiscoverError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}
exports.DiscoverError = DiscoverError;

const cache = new Map();
const in_flight = new Map();

exports.isEnabled = () => !!config_api.getConfigItem('ytdl_discover_enabled');
exports.isLiveEnabled = () => !!config_api.getConfigItem('ytdl_discover_live');

function cookiesPath() {
    return path.join(__dirname, 'appdata', 'cookies.txt');
}

exports.hasCookies = () => fs.pathExists(cookiesPath());

function youtubeAPIKey() {
    if (!config_api.getConfigItem('ytdl_use_youtube_api')) return null;
    const key = config_api.getConfigItem('ytdl_youtube_api_key');
    return typeof key === 'string' && key.trim() ? key.trim() : null;
}

function region() {
    const value = config_api.getConfigItem('ytdl_discover_region');
    return typeof value === 'string' && /^[a-z]{2}$/i.test(value.trim()) ? value.trim().toUpperCase() : null;
}

exports.getOptions = async () => ({
    recommended: await exports.hasCookies(),
    popular_source: youtubeAPIKey() ? 'youtube_api' : 'chart'
});

/*************************************************
 * A channel's address, made into the address of
 * its uploads, or null. Only youtube.com channel
 * addresses: anything else would have yt-dlp read
 * a page nobody meant to browse.
 ************************************************/
function decodeSegment(segment) {
    if (typeof segment !== 'string') return '';
    try {
        return decodeURIComponent(segment);
    } catch {
        return '';
    }
}

function normalizeChannelURL(raw) {
    if (typeof raw !== 'string' || raw.length > 300) return null;
    let parsed;
    try {
        parsed = new URL(raw.trim().startsWith('//') ? `https:${raw.trim()}` : raw.trim());
    } catch {
        return null;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (!YOUTUBE_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    const segments = parsed.pathname.split('/').filter(Boolean);
    let channel_path = null;
    // A handle can be in any script, so it is checked for what would break the path instead.
    if (/^@[^/?#\s%]{1,100}$/u.test(decodeSegment(segments[0]))) {
        channel_path = segments[0];
    } else if (['channel', 'c', 'user'].includes(segments[0]) && /^[^/?#\s%]{1,100}$/u.test(decodeSegment(segments[1]))) {
        channel_path = `${segments[0]}/${segments[1]}`;
    }
    return channel_path ? `https://www.youtube.com/${channel_path}/videos` : null;
}
exports.normalizeChannelURL = normalizeChannelURL;

function normalizeQuery(raw) {
    if (typeof raw !== 'string') return null;
    const query = raw.trim().replace(/\s+/g, ' ');
    return query && query.length <= MAX_QUERY_LENGTH ? query : null;
}

function normalizeOffset(cursor) {
    if (cursor === null || cursor === undefined || cursor === '') return 0;
    const offset = Number(cursor);
    if (!Number.isInteger(offset) || offset < 0 || offset > MAX_OFFSET || offset % PAGE_SIZE !== 0) {
        throw new DiscoverError('That page does not exist.');
    }
    return offset;
}

function httpsURL(value) {
    if (typeof value !== 'string' || !value) return null;
    const url = value.startsWith('//') ? `https:${value}` : value;
    return /^https?:\/\//i.test(url) ? url : null;
}

// The smallest picture at least as wide as a card, rather than the largest yt-dlp lists.
function pickThumbnail(thumbnails, min_width = 320) {
    if (!Array.isArray(thumbnails)) return null;
    const usable = thumbnails.filter(thumbnail => thumbnail && httpsURL(thumbnail.url));
    if (usable.length === 0) return null;
    const sized = usable.filter(thumbnail => Number(thumbnail.width) >= min_width)
        .sort((a, b) => Number(a.width) - Number(b.width));
    return httpsURL((sized[0] || usable[usable.length - 1]).url);
}
exports.pickThumbnail = pickThumbnail;

function finiteOrNull(value) {
    const number = Number(value);
    return value !== null && value !== undefined && Number.isFinite(number) ? number : null;
}

function isoDate(entry) {
    if (typeof entry['upload_date'] === 'string' && /^\d{8}$/.test(entry['upload_date'])) {
        const date = entry['upload_date'];
        return `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`;
    }
    const timestamp = finiteOrNull(entry['timestamp'] ?? entry['release_timestamp']);
    return timestamp ? new Date(timestamp * 1000).toISOString().slice(0, 10) : null;
}

const VIDEO_ID = /^[\w-]{11}$/;
const CHANNEL_ID = /^UC[\w-]{22}$/;

/*************************************************
 * One flat-playlist entry as a card, or null for
 * anything that is neither a video nor a channel,
 * such as a playlist in the search results.
 ************************************************/
function toItem(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const url = typeof entry['url'] === 'string' ? entry['url'] : '';
    const id = typeof entry['id'] === 'string' ? entry['id'] : '';
    const is_channel = entry['ie_key'] === 'YoutubeTab' && CHANNEL_ID.test(id) && /\/(channel|@)/.test(url);
    if (is_channel) {
        return {
            kind: 'channel',
            id,
            url: `https://www.youtube.com/channel/${id}`,
            title: entry['title'] || entry['channel'] || id,
            uploader: entry['channel'] || entry['title'] || null,
            channel_url: `https://www.youtube.com/channel/${id}`,
            thumbnail: pickThumbnail(entry['thumbnails'], 88),
            follower_count: finiteOrNull(entry['channel_follower_count']),
            duration: null, view_count: null, viewer_count: null, upload_date: null, live: false
        };
    }
    if (!VIDEO_ID.test(id) || (entry['ie_key'] && entry['ie_key'] !== 'Youtube')) return null;
    const channel_id = typeof entry['channel_id'] === 'string' && CHANNEL_ID.test(entry['channel_id']) ? entry['channel_id'] : null;
    const live = entry['live_status'] === 'is_live';
    return {
        kind: 'video',
        id,
        url: `https://www.youtube.com/watch?v=${id}`,
        title: entry['title'] || id,
        uploader: entry['channel'] || entry['uploader'] || null,
        channel_url: channel_id ? `https://www.youtube.com/channel/${channel_id}` : (httpsURL(entry['channel_url'] || entry['uploader_url']) || null),
        thumbnail: pickThumbnail(entry['thumbnails']) || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
        follower_count: null,
        duration: finiteOrNull(entry['duration']),
        view_count: finiteOrNull(entry['view_count']),
        viewer_count: live ? finiteOrNull(entry['concurrent_view_count']) : null,
        upload_date: isoDate(entry),
        live
    };
}
exports.toItem = toItem;

// Seams for tests: neither yt-dlp nor the network is wanted there.
exports.runYtDlp = async (url, args) => {
    const run = await youtubedl_api.runYoutubeDL(url, args, null, 'yt-dlp');
    if (!run || !run.callback) return {parsed_output: null, err: new Error('yt-dlp did not start')};
    return run.callback;
};
exports.fetchJSON = async url => {
    const response = await fetch(url, {headers: {Accept: 'application/json'}});
    const body = await response.json().catch(() => null);
    return {status: response.status, body};
};

async function readListing(url, offset) {
    let args = ['--flat-playlist', '--dump-single-json', '--playlist-items', `${offset + 1}:${offset + PAGE_SIZE}`];
    if (await exports.hasCookies()) args.push('--cookies', path.join('appdata', 'cookies.txt'));
    args = downloader_api.appendYtDlpImpersonationArgs(args, 'yt-dlp');
    const {parsed_output, err} = await exports.runYtDlp(url, args);
    const root = Array.isArray(parsed_output) ? parsed_output.find(item => item && Array.isArray(item['entries'])) : null;
    if (!root) {
        logger.error(`Discover could not read ${url.startsWith(':') ? url : new URL(url).pathname}: ${downloader_api.formatDownloaderError(err)}`);
        throw new DiscoverError('YouTube did not answer. Try again in a moment.', 502);
    }
    return root;
}

function nextOffset(offset, entry_count) {
    const next = offset + PAGE_SIZE;
    return entry_count >= PAGE_SIZE && next <= MAX_OFFSET ? String(next) : null;
}

async function listingPage(url, offset) {
    const root = await readListing(url, offset);
    const entries = root['entries'];
    return {items: entries.map(toItem).filter(Boolean), next_cursor: nextOffset(offset, entries.length), root};
}

// ISO 8601 durations as the Data API writes them: PT1H2M3S, P1DT2H.
function parseISODuration(value) {
    const match = typeof value === 'string' && value.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
    if (!match) return null;
    const [, days, hours, minutes, seconds] = match.map(part => Number(part) || 0);
    return days * 86400 + hours * 3600 + minutes * 60 + seconds;
}
exports.parseISODuration = parseISODuration;

function apiItem(item) {
    const snippet = item && item['snippet'];
    if (!snippet || !VIDEO_ID.test(item['id'] || '')) return null;
    const thumbnails = snippet['thumbnails'] || {};
    const thumbnail = ['medium', 'high', 'standard', 'default'].map(size => thumbnails[size]?.url).find(httpsURL);
    const channel_id = CHANNEL_ID.test(snippet['channelId'] || '') ? snippet['channelId'] : null;
    return {
        kind: 'video',
        id: item['id'],
        url: `https://www.youtube.com/watch?v=${item['id']}`,
        title: snippet['title'] || item['id'],
        uploader: snippet['channelTitle'] || null,
        channel_url: channel_id ? `https://www.youtube.com/channel/${channel_id}` : null,
        thumbnail: thumbnail || `https://i.ytimg.com/vi/${item['id']}/hqdefault.jpg`,
        follower_count: null,
        duration: parseISODuration(item['contentDetails']?.['duration']),
        view_count: finiteOrNull(item['statistics']?.['viewCount']),
        viewer_count: null,
        upload_date: typeof snippet['publishedAt'] === 'string' ? snippet['publishedAt'].slice(0, 10) : null,
        live: snippet['liveBroadcastContent'] === 'live'
    };
}

/*************************************************
 * The API pages with tokens of its own, which are
 * passed through as the cursor. A refused key or
 * a spent quota falls back to the chart, and says
 * so, rather than leaving Popular empty.
 ************************************************/
async function popularFromAPI(key, cursor) {
    const params = new URLSearchParams({part: 'snippet,contentDetails,statistics', chart: 'mostPopular', maxResults: String(PAGE_SIZE), key});
    const code = region();
    if (code) params.set('regionCode', code);
    if (cursor) {
        if (typeof cursor !== 'string' || !/^[\w-]{1,100}$/.test(cursor)) throw new DiscoverError('That page does not exist.');
        params.set('pageToken', cursor);
    }
    let response;
    try {
        response = await exports.fetchJSON(`${YOUTUBE_API_VIDEOS_URL}?${params}`);
    } catch (err) {
        response = {status: 0, body: null, error: err};
    }
    if (response.status !== 200 || !Array.isArray(response.body?.items)) {
        // The key is in the request, so only the API's own message is logged.
        const reason = response.body?.error?.message || response.error?.message || `status ${response.status}`;
        logger.warn(`Discover: the YouTube Data API refused the most popular chart (${reason}). Showing the music chart instead.`);
        return null;
    }
    return {
        items: response.body.items.map(apiItem).filter(Boolean),
        next_cursor: typeof response.body.nextPageToken === 'string' ? response.body.nextPageToken : null,
        source: 'youtube_api'
    };
}

// Channels a search finds go first, then the videos. Only the first page has any: the ones a
// later page turns up are dropped, rather than appearing halfway down the grid.
function channelsFirst(items, offset) {
    const channels = items.filter(item => item.kind === 'channel');
    const videos = items.filter(item => item.kind !== 'channel');
    return offset === 0 ? [...channels, ...videos] : videos;
}

// The feed is one of FEEDS: validate() turns down any other before it gets here.
async function fetchPage({feed, query, channel_url, cursor}) {
    switch (feed) {
        case 'popular': {
            const key = youtubeAPIKey();
            if (key && (!cursor || !/^\d+$/.test(cursor))) {
                const page = await popularFromAPI(key, cursor);
                if (page) return page;
                if (cursor) throw new DiscoverError('The YouTube API stopped answering. Start Popular again.', 502);
            }
            const offset = normalizeOffset(cursor);
            const {items, next_cursor} = await listingPage(POPULAR_CHART_URL, offset);
            return {items, next_cursor, source: 'chart'};
        }
        case 'recommended': {
            if (!await exports.hasCookies()) {
                throw new DiscoverError('Recommended needs a cookies file on the server.', 409);
            }
            const {items, next_cursor} = await listingPage(RECOMMENDED_URL, normalizeOffset(cursor));
            return {items, next_cursor, source: 'yt-dlp'};
        }
        case 'search': {
            const offset = normalizeOffset(cursor);
            const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
            const {items, next_cursor} = await listingPage(url, offset);
            return {items: channelsFirst(items, offset), next_cursor, source: 'yt-dlp'};
        }
        case 'live': {
            const {items, next_cursor} = await listingPage(LIVE_URL, normalizeOffset(cursor));
            return {items: items.filter(item => item.live), next_cursor, source: 'yt-dlp'};
        }
        case 'channel': {
            const offset = normalizeOffset(cursor);
            const {items, next_cursor, root} = await listingPage(channel_url, offset);
            const channel_id = typeof root['channel_id'] === 'string' && CHANNEL_ID.test(root['channel_id']) ? root['channel_id'] : null;
            const channel = {
                title: root['channel'] || root['uploader'] || (typeof root['title'] === 'string' ? root['title'].replace(/ - Videos$/, '') : null),
                url: channel_id ? `https://www.youtube.com/channel/${channel_id}` : channel_url.replace(/\/videos$/, ''),
                follower_count: finiteOrNull(root['channel_follower_count']),
                // The square ones are the avatar; the wide ones are the banner.
                thumbnail: pickThumbnail((root['thumbnails'] || []).filter(thumbnail => thumbnail
                    && ((Number(thumbnail.width) > 0 && thumbnail.width === thumbnail.height) || /avatar/i.test(String(thumbnail.id)))), 88)
            };
            // A channel's own listing leaves its name off each video.
            return {
                items: items.filter(item => item.kind === 'video')
                    .map(item => ({...item, uploader: item.uploader || channel.title, channel_url: item.channel_url || channel.url})),
                next_cursor,
                source: 'yt-dlp',
                channel
            };
        }
    }
}

function cacheKey(request) {
    return JSON.stringify([request.feed, (request.query || '').toLowerCase(), request.channel_url || '', request.cursor || '',
        request.feed === 'popular' ? [youtubeAPIKey() ? 'api' : 'chart', region()] : null]);
}

async function cachedPage(request) {
    const key = cacheKey(request);
    const now = Date.now();
    const hit = cache.get(key);
    const ttl = request.feed === 'live' ? LIVE_CACHE_TTL_MS : CACHE_TTL_MS;
    if (hit && now - hit.at < ttl) return hit.page;
    // Two people, or two quick clicks, asking for the same page share one yt-dlp.
    if (in_flight.has(key)) return in_flight.get(key);

    const pending = fetchPage(request).then(page => {
        cache.set(key, {at: Date.now(), page});
        while (cache.size > CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value);
        return page;
    }).finally(() => in_flight.delete(key));
    in_flight.set(key, pending);
    return pending;
}

/*************************************************
 * The YouTube ids already in the library: the
 * caller's own in multi-user mode, everything in
 * single-user mode, as the library page shows. A
 * clip of a video is not the video.
 ************************************************/
async function libraryVideoIds(user_uid) {
    const filter = config_api.getConfigItem('ytdl_multi_user_mode') ? {user_uid: user_uid} : null;
    const files = await db_api.getRecords('files', filter, false, null, null, ['source_id', 'source_extractor', 'url', 'clip']);
    const ids = new Set();
    for (const file of files || []) {
        if (files_api.isClipFile(file)) continue;
        if (file.source_extractor === 'youtube' && typeof file.source_id === 'string') {
            ids.add(file.source_id);
            continue;
        }
        const source = files_api.extractSourceMetadataFromUrl(file.url);
        if (source && source.source_extractor === 'youtube') ids.add(source.source_id);
    }
    return ids;
}

function validate(body) {
    const feed = typeof body.feed === 'string' ? body.feed : '';
    if (!FEEDS.has(feed)) throw new DiscoverError('Unknown feed.');
    const cursor = body.cursor === null || body.cursor === undefined ? null : String(body.cursor);
    if (cursor !== null && cursor.length > 100) throw new DiscoverError('That page does not exist.');
    const request = {feed, cursor};
    if (feed === 'search') {
        request.query = normalizeQuery(body.query);
        if (!request.query) throw new DiscoverError(`Search for 1 to ${MAX_QUERY_LENGTH} characters.`);
    }
    if (feed === 'channel') {
        request.channel_url = normalizeChannelURL(body.channel);
        if (!request.channel_url) throw new DiscoverError('That is not a YouTube channel.');
    }
    return request;
}

exports.discover = async (body = {}, user_uid = null) => {
    const request = validate(body || {});
    const page = await cachedPage(request);
    const in_library = await libraryVideoIds(user_uid);
    return {
        feed: request.feed,
        source: page.source,
        items: page.items.map(item => ({...item, in_library: item.kind === 'video' && in_library.has(item.id)})),
        next_cursor: page.next_cursor,
        ...(page.channel ? {channel: page.channel} : {})
    };
};

exports.clearCache = () => {
    cache.clear();
    in_flight.clear();
};

exports.PAGE_SIZE = PAGE_SIZE;
exports.POPULAR_CHART_URL = POPULAR_CHART_URL;
exports.LIVE_URL = LIVE_URL;
exports.LIVE_CACHE_TTL_MS = LIVE_CACHE_TTL_MS;
