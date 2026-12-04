const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable } = require('stream');

const downloader_api = require('./downloader');
const logger = require('./logger');

/*************************************************
 * Plays a link without downloading it.
 *
 * yt-dlp works out what to fetch and the server
 * passes the bytes through, rather than handing
 * the browser the source's own URL: YouTube ties
 * those to the address and headers that asked for
 * them, which are the server's, not the viewer's.
 *
 * A source that is one file the browser can play
 * is passed through as it is, Range requests and
 * all, so it seeks like a file in the library.
 * Anything else -- separate video and audio, which
 * is how YouTube serves everything above 360p, or
 * HLS -- goes through ffmpeg, which copies the
 * streams into a fragmented MP4 as they arrive.
 * That has no index a browser could seek by, so a
 * seek past what has arrived asks for the stream
 * again from the new position (?start=seconds).
 *
 * Nothing is written to disk, and a stream is
 * tied to the account that asked for it.
 ************************************************/

// A YouTube media link stops working about six hours after it is issued.
const SESSION_TTL_MS = 4 * 60 * 60 * 1000;
const MAX_SESSIONS_PER_OWNER = 16;
// A seek in a remuxed stream starts a new ffmpeg before the browser lets go of the old one,
// so each viewer gets a few; past that the oldest is stopped.
const MAX_REMUXES_PER_OWNER = 3;
const MAX_REMUXES_TOTAL = 16;
// How long a stream waits for the source to release its media (see waitUntilAvailable). Past
// this it is refused instead: a proxy in front of the server would cut the request off anyway.
const MAX_AVAILABILITY_WAIT_MS = 60 * 1000;
const DEFAULT_MAX_HEIGHT = 1080;
const MIN_HEIGHT = 144;
const MAX_HEIGHT = 4320;
const MAX_URL_LENGTH = 2048;

// What a browser plays from a plain file, by the extension yt-dlp gives it.
const DIRECT_CONTAINERS = {
    mp4: 'mp4',
    m4v: 'mp4',
    m4a: 'mp4',
    mov: 'mp4',
    webm: 'webm',
    mp3: 'mpeg',
    ogg: 'ogg',
    oga: 'ogg'
};
const DIRECT_PROTOCOLS = new Set(['http', 'https']);
// ffmpeg reads what these say and nothing else. An HLS playlist can name its segments with any
// protocol ffmpeg knows, file: and concat: among them, and the playlist comes from the source.
const REMUX_PROTOCOLS = 'http,https,tls,tcp,crypto,httpproxy';
// Containers that carry AAC with an ADTS header on every frame. An HLS playlist's segments are
// usually MPEG-TS too, whatever extension yt-dlp gives the format.
const ADTS_EXTENSIONS = new Set(['aac', 'ts', 'm2ts', 'mts']);
// Not passed on to the source: they describe the connection to this server, not to it.
const DROPPED_SOURCE_HEADERS = new Set(['host', 'range', 'content-length', 'connection', 'transfer-encoding', 'keep-alive', 'cookie']);

class StreamError extends Error {
    constructor(message, status = 422) {
        super(message);
        this.status = status;
    }
}
exports.StreamError = StreamError;

const sessions = new Map();
const remuxes = new Set();

function normalizeType(type) {
    return type === 'audio' ? 'audio' : 'video';
}

function normalizeMaxHeight(value) {
    const height = parseInt(value, 10);
    if (!Number.isFinite(height)) return DEFAULT_MAX_HEIGHT;
    return Math.min(Math.max(height, MIN_HEIGHT), MAX_HEIGHT);
}
exports.normalizeMaxHeight = normalizeMaxHeight;

/*************************************************
 * The link to stream, or null. Only http(s): the
 * URL slot also takes yt-dlp's own searches and
 * extractor prefixes, none of which is a link
 * somebody pasted.
 ************************************************/
function normalizeStreamURL(raw) {
    if (typeof raw !== 'string') return null;
    const url = raw.trim();
    if (!url || url.length > MAX_URL_LENGTH) return null;
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
}
exports.normalizeStreamURL = normalizeStreamURL;

/*************************************************
 * The yt-dlp arguments that pick what to play.
 *
 * H.264 and AAC first, because every browser plays
 * them and ffmpeg can copy them into MP4 without
 * re-encoding. The height is a ceiling: yt-dlp
 * takes the tallest format at or under it.
 ************************************************/
