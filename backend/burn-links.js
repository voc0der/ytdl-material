/*************************************************
 * Links that work once: /s/burn/<slug>.
 *
 * A share link is another name for the player, so
 * whoever opens it needs the whole app, and a login
 * page or a reverse proxy in front of the app stops
 * them. These are for sending to somebody outside
 * all of that. Everything one needs is under
 * /s/burn/, so a proxy can let that path through by
 * itself, and nothing under it reads a session or
 * calls the app's API: it is two small pages with no
 * script, and the media.
 *
 * Asking for the link does not use it up. Chat apps
 * fetch every link they show, for its preview, and
 * would burn it before anybody had read it. It is
 * used up by pressing Play, which posts a form.
 *
 * The slug is a stored record's, and pressing Play
 * erases it, so a used link finds nothing, as one
 * that never existed does. The record goes on as
 * the view of the browser that pressed Play, known
 * by a cookie it was given with the page, so that
 * it can seek, and reload, until the view expires.
 ************************************************/
const crypto = require('node:crypto');
const { Mutex } = require('async-mutex');
const mime = require('mime-types');
const { v4: uuid } = require('uuid');

const config_api = require('./config');
const db_api = require('./db');
const files_api = require('./files');
const logger = require('./logger');
const share_links = require('./share-links');
const utils = require('./utils');
const { renderAskPage, renderPlayerPage, renderMessagePage, CONTENT_SECURITY_POLICY } = require('./burn-pages');

const TABLE = 'burn_links';
exports.TABLE = TABLE;

// 131 bits. Unlike a share link's id, knowing this one is all it takes.
const SLUG_LENGTH = 22;
// The only addresses there are under /s/burn: a link, and its media.
const PATH_PATTERN = new RegExp(`^/(media/)?([A-Za-z0-9]{${SLUG_LENGTH}})$`);

const VIEWER_COOKIE = 'burn_viewer';
const VIEWER_COOKIE_PATTERN = new RegExp(`(?:^|;\\s*)${VIEWER_COOKIE}=([A-Za-z0-9_-]{43})(?:;|$)`);
const VIEWER_COOKIE_SECONDS = 24 * 60 * 60;

// How much longer than the video runs its viewer has to watch it, for pausing and going back.
const VIEW_MARGIN_MS = 6 * 60 * 60 * 1000;

exports.isEnabled = () => config_api.getConfigItem('ytdl_allow_burn_links') === true;

// Where a link is, from the root of the server.
exports.linkPath = (slug) => `s/burn/${slug}`;

/*************************************************
 * POST /api/createBurnLink. A new link each time,
 * so that each person it is sent to can open it.
 *
 * It does not turn on sharing. That would leave the
 * file open through its ordinary link after this
 * one had burned.
 ************************************************/
exports.create = async (req, res) => {
    if (!exports.isEnabled()) {
        res.status(403).send({success: false, error: 'Burn links are turned off in the settings.'});
        return;
    }

    const {uid, is_playlist, start, end, expires} = req.body || {};
    // An id has to be a string: the database reads an object such as {"$ne": null} as an operator.
    if (typeof uid !== 'string' || !uid || !share_links.isExpiry(expires)) {
        res.sendStatus(400);
        return;
    }

    const filter_obj = is_playlist ? {id: uid} : {uid: uid};
    if (config_api.getConfigItem('ytdl_multi_user_mode')) filter_obj.user_uid = req.user.uid;
    const record = await db_api.getRecord(is_playlist ? 'playlists' : 'files', filter_obj);
    if (!record) {
        res.sendStatus(404);
        return;
    }

    const start_time = is_playlist ? null : share_links.parseStartTime(`${start}`);
    const link = {
        uid: uuid(),
        slug: share_links.generateShareId(SLUG_LENGTH),
        viewer: null,
        user_uid: record.user_uid ?? null,
        file_uid: is_playlist ? null : uid,
        playlist_id: is_playlist ? uid : null,
        start: start_time,
        end: is_playlist ? null : share_links.parseEndTime(`${end}`, start_time),
        created: Date.now(),
        expires: share_links.limitExpiry(expires)
    };
    if (!await db_api.insertRecordIntoTable(TABLE, link)) {
        res.status(500).send({success: false, error: 'The link could not be saved.'});
        return;
    }
    res.set('Cache-Control', 'no-store');
    res.send({success: true, link_path: exports.linkPath(link.slug), expires: link.expires});
}

