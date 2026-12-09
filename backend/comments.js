// Comments on library video and audio, read from the source with yt-dlp and saved in each
// file's metadata sidecar. They are retrieved for new downloads, by the Retrieve comments
// task, and on demand from the player, which can also page past what is saved.
//
// yt-dlp cannot start part way down a comment section, so every retrieval reads from the top.
// A page past the saved comments therefore also refreshes them, before handing out the rest.
const fs = require('fs-extra');
const path = require('path');
const config_api = require('./config');
const db_api = require('./db');
const youtubedl_api = require('./youtube-dl');
const media_sidecar = require('./media-sidecar');
const logger = require('./logger');

const TASK_KEY = 'retrieve_comments';
const CACHE_VERSION = 1;
const MAX_COMMENTS = 10000;
// Replies kept under one comment, so that a long thread cannot use up the whole limit.
const REPLIES_PER_THREAD = 10;
// The least a page past the saved comments adds, however few are saved.
const MIN_PAGE_SIZE = 20;
const MAX_TEXT_LENGTH = 20000;
const FETCH_TIMEOUT_MS = 10 * 60 * 1000;
// Retrievals asked for from the player run beside each other, so only a few at once.
const MAX_PLAYER_JOBS = 3;
// How long a finished retrieval is kept for the player that asked to collect it.
const JOB_RETENTION_MS = 5 * 60 * 1000;

// exclude_spotify leaves out the tracks of synced Spotify playlists, exclude_youtube_music the
// videos of synced YouTube Music playlists, and either lets the player show an audio one as music.
const DEFAULT_OPTIONS = Object.freeze({update_existing: false, max_comments: 100, include_threads: true, delete_all: false,
    exclude_spotify: false, exclude_youtube_music: false});

// The sites yt-dlp can read comments from. Only some heed a limit, YouTube among them; what
// the others send is cut to it afterwards.
const COMMENT_HOSTS = [
    'youtube.com', 'youtu.be', 'youtube-nocookie.com',
    'soundcloud.com',
    'bilibili.com', 'bilibili.tv', 'biliintl.com',
    'instagram.com',
    'patreon.com',
    'rokfin.com',
    'gamejolt.com',
    'mixch.tv',
    'nicochannel.jp',
    'player.pia-live.jp',
    'banned.video'
];

// The global custom args that decide how a source is reached. The rest shape downloads, which
// this is not, and some would write files.
const NETWORK_ARGS_WITH_VALUES = new Set(['--proxy', '--source-address', '--socket-timeout', '--sleep-requests']);
const NETWORK_FLAGS = new Set(['-4', '-6', '--force-ipv4', '--force-ipv6']);

// Retrievals under way or waiting their turn, and those a player asked about that finished a
// short while ago, by file and page.
const jobs = new Map();
// New downloads waiting for their comments, taken one at a time.
const download_queue = [];
let draining = false;
let drain_done = null;
let active_run = null;

exports.TASK_KEY = TASK_KEY;
exports.DEFAULT_OPTIONS = DEFAULT_OPTIONS;
exports.MAX_COMMENTS = MAX_COMMENTS;

exports.isEnabled = () => config_api.getConfigItem('ytdl_enable_comments') === true;

exports.isInteractiveScrollAllowed = () => exports.isEnabled()
    && config_api.getConfigItem('ytdl_allow_interactive_comment_scroll') === true;

exports.supportsSource = (url) => {
    if (typeof url !== 'string') return false;
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return COMMENT_HOSTS.some(known => host === known || host.endsWith(`.${known}`));
};

exports.readOptions = (options = {}) => {
    const max_comments = Number(options?.max_comments ?? DEFAULT_OPTIONS.max_comments);
    if (!Number.isSafeInteger(max_comments) || max_comments < 1 || max_comments > MAX_COMMENTS) {
        throw new Error(`Max comments per video must be between 1 and ${MAX_COMMENTS}.`);
    }
    return {
        max_comments,
        include_threads: options?.include_threads !== false,
        update_existing: options?.update_existing === true,
        delete_all: options?.delete_all === true,
        exclude_spotify: options?.exclude_spotify === true,
        exclude_youtube_music: options?.exclude_youtube_music === true
    };
};

// Retrievals made outside the task use its options too.
async function readTaskOptions() {
    const task = await db_api.getRecord('tasks', {key: TASK_KEY});
    return exports.readOptions(task?.options);
}

