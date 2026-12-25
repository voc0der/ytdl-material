const fs = require('fs-extra');
const { v4: uuid } = require('uuid');
const path = require('path');
const NodeID3 = require('node-id3')
const Mutex = require('async-mutex').Mutex;

const logger = require('./logger');
const youtubedl_api = require('./youtube-dl');
const config_api = require('./config');
const twitch_api = require('./twitch');
const { create } = require('xmlbuilder2');
const categories_api = require('./categories');
const utils = require('./utils');
const codecs = require('./codecs');
const db_api = require('./db');
const files_api = require('./files');
const notifications_api = require('./notifications');
const hooks_api = require('./hooks');
const archive_api = require('./archive');
const cut_audio = require('./cut-audio');
const comments_api = require('./comments');

const mutex = new Mutex();
const playlist_batch_finalization_mutex = new Mutex();
const duplicate_retry_mutex = new Mutex();
const output_path_mutex = new Mutex();
let should_check_downloads = true;

const download_to_child_process = {};
const active_progress_checks = new Set();
const output_progress_by_download = new Map();
const DEFAULT_PLAYLIST_CHUNK_SIZE = 20;
const MAX_AUTOMATIC_PLAYLIST_CHUNKS = Math.max(1, Number(process.env.ytdl_max_playlist_chunks || process.env.YTDL_MAX_PLAYLIST_CHUNKS) || 20);
const MAX_EXCLUSIVE_PLAYLIST_CONCURRENCY_CAP = 5;
const PLAYLIST_RANGE_ARG_KEYS = ['--playlist-items', '--playlist-start', '--playlist-end', '--max-downloads'];
const YOUTUBE_CHANNEL_TAB_SEGMENTS = new Set(['featured', 'videos', 'shorts', 'streams', 'live', 'playlists', 'community', 'about']);
const DEFAULT_PROGRESS_CHECK_INTERVAL_MS = 1000;
const FAST_PROGRESS_CHECK_INTERVAL_MS = 250;
const FAST_PROGRESS_SIZE_THRESHOLD_BYTES = 100 * 1024 * 1024;
const DOWNLOAD_QUEUE_CHECK_PROJECTION_FIELDS = Object.freeze([
    'uid',
    'timestamp_start',
    'paused',
    'finished',
    'running',
    'finished_step',
    'step_index',
    'retry_at',
    'sub_id',
    'url',
    'type',
    'user_uid',
    'options.playlistExclusive',
    'options.playlistChunkRange',
    'options.playlistBatchId',
    'options.ui_uid',
    'options.additionalArgs',
    'options.customArgs',
    'options.channelSearchPlaylist',
    'options.concurrentQueueGroupKey',
    'options.concurrentQueueGroupLimit'
]);
// Match terminal escape sequences so persisted downloader errors contain plain text.
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_SEQUENCE_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const MAX_PERSISTED_DOWNLOAD_ERROR_LENGTH = 8 * 1024;
const DOWNLOAD_ERROR_TRUNCATION_MARKER = '\n...[download error truncated]...\n';
const DEFAULT_INVALID_FILENAME_CHARS = '\\/:*?"<>|';
const METADATA_FIELDS_FOR_FILENAME_SANITIZATION = 'title,fulltitle,playlist_title,uploader,channel,series,chapter,album,artist';
const DEFAULT_YTDLP_IMPERSONATION_ARG = '--impersonate=';
const SKIPPABLE_SUBSCRIPTION_DOWNLOAD_ERROR_TYPES = new Set(['join_only', 'no_output', 'no_downloadable_items']);
const SKIPPABLE_SUBSCRIPTION_DOWNLOAD_ERROR_TEXT = [
    'join this channel',
    'members-only',
    'member-only',
    'private video',
    'this video is unavailable',
    'video unavailable',
    'has been removed',
    'premieres in',
    'this live event will begin',
    'no output received for video download'
];
const TRANSIENT_SUBSCRIPTION_DOWNLOAD_ERROR_TEXT = [
    'premieres in',
    'this live event will begin'
];
// yt-dlp solves the site's JavaScript challenges in a runtime of its own, such as Deno. When
// something kills that process (a negative return code, often -9 from the out-of-memory killer
// while several downloads run), the formats it was solving for are missing and the step fails.
// The video is fine, and the same step works a little later.
const JS_RUNTIME_KILLED_PATTERN = /\[jsc\][^\n]*?Error running \S+ process \(returncode: -\d+\)/i;
// What the downloader says when it cannot have this video at all, from this server, however
// often it tries. A playlist sync that found the video by searching looks for another.
const UNPLAYABLE_VIDEO_ERROR_TEXT = [
    'video unavailable',
    'this video is unavailable',
    'this video is not available',
    'no longer available',
    'private video',
    'has been removed',
    'not made this video available in your country',
    'not available in your country',
    'join this channel',
    'members-only',
    'member-only',
    'sign in to confirm your age'
];
const SUBSCRIPTION_REFRESH_QUEUED_PHASE = 'queued';
const SUBSCRIPTION_REFRESH_COMPLETE_PHASE = 'complete';
let filename_sanitization_non_ytdlp_warned = false;
let last_download_queue_start_at = 0;
let check_downloads_in_progress = false;

function truncateDownloadError(error_message = '') {
    let normalized_message = error_message === null || error_message === undefined
        ? ''
        : String(error_message);

    if (normalized_message.length > MAX_PERSISTED_DOWNLOAD_ERROR_LENGTH) {
        const available_length = MAX_PERSISTED_DOWNLOAD_ERROR_LENGTH - DOWNLOAD_ERROR_TRUNCATION_MARKER.length;
        const leading_length = Math.floor(available_length / 4);
        const trailing_length = available_length - leading_length;
        normalized_message = normalized_message.slice(0, leading_length)
            + DOWNLOAD_ERROR_TRUNCATION_MARKER
            + normalized_message.slice(-trailing_length);
    }

    // Stripping escape codes only shortens it, so it is still within the limit.
    return normalized_message.replace(ANSI_ESCAPE_SEQUENCE_REGEX, '').trim();
}
exports.truncateDownloadError = truncateDownloadError;
exports.MAX_PERSISTED_DOWNLOAD_ERROR_LENGTH = MAX_PERSISTED_DOWNLOAD_ERROR_LENGTH;
exports.DOWNLOAD_ERROR_TRUNCATION_MARKER = DOWNLOAD_ERROR_TRUNCATION_MARKER.trim();

function getCapturedOutputLength(output = null) {
    if (output === null || output === undefined) return 0;
    if (typeof output === 'string' || Buffer.isBuffer(output)) return output.length;
    return String(output).length;
}

function formatDownloaderError(err, fallback_message = 'Downloader failed without an error message.') {
    if (typeof err === 'string' || Buffer.isBuffer(err)) {
        return truncateDownloadError(err) || fallback_message;
    }

    if (err && typeof err === 'object') {
        // Execa's Error.message contains the command, stdout, and stderr. Persisting it
        // duplicates captured media metadata and can make one queue record enormous.
        // stderr contains yt-dlp's actionable diagnostic, so use it by itself when set.
        const stderr = truncateDownloadError(err.stderr);
        if (stderr) return stderr;

        const short_message = truncateDownloadError(err.shortMessage);
        if (short_message) return short_message;

        const captured_stdout_length = getCapturedOutputLength(err.stdout);
        if (err.message) {
            let message = String(err.message);
            if (captured_stdout_length > 0) {
                const first_line_end = message.search(/\r?\n/);
                if (first_line_end >= 0) message = message.slice(0, first_line_end);
                message = `${message}\nCaptured stdout (${captured_stdout_length} characters) was omitted from this stored error.`;
            }
            return truncateDownloadError(message) || fallback_message;
        }

        if (captured_stdout_length > 0) {
            return truncateDownloadError(
                `The downloader produced no JSON error details. Captured stdout (${captured_stdout_length} characters) was omitted from this stored error.`
            );
        }
    }

    const primitive_message = truncateDownloadError(err);
    return primitive_message && primitive_message !== '[object Object]'
        ? primitive_message
        : fallback_message;
}
exports.formatDownloaderError = formatDownloaderError;

function asFiniteNumber(value, defaultValue = 0) {
    const numeric_value = Number(value);
    return Number.isFinite(numeric_value) ? numeric_value : defaultValue;
}

function parseDelimitedArgs(args_string = '') {
    if (typeof args_string !== 'string' || args_string.trim() === '') return [];
    return args_string.split(',,').map(arg => arg.trim()).filter(arg => arg !== '');
}

function getConfiguredPlaylistChunkSize() {
    return Math.max(1, asFiniteNumber(config_api.getConfigItem('ytdl_playlist_chunk_size'), DEFAULT_PLAYLIST_CHUNK_SIZE));
}
exports.getConfiguredPlaylistChunkSize = getConfiguredPlaylistChunkSize;

function hasArg(args = [], target_arg = '') {
    if (!Array.isArray(args) || !target_arg) return false;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (typeof arg !== 'string') continue;
        if (arg === target_arg || arg.startsWith(`${target_arg}=`)) return true;
    }
    return false;
}

function isYtDlpImpersonationEnabled() {
    return config_api.isYtDlpImpersonationDependencyEnvEnabled()
        && !!config_api.getConfigItem('ytdl_use_ytdlp_impersonation');
}
exports.isYtDlpImpersonationEnabled = isYtDlpImpersonationEnabled;

function appendYtDlpImpersonationArgs(download_args = [], downloader_fork = config_api.getConfigItem('ytdl_default_downloader')) {
    if (!Array.isArray(download_args)) return [];
    if (downloader_fork !== 'yt-dlp') return download_args;
    if (!isYtDlpImpersonationEnabled()) return download_args;
    if (hasArg(download_args, '--impersonate')) return download_args;

    return download_args.concat([DEFAULT_YTDLP_IMPERSONATION_ARG]);
}
exports.appendYtDlpImpersonationArgs = appendYtDlpImpersonationArgs;

function normalizeArchiveExtractor(value = null) {
    if (typeof value !== 'string') return null;
    const normalized_value = value.trim().toLowerCase();
    if (!normalized_value) return null;
    return normalized_value.split(':')[0];
}

function normalizeArchiveId(value = null) {
    if (value === null || value === undefined) return null;
    const normalized_value = String(value).trim();
    return normalized_value || null;
}

function isYouTubeHostname(host = '') {
    return host === 'youtube.com' || host.endsWith('.youtube.com');
}

