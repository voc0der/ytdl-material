/*************************************************
 * Everything that is shared, whichever kind of link
 * it was shared with: what the Shared window lists
 * and removes, and what the task clears away once
 * it has expired.
 *
 * An ordinary share is a file or playlist with
 * sharing on (share-links.js). A burn link is a
 * record of its own (burn-links.js), and a file may
 * have any number of them.
 ************************************************/
const burn_links = require('./burn-links');
const config_api = require('./config');
const db_api = require('./db');
const logger = require('./logger');
const share_links = require('./share-links');

// What can be shared, by what the API calls it.
const SOURCES = {
    file: {table: 'files', key: 'uid', fields: ['uid', 'title', 'isAudio', 'share_id', 'user_uid', 'sharingEnabled', 'share_expires']},
    playlist: {table: 'playlists', key: 'id', fields: ['id', 'name', 'audio_only', 'share_id', 'user_uid', 'sharingEnabled', 'share_expires']}
};
const TYPES = Object.keys(SOURCES);

function multiUserMode() {
    return !!config_api.getConfigItem('ytdl_multi_user_mode');
}

// Single-user mode has no accounts, so whoever is there runs the server.
function isAdmin(req) {
    return !multiUserMode() || (!!req.user && req.user.role === 'admin');
}

function describe(type, record) {
    return {
        type: type,
        title: (type === 'playlist' ? record.name : record.title) || null,
        is_audio: !!(type === 'playlist' ? record.audio_only : record.isAudio),
        user_uid: record.user_uid ?? null
    };
}

async function listShares(owner) {
    const shares = [];
    for (const type of TYPES) {
        const {table, key, fields} = SOURCES[type];
        const records = await db_api.getRecords(table, {sharingEnabled: true, ...owner}, false, null, null, fields);
        for (const record of records.filter(share_links.isShared)) {
            shares.push({
                ...describe(type, record),
                id: record[key],
                burn: false,
                link_path: record.share_id ? share_links.linkPath(record.share_id) : null,
                created: null,
                expires: record.share_expires ?? null
            });
        }
    }
    return shares;
}

// The type and id of what a burn link opens.
function targetOf(link) {
    return link.file_uid ? {type: 'file', id: link.file_uid} : {type: 'playlist', id: link.playlist_id};
}

/*************************************************
 * The files and playlists these burn links open, by
 * type and then id. One that is not there has been
 * deleted since, and its link opens nothing.
 ************************************************/
async function findTargets(links) {
    const targets = {};
    for (const type of TYPES) {
        const {table, key, fields} = SOURCES[type];
        const ids = [...new Set(links.map(targetOf).filter(target => target.type === type).map(target => target.id))];
        const records = ids.length > 0 ? await db_api.getRecords(table, {[key]: {$in: ids}}, false, null, null, fields) : [];
        targets[type] = new Map(records.map(record => [record[key], record]));
    }
    return targets;
}

async function listBurnLinks(owner) {
    // One that has been opened has no slug, and is no longer a link.
    const links = (await db_api.getRecords(burn_links.TABLE, owner))
        .filter(link => link.slug && !share_links.hasExpired(link.expires));
    const targets = await findTargets(links);

    return links.flatMap(link => {
        const {type, id} = targetOf(link);
        const record = targets[type].get(id);
        if (!record) return [];
        return [{
            ...describe(type, record),
            id: link.uid,
            burn: true,
            link_path: burn_links.linkPath(link.slug),
            created: link.created,
            expires: link.expires ?? null
        }];
    });
}

/*************************************************
 * POST /api/getSharedLinks. The caller's own, or
 * with `all`, which is for administrators, those of
 * every account, each with its owner's name.
 *
 * Burn links come first, the newest at the top, and
 * then the rest by title.
 ************************************************/
exports.list = async (req, res) => {
    const all = !!(req.body && req.body.all) && multiUserMode();
    if (all && !isAdmin(req)) {
        res.status(403).send({success: false, error: 'Administrator access required'});
        return;
    }

    const owner = multiUserMode() && !all ? {user_uid: req.user.uid} : {};
    const byTitle = (a, b) => (a.title || '').localeCompare(b.title || '');
    const links = [
        // Turned off in the settings, they open nothing, but come back when it is turned on.
        ...(await listBurnLinks(owner)).sort((a, b) => b.created - a.created),
        ...(await listShares(owner)).sort(byTitle)
    ];

    if (all) {
        const names = new Map((await db_api.getRecords('users', null, false, null, null, ['uid', 'name'])).map(user => [user.uid, user.name]));
        for (const link of links) link.user_name = names.get(link.user_uid) || link.user_uid;
    }
    // A burn link's address is all it takes to open it.
    res.set('Cache-Control', 'no-store');
    res.send({links: links});
}

