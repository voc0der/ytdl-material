// Trickplay images: small pictures of a video at regular times, which the player shows over its
// progress bar. The Trickplay task makes them, never a download. Each video has a folder of its
// own in appdata/trickplay, named for its uid, with sheets of up to 100 pictures in it. What is
// on them is kept with the file, in its trickplay field.
const crypto = require('node:crypto');
const fs = require('fs-extra');
const path = require('path');

const config_api = require('./config');
const db_api = require('./db');
const transcoding_api = require('./transcoding');
const utils = require('./utils');
const logger = require('./logger');

const TASK_KEY = 'generate_trickplay';
const DEFAULT_OPTIONS = Object.freeze({redo_all: false, delete_all: false});

const MIN_QUALITY = 1;
const MAX_QUALITY = 10;
const DEFAULT_QUALITY = 7;

// A picture for about every hundredth of the video, but none closer together or further apart.
const PICTURES_PER_VIDEO = 100;
const MIN_INTERVAL_SECONDS = 2;
const MAX_INTERVAL_SECONDS = 10;
// The most a sheet is across and down.
const SHEET_COLUMNS = 10;
const SHEET_ROWS = 10;
// The longer side of a picture.
const PICTURE_SIZE = 320;

let active_run = null;

exports.TASK_KEY = TASK_KEY;
exports.DEFAULT_OPTIONS = DEFAULT_OPTIONS;
// Read where it is used, so that tests can have a folder of their own.
exports.folder = path.join('appdata', 'trickplay');

exports.isEnabled = () => config_api.getConfigItem('ytdl_enable_trickplay') === true;

// The setting is a number somebody typed, or text from an environment variable.
exports.readQuality = () => {
    const setting = config_api.getConfigItem('ytdl_trickplay_quality');
    const quality = setting === null || setting === '' ? NaN : Math.round(Number(setting));
    return Number.isFinite(quality) ? Math.min(Math.max(quality, MIN_QUALITY), MAX_QUALITY) : DEFAULT_QUALITY;
};

// uids come out of the database, so one never becomes part of a path directly.
function folderName(uid) {
    return crypto.createHash('sha256').update(String(uid)).digest('hex').slice(0, 32);
}

function folderOf(uid) {
    return path.join(exports.folder, folderName(uid));
}

function sheetPath(folder, sheet) {
    return path.join(folder, `${sheet}.jpg`);
}

exports.planFor = (duration_seconds) => {
    const interval = Math.min(Math.max(Math.ceil(duration_seconds / PICTURES_PER_VIDEO), MIN_INTERVAL_SECONDS), MAX_INTERVAL_SECONDS);
    const count = Math.ceil(duration_seconds / interval);
    // Only as large as the first sheet has to be, so that a short video's is not mostly black.
    const columns = Math.min(count, SHEET_COLUMNS);
    return {interval, count, columns, rows: Math.min(Math.ceil(count / columns), SHEET_ROWS)};
};

exports.buildArgs = (source_path, folder, {interval, count, columns, rows}, quality, {gpu_options = [], keyframes_only = true} = {}) => {
    const filters = [
        // Without the last, a video shorter than half the interval has no picture at all.
        `fps=1/${interval}:start_time=0${keyframes_only ? '' : ':eof_action=pass'}`,
        // The last frame can be before the last picture's time. It is repeated up to there.
        'tpad=stop=-1:stop_mode=clone', `trim=end_frame=${count}`,
        // By the shape it is shown in, which for some videos is not that of its pixels.
        `scale=w=trunc(min(${PICTURE_SIZE}\\,${PICTURE_SIZE}*dar)/2)*2:h=trunc(min(${PICTURE_SIZE}\\,${PICTURE_SIZE}/dar)/2)*2`,
        'setsar=1', 'format=yuvj420p', `tile=${columns}x${rows}`
    ];
    return [
        '-y', ...gpu_options,
        // Decoding nothing else takes seconds where the whole video would take minutes.
        ...(keyframes_only ? ['-skip_frame', 'nokey'] : []),
        // 0:V skips embedded cover art, which is stored as a second video stream.
        '-i', source_path, '-map', '0:V:0', '-vf', filters.join(','),
        // ffmpeg's scale for JPEG goes the other way, from 2, the best, to 31.
        '-q:v', String(32 - 3 * quality), '-f', 'image2', '-start_number', '0', path.join(folder, '%d.jpg')
    ];
};

// What the media was when its images were made. A file that was replaced or converted since gets
// new ones. The time is in whole seconds, which is all that some disks and backups keep.
function describeSource(stats) {
    return {source_size: stats.size, source_modified: Math.floor(stats.mtimeMs / 1000)};
}

async function isUpToDate(file, redo_before) {
    const made = file.trickplay;
    if (!made || made.made_at < redo_before || !await fs.pathExists(sheetPath(folderOf(file.uid), 0))) return false;
    const {source_size, source_modified} = describeSource(await fs.stat(file.path));
    return made.source_size === source_size && made.source_modified === source_modified;
}

// The ways to read a video, the best first. Decoding is nearly all of the work, so that is what a
// GPU does here; writing a sheet takes the CPU a few hundredths of a second. The last way
// looks at every frame, for a clip that is too short to have a second keyframe and for a file
// that does not say which of its frames are keyframes. Either gives no pictures the other ways.
function waysToRead() {
    const gpu_options = transcoding_api.getKeyframeDecodeOptions();
    return [...(gpu_options ? [{gpu_options}] : []), {}, {keyframes_only: false}];
}

