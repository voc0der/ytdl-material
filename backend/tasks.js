const db_api = require('./db');
const notifications_api = require('./notifications');
const youtubedl_api = require('./youtube-dl');
const archive_api = require('./archive');
const files_api = require('./files');
const thumbnails_api = require('./thumbnails');
const subscriptions_api = require('./subscriptions');
const categories_api = require('./categories');
const config_api = require('./config');
const auth_api = require('./authentication/auth');
const playback_links = require('./playback-links');
const share_manager = require('./share-manager');
const codec_discovery = require('./codec-discovery');
const cut_audio = require('./cut-audio');
const ai_transcription = require('./ai-transcription');
const comments_api = require('./comments');
const trickplay_api = require('./trickplay');
const spotify_api = require('./spotify');
const youtube_playlist_api = require('./youtube-playlist');
const playlist_sync = require('./playlist-sync');
const utils = require('./utils');
const logger = require('./logger');
const CONSTS = require('./consts');

const fs = require('fs-extra');
const path = require('path');
const { Cron } = require('croner');

const DEFAULT_DAILY_SCHEDULE = {
    type: 'recurring',
    data: {
        hour: 0,
        minute: 0
    }
};

const TASKS = {
    auto_transcribe: {
        run: ai_transcription.run,
        title: 'Auto-transcribe',
        runInBackground: true,
        notifyOnFinish: false
    },
    backup_local_db: {
        run: db_api.backupDB,
        title: 'Backup DB'
    },
    missing_files_check: {
        run: checkForMissingFiles,
        confirm: deleteMissingFiles,
        title: 'Missing files check'
    },
    missing_db_records: {
        run: files_api.importUnregisteredFiles,
        title: 'Import missing DB records'
    },
    generate_missing_thumbnails: {
        run: thumbnails_api.generateMissingThumbnails,
        title: 'Generate missing cover art'
    },
    duplicate_files_check: {
        run: checkForDuplicateFiles,
        confirm: removeDuplicates,
        title: 'Find duplicate files in DB'
    },
    youtubedl_update_check: {
        run: youtubedl_api.checkForYoutubeDLUpdate,
        confirm: youtubedl_api.updateYoutubeDL,
        title: 'Update yt-dlp'
    },
    delete_old_files: {
        run: checkForAutoDeleteFiles,
        confirm: autoDeleteFiles,
        title: 'Delete old files'
    },
    import_legacy_archives: {
        run: archive_api.importArchives,
        title: 'Import legacy archives'
    },
    rebuild_database: {
        run: rebuildDB,
        title: 'Rebuild database'
    },
    apply_categories: {
        run: categories_api.applyCategoriesToExistingFiles,
        title: 'Apply categories to existing files'
    },
    subscriptions_check: {
        run: checkSubscriptions,
        title: 'Check subscriptions',
        notifyOnFinish: false,
        defaultSchedule: () => JSON.parse(JSON.stringify(DEFAULT_DAILY_SCHEDULE))
    },
    delete_old_transcodes: {
        run: playback_links.reapTranscodes,
        title: 'Delete old playback transcodes',
        notifyOnFinish: false,
        defaultSchedule: () => JSON.parse(JSON.stringify(DEFAULT_DAILY_SCHEDULE))
    },
    delete_expired_links: {
        run: share_manager.removeExpired,
        title: 'Delete expired shared links',
        notifyOnFinish: false,
        defaultSchedule: () => JSON.parse(JSON.stringify(DEFAULT_DAILY_SCHEDULE))
    },
    codec_discovery: {
        run: codec_discovery.run,
        title: 'Codec discovery',
        // Converting a library runs for hours, far longer than a request should be held open.
        runInBackground: true
    },
    resync_cut_audio: {
        run: cut_audio.run,
        title: 'Fix audio sync after SponsorBlock cuts',
        // Copying every affected video can take a while on a large library.
        runInBackground: true
    },
    retrieve_comments: {
        run: comments_api.run,
        title: 'Retrieve comments',
        // Each video takes several seconds, so a library takes far longer than a request may.
        runInBackground: true,
        notifyOnFinish: false
    },
    generate_trickplay: {
        run: trickplay_api.run,
        title: 'Trickplay',
        runInBackground: true,
        notifyOnFinish: false
    }
}
const TASK_JOBS = new Map();
let setup_tasks_promise = null;