function buildResolveArgs({type = 'video', max_height = DEFAULT_MAX_HEIGHT} = {}) {
    const args = normalizeType(type) === 'audio'
        ? ['-f', 'ba/b', '-S', 'acodec:aac']
        : ['-f', 'bv*+ba/b', '-S', `res:${normalizeMaxHeight(max_height)},vcodec:h264,acodec:aac`];
    args.push('--no-playlist');
    return downloader_api.appendYtDlpImpersonationArgs(args, 'yt-dlp');
}
exports.buildResolveArgs = buildResolveArgs;

function isHttpURL(value) {
    if (typeof value !== 'string') return false;
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
        return false;
    }
}

// The formats yt-dlp picked: one for each part when video and audio come apart, or else the
// entry itself, which then carries the format's fields.
function formatParts(info) {
    return Array.isArray(info['requested_formats']) && info['requested_formats'].length > 0
        ? info['requested_formats']
        : [info];
}

function sourceHeaders(headers) {
    const result = {};
    if (!headers || typeof headers !== 'object') return result;
    for (const [name, value] of Object.entries(headers)) {
        if (typeof value !== 'string' || DROPPED_SOURCE_HEADERS.has(name.toLowerCase())) continue;
        // Each becomes a line of an ffmpeg -headers string, where a line break starts another.
        if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) continue;
        result[name] = value;
    }
    return result;
}

/*************************************************
 * Whether a part's audio can be AAC with an ADTS
 * header on every frame, which is how AAC comes
 * in MPEG-TS: every HLS format YouTube has, for
 * one. MP4 does not take those headers, and
 * ffmpeg's MP4 muxer cannot drop them by itself
 * here (see buildRemuxArgs).
 *
 * The filter that drops them refuses any codec
 * but AAC, so a codec yt-dlp does not know counts
 * only where AAC would come with the headers.
 ************************************************/
function mayCarryADTS(part, protocol, ext) {
    const acodec = typeof part['acodec'] === 'string' ? part['acodec'].toLowerCase() : '';
    if (acodec === 'none') return false;
    const aac = acodec.startsWith('mp4a') || acodec.startsWith('aac');
    const unknown = !acodec || acodec === 'unknown';
    return (aac || unknown) && (protocol.startsWith('m3u8') || ADTS_EXTENSIONS.has(ext));
}

/*************************************************
 * What yt-dlp chose, and how it will be served:
 *
 * direct -- one file in a container the browser
 *           plays, fetched with the browser's own
 *           Range requests.
 * remux  -- everything else, through ffmpeg.
 *
 * Throws a StreamError when there is nothing that
 * can be played.
 ************************************************/
function describeSource(info) {
    if (!info || typeof info !== 'object') throw new StreamError('yt-dlp found nothing to play at that link.');
    const inputs = formatParts(info).map(part => {
        const protocol = typeof part['protocol'] === 'string' ? part['protocol'] : '';
        const ext = typeof part['ext'] === 'string' ? part['ext'].toLowerCase() : '';
        return {
            url: part['url'],
            headers: sourceHeaders(part['http_headers'] || info['http_headers']),
            protocol,
            ext,
            // yt-dlp says 'none' for a stream it knows is absent, and leaves it out when it does not know.
            has_video: part['vcodec'] !== 'none',
            has_audio: part['acodec'] !== 'none',
            adts_audio: mayCarryADTS(part, protocol, ext)
        };
    });
    if (inputs.some(input => !isHttpURL(input.url))) {
        throw new StreamError('This link cannot be streamed: its media is not served over HTTP.');
    }

    const has_video = inputs.some(input => input.has_video);
    const is_live = !!info['is_live'];
    const only = inputs.length === 1 ? inputs[0] : null;
    const container = only ? DIRECT_CONTAINERS[only.ext] : null;
    const direct = !!only && !is_live && DIRECT_PROTOCOLS.has(only.protocol) && !!container;
    return {
        mode: direct ? 'direct' : 'remux',
        mime: `${has_video ? 'video' : 'audio'}/${direct ? container : 'mp4'}`,
        has_video,
        is_live,
        inputs
    };
}
exports.describeSource = describeSource;

function formatHeaders(headers) {
    return Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('');
}