// Resolves the size of a picture, and whether the GPU did the decoding.
async function makeSheets(file, folder, plan) {
    const quality = exports.readQuality();
    let reason = null;
    for (const way of waysToRead()) {
        if (reason) logger.verbose(`Could not make trickplay images of file ${file.uid}, so trying another way: ${reason}`);
        const args = exports.buildArgs(file.path, folder, plan, quality, way);
        logger.debug(`ffmpeg trickplay command: ffmpeg ${args.join(' ')}`);
        const {success, error} = await transcoding_api.runFfmpeg(args);
        const probed = success ? await transcoding_api.probeMedia(sheetPath(folder, 0)) : null;
        const sheet = probed?.streams[0];
        if (sheet?.width > 0 && sheet?.height > 0) {
            return {size: {width: sheet.width / plan.columns, height: sheet.height / plan.rows}, used_gpu: !!way.gpu_options};
        }
        reason = error || 'ffmpeg found no pictures in it';
    }
    throw new Error(reason);
}

/**
 * Makes a video's images in place of any it has, which stay until the new ones are done.
 * Resolves whether the GPU did the decoding.
 */
exports.generateForFile = async (file) => {
    // ffmpeg is handed this path, so it is checked where that happens.
    if (!utils.isServableMediaFile(file.path, file.user_uid)) throw new Error('its path is not a regular file inside its owner\'s media folder');
    const source = describeSource(await fs.stat(file.path));
    const probed = await transcoding_api.probeMedia(file.path);
    const duration = Number(probed?.format.duration);
    if (!(duration > 0)) throw new Error('its length could not be read');

    const plan = exports.planFor(duration);
    const folder = folderOf(file.uid);
    const unfinished = `${folder}.new`;
    try {
        await fs.emptyDir(unfinished);
        const {size, used_gpu} = await makeSheets(file, unfinished, plan);
        const current = await db_api.getRecord('files', {uid: file.uid});
        if (!current || current.path !== file.path) throw new Error('the file changed while its images were being made');
        await fs.move(unfinished, folder, {overwrite: true});
        await db_api.updateRecord('files', {uid: file.uid}, {trickplay: {made_at: Date.now(), ...plan, ...size, ...source}});
        return used_gpu;
    } finally {
        await fs.remove(unfinished);
    }
};

// Goes with the file it was made for.
exports.removeForFile = async (uid) => {
    await fs.remove(folderOf(uid));
};

/**
 * Where a sheet of a file's images is, or null when it has none by that number.
 */
exports.getSheetPath = async (file, sheet) => {
    if (!exports.isEnabled() || !file?.trickplay || !/^\d{1,6}$/.test(String(sheet))) return null;
    const sheet_path = path.resolve(sheetPath(folderOf(file.uid), Number(sheet)));
    return await fs.pathExists(sheet_path) ? sheet_path : null;
};

async function deleteAll() {
    const files = (await db_api.getRecords('files')).filter(file => file.trickplay);
    for (const file of files) await db_api.updateRecord('files', {uid: file.uid}, {trickplay: null});
    await fs.remove(exports.folder);
    logger.info(`Trickplay: deleted the images of ${files.length} video(s).`);
    return files.length;
}

// Files leave the library in more ways than being deleted from it, as with their subscription.
async function removeLeftovers(files) {
    const in_use = new Set(files.filter(file => file.trickplay).map(file => folderName(file.uid)));
    const names = await fs.pathExists(exports.folder) ? await fs.readdir(exports.folder) : [];
    for (const name of names) {
        if (!in_use.has(name)) await fs.remove(path.join(exports.folder, name));
    }
}

async function run() {
    if (!exports.isEnabled()) return null;
    const task = await db_api.getRecord('tasks', {key: TASK_KEY});
    const redo_all = task?.options?.redo_all === true;
    const delete_all = task?.options?.delete_all === true;
    // Each is for one run, and switched off before it starts: a run that is cut short must not
    // leave a schedule doing it again and again. When everything was to be redone is kept, so
    // that the next run goes on from where such a one got to.
    const redo_before = redo_all ? Date.now() : (task?.redo_before ?? 0);
    await db_api.updateRecord('tasks', {key: TASK_KEY},
        {result: null, redo_before, 'options.redo_all': false, 'options.delete_all': false}, true);

    const result = {};
    if (delete_all) {
        result.deleted = await deleteAll();
        await db_api.updateRecord('tasks', {key: TASK_KEY}, {result});
        if (!redo_all) return result;
    }

    Object.assign(result, {generated: 0, skipped: 0, failed: 0});
    // The newest first, as those are the most likely to be watched before a long run is over.
    const files = [...await db_api.getRecords('files', null, false, {by: 'registered', order: -1})];
    await removeLeftovers(files);
    let with_gpu = 0;
    for (const file of files) {
        if (!exports.isEnabled()) break;
        if (file.isAudio) continue;
        try {
            if (await isUpToDate(file, redo_before)) {
                result.skipped++;
                continue;
            }
            if (await exports.generateForFile(file)) with_gpu++;
            result.generated++;
        } catch (error) {
            result.failed++;
            logger.warn(`Could not make trickplay images of file ${file.uid}: ${error.message}`);
        }
    }
    await db_api.updateRecord('tasks', {key: TASK_KEY}, {result});
    logger.info(`Trickplay: made the images of ${result.generated} video(s), ${with_gpu} of them on the GPU. `
        + `${result.skipped} had theirs, ${result.failed} failed.`);
    // A video or two that cannot be read is no reason to call every later run a failure.
    if (result.failed && !result.generated && !result.skipped) {
        throw new Error(`Trickplay images could not be made for any of ${result.failed} video(s). See the server log for details.`);
    }
    return result;
}

// A task can be started by HTTP and cron at the same moment, so the run is claimed first.
exports.run = () => {
    if (!active_run) active_run = run().finally(() => { active_run = null; });
    return active_run;
};