// Backwards-compatible job access for tests/callers while storing jobs in a Map.
function ensureTaskJobAccessor(taskKey) {
    const taskObj = TASKS[taskKey];
    if (!taskObj || typeof taskObj !== 'object') return;

    const descriptor = Object.getOwnPropertyDescriptor(taskObj, 'job');
    if (descriptor && typeof descriptor.get === 'function' && typeof descriptor.set === 'function') {
        return;
    }

    Object.defineProperty(taskObj, 'job', {
        enumerable: true,
        configurable: true,
        get() {
            return TASK_JOBS.get(taskKey) || null;
        },
        set(value) {
            // Dropped without being stopped, a job went on firing. Reset tasks drops every
            // job this way, so each task went on running at the time it had been scheduled
            // for, beside any default schedule the reset gave it.
            const existing_job = TASK_JOBS.get(taskKey);
            if (existing_job && existing_job !== value) existing_job.stop();
            if (!value) {
                TASK_JOBS.delete(taskKey);
                return;
            }
            TASK_JOBS.set(taskKey, value);
        }
    });
}
for (const taskKey of Object.keys(TASKS)) {
    ensureTaskJobAccessor(taskKey);
}

// The modules of the playlists a task can keep in step with a library playlist.
const SYNC_APIS = [spotify_api, youtube_playlist_api];

// The sync a task runs, by its key: the module of its source, and the sync's uid.
function findSyncForTaskKey(task_key) {
    for (const sync_api of SYNC_APIS) {
        const sync_uid = sync_api.syncUidFromTaskKey(task_key);
        if (sync_uid) return {sync_api, sync_uid};
    }
    return null;
}

/*************************************************
 * What a task does, by its key. Most tasks are
 * fixed, in TASKS. A synced Spotify or YouTube
 * playlist has a task of its own, keyed by its
 * sync, which only exists while the sync does.
 ************************************************/
function getTaskDefinition(task_key) {
    if (typeof task_key !== 'string') return null;
    if (Object.hasOwn(TASKS, task_key)) return TASKS[task_key];
    const found = findSyncForTaskKey(task_key);
    if (!found) return null;
    const {sync_api, sync_uid} = found;
    return {
        run: () => sync_api.runSync(sync_uid),
        // A first sync waits for every track it queued, which can take an hour.
        runInBackground: true,
        // It usually runs every day, and a notice each time would only be noise.
        notifyOnFinish: false
    };
}

function getDefaultTaskSchedule(task_key) {
    const default_schedule = TASKS[task_key] && TASKS[task_key]['defaultSchedule'];
    if (!default_schedule) return null;
    const schedule = typeof default_schedule === 'function' ? default_schedule() : default_schedule;
    return schedule ? JSON.parse(JSON.stringify(schedule)) : null;
}

function cancelTaskJob(task_key) {
    const existing_job = TASK_JOBS.get(task_key);
    if (existing_job) existing_job.stop();
    TASK_JOBS.delete(task_key);
}

function scheduleTaskJob(task_key, schedule) {
    cancelTaskJob(task_key);
    if (!schedule) return null;
    const job = scheduleJob(task_key, schedule);
    if (job) TASK_JOBS.set(task_key, job);
    return job;
}

const defaultOptions = {
    auto_transcribe: {max_files: 10, audio_style: 'exact', vision_style: 'off'},
    all: {
        auto_confirm: false
    },
    delete_old_files: {
        blacklist_files: false,
        blacklist_subscription_files: false,
        threshold_days: ''
    },
    duplicate_files_check: {
        rename_clips: false
    },
    codec_discovery: {
        convert_to_preferred: true,
        // 0 means no limit
        max_conversions: 0
    },
    retrieve_comments: {...comments_api.DEFAULT_OPTIONS},
    generate_trickplay: {...trickplay_api.DEFAULT_OPTIONS}
}