function readViewer(req) {
    const match = VIEWER_COOKIE_PATTERN.exec(req.headers.cookie || '');
    return match ? match[1] : null;
}

/*************************************************
 * A random number, which says nothing about who has
 * it and is worth nothing until it presses Play.
 *
 * No Path, on purpose. The browser then uses the
 * folder of the page, which is /s/burn as it sees
 * it: a proxy may serve the app under a path that
 * is not in the request here.
 ************************************************/
function giveViewer(req, res, viewer, seconds) {
    res.append('Set-Cookie', `${VIEWER_COOKIE}=${viewer}; Max-Age=${seconds}; HttpOnly; SameSite=Lax${req.secure ? '; Secure' : ''}`);
}

// What a view is found by. It takes the link and the cookie both, and is all that is kept of
// either, so neither can be read back out of the database.
function viewKey(slug, viewer) {
    return crypto.createHash('sha256').update(`${slug}:${viewer}`).digest('hex');
}

async function findView(req, slug) {
    const viewer = readViewer(req);
    if (!viewer) return null;
    const view = await db_api.getRecord(TABLE, {viewer: viewKey(slug, viewer)});
    return view && !share_links.hasExpired(view.expires) ? view : null;
}

function isPlayable(file) {
    return !!file && utils.isServableMediaFile(file.path, file.user_uid);
}

/*************************************************
 * The files a link opens, each with its position,
 * which is what the pages name it by. A file link
 * has the one. A playlist's are read as they are
 * now, and keep their place when another is gone.
 ************************************************/
async function findItems(link) {
    if (link.file_uid) {
        const file = await files_api.getVideo(link.file_uid, link.user_uid);
        return file ? [{position: 0, file}] : [];
    }
    const uids = await findPlaylistUids(link);
    const file_by_uid = new Map((await files_api.getVideosByUIDs(uids, link.user_uid)).map(file => [file.uid, file]));
    return uids.map((uid, position) => ({position, file: file_by_uid.get(uid)})).filter(item => item.file);
}

async function findPlaylistUids(link) {
    const playlist = await files_api.getPlaylist(link.playlist_id, link.user_uid);
    return playlist && Array.isArray(playlist.uids) ? playlist.uids : [];
}

// One file, without reading the rest of a playlist: the player asks for each part of it.
async function findFile(link, position) {
    const uid = link.file_uid || (await findPlaylistUids(link))[position];
    return uid ? await files_api.getVideo(uid, link.user_uid) : null;
}

function readPosition(req) {
    return typeof req.query.item === 'string' && /^\d{1,6}$/.test(req.query.item) ? Number(req.query.item) : 0;
}

// A link nobody has used yet, that has something to play. One whose file is gone is not used
// up for nothing.
async function findUnusedLink(slug) {
    const link = await db_api.getRecord(TABLE, {slug: slug});
    if (!link || share_links.hasExpired(link.expires)) return null;
    const items = await findItems(link);
    return items.some(item => isPlayable(item.file)) ? {link, items} : null;
}

// One at a time, so two people pressing Play together cannot both find the link there.
const burning = new Mutex();

async function burn(slug, viewer) {
    const found = await findUnusedLink(slug);
    if (!found) return null;
    const seconds = found.items.reduce((total, {file}) => total + Math.max(0, Number(file.duration) || 0), 0);
    const view = {slug: null, viewer: viewKey(slug, viewer), expires: Date.now() + VIEW_MARGIN_MS + seconds * 1000};
    if (!await db_api.updateRecord(TABLE, {uid: found.link.uid}, view)) return null;
    logger.verbose(`Burn link ${found.link.uid} was opened, and no longer works.`);
    return view;
}

/*************************************************
 * Everything under /s/burn, which a proxy may leave
 * open to anybody. It is closed: there is nothing
 * here but what a link that still works has, so one
 * is looked for first, and without it, or should
 * anything fail on the way, the request is refused.
 *
 * It answers every request itself and passes none
 * on, so no other route, parser or error page of
 * the app can. app.js has it ahead of all of them.
 ************************************************/