// Whether a synced YouTube playlist is a YouTube Music one, which the sync decides from the link
// it was last synced from.
exports.isYouTubeMusicSync = async (sync_uid) => {
    if (typeof sync_uid !== 'string' || !sync_uid) return false;
    const sync = await db_api.getRecord('youtube_playlists', {uid: sync_uid});
    return sync?.youtube_music === true;
};

// Whether the task leaves out a library playlist's files: those of a synced Spotify playlist, or
// of a synced YouTube Music playlist. The options are read on their own, so that a limit the
// task would refuse does not change how a playlist plays.
exports.excludesPlaylist = async (playlist) => {
    if (!playlist || (!playlist.source_spotify_uid && !playlist.source_youtube_uid)) return false;
    const task = await db_api.getRecord('tasks', {key: TASK_KEY});
    if (playlist.source_spotify_uid) return task?.options?.exclude_spotify === true;
    return task?.options?.exclude_youtube_music === true && await exports.isYouTubeMusicSync(playlist.source_youtube_uid);
};

// The files of the tracks the options leave out, of every synced Spotify playlist and of every
// synced YouTube Music playlist.
exports.excludedFileUids = async (options) => {
    const syncs = [];
    if (options.exclude_spotify) syncs.push(...await db_api.getRecords('spotify_playlists', null, false, null, null, ['tracks']));
    if (options.exclude_youtube_music) {
        const youtube_syncs = await db_api.getRecords('youtube_playlists', null, false, null, null, ['tracks', 'youtube_music']);
        syncs.push(...youtube_syncs.filter(sync => sync.youtube_music === true));
    }
    const uids = new Set();
    for (const sync of syncs) {
        for (const track of Array.isArray(sync.tracks) ? sync.tracks : []) {
            if (track?.file_uid) uids.add(track.file_uid);
        }
    }
    return uids;
};

// Whether the options leave out a new download, made for a synced Spotify or YouTube playlist.
async function excludesDownload(options, {spotify, youtube_sync_uid}) {
    if (spotify) return options.exclude_spotify;
    return !!youtube_sync_uid && options.exclude_youtube_music && await exports.isYouTubeMusicSync(youtube_sync_uid);
}

function pickNetworkArgs(custom_args) {
    if (typeof custom_args !== 'string' || !custom_args) return [];
    const args = custom_args.split(',,');
    const picked = [];
    for (let i = 0; i < args.length; i++) {
        const name = args[i].split('=')[0];
        if (NETWORK_FLAGS.has(args[i])) picked.push(args[i]);
        else if (NETWORK_ARGS_WITH_VALUES.has(name)) {
            if (args[i].includes('=')) picked.push(args[i]);
            else if (i + 1 < args.length) picked.push(args[i], args[++i]);
        }
    }
    return picked;
}

exports.buildArgs = async ({limit, include_threads}) => {
    // yt-dlp's limits: all comments, top-level ones, replies, replies per thread, depth.
    const replies = include_threads ? `all,${REPLIES_PER_THREAD}` : '0,0,1';
    const args = [
        '--skip-download', '--ignore-no-formats-error', '--no-playlist', '--flat-playlist',
        '--write-comments', '--dump-single-json', '--no-warnings',
        // YouTube's Top comments. yt-dlp asks for the newest first unless told otherwise.
        '--extractor-args', `youtube:comment_sort=top;max_comments=${limit},all,${replies}`
    ];
    if (config_api.getConfigItem('ytdl_use_cookies') && await fs.pathExists(path.join(__dirname, 'appdata', 'cookies.txt'))) {
        args.push('--cookies', path.join('appdata', 'cookies.txt'));
    }
    args.push(...pickNetworkArgs(config_api.getConfigItem('ytdl_custom_args')));
    // Required here, as the downloader requires this module.
    return require('./downloader').appendYtDlpImpersonationArgs(args, 'yt-dlp');
};

function normalizeComment(raw) {
    if (!raw || (typeof raw.id !== 'string' && typeof raw.id !== 'number') || typeof raw.text !== 'string') return null;
    const number = value => Number.isFinite(value) ? value : null;
    return {
        id: String(raw.id),
        parent: raw.parent && raw.parent !== 'root' ? String(raw.parent) : null,
        text: raw.text.slice(0, MAX_TEXT_LENGTH),
        author: typeof raw.author === 'string' ? raw.author : '',
        author_is_uploader: raw.author_is_uploader === true,
        author_is_verified: raw.author_is_verified === true,
        is_pinned: raw.is_pinned === true,
        is_favorited: raw.is_favorited === true,
        like_count: number(raw.like_count),
        // An estimate, worked out by yt-dlp from wording such as "2 years ago".
        timestamp: number(raw.timestamp),
        edited: typeof raw._time_text === 'string' && raw._time_text.includes('(edited)')
    };
}