/*************************************************
 * Our recurring schedule is {hour, minute,
 * dayOfWeek}, where an absent field means "every".
 * That maps onto cron directly, but for the days.
 *
 * dayOfWeek counts from Monday, 0 to 6, which is
 * what the page has always sent. Cron counts from
 * Sunday, so read as they were, the days came one
 * early and a task set for Monday ran on Sunday.
 *
 * Seconds are pinned to 0 rather than left as '*'
 * to match what this did before: node-schedule's
 * RecurrenceRule defaulted an unset second to 0, so
 * an hour-only schedule fired once a minute, not
 * once a second.
 *
 * everyHours repeats it that many hours apart,
 * lined up with hour: every 6 hours from 13:30 runs
 * at 1:30, 7:30, 13:30 and 19:30. Anything but a
 * whole number of hours makes a pattern croner
 * turns down, so the schedule is never saved.
 ************************************************/
function buildCronPattern(data) {
    const field = (value) => {
        if (value === null || value === undefined) return '*';
        if (Array.isArray(value)) return value.length ? value.join(',') : '*';
        return String(value);
    };

    const every_hours = data['everyHours'];
    const hours = every_hours === null || every_hours === undefined
        ? field(data['hour'])
        : `${(data['hour'] ?? 0) % every_hours}-23/${every_hours}`;

    const days = data['dayOfWeek'];
    const cron_days = days === null || days === undefined ? days : [].concat(days).map(day => (Number(day) + 1) % 7);

    return `0 ${field(data['minute'])} ${hours} * * ${field(cron_days)}`;
}

/*************************************************
 * The schedule dialog sends the browser's timezone
 * with every schedule, so most stored schedules
 * carry a real IANA name. An unusable one should
 * cost that task its timezone, not take down task
 * setup for everything else -- croner throws on a
 * timezone it cannot resolve.
 ************************************************/
function resolveTimezone(tz, task_key) {
    if (!tz || typeof tz !== 'string') return null;
    try {
        new Intl.DateTimeFormat('en-US', {timeZone: tz});
        return tz;
    } catch {
        logger.warn(`Task '${task_key}' is scheduled with an unrecognized timezone '${tz}'. `
            + `Falling back to the server's local time; re-save the schedule to fix it.`);
        return null;
    }
}

function scheduleJob(task_key, schedule) {
    const runTask = async () => {
        const task_state = await db_api.getRecord('tasks', {key: task_key});
        // Removed since it was scheduled, as a synced playlist's task is when its sync stops.
        if (!task_state) {
            cancelTaskJob(task_key);
            return;
        }
        if (task_state['running'] || task_state['confirming']) {
            logger.verbose(`Skipping running task ${task_state['key']} as it is already in progress.`);
            return;
        }

        // remove schedule if it's a one-time task
        if (task_state['schedule']['type'] !== 'recurring') await db_api.updateRecord('tasks', {key: task_key}, {schedule: null});
        // we're just "running" the task, any confirmation should be user-initiated
        exports.executeRun(task_key);
    };

    // A rejection in here used to surface as an unhandled rejection, which on a modern
    // node is a process-level crash rather than a warning.
    const onError = (err) => logger.error(`Scheduled task '${task_key}' failed: ${err && err.message ? err.message : err}`);

    if (schedule['type'] === 'timestamp') {
        const run_at = new Date(schedule['data']['timestamp']);
        if (Number.isNaN(run_at.getTime())) {
            logger.error(`Failed to schedule job '${task_key}' as its timestamp is not a valid date.`);
            return null;
        }
        const job = new Cron(run_at, {catch: onError}, runTask);
        // croner hands back a job for a time that has already passed and simply never
        // runs it. node-schedule returned nothing at all, and scheduleTaskJob relies on
        // that to decide whether a task counts as scheduled.
        if (!job.nextRun()) {
            job.stop();
            return null;
        }
        return job;
    }

    if (schedule['type'] === 'recurring') {
        const pattern = buildCronPattern(schedule['data']);
        const timezone = resolveTimezone(schedule['data']['tz'], task_key);
        try {
            return new Cron(pattern, {catch: onError, ...(timezone && {timezone})}, runTask);
        } catch (err) {
            logger.error(`Failed to schedule job '${task_key}' with pattern '${pattern}': ${err.message}`);
            return null;
        }
    }

    logger.error(`Failed to schedule job '${task_key}' as the type '${schedule['type']}' is invalid.`);
    return null;
}

