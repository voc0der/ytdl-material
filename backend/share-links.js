/*************************************************
 * Short links to a file or playlist: /s/<id>, which
 * redirects to the player.
 *
 * A player link names a file by its uid and, for a
 * share in multi-user mode, the owner by theirs: two
 * UUIDs. A short link names the record by an id of
 * its own, which says nothing about either.
 *
 * It is only another name for the player link, never
 * a way past it. The page it leads to asks the server
 * for the file the same way, so whoever could not
 * open the long link cannot open the short one.
 ************************************************/
const crypto = require('node:crypto');
const config_api = require('./config');
const db_api = require('./db');
const logger = require('./logger');
const { libraryOwnerUid } = require('./authentication/library-sharing');

// Letters and digits only. Some chat apps end a link at a trailing - or _, which an id drawn
// from base64url would end in now and then.
const SHARE_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
// 65 bits: too many to guess, and too many for two records ever to draw the same id, so
// nothing checks whether one has.
const SHARE_ID_LENGTH = 11;
const SHARE_ID_PATTERN = new RegExp(`^[A-Za-z0-9]{${SHARE_ID_LENGTH}}$`);
// The table, and the field that names a record in it.
const SHARE_TABLES = [['files', 'uid'], ['playlists', 'id']];
const DAY_MS = 24 * 60 * 60 * 1000;
// A hundred years. Far enough on, a time is no longer one a Date can hold.
const MAX_EXPIRY_DAYS = 36500;

exports.generateShareId = (length = SHARE_ID_LENGTH) => {
    let share_id = '';
    for (let i = 0; i < length; i++) share_id += SHARE_ID_ALPHABET[crypto.randomInt(SHARE_ID_ALPHABET.length)];
    return share_id;
}

// Where a link is, from the root of the server.
exports.linkPath = (share_id) => `s/${share_id}`;

exports.isShareId = (value) => typeof value === 'string' && SHARE_ID_PATTERN.test(value);

/*************************************************
 * Whether a file or playlist is shared now. A
 * share may have a date it ends on, and past it
 * there is no share, whether or not the task that
 * clears expired ones has run since. Anything that
 * lets somebody in on a share asks this, never
 * sharingEnabled on its own.
 ************************************************/
exports.isShared = (record) => !!(record && record.sharingEnabled) && !exports.hasExpired(record.share_expires);

exports.hasExpired = (expires) => Number.isFinite(expires) && expires <= Date.now();

// The latest a link made now may last until, or null when Settings puts no limit on links.
exports.latestExpiry = () => {
    const days = Number(config_api.getConfigItem('ytdl_share_expiry_days'));
    return days > 0 ? Date.now() + Math.min(days, MAX_EXPIRY_DAYS) * DAY_MS : null;
}

// What a request may ask for: a time still to come, or none.
exports.isExpiry = (value) => value === undefined || value === null
    || (Number.isFinite(value) && value > Date.now() && value <= Date.now() + MAX_EXPIRY_DAYS * DAY_MS);

// When a link ends: when it was asked to, but never later than the limit in Settings.
exports.limitExpiry = (expires = null) => {
    const latest = exports.latestExpiry();
    if (latest === null) return expires;
    return Number.isFinite(expires) ? Math.min(expires, latest) : latest;
}

// An authenticated player's alias lookup. The route checks the requested library before
// this runs; a short id never grants access to another owner's private records.
exports.resolvePlayerLink = async (req, res) => {
    if (!exports.isShareId(req.params.share_id)) return res.sendStatus(404);
    const filter = {share_id: req.params.share_id};
    if (config_api.getConfigItem('ytdl_multi_user_mode')) filter.user_uid = libraryOwnerUid(req);
    const file = await db_api.getRecord('files', filter);
    if (file) return res.json({uid: file.uid});
    const playlist = await db_api.getRecord('playlists', filter);
    if (playlist) return res.json({playlist_id: playlist.id});
    return res.sendStatus(404);
}

/*************************************************
 * Gives an id to every file and playlist without
 * one: everything from before short links, and
 * whatever a backup or an import has put back since.
 * New records get theirs as they are made.
 ************************************************/
exports.assignMissingShareIds = async () => {
    let assigned = 0;
    for (const [table, key] of SHARE_TABLES) {
        const records = await db_api.getRecords(table, {share_id: null}, false, null, null, [key]);
        const update_obj = {};
        for (const record of records) {
            if (record[key]) update_obj[record[key]] = {share_id: exports.generateShareId()};
        }
        if (Object.keys(update_obj).length === 0) continue;
        await db_api.bulkUpdateRecordsByKey(table, key, update_obj);
        assigned += Object.keys(update_obj).length;
    }
    if (assigned > 0) logger.info(`Gave ${assigned} files and playlists a short share link.`);
    return assigned;
}

// A time in seconds, as ?t=90 gives it. Anything else is left off rather than refused: the
// link still opens.
function parseSeconds(value) {
    if (typeof value !== 'string' || !/^\d{1,7}(\.\d{1,3})?$/.test(value)) return null;
    const seconds = Number(value);
    return seconds > 0 ? seconds : null;
}

// ?t=90, where the player starts.
exports.parseStartTime = (value) => parseSeconds(value);

// ?end=120, where it stops. An end that is not after the start is left off, and the link
// plays on from its start as it would without one.
exports.parseEndTime = (value, start_time = null) => {
    const seconds = parseSeconds(value);
    return seconds !== null && seconds > (start_time ?? 0) ? seconds : null;
}

/*************************************************
 * The player route a short link stands for, or null.
 *
 * The owner goes in, as a share link has always
 * carried them, only while a record is shared in
 * multi-user mode. A player link with an owner in it
 * asks for the share and nothing else, which would
 * stop the owner opening their own unshared file.
 * Single-user mode needs no owner to find a file.
 ************************************************/
exports.resolveShareLink = async (share_id, start_time = null, end_time = null) => {
    if (!exports.isShareId(share_id)) return null;
    const file = await db_api.getRecord('files', {share_id: share_id});
    const record = file || await db_api.getRecord('playlists', {share_id: share_id});
    if (!record) return null;

    const params = new URLSearchParams(file ? {v: share_id} : {list: share_id});
    if (config_api.getConfigItem('ytdl_multi_user_mode') && exports.isShared(record) && record.user_uid) {
        // Public sharing keeps the existing uid/owner authorization, while ordinary
        // player aliases are resolved only within an authenticated library.
        params.delete(file ? 'v' : 'list');
        params.set(file ? 'uid' : 'playlist_id', file ? file.uid : record.id);
        params.set('uuid', record.user_uid);
    }
    if (start_time) params.set('timestamp', start_time);
    if (end_time) params.set('end', end_time);
    return `/?${params}`;
}

/*************************************************
 * GET /s/<id>[?t=<seconds>][&end=<seconds>].
 *
 * The redirect is relative, as the app's own pages
 * are, so it lands on whatever address the link was
 * opened at. /s/<id> and /s/<id>/ both resolve it to
 * the root player query there.
 ************************************************/
exports.redirect = async (req, res) => {
    const start_time = exports.parseStartTime(req.query.t);
    const end_time = exports.parseEndTime(req.query.end, start_time);
    const route = await exports.resolveShareLink(req.params.share_id, start_time, end_time);
    if (!route) {
        res.sendStatus(404);
        return;
    }
    const up = req.path.endsWith('/') ? '../../' : '../';
    res.redirect(`${up}${route.slice(1)}`);
}