// In the order the source ranked them, each id once.
exports.normalizeComments = (raw_comments = []) => {
    const by_id = new Map();
    for (const raw of raw_comments) {
        const comment = normalizeComment(raw);
        if (comment && !by_id.has(comment.id)) by_id.set(comment.id, comment);
    }
    return [...by_id.values()];
};

function validCache(cache) {
    return cache?.version === CACHE_VERSION && Array.isArray(cache.items) && cache.items.length > 0;
}

exports.readCachedComments = async (file) => {
    const {metadata} = await media_sidecar.readMetadata(file);
    const cache = metadata.ytdl_material?.comments;
    return validCache(cache) ? cache : null;
};

async function writeCachedComments(file, cache) {
    await media_sidecar.updateMetadata(file, metadata => {
        metadata.ytdl_material = {...metadata.ytdl_material, comments: cache};
    });
}

// Resolves whether there were any to delete.
exports.deleteCachedComments = async (file) => {
    return await media_sidecar.updateMetadata(file, metadata => {
        if (!metadata.ytdl_material?.comments) return false;
        delete metadata.ytdl_material.comments;
        if (Object.keys(metadata.ytdl_material).length === 0) delete metadata.ytdl_material;
    });
};

function describeFailure(err) {
    const output = String(err?.stderr || err?.message || err || '');
    const line = output.split(/\r?\n/).find(candidate => candidate.startsWith('ERROR:'));
    if (!line) return 'yt-dlp could not retrieve the comments. See the server log for details.';
    // Shown to whoever asked. A proxy address from the custom args can carry a password.
    return line.slice('ERROR:'.length).trim().replace(/\/\/[^/\s@'"]+@/g, '//***@');
}

async function fetchFromSource(file, {limit, include_threads}) {
    const args = await exports.buildArgs({limit, include_threads});
    const {child_process, callback} = await youtubedl_api.runYoutubeDL(file.url, args, null, 'yt-dlp');
    let timed_out = false;
    const timer = setTimeout(() => {
        timed_out = true;
        youtubedl_api.killYoutubeDLProcess(child_process);
    }, FETCH_TIMEOUT_MS);
    let parsed_output, err;
    try {
        ({parsed_output, err} = await callback);
    } finally {
        clearTimeout(timer);
    }
    if (timed_out) throw new Error('The comments took too long to retrieve.');
    const info = parsed_output?.[0];
    if (!info) throw new Error(describeFailure(err));
    // yt-dlp leaves the list out when comments are turned off or the source has none to give.
    if (!Array.isArray(info.comments)) return {available: false, comments: [], received: 0};
    return {available: true, comments: exports.normalizeComments(info.comments).slice(0, limit), received: info.comments.length};
}

// Page 1 is what gets saved. Each later page reads that far again and further, saving the top
// afresh: the saved comments keep their size, and everything past them is only handed back.
async function retrievePage(file, page, options) {
    if (!exports.supportsSource(file.url)) throw new Error('Comments cannot be retrieved from this source.');
    // Fails before anything is asked of the source if the result could not be saved.
    const {metadata} = await media_sidecar.readMetadata(file);
    const cache = page > 1 && validCache(metadata.ytdl_material?.comments) ? metadata.ytdl_material.comments : null;
    const cache_size = cache?.max_comments ?? options.max_comments;
    const include_threads = cache?.include_threads ?? options.include_threads;
    const limit = Math.min(cache_size + (page - 1) * Math.max(cache_size, MIN_PAGE_SIZE), MAX_COMMENTS);

    const {available, comments, received} = await fetchFromSource(file, {limit, include_threads});
    let fetched_at = null;
    // Nothing coming back is no reason to throw away what was saved before.
    if (comments.length > 0) {
        const current = await db_api.getRecord('files', {uid: file.uid});
        if (!current || current.path !== file.path) throw new Error('The file changed while its comments were being retrieved.');
        fetched_at = new Date().toISOString();
        await writeCachedComments(current, {version: CACHE_VERSION, sort: 'top', fetched_at,
            max_comments: cache_size, include_threads, items: comments.slice(0, cache_size)});
    }
    return {available, comments, fetched_at, has_more: received >= limit && limit < MAX_COMMENTS};
}

const jobKey = (uid, page) => `${uid}:${page}`;

function pruneJobs() {
    const now = Date.now();
    for (const [key, job] of jobs) {
        if (job.finished && now - job.finished > JOB_RETENTION_MS) jobs.delete(key);
    }
}

function createJob(uid, page) {
    const job = {uid, page, player: false, started: false, status: 'running'};
    job.done = new Promise(resolve => { job.settle = resolve; });
    jobs.set(jobKey(uid, page), job);
    return job;
}

// Never rejects: how it went is kept on the job.
async function runJob(file, job, options) {
    job.started = true;
    try {
        Object.assign(job, await retrievePage(file, job.page, options), {status: 'complete'});
    } catch (error) {
        Object.assign(job, {status: 'failed', error: error.message});
        logger.warn(`Could not retrieve the comments of file ${file.uid}: ${error.message}`);
    } finally {
        job.finished = Date.now();
        // Kept only for a player to collect. A run over the whole library would otherwise hold
        // on to every comment it read.
        const key = jobKey(job.uid, job.page);
        if (!job.player && jobs.get(key) === job) jobs.delete(key);
        job.settle(job);
    }
}

// Drops a job still waiting its turn.
function dropJob(job) {
    const key = jobKey(job.uid, job.page);
    if (jobs.get(key) === job) jobs.delete(key);
    job.status = 'dropped';
    job.settle(job);
}

// Joins a retrieval of the same page already under way. One still waiting its turn behind
// other downloads is started now.
function startJob(file, page, options, player = false) {
    let job = jobs.get(jobKey(file.uid, page));
    if (job?.status !== 'running') job = createJob(file.uid, page);
    if (player) job.player = true;
    if (!job.started) runJob(file, job, options);
    return job;
}

/**
 * Starts retrieving a file's comments for the player. Resolves once it has started, and
 * refuses, saying why, before anything is asked of the source. getStatus says how it goes.
 */
exports.retrieve = async (file, page = 1) => {
    if (!exports.isEnabled()) throw new Error('Comments are disabled.');
    if (!Number.isSafeInteger(page) || page < 1) throw new Error('Invalid comment page.');
    if (page > 1 && !exports.isInteractiveScrollAllowed()) throw new Error('Interactive comment scrolling is disabled.');
    if (!exports.supportsSource(file.url)) throw new Error('Comments cannot be retrieved from this source.');
    const options = await readTaskOptions();

    pruneJobs();
    const existing = jobs.get(jobKey(file.uid, page));
    const joins = existing?.status === 'running' && existing.started;
    if (!joins && [...jobs.values()].filter(job => job.player && job.status === 'running').length >= MAX_PLAYER_JOBS) {
        throw new Error('Too many comments are being retrieved at once. Try again when one finishes.');
    }
    return {finished: startJob(file, page, options, true).done};
};

// How a retrieval is going, or null when none is under way or recently finished.
exports.getStatus = (uid, page = 1) => {
    pruneJobs();
    const job = jobs.get(jobKey(uid, page));
    if (!job) return null;
    if (job.status !== 'complete') return {status: job.status, error: job.error ?? null};
    return {status: job.status, error: null, available: job.available, comments: job.comments,
        fetched_at: job.fetched_at, has_more: job.has_more};
};

exports.isRetrieving = (uid) => [...jobs.values()].some(job => job.uid === uid && job.status === 'running');

// What the player shows for a file. A sidecar that cannot be read just means no comments.
exports.describeFile = async (file) => {
    let cache = null;
    try {
        cache = await exports.readCachedComments(file);
    } catch (error) {
        logger.verbose(`Could not read the comments of file ${file.uid}: ${error.message}`);
    }
    return {comments: cache?.items ?? [], fetched_at: cache?.fetched_at ?? null,
        supported: exports.supportsSource(file.url), retrieving: exports.isRetrieving(file.uid)};
};

async function drainDownloadQueue() {
    try {
        while (download_queue.length > 0) {
            const {file, job, sync} = download_queue.shift();
            // The player may have asked for it in the meantime.
            if (job.started || job.status !== 'running') continue;
            if (!exports.isEnabled()) {
                dropJob(job);
                continue;
            }
            try {
                const options = await readTaskOptions();
                if (await excludesDownload(options, sync)) {
                    dropJob(job);
                    continue;
                }
                if (!job.started) await runJob(file, job, options);
            } catch (error) {
                logger.warn(`Could not retrieve the comments of file ${file.uid}: ${error.message}`);
                dropJob(job);
            }
        }
    } finally {
        draining = false;
    }
}

/**
 * Retrieves the comments of a newly downloaded file, when that is turned on. The download does
 * not wait for it. Returns the queue's progress, for tests, or null when nothing was queued.
 * spotify: the file is a track a synced Spotify playlist downloaded; youtube_sync_uid: the
 * synced YouTube playlist that downloaded it. The task's options may leave either out. They are
 * read when its turn comes.
 */
exports.queueForDownload = (file, {spotify = false, youtube_sync_uid = null} = {}) => {
    if (!exports.isEnabled() || config_api.getConfigItem('ytdl_auto_retrieve_comments') !== true) return null;
    if (!file?.uid || !exports.supportsSource(file.url) || jobs.get(jobKey(file.uid, 1))?.status === 'running') return null;
    download_queue.push({file, job: createJob(file.uid, 1),
        sync: {spotify: spotify === true, youtube_sync_uid: typeof youtube_sync_uid === 'string' ? youtube_sync_uid : null}});
    if (!draining) {
        // Set first: a queue with nothing left to wait for would otherwise finish before this.
        draining = true;
        drain_done = drainDownloadQueue();
    }
    return drain_done;
};

async function deleteAllComments() {
    // Switched off before anything is deleted, so that a run cut short cannot leave a schedule
    // deleting comments again.
    await db_api.updateRecord('tasks', {key: TASK_KEY}, {'options.delete_all': false}, true);
    // Nothing waiting or under way may put comments back afterwards.
    for (const {job} of download_queue.splice(0)) {
        if (!job.started) dropJob(job);
    }
    await Promise.all([...jobs.values()].filter(job => job.status === 'running').map(job => job.done));

    const result = {deleted: 0, failed: 0};
    for (const file of [...await db_api.getRecords('files')]) {
        // A file that is gone shows no comments to delete.
        if (!file.path || !await fs.pathExists(file.path)) continue;
        try {
            if (await exports.deleteCachedComments(file)) result.deleted++;
        } catch (error) {
            result.failed++;
            logger.warn(`Could not delete the comments of file ${file.uid}: ${error.message}`);
        }
    }
    // A finished retrieval must not hand a player back what was just deleted.
    for (const [key, job] of jobs) {
        if (job.status !== 'running') jobs.delete(key);
    }
    await db_api.updateRecord('tasks', {key: TASK_KEY}, {result});
    logger.info(`Retrieve comments: deleted the comments of ${result.deleted} file(s), ${result.failed} failed.`);
    if (result.failed) throw new Error(`The comments of ${result.failed} file(s) could not be deleted. See the server log for details.`);
    return result;
}

async function run() {
    if (!exports.isEnabled()) return null;
    await db_api.updateRecord('tasks', {key: TASK_KEY}, {result: null});
    const options = await readTaskOptions();
    if (options.delete_all) return await deleteAllComments();

    const result = {retrieved: 0, updated: 0, skipped: 0, empty: 0, failed: 0};
    const excluded_uids = await exports.excludedFileUids(options);
    for (const file of [...await db_api.getRecords('files')]) {
        if (!exports.isEnabled()) break;
        // Unsupported sources are left alone, as is a file already being retrieved, and with
        // Spotify or YouTube Music playlists left out, their tracks.
        if (!exports.supportsSource(file.url) || exports.isRetrieving(file.uid) || excluded_uids.has(file.uid)) {
            result.skipped++;
            continue;
        }
        let cache;
        try {
            cache = await exports.readCachedComments(file);
        } catch (error) {
            logger.verbose(`Skipping the comments of file ${file.uid}: ${error.message}`);
            result.skipped++;
            continue;
        }
        if (cache && !options.update_existing) {
            result.skipped++;
            continue;
        }
        const job = await startJob(file, 1, options).done;
        if (job.status === 'failed') result.failed++;
        else if (job.comments.length === 0) result.empty++;
        else if (cache) result.updated++;
        else result.retrieved++;
    }
    await db_api.updateRecord('tasks', {key: TASK_KEY}, {result});
    logger.info(`Retrieve comments: ${result.retrieved} retrieved, ${result.updated} updated, ${result.empty} without comments, `
        + `${result.skipped} skipped, ${result.failed} failed.`);
    // Videos get removed or made private, so some failing is normal. All of them failing is not.
    if (result.failed && !result.retrieved && !result.updated && !result.empty) {
        throw new Error(`Comments could not be retrieved for any of ${result.failed} file(s). See the server log for details.`);
    }
    return result;
}

// A task can be started by HTTP and cron at the same moment, so the run is claimed first.
exports.run = () => {
    if (!active_run) active_run = run().finally(() => { active_run = null; });
    return active_run;
};
