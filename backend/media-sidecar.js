// A file's metadata sidecar, its .info.json, where what this app adds about a file is kept
// under `ytdl_material`: transcripts and comments. Writes go through one place, one at a time
// per file, so that one of them cannot undo another made while it was being worked out.
const fs = require('fs-extra');
const {randomUUID} = require('crypto');
const {Mutex} = require('async-mutex');
const utils = require('./utils');

// By media path, only while a write is waiting or under way.
const locks = new Map();

function isSymlink(candidate) {
    try { return fs.lstatSync(candidate).isSymbolicLink(); } catch { return false; }
}

// Follow the existing metadata reader's filename order, including older extension-bearing
// sidecars. Refuse unsafe candidates rather than silently creating a second metadata file.
function sidecarPath(file) {
    const base = utils.removeFileExtension(file.path);
    const candidates = [...new Set([`${base}.info.json`, `${base}${file.isAudio ? '.mp3' : '.mp4'}.info.json`, `${file.path}.info.json`])];
    const selected = candidates.find(candidate => fs.existsSync(candidate) || isSymlink(candidate)) || candidates[0];
    if (!utils.isServableMediaFile(file.path, file.user_uid)
        || !utils.isPathInsideMediaRoots(selected, file.user_uid)
        || !utils.keepSiblingSidecarPaths(file.path, [selected]).length
        || isSymlink(selected)) {
        throw new Error('Media or metadata is outside its managed folder or uses a sidecar symlink.');
    }
    return selected;
}
exports.sidecarPath = sidecarPath;

async function readMetadata(file) {
    const target = sidecarPath(file);
    let metadata;
    try { metadata = await fs.readJSON(target); } catch (error) {
        if (error.code !== 'ENOENT') throw new Error('Could not read the metadata sidecar; it was left unchanged.', {cause: error});
        // Enough source metadata for the existing importer when downloads did not keep JSON.
        metadata = {id: file.id || file.uid, title: file.title, webpage_url: file.url, duration: file.duration};
    }
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)
        || (metadata.ytdl_material !== undefined && (!metadata.ytdl_material || typeof metadata.ytdl_material !== 'object' || Array.isArray(metadata.ytdl_material)))) {
        throw new Error('The metadata sidecar has an invalid structure; it was left unchanged.');
    }
    return {target, metadata};
}
exports.readMetadata = readMetadata;

async function withLock(key, work) {
    let lock = locks.get(key);
    if (!lock) {
        lock = {mutex: new Mutex(), users: 0};
        locks.set(key, lock);
    }
    lock.users++;
    try {
        return await lock.mutex.runExclusive(work);
    } finally {
        if (--lock.users === 0) locks.delete(key);
    }
}

async function currentMode(target) {
    try { return (await fs.stat(target)).mode & 0o777; } catch { return null; }
}

/**
 * Reads the sidecar, lets `change` edit what was read, and replaces the file with the result
 * in one rename. Resolves false, writing nothing, when `change` returns false.
 *
 * A rewritten sidecar keeps the permissions it had, unless `mode` says otherwise.
 * `beforeCommit` runs just before the rename, and may throw to call it off.
 */
exports.updateMetadata = async (file, change, {mode = null, beforeCommit = null} = {}) => {
    return await withLock(file.path, async () => {
        const {target, metadata} = await readMetadata(file);
        if (await change(metadata) === false) return false;
        const previous_mode = mode === null ? await currentMode(target) : null;
        const temporary = `${target}.${randomUUID()}.tmp`;
        try {
            await fs.writeFile(temporary, JSON.stringify(metadata, null, 2), {flag: 'wx', mode: mode ?? previous_mode ?? 0o644});
            // The umask applies to a new file, and would narrow the permissions being kept.
            // Some network shares refuse chmod, which is no reason to lose the write.
            if (previous_mode !== null) await fs.chmod(temporary, previous_mode).catch(() => undefined);
            beforeCommit?.();
            sidecarPath(file);
            await fs.rename(temporary, target);
        } finally {
            await fs.remove(temporary);
        }
        return true;
    });
};