function extractYouTubeVideoId(url = '') {
    if (typeof url !== 'string' || url.trim() === '') return null;

    try {
        const parsed_url = new URL(url);
        const host = parsed_url.hostname.toLowerCase();
        if (host === 'youtu.be') {
            return normalizeArchiveId(parsed_url.pathname.split('/').filter(Boolean)[0]);
        }
        if (isYouTubeHostname(host)) {
            const watch_id = normalizeArchiveId(parsed_url.searchParams.get('v'));
            if (watch_id) return watch_id;

            const path_match = parsed_url.pathname.match(/\/(?:embed|shorts|live)\/([^/?#]+)/);
            if (path_match) return normalizeArchiveId(path_match[1]);
        }
    } catch {
        const watch_match = url.match(/[?&]v=([^&#]+)/);
        if (watch_match) return normalizeArchiveId(watch_match[1]);

        const short_match = url.match(/youtu\.be\/([^/?#]+)/i);
        if (short_match) return normalizeArchiveId(short_match[1]);
    }

    return null;
}

function isYouTubeLikeValue(value = null) {
    if (typeof value !== 'string' || value.trim() === '') return false;
    try {
        const parsed_url = new URL(value);
        const host = parsed_url.hostname.toLowerCase();
        return host === 'youtu.be' || isYouTubeHostname(host);
    } catch {
        return false;
    }
}

function getArchiveIdentityFromDownload(download = null) {
    if (!download || typeof download !== 'object') return null;

    const prefetched_info_items = Array.isArray(download['prefetched_info'])
        ? download['prefetched_info'].filter(info_item => !!info_item && typeof info_item === 'object')
        : [];
    const candidates = [
        ...prefetched_info_items,
        {
            webpage_url: download['url'],
            url: download['url'],
            title: download['title']
        }
    ];

    for (const candidate of candidates) {
        const candidate_url = candidate['webpage_url'] || candidate['original_url'] || candidate['url'] || download['url'];
        let extractor = normalizeArchiveExtractor(candidate['source_extractor'])
            || normalizeArchiveExtractor(candidate['extractor'])
            || normalizeArchiveExtractor(candidate['extractor_key'])
            || normalizeArchiveExtractor(candidate['ie_key']);

        if (!extractor && isYouTubeLikeValue(candidate_url)) extractor = 'youtube';

        let id = normalizeArchiveId(candidate['source_id'])
            || normalizeArchiveId(candidate['id'])
            || normalizeArchiveId(candidate['display_id']);

        if (!id && extractor === 'youtube') id = extractYouTubeVideoId(candidate_url);

        if (extractor && id) {
            return {
                extractor: extractor,
                id: id,
                title: candidate['title'] || download['title'] || null
            };
        }
    }

    return null;
}

function isSkippableSubscriptionDownloadError(error_message = '', error_type = null) {
    if (SKIPPABLE_SUBSCRIPTION_DOWNLOAD_ERROR_TYPES.has(error_type)) return true;
    if (typeof error_message !== 'string') return false;

    const normalized_message = error_message.toLowerCase();
    return SKIPPABLE_SUBSCRIPTION_DOWNLOAD_ERROR_TEXT.some(error_text => normalized_message.includes(error_text));
}
exports.isSkippableSubscriptionDownloadError = isSkippableSubscriptionDownloadError;

function isTransientSubscriptionDownloadError(error_message = '') {
    if (typeof error_message !== 'string') return false;

    const normalized_message = error_message.toLowerCase();
    return TRANSIENT_SUBSCRIPTION_DOWNLOAD_ERROR_TEXT.some(error_text => normalized_message.includes(error_text));
}

// yt-dlp's warning that the JavaScript runtime was killed, without its WARNING: or anything
// before that on the line, or null when it was not.
function getKilledJsRuntimeLine(error_message = '') {
    if (typeof error_message !== 'string') return null;
    const match = JS_RUNTIME_KILLED_PATTERN.exec(error_message);
    if (!match) return null;
    const line_start = error_message.lastIndexOf('\n', match.index) + 1;
    const line_end = error_message.indexOf('\n', match.index);
    const line = error_message.slice(line_start, line_end === -1 ? undefined : line_end);
    const warning_at = line.lastIndexOf('WARNING:', match.index - line_start);
    return (warning_at === -1 ? line : line.slice(warning_at + 'WARNING:'.length)).trim();
}
exports.getKilledJsRuntimeLine = getKilledJsRuntimeLine;

function isUnplayableVideoError(error_message = '') {
    if (typeof error_message !== 'string') return false;

    const normalized_message = error_message.toLowerCase();
    return UNPLAYABLE_VIDEO_ERROR_TEXT.some(error_text => normalized_message.includes(error_text));
}
exports.isUnplayableVideoError = isUnplayableVideoError;

// How long a download waits before each new try after a failure that passes. It fails as
// usual once these run out. Read through exports, so a test can shorten them.
exports.download_retry_delays_ms = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000];

function isWaitingToRetry(download, now = Date.now()) {
    return Number(download && download['retry_at']) > now;
}

function describeRetryDelay(delay_ms) {
    const seconds = Math.round(delay_ms / 1000);
    if (seconds < 60) return `${seconds} second${seconds === 1 ? '' : 's'}`;
    const minutes = Math.round(seconds / 60);
    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/*************************************************
 * A step that failed for a reason that passes is
 * run again later, as the same download, instead
 * of failing: the step goes back to waiting, and
 * the queue leaves it there until retry_at. The
 * downloader's JavaScript runtime being killed is
 * such a reason. Returns whether a retry was set.
 ************************************************/
async function scheduleDownloadRetry(download, error_message) {
    const reason = getKilledJsRuntimeLine(error_message);
    if (!reason || download['cancelled']) return false;
    const delays = exports.download_retry_delays_ms;
    const retry_count = asNonNegativeInteger(download['retry_count']);
    if (retry_count >= delays.length) return false;

    const delay_ms = delays[retry_count];
    await db_api.updateRecord('download_queue', {uid: download['uid']}, {
        ...getRetryableDownloadStepUpdate(download),
        retry_count: retry_count + 1,
        retry_at: Date.now() + delay_ms,
        retry_reason: reason
    });
    logger.warn(`Download '${download['title'] || download['url']}' failed because the downloader's JavaScript runtime was killed (${reason}). `
        + `Trying again in ${describeRetryDelay(delay_ms)} (retry ${retry_count + 1} of ${delays.length}).`);
    return true;
}

function asNonNegativeInteger(value, default_value = 0) {
    const numeric_value = Number(value);
    if (!Number.isFinite(numeric_value)) return default_value;
    return Math.max(0, Math.floor(numeric_value));
}

function escapeRegexCharacterClassChar(char = '') {
    return String(char).replace(/[\\\]^-]/g, '\\$&');
}

function buildFilenameSanitizationRegexChars(invalid_chars = '') {
    if (typeof invalid_chars !== 'string') return null;
    const unique_chars = [];
    for (const char of invalid_chars) {
        if (!unique_chars.includes(char)) unique_chars.push(char);
    }
    if (unique_chars.length === 0) return null;
    return `[${unique_chars.map(char => escapeRegexCharacterClassChar(char)).join('')}]`;
}

function appendFilenameSanitizationArgs(download_args = [], default_downloader = '') {
    if (!Array.isArray(download_args)) return download_args;
    const replace_invalid_chars = !!config_api.getConfigItem('ytdl_replace_invalid_filename_chars');
    if (!replace_invalid_chars) return download_args;

    if (hasArg(download_args, '--replace-in-metadata') || hasArg(download_args, '--windows-filenames') || hasArg(download_args, '--restrict-filenames')) {
        return download_args;
    }

    if (default_downloader === 'yt-dlp') {
        const configured_invalid_chars = config_api.getConfigItem('ytdl_invalid_filename_chars');
        const invalid_chars = (typeof configured_invalid_chars === 'string' && configured_invalid_chars.length > 0) ? configured_invalid_chars : DEFAULT_INVALID_FILENAME_CHARS;
        const invalid_chars_regex = buildFilenameSanitizationRegexChars(invalid_chars);
        if (!invalid_chars_regex) return download_args;

        const configured_replacement = config_api.getConfigItem('ytdl_invalid_filename_replacement');
        const replacement = configured_replacement === undefined || configured_replacement === null ? '' : String(configured_replacement);
        download_args.push('--replace-in-metadata', METADATA_FIELDS_FOR_FILENAME_SANITIZATION, invalid_chars_regex, replacement);
        return download_args;
    }

    // youtube-dl does not support configurable metadata replacements like yt-dlp.
    download_args.push('--windows-filenames');
    if (!filename_sanitization_non_ytdlp_warned) {
        logger.warn('Custom filename character replacement requires yt-dlp. Falling back to --windows-filenames.');
        filename_sanitization_non_ytdlp_warned = true;
    }

    return download_args;
}
exports.appendFilenameSanitizationArgs = appendFilenameSanitizationArgs;

function appendRealtimeProgressArgs(download_args = [], downloader_fork = config_api.getConfigItem('ytdl_default_downloader')) {
    if (!Array.isArray(download_args)) return [];

    if (downloader_fork !== 'yt-dlp') return download_args;
    if (hasArg(download_args, '--newline')) return download_args;
    if (hasArg(download_args, '--no-progress') || hasArg(download_args, '-q') || hasArg(download_args, '--quiet')) {
        return download_args;
    }

    return download_args.concat(['--newline']);
}
exports.appendRealtimeProgressArgs = appendRealtimeProgressArgs;

function stripANSIEscapeSequences(input = '') {
    if (typeof input !== 'string' || input.length === 0) return '';
    return input.replace(ANSI_ESCAPE_SEQUENCE_REGEX, '');
}

function parseYoutubeDLProgressPercent(progress_line = '') {
    if (typeof progress_line !== 'string' || progress_line.trim() === '') return null;
    const normalized_progress_line = stripANSIEscapeSequences(progress_line).trim();
    if (!normalized_progress_line) return null;

    const primary_match = normalized_progress_line.match(/\[download\]\s*(\d+(?:\.\d+)?)%/i);
    const fallback_match = normalized_progress_line.match(/(\d+(?:\.\d+)?)%\s*(?:of|at|ETA|in|$)/i);
    const selected_match = primary_match || fallback_match;
    if (!selected_match || !selected_match[1]) return null;

    const numeric_percent = Number(selected_match[1]);
    if (!Number.isFinite(numeric_percent)) return null;
    return Math.max(0, Math.min(100, numeric_percent));
}
exports.parseYoutubeDLProgressPercent = parseYoutubeDLProgressPercent;

function parseYoutubeDLPlaylistProgressState(progress_line = '') {
    if (typeof progress_line !== 'string' || progress_line.trim() === '') return null;
    const normalized_progress_line = stripANSIEscapeSequences(progress_line).trim();
    if (!normalized_progress_line) return null;

    const item_state_match = normalized_progress_line.match(/Downloading\s+(?:item|video)\s+(\d+)\s+of\s+(\d+)/i);
    if (!item_state_match || !item_state_match[1] || !item_state_match[2]) return null;

    const current_item_index = asFiniteNumber(item_state_match[1], 0);
    const total_items = asFiniteNumber(item_state_match[2], 0);
    if (current_item_index <= 0 || total_items <= 0) return null;

    return {
        current_item_index: current_item_index,
        total_items: total_items
    };
}
exports.parseYoutubeDLPlaylistProgressState = parseYoutubeDLPlaylistProgressState;

function getOrCreateOutputProgressState(download_uid, total_items = 1) {
    const existing_state = output_progress_by_download.get(download_uid);
    if (existing_state) {
        existing_state.total_items = Math.max(1, asFiniteNumber(existing_state.total_items, 1), asFiniteNumber(total_items, 1));
        if (!Number.isFinite(existing_state.current_item_index) || existing_state.current_item_index <= 0) {
            existing_state.current_item_index = 1;
        }
        return existing_state;
    }

    const normalized_total_items = Math.max(1, asFiniteNumber(total_items, 1));
    const state = {
        last_written_percent: 0,
        current_item_index: 1,
        total_items: normalized_total_items
    };
    output_progress_by_download.set(download_uid, state);
    return state;
}

function buildPlaylistItemProgressFromProcessOutput(existing_items = [], current_item_index = 1, current_item_percent = 0, total_items = 1) {
    if (!Array.isArray(existing_items) || existing_items.length <= 1) return null;

    const normalized_total_items = Math.max(1, asFiniteNumber(total_items, existing_items.length));
    const normalized_item_index = Math.min(normalized_total_items, Math.max(1, asFiniteNumber(current_item_index, 1)));
    const normalized_item_percent = Math.min(99.99, Math.max(0, asFiniteNumber(current_item_percent, 0)));

    return existing_items.map((item, index) => {
        if (!item) return item;

        const item_index = index + 1;
        const previous_item_percent = asFiniteNumber(item['percent_complete'], 0);
        let item_percent_complete = previous_item_percent;
        let status = item['status'] || 'pending';

        if (item_index < normalized_item_index) {
            item_percent_complete = Math.max(100, previous_item_percent);
            status = 'complete';
        } else if (item_index === normalized_item_index) {
            item_percent_complete = Math.max(previous_item_percent, normalized_item_percent);
            status = item_percent_complete >= 99.99 ? 'complete' : 'downloading';
        } else if (status !== 'complete' && item_percent_complete <= 0) {
            status = 'pending';
        }

        return {
            ...item,
            percent_complete: Number(item_percent_complete.toFixed(2)),
            status: status
        };
    });
}

async function updateDownloadPercentFromProcessOutput(download_uid, candidate_percent) {
    if (!download_uid) return false;
    const normalized_candidate_percent = Math.min(99.99, Math.max(0, asFiniteNumber(candidate_percent, 0)));

    const latest_download = await db_api.getRecord('download_queue', {uid: download_uid});
    if (!latest_download || latest_download['finished']) return false;

    const playlist_items = Array.isArray(latest_download['playlist_item_progress']) ? latest_download['playlist_item_progress'] : null;
    const playlist_items_count = playlist_items && playlist_items.length > 1 ? playlist_items.length : 1;
    const progress_state = getOrCreateOutputProgressState(download_uid, playlist_items_count);

    const normalized_total_items = Math.max(1, asFiniteNumber(progress_state.total_items, playlist_items_count));
    const normalized_item_index = Math.min(normalized_total_items, Math.max(1, asFiniteNumber(progress_state.current_item_index, 1)));
    let normalized_overall_percent = normalized_candidate_percent;
    if (playlist_items_count > 1 || normalized_total_items > 1) {
        normalized_overall_percent = (((normalized_item_index - 1) + (normalized_candidate_percent / 100)) / normalized_total_items) * 100;
    }
    normalized_overall_percent = Math.min(99.99, Math.max(0, normalized_overall_percent));

    const current_percent = asFiniteNumber(latest_download['percent_complete'], 0);
    const next_percent = Math.max(current_percent, normalized_overall_percent);
    if (next_percent <= progress_state.last_written_percent + 0.05 && next_percent <= current_percent + 0.01) return false;

    const update_obj = {percent_complete: next_percent.toFixed(2)};
    const playlist_item_progress = buildPlaylistItemProgressFromProcessOutput(
        playlist_items,
        normalized_item_index,
        normalized_candidate_percent,
        normalized_total_items
    );
    if (playlist_item_progress) {
        update_obj['playlist_item_progress'] = playlist_item_progress;
    }

    const update_successful = await db_api.updateRecord('download_queue', {uid: download_uid, finished: false}, update_obj);
    if (update_successful) {
        progress_state.last_written_percent = next_percent;
    }
    return update_successful;
}
exports.updateDownloadPercentFromProcessOutput = updateDownloadPercentFromProcessOutput;

async function ingestDownloadProgressOutputLine(download_uid, output_line = '') {
    if (!download_uid || typeof output_line !== 'string' || output_line.trim() === '') return false;

    const playlist_state = parseYoutubeDLPlaylistProgressState(output_line);
    if (playlist_state) {
        const progress_state = getOrCreateOutputProgressState(download_uid, playlist_state.total_items);
        progress_state.total_items = Math.max(progress_state.total_items, playlist_state.total_items);
        progress_state.current_item_index = Math.min(progress_state.total_items, Math.max(1, playlist_state.current_item_index));
    }

    const parsed_percent = parseYoutubeDLProgressPercent(output_line);
    if (parsed_percent === null || parsed_percent >= 100) return false;
    return await updateDownloadPercentFromProcessOutput(download_uid, parsed_percent);
}
exports.ingestDownloadProgressOutputLine = ingestDownloadProgressOutputLine;

function attachDownloadProgressOutputListeners(download_uid, child_process = null, download = null) {
    if (!download_uid || !child_process || typeof child_process !== 'object') {
        return () => output_progress_by_download.delete(download_uid);
    }

    const initial_playlist_items = download && Array.isArray(download['playlist_item_progress']) ? download['playlist_item_progress'] : [];
    getOrCreateOutputProgressState(download_uid, initial_playlist_items.length > 1 ? initial_playlist_items.length : 1);

    const listeners = [];
    const attach_listener = (stream) => {
        if (!stream || typeof stream.on !== 'function') return;

        let stream_buffer = '';
        const ingest_line = (line = '') => {
            ingestDownloadProgressOutputLine(download_uid, line).catch(() => {});
        };

        const on_data = (chunk) => {
            stream_buffer += chunk.toString();
            const lines = stream_buffer.split(/\r?\n|\r/g);
            stream_buffer = lines.pop() || '';
            for (const line of lines) ingest_line(line);
        };

        const on_end = () => {
            if (!stream_buffer) return;
            ingest_line(stream_buffer);
            stream_buffer = '';
        };

        stream.on('data', on_data);
        stream.on('end', on_end);
        listeners.push({stream: stream, data_handler: on_data, end_handler: on_end});
    };

    attach_listener(child_process.stdout);
    attach_listener(child_process.stderr);

    return () => {
        for (const listener of listeners) {
            if (!listener.stream) continue;
            if (typeof listener.stream.off === 'function') {
                listener.stream.off('data', listener.data_handler);
                listener.stream.off('end', listener.end_handler);
            } else if (typeof listener.stream.removeListener === 'function') {
                listener.stream.removeListener('data', listener.data_handler);
                listener.stream.removeListener('end', listener.end_handler);
            }
        }
        output_progress_by_download.delete(download_uid);
    };
}
exports.attachDownloadProgressOutputListeners = attachDownloadProgressOutputListeners;

function getProgressCheckIntervalMs(download = null) {
    if (!download || typeof download !== 'object') return DEFAULT_PROGRESS_CHECK_INTERVAL_MS;
    if (Array.isArray(download['playlist_item_progress']) && download['playlist_item_progress'].length > 1) {
        return DEFAULT_PROGRESS_CHECK_INTERVAL_MS;
    }

    const expected_file_size = asFiniteNumber(download['expected_file_size'], 0);
    if (expected_file_size > 0 && expected_file_size <= FAST_PROGRESS_SIZE_THRESHOLD_BYTES) {
        return FAST_PROGRESS_CHECK_INTERVAL_MS;
    }
    return DEFAULT_PROGRESS_CHECK_INTERVAL_MS;
}
exports.getProgressCheckIntervalMs = getProgressCheckIntervalMs;

function hasPlaylistRangeArgs(args = []) {
    if (!Array.isArray(args) || args.length === 0) return false;
    return PLAYLIST_RANGE_ARG_KEYS.some(range_arg_key => hasArg(args, range_arg_key));
}

function isLikelyPlaylistURL(url = '') {
    if (typeof url !== 'string' || url.trim() === '') return false;
    try {
        const parsed_url = new URL(url);
        if (parsed_url.searchParams.has('list')) return true;
        return parsed_url.pathname.includes('/playlist');
    } catch {
        return url.includes('list=') || url.includes('/playlist');
    }
}

function getYouTubeChannelDetails(url = '') {
    if (typeof url !== 'string' || url.trim() === '') return null;

    let parsed_url;
    try {
        parsed_url = new URL(url);
    } catch {
        try {
            parsed_url = new URL(`https://${url}`);
        } catch {
            return null;
        }
    }

    const host = parsed_url.hostname.replace(/^www\./, '').toLowerCase();
    const is_youtube_host = host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com';
    if (!is_youtube_host) return null;

    const path_segments = parsed_url.pathname.split('/').filter(Boolean);
    if (path_segments.length === 0) return null;

    const [first_segment, second_segment, third_segment] = path_segments;

    if (first_segment.startsWith('@')) {
        if (second_segment && !YOUTUBE_CHANNEL_TAB_SEGMENTS.has(second_segment)) return null;
        return {
            identifier: decodeURIComponent(first_segment).trim(),
            tab: second_segment || null
        };
    }

    if (!['channel', 'c', 'user'].includes(first_segment) || !second_segment) return null;
    if (third_segment && !YOUTUBE_CHANNEL_TAB_SEGMENTS.has(third_segment)) return null;

    return {
        identifier: decodeURIComponent(second_segment).trim(),
        tab: third_segment || null
    };
}

function isLikelyYouTubeChannelURL(url = '') {
    return !!getYouTubeChannelDetails(url);
}

function getYouTubeChannelSearchDetails(url = '') {
    if (typeof url !== 'string' || url.trim() === '') return null;

    let parsed_url;
    try {
        parsed_url = new URL(url);
    } catch {
        try {
            parsed_url = new URL(`https://${url}`);
        } catch {
            return null;
        }
    }

    const host = parsed_url.hostname.replace(/^www\./, '').toLowerCase();
    const is_youtube_host = host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com';
    if (!is_youtube_host) return null;

    const query = typeof parsed_url.searchParams.get('query') === 'string'
        ? parsed_url.searchParams.get('query').trim()
        : '';
    if (!query) return null;

    const path_segments = parsed_url.pathname.split('/').filter(Boolean);
    if (path_segments.length < 2 || path_segments[path_segments.length - 1] !== 'search') return null;

    const channel_segment = path_segments[path_segments.length - 2];
    const parent_segment = path_segments.length > 2 ? path_segments[path_segments.length - 3] : null;
    const is_channel_search_path = channel_segment.startsWith('@') || ['channel', 'c', 'user'].includes(parent_segment);
    if (!is_channel_search_path) return null;

    const channel_name = decodeURIComponent(channel_segment).replace(/^@/, '').trim();
    return {
        channel_name: channel_name || null,
        query: query
    };
}

function isChannelSearchPlaylistDownload(url = '', options = {}) {
    if (!(options && options.channelSearchPlaylist === true)) return false;
    return !!getYouTubeChannelSearchDetails(url);
}

function isPlaylistLikeDownload(url = '', options = {}) {
    return isLikelyPlaylistURL(url) || isLikelyYouTubeChannelURL(url) || isChannelSearchPlaylistDownload(url, options);
}

function getChannelSearchPlaylistTitle(url = '', raw_title = 'Playlist', info_obj = null) {
    const channel_search_details = getYouTubeChannelSearchDetails(url);
    if (!channel_search_details) return null;

    const info_candidates = info_obj && typeof info_obj === 'object'
        ? [
            info_obj['playlist_channel'],
            info_obj['playlist_uploader'],
            info_obj['channel'],
            info_obj['uploader']
        ]
        : [];
    const normalized_info_candidate = info_candidates.find(candidate => typeof candidate === 'string' && candidate.trim() !== '');

    let channel_label = normalized_info_candidate ? normalized_info_candidate.trim() : '';
    if (!channel_label && typeof raw_title === 'string') {
        const title_match = raw_title.trim().match(/^(.*?)\s+-\s+Search\s+-\s+(.*)$/i);
        if (title_match) channel_label = title_match[1].trim();
    }
    if (!channel_label && channel_search_details.channel_name) {
        channel_label = channel_search_details.channel_name;
    }

    if (!channel_label || !channel_search_details.query) return null;
    return `${channel_label}: ${channel_search_details.query}`;
}

function getPlaylistBaseTitle(url = '', raw_title = 'Playlist', options = {}, info_obj = null) {
    const normalized_title = typeof raw_title === 'string' && raw_title.trim() !== '' ? raw_title.trim() : 'Playlist';
    if (options && options.channelSearchPlaylist === true) {
        return getChannelSearchPlaylistTitle(url, normalized_title, info_obj) || normalized_title;
    }
    return normalized_title;
}

function buildPlaylistChunkRanges(total_items, chunk_size = DEFAULT_PLAYLIST_CHUNK_SIZE, max_chunks = MAX_AUTOMATIC_PLAYLIST_CHUNKS) {
    const normalized_total_items = Math.max(0, asFiniteNumber(total_items, 0));
    if (!normalized_total_items) return [];

    let normalized_chunk_size = Math.max(1, asFiniteNumber(chunk_size, DEFAULT_PLAYLIST_CHUNK_SIZE));
    const normalized_max_chunks = Math.max(1, asFiniteNumber(max_chunks, MAX_AUTOMATIC_PLAYLIST_CHUNKS));

    const initial_chunk_count = Math.ceil(normalized_total_items / normalized_chunk_size);
    if (initial_chunk_count > normalized_max_chunks) {
        normalized_chunk_size = Math.ceil(normalized_total_items / normalized_max_chunks);
    }

    const ranges = [];
    for (let start = 1; start <= normalized_total_items; start += normalized_chunk_size) {
        const end = Math.min(normalized_total_items, start + normalized_chunk_size - 1);
        ranges.push({
            start: start,
            end: end,
            label: `${start}-${end}`
        });
    }
    return ranges;
}
exports.buildPlaylistChunkRanges = buildPlaylistChunkRanges;

function formatChunkedPlaylistTitle(base_title = 'Playlist', chunk_range_label = null, chunk_index = null, chunk_count = null) {
    const normalized_title = typeof base_title === 'string' && base_title.trim() !== '' ? base_title.trim() : 'Playlist';
    if (!chunk_range_label) return normalized_title;

    const normalized_chunk_index = Number(chunk_index);
    const normalized_chunk_count = Number(chunk_count);
    if (Number.isFinite(normalized_chunk_index) && Number.isFinite(normalized_chunk_count) && normalized_chunk_index > 0 && normalized_chunk_count > 0) {
        return `${normalized_title} [Chunk ${normalized_chunk_index}/${normalized_chunk_count}: ${chunk_range_label}]`;
    }

    return `${normalized_title} [${chunk_range_label}]`;
}

function appendAdditionalArgs(existing_args_string = '', args_to_append = []) {
    const existing_args = parseDelimitedArgs(existing_args_string);
    const additional_args = (Array.isArray(args_to_append) ? args_to_append : []).filter(arg => arg !== undefined && arg !== null && String(arg).trim() !== '').map(arg => String(arg));
    return existing_args.concat(additional_args).join(',,');
}

function shouldAutoChunkPlaylist(url, options = {}) {
    if (!isPlaylistLikeDownload(url, options)) return false;
    if (!options || typeof options !== 'object') return true;
    if (typeof options.customArgs === 'string' && options.customArgs.trim() !== '') return false;

    const additional_args = parseDelimitedArgs(options.additionalArgs);
    if (additional_args.length === 0) return true;

    if (hasArg(additional_args, '--no-playlist')) return false;
    if (hasPlaylistRangeArgs(additional_args)) return false;

    return true;
}

function shouldMarkPlaylistAsExclusive(url, options = {}) {
    if (!isPlaylistLikeDownload(url, options)) return false;
    if (!options || typeof options !== 'object') return true;

    const additional_args = parseDelimitedArgs(options.additionalArgs);
    const custom_args = parseDelimitedArgs(options.customArgs);

    if (hasArg(additional_args, '--no-playlist') || hasArg(custom_args, '--no-playlist')) {
        return false;
    }
    return true;
}

function isExclusivePlaylistDownload(download = null) {
    if (!download || typeof download !== 'object') return false;
    const options = download.options && typeof download.options === 'object' ? download.options : {};

    if (options.playlistExclusive === true) return true;
    if (options.playlistChunkRange) return true;

    if (!isPlaylistLikeDownload(download.url || '', options)) return false;

    const additional_args = parseDelimitedArgs(options.additionalArgs);
    const custom_args = parseDelimitedArgs(options.customArgs);
    if (hasArg(additional_args, '--no-playlist') || hasArg(custom_args, '--no-playlist')) return false;

    return true;
}
exports.isExclusivePlaylistDownload = isExclusivePlaylistDownload;

function getExclusivePlaylistGroupKey(download = null) {
    if (!isExclusivePlaylistDownload(download)) return null;
    const options = download.options && typeof download.options === 'object' ? download.options : {};

    if (options.playlistBatchId) return `playlist-batch:${options.playlistBatchId}`;
    if (options.ui_uid) return `playlist-ui:${options.ui_uid}`;

    const user_uid = download && download.user_uid ? download.user_uid : 'global';
    const type = download && download.type ? download.type : 'video';
    const url = download && download.url ? download.url : '';
    return `playlist-url:${user_uid}:${type}:${url}`;
}
exports.getExclusivePlaylistGroupKey = getExclusivePlaylistGroupKey;

function getCappedQueueGroup(download = null) {
    if (!download || typeof download !== 'object') return null;
    const options = download.options && typeof download.options === 'object' ? download.options : {};

    const group_key = typeof options.concurrentQueueGroupKey === 'string'
        ? options.concurrentQueueGroupKey.trim()
        : '';
    const group_limit = Math.max(0, asFiniteNumber(options.concurrentQueueGroupLimit, 0));
    if (!group_key || group_limit <= 0) return null;

    return {
        key: `queue-group:${group_key}`,
        limit: group_limit
    };
}
exports.getCappedQueueGroup = getCappedQueueGroup;

function getPlaylistBatchBaseTitle(download = null) {
    if (!download || typeof download !== 'object') return 'Playlist';
    const options = download.options && typeof download.options === 'object' ? download.options : {};

    if (typeof options.playlistChunkTitle === 'string' && options.playlistChunkTitle.trim() !== '') {
        return options.playlistChunkTitle.trim();
    }

    const title = typeof download.title === 'string' ? download.title.trim() : '';
    if (!title) return 'Playlist';

    const stripped_title = title.replace(/\s*\[Chunk\s+\d+\/\d+:\s*[^\]]+\]\s*$/i, '').trim();
    return stripped_title || title;
}

function stripPlaylistSelectionArgs(args = []) {
    if (!Array.isArray(args) || args.length === 0) return [];

    const stripped_args = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (!PLAYLIST_RANGE_ARG_KEYS.includes(arg)) {
            stripped_args.push(arg);
            continue;
        }

        const next_arg = args[i + 1];
        if (typeof next_arg === 'string' && !next_arg.startsWith('-')) {
            i++;
        }
    }
    return stripped_args;
}

function appendSuffixToOutputTemplate(output_template = '', suffix = '') {
    if (typeof output_template !== 'string' || output_template === '' || !suffix) return output_template;

    const parsed_output_template = path.parse(output_template);
    return path.join(parsed_output_template.dir, `${parsed_output_template.name}${suffix}${parsed_output_template.ext}`);
}

function applyOutputSuffixToArgs(args = [], suffix = '') {
    if (!Array.isArray(args) || args.length === 0 || !suffix) return Array.isArray(args) ? [...args] : [];

    const updated_args = [...args];
    for (let i = 0; i < updated_args.length; i++) {
        const arg = updated_args[i];
        if ((arg === '-o' || arg === '--output') && typeof updated_args[i + 1] === 'string') {
            updated_args[i + 1] = appendSuffixToOutputTemplate(updated_args[i + 1], suffix);
            break;
        }
    }
    return updated_args;
}
exports.applyOutputSuffixToArgs = applyOutputSuffixToArgs;

function applyOutputSuffixToInfo(info = [], suffix = '') {
    if (!Array.isArray(info) || info.length === 0 || !suffix) return Array.isArray(info) ? info : [];

    return info.map(info_obj => {
        if (!info_obj || typeof info_obj !== 'object' || typeof info_obj['_filename'] !== 'string') {
            return info_obj;
        }

        return {
            ...info_obj,
            _filename: appendSuffixToOutputTemplate(info_obj['_filename'], suffix)
        };
    });
}

/*************************************************
 * The paths of these items that something else
 * has: a file on disk, or another download still
 * under way, which is going to write there.
 *
 * yt-dlp names the file it downloads, before an
 * audio download is turned into the MP3 that is
 * kept, so the MP3 is looked for as well. Looking
 * for the downloaded name alone never found an
 * audio file already there.
 ************************************************/
function getExistingOutputCollisionPaths(info = [], type = 'video', claimed_paths = new Set()) {
    if (!Array.isArray(info) || info.length === 0) return [];
    const kept_extension = type === 'audio' ? '.mp3' : '.mp4';

    return info
        .map(info_obj => info_obj && info_obj['_filename'])
        .filter(filename => {
            if (typeof filename !== 'string' || filename === '') return false;
            const base_path = utils.removeFileExtension(filename);
            return fs.existsSync(filename) || fs.existsSync(base_path + kept_extension) || claimed_paths.has(base_path);
        });
}

// Where the other downloads under way are going to write, without extensions.
async function getOutputPathsClaimedByOtherDownloads(download_uid) {
    const downloads = await db_api.getRecords('download_queue', {finished: false}, false, null, null, ['uid', 'files_to_check_for_progress']);
    const claimed_paths = new Set();
    for (const download of downloads) {
        if (download['uid'] === download_uid || !Array.isArray(download['files_to_check_for_progress'])) continue;
        for (const claimed_path of download['files_to_check_for_progress']) claimed_paths.add(claimed_path);
    }
    return claimed_paths;
}

function compressPlaylistIndices(indices = []) {
    const normalized_indices = [...new Set((Array.isArray(indices) ? indices : [])
        .map(index => asFiniteNumber(index, 0))
        .filter(index => index > 0))]
        .sort((a, b) => a - b);
    if (normalized_indices.length === 0) return '';

    const compacted_ranges = [];
    let range_start = normalized_indices[0];
    let previous_index = normalized_indices[0];

    for (let i = 1; i < normalized_indices.length; i++) {
        const current_index = normalized_indices[i];
        if (current_index === previous_index + 1) {
            previous_index = current_index;
            continue;
        }

        compacted_ranges.push(range_start === previous_index ? `${range_start}` : `${range_start}-${previous_index}`);
        range_start = current_index;
        previous_index = current_index;
    }

    compacted_ranges.push(range_start === previous_index ? `${range_start}` : `${range_start}-${previous_index}`);
    return compacted_ranges.join(',');
}

function buildDuplicateAwarePlaylistItemProgress(info = [], existing_duplicate_matches = []) {
    if (!Array.isArray(info) || info.length <= 1) return null;

    let next_progress_path_index = 0;
    return info.map((info_obj, index) => {
        let expected_file_size;
        try {
            expected_file_size = asFiniteNumber(utils.getExpectedFileSize(info_obj), 0);
        } catch {
            expected_file_size = 0;
        }

        const existing_duplicate_match = Array.isArray(existing_duplicate_matches) ? existing_duplicate_matches[index] : null;
        const is_duplicate = !!(existing_duplicate_match && existing_duplicate_match.uid);
        const progress_path_index = is_duplicate ? null : next_progress_path_index++;

        return {
            index: index + 1,
            id: info_obj && info_obj['id'] ? info_obj['id'] : null,
            title: info_obj && info_obj['title'] ? info_obj['title'] : `Item ${index + 1}`,
            expected_file_size: expected_file_size,
            downloaded_size: is_duplicate ? expected_file_size : 0,
            percent_complete: is_duplicate ? 100 : 0,
            status: is_duplicate ? 'duplicate' : 'pending',
            progress_path_index: progress_path_index,
            existing_file_uid: is_duplicate ? existing_duplicate_match.uid : null
        };
    });
}



function finalizePlaylistItemProgress(existing_items = [], parsed_output = []) {
    if (!Array.isArray(existing_items) || existing_items.length === 0) return null;

    const completed_ids = new Set();
    const completed_titles = new Set();
    if (Array.isArray(parsed_output)) {
        for (let i = 0; i < parsed_output.length; i++) {
            const output_item = parsed_output[i];
            if (!output_item) continue;
            if (output_item['id']) completed_ids.add(output_item['id']);
            if (output_item['title']) completed_titles.add(output_item['title']);
        }
    }

    return existing_items.map(item => {
        if (!item) return item;
        if (item['existing_file_uid']) {
            return {
                ...item,
                downloaded_size: Math.max(asFiniteNumber(item.downloaded_size, 0), asFiniteNumber(item.expected_file_size, 0)),
                percent_complete: 100,
                status: 'duplicate'
            };
        }

        const item_completed = (item.id && completed_ids.has(item.id))
            || (item.title && completed_titles.has(item.title));

        if (item_completed) {
            const expected_file_size = asFiniteNumber(item.expected_file_size, 0);
            const downloaded_size = Math.max(asFiniteNumber(item.downloaded_size, 0), expected_file_size);
            return {
                ...item,
                downloaded_size: downloaded_size,
                percent_complete: 100,
                status: 'complete'
            };
        }

        return {
            ...item,
            status: 'failed'
        };
    });
}

function buildOrderedFileUIDsFromPlaylistProgress(playlist_item_progress = null, downloaded_file_objs = []) {
    if (!Array.isArray(playlist_item_progress) || playlist_item_progress.length === 0) {
        return (Array.isArray(downloaded_file_objs) ? downloaded_file_objs : []).map(file_obj => file_obj && file_obj.uid).filter(Boolean);
    }

    return playlist_item_progress.map(item => {
        if (!item) return null;
        if (item['existing_file_uid']) return item['existing_file_uid'];

        const progress_path_index = asFiniteNumber(item['progress_path_index'], -1);
        if (progress_path_index < 0) return null;
        const file_obj = Array.isArray(downloaded_file_objs) ? downloaded_file_objs[progress_path_index] : null;
        return file_obj && file_obj.uid ? file_obj.uid : null;
    }).filter(Boolean);
}

async function findDuplicateMatchesForInfo(info = [], type = 'video', user_uid = null) {
    if (!Array.isArray(info) || info.length === 0) return [];

    const duplicate_matches = [];
    for (const info_obj of info) {
        duplicate_matches.push(await files_api.findExistingDuplicateByInfo(info_obj, type, user_uid));
    }
    return duplicate_matches;
}

function getInfoItemsWithoutDuplicates(info = [], duplicate_matches = []) {
    if (!Array.isArray(info) || info.length === 0) return [];
    return info.filter((info_obj, index) => !(duplicate_matches[index] && duplicate_matches[index].uid));
}

function getFilesToCheckForProgress(info = []) {
    const files_to_check_for_progress = [];
    for (const info_obj of info) {
        if (!info_obj || !info_obj['_filename']) continue;
        files_to_check_for_progress.push(utils.removeFileExtension(info_obj['_filename']));
    }
    return files_to_check_for_progress;
}

function applyPlaylistSelectionToArgs(args = [], info = []) {
    if (!Array.isArray(args) || !Array.isArray(info) || info.length === 0) return Array.isArray(args) ? args : [];

    const playlist_indices = info
        .map(info_obj => asFiniteNumber(info_obj && info_obj['playlist_index'], 0))
        .filter(index => index > 0);
    if (playlist_indices.length !== info.length) return args;

    const compressed_indices = compressPlaylistIndices(playlist_indices);
    if (!compressed_indices) return args;

    const stripped_args = stripPlaylistSelectionArgs(args);
    stripped_args.push('--playlist-items', compressed_indices);
    return stripped_args;
}

async function finalizeDuplicateOnlyDownload(download_uid, download, playlist_item_progress = null, existing_file_uids = []) {

    const options = download && download['options'] && typeof download['options'] === 'object' ? download['options'] : {};
    const ordered_file_uids = Array.isArray(existing_file_uids) ? existing_file_uids.filter(Boolean) : [];
    let container = null;

    if (ordered_file_uids.length > 1) {
        if (!(options && options.playlistBatchId && options.playlistChunkRange)) {
            container = await files_api.createPlaylist(download['title'], ordered_file_uids, download['user_uid']);
        }
    } else if (ordered_file_uids.length === 1) {
        container = await files_api.getVideo(ordered_file_uids[0], download['user_uid']);
    }

    await db_api.updateRecord('download_queue', {uid: download_uid}, {
        finished_step: true,
        finished: true,
        running: false,
        step_index: 3,
        percent_complete: 100,
        file_uids: ordered_file_uids,
        container: container,
        playlist_item_progress: playlist_item_progress,
        duplicate_skip_only: true,
        duplicate_skip_count: ordered_file_uids.length
    });
    await finalizePlaylistBatchContainer(download_uid);
    notifyPlaylistSync(download_uid, options);
}

/*************************************************
 * A download a synced playlist queued tells the
 * sync when it has finished, however it was
 * started: by the sync's run, or by Restart or
 * Retry failed after it failed, which queue a new
 * download with the same options. Queued, not
 * awaited, as the download's hooks are.
 ************************************************/
function notifyPlaylistSync(download_uid, options) {
    if (!options || !options.playlistSync) return;
    // Required here rather than at the top: playlist-sync.js requires this module.
    require('./playlist-sync').downloadFinished(download_uid).catch(err => {
        logger.error(`Could not give finished download ${download_uid} to its synced playlist: ${err && err.stack ? err.stack : err}`);
    });
}

function sortBatchDownloadsForMerge(download1, download2) {
    const chunk_index_1 = asFiniteNumber(download1 && download1.options ? download1.options.playlistChunkIndex : Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    const chunk_index_2 = asFiniteNumber(download2 && download2.options ? download2.options.playlistChunkIndex : Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    if (chunk_index_1 !== chunk_index_2) return chunk_index_1 - chunk_index_2;

    const timestamp_1 = asFiniteNumber(download1 ? download1.timestamp_start : 0, 0);
    const timestamp_2 = asFiniteNumber(download2 ? download2.timestamp_start : 0, 0);
    if (timestamp_1 !== timestamp_2) return timestamp_1 - timestamp_2;

    const uid_1 = download1 && download1.uid ? download1.uid : '';
    const uid_2 = download2 && download2.uid ? download2.uid : '';
    return uid_1.localeCompare(uid_2);
}

function getDownloadContainerReference(container = null) {
    if (!container || typeof container !== 'object') return null;

    // Keep download queue payloads small. The UI only needs playlist id (or file uid)
    // to navigate to the correct player view.
    if (container.id) {
        return {
            id: container.id,
            uids: []
        };
    }

    if (container.uid) {
        return {
            uid: container.uid
        };
    }

    return container;
}

async function finalizePlaylistBatchContainer(download_uid = null) {
    return await playlist_batch_finalization_mutex.runExclusive(async () => {
    if (!download_uid) return null;

    const completed_download = await db_api.getRecord('download_queue', {uid: download_uid});
    if (!completed_download || !isExclusivePlaylistDownload(completed_download)) return null;

    const options = completed_download.options && typeof completed_download.options === 'object' ? completed_download.options : {};
    const playlist_batch_id = options.playlistBatchId;
    if (!playlist_batch_id) return null;

    const batch_filter = {'options.playlistBatchId': playlist_batch_id};
    if (completed_download.user_uid !== undefined && completed_download.user_uid !== null) {
        batch_filter['user_uid'] = completed_download.user_uid;
    }
    if (completed_download.type) {
        batch_filter['type'] = completed_download.type;
    }

    const batch_downloads = await db_api.getRecords('download_queue', batch_filter);
    if (!Array.isArray(batch_downloads) || batch_downloads.length === 0) return null;

    const active_batch_download_exists = batch_downloads.some(download => !download.finished && !download.error && !download.cancelled);
    if (active_batch_download_exists) return null;

    const successful_batch_downloads = batch_downloads
        .filter(download => download.finished && !download.error && Array.isArray(download.file_uids) && download.file_uids.length > 0)
        .sort(sortBatchDownloadsForMerge);
    if (successful_batch_downloads.length === 0) {
        await db_api.updateRecords('download_queue', batch_filter, {playlist_batch_finalized: true, playlist_batch_container_id: null});
        return null;
    }

    let final_container = null;
    // Idempotency guard: if this batch was already finalized, reuse its container.
    const finalized_batch_download = batch_downloads.find(download => download.playlist_batch_finalized && download.playlist_batch_container_id);
    if (finalized_batch_download) {
        const existing_playlist = await db_api.getRecord('playlists', {id: finalized_batch_download.playlist_batch_container_id});
        if (existing_playlist) {
            final_container = await addRetriedChunkToPlaylist(existing_playlist, completed_download, successful_batch_downloads);
        }
    }

    if (!final_container) {
        if (successful_batch_downloads.length === 1) {
            const successful_download = successful_batch_downloads[0];
            if (successful_download.container) {
                final_container = successful_download.container;
            } else if (successful_download.file_uids.length > 1) {
                final_container = await files_api.createPlaylist(getPlaylistBatchBaseTitle(successful_download), successful_download.file_uids, successful_download.user_uid);
            } else {
                final_container = await files_api.getVideo(successful_download.file_uids[0], successful_download.user_uid);
            }
        } else {
            const merged_file_uids = [];
            for (const successful_download of successful_batch_downloads) {
                const file_uids = Array.isArray(successful_download.file_uids) ? successful_download.file_uids : [];
                for (const file_uid of file_uids) {
                    if (!file_uid) continue;
                    merged_file_uids.push(file_uid);
                }
            }

            if (merged_file_uids.length > 1) {
                final_container = await files_api.createPlaylist(getPlaylistBatchBaseTitle(successful_batch_downloads[0]), merged_file_uids, completed_download.user_uid);
            } else if (merged_file_uids.length === 1) {
                final_container = await files_api.getVideo(merged_file_uids[0], completed_download.user_uid);
            }
        }
    }
    if (!final_container) return null;

    const final_container_reference = getDownloadContainerReference(final_container);
    const final_playlist_id = final_container_reference && final_container_reference.id ? final_container_reference.id : null;
    const chunk_playlist_ids_to_remove = new Set();

    for (const batch_download of batch_downloads) {
        const existing_container_id = batch_download && batch_download.container ? batch_download.container.id : null;
        if (existing_container_id && existing_container_id !== final_playlist_id) {
            chunk_playlist_ids_to_remove.add(existing_container_id);
        }
    }

    await db_api.updateRecords('download_queue', batch_filter, {
        playlist_batch_finalized: true,
        playlist_batch_container_id: final_playlist_id
    });

    const successful_batch_filter = {
        ...batch_filter,
        finished: true,
        error: null
    };
    await db_api.updateRecords('download_queue', successful_batch_filter, {
        container: final_container_reference
    });

    for (const chunk_playlist_id of chunk_playlist_ids_to_remove) {
        await db_api.removeRecord('playlists', {id: chunk_playlist_id});
    }

    return final_container;
    });
}
exports.finalizePlaylistBatchContainer = finalizePlaylistBatchContainer;

/*************************************************
 * A chunk of a batch that failed and was started
 * again, with Restart or Retry failed, finishes
 * after the batch's playlist was made without it.
 * Its files join that playlist, where its chunk
 * belongs, unless the playlist was reordered by
 * hand since: then they go at the end. Only this
 * chunk's files are added, so one taken out of the
 * playlist on purpose stays out.
 ************************************************/
async function addRetriedChunkToPlaylist(playlist, completed_download, successful_batch_downloads) {
    const existing_uids = Array.isArray(playlist.uids) ? playlist.uids : [];
    const chunk_uids = Array.isArray(completed_download.file_uids) ? completed_download.file_uids.filter(Boolean) : [];
    const added = chunk_uids.filter(uid => !existing_uids.includes(uid));
    if (added.length === 0) return playlist;

    const merged_uids = [];
    for (const download of successful_batch_downloads) {
        for (const uid of download.file_uids) {
            if (uid && !merged_uids.includes(uid)) merged_uids.push(uid);
        }
    }
    const kept_order = existing_uids.map(uid => merged_uids.indexOf(uid));
    const in_batch_order = kept_order.every((index, i) => index !== -1 && (i === 0 || index > kept_order[i - 1]));
    const uids = in_batch_order
        ? merged_uids.filter(uid => existing_uids.includes(uid) || added.includes(uid))
        : [...existing_uids, ...added];

    const updated = await files_api.updatePlaylist({...playlist, uids}, completed_download.user_uid);
    if (!updated) {
        logger.warn(`Could not add the files of a playlist chunk started again to playlist '${playlist.name}'.`);
        return playlist;
    }
    return await db_api.getRecord('playlists', {id: playlist.id}) || playlist;
}

async function getPlaylistChunkingMetadata(url, options = {}) {
    const downloader_fork = getPreferredDownloaderFork(options);
    let probe_args = ['--flat-playlist', '--dump-single-json', '--ignore-errors'];
    if (url.includes('list=') && !probe_args.includes('--yes-playlist')) {
        probe_args.push('--yes-playlist');
    }

    if (options.youtubeUsername && options.youtubePassword) {
        probe_args.push('--username', options.youtubeUsername, '--password', options.youtubePassword);
    }

    const cookies_path = path.join(__dirname, 'appdata', 'cookies.txt');
    if (!hasArg(probe_args, '--cookies') && await fs.pathExists(cookies_path)) {
        probe_args.push('--cookies', path.join('appdata', 'cookies.txt'));
    }

    probe_args = appendYtDlpImpersonationArgs(probe_args, downloader_fork);

    logger.debug(`Probing playlist metadata for automatic chunking: ${url}`);
    try {
        const run_result = await youtubedl_api.runYoutubeDL(url, probe_args, null, downloader_fork);
        if (!run_result || !run_result.callback) return null;
        const {parsed_output} = await run_result.callback;
        if (!Array.isArray(parsed_output) || parsed_output.length === 0) return null;

        let playlist_root = parsed_output.find(item => item && Array.isArray(item['entries']));
        if (!playlist_root && parsed_output.length === 1) playlist_root = parsed_output[0];

        if (playlist_root && Array.isArray(playlist_root['entries'])) {
            const entries = playlist_root['entries'];
            const valid_entries = entries.filter(entry => !!entry).length;
            const fallback_entry_count = asFiniteNumber(playlist_root['playlist_count'], 0);
            const indexed_entry_count = entries.length;
            const entry_count = Math.max(indexed_entry_count, valid_entries, fallback_entry_count);
            if (!entry_count) return null;
            return {
                entry_count: entry_count,
                title: playlist_root['title'] || playlist_root['playlist_title'] || playlist_root['playlist'] || null
            };
        }

        // Fallback: when yt-dlp returns one JSON object per entry.
        if (parsed_output.length > 1) {
            const first = parsed_output[0] || {};
            const max_playlist_index = parsed_output.reduce((max_index, entry) => {
                if (!entry) return max_index;
                return Math.max(max_index, asFiniteNumber(entry['playlist_index'], 0));
            }, 0);
            return {
                entry_count: Math.max(parsed_output.filter(entry => !!entry).length, max_playlist_index),
                title: first['playlist_title'] || first['playlist'] || null
            };
        }
    } catch (e) {
        logger.warn(`Failed to probe playlist metadata for automatic chunking: ${url}`);
        logger.debug(e);
    }

    return null;
}

function hasReachedConcurrentDownloadLimit(maxConcurrentDownloads, runningDownloadsCount) {
    const normalizedLimit = Number(maxConcurrentDownloads);
    // `-1` (and other negative values) mean "no limit" in the UI/config.
    if (!Number.isFinite(normalizedLimit) || normalizedLimit < 0) return false;
    return runningDownloadsCount >= normalizedLimit;
}
exports.hasReachedConcurrentDownloadLimit = hasReachedConcurrentDownloadLimit;

function getMinimumSleepBetweenDownloadsMs() {
    const minimum_sleep_seconds = asFiniteNumber(config_api.getConfigItem('ytdl_min_sleep_between_downloads'), 0);
    if (minimum_sleep_seconds <= 0) return 0;
    return Math.floor(minimum_sleep_seconds * 1000);
}
exports.getMinimumSleepBetweenDownloadsMs = getMinimumSleepBetweenDownloadsMs;

function getRemainingSleepBeforeNextDownloadStartMs(minimum_sleep_ms = getMinimumSleepBetweenDownloadsMs(), now = Date.now()) {
    if (!Number.isFinite(minimum_sleep_ms) || minimum_sleep_ms <= 0 || last_download_queue_start_at <= 0) return 0;
    return Math.max(0, (last_download_queue_start_at + minimum_sleep_ms) - now);
}
exports.getRemainingSleepBeforeNextDownloadStartMs = getRemainingSleepBeforeNextDownloadStartMs;

function markDownloadQueueStart(minimum_sleep_ms = getMinimumSleepBetweenDownloadsMs(), now = Date.now()) {
    if (!Number.isFinite(minimum_sleep_ms) || minimum_sleep_ms <= 0) return;
    last_download_queue_start_at = now;
}

function resetDownloadQueueStartThrottle() {
    last_download_queue_start_at = 0;
}
exports.resetDownloadQueueStartThrottle = resetDownloadQueueStartThrottle;

function getExclusivePlaylistConcurrencyLimit() {
    const max_concurrent_downloads = Number(config_api.getConfigItem('ytdl_max_concurrent_downloads'));
    if (Number.isFinite(max_concurrent_downloads) && max_concurrent_downloads >= 0 && max_concurrent_downloads < MAX_EXCLUSIVE_PLAYLIST_CONCURRENCY_CAP) {
        return max_concurrent_downloads;
    }
    return MAX_EXCLUSIVE_PLAYLIST_CONCURRENCY_CAP;
}
exports.getExclusivePlaylistConcurrencyLimit = getExclusivePlaylistConcurrencyLimit;

function getEffectivePlaylistChunkSize(entry_count = 0, configured_chunk_size = DEFAULT_PLAYLIST_CHUNK_SIZE, is_exclusive_playlist = false) {
    const normalized_chunk_size = Math.max(1, asFiniteNumber(configured_chunk_size, DEFAULT_PLAYLIST_CHUNK_SIZE));
    const normalized_entry_count = Math.max(0, asFiniteNumber(entry_count, 0));
    if (!is_exclusive_playlist || normalized_entry_count <= 1) return normalized_chunk_size;

    const exclusive_playlist_concurrency_limit = getExclusivePlaylistConcurrencyLimit();
    if (!Number.isFinite(exclusive_playlist_concurrency_limit) || exclusive_playlist_concurrency_limit <= 0) {
        return normalized_chunk_size;
    }

    const chunk_size_needed_for_concurrency = Math.max(1, Math.ceil(normalized_entry_count / exclusive_playlist_concurrency_limit));
    return Math.min(normalized_chunk_size, chunk_size_needed_for_concurrency);
}
exports.getEffectivePlaylistChunkSize = getEffectivePlaylistChunkSize;

/*

This file handles all the downloading functionality.

To download a file, we go through 4 steps. Here they are with their respective index & function:

0: Create the download
 - createDownload()
1: Get info for the download (we need this step for categories and archive functionality)
 - collectInfo()
2: Download the file
 - downloadQueuedFile()
3: Complete
 - N/A

We use checkDownloads() to move downloads through the steps and call their respective functions.

*/

exports.createDownload = async (url, type, options, user_uid = null, sub_id = null, sub_name = null, prefetched_info = null, paused = false, display_title = null) => {
    // Every download record is made here, so this is where a URL stops being whatever a
    // caller sent and starts being something we are willing to hand to yt-dlp.
    if (!utils.isAllowedDownloadURL(url)) {
        logger.error(`Refusing to queue a download for ${JSON.stringify(url)}: only http and https URLs are accepted.`);
        return null;
    }

    return await mutex.runExclusive(async () => {
        const download = buildDownloadRecord(url, type, options, user_uid, sub_id, sub_name, prefetched_info, paused, display_title);
        await db_api.insertRecordIntoTable('download_queue', download);

        should_check_downloads = true;
        return download;
    });
}

function buildDownloadRecord(url, type, options, user_uid = null, sub_id = null, sub_name = null, prefetched_info = null, paused = false, display_title = null) {
    return {
        url: url,
        type: type,
        title: display_title || '',
        user_uid: user_uid,
        sub_id: sub_id,
        sub_name: sub_name,
        prefetched_info: prefetched_info,
        options: options,
        uid: uuid(),
        step_index: 0,
        paused: paused,
        running: false,
        finished_step: true,
        error: null,
        error_summary: null,
        percent_complete: null,
        playlist_item_progress: null,
        finished: false,
        timestamp_start: Date.now()
    };
}

/*************************************************
 * What makes two links the same download: the
 * source and id a link carries, where it carries
 * one, so a video linked two ways is one download.
 * Otherwise the link itself.
 ************************************************/
function getLinkSourceKey(url = '', type = 'video') {
    const source_metadata = files_api.extractSourceMetadataFromUrl(url, type);
    return source_metadata && source_metadata.duplicate_key ? source_metadata.duplicate_key : url;
}

async function findLinksAlreadyQueued(urls = [], type = 'video', user_uid = null) {
    if (urls.length === 0) return new Set();

    const queue_filter = {finished: false, type: type};
    if (config_api.getConfigItem('ytdl_multi_user_mode')) queue_filter['user_uid'] = user_uid;

    const queued_downloads = await db_api.getRecords('download_queue', queue_filter, false, null, null, ['url']);
    const queued_keys = new Set(queued_downloads.map(download => getLinkSourceKey(download['url'], type)));
    return new Set(urls.filter(url => queued_keys.has(getLinkSourceKey(url, type))));
}

/*************************************************
 * A pasted list of links, queued in one go at the
 * default settings. A link repeated in the list,
 * already waiting in the queue, or already in the
 * library is counted as a duplicate rather than
 * queued, and one only its info can show to be a
 * duplicate is skipped when that info is fetched,
 * whatever the duplicate warning setting says:
 * nobody is asked about each of several hundred.
 *
 * The records go in as one insert. Every insert
 * rewrites the whole local database file, so one
 * per link meant hundreds of rewrites.
 ************************************************/
exports.createBulkDownloads = async (urls = [], type = 'video', user_uid = null) => {
    const result = {queued_count: 0, duplicate_count: 0, invalid_count: 0};
    const options = {skipDuplicates: true};

    const links = [];
    const link_keys = new Set();
    for (const candidate_url of Array.isArray(urls) ? urls : []) {
        const url = typeof candidate_url === 'string' ? candidate_url.trim() : '';
        if (!utils.isAllowedDownloadURL(url)) {
            result.invalid_count++;
            continue;
        }

        const link_key = getLinkSourceKey(url, type);
        if (link_keys.has(link_key)) {
            result.duplicate_count++;
            continue;
        }
        link_keys.add(link_key);
        links.push(url);
    }

    const playlist_links = [];
    await mutex.runExclusive(async () => {
        // Checked under the lock, so two lists pasted at once cannot both queue a link.
        const queued_links = await findLinksAlreadyQueued(links, type, user_uid);
        const library_links = await files_api.findLinksAlreadyInLibrary(links, type, user_uid);
        const new_links = links.filter(url => !queued_links.has(url) && !library_links.has(url));
        result.duplicate_count += links.length - new_links.length;

        const queued_at = Date.now();
        const records = [];
        for (const url of new_links) {
            if (isPlaylistLikeDownload(url, options)) {
                playlist_links.push(url);
                continue;
            }
            // Each its own options, which the info step writes to. A millisecond apart, so
            // the queue starts them in the order they were pasted.
            records.push({
                ...buildDownloadRecord(url, type, {...options}, user_uid),
                timestamp_start: queued_at + records.length
            });
        }

        if (records.length > 0) {
            await db_api.insertRecordsIntoTable('download_queue', records);
            should_check_downloads = true;
        }
        result.queued_count += records.length;
    });

    // A playlist goes the usual way, which looks it up to split it into batches.
    for (const url of playlist_links) {
        const downloads = await exports.createDownloads(url, type, {...options}, user_uid);
        if (downloads.length > 0) result.queued_count++;
    }

    return result;
}

exports.createDownloads = async (url, type, options = {}, user_uid = null, sub_id = null, sub_name = null, prefetched_info = null, paused = false) => {
    if (!utils.isAllowedDownloadURL(url)) {
        logger.error(`Refusing to queue downloads for ${JSON.stringify(url)}: only http and https URLs are accepted.`);
        return [];
    }

    const normalized_options = options && typeof options === 'object' ? options : {};
    const configured_playlist_chunk_size = getConfiguredPlaylistChunkSize();
    const should_mark_playlist_exclusive = shouldMarkPlaylistAsExclusive(url, normalized_options);
    const playlist_batch_id = should_mark_playlist_exclusive
        ? String(normalized_options.playlistBatchId || normalized_options.ui_uid || uuid())
        : null;
    const normalized_options_with_playlist_policy = should_mark_playlist_exclusive
        ? {
            ...normalized_options,
            playlistExclusive: true,
            playlistBatchId: playlist_batch_id
        }
        : normalized_options;

    if (!shouldAutoChunkPlaylist(url, normalized_options)) {
        const download = await exports.createDownload(url, type, normalized_options_with_playlist_policy, user_uid, sub_id, sub_name, prefetched_info, paused);
        return download ? [download] : [];
    }

    const playlist_metadata = await getPlaylistChunkingMetadata(url, normalized_options);
    const playlist_base_title = playlist_metadata
        ? getPlaylistBaseTitle(url, playlist_metadata.title || 'Playlist', normalized_options_with_playlist_policy)
        : null;
    const effective_playlist_chunk_size = playlist_metadata
        ? getEffectivePlaylistChunkSize(playlist_metadata.entry_count, configured_playlist_chunk_size, should_mark_playlist_exclusive)
        : configured_playlist_chunk_size;
    if (!playlist_metadata || playlist_metadata.entry_count <= effective_playlist_chunk_size) {
        const prefilled_title = playlist_metadata ? formatChunkedPlaylistTitle(playlist_base_title || 'Playlist') : null;
        const download = await exports.createDownload(url, type, normalized_options_with_playlist_policy, user_uid, sub_id, sub_name, prefetched_info, paused, prefilled_title);
        return download ? [download] : [];
    }

    const chunk_ranges = buildPlaylistChunkRanges(playlist_metadata.entry_count, effective_playlist_chunk_size);
    if (chunk_ranges.length <= 1) {
        const download = await exports.createDownload(url, type, normalized_options, user_uid, sub_id, sub_name, prefetched_info, paused);
        return download ? [download] : [];
    }

    logger.info(`Auto-chunking playlist download for URL '${url}' into ${chunk_ranges.length} chunks (${playlist_metadata.entry_count} items).`);

    const created_downloads = [];
    for (let i = 0; i < chunk_ranges.length; i++) {
        const chunk_range = chunk_ranges[i];
        const chunk_title = formatChunkedPlaylistTitle(playlist_base_title || 'Playlist', chunk_range.label, i + 1, chunk_ranges.length);
        const chunk_options = {
            ...normalized_options_with_playlist_policy,
            additionalArgs: appendAdditionalArgs(normalized_options_with_playlist_policy.additionalArgs, ['--playlist-items', chunk_range.label]),
            playlistChunkRange: chunk_range.label,
            playlistChunkIndex: i + 1,
            playlistChunkCount: chunk_ranges.length,
            playlistChunkTitle: playlist_base_title || null
        };
        const chunk_download = await exports.createDownload(url, type, chunk_options, user_uid, sub_id, sub_name, prefetched_info, paused, chunk_title);
        if (chunk_download) created_downloads.push(chunk_download);
    }

    return created_downloads;
}

exports.pauseDownload = async (download_uid) => {
    const download = await db_api.getRecord('download_queue', {uid: download_uid});
    if (download['paused']) {
        logger.warn(`Download ${download_uid} is already paused!`);
        return false;
    } else if (download['finished']) {
        logger.info(`Download ${download_uid} could not be paused before completing.`);
        return false;
    } else {
        logger.info(`Pausing download ${download_uid}`);
    }

    // Written before the process is stopped. Once the process dies, the download step looks for
    // a pause, and about half the time it looked before the pause was written, so the download
    // failed instead. The local store hands out its live record, which this update changes, so
    // the process is found from a copy taken first.
    const running_download = {...download};
    const paused = await db_api.updateRecord('download_queue', {uid: download_uid}, getPausedDownloadUpdate(download));
    await killActiveDownload(running_download);
    return paused;
}

exports.resumeDownload = async (download_uid) => {
    return await mutex.runExclusive(async () => {
        const download = await db_api.getRecord('download_queue', {uid: download_uid});
        if (!download['paused']) {
            logger.warn(`Download ${download_uid} is not paused!`);
            return false;
        }
        // Cancelling does not unpause, so a download paused and then cancelled still reads as
        // paused. Resuming one only cleared the flag -- it stayed finished and never ran again --
        // and reported success.
        if (download['cancelled'] || download['finished']) {
            logger.warn(`Download ${download_uid} has ended and cannot be resumed.`);
            return false;
        }

        const success = await db_api.updateRecord('download_queue', {uid: download_uid}, getResumedDownloadUpdate(download));
        should_check_downloads = true;
        return success;
    })
}

exports.retryDuplicateDownload = async (download_uid, action, user_uid = null) => {
    if (typeof download_uid !== 'string' || !['copy', 'overwrite'].includes(action)) return false;
    return duplicate_retry_mutex.runExclusive(async () => {
        const download = await db_api.getRecord('download_queue', {uid: download_uid});
        if (!download || (download.user_uid || null) !== user_uid || !download.finished
            || !download.duplicate_skip_only || download.sub_id || download.playlist_item_progress
            || !Array.isArray(download.file_uids) || download.file_uids.length !== 1) return false;
        const existing_file = await files_api.getVideo(download.file_uids[0], user_uid);
        if (!existing_file || (existing_file.user_uid || null) !== user_uid) return false;

        const options = {
            ...download.options,
            ignoreArchive: true,
            skipDuplicates: false,
            duplicateAction: action,
            replaceFileUID: action === 'overwrite' ? existing_file.uid : null
        };
        const new_download = await exports.createDownload(download.url, download.type, options, user_uid);
        if (new_download) await exports.clearDownload(download_uid);
        return new_download;
    });
}

exports.restartDownload = async (download_uid) => {
    const downloads = await db_api.getRecords(
        'download_queue',
        {uid: download_uid},
        false,
        null,
        [0, 1],
        ['url', 'type', 'options', 'user_uid', 'sub_id', 'sub_name', 'prefetched_info', 'title']
    );
    const download = downloads.length > 0 ? downloads[0] : null;
    if (!download) return false;
    await exports.clearDownload(download_uid);
    const new_download = await exports.createDownload(
        download['url'],
        download['type'],
        download['options'],
        download['user_uid'],
        download['sub_id'],
        download['sub_name'],
        download['prefetched_info'],
        false,
        download['title']
    );

    should_check_downloads = true;
    return new_download;
}

exports.cancelDownload = async (download_uid) => {
    const download = await db_api.getRecord('download_queue', {uid: download_uid});
    if (download['cancelled']) {
        logger.warn(`Download ${download_uid} is already cancelled!`);
        return false;
    } else if (download['finished']) {
        logger.info(`Download ${download_uid} could not be cancelled before completing.`);
        return false;
    } else {
        logger.info(`Cancelling download ${download_uid}`);
    }

    // Written before the process is stopped, as a pause is. Otherwise the download step could
    // record the stopped process as a failure of its own.
    const cancelled = await db_api.updateRecord('download_queue', {uid: download_uid}, {cancelled: true});
    await killActiveDownload(download);
    await handleDownloadError(download_uid, 'Cancelled', 'cancelled');
    return cancelled;
}

exports.clearDownload = async (download_uid) => {
    const downloads = await db_api.getRecords(
        'download_queue',
        {uid: download_uid},
        false,
        null,
        [0, 1],
        [
            'uid',
            'sub_id',
            'paused',
            'finished',
            'error_type',
            'error_summary',
            'type',
            'user_uid',
            'url',
            'title',
            'prefetched_info.0.webpage_url',
            'prefetched_info.0.original_url',
            'prefetched_info.0.url',
            'prefetched_info.0.source_extractor',
            'prefetched_info.0.extractor',
            'prefetched_info.0.extractor_key',
            'prefetched_info.0.ie_key',
            'prefetched_info.0.source_id',
            'prefetched_info.0.id',
            'prefetched_info.0.display_id',
            'prefetched_info.0.title'
        ]
    );
    const download = downloads.length > 0 ? downloads[0] : null;
    if (download && download['prefetched_info'] && !Array.isArray(download['prefetched_info'])) {
        const first_prefetched_info = download['prefetched_info']['0'];
        download['prefetched_info'] = first_prefetched_info ? [first_prefetched_info] : null;
    }
    const should_archive_paused_subscription_skip = download && download['sub_id'] && download['paused'] && !download['finished'];
    const persisted_error_summary = download && typeof download['error_summary'] === 'string'
        ? download['error_summary']
        : '';
    const should_archive_errored_subscription_skip = download && download['sub_id']
        && (persisted_error_summary || download['error_type'])
        && isSkippableSubscriptionDownloadError(persisted_error_summary, download['error_type'])
        && !isTransientSubscriptionDownloadError(persisted_error_summary);
    if (should_archive_paused_subscription_skip) {
        await archiveSubscriptionDownloadBySource(download, 'after being cleared from the download queue');
    } else if (should_archive_errored_subscription_skip) {
        await archiveSkippedSubscriptionDownload(download, persisted_error_summary, download['error_type']);
    }
    return await db_api.removeRecord('download_queue', {uid: download_uid});
}

async function handleDownloadError(download_uid, error_message, error_type = null) {
    if (!download_uid) return;
    const download = await db_api.getRecord('download_queue', {uid: download_uid});
    if (!download || download['error']) return;
    const persisted_error_message = truncateDownloadError(error_message) || 'Unknown download error.';
    if (await scheduleDownloadRetry(download, persisted_error_message)) return;
    const is_skippable_subscription_error = download['sub_id'] && isSkippableSubscriptionDownloadError(persisted_error_message, error_type);
    const is_transient_subscription_error = download['sub_id'] && isTransientSubscriptionDownloadError(persisted_error_message);
    await archiveSkippedSubscriptionDownload(download, persisted_error_message, error_type);
    if (!is_skippable_subscription_error) {
        notifications_api.sendDownloadErrorNotification(download, download['user_uid'], persisted_error_message, error_type);
    }
    await db_api.updateRecord('download_queue', {uid: download['uid']}, {
        error: persisted_error_message,
        error_summary: persisted_error_message,
        finished: true,
        running: false,
        error_type: error_type
    });
    await updateSubscriptionRefreshStatusForSkippedDownload(download, persisted_error_message, error_type);
    if (is_transient_subscription_error) await db_api.removeRecord('download_queue', {uid: download['uid']});
}

async function archiveSkippedSubscriptionDownload(download = null, error_message = '', error_type = null) {
    if (!download || !download['sub_id']) return false;
    if (!isSkippableSubscriptionDownloadError(error_message, error_type)) return false;
    if (isTransientSubscriptionDownloadError(error_message)) return false;
    return await archiveSubscriptionDownloadBySource(download, `after ${error_type || 'download failure'}`);
}

async function updateSubscriptionRefreshStatusForSkippedDownload(download = null, error_message = '', error_type = null) {
    if (!download || !download['sub_id']) return false;
    if (!isSkippableSubscriptionDownloadError(error_message, error_type)) return false;

    const sub = await db_api.getRecord('subscriptions', {id: download['sub_id']});
    if (!sub) return false;

    const refresh_status = sub['refresh_status'] && typeof sub['refresh_status'] === 'object'
        ? {...sub['refresh_status']}
        : {};
    const skipped_count = asNonNegativeInteger(refresh_status['skipped_count']) + 1;
    const queued_count = asNonNegativeInteger(refresh_status['queued_count']);
    const [pending_download_count, running_download_count] = await Promise.all([
        db_api.getRecords('download_queue', {sub_id: download['sub_id'], finished: false}, true),
        db_api.getRecords('download_queue', {sub_id: download['sub_id'], running: true, finished: false}, true)
    ]);
    const should_mark_complete = refresh_status['phase'] === SUBSCRIPTION_REFRESH_QUEUED_PHASE
        && queued_count > 0
        && skipped_count >= queued_count
        && pending_download_count === 0
        && running_download_count === 0;

    const updated_refresh_status = {
        ...refresh_status,
        skipped_count: skipped_count,
        updated_at: Date.now()
    };
    if (should_mark_complete) {
        updated_refresh_status['phase'] = SUBSCRIPTION_REFRESH_COMPLETE_PHASE;
        updated_refresh_status['completed_at'] = updated_refresh_status['completed_at'] || Date.now();
    }

    return await db_api.updateRecord('subscriptions', {id: download['sub_id']}, {refresh_status: updated_refresh_status});
}

async function archiveSubscriptionDownloadBySource(download = null, reason = 'after being skipped') {
    if (!download || !download['sub_id']) return false;
    const archive_identity = getArchiveIdentityFromDownload(download);
    if (!archive_identity) {
        logger.warn(`Could not archive failed subscription download '${download['uid']}' because no source id was available.`);
        return false;
    }

    try {
        await archive_api.addToArchive(
            archive_identity.extractor,
            archive_identity.id,
            download['type'],
            archive_identity.title,
            download['user_uid'],
            download['sub_id']
        );
        logger.info(`Archived skipped subscription video ${archive_identity.extractor}:${archive_identity.id} ${reason} for subscription ${download['sub_id']}.`);
        return true;
    } catch (e) {
        logger.warn(`Failed to archive skipped subscription video ${archive_identity.extractor}:${archive_identity.id} for subscription ${download['sub_id']}.`);
        logger.warn(e);
        return false;
    }
}

function runDownloadQueueStep(download_uid, step_description, step_runner, error_type) {
    Promise.resolve().then(() => step_runner(download_uid)).catch(async err => {
        const error_message = truncateDownloadError(
            `Unexpected error while ${step_description}: ${formatDownloaderError(err, 'Unknown error')}`
        );
        logger.error(error_message);
        if (err && err.stack) logger.debug(err.stack);
        await handleDownloadError(download_uid, error_message, error_type);
    });
}

exports.setupDownloads = async () => {
    await fixDownloadState();
    setInterval(checkDownloads, 1000);
}

// Below setupDownloads, which has to exist by now if the database is ready already.
if (db_api.database_initialized) {
    exports.setupDownloads();
} else {
    db_api.database_initialized_bs.subscribe(init => {
        if (init) exports.setupDownloads();
    });
}

async function fixDownloadState() {
    const running_downloads = await db_api.getRecords(
        'download_queue',
        {running: true, finished: false, error: null},
        false,
        {by: 'timestamp_start', order: 1},
        null,
        ['uid', 'running', 'finished_step', 'step_index']
    );
    for (let i = 0; i < running_downloads.length; i++) {
        await db_api.updateRecord('download_queue', {uid: running_downloads[i]['uid']}, getPausedDownloadUpdate(running_downloads[i]));
    }
}
exports.fixDownloadState = fixDownloadState;

function getRetryableDownloadStepUpdate(download) {
    const update_obj = {finished_step: true, running: false};
    if (download['step_index'] > 0) {
        update_obj['step_index'] = download['step_index'] - 1;
    }
    return update_obj;
}

function getPausedDownloadUpdate(download) {
    const update_obj = {paused: true, running: false};
    if (download['running'] || !download['finished_step']) {
        Object.assign(update_obj, getRetryableDownloadStepUpdate(download));
    }
    return update_obj;
}

function getResumedDownloadUpdate(download) {
    const update_obj = {paused: false};
    if (download['running'] || !download['finished_step']) {
        Object.assign(update_obj, getRetryableDownloadStepUpdate(download));
    }
    return update_obj;
}

async function checkDownloads() {
    if (!should_check_downloads || check_downloads_in_progress) return;
    check_downloads_in_progress = true;

    try {
        const downloads = await db_api.getRecords(
            'download_queue',
            {finished: false},
            false,
            {by: 'timestamp_start', order: 1},
            null,
            DOWNLOAD_QUEUE_CHECK_PROJECTION_FIELDS
        );

        await mutex.runExclusive(async () => {
            // avoid checking downloads unnecessarily, but double check that should_check_downloads is still true
            const running_downloads = downloads.filter(download => !download['paused'] && !download['finished']);
            if (running_downloads.length === 0) {
                should_check_downloads = false;
                logger.verbose('Disabling checking downloads as none are available.');
            }
            return;
        });

        let running_downloads_count = downloads.filter(download => download['running']).length;
        const now = Date.now();
        const waiting_downloads = downloads.filter(download => !download['paused'] && download['finished_step'] && !download['finished']
            && !isWaitingToRetry(download, now));
        const running_downloads = downloads.filter(download => download['running']);
        const running_capped_queue_group_counts = new Map();

        for (const running_download of running_downloads) {
            const capped_queue_group = getCappedQueueGroup(running_download);
            if (!capped_queue_group) continue;

            const existing_group_count = running_capped_queue_group_counts.get(capped_queue_group.key) || 0;
            running_capped_queue_group_counts.set(capped_queue_group.key, existing_group_count + 1);
        }

        const running_exclusive_downloads = running_downloads
            .filter(download => isExclusivePlaylistDownload(download))
            .sort((download1, download2) => download1.timestamp_start - download2.timestamp_start);
        const waiting_exclusive_downloads = waiting_downloads
            .filter(download => isExclusivePlaylistDownload(download))
            .sort((download1, download2) => download1.timestamp_start - download2.timestamp_start);

        let exclusive_playlist_group_key = null;
        if (running_exclusive_downloads.length > 0) {
            exclusive_playlist_group_key = getExclusivePlaylistGroupKey(running_exclusive_downloads[0]);
        } else if (waiting_exclusive_downloads.length > 0) {
            exclusive_playlist_group_key = getExclusivePlaylistGroupKey(waiting_exclusive_downloads[0]);
        }
        let running_exclusive_group_count = exclusive_playlist_group_key
            ? running_exclusive_downloads.filter(download => getExclusivePlaylistGroupKey(download) === exclusive_playlist_group_key).length
            : 0;
        const exclusive_playlist_concurrency_limit = getExclusivePlaylistConcurrencyLimit();
        const minimum_sleep_between_downloads_ms = getMinimumSleepBetweenDownloadsMs();

        for (let i = 0; i < waiting_downloads.length; i++) {
            const waiting_download = waiting_downloads[i];
            const waiting_download_is_exclusive = isExclusivePlaylistDownload(waiting_download);
            const waiting_download_group_key = waiting_download_is_exclusive ? getExclusivePlaylistGroupKey(waiting_download) : null;

            if (exclusive_playlist_group_key) {
                if (!waiting_download_is_exclusive || waiting_download_group_key !== exclusive_playlist_group_key) {
                    continue;
                }

                const has_running_download_outside_group = running_downloads.some(download => {
                    if (!download['running']) return false;
                    if (!isExclusivePlaylistDownload(download)) return true;
                    return getExclusivePlaylistGroupKey(download) !== exclusive_playlist_group_key;
                });
                if (has_running_download_outside_group) {
                    continue;
                }

                if (running_exclusive_group_count >= exclusive_playlist_concurrency_limit) {
                    continue;
                }
            } else {
                const max_concurrent_downloads = config_api.getConfigItem('ytdl_max_concurrent_downloads');
                if (hasReachedConcurrentDownloadLimit(max_concurrent_downloads, running_downloads_count)) break;
            }

            const capped_queue_group = getCappedQueueGroup(waiting_download);
            if (capped_queue_group) {
                const running_group_count = running_capped_queue_group_counts.get(capped_queue_group.key) || 0;
                if (running_group_count >= capped_queue_group.limit) {
                    continue;
                }
            }

            if (waiting_download['finished_step'] && !waiting_download['finished']) {
                if (getRemainingSleepBeforeNextDownloadStartMs(minimum_sleep_between_downloads_ms) > 0) {
                    break;
                }

                if (waiting_download['sub_id']) {
                    const sub_missing = !(await db_api.getRecord('subscriptions', {id: waiting_download['sub_id']}));
                    if (sub_missing) {
                        handleDownloadError(waiting_download['uid'], `Download failed as subscription with id '${waiting_download['sub_id']}' is missing!`, 'sub_id_missing');
                        continue;
                    }
                }
                // move to next step
                running_downloads_count++;
                markDownloadQueueStart(minimum_sleep_between_downloads_ms);
                if (waiting_download['step_index'] === 0) {
                    runDownloadQueueStep(waiting_download['uid'], 'getting download info', exports.collectInfo, 'info_retrieve_failed');
                } else if (waiting_download['step_index'] === 1) {
                    runDownloadQueueStep(waiting_download['uid'], 'downloading file', exports.downloadQueuedFile, 'unknown_error');
                }

                if (capped_queue_group) {
                    const updated_group_count = (running_capped_queue_group_counts.get(capped_queue_group.key) || 0) + 1;
                    running_capped_queue_group_counts.set(capped_queue_group.key, updated_group_count);
                }

                if (exclusive_playlist_group_key && waiting_download_group_key === exclusive_playlist_group_key) {
                    running_exclusive_group_count++;
                    if (running_exclusive_group_count >= exclusive_playlist_concurrency_limit) {
                        break;
                    }
                }

                if (minimum_sleep_between_downloads_ms > 0) {
                    break;
                }
            }
        }
    } finally {
        check_downloads_in_progress = false;
    }
}
exports.checkDownloads = checkDownloads;

async function killActiveDownload(download) {
    const child_process = download_to_child_process[download['uid']];
    if (download['step_index'] === 2 && child_process) {
        await youtubedl_api.killYoutubeDLProcess(child_process);
        delete download_to_child_process[download['uid']];
    }
}

function getDownloadableInfoItems(info = []) {
    if (!Array.isArray(info)) return [];
    return info.filter(info_obj => info_obj && info_obj['_filename']);
}

exports.collectInfo = async (download_uid) => {
    const download = await db_api.getRecord('download_queue', {uid: download_uid});
    if (download['paused']) {
        return;
    }
    logger.verbose(`Collecting info for download ${download_uid}`);
    await db_api.updateRecord('download_queue', {uid: download_uid}, {step_index: 1, finished_step: false, running: true});

    const url = download['url'];
    const type = download['type'];
    const options = download['options'];

    if (download['user_uid'] && !options.customFileFolderPath) {
        let usersFileFolder = config_api.getConfigItem('ytdl_users_base_path');
        const user_path = path.join(usersFileFolder, download['user_uid'], type);
        options.customFileFolderPath = user_path + path.sep;
    }

    let args = await exports.generateArgs(url, type, options, download['user_uid']);

    // get video info prior to download
    const has_prefetched_info = Array.isArray(download['prefetched_info']) && download['prefetched_info'].length > 0;
    let info = has_prefetched_info ? download['prefetched_info'] : await exports.getVideoInfoByURL(url, args, download_uid, options);

    if (!info || info.length === 0) {
        // info failed, error presumably already recorded
        return;
    }

    let downloadable_info = getDownloadableInfoItems(info);
    if (downloadable_info.length === 0 && has_prefetched_info) {
        // Flat-playlist subscription discovery queues minimal metadata. Fall back
        // to a normal info lookup when the prefetched payload is not downloadable.
        info = await exports.getVideoInfoByURL(url, args, download_uid, options);
        if (!info || info.length === 0) {
            return;
        }
        downloadable_info = getDownloadableInfoItems(info);
    }

    info = downloadable_info;
    if (info.length === 0) {
        const error_message = `No downloadable items were found while retrieving info for URL ${url}`;
        logger.error(error_message);
        if (download_uid) {
            await handleDownloadError(download_uid, error_message, 'no_downloadable_items');
        }
        return;
    }

    let category = null;

    // check if it fits into a category. If so, then get info again using new args
    if (info.length === 1 || config_api.getConfigItem('ytdl_allow_playlist_categorization')) category = await categories_api.categorize(info);

    // set custom output if the category has one and re-retrieve info so the download manager has the right file name
    if (category && category['custom_output']) {
        options.customOutput = category['custom_output'];
        args = await exports.generateArgs(url, type, options, download['user_uid']);
        info = await exports.getVideoInfoByURL(url, args, download_uid, options);
        // Failed, or set to be tried again: either is recorded already.
        if (!info || info.length === 0) return;
    }

    // A pasted list skips what the library already has whatever the setting says.
    const retry_duplicate = ['copy', 'overwrite'].includes(options.duplicateAction);
    if (retry_duplicate && info.length !== 1) {
        await handleDownloadError(download_uid, 'A duplicate retry must contain exactly one file.', 'duplicate_retry_failed');
        return;
    }
    const skip_duplicates = !retry_duplicate && (!!config_api.getConfigItem('ytdl_warn_on_duplicate') || options.skipDuplicates === true);

    // A clip is named for its range, the way a snip is, so it never takes the name the whole
    // video would have, and is only ever a duplicate of the same clip.
    const clip_range = files_api.normalizeClipRange(options.cropFileSettings);
    if (clip_range) {
        const label_range = info.length === 1 ? files_api.resolveClipRange(clip_range, info[0]['duration']) : clip_range;
        const clip_output_suffix = ` [${files_api.formatClipLabel('clip', label_range)}]`;
        args = applyOutputSuffixToArgs(args, clip_output_suffix);
        info = applyOutputSuffixToInfo(info, clip_output_suffix);
    }
    const info_to_match = clip_range
        ? info.map(info_obj => files_api.buildClipInfo(info_obj, 'clip', files_api.resolveClipRange(clip_range, info_obj['duration'])))
        : info;

    const duplicate_matches = skip_duplicates
        ? await findDuplicateMatchesForInfo(info_to_match, type, download['user_uid'])
        : [];
    // Whatever is already at a path and is not this download's duplicate, a clip of the video
    // for one, keeps its file: the download gets a name of its own. So does a path another
    // download under way is going to write. Two songs of the same name queued together, as a
    // Spotify playlist's can be, both found their path free, and the second download wrote
    // over the first. The path is checked and claimed under a lock, so two downloads looked up
    // at once cannot both find it free.
    await output_path_mutex.runExclusive(async () => {
        const claimed_paths = await getOutputPathsClaimedByOtherDownloads(download_uid);
        const output_collision_paths = getExistingOutputCollisionPaths(getInfoItemsWithoutDuplicates(info, duplicate_matches), type, claimed_paths);
        if (retry_duplicate) {
            // Both choices download to a fresh path. The old media stays usable until registration succeeds.
            info = applyOutputSuffixToInfo(info, ` [redownload-${download_uid}]`);
            const output_template = utils.removeFileExtension(info[0]._filename).replace(/%/g, '%%') + '.%(ext)s';
            args = stripArgsWithValues(args, ['--download-archive']);
            args.push('-o', output_template);
        } else if (output_collision_paths.length > 0) {
            const duplicate_output_suffix = ` [duplicate-${String(download_uid || '').slice(0, 8)}]`;
            args = applyOutputSuffixToArgs(args, duplicate_output_suffix);
            info = applyOutputSuffixToInfo(info, duplicate_output_suffix);
        }
        await db_api.updateRecord('download_queue', {uid: download_uid},
            {files_to_check_for_progress: getFilesToCheckForProgress(getInfoItemsWithoutDuplicates(info, duplicate_matches))});
    });

    const stripped_category = category ? {name: category['name'], uid: category['uid']} : null;
    const info_without_duplicates = skip_duplicates
        ? getInfoItemsWithoutDuplicates(info, duplicate_matches)
        : info;
    const playlist_item_progress = buildDuplicateAwarePlaylistItemProgress(info, duplicate_matches);
    const duplicate_file_uids = playlist_item_progress
        ? buildOrderedFileUIDsFromPlaylistProgress(playlist_item_progress, [])
        : [];
    const single_duplicate_file_uids = info.length === 1 && duplicate_matches[0] && duplicate_matches[0].uid
        ? [duplicate_matches[0].uid]
        : duplicate_file_uids;

    const raw_title = info.length > 1 ? info[0]['playlist_title'] || info[0]['playlist'] : info[0]['title'];
    const base_title = getPlaylistBaseTitle(url, raw_title, options, info[0]);
    const chunk_range_label = options && options.playlistChunkRange ? options.playlistChunkRange : null;
    const chunk_index = options && options.playlistChunkIndex ? options.playlistChunkIndex : null;
    const chunk_count = options && options.playlistChunkCount ? options.playlistChunkCount : null;
    const title = formatChunkedPlaylistTitle(base_title, chunk_range_label, chunk_index, chunk_count);

    if (skip_duplicates && info_without_duplicates.length === 0 && single_duplicate_file_uids.length > 0) {
        await db_api.updateRecord('download_queue', {uid: download_uid}, {
            finished_step: true,
            running: false,
            title: title,
            playlist_item_progress: playlist_item_progress,
            category: stripped_category,
            prefetched_info: null
        });
        await finalizeDuplicateOnlyDownload(download_uid, download, playlist_item_progress, single_duplicate_file_uids);
        return;
    }

    // Library duplicates get the retry choice even when archived. Archive-only entries still stop here.
    // The archive lists whole videos, so it has nothing to say about a clip of one.
    const useYoutubeDLArchive = config_api.getConfigItem('ytdl_use_youtubedl_archive');
    if (useYoutubeDLArchive && !options.ignoreArchive && info.length === 1 && !clip_range) {
        const info_obj = info[0];
        const exists_in_archive = await archive_api.existsInArchive(info_obj['extractor'], info_obj['id'], type, download['user_uid'], download['sub_id']);
        if (exists_in_archive) {
            const error = `File '${info_obj['title']}' already exists in archive! Disable the archive or override to continue downloading.`;
            logger.warn(error);
            if (download_uid) {
                await handleDownloadError(download_uid, error, 'exists_in_archive');
                return;
            }
        }
    }

    const info_for_download = info_without_duplicates.length > 0 ? info_without_duplicates : info;
    const args_for_download = info_for_download.length !== info.length
        ? applyPlaylistSelectionToArgs(args, info_for_download)
        : args;
    const expected_file_size = utils.getExpectedFileSize(info_for_download);
    const files_to_check_for_progress = getFilesToCheckForProgress(info_for_download);

    await db_api.updateRecord('download_queue', {uid: download_uid}, {args: args_for_download,
                                                                    finished_step: true,
                                                                    running: false,
                                                                    options: options,
                                                                    files_to_check_for_progress: files_to_check_for_progress,
                                                                    expected_file_size: expected_file_size,
                                                                    title: title,
                                                                    playlist_item_progress: playlist_item_progress,
                                                                    category: stripped_category,
                                                                    prefetched_info: null,
                                                                    duplicate_skip_only: false,
                                                                    duplicate_skip_count: single_duplicate_file_uids.length
                                                                });
}

exports.downloadQueuedFile = async(download_uid, customDownloadHandler = null) => {
    const download = await db_api.getRecord('download_queue', {uid: download_uid});
    if (download['paused']) {
        return;
    }
    logger.verbose(`Downloading ${download_uid}`);
    const audioFolderPath = config_api.getConfigItem('ytdl_audio_folder_path');
    const videoFolderPath = config_api.getConfigItem('ytdl_video_folder_path');
    const usersFolderPath = config_api.getConfigItem('ytdl_users_base_path');
    await db_api.updateRecord('download_queue', {uid: download_uid}, {step_index: 2, finished_step: false, running: true});

    const url = download['url'];
    const type = download['type'];
    const options = download['options'];
    const args = download['args'];
    const downloader_fork = getPreferredDownloaderFork(options);
    const runtime_download_args = appendRealtimeProgressArgs(Array.isArray(args) ? [...args] : [], downloader_fork);
    const category = download['category'];
    let fileFolderPath = type === 'audio' ? audioFolderPath : videoFolderPath;
    if (options.customFileFolderPath) {
        fileFolderPath = options.customFileFolderPath;
    } else if (download['user_uid']) {
        fileFolderPath = path.join(usersFolderPath, download['user_uid'], type);
    }
    fs.ensureDirSync(fileFolderPath);

    const start_time = Date.now();

    const progress_check_interval_ms = getProgressCheckIntervalMs(download);
    const download_checker = setInterval(() => checkDownloadPercent(download['uid']), progress_check_interval_ms);
    // Kick off an immediate check so fast downloads do not wait a full interval before first update.
    checkDownloadPercent(download['uid']);
    const file_objs = [];
    // download file
    let detach_output_progress_listeners = () => {};
    let parsed_output;
    let err;
    try {
        const {child_process, callback} = await youtubedl_api.runYoutubeDL(url, runtime_download_args, customDownloadHandler, downloader_fork);
        detach_output_progress_listeners = attachDownloadProgressOutputListeners(download['uid'], child_process, download);
        if (child_process) download_to_child_process[download['uid']] = child_process;
        ({parsed_output, err} = await callback);
    } finally {
        clearInterval(download_checker);
        detach_output_progress_listeners();
        delete download_to_child_process[download['uid']];
    }
    let end_time = Date.now();
    let difference = (end_time - start_time)/1000;
    logger.debug(`${type === 'audio' ? 'Audio' : 'Video'} download delay: ${difference} seconds.`);
    if (options.replaceFileUID) {
        const latest_download = await db_api.getRecord('download_queue', {uid: download_uid});
        if (!latest_download || latest_download.paused || latest_download.cancelled || latest_download.error) return false;
        // Successful processes can return warning text in err; failed processes return an Error.
        if ((err && typeof err !== 'string') || !Array.isArray(parsed_output) || parsed_output.length !== 1) {
            await handleDownloadError(download_uid, 'The replacement download did not complete successfully. The original file was kept.', 'replacement_failed');
            return false;
        }
    }
    if (!parsed_output) {
        const errored_download = await db_api.getRecord('download_queue', {uid: download_uid});
        // Stopped on purpose. A pause or a cancel records that itself.
        if (errored_download && (errored_download['paused'] || errored_download['cancelled'])) return;
        const error_message = formatDownloaderError(err);
        logger.error(error_message);
        await handleDownloadError(download_uid, error_message, 'unknown_error');
        return false;
    } else if (parsed_output) {
        if (parsed_output.length === 0 || parsed_output[0].length === 0) {
            // ERROR!
            const error_message = `No output received for video download, check if it exists in your archive.`;
            await handleDownloadError(download_uid, error_message, 'no_output');
            logger.warn(error_message);
            return false;
        }

        const clip_range = files_api.normalizeClipRange(options.cropFileSettings);
        for (const output_json of parsed_output) {
            if (!output_json) {
                continue;
            }
            if (!output_json['_filename']) {
                logger.warn(`Skipping output item without _filename for download '${download_uid}'.`);
                continue;
            }

            // get filepath with no extension
            const filepath_no_extension = utils.removeFileExtension(output_json['_filename']);

            const ext = type === 'audio' ? '.mp3' : '.mp4';
            const full_file_path = filepath_no_extension + ext;
            const file_name = filepath_no_extension.substring(fileFolderPath.length, filepath_no_extension.length);

            if (type === 'video' && url.includes('twitch.tv/videos/') && url.split('twitch.tv/videos/').length > 1
                && config_api.getConfigItem('ytdl_twitch_auto_download_chat')) {
                    let vodId = url.split('twitch.tv/videos/')[1];
                    vodId = vodId.split('?')[0];
                    // Not awaited, so the download does not wait on the chat; a failure is only logged.
                    twitch_api.downloadTwitchChatByVODID(vodId, file_name, type, download['user_uid'])
                        .catch(err => logger.error(`Could not download the Twitch chat of VOD ${vodId}: ${err.message}`));
            }

            // renames file if necessary due to bug
            if (!fs.existsSync(output_json['_filename']) && fs.existsSync(output_json['_filename'] + '.webm')) {
                try {
                    fs.renameSync(output_json['_filename'] + '.webm', output_json['_filename']);
                    logger.info('Renamed ' + file_name + '.webm to ' + file_name);
                } catch {
                    logger.error(`Failed to rename file ${output_json['_filename']} to its appropriate extension.`);
                }
            }

            // A clip goes by its own title and length, here and in its info JSON.
            const clip = clip_range ? files_api.resolveClipRange(clip_range, output_json['duration']) : null;
            const file_info = clip ? files_api.buildClipInfo(output_json, 'clip', clip) : output_json;

            if (type === 'audio') {
                // A track found for a Spotify playlist is tagged as the playlist lists it,
                // rather than as the video it was found as.
                const track_metadata = options.trackMetadata && typeof options.trackMetadata === 'object' ? options.trackMetadata : {};
                let tags = {
                    title: track_metadata.title || file_info['title'],
                    artist: track_metadata.artist || (output_json['artist'] ? output_json['artist'] : output_json['uploader'])
                }
                let success = NodeID3.write(tags, utils.removeFileExtension(output_json['_filename']) + '.mp3');
                if (!success) logger.error('Failed to apply ID3 tag to audio file ' + output_json['_filename']);
            }

            if (config_api.getConfigItem('ytdl_generate_nfo_files')) {
                exports.generateNFOFile(file_info, `${filepath_no_extension}.nfo`);
            }

            // yt-dlp's cuts leave the audio after each one late. Before the crop, which would
            // re-encode the lag into the file for good.
            if (type === 'video' && cut_audio.cutsRanges(args)) {
                try {
                    const dropped = await cut_audio.resync(full_file_path);
                    if (dropped > 0) logger.verbose(`Dropped ${dropped} audio packets that cutting left in '${full_file_path}', putting its audio back in sync.`);
                } catch (err) {
                    logger.warn(`Could not put the audio of '${full_file_path}' back in sync after cutting it: ${err.message}`);
                }
            }

            let crop_settings = options.cropFileSettings;
            let is_clip = false;
            if (clip) {
                // Left whole when the crop fails, it is registered as the video it is.
                is_clip = await utils.cropFile(full_file_path, clip.start, clip.end, ext);
                crop_settings = is_clip ? {cropFileStart: clip.start, cropFileEnd: clip.end} : null;
                if (is_clip) {
                    try {
                        await files_api.writeClipInfoJson(full_file_path, type, clip);
                    } catch (err) {
                        logger.warn(`Could not mark '${full_file_path}' as a clip in its info JSON: ${err.message}`);
                    }
                }
            } else if (options.cropFileSettings) {
                await utils.cropFile(full_file_path, options.cropFileSettings.cropFileStart, options.cropFileSettings.cropFileEnd, ext);
            }

            // registers file in DB
            const file_obj = await files_api.registerFileDB(full_file_path, type, download['user_uid'], category, download['sub_id'] ? download['sub_id'] : null, crop_settings, null, false, options.replaceFileUID);
            if (!file_obj) {
                logger.warn(`Failed to register downloaded file '${full_file_path}' in DB.`);
                continue;
            }

            // The archive lists whole videos. A clip of one in it refused the video itself.
            if (!is_clip) {
                await archive_api.addToArchive(output_json['extractor'], output_json['id'], type, output_json['title'], download['user_uid'], download['sub_id']);
            }

            notifications_api.sendDownloadNotification(file_obj, download['user_uid']);
            // Queued, not awaited: a slow hook does not hold up the download.
            hooks_api.queueDownloadFinishedHooks(file_obj, download);
            // Queued as well, and does nothing unless comments are retrieved for new downloads.
            const sync = options.playlistSync;
            comments_api.queueForDownload(file_obj, {spotify: !!options.spotifySyncUid,
                youtube_sync_uid: sync && sync.source === 'youtube' ? sync.sync_uid : null});

            file_objs.push(file_obj);
        }

        let container = null;
        const is_chunked_playlist_batch_download = !!(options && options.playlistBatchId && options.playlistChunkRange);
        const latest_download = await db_api.getRecord('download_queue', {uid: download_uid});
        const ordered_file_uids = buildOrderedFileUIDsFromPlaylistProgress(latest_download ? latest_download['playlist_item_progress'] : null, file_objs);

        if (ordered_file_uids.length > 1) {
            if (!is_chunked_playlist_batch_download) {
                // create playlist
                container = await files_api.createPlaylist(download['title'], ordered_file_uids, download['user_uid']);
            }
        } else if (ordered_file_uids.length === 1) {
            container = await files_api.getVideo(ordered_file_uids[0], download['user_uid']);
        } else {
            const error_message = 'Downloaded file failed to result in metadata object.';
            logger.error(error_message);
            await handleDownloadError(download_uid, error_message, 'no_metadata');
        }

        const file_uids = ordered_file_uids;
        const playlist_item_progress = finalizePlaylistItemProgress(latest_download ? latest_download['playlist_item_progress'] : null, parsed_output);
        await db_api.updateRecord('download_queue', {uid: download_uid}, {finished_step: true, finished: true, running: false, step_index: 3, percent_complete: 100, playlist_item_progress: playlist_item_progress, file_uids: file_uids, container: container});
        await finalizePlaylistBatchContainer(download_uid);
        notifyPlaylistSync(download_uid, options);
        return file_uids;
    }
}

// helper functions

function normalizeSelectedAudioLanguage(selected_audio_language) {
    if (typeof selected_audio_language !== 'string') return null;
    const normalized_language = selected_audio_language.trim();
    return normalized_language !== '' ? normalized_language : null;
}

function normalizeSelectedSubtitleLanguage(selected_subtitle_language) {
    if (typeof selected_subtitle_language !== 'string') return null;
    const normalized_language = selected_subtitle_language.trim();
    return normalized_language !== '' ? normalized_language : null;
}

function normalizeSelectedSubtitleType(selected_subtitle_type) {
    if (typeof selected_subtitle_type !== 'string') return null;
    const normalized_type = selected_subtitle_type.trim().toLowerCase();
    return ['manual', 'automatic'].includes(normalized_type) ? normalized_type : null;
}

function shouldForceYtDlpForCustomQualityConfiguration(custom_quality_configuration) {
    if (typeof custom_quality_configuration !== 'string') return false;
    const normalized_quality_configuration = custom_quality_configuration.trim();
    if (normalized_quality_configuration === '') return false;

    return normalized_quality_configuration.includes('[language=')
        || /^\d+-\d+(?:\+\d+-\d+)?$/.test(normalized_quality_configuration);
}

function getPreferredDownloaderFork(options = {}) {
    if (options.forceYtDlp) return 'yt-dlp';
    if (isYtDlpImpersonationEnabled()) return 'yt-dlp';
    const selected_audio_language = normalizeSelectedAudioLanguage(options.selectedAudioLanguage);
    const selected_subtitle_language = normalizeSelectedSubtitleLanguage(options.selectedSubtitleLanguage);
    const custom_quality_configuration = typeof options.customQualityConfiguration === 'string'
        ? options.customQualityConfiguration
        : '';
    return (selected_audio_language || selected_subtitle_language || shouldForceYtDlpForCustomQualityConfiguration(custom_quality_configuration))
        ? 'yt-dlp'
        : config_api.getConfigItem('ytdl_default_downloader');
}
exports.getPreferredDownloaderFork = getPreferredDownloaderFork;

function buildAudioLanguageSelector(base_selector, selected_audio_language) {
    if (!selected_audio_language) return base_selector;
    return `best[language=${selected_audio_language}]/${base_selector}[language=${selected_audio_language}]/${base_selector}/best`;
}

function buildFormatSortOrder(selected_audio_language = null, preferred_height = null) {
    const sort_fields = [];
    if (selected_audio_language) sort_fields.push(`lang:${selected_audio_language}`);
    if (preferred_height) sort_fields.push(`res:${preferred_height}`);
    return sort_fields.join(',');
}

/*************************************************
 * Steer a video download towards the preferred
 * codec, when one is set.
 *
 * Resolution stays ahead of the codec in the sort,
 * so this picks the codec at the best resolution
 * on offer rather than a smaller video that
 * happens to be in it. yt-dlp reads 'vcodec:h265'
 * as "the best codec no better than h265", so a
 * source without HEVC falls back to H.264 first,
 * which converts to HEVC more cleanly than AV1.
 *
 * Only touches a -S this app is about to add; the
 * caller still drops the whole -S when custom
 * args already sort formats their own way.
 ************************************************/
function applyPreferredCodecSort(quality_args) {
    const sort_codec = codecs.getFormatSortCodec(codecs.normalizePreferredCodec(config_api.getConfigItem('ytdl_preferred_codec')));
    if (!sort_codec || !Array.isArray(quality_args)) return quality_args;

    const sort_index = quality_args.indexOf('-S');
    if (sort_index === -1) return [...quality_args, '-S', `res,vcodec:${sort_codec}`];

    const fields = quality_args[sort_index + 1].split(',').filter(Boolean);
    if (!fields.some(field => field === 'res' || field.startsWith('res:'))) fields.push('res');
    fields.push(`vcodec:${sort_codec}`);
    const updated_args = [...quality_args];
    updated_args[sort_index + 1] = fields.join(',');
    return updated_args;
}
exports.applyPreferredCodecSort = applyPreferredCodecSort;

function buildPreferredVideoSelector(selected_audio_language, video_filter = '') {
    const bestvideo_selector = `bestvideo${video_filter}`;
    const best_selector = `best${video_filter}`;
    if (!selected_audio_language) return video_filter ? `${best_selector}+bestaudio` : 'bestvideo+bestaudio';
    return `${best_selector}[language=${selected_audio_language}]/${bestvideo_selector}+bestaudio[language=${selected_audio_language}]/${bestvideo_selector}+bestaudio/${best_selector}`;
}

function buildSubtitleArgs(selected_subtitle_language, selected_subtitle_type = 'manual') {
    if (!selected_subtitle_language) return null;
    const subtitle_args = [
        '--sub-langs',
        selected_subtitle_language,
        '--sub-format',
        'srt/vtt/best',
        '--embed-subs'
    ];

    if (selected_subtitle_type === 'automatic') {
        subtitle_args.unshift('--write-auto-subs');
    } else {
        subtitle_args.unshift('--write-subs');
    }

    return subtitle_args;
}

exports.generateArgs = async (url, type, options, user_uid = null, simulated = false, include_global_args = true) => {
    const default_downloader = getPreferredDownloaderFork(options);

    if (!simulated && default_downloader === 'youtube-dl') {
        logger.warn('It is recommended you use yt-dlp! To prevent failed downloads, change the downloader in your settings menu to yt-dlp and restart your instance.')
    }

    const audioFolderPath = config_api.getConfigItem('ytdl_audio_folder_path');
    const videoFolderPath = config_api.getConfigItem('ytdl_video_folder_path');
    const usersFolderPath = config_api.getConfigItem('ytdl_users_base_path');

    const videopath = config_api.getConfigItem('ytdl_default_file_output') ? config_api.getConfigItem('ytdl_default_file_output') : '%(title)s';
    const globalArgs = config_api.getConfigItem('ytdl_custom_args');
    const useCookies = config_api.getConfigItem('ytdl_use_cookies');
    const is_audio = type === 'audio';

    let fileFolderPath = type === 'audio' ? audioFolderPath : videoFolderPath; // TODO: fix
    if (options.customFileFolderPath) {
        fileFolderPath = options.customFileFolderPath;
    } else if (user_uid) {
        fileFolderPath = path.join(usersFolderPath, user_uid, fileFolderPath);
    }

    if (options.customFileFolderPath) fileFolderPath = options.customFileFolderPath;

    /*************************************************
     * The last point every download passes through,
     * whichever way it got here.
     *
     * Checking these in the HTTP handlers is not
     * enough on its own: a subscription stores its
     * custom arguments and replays them on every
     * refresh, and a queued download resumes from a
     * stored record. Neither goes anywhere near a
     * request handler, so arguments written before
     * this existed -- or written by any other path --
     * are checked here as well.
     ************************************************/
    const customArgs = utils.quarantineDisallowedDownloadArgs(options.customArgs, 'download');
    const additionalArgs = utils.quarantineDisallowedDownloadArgs(options.additionalArgs, 'download');
    let customOutput = utils.sanitizeCustomOutput(options.customOutput, fileFolderPath);
    const customQualityConfiguration = options.customQualityConfiguration;
    const selectedAudioLanguage = normalizeSelectedAudioLanguage(options.selectedAudioLanguage);
    const selectedSubtitleLanguage = is_audio ? null : normalizeSelectedSubtitleLanguage(options.selectedSubtitleLanguage);
    const selectedSubtitleType = normalizeSelectedSubtitleType(options.selectedSubtitleType) || 'manual';

    // video-specific args
    const selectedHeight = options.selectedHeight;
    const maxHeight = options.maxHeight;
    const heightParam = selectedHeight || maxHeight;

    // audio-specific args
    const maxBitrate = options.maxBitrate;

    const youtubeUsername = options.youtubeUsername;
    const youtubePassword = options.youtubePassword;

    const language_sort_order = default_downloader === 'yt-dlp'
        ? buildFormatSortOrder(selectedAudioLanguage)
        : '';
    const should_preserve_selected_format_args = !!(customQualityConfiguration || selectedAudioLanguage || heightParam);
    const should_preserve_selected_subtitle_args = !!selectedSubtitleLanguage;
    const subtitlePath = buildSubtitleArgs(selectedSubtitleLanguage, selectedSubtitleType);

    let downloadConfig;
    let qualityPath = (is_audio && !options.skip_audio_args)
        ? ['-f', buildAudioLanguageSelector('bestaudio', selectedAudioLanguage), ...(language_sort_order ? ['-S', language_sort_order] : [])]
        : ['-f', buildPreferredVideoSelector(selectedAudioLanguage), ...(language_sort_order ? ['-S', language_sort_order] : []), '--merge-output-format', 'mp4'];
    const is_youtube = url.includes('youtu');
    if (!is_audio && !is_youtube) {
        // tiktok videos fail when using the default format
        qualityPath = null;
    }

    if (customArgs) {
        downloadConfig = customArgs.split(',,');
    } else {
        if (customQualityConfiguration) {
            qualityPath = ['-f', customQualityConfiguration, '--merge-output-format', 'mp4'];
        } else if (heightParam && heightParam !== '' && !is_audio) {
            const height_comparator = `height${maxHeight ? '<' : ''}=${heightParam}`;
            const preferred_video_selector = buildPreferredVideoSelector(selectedAudioLanguage, `[${height_comparator}]`);
            const heightFilter = (maxHeight && default_downloader === 'yt-dlp' && !selectedAudioLanguage)
                ? ['-S', `res:${heightParam}`]
                : ['-f', preferred_video_selector, ...((default_downloader === 'yt-dlp' && selectedAudioLanguage)
                    ? ['-S', buildFormatSortOrder(selectedAudioLanguage, heightParam)]
                    : [])];
            qualityPath = [...heightFilter, '--merge-output-format', 'mp4'];
        } else if (is_audio) {
            qualityPath = selectedAudioLanguage
                ? ['-f', buildAudioLanguageSelector('bestaudio', selectedAudioLanguage), ...(language_sort_order ? ['-S', language_sort_order] : []), '--audio-quality', maxBitrate ? maxBitrate : '0']
                : ['--audio-quality', maxBitrate ? maxBitrate : '0']
        }

        // An exact format id has nothing left to sort.
        if (!is_audio && qualityPath && !customQualityConfiguration && default_downloader === 'yt-dlp') {
            qualityPath = applyPreferredCodecSort(qualityPath);
        }

        if (customOutput) {
            customOutput = options.noRelativePath ? customOutput : path.join(fileFolderPath, customOutput);
            downloadConfig = ['-o', `${customOutput}.%(ext)s`, '--write-info-json', '--print-json'];
        } else {
            downloadConfig = ['-o', path.join(fileFolderPath, videopath + (is_audio ? '.%(ext)s' : '.mp4')), '--write-info-json', '--print-json'];
        }

        if (is_audio && !options.skip_audio_args) {
            downloadConfig.push('-x');
            downloadConfig.push('--audio-format', 'mp3');
        }

        if (youtubeUsername && youtubePassword) {
            downloadConfig.push('--username', youtubeUsername, '--password', youtubePassword);
        }

        if (useCookies) {
            if (await fs.pathExists(path.join(__dirname, 'appdata', 'cookies.txt'))) {
                downloadConfig.push('--cookies', path.join('appdata', 'cookies.txt'));
            } else {
                logger.warn('Cookies file could not be found. You can either upload one, or disable \'use cookies\' in the Advanced tab in the settings.');
            }
        }

        const useDefaultDownloadingAgent = config_api.getConfigItem('ytdl_use_default_downloading_agent');
        const customDownloadingAgent = config_api.getConfigItem('ytdl_custom_downloading_agent');
        if (!useDefaultDownloadingAgent && customDownloadingAgent) {
            downloadConfig.splice(0, 0, '--external-downloader', customDownloadingAgent);
        }

        if (config_api.getConfigItem('ytdl_include_thumbnail')) {
            downloadConfig.push('--write-thumbnail');
        }

        // Withheld from a preview asked for by anybody who cannot already read them in the
        // settings page: Downloader.custom_args is redacted out of /api/config for exactly
        // the reason it would leak here -- it holds proxies, headers and credentials.
        if (include_global_args && globalArgs && globalArgs !== '') {
            // adds global args
            if (downloadConfig.indexOf('-o') !== -1 && globalArgs.split(',,').indexOf('-o') !== -1) {
                // if global args has an output, replce the original output with that of global args
                const original_output_index = downloadConfig.indexOf('-o');
                downloadConfig.splice(original_output_index, 2);
            }
            downloadConfig = downloadConfig.concat(globalArgs.split(',,'));
        }

        if (additionalArgs && additionalArgs !== '') {
            downloadConfig = utils.injectArgs(downloadConfig, additionalArgs.split(',,'));
        }

        if (qualityPath) {
            if (should_preserve_selected_format_args) {
                // An explicit per-download selection (quality, height, or audio language) wins
                // over any format args coming from custom args.
                downloadConfig = stripArgsWithValues(downloadConfig, ['-f', '--format', '-S', '--format-sort', '--merge-output-format']);
                downloadConfig.push(...qualityPath);
            } else {
                // Nothing was selected for this download, so qualityPath is only a default.
                // Appending it wholesale would emit a second -f that silently overrides the
                // user's custom args, since yt-dlp honors the last one. Only fill in the
                // format args custom args did not already set.
                downloadConfig.push(...omitAlreadySpecifiedArgs(downloadConfig, qualityPath));
            }
        }

        if (subtitlePath) {
            if (should_preserve_selected_subtitle_args) {
                downloadConfig = stripArgsWithValues(downloadConfig, ['--sub-lang', '--sub-langs', '--sub-format', '--convert-subs']);
                downloadConfig = stripFlagArgs(downloadConfig, ['--write-subs', '--no-write-subs', '--write-auto-subs', '--no-write-auto-subs', '--all-subs', '--embed-subs', '--no-embed-subs']);
            }
            downloadConfig.push(...subtitlePath);
        }

        downloadConfig = appendFilenameSanitizationArgs(downloadConfig, default_downloader);

        const sponsorBlockEnabled = config_api.getConfigItem('ytdl_use_sponsorblock_api');
        if (default_downloader === 'yt-dlp' && sponsorBlockEnabled) {
            if (options.disableSponsorBlock) {
                // Explicit per-download opt-out from UI.
                downloadConfig = stripArgsWithValues(downloadConfig, ['--sponsorblock-remove', '--sponsorblock-mark', '--sponsorblock-api']);
            } else {
                const hasSponsorBlockArgs = downloadConfig.some(arg => typeof arg === 'string' && arg.startsWith('--sponsorblock-'));
                if (!hasSponsorBlockArgs) {
                    // Remove sponsor segments during download unless this request opted out.
                    downloadConfig.push('--sponsorblock-remove', 'sponsor');
                }
            }
        }

        const rate_limit = config_api.getConfigItem('ytdl_download_rate_limit');
        if (rate_limit && downloadConfig.indexOf('-r') === -1 && downloadConfig.indexOf('--limit-rate') === -1) {
            downloadConfig.push('-r', rate_limit);
        }
        
        if (default_downloader === 'yt-dlp') {
            downloadConfig = utils.filterArgs(downloadConfig, ['--print-json']);

            // in yt-dlp -j --no-simulate is preferable
            downloadConfig.push('--no-clean-info-json', '-j', '--no-simulate');

            // yt-dlp-ejs ships inside the yt-dlp binary (and is pip-installed with it in impersonation mode), so it is detected automatically
            // No --remote-components flag needed (would conflict with Deno's --no-remote flag)
        }

    }

    downloadConfig = appendYtDlpImpersonationArgs(downloadConfig, default_downloader);

    // filter out incompatible args
    downloadConfig = filterArgs(downloadConfig, is_audio);

    if (!simulated) {
        logger.verbose(`${default_downloader} args being used (${downloadConfig.length} args)`);
        logger.debug(`${default_downloader} generated args: ${utils.redactCommandArgsForLogging(downloadConfig).join(' ')}`);
    }
    return downloadConfig;
}

/*************************************************
 * Arguments for fetching a library file again in
 * a chosen format, for the Codec discovery task.
 *
 * Deliberately not generateArgs: that one is built
 * for a new download, and brings SponsorBlock
 * cuts, sidecars, output templates and category
 * rules that would all make the new copy differ
 * from the file it replaces. Only what it takes to
 * reach the source comes along -- cookies, the
 * download agent, the rate limit, impersonation.
 * Global custom args do not, because they can
 * reshape the output as easily as they can carry a
 * proxy; a source that needs them to be reached
 * fails here, and the task transcodes instead.
 *
 * With no output template, these are the args for
 * looking up the source's formats.
 ************************************************/
exports.generateReacquireArgs = async ({output_template = null, format_selector = null, merge_output_format = null} = {}) => {
    let args = ['--no-playlist'];
    if (output_template) {
        // --embed-metadata writes the title, uploader and source URL into the container,
        // which is what an import with no sidecar reads back.
        args.push('-o', output_template, '--embed-metadata', '--no-progress');
        if (format_selector) args.push('-f', format_selector);
        if (merge_output_format) args.push('--merge-output-format', merge_output_format);
    }

    if (config_api.getConfigItem('ytdl_use_cookies') && await fs.pathExists(path.join(__dirname, 'appdata', 'cookies.txt'))) {
        args.push('--cookies', path.join('appdata', 'cookies.txt'));
    }

    const customDownloadingAgent = config_api.getConfigItem('ytdl_custom_downloading_agent');
    if (!config_api.getConfigItem('ytdl_use_default_downloading_agent') && customDownloadingAgent) {
        args.push('--external-downloader', customDownloadingAgent);
    }

    const rate_limit = config_api.getConfigItem('ytdl_download_rate_limit');
    if (rate_limit) args.push('-r', rate_limit);

    return appendYtDlpImpersonationArgs(args, 'yt-dlp');
}

function filterInfoLookupArgs(args = []) {
    if (!Array.isArray(args)) return [];

    // Keep selection/output/auth args so predicted filename and size match the real download,
    // but remove flags that write files or trigger an actual download during info lookup.
    const args_to_remove = new Set([
        '--write-info-json',
        '--write-thumbnail',
        '--write-all-thumbnails',
        '--write-description',
        '--write-comments',
        '--write-annotations',
        '--write-subs',
        '--write-auto-subs',
        '--all-subs',
        '--print-json',
        '-j',
        '--dump-json',
        '-J',
        '--dump-single-json',
        '--no-clean-info-json',
        '--no-simulate',
        '--force-write-archive'
    ]);
    const args_with_values_to_remove = new Set([
        '--download-archive',
        '--exec',
        '--exec-before-download',
        '--print'
    ]);

    const filtered_args = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (args_to_remove.has(arg)) continue;

        if (arg === '--print-to-file') {
            // --print-to-file takes a template and destination path.
            i += 2;
            continue;
        }

        if (args_with_values_to_remove.has(arg)) {
            i++;
            continue;
        }

        if (typeof arg === 'string' && arg.startsWith('--print=')) continue;

        filtered_args.push(arg);
    }

    return filtered_args;
}

function describeInfoLookupError(err, downloader_fork = 'downloader') {
    return formatDownloaderError(
        err,
        `${downloader_fork} returned no JSON output and did not provide stderr.`
    );
}

exports.getVideoInfoByURL = async (url, args = [], download_uid = null, options = {}) => {
    logger.debug('getVideoInfoByURL called');
    const downloader_fork = getPreferredDownloaderFork(options);

    // Preserve safe args (notably -o/-f/-S) so progress prediction uses the real
    // filename and selected formats, but strip flags that write files/download data.
    const new_args = filterInfoLookupArgs(args);
    if (url.includes('list=') && !new_args.includes('--ignore-errors')) {
        new_args.push('--ignore-errors');
    }
    new_args.push('--dump-json');

    // Only add cookies if they exist and args do not already provide them.
    if (new_args.indexOf('--cookies') === -1 && await fs.pathExists(path.join(__dirname, 'appdata', 'cookies.txt'))) {
        new_args.push('--cookies', path.join('appdata', 'cookies.txt'));
    }

    // yt-dlp-ejs ships inside the yt-dlp binary (and is pip-installed with it in impersonation mode), so it is detected automatically
    // No --remote-components flag needed (would conflict with Deno's --no-remote flag)

    logger.debug(`About to call runYoutubeDL with args: ${utils.redactCommandArgsForLogging(new_args).join(' ')}`);
    let {callback} = await youtubedl_api.runYoutubeDL(url, new_args, null, downloader_fork);
    logger.debug('runYoutubeDL returned, now waiting for callback');
    const {parsed_output, err} = await callback;
    logger.debug(`Callback resolved. parsed_output length: ${parsed_output ? parsed_output.length : 'null'}`);
    if (!parsed_output || parsed_output.length === 0) {
        const error_details = describeInfoLookupError(err, downloader_fork);
        const is_join_only = error_details.includes('Join this channel to get access to members-only content');
        const error_type = is_join_only ? 'join_only' : 'info_retrieve_failed';
        const error_message = `Error while retrieving info on video with URL ${url} with the following message: ${error_details}`;
        logger.error(error_message);
        if (download_uid) {
            await handleDownloadError(download_uid, error_message, error_type);
            if (is_join_only && config_api.getConfigItem('ytdl_skip_join_only_videos')) {
                await archiveJoinOnlyVideo(download_uid, error_details);
            }
        }
        return null;
    }

    logger.debug(`getVideoInfoByURL returning successfully for URL: ${url}`);
    return parsed_output;
}

const VIDEO_SEARCH_RESULT_COUNT = 5;

/*************************************************
 * Searches through yt-dlp's own search extractor.
 *
 * The fallback for installs without a search API
 * key. Every call starts a yt-dlp process, so the
 * UI only runs it on submit, never per keystroke.
 * Returns null when the search itself failed.
 ************************************************/
/*************************************************
 * The entries of a search, listed without looking
 * each one up: a ytsearchN: query, or a search
 * page's URL with max_items to cap it. Null when
 * the search failed, which the log says why.
 ************************************************/
/*************************************************
 * yt-dlp's flat listing of a playlist or a search:
 * the playlist's own fields and its entries, read
 * without looking into each video. Returns
 * {playlist} or, when yt-dlp gave nothing usable,
 * {error} with what it said.
 ************************************************/
async function readFlatListing(target, max_items = null) {
    const downloader_fork = 'yt-dlp';
    let args = ['--flat-playlist', '--dump-single-json'];
    if (max_items) args.push('--playlist-items', `1:${max_items}`);
    if (await fs.pathExists(path.join(__dirname, 'appdata', 'cookies.txt'))) {
        args.push('--cookies', path.join('appdata', 'cookies.txt'));
    }
    args = appendYtDlpImpersonationArgs(args, downloader_fork);

    // The target rides in the URL slot, which runYoutubeDL places after '--'.
    const run_result = await youtubedl_api.runYoutubeDL(target, args, null, downloader_fork);
    if (!run_result || !run_result.callback) return {error: `${downloader_fork} could not be started.`};
    const {parsed_output, err} = await run_result.callback;
    const root = Array.isArray(parsed_output) ? parsed_output.find(item => item && Array.isArray(item['entries'])) : null;
    if (!root) return {error: describeInfoLookupError(err, downloader_fork)};
    return {playlist: root};
}

exports.searchEntries = async (search_target, max_items = null) => {
    const {playlist, error} = await readFlatListing(search_target, max_items);
    if (!playlist) {
        logger.error(`Search failed: ${error}`);
        return null;
    }
    return playlist['entries'].filter(entry => entry && entry['id'] && (entry['url'] || entry['webpage_url']));
}

// A whole playlist, every entry as yt-dlp lists it. Unavailable videos are listed too.
exports.readFlatPlaylist = async (url) => await readFlatListing(url);

exports.searchVideos = async (query) => {
    const entries = await exports.searchEntries(`ytsearch${VIDEO_SEARCH_RESULT_COUNT}:${query}`);
    if (!entries) return null;

    return entries
        .map(entry => {
            const thumbnails = Array.isArray(entry['thumbnails']) ? entry['thumbnails'].filter(thumbnail => thumbnail && thumbnail['url']) : [];
            return {
                id: entry['id'],
                title: entry['title'] || null,
                channelTitle: entry['channel'] || entry['uploader'] || null,
                thumbnailUrl: thumbnails.length ? thumbnails[thumbnails.length - 1]['url'] : null,
                videoUrl: entry['url'] || entry['webpage_url']
            };
        });
}

async function archiveJoinOnlyVideo(download_uid, error_details) {
    const download = await db_api.getRecord('download_queue', {uid: download_uid});
    if (!download || !download['sub_id']) return;
    const match = error_details.match(/\[([^\]]+)\]\s+([a-zA-Z0-9_-]+):\s+Join this channel/);
    if (!match) return;
    const extractor = match[1];
    const video_id = match[2];
    await archive_api.addToArchive(extractor, video_id, download['type'], null, download['user_uid'], download['sub_id']);
    logger.info(`Archived join-only video ${extractor}:${video_id} for subscription ${download['sub_id']}.`);
}

function filterArgs(args, isAudio) {
    const video_only_args = ['--add-metadata', '--embed-subs', '--xattrs'];
    const audio_only_args = ['-x', '--extract-audio', '--embed-thumbnail'];
    return utils.filterArgs(args, isAudio ? video_only_args : audio_only_args);
}

function stripArgsWithValues(args = [], args_to_strip = []) {
    const cleaned_args = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (args_to_strip.includes(arg)) {
            i++;
            continue;
        }
        if (typeof arg === 'string' && args_to_strip.some(flag => arg.startsWith(`${flag}=`))) {
            continue;
        }
        cleaned_args.push(arg);
    }
    return cleaned_args;
}

// yt-dlp accepts several spellings of the same option, so a flag is "already specified"
// if any of its aliases is present.
const EQUIVALENT_ARG_FLAGS = [
    ['-f', '--format'],
    ['-S', '--format-sort']
];

function getEquivalentArgFlags(flag) {
    return EQUIVALENT_ARG_FLAGS.find(aliases => aliases.includes(flag)) || [flag];
}

// Returns the flag/value pairs of candidate_args whose flag is not already present in
// existing_args. Used to apply default format args without overriding user-supplied ones.
function omitAlreadySpecifiedArgs(existing_args = [], candidate_args = []) {
    if (!Array.isArray(existing_args) || !Array.isArray(candidate_args)) return [];

    const kept_args = [];
    for (let i = 0; i < candidate_args.length; i += 2) {
        const flag = candidate_args[i];
        const value = candidate_args[i + 1];
        const already_specified = getEquivalentArgFlags(flag).some(alias => hasArg(existing_args, alias));
        if (already_specified) continue;

        kept_args.push(flag);
        if (value !== undefined) kept_args.push(value);
    }
    return kept_args;
}

function stripFlagArgs(args = [], args_to_strip = []) {
    return args.filter(arg => !(typeof arg === 'string' && args_to_strip.includes(arg)));
}

async function checkDownloadPercent(download_uid) {
    /*
    This is more of an art than a science, we're just selecting files that start with the file name,
    thus capturing the parts being downloaded in files named like so: '<video title>.<format>.<ext>.part'.

    Any file that starts with <video title> will be counted as part of the "bytes downloaded", which will
    be divided by the "total expected bytes."
    */

    if (active_progress_checks.has(download_uid)) return;
    active_progress_checks.add(download_uid);

    try {
        const download = await db_api.getRecord('download_queue', {uid: download_uid});
        if (!download || download['finished']) return;

        const files_to_check_for_progress = download['files_to_check_for_progress'];
        const resulting_file_size = download['expected_file_size'];

        if (!resulting_file_size || !files_to_check_for_progress || files_to_check_for_progress.length === 0) return;

        let sum_size = 0;
        const basenames_by_directory = new Map();
        for (let i = 0; i < files_to_check_for_progress.length; i++) {
            const file_to_check_for_progress = files_to_check_for_progress[i];
            const dir = path.dirname(file_to_check_for_progress);
            const file_basename = path.basename(file_to_check_for_progress);

            if (!basenames_by_directory.has(dir)) {
                basenames_by_directory.set(dir, new Set());
            }
            basenames_by_directory.get(dir).add(file_basename);
        }

        const basename_sizes = new Map();
        for (const [dir, file_basenames] of basenames_by_directory.entries()) {
            if (!fs.existsSync(dir)) continue;
            const file_basename_list = [...file_basenames];

            let dir_entries = [];
            try {
                dir_entries = await fs.readdir(dir, {withFileTypes: true});
            } catch {
                continue;
            }

            for (let i = 0; i < dir_entries.length; i++) {
                const dir_entry = dir_entries[i];
                if (!dir_entry || typeof dir_entry.isDirectory !== 'function' || dir_entry.isDirectory()) continue;

                const entry_name = dir_entry.name;
                const matched_basenames = file_basename_list.filter(file_basename => entry_name.includes(file_basename));
                if (matched_basenames.length === 0) continue;

                const matching_file_path = path.join(dir, entry_name);
                const file_stats = await (async () => {
                    try {
                        return await fs.stat(matching_file_path);
                    } catch {
                        return null;
                    }
                })();

                if (!file_stats || !file_stats.size) continue;
                sum_size += file_stats.size;

                for (let j = 0; j < matched_basenames.length; j++) {
                    const matched_basename = matched_basenames[j];
                    const basename_key = `${dir}\u0000${matched_basename}`;
                    const existing_size = basename_sizes.get(basename_key) || 0;
                    basename_sizes.set(basename_key, existing_size + file_stats.size);
                }
            }
        }

        let computed_percent = (sum_size / resulting_file_size) * 100;
        if (!Number.isFinite(computed_percent)) return;

        // Keep in-progress estimates stable and reserve 100% for the final completion write.
        computed_percent = Math.min(99.99, Math.max(0, computed_percent));

        const latest_download = await db_api.getRecord('download_queue', {uid: download_uid});
        if (!latest_download || latest_download['finished']) return;

        const current_percent = Number(latest_download['percent_complete']);
        const monotonic_percent = Math.max(Number.isFinite(current_percent) ? current_percent : 0, computed_percent);
        const percent_complete = monotonic_percent.toFixed(2);

        let playlist_item_progress = null;
        if (Array.isArray(latest_download['playlist_item_progress']) && latest_download['playlist_item_progress'].length > 1) {
            playlist_item_progress = latest_download['playlist_item_progress'].map(item => {
                if (!item || item['progress_path_index'] === undefined || item['progress_path_index'] === null) {
                    return item;
                }

                const progress_path_index = asFiniteNumber(item['progress_path_index'], -1);
                const file_path = files_to_check_for_progress[progress_path_index];
                if (!file_path) return item;

                const basename_key = `${path.dirname(file_path)}\u0000${path.basename(file_path)}`;
                const observed_downloaded_size = asFiniteNumber(basename_sizes.get(basename_key), 0);
                const previous_downloaded_size = asFiniteNumber(item['downloaded_size'], 0);
                const downloaded_size = Math.max(previous_downloaded_size, observed_downloaded_size);

                const expected_file_size = asFiniteNumber(item['expected_file_size'], 0);
                let calculated_item_percent = expected_file_size > 0 ? (downloaded_size / expected_file_size) * 100 : 0;
                calculated_item_percent = Math.min(100, Math.max(0, calculated_item_percent));

                const previous_item_percent = asFiniteNumber(item['percent_complete'], 0);
                const item_percent_complete = Math.max(previous_item_percent, calculated_item_percent);

                let status = item['status'] || 'pending';
                if (item_percent_complete >= 99.99) status = 'complete';
                else if (downloaded_size > 0 && status !== 'complete') status = 'downloading';
                else if (status !== 'complete') status = 'pending';

                return {
                    ...item,
                    downloaded_size: downloaded_size,
                    percent_complete: Number(item_percent_complete.toFixed(2)),
                    status: status
                };
            });
        }

        const update_obj = {percent_complete: percent_complete};
        if (playlist_item_progress) {
            update_obj['playlist_item_progress'] = playlist_item_progress;
        }

        // Avoid overwriting the final 100% once the completion update marks the download finished.
        await db_api.updateRecord('download_queue', {uid: download_uid, finished: false}, update_obj);
    } finally {
        active_progress_checks.delete(download_uid);
    }
}

exports.generateNFOFile = (info, output_path) => {
    const nfo_obj = {
        episodedetails: {
            title: info['fulltitle'],
            episode: info['playlist_index'] ? info['playlist_index'] : undefined,
            premiered: utils.formatDateString(info['upload_date']),
            plot: `${info['uploader_url']}\n${info['description']}\n${info['playlist_title'] ? info['playlist_title'] : ''}`,
            director: info['artist'] ? info['artist'] : info['uploader']
        }
    };
    const doc = create(nfo_obj);
    const xml = doc.end({ prettyPrint: true });
    fs.writeFileSync(output_path, xml);
}