exports.setupTasks = async () => {
    if (setup_tasks_promise) return await setup_tasks_promise;
    setup_tasks_promise = setupTasks();
    try {
        return await setup_tasks_promise;
    } finally {
        setup_tasks_promise = null;
    }
}

async function setupTasks() {
    const tasks_keys = Object.keys(TASKS);
    for (let i = 0; i < tasks_keys.length; i++) {
        const task_key = tasks_keys[i];
        ensureTaskJobAccessor(task_key);
        const mergedDefaultOptions = Object.assign({}, defaultOptions['all'], defaultOptions[task_key] || {});
        const task_in_db = await db_api.getRecord('tasks', {key: task_key});
        if (!task_in_db) {
            const default_schedule = getDefaultTaskSchedule(task_key);
            // insert task metadata into table if missing, eventually move title to UI
            await db_api.insertRecordIntoTable('tasks', {
                key: task_key,
                title: TASKS[task_key]['title'],
                last_ran: null,
                last_confirmed: null,
                running: false,
                confirming: false,
                data: null,
                error: null,
                schedule: default_schedule,
                options: mergedDefaultOptions
            });
            // A job the task already has belongs to a record that is gone, which a restore
            // from a backup without this task leaves behind.
            scheduleTaskJob(task_key, default_schedule);
        } else {
            // verify all options exist in task
            for (const key of Object.keys(mergedDefaultOptions)) {
                const option_key = `options.${key}`;
                // Remove a mangled option key (#861): one stored under its dotted name beside the
                // options, which an older local database wrote. Only one that is there: every
                // database reads a dotted name as the path to the option itself, so removing it
                // regardless put every option back to its default each time the server started.
                if (Object.hasOwn(task_in_db, option_key)) {
                    await db_api.removePropertyFromRecord('tasks', {key: task_key}, {[option_key]: true});
                }
                if (!(task_in_db.options && Object.hasOwn(task_in_db.options, key))) {
                    await db_api.updateRecord('tasks', {key: task_key}, {[option_key]: mergedDefaultOptions[key]}, true);
                }
            }

            // reset task if necessary, and refresh the title so a renamed task does not keep
            // the name it was first stored with
            await db_api.updateRecord('tasks', {key: task_key}, {running: false, confirming: false, title: TASKS[task_key]['title']});
            await restoreTaskSchedule(task_key, task_in_db['schedule']);
        }
    }

    await setupSyncTasks();
}

// Puts a stored schedule back on its task, unless it was a single run whose time has gone by.
async function restoreTaskSchedule(task_key, schedule) {
    if (!schedule) {
        cancelTaskJob(task_key);
        return;
    }
    if (schedule['type'] === 'timestamp' && schedule['data']['timestamp'] < Date.now()) {
        cancelTaskJob(task_key);
        await db_api.updateRecord('tasks', {key: task_key}, {schedule: null});
        return;
    }
    scheduleTaskJob(task_key, schedule);
}

/*************************************************
 * A task per synced playlist. The syncs are what
 * is kept: a reset or a restored backup that drops
 * their tasks gets them back, and a task whose
 * sync is gone goes too.
 ************************************************/
async function setupSyncTasks() {
    const sync_task_keys = new Set();
    for (const sync_api of SYNC_APIS) {
        for (const sync of await sync_api.getSyncs()) {
            const task_key = sync_api.taskKeyFor(sync.uid);
            sync_task_keys.add(task_key);
            const task_in_db = await db_api.getRecord('tasks', {key: task_key});
            if (!task_in_db) {
                await insertSyncTask(sync_api, sync);
                continue;
            }
            await db_api.updateRecord('tasks', {key: task_key}, {
                running: false,
                confirming: false,
                title: syncTaskTitle(sync_api, sync),
                'options.type': sync.type
            }, true);
            await restoreTaskSchedule(task_key, task_in_db['schedule']);
        }
    }

    for (const task of await db_api.getRecords('tasks')) {
        if (!findSyncForTaskKey(task.key) || sync_task_keys.has(task.key)) continue;
        cancelTaskJob(task.key);
        await db_api.removeRecord('tasks', {key: task.key});
    }
}