/*************************************************
 * POST /api/deleteSharedLink, with an entry of the
 * list above. An administrator may remove anybody's.
 *
 * An ordinary share is sharing turned off. The file
 * keeps its short link for the next time it is on.
 ************************************************/
exports.remove = async (req, res) => {
    const {type, id, burn} = req.body || {};
    if (!TYPES.includes(type) || typeof id !== 'string' || !id) {
        res.sendStatus(400);
        return;
    }

    const table = burn ? burn_links.TABLE : SOURCES[type].table;
    const filter_obj = {[burn ? 'uid' : SOURCES[type].key]: id};
    if (!isAdmin(req)) filter_obj.user_uid = req.user.uid;
    // Looked for first, since neither write says whether there was anything to change.
    if (!await db_api.getRecord(table, filter_obj)) {
        res.sendStatus(404);
        return;
    }

    const success = burn
        ? await db_api.removeRecord(table, filter_obj)
        : await db_api.updateRecord(table, filter_obj, {sharingEnabled: false, share_expires: null});
    res.send({success: !!success});
}

/*************************************************
 * Brings every link within the limit in Settings: a
 * link with no date, or a later one, gets the last
 * day it may have. Those that already end sooner
 * keep their date, so running it again changes
 * nothing.
 *
 * It is written down, rather than worked out as a
 * link is opened, so the date somebody is shown is
 * the date it ends.
 ************************************************/
exports.applyExpiryLimit = async () => {
    const latest = share_links.latestExpiry();
    if (latest === null) return 0;
    const outlasts = expires => !Number.isFinite(expires) || expires > latest;

    let limited = 0;
    for (const type of TYPES) {
        const {table, key} = SOURCES[type];
        const records = await db_api.getRecords(table, {sharingEnabled: true}, false, null, null, [key, 'share_expires']);
        const update_obj = {};
        for (const record of records.filter(record => outlasts(record.share_expires))) update_obj[record[key]] = {share_expires: latest};
        limited += await update(table, key, update_obj);
    }

    const links = await db_api.getRecords(burn_links.TABLE);
    const update_obj = {};
    for (const link of links.filter(link => link.slug && outlasts(link.expires))) update_obj[link.uid] = {expires: latest};
    limited += await update(burn_links.TABLE, 'uid', update_obj);

    if (limited > 0) logger.info(`Gave ${limited} shared link(s) an expiry date, to keep to the limit in the settings.`);
    return limited;
}

async function update(table, key, update_obj) {
    const count = Object.keys(update_obj).length;
    if (count > 0) await db_api.bulkUpdateRecordsByKey(table, key, update_obj);
    return count;
}

/*************************************************
 * The task. An expired link has not opened anything
 * since its date passed; this is what takes it out
 * of the database, along with burn links whose file
 * has been deleted and views that are over.
 ************************************************/
exports.removeExpired = async () => {
    await exports.applyExpiryLimit();

    let removed = 0;
    for (const type of TYPES) {
        const {table, key} = SOURCES[type];
        const records = await db_api.getRecords(table, {sharingEnabled: true}, false, null, null, [key, 'share_expires']);
        const update_obj = {};
        for (const record of records.filter(record => share_links.hasExpired(record.share_expires))) {
            update_obj[record[key]] = {sharingEnabled: false, share_expires: null};
        }
        removed += await update(table, key, update_obj);
    }

    const links = await db_api.getRecords(burn_links.TABLE);
    const targets = await findTargets(links);
    const opensNothing = link => share_links.hasExpired(link.expires) || !targets[targetOf(link).type].has(targetOf(link).id);
    // A view is what is left of a link that was used, not one that expired.
    removed += (await removeBurnLinks(links.filter(opensNothing))).filter(link => link.slug).length;

    if (removed > 0) logger.info(`Deleted ${removed} expired shared link(s).`);
    return removed;
}

// Takes a list of its own, such as a filter gives: the local database hands out the array it
// stores, which would shrink under the loop.
async function removeBurnLinks(links) {
    for (const link of links) await db_api.removeRecord(burn_links.TABLE, {uid: link.uid});
    return links;
}

/*************************************************
 * Restores a backup, without bringing back a burn
 * link that was opened, or deleted, since it was
 * made. Only links still waiting to be opened now
 * stay, which on a new server is none of them.
 ************************************************/
exports.keepBurnedLinksGone = async (restore) => {
    const waiting = new Set((await db_api.getRecords(burn_links.TABLE)).filter(link => link.slug).map(link => link.uid));
    const success = await restore();
    if (success) await removeBurnLinks((await db_api.getRecords(burn_links.TABLE)).filter(link => link.slug && !waiting.has(link.uid)));
    return success;
}