/*************************************************
 * ffmpeg's arguments for a remuxed stream starting
 * `start` seconds in.
 *
 * -ss before each input seeks that input over HTTP
 * rather than reading up to the position. With the
 * streams copied, video starts on the key frame at
 * or before it, so the picture can begin up to one
 * key frame interval early; audio stays in sync.
 *
 * The MP4 has an empty index (moov) first and the
 * media after it in fragments. ffmpeg turns off
 * its automatic bitstream filters for that, so
 * AAC with ADTS headers needs aac_adtstoasc asked
 * for, or the muxer refuses the first frame and
 * the stream ends a moment in. delay_moov holds
 * the index back until the first fragment, by
 * which time the filter has found the AAC config
 * the index has to carry for a browser to decode
 * the audio.
 ************************************************/
function buildRemuxArgs(source, start = 0) {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
    for (const input of source.inputs) {
        args.push('-protocol_whitelist', REMUX_PROTOCOLS);
        if (start > 0) args.push('-ss', String(start));
        const headers = formatHeaders(input.headers);
        if (headers) args.push('-headers', headers);
        args.push('-i', input.url);
    }
    source.inputs.forEach((input, index) => {
        if (input.has_video) args.push('-map', `${index}:v:0?`);
        if (input.has_audio) args.push('-map', `${index}:a:0?`);
    });
    // The filter applies to every audio stream and refuses one that is not AAC, so it is asked
    // for only when all of them can need it.
    const audio = source.inputs.filter(input => input.has_audio);
    if (audio.length > 0 && audio.every(input => input.adts_audio)) args.push('-bsf:a', 'aac_adtstoasc');
    // Fragments the browser can play as they arrive, with no index at the end to wait for. A held
    // back index would also get an edit list, with which Firefox gives the stream no duration and
    // nothing buffered; the player needs what is buffered to seek without asking again.
    args.push('-c', 'copy', '-f', 'mp4', '-use_editlist', '0', '-movflags', 'frag_keyframe+delay_moov+default_base_moof');
    // Audio is all key frames, so without a length every packet would be a fragment of its own.
    if (!source.has_video) args.push('-frag_duration', '1000000');
    args.push('pipe:1');
    return args;
}
exports.buildRemuxArgs = buildRemuxArgs;

function publicView(session) {
    return {
        id: session.id,
        title: session.title,
        uploader: session.uploader,
        thumbnail: session.thumbnail,
        duration: session.duration,
        webpage_url: session.webpage_url,
        is_live: session.source.is_live,
        mode: session.source.mode,
        type: session.source.has_video ? 'video' : 'audio'
    };
}
exports.publicView = publicView;

function pruneSessions(now = Date.now()) {
    for (const [id, session] of sessions) {
        if (now - session.created >= SESSION_TTL_MS) sessions.delete(id);
    }
}

function forgetOldestSessions(owner) {
    const owned = [...sessions.values()].filter(session => session.owner === owner)
        .sort((a, b) => a.created - b.created);
    while (owned.length >= MAX_SESSIONS_PER_OWNER) sessions.delete(owned.shift().id);
}

function asString(value) {
    return typeof value === 'string' && value ? value : null;
}

// When every part of what yt-dlp picked can be fetched, in ms since the epoch; 0 if it never said.
function availableAt(info) {
    const times = formatParts(info).map(part => Number(part['available_at'])).filter(Number.isFinite);
    return times.length > 0 ? Math.max(...times) * 1000 : 0;
}

/*************************************************
 * YouTube refuses a video's media (403) until the
 * ads before it would have played, or could have
 * been skipped. yt-dlp gives that time as each
 * format's available_at and sleeps until then
 * before a download. A stream has to wait too:
 * ffmpeg started sooner fails to open the media,
 * and the player gets an empty response, or only
 * the MP4's header, which plays as a video that
 * ends at 0:00.
 ************************************************/
async function waitUntilAvailable(info) {
    const wait = availableAt(info) - Date.now();
    if (wait <= 0) return;
    if (wait > MAX_AVAILABILITY_WAIT_MS) {
        throw new StreamError(`The site holds this video back for another ${Math.ceil(wait / 1000)} seconds. Download it instead.`, 503);
    }
    await exports.delay(wait);
}

/*************************************************
 * Looks the link up and keeps what is needed to
 * serve it. Resolves to what the player shows, or
 * rejects with a StreamError.
 ************************************************/