function syncTaskTitle(sync_api, sync) {
    return playlist_sync.taskTitleFor(sync_api.SOURCE, sync.name);
}

/*************************************************
 * A new sync runs daily, early in the morning in
 * the server's time. Each gets its own minute, so
 * a dozen playlists do not all ask YouTube at
 * once.
 ************************************************/
function syncDefaultSchedule(sync_uid) {
    const minute = parseInt(String(sync_uid).replace(/[^0-9a-f]/gi, '').slice(0, 6) || '0', 16) % 60;
    return {type: 'recurring', data: {hour: 3, minute}};
}

async function insertSyncTask(sync_api, sync) {
    const task_key = sync_api.taskKeyFor(sync.uid);
    const schedule = syncDefaultSchedule(sync.uid);
    await db_api.insertRecordIntoTable('tasks', {
        key: task_key,
        title: syncTaskTitle(sync_api, sync),
        last_ran: null,
        last_confirmed: null,
        running: false,
        confirming: false,
        data: null,
        error: null,
        result: null,
        schedule,
        options: {type: sync.type}
    });
    scheduleTaskJob(task_key, schedule);
    return task_key;
}

/*************************************************
 * The task of a sync, made if it has none yet,
 * with its title and type brought up to date.
 * sync_api is the module of the sync's source,
 * spotify.js or youtube-playlist.js.
 ************************************************/
exports.ensureSyncTask = async (sync_api, sync) => {
    const task_key = sync_api.taskKeyFor(sync.uid);
    if (!(await db_api.getRecord('tasks', {key: task_key}))) return await insertSyncTask(sync_api, sync);
    await db_api.updateRecord('tasks', {key: task_key}, {title: syncTaskTitle(sync_api, sync), 'options.type': sync.type}, true);
    return task_key;
}

exports.isSyncTask = (task_key) => !!findSyncForTaskKey(task_key);

exports.removeSyncTask = async (task_key) => {
    const found = findSyncForTaskKey(task_key);
    if (!found) return false;
    await found.sync_api.removeSync(found.sync_uid);
    cancelTaskJob(task_key);
    await db_api.removeRecord('tasks', {key: task_key});
    return true;
}

// A sync's only option is its type, which the sync itself keeps.
exports.updateSyncTaskOptions = async (task_key, options) => {
    const found = findSyncForTaskKey(task_key);
    const type = options && typeof options === 'object' ? options['type'] : null;
    if (!found || !found.sync_api.isValidType(type)) return false;
    if (!(await found.sync_api.setType(found.sync_uid, type))) return false;
    await db_api.updateRecord('tasks', {key: task_key}, {'options.type': type}, true);
    return true;
}

if (db_api.database_initialized) {
    exports.setupTasks();
} else {
    db_api.database_initialized_bs.subscribe(init => {
        if (init) exports.setupTasks();
    });
}

exports.executeTask = async (task_key) => {
    const task_definition = getTaskDefinition(task_key);
    if (!task_definition) {
        logger.error(`Task ${task_key} does not exist!`);
        return;
    }
    logger.verbose(`Executing task ${task_key}`);
    await exports.executeRun(task_key);
    if (!task_definition['confirm']) return;
    await exports.executeConfirm(task_key);
    logger.verbose(`Finished executing ${task_key}`);
}

exports.executeRunOnStartup = async (task_key) => {
    if (!getTaskDefinition(task_key)) {
        logger.error(`Task ${task_key} does not exist!`);
        return false;
    }

    await exports.setupTasks();
    const task_state = await db_api.getRecord('tasks', {key: task_key});
    if (!task_state || !task_state['schedule']) {
        logger.verbose(`Skipping startup run for task ${task_key} as it is not scheduled.`);
        return false;
    }

    if (task_state['running'] || task_state['confirming']) {
        logger.verbose(`Skipping startup run for task ${task_key} as it is already in progress.`);
        return false;
    }

    await exports.executeRun(task_key);
    return true;
}

