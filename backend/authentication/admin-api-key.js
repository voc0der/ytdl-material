const crypto = require('node:crypto');
const db = require('../db');
const {timingSafeEquals} = require('../utils');
const {generateSecret, hashToken} = require('./api-tokens');

// Like the session signing secret, this belongs to the server regardless of its library database.
const RECORD = 'admin_api_key';
const envKey = () => process.env.ytdl_admin_api_key ?? process.env.YTDL_ADMIN_API_KEY;

function status() {
    if (envKey()) return {source: 'environment'};
    const record = db.users_db.get(RECORD).value();
    return record ? {source: 'generated', id: record.id} : {source: 'unset'};
}

function matches(token) {
    if (typeof token !== 'string' || !token) return false;
    const env = envKey();
    if (env) return timingSafeEquals(token, env);

    // Only server-generated 256-bit keys have a persisted SHA-256 verifier.
    if (!/^ytdl_admin_[A-Za-z0-9_-]{43}$/.test(token)) return false;
    const expected = db.users_db.get(RECORD).value()?.hash;
    if (!expected) return false;
    return timingSafeEquals(hashToken(token), expected);
}

// FileSync writes before returning, so concurrent requests on this server cannot both
// claim the empty slot. Reload the persisted state if a write fails.
function save(record) {
    try {
        db.users_db.set(RECORD, record).write();
    } catch (error) {
        db.users_db.read();
        throw error;
    }
}

function generate() {
    if (status().source !== 'unset') return null;
    const token = generateSecret('ytdl_admin_');
    const id = crypto.randomUUID();
    save({id, hash: hashToken(token)});
    return {source: 'generated', id, token};
}

function revoke(id) {
    const current = status();
    if (current.source !== 'generated' || id !== current.id) return false;
    save(null);
    return true;
}

module.exports = {status, matches, generate, revoke};