exports.create = async (url, {type = 'video', max_height = DEFAULT_MAX_HEIGHT} = {}, owner = null) => {
    const stream_url = normalizeStreamURL(url);
    if (!stream_url) throw new StreamError('Give one http or https link to stream.', 400);

    const info = await downloader_api.getVideoInfoByURL(stream_url, buildResolveArgs({type, max_height}), null, {forceYtDlp: true});
    if (!Array.isArray(info) || info.length === 0) throw new StreamError('yt-dlp found nothing to play at that link.');
    if (info.length > 1) throw new StreamError('That link is a playlist. Stream one of its videos instead.');
    const entry = info[0];
    const source = describeSource(entry);
    await waitUntilAvailable(entry);

    const now = Date.now();
    pruneSessions(now);
    forgetOldestSessions(owner);
    const duration = Number(entry['duration']);
    const session = {
        id: crypto.randomBytes(16).toString('hex'),
        owner: owner,
        created: now,
        title: asString(entry['title']) || asString(entry['fulltitle']) || stream_url,
        uploader: asString(entry['uploader']) || asString(entry['channel']),
        thumbnail: isHttpURL(entry['thumbnail']) ? entry['thumbnail'] : null,
        duration: Number.isFinite(duration) && duration > 0 && !source.is_live ? duration : null,
        webpage_url: isHttpURL(entry['webpage_url']) ? entry['webpage_url'] : stream_url,
        source
    };
    sessions.set(session.id, session);
    return publicView(session);
};

// Another account's stream is answered the same as one that does not exist.
function getSession(id, owner) {
    const session = typeof id === 'string' ? sessions.get(id) : null;
    if (!session || session.owner !== owner) return null;
    return session;
}
exports.getSession = getSession;

function parseStart(raw, session) {
    if (session.source.mode !== 'remux' || session.source.is_live || !session.duration) return 0;
    const start = parseFloat(raw);
    if (!Number.isFinite(start) || start <= 0) return 0;
    // A position at the very end would leave ffmpeg nothing to send.
    return Math.min(Math.round(start * 1000) / 1000, Math.max(session.duration - 1, 0));
}

function sendError(res, status, message) {
    if (res.headersSent) {
        res.end();
        return;
    }
    res.status(status).type('text/plain').send(message);
}

async function serveDirect(req, res, session) {
    const input = session.source.inputs[0];
    const headers = {...input.headers};
    if (typeof req.headers.range === 'string') headers['Range'] = req.headers.range;

    const controller = new AbortController();
    res.on('close', () => controller.abort());
    let upstream;
    try {
        upstream = await exports.fetchSource(input.url, {
            method: req.method === 'HEAD' ? 'HEAD' : 'GET',
            headers,
            redirect: 'follow',
            signal: controller.signal
        });
    } catch (err) {
        if (controller.signal.aborted) return;
        logger.warn(`Stream ${session.id}: could not reach the source: ${err.message}`);
        sendError(res, 502, 'Could not reach the source.');
        return;
    }

    if (upstream.status === 416) {
        const range = upstream.headers.get('content-range');
        res.writeHead(416, range ? {'Content-Range': range} : {});
        res.end();
        controller.abort();
        return;
    }
    if (upstream.status !== 200 && upstream.status !== 206) {
        controller.abort();
        logger.warn(`Stream ${session.id}: the source answered ${upstream.status}.`);
        // 403 and 410 are how an expired YouTube link answers.
        sendError(res, 502, upstream.status === 403 || upstream.status === 410
            ? 'The source refused the stream. Open it again.'
            : 'The source could not send the stream.');
        return;
    }

    const head = {
        'Content-Type': session.source.mime,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store, no-transform'
    };
    const length = upstream.headers.get('content-length');
    const range = upstream.headers.get('content-range');
    if (length) head['Content-Length'] = length;
    if (range) head['Content-Range'] = range;
    res.writeHead(upstream.status, head);
    if (req.method === 'HEAD' || !upstream.body) {
        res.end();
        controller.abort();
        return;
    }

    const body = Readable.fromWeb(upstream.body);
    body.on('error', err => {
        if (!controller.signal.aborted) logger.warn(`Stream ${session.id}: the source stopped sending: ${err.message}`);
        res.destroy();
    });
    body.pipe(res);
}

function stopRemux(remux) {
    if (!remuxes.delete(remux)) return;
    if (remux.child.exitCode === null && remux.child.signalCode === null) {
        remux.stopped = true;
        remux.child.kill('SIGKILL');
    }
}

function makeRoomForRemux(owner) {
    const own = [...remuxes].filter(remux => remux.owner === owner).sort((a, b) => a.started - b.started);
    while (own.length >= MAX_REMUXES_PER_OWNER) stopRemux(own.shift());
    return remuxes.size < MAX_REMUXES_TOTAL;
}