exports.executeRun = async (task_key) => {
    const task_definition = getTaskDefinition(task_key);
    if (!task_definition) {
        logger.error(`Task ${task_key} does not exist!`);
        return;
    }
    logger.verbose(`Running task ${task_key}`);
    await db_api.updateRecord('tasks', {key: task_key}, {error: null})
    // don't set running to true when backup up DB as it will be stick "running" if restored
    if (task_key !== 'backup_local_db') await db_api.updateRecord('tasks', {key: task_key}, {running: true});
    let data = null;
    try {
        data = await task_definition.run();
    } catch (err) {
        // Left running, a task that threw would refuse every later run until a restart.
        logger.error(`Task '${task_key}' failed: ${err && err.message ? err.message : err}`);
        await db_api.updateRecord('tasks', {key: task_key}, {error: err && err.message ? err.message : String(err)});
    }
    await db_api.updateRecord('tasks', {key: task_key}, {data: task_definition['confirm'] ? data : null, last_ran: Date.now()/1000, running: false});
    logger.verbose(`Finished running task ${task_key}`);
    const task_obj = await db_api.getRecord('tasks', {key: task_key});
    if (task_definition['notifyOnFinish'] !== false) await notifications_api.sendTaskNotification(task_obj, false);

    // Only a run that turned something up has anything to act on, the same rule a confirm
    // by hand follows. Confirming nothing threw in the delete task, and since nothing waits
    // on this, the throw took the whole server down. It also downloaded yt-dlp a second
    // time, as its check installs an update itself and leaves nothing behind to confirm.
    if (task_obj['options'] && task_obj['options']['auto_confirm'] && task_obj['data']) {
        exports.executeConfirm(task_key).catch(err => {
            logger.error(`Confirming task '${task_key}' failed: ${err && err.message ? err.message : err}`);
        });
    }
}

exports.executeConfirm = async (task_key) => {
    logger.verbose(`Confirming task ${task_key}`);
    await db_api.updateRecord('tasks', {key: task_key}, {error: null})
    const task_definition = getTaskDefinition(task_key);
    if (!task_definition || !task_definition['confirm']) {
        return false;
    }
    await db_api.updateRecord('tasks', {key: task_key}, {confirming: true});
    const task_obj = await db_api.getRecord('tasks', {key: task_key});
    const data = task_obj['data'];
    try {
        await task_definition.confirm(data);
    } catch (err) {
        // Left confirming, the task refused every later run, by hand or on its schedule,
        // until a restart. Its findings stay, to be confirmed again once the cause is fixed.
        const error_message = err && err.message ? err.message : String(err);
        logger.error(`Confirming task '${task_key}' failed: ${error_message}`);
        await db_api.updateRecord('tasks', {key: task_key}, {confirming: false, error: error_message});
        return false;
    }
    await db_api.updateRecord('tasks', {key: task_key}, {confirming: false, last_confirmed: Date.now()/1000, data: null});
    logger.verbose(`Finished confirming task ${task_key}`);
    if (task_definition['notifyOnFinish'] !== false) await notifications_api.sendTaskNotification(task_obj, false);
    return true;
}

exports.updateTaskSchedule = async (task_key, schedule) => {
    logger.verbose(`Updating schedule for task ${task_key}`);
    const is_fixed_task = typeof task_key === 'string' && Object.hasOwn(TASKS, task_key);
    // A synced playlist's task exists only while its sync does.
    if (!is_fixed_task && !(getTaskDefinition(task_key) && await db_api.getRecord('tasks', {key: task_key}))) {
        logger.error(`Cannot update schedule for unknown task key '${task_key}'.`);
        return false;
    }
    if (is_fixed_task) ensureTaskJobAccessor(task_key);
    // A schedule that can never run, like a single run at a time already gone by, used to
    // be saved all the same, and the task was shown as scheduled with nothing to run it.
    // The schedule it had stays instead.
    const job = schedule ? scheduleJob(task_key, schedule) : null;
    if (schedule && !job) return false;
    await db_api.updateRecord('tasks', {key: task_key}, {schedule: schedule});
    cancelTaskJob(task_key);
    if (job) TASK_JOBS.set(task_key, job);
    return true;
}