exports.handler = async (req, res) => {
    let answered = false;
    try {
        answered = await answer(req, res);
    } catch (err) {
        logger.error(err);
    }
    if (!answered) exports.refuse(req, res);
}

/*************************************************
 * The one way of refusing, whatever the reason: no
 * such link, a used one, a wrong method, too many
 * requests. An empty 404, the same each time, so it
 * does not say which. The connection is closed, and
 * what was still being sent is not read.
 ************************************************/
exports.refuse = (req, res) => {
    if (res.headersSent) {
        res.destroy();
        return;
    }
    for (const name of res.getHeaderNames()) res.removeHeader(name);
    res.writeHead(404, {'Cache-Control': 'no-store', 'Content-Length': 0, 'Connection': 'close'});
    res.end();
}

// Each of these says whether it answered, and has sent nothing if it did not.
async function answer(req, res) {
    const [, media, slug] = PATH_PATTERN.exec(req.path) || [];
    if (!slug || !exports.isEnabled()) return false;

    if (req.method === 'POST') return !media && await play(req, res, slug);
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;

    const view = await findView(req, slug);
    if (media) return !!view && await sendMedia(req, res, view);
    return view ? await sendPlayer(req, res, slug, view) : await sendAskPage(req, res, slug);
}

function sendPage(res, html, status = 200) {
    res.set({
        'Content-Security-Policy': CONTENT_SECURITY_POLICY,
        'Cache-Control': 'no-store',
        // The address is the credential, so it goes nowhere.
        'Referrer-Policy': 'no-referrer',
        'X-Robots-Tag': 'noindex, nofollow',
        'X-Frame-Options': 'DENY'
    });
    res.status(status).type('html').send(html);
    return true;
}

// GET /s/burn/<slug>, for a link nobody has used: the page that asks them to press Play.
async function sendAskPage(req, res, slug) {
    if (!await findUnusedLink(slug)) return false;
    giveViewer(req, res, readViewer(req) || crypto.randomBytes(32).toString('base64url'), VIEWER_COOKIE_SECONDS);
    // Nothing about what it opens, which a chat app would show in its preview.
    return sendPage(res, renderAskPage());
}

// GET /s/burn/<slug>, for the browser that pressed Play.
async function sendPlayer(req, res, slug, view) {
    const items = await findItems(view);
    const position = readPosition(req);
    const index = Math.max(0, items.findIndex(item => item.position === position));
    if (!items[index]) return false;
    return sendPage(res, renderPlayerPage({slug, items, index, start: view.start, end: view.end}));
}

/*************************************************
 * POST /s/burn/<slug>, which is pressing Play.
 *
 * A browser that did not send back its cookie could
 * not be told apart from any other once the link
 * was gone, so it is told, and the link is kept.
 ************************************************/
async function play(req, res, slug) {
    const viewer = readViewer(req);
    if (!viewer) {
        return !!await findUnusedLink(slug) && sendPage(res, renderMessagePage('This browser is blocking cookies',
            'The video needs one to know it was you who pressed Play. The link has not been used: allow cookies for this site and open it again.'), 400);
    }

    // The view first: Play pressed twice asks twice, and the second time the link is gone.
    const view = await burning.runExclusive(async () => await findView(req, slug) || await burn(slug, viewer));
    if (!view) return false;

    giveViewer(req, res, viewer, Math.ceil((view.expires - Date.now()) / 1000));
    res.set('Cache-Control', 'no-store');
    res.redirect(303, `./${slug}`);
    return true;
}

// GET /s/burn/media/<slug>[?item=<position>], for the browser that pressed Play and nobody else.
async function sendMedia(req, res, view) {
    const file = await findFile(view, readPosition(req));
    if (!isPlayable(file)) return false;

    res.set({
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'private, no-store',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Referrer-Policy': 'no-referrer',
        'X-Robots-Tag': 'noindex, nofollow'
    });
    // Only ever media: this path may be open to everybody, and a file is named by whoever
    // downloaded it.
    const mimetype = mime.lookup(file.path) || '';
    utils.sendMediaFile(req, res, file.path,
        /^(video|audio)\//.test(mimetype) ? mimetype : (file.isAudio ? 'audio/mpeg' : 'video/mp4'), file.uid);
    return true;
}