/*************************************************
 * What the log says about an ffmpeg that failed:
 * the first line it wrote, which is usually the
 * cause, and the last, which is how it ended. The
 * last alone can mislead: a refused AAC frame
 * ends as "Error writing trailer: Operation not
 * permitted". The source's links are in ffmpeg's
 * arguments, and can be in its errors too, so
 * nothing else goes to the log, and nothing that
 * looks like a URL.
 ************************************************/
function describeFailure(head, tail, code, signal) {
    const first = head.split('\n').map(line => line.trim()).find(Boolean);
    const last = tail.split('\n').map(line => line.trim()).filter(Boolean).pop();
    if (!first || !last) return `exit code ${code}${signal ? ` (${signal})` : ''}`;
    return (first === last ? first : `${first} (then: ${last})`).replace(/https?:\/\/\S+/g, '<url>');
}

function serveRemux(req, res, session, start) {
    if (!makeRoomForRemux(session.owner)) {
        res.set('Retry-After', '10');
        sendError(res, 503, 'Too many streams are playing on this server. Try again shortly.');
        return;
    }

    res.writeHead(200, {
        'Content-Type': session.source.mime,
        // Nothing here can be fetched from the middle: a seek asks again with ?start.
        'Accept-Ranges': 'none',
        'Cache-Control': 'no-store, no-transform'
    });
    if (req.method === 'HEAD') {
        res.end();
        return;
    }

    let child;
    try {
        child = exports.spawnFfmpeg(buildRemuxArgs(session.source, start));
    } catch (err) {
        logger.error(`Stream ${session.id}: could not start ffmpeg: ${err.message}`);
        res.end();
        return;
    }
    const remux = {child, owner: session.owner, started: Date.now()};
    remuxes.add(remux);

    let stderr_head = '';
    let stderr = '';
    child.stderr.on('data', chunk => {
        if (stderr_head.length < 2000) stderr_head = (stderr_head + chunk.toString()).slice(0, 2000);
        stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.on('error', err => {
        logger.error(`Stream ${session.id}: ffmpeg failed: ${err.message}`);
        remuxes.delete(remux);
        res.end();
    });
    child.on('close', (code, signal) => {
        // Stopped here, or by the viewer leaving, rather than failing. ffmpeg ending its output
        // ends the response first, so whether the response is over says nothing either way.
        const stopped = remux.stopped || (res.destroyed && !res.writableFinished);
        remuxes.delete(remux);
        if (code !== 0 && !stopped) {
            logger.warn(`Stream ${session.id}: ffmpeg stopped: ${describeFailure(stderr_head, stderr, code, signal)}`);
        }
        res.end();
    });
    child.stdout.pipe(res);
    // A response that finished had everything ffmpeg sent, so ffmpeg is done; one that closed
    // before that lost its viewer.
    res.on('close', () => {
        if (res.writableFinished) remuxes.delete(remux);
        else stopRemux(remux);
    });
}

exports.serve = async (req, res) => {
    const owner = req.user ? req.user.uid : null;
    const session = getSession(req.params.id, owner);
    if (!session) {
        sendError(res, 404, 'Stream not found. Open it again.');
        return;
    }
    if (Date.now() - session.created >= SESSION_TTL_MS) {
        sessions.delete(session.id);
        sendError(res, 410, 'The stream has expired. Open it again.');
        return;
    }

    if (session.source.mode === 'direct') {
        await serveDirect(req, res, session);
    } else {
        serveRemux(req, res, session, parseStart(req.query.start, session));
    }
};

// Seams for tests: neither the network, ffmpeg, nor a real wait is wanted there.
exports.fetchSource = (url, options) => fetch(url, options);
exports.spawnFfmpeg = args => spawn(process.env.FFMPEG_PATH || 'ffmpeg', args, {stdio: ['ignore', 'pipe', 'pipe']});
exports.delay = ms => new Promise(resolve => setTimeout(resolve, ms));

exports.stopAll = () => {
    for (const remux of [...remuxes]) stopRemux(remux);
    sessions.clear();
};

exports.SESSION_TTL_MS = SESSION_TTL_MS;
exports.MAX_REMUXES_PER_OWNER = MAX_REMUXES_PER_OWNER;
exports.MAX_SESSIONS_PER_OWNER = MAX_SESSIONS_PER_OWNER;
exports.MAX_AVAILABILITY_WAIT_MS = MAX_AVAILABILITY_WAIT_MS;
exports.DEFAULT_MAX_HEIGHT = DEFAULT_MAX_HEIGHT;
exports._sessions = sessions;
exports._remuxes = remuxes;