async function checkSubscriptions() {
    return await subscriptions_api.checkSubscriptions();
}

// missing files check

async function checkForMissingFiles() {
    const missing_files = [];
    const all_files = await db_api.getRecords('files');
    for (let i = 0; i < all_files.length; i++) {
        const file_to_check = all_files[i];
        const file_exists = fs.existsSync(file_to_check['path']);
        if (!file_exists) missing_files.push(file_to_check['uid']);
    }
    return {uids: missing_files};
}

async function deleteMissingFiles(data) {
    const uids = data['uids'];
    for (let i = 0; i < uids.length; i++) {
        const uid = uids[i];
        await db_api.removeRecord('files', {uid: uid});
    }
    await files_api.refreshAudioOnlyForFiles(uids);
}

// duplicate files check

// With Rename clips on, it also finds the clips Crop file once saved under their video's name.
async function checkForDuplicateFiles() {
    const duplicate_files = await db_api.findDuplicatesByKey('files', 'path');
    const duplicate_uids = duplicate_files.map(duplicate_file => duplicate_file['uid']);
    const task_obj = await db_api.getRecord('tasks', {key: 'duplicate_files_check'});
    if (!(task_obj && task_obj['options'] && task_obj['options']['rename_clips'])) return {uids: duplicate_uids};
    return {uids: duplicate_uids, clips: await files_api.findMisnamedClips(duplicate_uids)};
}

async function removeDuplicates(data) {
    for (let i = 0; i < data['uids'].length; i++) {
        await db_api.removeRecord('files', {uid: data['uids'][i]});
    }
    await files_api.refreshAudioOnlyForFiles(data['uids']);

    // Each is checked again first, so confirming twice, or late, renames nothing twice.
    const clip_uids = Array.isArray(data['clips']) ? data['clips'] : [];
    let failed_count = 0;
    for (const clip_uid of clip_uids) {
        if (await files_api.renameMisnamedClip(clip_uid) === false) failed_count++;
    }
    if (failed_count > 0) throw new Error(`Could not rename ${failed_count} of ${clip_uids.length} clips. The log says why.`);
}

// auto delete files

async function checkForAutoDeleteFiles() {
    const task_obj = await db_api.getRecord('tasks', {key: 'delete_old_files'});
    const options = task_obj['options'] || {};
    const threshold = options['threshold_days'];
    // A negative age put the cutoff in the future, and every file in the library is older than that.
    const threshold_days = Number(threshold);
    if (!threshold || !(threshold_days > 0)) {
        const error_message = threshold
            ? `Failed to do delete check because '${threshold}' is not a number of days above zero!`
            : 'Failed to do delete check because no limit was set!';
        logger.error(error_message);
        await db_api.updateRecord('tasks', {key: 'delete_old_files'}, {error: error_message})
        return null;
    }
    const delete_older_than_timestamp = Date.now() - threshold_days*86400*1000;
    const filter = {registered: {$lt: delete_older_than_timestamp}};
    // Named for what it first did on its own: blacklist the subscription files among what was
    // deleted. It read as keeping the task to those files, and with it on a run deleted every
    // old file in the library, however it was downloaded.
    if (options['blacklist_subscription_files']) filter['sub_id'] = {$ne: null};
    const files = (await db_api.getRecords('files', filter))
    const files_to_remove = files.map(file => {return {uid: file.uid, sub_id: file.sub_id}});
    return {files_to_remove: files_to_remove};
}

async function autoDeleteFiles(data) {
    const task_obj = await db_api.getRecord('tasks', {key: 'delete_old_files'});
    const options = task_obj['options'] || {};
    if (data['files_to_remove']) {
        // A run made before the task was kept to subscription files found the others as well.
        const files_to_remove = options['blacklist_subscription_files']
            ? data['files_to_remove'].filter(file_to_remove => file_to_remove['sub_id'])
            : data['files_to_remove'];
        logger.info(`Removing ${files_to_remove.length} old files!`);
        for (let i = 0; i < files_to_remove.length; i++) {
            const file_to_remove = files_to_remove[i];
            // The subscription-only option used to be read off the file, which never has it,
            // so a deleted video left its subscription's archive and came back with the next check.
            const blacklist = !!(options['blacklist_files'] || (file_to_remove['sub_id'] && options['blacklist_subscription_files']));
            await files_api.deleteFile(file_to_remove['uid'], blacklist);
        }
    }
}

async function rebuildDB() {
    await db_api.backupDB();
    let subs_to_add = await guessSubscriptions(false);
    subs_to_add = subs_to_add.concat(await guessSubscriptions(true));
    const users_to_add = await guessUsers();
    for (const user_to_add of users_to_add) {
        const usersFileFolder = config_api.getConfigItem('ytdl_users_base_path');
        
        const user_exists = await db_api.getRecord('users', {uid: user_to_add});
        if (!user_exists) {
            await auth_api.registerUser(user_to_add, user_to_add, 'password');
            logger.info(`Regenerated user ${user_to_add}`);
        }
        
        const user_channel_subs = await guessSubscriptions(false, path.join(usersFileFolder, user_to_add), user_to_add);
        const user_playlist_subs = await guessSubscriptions(true, path.join(usersFileFolder, user_to_add), user_to_add);
        subs_to_add = subs_to_add.concat(user_channel_subs, user_playlist_subs);
    }

    for (const sub_to_add of subs_to_add) {
        const sub_exists = !!(await subscriptions_api.getSubscriptionByName(sub_to_add['name'], sub_to_add['user_uid']));
        // TODO: we shouldn't be creating this here
        const new_sub = Object.assign({}, sub_to_add, {paused: true});
        if (!sub_exists) {
            await subscriptions_api.subscribe(new_sub, sub_to_add['user_uid'], true);
            logger.info(`Regenerated subscription ${sub_to_add['name']}`);
        }
    }

    logger.info(`Importing unregistered files`);
    await files_api.importUnregisteredFiles();
}

const guessUsers = async () => {
    const usersFileFolder = config_api.getConfigItem('ytdl_users_base_path');
    const userPaths = await utils.getDirectoriesInDirectory(usersFileFolder);
    return userPaths.map(userPath => path.basename(userPath));
}

const guessSubscriptions = async (isPlaylist, basePath = null) => {
    const guessed_subs = [];
    const subscriptionsFileFolder = config_api.getConfigItem('ytdl_subscriptions_base_path');

    const subsSubPath = basePath ? path.join(basePath, 'subscriptions') : subscriptionsFileFolder;
    const subsPath = path.join(subsSubPath, isPlaylist ? 'playlists' : 'channels');

    const subs = (await utils.getDirectoriesInDirectory(subsPath))
        .concat(await utils.getDirectoriesInDirectory(path.join(subsPath, '.metadata')));
    for (const subPath of subs) {
        const sub_backup_path = path.join(subPath, CONSTS.SUBSCRIPTION_BACKUP_PATH);
        if (!fs.existsSync(sub_backup_path)) continue;

        try {
            const sub_backup = fs.readJSONSync(sub_backup_path)
            delete sub_backup['_id'];
            if (!guessed_subs.some(guessed_sub => guessed_sub.id === sub_backup.id)) {
                guessed_subs.push(sub_backup);
            }
        } catch(err) {
            logger.warn(`Failed to reimport subscription in path ${subPath}`)
            logger.warn(err);
        }
    }

    return guessed_subs;
}

/*************************************************
 * When a task's schedule next fires, as a Date,
 * or null when it has no schedule.
 *
 * croner calls this nextRun(). node-schedule, which
 * it replaced, called it nextInvocation(), and the
 * callers were never moved over -- so every
 * scheduled task reported no next run at all. Both
 * names are accepted here so neither scheduler can
 * go quiet again.
 ************************************************/
exports.getNextRun = (task_key) => {
    const job = TASK_JOBS.get(task_key);
    if (!job) return null;
    if (typeof job.nextRun === 'function') return job.nextRun();
    if (typeof job.nextInvocation === 'function') return job.nextInvocation();
    return null;
}

exports.TASKS = TASKS;
exports.getTaskDefinition = getTaskDefinition;
exports.buildCronPattern = buildCronPattern;
