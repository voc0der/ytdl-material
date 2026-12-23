const fs = require('fs-extra');
const path = require('path');
const _ = require('lodash');
const axios = require('axios');

const youtubedl_api = require('./youtube-dl');
const config_api = require('./config');
const archive_api = require('./archive');
const files_api = require('./files');
const utils = require('./utils');
const logger = require('./logger');
const CONSTS = require('./consts');



const db_api = require('./db');
const downloader_api = require('./downloader');

const SUBSCRIPTION_REFRESH_PHASES = Object.freeze({
    IDLE: 'idle',
    // In line for its turn, which is only ever reported, never saved.
    WAITING: 'waiting',
    COLLECTING: 'collecting',
    QUEUEING: 'queueing',
    QUEUED: 'queued',
    COMPLETE: 'complete',
    CANCELLED: 'cancelled',
    ERROR: 'error'
});
const SUBSCRIPTION_REFRESH_COUNT_WRITE_INTERVAL = 5;
const SUBSCRIPTION_QUEUE_BATCH_SIZE = 50;
const SUBSCRIPTION_EXPECTED_SIZE_FORMAT_FIELDS = Object.freeze([
    'format_id',
    'filesize',
    'filesize_approx',
    'duration',
    'tbr',
    'vbr',
    'abr'
]);
const SUBSCRIPTION_PENDING_DOWNLOAD_BASE_PROJECTION_FIELDS = Object.freeze([
    'uid',
    'url',
    'title',
    'type',
    'running',
    'finished'
]);
const SUBSCRIPTION_PENDING_DOWNLOAD_PREFETCHED_INFO_FIELDS = Object.freeze([
    'webpage_url',
    'original_url',
    'url',
    'source_extractor',
    'extractor',
    'extractor_key',
    'ie_key',
    'source_id',
    'id',
    'display_id',
    'title'
]);
const SUBSCRIPTION_ARCHIVE_PROJECTION_FIELDS = Object.freeze([
    'extractor',
    'id'
]);
const SUBSCRIPTION_SKIPPED_DOWNLOAD_PROJECTION_FIELDS = Object.freeze([
    'error',
    'error_summary',
    'error_type',
    'timestamp_start'
]);
const MATCH_FILTER_ARGS = new Set(['--match-filter', '--match-filters']);
const BREAK_MATCH_FILTER_ARGS = new Set(['--break-match-filter', '--break-match-filters']);
const NO_MATCH_FILTER_ARGS = new Set(['--no-match-filter', '--no-match-filters']);
const JOIN_ONLY_AVAILABILITY_VALUES = new Set(['subscriber_only']);
// Kept by the backend while it checks a subscription, or added to what the API returns.
// An update names the settings to change; it must not write back a stale copy of these.
const SUBSCRIPTION_BACKEND_OWNED_FIELDS = Object.freeze([
    'id',
    'user_uid',
    'downloading',
    'child_process',
    'refresh_status',
    'videos',
    'file_count',
    'thumbnail_file_uid',
    'channel_id',
    'artwork_file',
    'artwork_source_url',
    'artwork_updated_at',
    'source_info_checked_at',
    'channel_playlists'
]);
// What a list of the checks under way needs to name a subscription and show its image.
const SUBSCRIPTION_CHECK_PROJECTION_FIELDS = Object.freeze([
    'id',
    'name',
    'url',
    'isPlaylist',
    'artwork_updated_at'
]);
const active_subscription_refresh_trackers = new Map();

/*************************************************
 * Checks take turns. Each runs yt-dlp, more than
 * once for some, and the scheduled check, which
 * also runs as the server starts, used to begin
 * one for every subscription at the same moment.
 *
 * A check over the limit waits here, and starts as
 * soon as another ends. One somebody asked for
 * goes ahead of the scheduled ones. The line is
 * kept in memory alone: the check that runs at
 * startup makes a new one.
 ************************************************/
const DEFAULT_MAX_CONCURRENT_SUBSCRIPTION_CHECKS = 2;
const waiting_subscription_checks = [];
let running_subscription_check_count = 0;

const DAY_MS = 24 * 60 * 60 * 1000;
// The subscription's own image: a channel's avatar, or a playlist's cover. It is a copy of
// something the source can always give again, so it is kept with the app's data rather than
// in the media folders, where it would have to follow the subscription's folder around.
const SUBSCRIPTION_ARTWORK_DIR = path.join('appdata', 'subscription_artwork');
const SUBSCRIPTION_ARTWORK_EXTENSIONS = Object.freeze({
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp'
});
const SUBSCRIPTION_ARTWORK_FILE_PATTERN = /^[\w-]+\.(?:jpg|png|webp)$/;
const SUBSCRIPTION_ARTWORK_MAX_BYTES = 10 * 1024 * 1024;
const SUBSCRIPTION_ARTWORK_DOWNLOAD_TIMEOUT_MS = 20000;
// A channel's name and avatar rarely change, so a check asks for them at most this often.
const SUBSCRIPTION_SOURCE_INFO_REFRESH_INTERVAL_MS = DAY_MS;
// How far before a date filter's cutoff a listing's approximate date must fall before the
// upload is skipped without being fetched. The listing says "3 weeks ago", not a date, so
// the margin absorbs its rounding; anything inside it still gets the exact check.
const SUBSCRIPTION_LISTING_DATE_MIN_MARGIN_MS = 3 * DAY_MS;
const SUBSCRIPTION_LISTING_DATE_MARGIN_RATIO = 0.1;
const SUBSCRIPTION_LISTING_ENTRY_TEMPLATE = '%(.{ie_key,extractor_key,id,title,timestamp,upload_date})j';
// A channel's own pages that list its uploads newest first: the channel itself, and its videos,
// live and Shorts tabs. Its other tabs are not ordered by date.
const SUBSCRIPTION_CHANNEL_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);
const SUBSCRIPTION_CHANNEL_PATH_PATTERN = /^\/(?:@[^/]+|channel\/UC[\w-]{22}|c\/[^/]+|user\/[^/]+)(?:\/(videos|streams|shorts))?\/?$/;
// How many more Shorts a check of a Shorts tab goes through than the uploads inside its date
// filter, for any posted between the listing and the check.
const SUBSCRIPTION_SHORTS_WINDOW_SLACK = 10;
// Added to a link shared from the site, and of no account to what it lists.
const SUBSCRIPTION_CHANNEL_SHARE_PARAMS = new Set(['si', 'feature']);
// Options that already decide where a check stops, or which uploads it goes through and in
// what order. A subscription with one is checked as it was set up.
const SUBSCRIPTION_CHECK_EXTENT_ARGS = Object.freeze([
    '--break-on-existing',
    '--break-on-reject',
    '--break-match-filter',
    '--break-match-filters',
    '--max-downloads',
    '--playlist-items',
    '-I',
    '--playlist-start',
    '--playlist-end',
    '--playlist-reverse',
    '--playlist-random'
]);
// How yt-dlp exits when a --break-match-filters stops it.
const YTDLP_BREAK_EXIT_CODE = 101;

function getSubscriptionPendingDownloadProjectionFields() {
    // MongoDB find projections cannot address an array by numeric index. Projecting
    // the selected fields across the array keeps the payload narrow and returns the
    // normal array shape; local/PostgreSQL projections use the explicit first item.
    const prefetched_info_path = db_api.isUsingMongoDB()
        ? 'prefetched_info'
        : 'prefetched_info.0';
    return [
        ...SUBSCRIPTION_PENDING_DOWNLOAD_BASE_PROJECTION_FIELDS,
        ...SUBSCRIPTION_PENDING_DOWNLOAD_PREFETCHED_INFO_FIELDS.map(
            field => `${prefetched_info_path}.${field}`
        )
    ];
}

function shouldRestrictToUser(user_uid) {
    return config_api.getConfigItem('ytdl_multi_user_mode') && user_uid !== null && user_uid !== undefined;
}

function getSubscriptionsBasePath(user_uid = null) {
    if (user_uid) return path.join(config_api.getConfigItem('ytdl_users_base_path'), user_uid, 'subscriptions');
    return config_api.getConfigItem('ytdl_subscriptions_base_path');
}

function getSubscriptionsBasePathForSub(sub = null, user_uid = null) {
    return getSubscriptionsBasePath(user_uid || (sub && sub.user_uid));
}

function normalizeSubscriptionStorageOptions(sub = null) {
    if (!sub || typeof sub !== 'object') return sub;
    sub.use_subfolder = sub.use_subfolder !== false;
    return sub;
}

function getSubscriptionMetadataBasePath(sub, base_path) {
    return utils.getSubscriptionMetadataPath(sub, base_path);
}

function getSubscriptionTemporaryArchivePath(sub, base_path) {
    return path.join(getSubscriptionMetadataBasePath(sub, base_path), 'archive.txt');
}

function asFiniteCount(value, default_value = 0) {
    const numeric_value = Number(value);
    if (!Number.isFinite(numeric_value)) return default_value;
    return Math.max(0, Math.floor(numeric_value));
}

function normalizeNullableCount(value) {
    const numeric_value = Number(value);
    if (!Number.isFinite(numeric_value)) return null;
    return Math.max(0, Math.floor(numeric_value));
}

function normalizeNullableString(value) {
    if (typeof value !== 'string') return null;
    const normalized_value = value.trim();
    return normalized_value !== '' ? normalized_value : null;
}

function normalizeStringForComparison(value) {
    if (value === null || value === undefined) return null;
    const normalized_value = String(value).trim();
    if (normalized_value === '') return null;
    return normalized_value.replace(/^['"]|['"]$/g, '').trim().toLowerCase();
}

function normalizeArchiveSourceValue(value) {
    if (value === null || value === undefined) return null;
    const normalized_value = String(value).trim();
    return normalized_value === '' ? null : normalized_value;
}

// An archive entry keeps the extractor a download reported, which can be one of a family, as
// 'twitch:vod', while what a check lists is compared by the family alone. Compared as they
// were, a video deleted for good from such a subscription was downloaded again by the next check.
function getArchiveKey(extractor = null, id = null) {
    const normalized_extractor = normalizeStringForComparison(extractor)?.split(':')[0];
    const normalized_id = normalizeArchiveSourceValue(id);
    if (!normalized_extractor || !normalized_id) return null;
    return `${normalized_extractor}:${normalized_id}`;
}

function parseDelimitedArgs(args_string = '') {
    if (typeof args_string !== 'string' || args_string.trim() === '') return [];
    return args_string.split(',,').map(arg => arg.trim()).filter(arg => arg !== '');
}

function applyCustomArgs(downloadConfig = [], args_string = '') {
    const custom_args = parseDelimitedArgs(args_string);
    if (custom_args.length === 0) return downloadConfig;
    return utils.injectArgs(downloadConfig, custom_args);
}

/*************************************************
 * A subscription's own arguments, held to the same
 * allowlist as a download's. They are checked when
 * the subscription is saved, but every check of it
 * replays whatever it holds, and arguments saved
 * before the allowlist existed, or restored from a
 * backup, were never checked at all. Only the
 * administrator's Downloader.custom_args go in
 * unchecked.
 ************************************************/
function applySubscriptionArgs(downloadConfig, sub) {
    return applyCustomArgs(downloadConfig, utils.quarantineDisallowedDownloadArgs(sub && sub.custom_args, 'subscription'));
}

async function appendSubscriptionCookieArgs(args = []) {
    if (!config_api.getConfigItem('ytdl_use_cookies')) return args;
    if (await fs.pathExists(path.join(__dirname, 'appdata', 'cookies.txt'))) {
        args.push('--cookies', path.join('appdata', 'cookies.txt'));
    } else {
        logger.warn('Cookies file could not be found. You can either upload one, or disable \'use cookies\' in the Advanced tab in the settings.');
    }
    return args;
}

// The value yt-dlp ends up using for an option: the last one given, in either spelling.
function getLastArgValue(args = [], flag = '') {
    let value = null;
    if (!Array.isArray(args)) return value;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (typeof arg !== 'string') continue;
        if (arg === flag && i + 1 < args.length) {
            value = args[++i];
        } else if (arg.startsWith(`${flag}=`)) {
            value = arg.slice(flag.length + 1);
        }
    }
    return value;
}

// A later --extractor-args for an extractor replaces an earlier one outright rather than
// adding to it, so one argument is added by merging it into whatever the user already set.
function appendExtractorArg(args = [], extractor_key = '', extractor_arg = '') {
    const prefix = `${extractor_key.toLowerCase()}:`;
    const kept_args = [];
    let user_value = null;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        const inline = typeof arg === 'string' && arg.startsWith('--extractor-args=');
        const value = inline ? arg.slice('--extractor-args='.length) : (arg === '--extractor-args' ? args[i + 1] : null);
        if (typeof value === 'string' && value.toLowerCase().startsWith(prefix)) {
            user_value = value.slice(prefix.length);
            if (!inline) i++;
            continue;
        }
        kept_args.push(arg);
    }
    const merged_value = user_value ? `${user_value};${extractor_arg}` : extractor_arg;
    return [...kept_args, '--extractor-args', `${extractor_key}:${merged_value}`];
}

function collectMatchFiltersFromArgs(args = []) {
    const match_filters = [];
    if (!Array.isArray(args)) return match_filters;

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (typeof arg !== 'string') continue;

        if (NO_MATCH_FILTER_ARGS.has(arg)) {
            match_filters.length = 0;
            continue;
        }

        const inline_match_filter_arg = [...MATCH_FILTER_ARGS].find(match_filter_arg => arg.startsWith(`${match_filter_arg}=`));
        if (inline_match_filter_arg) {
            const inline_filter = arg.slice(inline_match_filter_arg.length + 1).trim();
            if (inline_filter && inline_filter !== '-') match_filters.push(inline_filter);
            continue;
        }

        if (!MATCH_FILTER_ARGS.has(arg)) continue;
        if (i + 1 >= args.length) continue;

        const filter_value = typeof args[i + 1] === 'string' ? args[i + 1].trim() : '';
        if (filter_value && filter_value !== '-') match_filters.push(filter_value);
        i += 1;
    }

    return match_filters;
}

function isYouTubeSubscriptionOutput(output_json = null) {
    if (!output_json || typeof output_json !== 'object') return false;
    const candidates = [
        output_json.extractor,
        output_json.extractor_key,
        output_json.ie_key,
        output_json.webpage_url,
        output_json.url
    ].map(candidate => typeof candidate === 'string' ? candidate.toLowerCase() : '');

    return candidates.some(candidate => candidate.includes('youtube') || candidate.includes('youtu.be'));
}

function getSubscriptionOutputAvailability(output_json = null) {
    if (!output_json || typeof output_json !== 'object') return null;

    const normalized_availability = normalizeStringForComparison(output_json.availability);
    if (normalized_availability) return normalized_availability;

    // yt-dlp flat YouTube playlist entries usually report public videos as
    // availability: null, while restricted entries carry explicit values.
    if (isYouTubeSubscriptionOutput(output_json) && output_json._type === 'url') {
        return 'public';
    }

    return null;
}

function getSubscriptionOutputArchiveExtractor(output_json = null) {
    if (!output_json || typeof output_json !== 'object') return null;

    const extractor = normalizeStringForComparison(output_json.extractor);
    if (extractor) return extractor.split(':')[0];

    const extractor_key = normalizeStringForComparison(output_json.extractor_key || output_json.ie_key);
    if (extractor_key) return extractor_key;

    if (isYouTubeSubscriptionOutput(output_json)) return 'youtube';
    return null;
}

function getSubscriptionOutputArchiveIdentity(output_json = null, type = 'video') {
    if (!output_json || typeof output_json !== 'object') return null;

    const source_metadata = files_api.extractSourceMetadataFromInfo(output_json, type)
        || files_api.extractSourceMetadataFromUrl(output_json.webpage_url || output_json.original_url || output_json.url, type);
    const extractor = getSubscriptionOutputArchiveExtractor(output_json)
        || (source_metadata && source_metadata.source_extractor);
    const id = normalizeArchiveSourceValue(output_json.source_id)
        || normalizeArchiveSourceValue(output_json.id)
        || normalizeArchiveSourceValue(output_json.display_id)
        || normalizeArchiveSourceValue(source_metadata && source_metadata.source_id);

    if (!extractor || !id) return null;
    return {
        extractor: extractor,
        id: id,
        title: output_json.title || null
    };
}

function getSubscriptionOutputArchiveKey(output_json = null, type = 'video') {
    const archive_identity = getSubscriptionOutputArchiveIdentity(output_json, type);
    return archive_identity ? getArchiveKey(archive_identity.extractor, archive_identity.id) : null;
}

function getSubscriptionFileArchiveKey(file_obj = null, type = 'video') {
    if (!file_obj || typeof file_obj !== 'object') return null;

    const source_extractor = normalizeArchiveSourceValue(file_obj.source_extractor);
    const source_id = normalizeArchiveSourceValue(file_obj.source_id);
    const key_from_source_metadata = getArchiveKey(source_extractor, source_id);
    if (key_from_source_metadata) return key_from_source_metadata;

    const source_metadata = files_api.extractSourceMetadataFromUrl(file_obj.url, type);
    return source_metadata ? getArchiveKey(source_metadata.source_extractor, source_metadata.source_id) : null;
}

function getSubscriptionDownloadArchiveKey(download = null, type = 'video') {
    if (!download || typeof download !== 'object') return null;

    const projected_prefetched_info = download.prefetched_info && !Array.isArray(download.prefetched_info)
        ? download.prefetched_info['0']
        : null;
    const prefetched_info_items = (
        Array.isArray(download.prefetched_info)
            ? download.prefetched_info
            : [projected_prefetched_info]
    ).filter(info_item => !!info_item && typeof info_item === 'object');
    const candidates = [
        ...prefetched_info_items,
        {
            webpage_url: download.url,
            url: download.url,
            title: download.title
        }
    ];

    for (const candidate of candidates) {
        const archive_key = getSubscriptionOutputArchiveKey(candidate, type);
        if (archive_key) return archive_key;
    }

    return null;
}

function getSubscriptionArchiveFilter(sub = null) {
    const filter = {sub_id: sub && sub.id};
    if (sub && sub.type) filter.type = sub.type;
    if (config_api.getConfigItem('ytdl_multi_user_mode')) {
        filter.user_uid = sub ? sub.user_uid : null;
    }
    return filter;
}

function parseAvailabilityMatchCondition(condition = '') {
    if (typeof condition !== 'string' || condition.trim() === '') return null;

    const match = condition.trim().match(/^availability\s*(=|==|!=)\s*(.+)$/i);
    if (!match) return null;

    const expected_availability = normalizeStringForComparison(match[2]);
    if (!expected_availability) return null;
    return {
        operator: match[1],
        expected_availability: expected_availability
    };
}

function evaluateAvailabilityMatchCondition(output_json = null, condition = '') {
    const parsed_condition = parseAvailabilityMatchCondition(condition);
    if (!parsed_condition) return null;

    const actual_availability = getSubscriptionOutputAvailability(output_json);
    if (!actual_availability) return null;

    return parsed_condition.operator === '!='
        ? actual_availability !== parsed_condition.expected_availability
        : actual_availability === parsed_condition.expected_availability;
}

function isAvailabilityMatchFilter(match_filter = '') {
    if (typeof match_filter !== 'string' || match_filter.trim() === '') return false;
    return match_filter.split(/\s*&\s*/).some(condition => parseAvailabilityMatchCondition(condition) !== null);
}

function evaluateAvailabilityMatchFilter(output_json = null, match_filter = '') {
    if (typeof match_filter !== 'string' || match_filter.trim() === '') return null;

    const conditions = match_filter.split(/\s*&\s*/).map(condition => condition.trim()).filter(condition => condition !== '');
    if (conditions.length === 0) return null;

    let found_evaluable_condition = false;
    let found_unknown_condition = false;
    for (const condition of conditions) {
        const condition_result = evaluateAvailabilityMatchCondition(output_json, condition);
        if (condition_result === false) return false;
        if (condition_result === true) {
            found_evaluable_condition = true;
        } else {
            found_unknown_condition = true;
        }
    }

    if (found_unknown_condition) return null;
    return found_evaluable_condition ? true : null;
}

function filterSubscriptionDiscoveryAvailabilityMatchFilters(args = []) {
    if (!Array.isArray(args)) return [];

    const filtered_args = [];
    const match_filter_args_with_values = new Set([...MATCH_FILTER_ARGS, ...BREAK_MATCH_FILTER_ARGS]);
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (typeof arg !== 'string') {
            filtered_args.push(arg);
            continue;
        }

        const inline_match_filter_arg = [...match_filter_args_with_values].find(match_filter_arg => arg.startsWith(`${match_filter_arg}=`));
        if (inline_match_filter_arg) {
            const inline_filter = arg.slice(inline_match_filter_arg.length + 1).trim();
            if (isAvailabilityMatchFilter(inline_filter)) continue;
            filtered_args.push(arg);
            continue;
        }

        if (match_filter_args_with_values.has(arg)) {
            const filter_value = i + 1 < args.length && typeof args[i + 1] === 'string' ? args[i + 1].trim() : '';
            if (isAvailabilityMatchFilter(filter_value)) {
                i += 1;
                continue;
            }
        }

        filtered_args.push(arg);
    }

    return filtered_args;
}

function matchesSubscriptionAvailabilityFilters(output_json = null, match_filters = []) {
    if (!Array.isArray(match_filters) || match_filters.length === 0) return true;

    let found_evaluable_filter = false;
    for (const match_filter of match_filters) {
        const filter_result = evaluateAvailabilityMatchFilter(output_json, match_filter);
        if (filter_result === true) return true;
        if (filter_result === false) found_evaluable_filter = true;
    }

    return found_evaluable_filter ? false : true;
}

/*************************************************
 * Whether an upload is for a channel's paying
 * members only. When the source says who may
 * watch it, that settles it either way.
 *
 * Only an upload whose source says nothing about
 * that is judged by its wording, and never by its
 * description: that is the uploader's own text,
 * and channels with memberships end every one with
 * "Join this channel to get access to perks". A
 * check with a date filter reads descriptions, so
 * it took every public upload of such a channel
 * for a members-only one and archived it unseen.
 ************************************************/
function isJoinOnlySubscriptionOutput(output_json = null) {
    if (!output_json || typeof output_json !== 'object') return false;
    const availability = getSubscriptionOutputAvailability(output_json);
    if (availability) return JOIN_ONLY_AVAILABILITY_VALUES.has(availability);

    const searchable_text = [
        output_json.title,
        output_json.reason,
        output_json.message
    ].map(candidate => typeof candidate === 'string' ? candidate.toLowerCase() : '').join(' ');

    return searchable_text.includes('join this channel')
        || searchable_text.includes('members-only')
        || searchable_text.includes('member-only')
        || searchable_text.includes('member exclusive')
        || searchable_text.includes('member, supporter')
        || searchable_text.includes('patron-exclusive');
}

async function archiveSkippedJoinOnlySubscriptionOutput(output_json = null, sub = null) {
    if (!output_json || !sub) return false;

    const archive_identity = getSubscriptionOutputArchiveIdentity(output_json, sub.type);
    if (!archive_identity) return false;

    await archive_api.addToArchive(
        archive_identity.extractor,
        archive_identity.id,
        sub.type,
        archive_identity.title,
        sub.user_uid,
        sub.id
    );
    logger.info(`Archived join-only video ${archive_identity.extractor}:${archive_identity.id} for subscription ${sub.id}.`);
    return true;
}

// Case and runs of spaces left aside, as a title is read by eye.
function normalizeSubscriptionTitleText(value) {
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().toLowerCase() : '';
}

/*************************************************
 * Whether a title gets past a subscription's title
 * filters: it has to contain the text the
 * subscription asks for, if it asks for any, and
 * must not contain the text it leaves out, case
 * aside. A missing title contains neither.
 *
 * An upload turned away is not archived, so a
 * filter changed later applies to it at the next
 * check.
 ************************************************/
function matchesSubscriptionTitleFilters(title = null, sub = null) {
    const include = normalizeSubscriptionTitleText(sub && sub.title_include);
    const exclude = normalizeSubscriptionTitleText(sub && sub.title_exclude);
    if (!include && !exclude) return true;

    const normalized_title = normalizeSubscriptionTitleText(title);
    if (include && !normalized_title.includes(include)) return false;
    return !exclude || !normalized_title.includes(exclude);
}
exports.matchesSubscriptionTitleFilters = matchesSubscriptionTitleFilters;

// Archive lines for the listing entries whose titles the subscription's title filters turn
// away. An entry listed without a title goes on to the check, which reads its title itself.
function getListingEntriesFailingTitleFilters(listing_entries = [], sub = null) {
    if (!Array.isArray(listing_entries)) return [];
    return listing_entries
        .filter(entry => !!entry && typeof entry.title === 'string' && !matchesSubscriptionTitleFilters(entry.title, sub))
        .map(getListingEntryArchiveLine)
        .filter(Boolean);
}
exports.getListingEntriesFailingTitleFilters = getListingEntriesFailingTitleFilters;

async function shouldSkipSubscriptionOutput(output_json = null, sub = null, discovery_filter_context = null, skip_context = null) {
    if (!output_json || typeof output_json !== 'object') return true;

    if (!matchesSubscriptionTitleFilters(output_json.title, sub)) {
        logger.debug(`Skipping subscription video '${output_json.webpage_url || output_json.url || output_json.id}' because its title did not match the subscription's title filters.`);
        return true;
    }

    if (config_api.getConfigItem('ytdl_skip_join_only_videos') && isJoinOnlySubscriptionOutput(output_json)) {
        await archiveSkippedJoinOnlySubscriptionOutput(output_json, sub);
        if (skip_context) skip_context.skipped_count = asFiniteCount(skip_context.skipped_count, 0) + 1;
        logger.info(`Skipping join-only subscription video '${output_json.webpage_url || output_json.url || output_json.id}'.`);
        return true;
    }

    const match_filters = discovery_filter_context && Array.isArray(discovery_filter_context.match_filters)
        ? discovery_filter_context.match_filters
        : [];
    if (!matchesSubscriptionAvailabilityFilters(output_json, match_filters)) {
        logger.info(`Skipping subscription video '${output_json.webpage_url || output_json.url || output_json.id}' because it did not match configured availability filters.`);
        return true;
    }

    return false;
}

function describeSubscriptionInfoError(err) {
    const fallback_error = 'downloader returned no JSON output and did not provide stderr.';
    if (!err) return fallback_error;
    if (typeof err === 'string') return err.trim() || fallback_error;
    if (err.stderr) return String(err.stderr).trim();
    if (err.message) return String(err.message).trim();
    return String(err).trim() || fallback_error;
}

function normalizeSubscriptionRefreshStatus(refresh_status = null) {
    const normalized_refresh_status = {
        active: false,
        phase: SUBSCRIPTION_REFRESH_PHASES.IDLE,
        discovered_count: 0,
        total_count: null,
        new_items_count: null,
        queued_count: 0,
        skipped_count: 0,
        latest_item_title: null,
        started_at: null,
        updated_at: null,
        completed_at: null,
        error: null
    };

    if (!refresh_status || typeof refresh_status !== 'object') {
        return normalized_refresh_status;
    }

    normalized_refresh_status.active = refresh_status.active === true;
    normalized_refresh_status.phase = Object.values(SUBSCRIPTION_REFRESH_PHASES).includes(refresh_status.phase)
        ? refresh_status.phase
        : (normalized_refresh_status.active ? SUBSCRIPTION_REFRESH_PHASES.COLLECTING : SUBSCRIPTION_REFRESH_PHASES.IDLE);
    normalized_refresh_status.discovered_count = asFiniteCount(refresh_status.discovered_count, 0);
    normalized_refresh_status.total_count = normalizeNullableCount(refresh_status.total_count);
    normalized_refresh_status.new_items_count = normalizeNullableCount(refresh_status.new_items_count);
    normalized_refresh_status.queued_count = asFiniteCount(refresh_status.queued_count, 0);
    normalized_refresh_status.skipped_count = asFiniteCount(refresh_status.skipped_count, 0);
    normalized_refresh_status.latest_item_title = normalizeNullableString(refresh_status.latest_item_title);
    normalized_refresh_status.started_at = normalizeNullableCount(refresh_status.started_at);
    normalized_refresh_status.updated_at = normalizeNullableCount(refresh_status.updated_at);
    normalized_refresh_status.completed_at = normalizeNullableCount(refresh_status.completed_at);
    normalized_refresh_status.error = normalizeNullableString(refresh_status.error);

    return normalized_refresh_status;
}
exports.normalizeSubscriptionRefreshStatus = normalizeSubscriptionRefreshStatus;

function createInitialSubscriptionRefreshStatus() {
    const now = Date.now();
    return normalizeSubscriptionRefreshStatus({
        active: true,
        phase: SUBSCRIPTION_REFRESH_PHASES.COLLECTING,
        discovered_count: 0,
        total_count: null,
        new_items_count: null,
        queued_count: 0,
        skipped_count: 0,
        latest_item_title: null,
        started_at: now,
        updated_at: now,
        completed_at: null,
        error: null
    });
}

function buildInterruptedSubscriptionRefreshStatus(refresh_status = null) {
    const normalized_refresh_status = normalizeSubscriptionRefreshStatus(refresh_status);
    if (!normalized_refresh_status.active) return normalized_refresh_status;

    return normalizeSubscriptionRefreshStatus({
        ...normalized_refresh_status,
        active: false,
        phase: SUBSCRIPTION_REFRESH_PHASES.CANCELLED,
        updated_at: Date.now(),
        completed_at: Date.now()
    });
}
exports.buildInterruptedSubscriptionRefreshStatus = buildInterruptedSubscriptionRefreshStatus;

async function persistSubscriptionRefreshStatus(sub_id, refresh_status) {
    if (!sub_id) return false;
    const normalized_refresh_status = normalizeSubscriptionRefreshStatus(refresh_status);
    normalized_refresh_status.updated_at = Date.now();
    return await db_api.updateRecord('subscriptions', {id: sub_id}, {refresh_status: normalized_refresh_status});
}

function createSubscriptionRefreshTracker(sub) {
    const refresh_status = createInitialSubscriptionRefreshStatus();
    const tracker = {
        sub_id: sub.id,
        refresh_status: refresh_status,
        seen_output_keys: new Set(),
        last_persisted_discovered_count: 0,
        last_persisted_total_count: null,
        last_persisted_queued_count: 0,
        last_persisted_skipped_count: 0,
        last_persisted_phase: refresh_status.phase
    };

    active_subscription_refresh_trackers.set(sub.id, tracker);
    return tracker;
}

function getSubscriptionOutputKey(output_json = null) {
    if (!output_json || typeof output_json !== 'object') return null;
    if (output_json.extractor && output_json.id) {
        return `${output_json.extractor}:${output_json.id}`;
    }
    if (output_json.id) {
        return `id:${output_json.id}`;
    }
    if (output_json.webpage_url) {
        return `url:${output_json.webpage_url}`;
    }
    if (output_json.url) {
        return `url:${output_json.url}`;
    }
    if (output_json.title) {
        return `title:${output_json.title}`;
    }
    return null;
}

function parseSubscriptionRefreshOutputLine(output_line = '') {
    const playlist_state = downloader_api.parseYoutubeDLPlaylistProgressState(output_line);

    if (typeof output_line !== 'string' || output_line.trim() === '') {
        return {playlist_state: playlist_state, output_json: null};
    }

    const start_idx = output_line.indexOf('{"');
    if (start_idx === -1) {
        return {playlist_state: playlist_state, output_json: null};
    }

    try {
        return {
            playlist_state: playlist_state,
            output_json: JSON.parse(output_line.slice(start_idx).trim())
        };
    } catch {
        return {
            playlist_state: playlist_state,
            output_json: null
        };
    }
}
exports.parseSubscriptionRefreshOutputLine = parseSubscriptionRefreshOutputLine;

async function maybePersistSubscriptionRefreshStatus(tracker, force = false) {
    if (!tracker || !tracker.sub_id || !tracker.refresh_status) return false;

    const should_persist_discovered_count = tracker.refresh_status.discovered_count === 1
        || (tracker.refresh_status.discovered_count - tracker.last_persisted_discovered_count) >= SUBSCRIPTION_REFRESH_COUNT_WRITE_INTERVAL;
    const should_persist_queued_count = tracker.refresh_status.queued_count === 1
        || (tracker.refresh_status.queued_count - tracker.last_persisted_queued_count) >= SUBSCRIPTION_REFRESH_COUNT_WRITE_INTERVAL;
    const should_persist_skipped_count = tracker.refresh_status.skipped_count === 1
        || (tracker.refresh_status.skipped_count - tracker.last_persisted_skipped_count) >= SUBSCRIPTION_REFRESH_COUNT_WRITE_INTERVAL;
    const should_persist = force
        || tracker.refresh_status.phase !== tracker.last_persisted_phase
        || tracker.refresh_status.total_count !== tracker.last_persisted_total_count
        || should_persist_discovered_count
        || should_persist_queued_count
        || should_persist_skipped_count;
    if (!should_persist) return false;

    await persistSubscriptionRefreshStatus(tracker.sub_id, tracker.refresh_status);
    tracker.last_persisted_discovered_count = tracker.refresh_status.discovered_count;
    tracker.last_persisted_total_count = tracker.refresh_status.total_count;
    tracker.last_persisted_queued_count = tracker.refresh_status.queued_count;
    tracker.last_persisted_skipped_count = tracker.refresh_status.skipped_count;
    tracker.last_persisted_phase = tracker.refresh_status.phase;
    return true;
}

function getSubscriptionRefreshTotalCountCandidate(playlist_state = null, output_json = null) {
    let total_count = null;
    if (playlist_state && playlist_state.total_items > 0) {
        total_count = playlist_state.total_items;
    }

    if (!output_json || typeof output_json !== 'object') {
        return total_count;
    }

    const total_count_candidates = [
        output_json.playlist_count,
        output_json.n_entries,
        output_json.__last_playlist_index,
        output_json.playlist_index
    ];

    for (const candidate of total_count_candidates) {
        const normalized_candidate = normalizeNullableCount(candidate);
        if (normalized_candidate === null) continue;
        total_count = total_count === null ? normalized_candidate : Math.max(total_count, normalized_candidate);
    }

    return total_count;
}

function updateSubscriptionRefreshTrackerFromLine(tracker, output_line = '') {
    if (!tracker || !tracker.refresh_status) return null;

    const {playlist_state, output_json} = parseSubscriptionRefreshOutputLine(output_line);
    const total_count_candidate = getSubscriptionRefreshTotalCountCandidate(playlist_state, output_json);
    let refresh_status_updated = false;

    if (total_count_candidate !== null) {
        const next_total_count = tracker.refresh_status.total_count === null
            ? total_count_candidate
            : Math.max(tracker.refresh_status.total_count, total_count_candidate);
        if (next_total_count !== tracker.refresh_status.total_count) {
            tracker.refresh_status.total_count = next_total_count;
            refresh_status_updated = true;
        }
    }

    if (!output_json) {
        if (refresh_status_updated) maybePersistSubscriptionRefreshStatus(tracker).catch(() => {});
        return null;
    }

    if (!recordSubscriptionRefreshOutput(tracker, output_json)) {
        if (refresh_status_updated) maybePersistSubscriptionRefreshStatus(tracker).catch(() => {});
        return null;
    }
    return output_json;
}

// Counts an entry the check found, once, however many times it is listed.
function recordSubscriptionRefreshOutput(tracker, output_json) {
    const output_key = getSubscriptionOutputKey(output_json);
    if (output_key && tracker.seen_output_keys.has(output_key)) return false;
    if (output_key) tracker.seen_output_keys.add(output_key);

    tracker.refresh_status.discovered_count += 1;
    tracker.refresh_status.latest_item_title = normalizeNullableString(output_json.title) || tracker.refresh_status.latest_item_title;
    maybePersistSubscriptionRefreshStatus(tracker).catch(() => {});
    return true;
}

// yt-dlp's own account of what went wrong, rather than its exit code.
function describeSubscriptionCheckError(process_error = null, error_lines = []) {
    const last_error_line = error_lines[error_lines.length - 1];
    if (last_error_line) return last_error_line.replace(/^ERROR:\s*/, '');
    return process_error ? process_error.toString() : 'Subscription check failed.';
}

// yt-dlp skips an upload it cannot read and goes on, then exits with an error at the end, so a
// check that still went through its uploads says once what it could not read. With no error
// line to go on, yt-dlp may instead have stopped partway.
function describeSubscriptionCheckShortfall(sub_name, process_error = null, error_lines = [], error_count = 0) {
    const reason = describeSubscriptionCheckError(process_error, error_lines);
    if (error_count === 0) return `Subscription check for '${sub_name}' may not have finished: ${reason}`;
    if (error_count === 1) return `Subscription check for '${sub_name}' could not read an upload: ${reason}`;
    return `Subscription check for '${sub_name}' could not read ${error_count} uploads, the last: ${reason}`;
}

function isSubscriptionRefreshCancelled(tracker) {
    return !!(tracker && tracker.refresh_status && tracker.refresh_status.phase === SUBSCRIPTION_REFRESH_PHASES.CANCELLED);
}

async function finalizeSubscriptionRefreshWithError(sub_id, tracker, error_message = null) {
    if (!tracker) return false;
    tracker.refresh_status = normalizeSubscriptionRefreshStatus({
        ...tracker.refresh_status,
        active: false,
        phase: SUBSCRIPTION_REFRESH_PHASES.ERROR,
        error: normalizeNullableString(error_message),
        completed_at: Date.now()
    });
    active_subscription_refresh_trackers.delete(sub_id);
    return await maybePersistSubscriptionRefreshStatus(tracker, true);
}

async function finalizeSubscriptionRefreshAsCancelled(sub_id, tracker) {
    if (!tracker) return false;
    tracker.refresh_status = normalizeSubscriptionRefreshStatus({
        ...tracker.refresh_status,
        active: false,
        phase: SUBSCRIPTION_REFRESH_PHASES.CANCELLED,
        completed_at: Date.now(),
        error: null
    });
    active_subscription_refresh_trackers.delete(sub_id);
    return await maybePersistSubscriptionRefreshStatus(tracker, true);
}

async function ensureSubscriptionRefreshQueueContext(sub, user_uid, refresh_tracker = null, queue_context = null) {
    if (queue_context) return queue_context;

    const created_queue_context = {
        download_context: await createSubscriptionDownloadContext(sub),
        base_download_options: {
            ...exports.generateOptionsForSubscriptionDownload(sub, user_uid),
            concurrentQueueGroupKey: 'subscription-downloads',
            concurrentQueueGroupLimit: downloader_api.getExclusivePlaylistConcurrencyLimit()
        },
        queued_count: 0,
        skipped_count: 0
    };

    if (refresh_tracker) {
        refresh_tracker.refresh_status = normalizeSubscriptionRefreshStatus({
            ...refresh_tracker.refresh_status,
            active: true,
            phase: SUBSCRIPTION_REFRESH_PHASES.QUEUEING,
            total_count: refresh_tracker.refresh_status.total_count === null
                ? refresh_tracker.refresh_status.discovered_count
                : Math.max(refresh_tracker.refresh_status.total_count, refresh_tracker.refresh_status.discovered_count),
            new_items_count: created_queue_context.queued_count + created_queue_context.skipped_count,
            queued_count: created_queue_context.queued_count,
            skipped_count: created_queue_context.skipped_count,
            error: null
        });
        await maybePersistSubscriptionRefreshStatus(refresh_tracker, true);
    }

    return created_queue_context;
}

async function updateSubscriptionRefreshTrackerQueueCounts(refresh_tracker, queue_context = null, force = false) {
    if (!refresh_tracker || !refresh_tracker.refresh_status || !queue_context) return false;

    const queued_count = asFiniteCount(queue_context.queued_count, 0);
    const skipped_count = asFiniteCount(queue_context.skipped_count, 0);
    const new_items_count = queued_count + skipped_count;
    const should_update = force
        || refresh_tracker.refresh_status.queued_count !== queued_count
        || refresh_tracker.refresh_status.skipped_count !== skipped_count
        || refresh_tracker.refresh_status.new_items_count !== new_items_count;

    if (!should_update) return false;

    refresh_tracker.refresh_status.queued_count = queued_count;
    refresh_tracker.refresh_status.skipped_count = skipped_count;
    refresh_tracker.refresh_status.new_items_count = new_items_count;
    return await maybePersistSubscriptionRefreshStatus(refresh_tracker, force);
}

async function removeArchivedPendingSubscriptionDownloads(sub, pending_downloads = null) {
    if (!sub || !sub.id) return 0;

    const effective_pending_downloads = Array.isArray(pending_downloads)
        ? pending_downloads
        : await db_api.getRecords(
            'download_queue',
            {sub_id: sub.id, finished: false},
            false,
            null,
            null,
            getSubscriptionPendingDownloadProjectionFields()
        );
    if (effective_pending_downloads.length === 0) return 0;

    const archive_items = await db_api.getRecords(
        'archives',
        getSubscriptionArchiveFilter(sub),
        false,
        null,
        null,
        SUBSCRIPTION_ARCHIVE_PROJECTION_FIELDS
    );
    const archived_output_keys = new Set(
        archive_items
            .map(archive_item => getArchiveKey(archive_item.extractor, archive_item.id))
            .filter(Boolean)
    );
    if (archived_output_keys.size === 0) return 0;

    let removed_count = 0;

    for (const pending_download of effective_pending_downloads) {
        if (!pending_download || pending_download.finished) continue;

        const pending_archive_key = getSubscriptionDownloadArchiveKey(pending_download, pending_download.type || sub.type);
        if (!pending_archive_key || !archived_output_keys.has(pending_archive_key)) continue;

        if (pending_download.running) {
            await downloader_api.cancelDownload(pending_download.uid).catch(error => {
                logger.warn(`Failed to cancel archived pending subscription download '${pending_download.uid}' before cleanup.`);
                logger.warn(error);
            });
        }

        await db_api.removeRecord('download_queue', {uid: pending_download.uid});
        removed_count += 1;
        logger.info(`Removed archived pending subscription download ${pending_archive_key} from subscription ${sub.id}.`);
    }

    return removed_count;
}

function adjustRefreshStatusAfterPendingCleanup(refresh_status, removed_pending_count = 0, pending_download_count = 0, running_download_count = 0, skipped_download_count = 0) {
    const normalized_refresh_status = normalizeSubscriptionRefreshStatus(refresh_status);
    const normalized_removed_pending_count = asFiniteCount(removed_pending_count, 0);
    const adjusted_skipped_count = Math.max(
        normalized_refresh_status.skipped_count,
        asFiniteCount(skipped_download_count, 0)
    ) + normalized_removed_pending_count;

    if (normalized_removed_pending_count <= 0 && adjusted_skipped_count === normalized_refresh_status.skipped_count) {
        return normalized_refresh_status;
    }

    const adjusted_queued_count = normalized_removed_pending_count > 0
        ? Math.max(0, normalized_refresh_status.queued_count - normalized_removed_pending_count)
        : normalized_refresh_status.queued_count;
    const adjusted_new_items_count = normalized_removed_pending_count > 0 && normalized_refresh_status.new_items_count !== null
        ? Math.max(0, normalized_refresh_status.new_items_count - normalized_removed_pending_count)
        : normalized_refresh_status.new_items_count;
    const should_mark_complete = normalized_refresh_status.phase === SUBSCRIPTION_REFRESH_PHASES.QUEUED
        && pending_download_count === 0
        && running_download_count === 0
        && (adjusted_queued_count === 0 || adjusted_skipped_count >= adjusted_queued_count);

    return normalizeSubscriptionRefreshStatus({
        ...normalized_refresh_status,
        phase: should_mark_complete ? SUBSCRIPTION_REFRESH_PHASES.COMPLETE : normalized_refresh_status.phase,
        new_items_count: adjusted_new_items_count,
        queued_count: adjusted_queued_count,
        skipped_count: adjusted_skipped_count
    });
}

function countSkippedSubscriptionDownloads(downloads = [], refresh_started_at = null) {
    if (!Array.isArray(downloads)) return 0;
    const normalized_refresh_started_at = normalizeNullableCount(refresh_started_at);
    return downloads.filter(download => {
        const error_message = download && (download.error_summary || download.error);
        if (!downloader_api.isSkippableSubscriptionDownloadError(error_message, download && download.error_type)) return false;
        const download_started_at = normalizeNullableCount(download && download.timestamp_start);
        return normalized_refresh_started_at === null || download_started_at === null || download_started_at >= normalized_refresh_started_at;
    }).length;
}

async function persistSubscriptionRefreshStatusIfChanged(sub_id, original_refresh_status, refresh_status) {
    const original_normalized_refresh_status = normalizeSubscriptionRefreshStatus(original_refresh_status);
    const next_refresh_status = normalizeSubscriptionRefreshStatus(refresh_status);
    const changed = original_normalized_refresh_status.phase !== next_refresh_status.phase
        || original_normalized_refresh_status.new_items_count !== next_refresh_status.new_items_count
        || original_normalized_refresh_status.queued_count !== next_refresh_status.queued_count
        || original_normalized_refresh_status.skipped_count !== next_refresh_status.skipped_count;
    if (!changed) return false;
    return await persistSubscriptionRefreshStatus(sub_id, next_refresh_status);
}

async function finalizeSubscriptionRefreshSuccess(sub, tracker, queue_context = null) {
    if (!tracker) return 0;

    const queued_count = queue_context ? queue_context.queued_count : 0;
    const skipped_count = queue_context ? asFiniteCount(queue_context.skipped_count, 0) : tracker.refresh_status.skipped_count;
    const discovered_count = tracker.refresh_status.discovered_count;
    tracker.refresh_status = normalizeSubscriptionRefreshStatus({
        ...tracker.refresh_status,
        active: false,
        phase: queued_count > 0 ? SUBSCRIPTION_REFRESH_PHASES.QUEUED : SUBSCRIPTION_REFRESH_PHASES.COMPLETE,
        total_count: tracker.refresh_status.total_count === null
            ? discovered_count
            : Math.max(tracker.refresh_status.total_count, discovered_count),
        new_items_count: queued_count + skipped_count,
        queued_count: queued_count,
        skipped_count: skipped_count,
        latest_item_title: null,
        completed_at: Date.now(),
        error: null
    });

    active_subscription_refresh_trackers.delete(sub.id);
    await maybePersistSubscriptionRefreshStatus(tracker, true);
    return queued_count;
}

function createSubscriptionRefreshStreamProcessor(sub, user_uid, refresh_tracker, discovery_filter_context = null) {
    const stream_state = {
        pending_output_batch: [],
        queue_context: null,
        flush_promise: Promise.resolve(),
        flush_error: null,
        error_lines: [],
        error_count: 0
    };

    const flushOutputBatch = async (output_batch = []) => {
        if (stream_state.flush_error || isSubscriptionRefreshCancelled(refresh_tracker)) return stream_state.queue_context;
        stream_state.queue_context = await handleOutputJSON(output_batch, sub, user_uid, refresh_tracker, stream_state.queue_context, discovery_filter_context);
        return stream_state.queue_context;
    };

    const scheduleBatchFlush = (force = false) => {
        if (stream_state.flush_error || isSubscriptionRefreshCancelled(refresh_tracker)) {
            if (isSubscriptionRefreshCancelled(refresh_tracker)) {
                stream_state.pending_output_batch = [];
            }
            return stream_state.flush_promise;
        }

        while (stream_state.pending_output_batch.length >= SUBSCRIPTION_QUEUE_BATCH_SIZE || (force && stream_state.pending_output_batch.length > 0)) {
            const batch_size = force ? stream_state.pending_output_batch.length : SUBSCRIPTION_QUEUE_BATCH_SIZE;
            const output_batch = stream_state.pending_output_batch.splice(0, batch_size);

            stream_state.flush_promise = stream_state.flush_promise
                .then(async () => {
                    if (stream_state.flush_error || isSubscriptionRefreshCancelled(refresh_tracker)) return;
                    await flushOutputBatch(output_batch);
                })
                .catch(error => {
                    stream_state.flush_error = error;
                });

            if (!force) break;
        }

        return stream_state.flush_promise;
    };

    return {
        ingestLine(output_line = '') {
            if (stream_state.flush_error || isSubscriptionRefreshCancelled(refresh_tracker)) return;
            if (typeof output_line === 'string' && output_line.startsWith('ERROR:')) {
                stream_state.error_count += 1;
                stream_state.error_lines = [...stream_state.error_lines.slice(-4), output_line.trim()];
                return;
            }
            const output_json = updateSubscriptionRefreshTrackerFromLine(refresh_tracker, output_line);
            if (!output_json) return;

            stream_state.pending_output_batch.push(output_json);
            if (stream_state.pending_output_batch.length >= SUBSCRIPTION_QUEUE_BATCH_SIZE) {
                scheduleBatchFlush();
            }
        },
        // An entry found some other way than the check's own run, as in a channel's playlists.
        ingestOutput(output_json = null) {
            if (stream_state.flush_error || isSubscriptionRefreshCancelled(refresh_tracker)) return;
            if (!output_json || typeof output_json !== 'object') return;
            if (refresh_tracker && !recordSubscriptionRefreshOutput(refresh_tracker, output_json)) return;

            stream_state.pending_output_batch.push(output_json);
            if (stream_state.pending_output_batch.length >= SUBSCRIPTION_QUEUE_BATCH_SIZE) {
                scheduleBatchFlush();
            }
        },
        // source_listed: the uploads were already listed once this check, so the source itself
        // answers. yt-dlp then exits with an error for any one upload it cannot read, which on
        // its own is no reason to call the whole check failed.
        // stopped_at_date_filter: the check was set to stop at the first upload before its date
        // filter, which yt-dlp does by exiting with 101. Only an upload it could not read on the
        // way there is worth a word.
        async finalize(process_error = null, {source_listed = false, stopped_at_date_filter = false} = {}) {
            if (isSubscriptionRefreshCancelled(refresh_tracker)) {
                stream_state.pending_output_batch = [];
                await stream_state.flush_promise;
                return stream_state.queue_context ? stream_state.queue_context.queued_count : 0;
            }
            if (stopped_at_date_filter && process_error && process_error.code === YTDLP_BREAK_EXIT_CODE && stream_state.error_count === 0) {
                process_error = null;
            }

            await scheduleBatchFlush(true);
            await stream_state.flush_promise;
            if (stream_state.flush_error) throw stream_state.flush_error;

            const queued_count = stream_state.queue_context ? stream_state.queue_context.queued_count : 0;
            const discovered_count = refresh_tracker && refresh_tracker.refresh_status
                ? refresh_tracker.refresh_status.discovered_count
                : 0;
            const has_streamed_results = discovered_count > 0 || queued_count > 0;

            if (process_error && !has_streamed_results && !source_listed) {
                const reason = describeSubscriptionCheckError(process_error, stream_state.error_lines);
                logger.error(`Subscription check for '${sub.name}' failed: ${reason}`);
                await finalizeSubscriptionRefreshWithError(sub.id, refresh_tracker, reason);
                return null;
            }

            if (process_error) {
                logger.warn(describeSubscriptionCheckShortfall(sub.name, process_error, stream_state.error_lines, stream_state.error_count));
            }

            return await finalizeSubscriptionRefreshSuccess(sub, refresh_tracker, stream_state.queue_context);
        }
    };
}

function getSubscriptionPrefetchedInfoForDownload(file_to_download = null) {
    if (!file_to_download || typeof file_to_download !== 'object') return null;
    if (!file_to_download['_filename']) return null;
    return [file_to_download];
}

exports.subscribe = async (sub, user_uid = null, skip_get_info = false) => {
    const result_obj = {
        success: false,
        error: ''
    };
    normalizeSubscriptionStorageOptions(sub);
    // sub should just have url and name. here we will get isPlaylist and path
    sub.isPlaylist = sub.isPlaylist || sub.url.includes('playlist');
    sub.videos = [];

    let url_exists = !!(await db_api.getRecord('subscriptions', {url: sub.url, user_uid: user_uid}));

    if (!sub.name && url_exists) {
        logger.error(`Sub with the same URL "${sub.url}" already exists -- please provide a custom name for this new subscription.`);
        result_obj.error = 'Subcription with URL ' + sub.url + ' already exists! Custom name is required.';
        return result_obj;
    }

    sub['user_uid'] = user_uid ? user_uid : undefined;
    await db_api.insertRecordIntoTable('subscriptions', JSON.parse(JSON.stringify(sub)));

    let success = skip_get_info ? true : await refreshSubscriptionSourceInfo(sub, {force: true});
    exports.writeSubscriptionMetadata(sub);

    if (success) {
        if (!sub.paused) exports.getVideosForSub(sub.id);
    } else {
        logger.error('Subscribe: Failed to get subscription info. Subscribe failed.')
    }

    result_obj.success = success;
    result_obj.sub = sub;
    return result_obj;
}

/*************************************************
 * The channel's or playlist's own record, without
 * any of its entries. --playlist-items 0 stops
 * yt-dlp at the first page, which already carries
 * the name, the channel id and the avatar. This
 * used to ask for the first video instead, a full
 * video extraction to learn the same name.
 *
 * on_spawn is handed the process, so a check can
 * record it where "Stop checking" will find it.
 ************************************************/
async function fetchSubscriptionSourceInfo(sub, on_spawn = null) {
    const downloader_fork = downloader_api.getPreferredDownloaderFork({});
    let args = ['--dump-single-json', '--flat-playlist'];
    args = applyCustomArgs(args, config_api.getConfigItem('ytdl_custom_args'));
    args = applySubscriptionArgs(args, sub);
    args = utils.injectArgs(args, ['--playlist-items', '0']);
    args = downloader_api.appendYtDlpImpersonationArgs(args, downloader_fork);
    args = await appendSubscriptionCookieArgs(args);

    // yt-dlp-ejs ships inside the yt-dlp binary (and is pip-installed with it in impersonation mode), so it is detected automatically
    // No --remote-components flag needed (would conflict with Deno's --no-remote flag)

    const {child_process, callback} = await youtubedl_api.runYoutubeDL(sub.url, args, null, downloader_fork);
    if (on_spawn) await on_spawn(child_process);
    const {parsed_output, err} = await callback;
    // Success is having the record. Warnings on stderr do not make it wrong.
    const info = Array.isArray(parsed_output)
        ? parsed_output.find(output_json => !!output_json && typeof output_json === 'object')
        : null;
    if (!info) {
        logger.error(`Failed to retrieve info for subscription ${sub.id}: ${describeSubscriptionInfoError(err)}`);
        return null;
    }
    return info;
}

async function applySubscriptionSourceName(sub, info) {
    if (sub.name) return;
    sub.name = sub.isPlaylist
        ? (info.title || info.playlist_title || info.playlist)
        : (info.uploader || info.channel || info.title);
    if (!sub.name) return;

    const sub_name_exists = await db_api.getRecord('subscriptions', {name: sub.name, isPlaylist: sub.isPlaylist, user_uid: sub.user_uid});
    // The name it is saved under. Its metadata is written next, and under the name it was
    // given, it overwrote the backup of the subscription that already had that name.
    if (sub_name_exists) sub.name += ` - ${sub.id}`;
    await db_api.updateRecord('subscriptions', {id: sub.id}, {name: sub.name});
}

/*************************************************
 * The image that stands for the subscription, or
 * null rather than a guess. A channel is its
 * avatar: the largest square image, which leaves
 * out the banners listed alongside it. A playlist
 * is its own cover, the largest image offered.
 ************************************************/
function pickSubscriptionArtworkUrl(info = null, is_playlist = false) {
    if (!info || typeof info !== 'object') return null;
    const is_web_url = url => typeof url === 'string' && /^https?:\/\//i.test(url);
    const thumbnails = (Array.isArray(info.thumbnails) ? info.thumbnails : [])
        .filter(thumbnail => thumbnail && is_web_url(thumbnail.url));
    const width = thumbnail => Number(thumbnail.width) || 0;
    const height = thumbnail => Number(thumbnail.height) || 0;

    if (is_playlist) {
        const largest = _.maxBy(thumbnails, thumbnail => width(thumbnail) * height(thumbnail));
        if (largest) return largest.url;
        return is_web_url(info.thumbnail) ? info.thumbnail : null;
    }

    const largest_square = _.maxBy(
        thumbnails.filter(thumbnail => width(thumbnail) > 0 && width(thumbnail) === height(thumbnail)),
        width
    );
    if (largest_square) return largest_square.url;
    const avatar = thumbnails.find(thumbnail => typeof thumbnail.id === 'string' && thumbnail.id.includes('avatar'));
    return avatar ? avatar.url : null;
}
exports.pickSubscriptionArtworkUrl = pickSubscriptionArtworkUrl;

// The artwork file name is read back from the database before it is joined onto a path, so
// it is held to the shape this module gives it.
function getSubscriptionArtworkFilePath(artwork_file = null) {
    if (typeof artwork_file !== 'string' || !SUBSCRIPTION_ARTWORK_FILE_PATTERN.test(artwork_file)) return null;
    return path.resolve(SUBSCRIPTION_ARTWORK_DIR, artwork_file);
}

async function hasSubscriptionArtworkFile(sub) {
    const artwork_path = getSubscriptionArtworkFilePath(sub && sub.artwork_file);
    return !!artwork_path && await fs.pathExists(artwork_path);
}

// Resolves the stored file name, or null when the download failed or was not an image.
async function downloadSubscriptionArtwork(sub, artwork_url) {
    if (!sub || typeof sub.id !== 'string' || !/^[\w-]+$/.test(sub.id)) return null;
    try {
        const response = await axios.get(artwork_url, {
            responseType: 'arraybuffer',
            timeout: SUBSCRIPTION_ARTWORK_DOWNLOAD_TIMEOUT_MS,
            maxContentLength: SUBSCRIPTION_ARTWORK_MAX_BYTES
        });
        const content_type = String((response.headers && response.headers['content-type']) || '').split(';')[0].trim().toLowerCase();
        const extension = SUBSCRIPTION_ARTWORK_EXTENSIONS[content_type];
        if (!extension) {
            logger.warn(`Not keeping the artwork for subscription '${sub.name}': it was served as '${content_type || 'no content type'}', not an image.`);
            return null;
        }

        const artwork_file = `${sub.id}.${extension}`;
        const artwork_path = getSubscriptionArtworkFilePath(artwork_file);
        // Written beside the current copy and renamed over it, so a failed write never
        // leaves the page showing half an image.
        await fs.ensureDir(path.dirname(artwork_path));
        await fs.writeFile(`${artwork_path}.part`, Buffer.from(response.data));
        await fs.move(`${artwork_path}.part`, artwork_path, {overwrite: true});

        const previous_path = getSubscriptionArtworkFilePath(sub.artwork_file);
        if (previous_path && previous_path !== artwork_path) await fs.remove(previous_path);
        return artwork_file;
    } catch (err) {
        logger.warn(`Could not download the artwork for subscription '${sub.name}': ${err.message}`);
        return null;
    }
}

/*************************************************
 * Brings a subscription's name, channel id and
 * artwork up to date from its source. Subscribing
 * forces it; a check asks at most once a day, or
 * sooner when the artwork it had has gone missing.
 * The image is downloaded again only when the
 * source points at a different one.
 *
 * Resolves whether the source answered. A check
 * carries on either way: without an answer the
 * artwork just stays as it was.
 ************************************************/
async function refreshSubscriptionSourceInfo(sub, {force = false, on_spawn = null} = {}) {
    const checked_at = Number(sub.source_info_checked_at) || 0;
    const artwork_lost = !!sub.artwork_file && !(await hasSubscriptionArtworkFile(sub));
    const due = force || artwork_lost || (Date.now() - checked_at) >= SUBSCRIPTION_SOURCE_INFO_REFRESH_INTERVAL_MS;
    if (!due) return true;

    // Recorded before asking, so a source that keeps failing is retried daily, not on every check.
    const updates = {source_info_checked_at: Date.now()};
    const info = await fetchSubscriptionSourceInfo(sub, on_spawn);
    if (!info) {
        await db_api.updateRecord('subscriptions', {id: sub.id}, updates);
        Object.assign(sub, updates);
        return false;
    }
    logger.verbose('Subscription: got info for subscription ' + sub.id);

    await applySubscriptionSourceName(sub, info);

    const channel_id = normalizeNullableString(info.channel_id);
    if (channel_id) updates.channel_id = channel_id;

    const artwork_url = pickSubscriptionArtworkUrl(info, !!sub.isPlaylist);
    if (artwork_url && (artwork_url !== sub.artwork_source_url || !(await hasSubscriptionArtworkFile(sub)))) {
        const artwork_file = await downloadSubscriptionArtwork(sub, artwork_url);
        if (artwork_file) {
            updates.artwork_file = artwork_file;
            updates.artwork_source_url = artwork_url;
            updates.artwork_updated_at = Date.now();
        }
    }

    await db_api.updateRecord('subscriptions', {id: sub.id}, updates);
    Object.assign(sub, updates);
    return true;
}

exports.getSubscriptionArtworkPath = async (sub_id, user_uid = null) => {
    const filter = {id: sub_id};
    if (shouldRestrictToUser(user_uid)) filter['user_uid'] = user_uid;
    const sub = await db_api.getRecord('subscriptions', filter);
    if (!sub || !(await hasSubscriptionArtworkFile(sub))) return null;
    return getSubscriptionArtworkFilePath(sub.artwork_file);
}

exports.unsubscribe = async (sub_id, deleteMode, user_uid = null) => {
    const sub = await exports.getSubscription(sub_id, user_uid);
    if (!sub) {
        return {
            success: false,
            error: 'Subscription not found or not owned by the current user.'
        };
    }
    // A check left running went on to queue downloads for a subscription that was gone, each of
    // them to fail, and say so, once it started.
    if (sub['downloading'] || sub['child_process'] || sub['refresh_status']?.active) {
        await exports.cancelCheckSubscription(sub.id, user_uid);
    }
    let basePath = getSubscriptionsBasePathForSub(sub, user_uid);

    let id = sub.id;

    const sub_files = await db_api.getRecords('files', {sub_id: id});
    for (let i = 0; i < sub_files.length; i++) {
        const sub_file = sub_files[i];
        if (config_api.descriptors[sub_file['uid']]) {
            try {
                for (let i = 0; i < config_api.descriptors[sub_file['uid']].length; i++) {
                    config_api.descriptors[sub_file['uid']][i].destroy();
                }
            } catch {
                continue;
            }
        }
    }

    const remove_sub_filter = {id: id};
    if (shouldRestrictToUser(user_uid)) remove_sub_filter['user_uid'] = user_uid;
    // Stop any registration callback that arrives after teardown begins from creating a
    // new managed playlist. Cleanup is also serialized behind callbacks already in flight.
    await db_api.updateRecord('subscriptions', remove_sub_filter, {auto_create_playlist: false, retrieve_channel_playlists: false});

    await killSubDownloads(sub_id, true);
    await files_api.cleanupSubscriptionPlaylists(id, user_uid, sub_files.map(file => file.uid));

    // Another subscription can download into the same folder: one given the same name, or one
    // whose name differs only in what a folder name cannot hold. Deleting the folder deleted its
    // files as well, so a shared folder is left, and only this subscription's files are deleted.
    const appendedBasePath = getAppendedBasePath(sub, basePath);
    const metadataBasePath = getSubscriptionMetadataBasePath(sub, basePath);
    const other_subscription_folders = await getFoldersOfOtherSubscriptions(sub);
    const uses_own_folder = utils.usesSubscriptionSubfolder(sub)
        && !other_subscription_folders.has(normalizeFolderForComparison(appendedBasePath));

    if (deleteMode && !uses_own_folder) {
        for (const sub_file of sub_files) {
            await files_api.deleteFile(sub_file.uid, false, user_uid);
        }
    }

    await db_api.removeRecord('subscriptions', remove_sub_filter);
    await db_api.removeAllRecords('files', {sub_id: id, ...(shouldRestrictToUser(user_uid) ? {user_uid: user_uid} : {})});
    await files_api.refreshAudioOnlyForFiles(sub_files.map(file => file.uid));
    const artwork_path = getSubscriptionArtworkFilePath(sub.artwork_file);
    if (artwork_path) await fs.remove(artwork_path);

    // failed subs have no name, on unsubscribe they shouldn't error
    if (!sub.name) {
        return {success: true};
    }

    if (deleteMode && uses_own_folder && (await fs.pathExists(appendedBasePath))) {
        await fs.remove(appendedBasePath);
    }
    if (deleteMode && !utils.usesSubscriptionSubfolder(sub) && !other_subscription_folders.has(normalizeFolderForComparison(metadataBasePath))) {
        if (await fs.pathExists(metadataBasePath)) await fs.remove(metadataBasePath);
        await cleanupEmptyDirectory(path.dirname(metadataBasePath), utils.getSubscriptionTypePath(sub, basePath));
    }

    await db_api.removeAllRecords('archives', {sub_id: sub.id, ...(shouldRestrictToUser(user_uid) ? {user_uid: user_uid} : {})});
    return {success: true};
}

// The folders the other subscriptions download into and keep their metadata in. A name that
// differs only in case is the same folder on some filesystems, so case is not compared.
async function getFoldersOfOtherSubscriptions(sub) {
    const others = await db_api.getRecords('subscriptions', null, false, null, null, ['id', 'name', 'user_uid', 'isPlaylist', 'use_subfolder']);
    const folders = new Set();
    for (const other of others) {
        if (other.id === sub.id) continue;
        const other_base_path = getSubscriptionsBasePathForSub(other, other.user_uid);
        folders.add(normalizeFolderForComparison(getAppendedBasePath(other, other_base_path)));
        folders.add(normalizeFolderForComparison(getSubscriptionMetadataBasePath(other, other_base_path)));
    }
    return folders;
}

function normalizeFolderForComparison(folder_path) {
    return path.resolve(folder_path).toLowerCase();
}

exports.redownloadSubscription = async (sub_id, user_uid = null) => {
    const sub = await exports.getSubscription(sub_id, user_uid);
    if (!sub) {
        return {
            success: false,
            error: 'Subscription not found or not owned by the current user.'
        };
    }

    if (sub['downloading'] || sub['child_process'] || sub['refresh_status']?.active) {
        await exports.cancelCheckSubscription(sub.id, user_uid);
    }
    await killSubDownloads(sub.id, true);

    const sub_files_filter = {sub_id: sub.id};
    if (shouldRestrictToUser(user_uid)) sub_files_filter['user_uid'] = user_uid;
    const sub_files = await db_api.getRecords('files', sub_files_filter);

    let deleted_count = 0;
    let failed_count = 0;
    for (const sub_file of sub_files) {
        try {
            const deleted = await files_api.deleteFile(sub_file.uid, false, user_uid);
            if (deleted) {
                deleted_count += 1;
            } else {
                failed_count += 1;
            }
        } catch (e) {
            failed_count += 1;
            logger.error(`Failed to delete subscription file '${sub_file.uid}' before redownload.`);
            logger.error(e);
        }
    }

    if (failed_count > 0) {
        return {
            success: false,
            deleted_count: deleted_count,
            failed_count: failed_count,
            refresh_started: false,
            error: `Failed to delete ${failed_count} subscription file${failed_count === 1 ? '' : 's'} before redownload.`
        };
    }

    const refresh_started = await exports.getVideosForSub(sub.id, user_uid);
    const result = {
        success: refresh_started,
        deleted_count: deleted_count,
        failed_count: failed_count,
        refresh_started: refresh_started
    };
    if (!refresh_started) result.error = 'Failed to start subscription refresh.';
    return result;
}

exports.checkSubscriptions = async () => {
    if (!config_api.getConfigItem('ytdl_allow_subscriptions')) {
        logger.info('Skipping subscription check as subscriptions are disabled.');
        return {
            success: true,
            checked: false,
            checked_count: 0,
            skipped_count: 0,
            reason: 'subscriptions_disabled'
        };
    }

    const subscription_ids = await getValidSubscriptionsToCheck();
    if (!subscription_ids || subscription_ids.length === 0) {
        logger.info('Skipping subscription check as no valid subscriptions exist.');
        return {
            success: true,
            checked: false,
            checked_count: 0,
            skipped_count: 0,
            reason: 'no_valid_subscriptions'
        };
    }

    const check_limit = getMaxConcurrentSubscriptionChecks();
    logger.verbose(`Checking ${subscription_ids.length} subscription(s), ${Number.isFinite(check_limit) ? `${check_limit} at a time` : 'all at once'}.`);

    const checked_sub_ids = [];
    const skipped_sub_ids = [];
    for (const sub_id of subscription_ids) {
        const started = await checkSubscription(sub_id);
        if (started === false) {
            skipped_sub_ids.push(sub_id);
        } else {
            checked_sub_ids.push(sub_id);
        }
    }

    return {
        success: true,
        checked: checked_sub_ids.length > 0,
        checked_count: checked_sub_ids.length,
        skipped_count: skipped_sub_ids.length,
        sub_ids: checked_sub_ids,
        skipped_sub_ids: skipped_sub_ids
    };
}

async function checkSubscription(sub_id) {
    let sub = await exports.getSubscription(sub_id);

    if (!sub) {
        logger.verbose(`Subscription: skipped check for missing subscription with uid ${sub_id}.`);
        return false;
    }

    // don't check the sub if the last check for the same subscription has not completed
    if (sub.downloading) {
        logger.verbose(`Subscription: skipped checking ${sub.name} as it's downloading videos.`);
        return false;
    }

    if (!sub.name) {
        logger.verbose(`Subscription: skipped check for subscription with uid ${sub.id} as name has not been retrieved yet.`);
        return false;
    }

    return await exports.getVideosForSub(sub.id, null, {scheduled: true});
}

async function getValidSubscriptionsToCheck() {
    const subscriptions = await exports.getAllSubscriptions();

    if (!subscriptions) return;

    // auto pause deprecated streamingOnly mode
    const streaming_only_subs = subscriptions.filter(sub => sub.streamingOnly);
    exports.updateSubscriptionPropertyMultiple(streaming_only_subs, {paused: true});

    const valid_subscription_ids = subscriptions.filter(sub => !sub.paused && !sub.streamingOnly).map(sub => sub.id);
    return valid_subscription_ids;
}

// Starts a check, or puts it in line when as many as are allowed are already running.
exports.getVideosForSub = async (sub_id, user_uid = null, {scheduled = false} = {}) => {
    const sub = await exports.getSubscription(sub_id, user_uid);
    // A check only records that it is downloading once it is under way, so two requests close
    // together both found the subscription idle and started one each. Its tracker is registered
    // before _getVideosForSub first waits, so a check that has only just started is seen here.
    if (!sub || sub['downloading'] || active_subscription_refresh_trackers.has(sub.id)) {
        return false;
    }

    const waiting_check = waiting_subscription_checks.find(check => check.sub_id === sub.id);
    if (waiting_check) {
        if (scheduled) return false;
        // Asked for while it waited for its scheduled turn, so it moves up.
        if (waiting_check.scheduled && !waiting_check.starting) {
            takeSubscriptionCheckOutOfLine(sub.id);
            putSubscriptionCheckInLine(sub.id, false);
        }
        return true;
    }

    if (running_subscription_check_count < getMaxConcurrentSubscriptionChecks()) {
        runSubscriptionCheck(() => _getVideosForSub(sub));
    } else {
        putSubscriptionCheckInLine(sub.id, scheduled);
    }
    return true;
}

// Negative means no limit, as it does for downloads. Zero does not mean none: every check would
// wait for a turn that never came, so it counts as one.
function getMaxConcurrentSubscriptionChecks() {
    const configured_limit = config_api.getConfigItem('ytdl_max_concurrent_subscription_checks');
    const limit = parseFloat(configured_limit);
    if (!Number.isFinite(limit)) return DEFAULT_MAX_CONCURRENT_SUBSCRIPTION_CHECKS;
    return limit < 0 ? Infinity : Math.max(1, Math.floor(limit));
}

function putSubscriptionCheckInLine(sub_id, scheduled) {
    const first_scheduled = scheduled ? -1 : waiting_subscription_checks.findIndex(check => check.scheduled && !check.starting);
    const index = first_scheduled === -1 ? waiting_subscription_checks.length : first_scheduled;
    waiting_subscription_checks.splice(index, 0, {sub_id, scheduled, starting: false});
}

// Whether there was one to take out.
function takeSubscriptionCheckOutOfLine(sub_id) {
    const index = waiting_subscription_checks.findIndex(check => check.sub_id === sub_id);
    if (index === -1) return false;
    waiting_subscription_checks.splice(index, 1);
    return true;
}

// Holds one of the places until the check ends, however it ends, then gives it to the next.
function runSubscriptionCheck(run_check) {
    running_subscription_check_count += 1;
    run_check().catch(e => {
        logger.error('A subscription check ended unexpectedly.');
        logger.error(e);
    }).finally(() => {
        running_subscription_check_count -= 1;
        startWaitingSubscriptionChecks();
    });
}

function startWaitingSubscriptionChecks() {
    const limit = getMaxConcurrentSubscriptionChecks();
    while (running_subscription_check_count < limit) {
        const next_check = waiting_subscription_checks.find(check => !check.starting);
        if (!next_check) return;
        // It stays in line while its subscription is read, where a second request, or a request
        // to stop it, will find it.
        next_check.starting = true;
        runSubscriptionCheck(() => startWaitingSubscriptionCheck(next_check));
    }
}

async function startWaitingSubscriptionCheck(check) {
    let sub;
    let still_wanted;
    try {
        // Read again, as it may have been changed or removed while it waited.
        sub = await exports.getSubscription(check.sub_id);
    } finally {
        still_wanted = takeSubscriptionCheckOutOfLine(check.sub_id);
    }
    // Its own downloads may have started since, which is no reason to pass it over: they could
    // have done so just after the check began, had it not had to wait.
    if (!still_wanted || !sub || active_subscription_refresh_trackers.has(sub.id)) return;
    await _getVideosForSub(sub);
}

// A higher limit lets more of those waiting start at once, rather than as the next one ends.
config_api.config_updated.subscribe(change => {
    if (change && change['key'] === 'ytdl_max_concurrent_subscription_checks') startWaitingSubscriptionChecks();
});

// The status of a subscription whose check is still in line. When it was last checked stays; the
// rest of what that check found is not what this one will find.
function withWaitingSubscriptionCheck(sub_id, refresh_status) {
    if (!waiting_subscription_checks.some(check => check.sub_id === sub_id)) return refresh_status;
    return normalizeSubscriptionRefreshStatus({
        active: true,
        phase: SUBSCRIPTION_REFRESH_PHASES.WAITING,
        updated_at: refresh_status.updated_at,
        completed_at: refresh_status.completed_at
    });
}

/*************************************************
 * The subscriptions being checked, longest running
 * first, then those in line, next first. The
 * toolbar asks for this every second while there
 * are any, so it carries only what a row needs and
 * reads nothing while there are none.
 ************************************************/
exports.getSubscriptionChecks = async (user_uid = null) => {
    const refresh_statuses = new Map();
    for (const [sub_id, tracker] of active_subscription_refresh_trackers) refresh_statuses.set(sub_id, tracker.refresh_status);
    for (const {sub_id} of waiting_subscription_checks) {
        if (!refresh_statuses.has(sub_id)) refresh_statuses.set(sub_id, withWaitingSubscriptionCheck(sub_id, normalizeSubscriptionRefreshStatus()));
    }
    if (refresh_statuses.size === 0) return [];

    const filter_obj = {id: {$in: [...refresh_statuses.keys()]}};
    if (config_api.getConfigItem('ytdl_multi_user_mode')) filter_obj['user_uid'] = user_uid;
    const subs = await db_api.getRecords('subscriptions', filter_obj, false, null, null, SUBSCRIPTION_CHECK_PROJECTION_FIELDS);
    const subs_by_id = new Map(subs.map(sub => [sub.id, sub]));
    return [...refresh_statuses]
        .filter(([sub_id]) => subs_by_id.has(sub_id))
        .map(([sub_id, refresh_status]) => ({...subs_by_id.get(sub_id), refresh_status}));
}

async function _getVideosForSub(sub) {
    const user_uid = sub['user_uid'];
    const refresh_tracker = createSubscriptionRefreshTracker(sub);
    await Promise.all([
        updateSubscriptionProperty(sub, {downloading: true}, user_uid),
        maybePersistSubscriptionRefreshStatus(refresh_tracker, true)
    ]);

    // get basePath
    let basePath = getSubscriptionsBasePathForSub(sub, user_uid);

    let appendedBasePath = getAppendedBasePath(sub, basePath);

    // Each yt-dlp run is recorded as it starts, so "Stop checking" can end whichever is going.
    const recordChildProcess = child_process => updateSubscriptionProperty(sub, {child_process: child_process}, user_uid);

    try {
        // A folder that cannot be made, for a name longer than the filesystem allows or one the
        // server may not write to, fails the check. Thrown outside of it, nothing caught it, and
        // the server exited.
        fs.ensureDirSync(appendedBasePath);

        // Neither step is needed for the check to work, only to show it well and make it quick,
        // so a failure in either leaves the check to go ahead the slow way.
        await refreshSubscriptionSourceInfo(sub, {on_spawn: recordChildProcess}).catch(e => {
            logger.warn(`Subscription: could not refresh the channel info of ${sub.name}: ${e.message}`);
        });
        if (isSubscriptionRefreshCancelled(refresh_tracker)) return null;

        const downloadConfig = await generateArgsForSubscriptionDiscovery(sub, user_uid);
        const date_stop = await stopSubscriptionCheckAtDateFilter(sub, basePath, downloadConfig, recordChildProcess).catch(e => {
            logger.warn(`Subscription: could not list the recent uploads of ${sub.name}: ${e.message}`);
            return null;
        });
        if (isSubscriptionRefreshCancelled(refresh_tracker)) return null;
        const listed_count = date_stop ? 0 : await skipUploadsBeforeDateFilter(sub, basePath, downloadConfig, recordChildProcess).catch(e => {
            logger.warn(`Subscription: could not skip the uploads of ${sub.name} that predate its date filter: ${e.message}`);
            return 0;
        });
        if (isSubscriptionRefreshCancelled(refresh_tracker)) return null;
        const check_url = date_stop ? date_stop.url : sub.url;
        const check_args = date_stop ? date_stop.args : downloadConfig;

        const discovery_filter_context = {
            match_filters: collectMatchFiltersFromArgs(check_args)
        };
        const discoveryDownloadConfig = filterSubscriptionDiscoveryAvailabilityMatchFilters(check_args);

        // get videos
        logger.verbose(`Subscription: getting list of videos to download for ${sub.name} with args: ${utils.redactCommandArgsForLogging(discoveryDownloadConfig).join(',')}`);

        const refresh_stream_processor = createSubscriptionRefreshStreamProcessor(sub, user_uid, refresh_tracker, discovery_filter_context);
        const downloader_fork = downloader_api.getPreferredDownloaderFork({});
        let {child_process, callback} = await youtubedl_api.runYoutubeDLLineStream(check_url, discoveryDownloadConfig, {
            onStdoutLine: (line) => refresh_stream_processor.ingestLine(line),
            onStderrLine: (line) => refresh_stream_processor.ingestLine(line)
        }, downloader_fork);
        await recordChildProcess(child_process);
        const {err} = await callback;

        if (sub.retrieve_channel_playlists === true && !sub.isPlaylist && !isSubscriptionRefreshCancelled(refresh_tracker)) {
            await retrieveSubscriptionChannelPlaylists(sub, refresh_stream_processor, recordChildProcess).catch(e => {
                logger.warn(`Subscription: could not retrieve the playlists of ${sub.name}: ${e.message}`);
            });
        }

        const queued_count = await refresh_stream_processor.finalize(err, {
            source_listed: !!date_stop || listed_count > 0,
            stopped_at_date_filter: !!date_stop
        });
        logger.verbose('Subscription: finished check for ' + sub.name);
        return queued_count;
    } catch (e) {
        if (!isSubscriptionRefreshCancelled(refresh_tracker)) {
            logger.error(`Failed to queue downloads for subscription '${sub.name}'.`);
            logger.error(e);
            await finalizeSubscriptionRefreshWithError(sub.id, refresh_tracker, e ? e.toString() : 'Failed to queue subscription downloads.');
        }
        return null;
    } finally {
        // remove temporary archive file if it exists
        const archive_path = getSubscriptionTemporaryArchivePath(sub, basePath);
        const archive_exists = await fs.pathExists(archive_path);
        if (archive_exists) {
            await fs.unlink(archive_path);
        }

        const current_refresh_tracker = active_subscription_refresh_trackers.get(sub.id);
        if (!current_refresh_tracker || current_refresh_tracker === refresh_tracker) {
            // Every ending finalizes the tracker, but one left behind would refuse every check
            // of this subscription until a restart.
            active_subscription_refresh_trackers.delete(sub.id);
            await updateSubscriptionProperty(sub, {downloading: false, child_process: null}, user_uid);
        }
    }
}

async function handleOutputJSON(output_jsons, sub, user_uid, refresh_tracker = null, queue_context = null, discovery_filter_context = null) {
    const filtered_output_jsons = Array.isArray(output_jsons)
        ? output_jsons.filter(output_json => !!output_json && typeof output_json === 'object')
        : [];
    if (filtered_output_jsons.length === 0) {
        return queue_context;
    }

    const effective_queue_context = await ensureSubscriptionRefreshQueueContext(sub, user_uid, refresh_tracker, queue_context);
    const files_to_download = await getFilesToDownload(sub, filtered_output_jsons, effective_queue_context.download_context, discovery_filter_context, effective_queue_context);
    await updateSubscriptionRefreshTrackerQueueCounts(refresh_tracker, effective_queue_context);

    for (const file_to_download of files_to_download) {
        // Stopped partway through a batch: the rest of it is not queued.
        if (isSubscriptionRefreshCancelled(refresh_tracker)) break;
        const prefetched_info = getSubscriptionPrefetchedInfoForDownload(file_to_download);
        if (prefetched_info && Array.isArray(file_to_download['formats'])) {
            // Keep subscription queue payloads small when full info is available.
            file_to_download['formats'] = file_to_download['formats']
                .filter(format => !!format && typeof format === 'object')
                .map(format => utils.stripPropertiesFromObject(format, SUBSCRIPTION_EXPECTED_SIZE_FORMAT_FIELDS, true));
        }
        await downloader_api.createDownload(file_to_download['webpage_url'], sub.type || 'video', effective_queue_context.base_download_options, user_uid, sub.id, sub.name, prefetched_info);
        effective_queue_context.queued_count += 1;
        await updateSubscriptionRefreshTrackerQueueCounts(refresh_tracker, effective_queue_context);
    }

    return effective_queue_context;
}

exports.generateOptionsForSubscriptionDownload = (sub, user_uid) => {
    let basePath = getSubscriptionsBasePathForSub(sub, user_uid);

    let default_output = config_api.getConfigItem('ytdl_default_file_output') ? config_api.getConfigItem('ytdl_default_file_output') : '%(title)s';

    const base_download_options = {
        maxHeight: sub.maxQuality && sub.maxQuality !== 'best' ? sub.maxQuality : null,
        customFileFolderPath: getAppendedBasePath(sub, basePath),
        customOutput: sub.custom_output ? `${sub.custom_output}` : `${default_output}`,
        customArchivePath: path.join(basePath, 'archives', utils.getSubscriptionPathName(sub)),
        additionalArgs: sub.custom_args
    }

    return base_download_options;
}

async function generateArgsForSubscription(sub, user_uid) {
    // get basePath
    let basePath = getSubscriptionsBasePathForSub(sub, user_uid);

    let appendedBasePath = getAppendedBasePath(sub, basePath);

    const file_output = config_api.getConfigItem('ytdl_default_file_output') ? config_api.getConfigItem('ytdl_default_file_output') : '%(title)s';

    // yt-dlp is started without a shell, so quotes around the template were part of the path.
    // A date filter keeps -o for the check, whose _filename then named no real file: a download
    // of such a subscription showed no progress, and missed a file it would overwrite.
    let fullOutput = `${appendedBasePath}/${file_output}.%(ext)s`;
    // The output template is replayed on every check like the arguments, so it is held to
    // the check a download's gets.
    const custom_output = sub.custom_output ? utils.sanitizeCustomOutput(sub.custom_output, appendedBasePath) : null;
    if (custom_output) {
        fullOutput = `${appendedBasePath}/${custom_output}.%(ext)s`;
    }

    let downloadConfig = ['--dump-json', '-o', fullOutput, '-ciw', '--write-info-json', '--print-json'];

    let qualityPath;
    if (sub.type && sub.type === 'audio') {
        qualityPath = ['-f', 'bestaudio']
        qualityPath.push('-x');
        qualityPath.push('--audio-format', 'mp3');
    } else {
        if (!sub.maxQuality || sub.maxQuality === 'best') qualityPath = ['-f', 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/mp4'];
        else qualityPath = ['-f', `bestvideo[height<=${sub.maxQuality}]+bestaudio/best[height<=${sub.maxQuality}]`, '--merge-output-format', 'mp4'];
    }

    downloadConfig.push(...qualityPath)

    // skip videos that are in the archive. otherwise sub download can be permanently slow (vs. just the first time)
    const archive_text = await archive_api.generateArchive(sub.type, sub.user_uid, sub.id);
    const archive_count = archive_text ? archive_text.split('\n').length : 0;
    if (archive_count > 0) {
        logger.verbose(`Generating temporary archive file for subscription ${sub.name} with ${archive_count} entries.`)
        const archive_path = getSubscriptionTemporaryArchivePath(sub, basePath);
        await fs.ensureDir(path.dirname(archive_path));
        await fs.writeFile(archive_path, archive_text);
        downloadConfig.push('--download-archive', archive_path);
    }

    downloadConfig = applyCustomArgs(downloadConfig, config_api.getConfigItem('ytdl_custom_args'));
    downloadConfig = applySubscriptionArgs(downloadConfig, sub);

    const default_downloader = downloader_api.getPreferredDownloaderFork({});
    downloadConfig = downloader_api.appendFilenameSanitizationArgs(downloadConfig, default_downloader);

    if (sub.timerange) {
        downloadConfig.push('--dateafter', sub.timerange);
    }

    downloadConfig = await appendSubscriptionCookieArgs(downloadConfig);

    if (config_api.getConfigItem('ytdl_include_thumbnail')) {
        downloadConfig.push('--write-thumbnail');
    }

    const rate_limit = config_api.getConfigItem('ytdl_download_rate_limit');
    if (rate_limit && downloadConfig.indexOf('-r') === -1 && downloadConfig.indexOf('--limit-rate') === -1) {
        downloadConfig.push('-r', rate_limit);
    }

    if (default_downloader === 'yt-dlp') {
        downloadConfig.push('--no-clean-info-json');
        // yt-dlp-ejs ships inside the yt-dlp binary (and is pip-installed with it in impersonation mode), so it is detected automatically
        // No --remote-components flag needed (would conflict with Deno's --no-remote flag)
    }

    downloadConfig = downloader_api.appendYtDlpImpersonationArgs(downloadConfig, default_downloader);

    downloadConfig = utils.filterArgs(downloadConfig, ['--write-comments']);

    logger.debug(`Subscription download args: ${utils.redactCommandArgsForLogging(downloadConfig).join(' ')}`);

    return downloadConfig;
}
exports.generateArgsForSubscription = generateArgsForSubscription;

function hasSubscriptionDiscoveryDateFilter(args = []) {
    if (!Array.isArray(args)) return false;
    return args.some(arg => typeof arg === 'string'
        && (arg === '--date'
            || arg.startsWith('--date=')
            || arg === '--dateafter'
            || arg.startsWith('--dateafter=')
            || arg === '--datebefore'
            || arg.startsWith('--datebefore=')));
}

function filterSubscriptionDiscoveryArgs(args = [], options = {}) {
    if (!Array.isArray(args)) return [];

    const args_without_discovery_side_effects = [];
    const preserve_download_shaping_args = !!options.preserve_download_shaping_args;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (!arg) continue;

        if (arg === '-o' || arg === '-f' || arg === '-S' || arg === '--audio-format' || arg === '--audio-quality' || arg === '--merge-output-format') {
            if (preserve_download_shaping_args) {
                args_without_discovery_side_effects.push(arg);
                if (i + 1 < args.length) args_without_discovery_side_effects.push(args[++i]);
            } else {
                i += 1;
            }
            continue;
        }

        if (arg === '--replace-in-metadata') {
            if (preserve_download_shaping_args) {
                args_without_discovery_side_effects.push(arg);
                for (let j = 0; j < 3 && i + 1 < args.length; j++) {
                    args_without_discovery_side_effects.push(args[++i]);
                }
            } else {
                i += 3;
            }
            continue;
        }

        const stripped_flag_args = [
            '--dump-json',
            '--print-json',
            '--write-info-json',
            '--write-thumbnail',
            '--write-all-thumbnails',
            '--write-description',
            '--write-comments',
            '--write-annotations',
            '--write-subs',
            '--write-auto-subs',
            '--all-subs',
            '--embed-subs',
            '--embed-thumbnail',
            '--add-metadata',
            '--xattrs',
            '--no-clean-info-json',
            ...(preserve_download_shaping_args ? [] : ['-x', '--windows-filenames', '--restrict-filenames'])
        ];
        if (stripped_flag_args.includes(arg)) {
            continue;
        }

        args_without_discovery_side_effects.push(arg);
    }

    return args_without_discovery_side_effects;
}

async function generateArgsForSubscriptionDiscovery(sub, user_uid) {
    const download_args = await generateArgsForSubscription(sub, user_uid);
    // Flat playlist entries often lack upload dates, so yt-dlp cannot reliably
    // apply date filters until it fetches full entry metadata.
    const should_use_full_metadata = hasSubscriptionDiscoveryDateFilter(download_args);
    const discovery_args = filterSubscriptionDiscoveryArgs(download_args, {
        preserve_download_shaping_args: should_use_full_metadata
    });

    return [
        ...discovery_args,
        ...(should_use_full_metadata ? [] : ['--flat-playlist']),
        '--dump-json'
    ];
}

/*************************************************
 * The start of the UTC day a date filter lets
 * uploads through from, in epoch ms, or null when
 * there is no lower bound or its form is unknown.
 *
 * Accepts what yt-dlp itself accepts for --date
 * and --dateafter: YYYYMMDD, or now, today or
 * yesterday, optionally minus N days, weeks,
 * months or years. Months are calendar months
 * with the day clamped, as in yt-dlp.
 ************************************************/
function parseSubscriptionDateArg(value = null, now = Date.now()) {
    if (typeof value !== 'string') return null;
    const match = value.match(/^(?:(\d{4})(\d{2})(\d{2})|(now|today|yesterday)(?:-(\d+)(day|week|month|year)s?)?)$/);
    if (!match) return null;
    if (match[1]) return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));

    const today = new Date(now);
    let year = today.getUTCFullYear();
    let month = today.getUTCMonth();
    let day = today.getUTCDate() - (match[4] === 'yesterday' ? 1 : 0);
    const amount = match[5] ? Number(match[5]) : 0;
    if (match[6] === 'day') day -= amount;
    if (match[6] === 'week') day -= amount * 7;
    if (match[6] === 'month' || match[6] === 'year') {
        const months = year * 12 + month - amount * (match[6] === 'year' ? 12 : 1);
        year = Math.floor(months / 12);
        month = months - year * 12;
        day = Math.min(day, new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
    }
    return Date.UTC(year, month, day);
}

// yt-dlp applies --date over --dateafter when both are given.
function getSubscriptionDiscoveryDateLowerBound(args = [], now = Date.now()) {
    const date_value = getLastArgValue(args, '--date');
    return parseSubscriptionDateArg(date_value !== null ? date_value : getLastArgValue(args, '--dateafter'), now);
}
exports.getSubscriptionDiscoveryDateLowerBound = getSubscriptionDiscoveryDateLowerBound;

function getSubscriptionListingDateThreshold(lower_bound_ms, now = Date.now()) {
    const range_ms = Math.max(0, now - lower_bound_ms);
    return lower_bound_ms - Math.max(SUBSCRIPTION_LISTING_DATE_MIN_MARGIN_MS, range_ms * SUBSCRIPTION_LISTING_DATE_MARGIN_RATIO);
}
exports.getSubscriptionListingDateThreshold = getSubscriptionListingDateThreshold;

// A channel's own tabs leave the date off Shorts, while its uploads playlist -- the channel
// id with UC swapped for UU -- lists every upload with one. Anything else is listed as is.
function getSubscriptionDatedListingURL(sub) {
    if (!sub.isPlaylist && typeof sub.channel_id === 'string' && /^UC[\w-]{22}$/.test(sub.channel_id)) {
        return `https://www.youtube.com/playlist?list=UU${sub.channel_id.slice(2)}`;
    }
    return sub.url;
}

async function generateArgsForSubscriptionDatedListing(sub) {
    let args = [];
    args = applyCustomArgs(args, config_api.getConfigItem('ytdl_custom_args'));
    args = applySubscriptionArgs(args, sub);
    args.push('--flat-playlist', '--print', SUBSCRIPTION_LISTING_ENTRY_TEMPLATE);
    // Without it a listing entry has no date at all; with it, the relative "3 weeks ago" the
    // listing shows, turned into a timestamp.
    args = appendExtractorArg(args, 'youtubetab', 'approximate_date');
    args = downloader_api.appendYtDlpImpersonationArgs(args, 'yt-dlp');
    return await appendSubscriptionCookieArgs(args);
}

// A listing entry as an archive line, in yt-dlp's own "extractor id" form, or null.
function getListingEntryArchiveLine(entry = null) {
    if (!entry || typeof entry !== 'object') return null;
    const extractor = normalizeStringForComparison(entry.ie_key || entry.extractor_key);
    const id = normalizeArchiveSourceValue(entry.id);
    return extractor && id ? `${extractor} ${id}` : null;
}

// Archive lines for the entries dated before the threshold.
function getListingEntriesDatedBefore(listing_entries = [], threshold_ms) {
    const archive_lines = new Set();
    for (const entry of Array.isArray(listing_entries) ? listing_entries : []) {
        const archive_line = getListingEntryArchiveLine(entry);
        if (!archive_line) continue;

        const has_timestamp = entry.timestamp !== null && entry.timestamp !== undefined && Number.isFinite(Number(entry.timestamp));
        const dated_at = has_timestamp
            ? Number(entry.timestamp) * 1000
            : parseSubscriptionDateArg(typeof entry.upload_date === 'string' ? entry.upload_date : null);
        if (dated_at !== null && dated_at < threshold_ms) archive_lines.add(archive_line);
    }
    return [...archive_lines];
}
exports.getListingEntriesDatedBefore = getListingEntriesDatedBefore;

// Adds to this check's own archive, which yt-dlp consults before fetching anything.
async function addToSubscriptionCheckArchive(archive_path, archive_lines = []) {
    await fs.ensureDir(path.dirname(archive_path));
    // The archive text is written without a trailing newline.
    await fs.appendFile(archive_path, `\n${archive_lines.join('\n')}\n`);
}

/*************************************************
 * yt-dlp applies a date filter only once it has an
 * upload's full metadata, and a listing mostly has
 * no dates, so checking "the last week" used to
 * fetch every upload the channel ever made, one
 * page each, to reject nearly all of them. Those
 * rejections print nothing, so the refresh sat on
 * "1 / 386" for as long as that took.
 *
 * A flat listing with approximate dates costs a
 * request per page of uploads instead of one per
 * upload. Whatever it shows as clearly older than
 * the filter goes into this check's temporary
 * archive, which yt-dlp consults before fetching
 * anything. The rest, including whatever the
 * listing could not date, still gets the exact
 * --dateafter check.
 *
 * Resolves how many uploads the listing found, 0
 * when it was not made or came back empty.
 ************************************************/
async function skipUploadsBeforeDateFilter(sub, base_path, discovery_args, on_spawn = null, now = Date.now()) {
    const lower_bound = getSubscriptionDiscoveryDateLowerBound(discovery_args, now);
    if (lower_bound === null) return 0;
    if (downloader_api.getPreferredDownloaderFork({}) !== 'yt-dlp') return 0;
    // An archived entry is where --break-on-existing stops, and a playlist that runs oldest
    // first would then stop at its first old upload, before reaching any new one.
    if (discovery_args.includes('--break-on-existing')) return 0;
    // Only this check's own archive may be added to. Entries added to the user's archive
    // would be recorded as downloaded for good.
    const archive_path = getSubscriptionTemporaryArchivePath(sub, base_path);
    const effective_archive_path = getLastArgValue(discovery_args, '--download-archive');
    if (effective_archive_path !== null && !isSamePath(effective_archive_path, archive_path)) return 0;

    const listing_url = getSubscriptionDatedListingURL(sub);
    const listing_args = await generateArgsForSubscriptionDatedListing(sub);
    const {child_process, callback} = await youtubedl_api.runYoutubeDL(listing_url, listing_args, null, 'yt-dlp');
    if (on_spawn) await on_spawn(child_process);
    const {parsed_output, err} = await callback;
    if (!Array.isArray(parsed_output)) {
        logger.warn(`Subscription: could not list the uploads of ${sub.name} by date, so each one is fetched to check its date: ${describeSubscriptionInfoError(err)}`);
        return 0;
    }

    const older_lines = getListingEntriesDatedBefore(parsed_output, getSubscriptionListingDateThreshold(lower_bound, now));
    // Uploads the title filters turn away would otherwise be fetched one by one on every check.
    const unwanted_lines = getListingEntriesFailingTitleFilters(parsed_output, sub);
    const archive_lines = [...new Set([...older_lines, ...unwanted_lines])];
    if (archive_lines.length === 0) return parsed_output.length;

    await addToSubscriptionCheckArchive(archive_path, archive_lines);
    if (effective_archive_path === null) discovery_args.push('--download-archive', archive_path);
    if (older_lines.length > 0) {
        logger.verbose(`Subscription: skipping ${older_lines.length} uploads of ${sub.name} that predate its date filter.`);
    }
    if (unwanted_lines.length > 0) {
        logger.verbose(`Subscription: skipping ${unwanted_lines.length} uploads of ${sub.name} whose titles its title filters turn away.`);
    }
    return parsed_output.length;
}

function hasAnyArg(args = [], flags = []) {
    if (!Array.isArray(args)) return false;
    return args.some(arg => typeof arg === 'string' && flags.some(flag => arg === flag
        || arg.startsWith(`${flag}=`)
        // A short option can have its value joined on, as -I1:10.
        || (!flag.startsWith('--') && arg.startsWith(flag))));
}

/*************************************************
 * The list a check with a date filter can go
 * through newest first and stop partway, as {url,
 * dated}, or null. yt-dlp goes through the channel
 * itself as one tab after another, and a stop in
 * the first would end the rest before they began,
 * so the channel is gone through as its uploads
 * playlist instead: the same uploads, as yt-dlp
 * itself points out, in one list. A Shorts tab is
 * not dated, so it is stopped by count instead.
 ************************************************/
function getSubscriptionNewestFirstListing(sub) {
    if (sub.isPlaylist || typeof sub.channel_id !== 'string' || !/^UC[\w-]{22}$/.test(sub.channel_id)) return null;
    let url;
    try {
        url = new URL(sub.url);
    } catch {
        return null;
    }
    if (!/^https?:$/.test(url.protocol) || !SUBSCRIPTION_CHANNEL_HOSTS.has(url.hostname.toLowerCase())) return null;
    if ([...url.searchParams.keys()].some(key => !SUBSCRIPTION_CHANNEL_SHARE_PARAMS.has(key))) return null;
    const match = url.pathname.match(SUBSCRIPTION_CHANNEL_PATH_PATTERN);
    if (!match) return null;
    if (!match[1]) return {url: getSubscriptionDatedListingURL(sub), dated: true};
    return {url: sub.url, dated: match[1] !== 'shorts'};
}
exports.getSubscriptionNewestFirstListing = getSubscriptionNewestFirstListing;

// The first upload whose listing date falls before the threshold is where a check stops. One
// the listing could not date goes on to the exact check.
function getSubscriptionDateFilterBreakFilter(threshold_ms) {
    return `timestamp>=?${Math.floor(threshold_ms / 1000)}`;
}

// What a listing printed, one JSON object to a line, and how it ended. runYoutubeDL keeps no
// output from a run that exits with an error, and one stopped by a filter exits with 101.
async function listSubscriptionUploads(url, args, on_spawn = null) {
    const entries = [];
    const {child_process, callback} = await youtubedl_api.runYoutubeDLLineStream(url, args, {
        onStdoutLine: line => {
            const {output_json} = parseSubscriptionRefreshOutputLine(line);
            if (output_json) entries.push(output_json);
        }
    }, 'yt-dlp');
    if (on_spawn) await on_spawn(child_process);
    const {err} = await callback;
    return {entries, err};
}

/*************************************************
 * Uploads are listed newest first, so everything a
 * date filter lets through is at the top. Going on
 * past it reads the channel's whole history to keep
 * none of it, and both the dated listing above and
 * the check after it did: on a channel of thousands
 * of uploads, hundreds of page requests and minutes
 * to find one new video, however up to date the
 * subscription already was.
 *
 * Here both stop at the first upload dated clearly
 * before the filter. The listing then only has to
 * say which uploads are inside it, and the check's
 * archive is cut down to those: yt-dlp skips an
 * archived upload before it looks at any filter,
 * so an older one left in would carry the check
 * on past the point where it should stop.
 *
 * A Shorts tab has no dates to stop at. Its Shorts
 * are a newest-first part of the uploads, though,
 * so those inside the filter are among the first
 * as many as the listing found. The check goes
 * through no more than those, a few more for any
 * posted meanwhile, and those of them the listing
 * did not find inside the filter are older, so
 * they go into its archive. One posted since the
 * listing is taken for an older one, this once,
 * and found by the next check.
 *
 * Resolves {url, args} for the check, or null when
 * the subscription is not one this suits, or its
 * uploads could not be listed. The check then goes
 * on as before.
 ************************************************/
async function stopSubscriptionCheckAtDateFilter(sub, base_path, discovery_args, on_spawn = null, now = Date.now()) {
    const lower_bound = getSubscriptionDiscoveryDateLowerBound(discovery_args, now);
    if (lower_bound === null) return null;
    if (downloader_api.getPreferredDownloaderFork({}) !== 'yt-dlp') return null;
    const check_listing = getSubscriptionNewestFirstListing(sub);
    if (!check_listing || hasAnyArg(discovery_args, SUBSCRIPTION_CHECK_EXTENT_ARGS)) return null;
    // Only this check's own archive may be changed. The user's is theirs to keep whole.
    const archive_path = getSubscriptionTemporaryArchivePath(sub, base_path);
    const effective_archive_path = getLastArgValue(discovery_args, '--download-archive');
    if (effective_archive_path !== null && !isSamePath(effective_archive_path, archive_path)) return null;

    // Every upload inside the filter, whatever the user's own filters would keep: which of
    // them the check goes through is decided by whether they are listed here.
    const listing_args = [...await generateArgsForSubscriptionDatedListing(sub), '--no-match-filters'];
    const stop_args = ['--lazy-playlist', '--break-match-filters', getSubscriptionDateFilterBreakFilter(getSubscriptionListingDateThreshold(lower_bound, now))];
    const {entries, err} = await listSubscriptionUploads(getSubscriptionDatedListingURL(sub), [...listing_args, ...stop_args], on_spawn);
    if (err && err.code !== YTDLP_BREAK_EXIT_CODE) {
        logger.warn(`Subscription: could not list the recent uploads of ${sub.name}: ${describeSubscriptionInfoError(err)}`);
        return null;
    }
    const inside_keys = new Set(entries.map(entry => getArchiveKey(entry.ie_key || entry.extractor_key, entry.id)).filter(Boolean));

    if (!check_listing.dated) {
        const window_args = ['--playlist-items', `1:${entries.length + SUBSCRIPTION_SHORTS_WINDOW_SLACK}`];
        const shorts = await listSubscriptionUploads(check_listing.url, [...listing_args, ...window_args], on_spawn);
        if (shorts.err) {
            logger.warn(`Subscription: could not list the recent Shorts of ${sub.name}: ${describeSubscriptionInfoError(shorts.err)}`);
            return null;
        }
        const older_lines = shorts.entries
            .filter(entry => !inside_keys.has(getArchiveKey(entry.ie_key || entry.extractor_key, entry.id)))
            .map(getListingEntryArchiveLine)
            .filter(Boolean);
        const unwanted_lines = getListingEntriesFailingTitleFilters(shorts.entries, sub);
        const skipped_lines = [...new Set([...older_lines, ...unwanted_lines])];
        const check_args = [...discovery_args, ...window_args];
        if (skipped_lines.length > 0) {
            await addToSubscriptionCheckArchive(archive_path, skipped_lines);
            if (effective_archive_path === null) check_args.push('--download-archive', archive_path);
        }
        logger.verbose(`Subscription: ${sub.name} has ${entries.length} uploads inside its date filter, so its check goes through the first ${shorts.entries.length} Shorts and skips ${older_lines.length} older ones.`);
        if (unwanted_lines.length > 0) {
            logger.verbose(`Subscription: skipping ${unwanted_lines.length} Shorts of ${sub.name} whose titles its title filters turn away.`);
        }
        return {url: check_listing.url, args: check_args};
    }

    // Uploads inside the filter whose titles the title filters turn away join the archive too,
    // so they are not fetched one by one on every check. Being inside, none of them is where the
    // check would stop.
    const unwanted_lines = getListingEntriesFailingTitleFilters(entries, sub);
    const check_args = [...discovery_args, ...stop_args];
    if (effective_archive_path !== null || unwanted_lines.length > 0) {
        const kept_lines = effective_archive_path === null ? [] : (await fs.readFile(archive_path, 'utf8')).split('\n').filter(line => {
            const [extractor, id] = line.trim().split(/\s+/);
            return inside_keys.has(getArchiveKey(extractor, id));
        });
        await fs.ensureDir(path.dirname(archive_path));
        await fs.writeFile(archive_path, [...new Set([...kept_lines, ...unwanted_lines])].join('\n'));
        if (effective_archive_path === null) check_args.push('--download-archive', archive_path);
    }
    logger.verbose(`Subscription: ${sub.name} has ${entries.length} uploads inside its date filter, and its check stops at the first one before it.`);
    if (unwanted_lines.length > 0) {
        logger.verbose(`Subscription: skipping ${unwanted_lines.length} uploads of ${sub.name} whose titles its title filters turn away.`);
    }

    return {
        url: check_listing.url,
        // The check dates its own listing for the stop, as the listing above did.
        args: appendExtractorArg(check_args, 'youtubetab', 'approximate_date')
    };
}

function getSubscriptionChannelPlaylistsURL(sub) {
    if (sub.isPlaylist || typeof sub.channel_id !== 'string' || !/^UC[\w-]{22}$/.test(sub.channel_id)) return null;
    return `https://www.youtube.com/channel/${sub.channel_id}/playlists`;
}

async function generateArgsForSubscriptionChannelPlaylistListing(sub, downloader_fork) {
    let args = [];
    args = applyCustomArgs(args, config_api.getConfigItem('ytdl_custom_args'));
    args = applySubscriptionArgs(args, sub);
    // Downloaded or not, every video is listed, so each playlist is kept whole and in order.
    args.push('--flat-playlist', '--no-download-archive');
    args = downloader_api.appendYtDlpImpersonationArgs(args, downloader_fork);
    return await appendSubscriptionCookieArgs(args);
}

/*************************************************
 * The playlists on a channel, each with the ids of
 * its videos in order. One run lists the channel's
 * playlists and one more goes through all of them,
 * so a channel with many playlists still costs two
 * runs rather than one each. The second streams,
 * so one private or deleted playlist costs only
 * itself.
 *
 * Resolves {playlists, entries}: the playlists as a
 * subscription keeps them, and each video's listing
 * entry, to be queued like any the check found.
 * null when there is no channel id to ask with.
 ************************************************/
async function listSubscriptionChannelPlaylists(sub, on_spawn = null) {
    const playlists_url = getSubscriptionChannelPlaylistsURL(sub);
    if (!playlists_url) return null;
    const downloader_fork = downloader_api.getPreferredDownloaderFork({});
    const listing_args = await generateArgsForSubscriptionChannelPlaylistListing(sub, downloader_fork);

    const tab_run = await youtubedl_api.runYoutubeDL(playlists_url, [...listing_args, '--dump-single-json'], null, downloader_fork);
    if (on_spawn) await on_spawn(tab_run.child_process);
    const {parsed_output, err} = await tab_run.callback;
    const tab_info = Array.isArray(parsed_output)
        ? parsed_output.find(output_json => !!output_json && Array.isArray(output_json.entries))
        : null;
    if (!tab_info) throw new Error(describeSubscriptionInfoError(err));

    const playlists = [];
    for (const entry of tab_info.entries) {
        const id = normalizeNullableString(entry && entry.id);
        if (!id || playlists.some(playlist => playlist.id === id)) continue;
        playlists.push({
            id: id,
            title: normalizeNullableString(entry.title) || id,
            url: normalizeNullableString(entry.url) || `https://www.youtube.com/playlist?list=${encodeURIComponent(id)}`,
            video_ids: []
        });
    }
    if (playlists.length === 0) return {playlists: [], entries: []};

    const entries = [];
    const collectEntry = line => {
        const {output_json} = parseSubscriptionRefreshOutputLine(line);
        const video_id = normalizeNullableString(output_json && output_json.id);
        const playlist = video_id ? playlists.find(candidate => candidate.id === output_json.playlist_id) : null;
        if (!playlist) return;
        if (!playlist.video_ids.includes(video_id)) playlist.video_ids.push(video_id);
        entries.push(output_json);
    };
    const entries_run = await youtubedl_api.runYoutubeDLLineStream(playlists.map(playlist => playlist.url), [...listing_args, '--dump-json'], {
        onStdoutLine: collectEntry
    }, downloader_fork);
    if (on_spawn) await on_spawn(entries_run.child_process);
    const entries_result = await entries_run.callback;
    if (entries_result.err) {
        logger.warn(`Subscription: some playlists of ${sub.name} could not be listed: ${describeSubscriptionInfoError(entries_result.err)}`);
    }

    return {
        playlists: playlists.map(({id, title, video_ids}) => ({id, title, video_ids})),
        entries: entries
    };
}
exports.listSubscriptionChannelPlaylists = listSubscriptionChannelPlaylists;

// The channel's playlists are kept on the subscription, their videos go through the check with
// its uploads, and those already downloaded are put in their playlists here straight away. The
// rest join theirs as each download finishes.
async function retrieveSubscriptionChannelPlaylists(sub, stream_processor, on_spawn = null) {
    const listing = await listSubscriptionChannelPlaylists(sub, on_spawn);
    if (!listing) {
        logger.verbose(`Subscription: ${sub.name} has no channel id yet, so its playlists are left for a later check.`);
        return;
    }

    await updateSubscriptionProperty(sub, {channel_playlists: listing.playlists});
    for (const entry of listing.entries) stream_processor.ingestOutput(entry);
    await files_api.syncSubscriptionPlaylist(sub.id, sub.user_uid);
    logger.verbose(`Subscription: found ${listing.playlists.length} playlists on ${sub.name}.`);
}

async function createSubscriptionDownloadContext(sub) {
    const [existing_sub_files, pending_sub_downloads, archive_items] = await Promise.all([
        db_api.getRecords('files', {sub_id: sub.id}),
        db_api.getRecords('download_queue', {sub_id: sub.id, error: null, finished: false}),
        db_api.getRecords('archives', getSubscriptionArchiveFilter(sub))
    ]);
    const archived_output_keys = new Set(
        archive_items
            .map(archive_item => getArchiveKey(archive_item.extractor, archive_item.id))
            .filter(Boolean)
    );
    const active_pending_sub_downloads = [];

    for (const pending_download of pending_sub_downloads) {
        const pending_archive_key = getSubscriptionDownloadArchiveKey(pending_download, pending_download.type || sub.type);
        if (pending_archive_key && archived_output_keys.has(pending_archive_key)) {
            if (pending_download.running) {
                await downloader_api.cancelDownload(pending_download.uid).catch(error => {
                    logger.warn(`Failed to cancel archived pending subscription download '${pending_download.uid}' before cleanup.`);
                    logger.warn(error);
                });
            }
            await db_api.removeRecord('download_queue', {uid: pending_download.uid});
            logger.info(`Removed archived pending subscription download ${pending_archive_key} from subscription ${sub.id}.`);
            continue;
        }

        active_pending_sub_downloads.push(pending_download);
    }

    return {
        urls_with_existing_files: new Set(existing_sub_files.map(file => file.url)),
        paths_with_existing_files: new Set(existing_sub_files.map(file => file.path)),
        source_keys_with_existing_files: new Set(existing_sub_files.map(file => getSubscriptionFileArchiveKey(file, sub.type)).filter(Boolean)),
        urls_with_pending_downloads: new Set(active_pending_sub_downloads.map(download => download.url)),
        source_keys_with_pending_downloads: new Set(active_pending_sub_downloads.map(download => getSubscriptionDownloadArchiveKey(download, download.type || sub.type)).filter(Boolean)),
        archived_output_keys: archived_output_keys
    };
}

async function getFilesToDownload(sub, output_jsons, download_context = null, discovery_filter_context = null, skip_context = null) {
    const files_to_download = [];
    const effective_download_context = download_context || await createSubscriptionDownloadContext(sub);
    const {
        urls_with_existing_files = new Set(),
        paths_with_existing_files = new Set(),
        source_keys_with_existing_files = new Set(),
        urls_with_pending_downloads = new Set(),
        source_keys_with_pending_downloads = new Set(),
        archived_output_keys = new Set()
    } = effective_download_context;

    for (let i = 0; i < output_jsons.length; i++) {
        const output_json = output_jsons[i];
        if (!output_json || !output_json['webpage_url']) continue;

        if (await shouldSkipSubscriptionOutput(output_json, sub, discovery_filter_context, skip_context)) continue;

        const output_url = output_json['webpage_url'];
        const output_path = output_json['_filename'];
        const output_archive_key = getSubscriptionOutputArchiveKey(output_json, sub.type);

        if (output_archive_key && archived_output_keys.has(output_archive_key)) continue;

        const file_missing = !urls_with_existing_files.has(output_url)
            && !urls_with_pending_downloads.has(output_url)
            && (!output_archive_key || !source_keys_with_existing_files.has(output_archive_key))
            && (!output_archive_key || !source_keys_with_pending_downloads.has(output_archive_key));
        if (!file_missing) continue;

        if (output_path && paths_with_existing_files.has(output_path)) {
            // or maybe just overwrite???
            logger.info(`Skipping adding file ${output_path} for subscription ${sub.name} as a file with that path already exists.`)
            continue;
        }

        files_to_download.push(output_json);
        urls_with_pending_downloads.add(output_url);
        if (output_archive_key) source_keys_with_pending_downloads.add(output_archive_key);
    }
    return files_to_download;
}

exports.cancelCheckSubscription = async (sub_id, user_uid = null) => {
    const sub = await exports.getSubscription(sub_id, user_uid);
    if (!sub) {
        logger.error('Failed to cancel subscription check, subscription not found.');
        return false;
    }
    // One still in line has done nothing yet, so taking it out leaves no trace of it.
    const was_waiting = takeSubscriptionCheckOutOfLine(sub.id);
    if (!sub['downloading'] && !sub['child_process']) {
        if (was_waiting) return true;
        logger.error('Failed to cancel subscription check, verify that it is still running!');
        return false;
    }

    // Marked cancelled before anything is killed. Killing waits on the check's yt-dlp and on any
    // download of the subscription, and a listing that exited in the meantime used to go on to
    // queue everything it had found, after Stop, under a status saying it was cancelled.
    const refresh_tracker = active_subscription_refresh_trackers.get(sub_id);
    if (refresh_tracker) {
        await finalizeSubscriptionRefreshAsCancelled(sub_id, refresh_tracker);
    } else if (!was_waiting) {
        const refresh_status = normalizeSubscriptionRefreshStatus(sub['refresh_status']);
        if (refresh_status.active || refresh_status.phase === SUBSCRIPTION_REFRESH_PHASES.COLLECTING || refresh_status.phase === SUBSCRIPTION_REFRESH_PHASES.QUEUEING) {
            await persistSubscriptionRefreshStatus(sub_id, {
                ...refresh_status,
                active: false,
                phase: SUBSCRIPTION_REFRESH_PHASES.CANCELLED,
                completed_at: Date.now(),
                error: null
            });
        }
    }

    // if check is ongoing
    if (sub['child_process']) {
        const child_process = sub['child_process'];
        // Awaited so the check is really dead before the record below says it has stopped.
        await youtubedl_api.killYoutubeDLProcess(child_process);
    }

    // cancel activate video downloads
    await killSubDownloads(sub_id);
    // Unless a new check has started meanwhile, which keeps its own.
    if (!active_subscription_refresh_trackers.has(sub_id)) {
        await updateSubscriptionProperty(sub, {downloading: false, child_process: null}, user_uid);
    }

    return true;
}

async function killSubDownloads(sub_id, remove_downloads = false) {
    const sub_downloads = await db_api.getRecords('download_queue', {sub_id: sub_id});
    for (const sub_download of sub_downloads) {
        if (sub_download['running'])
            await downloader_api.cancelDownload(sub_download['uid']);
        if (remove_downloads)
            await db_api.removeRecord('download_queue', {uid: sub_download['uid']});
    }
}

exports.getSubscriptions = async (user_uid = null) => {
    // TODO: fix issue where the downloading property may not match getSubscription()
    if (!config_api.getConfigItem('ytdl_multi_user_mode')) {
        return await db_api.getRecords('subscriptions');
    }
    return await db_api.getRecords('subscriptions', {user_uid: user_uid});
}

// The newest downloaded file that has a thumbnail, which the subscription is shown with.
exports.getSubscriptionThumbnailFileUid = async (sub_id) => {
    const newest_with_thumbnail = await db_api.getRecords('files', {sub_id: sub_id, thumbnailPath: {$ne: null}}, false, {by: 'registered', order: -1}, [0, 1], ['uid']);
    return newest_with_thumbnail[0]?.uid ?? null;
}

// The subscriptions with what their cards show beyond the stored record: how many files each
// has, its cover, and its downloads still waiting or running, which is what tells a finished
// refresh from one whose videos are still on the way.
exports.getSubscriptionSummaries = async (user_uid = null) => {
    const subscriptions = await exports.getSubscriptions(user_uid);
    return await Promise.all(subscriptions.map(async sub => {
        const [file_count, thumbnail_file_uid, pending_download_count, running_download_count] = await Promise.all([
            db_api.getRecords('files', {sub_id: sub.id}, true),
            exports.getSubscriptionThumbnailFileUid(sub.id),
            db_api.getRecords('download_queue', {sub_id: sub.id, finished: false}, true),
            db_api.getRecords('download_queue', {sub_id: sub.id, running: true, finished: false}, true)
        ]);
        const summary = _.omit(sub, ['_id', 'child_process', 'videos', 'channel_playlists']);
        summary.downloading = !!sub.downloading || running_download_count > 0;
        summary.file_count = file_count;
        summary.thumbnail_file_uid = thumbnail_file_uid;
        summary.refresh_status = {
            ...withWaitingSubscriptionCheck(sub.id, normalizeSubscriptionRefreshStatus(sub.refresh_status)),
            pending_download_count: pending_download_count,
            running_download_count: running_download_count
        };
        return summary;
    }));
}

exports.getAllSubscriptions = async () => {
    const all_subs = await db_api.getRecords('subscriptions');
    const multiUserMode = config_api.getConfigItem('ytdl_multi_user_mode');
    if (!multiUserMode) return all_subs;
    return all_subs.filter(sub => !!(sub.user_uid));
}

exports.getSubscription = async (subID, user_uid = null) => {
    // stringify and parse because we may override the 'downloading' property
    const filter_obj = {id: subID};
    if (shouldRestrictToUser(user_uid)) filter_obj['user_uid'] = user_uid;
    const raw_sub = await db_api.getRecord('subscriptions', filter_obj);
    if (!raw_sub) return null;
    // Every video id in every playlist of the channel, which no page needs to be sent.
    const sub = JSON.parse(JSON.stringify(_.omit(raw_sub, ['channel_playlists'])));
    const removed_archived_pending_count = await removeArchivedPendingSubscriptionDownloads(sub);
    // now with the download_queue, we may need to override 'downloading'
    const [
        current_downloads,
        pending_download_count,
        running_download_count,
        skipped_downloads
    ] = await Promise.all([
        db_api.getRecords('download_queue', {running: true, sub_id: subID}, true),
        db_api.getRecords('download_queue', {sub_id: subID, finished: false}, true),
        db_api.getRecords('download_queue', {sub_id: subID, running: true, finished: false}, true),
        db_api.getRecords(
            'download_queue',
            {sub_id: subID, finished: true, error: {$ne: null}},
            false,
            null,
            null,
            SUBSCRIPTION_SKIPPED_DOWNLOAD_PROJECTION_FIELDS
        )
    ]);
    if (!sub['downloading']) sub['downloading'] = current_downloads > 0;

    const original_refresh_status = normalizeSubscriptionRefreshStatus(sub['refresh_status']);
    const skipped_download_count = countSkippedSubscriptionDownloads(skipped_downloads, original_refresh_status.started_at);
    let refresh_status = normalizeSubscriptionRefreshStatus(original_refresh_status);
    if (!sub['downloading'] && refresh_status.active) {
        refresh_status = buildInterruptedSubscriptionRefreshStatus(refresh_status);
    }
    refresh_status = adjustRefreshStatusAfterPendingCleanup(refresh_status, removed_archived_pending_count, pending_download_count, running_download_count, skipped_download_count);

    if (refresh_status.phase === SUBSCRIPTION_REFRESH_PHASES.IDLE && pending_download_count > 0) {
        refresh_status = normalizeSubscriptionRefreshStatus({
            ...refresh_status,
            phase: SUBSCRIPTION_REFRESH_PHASES.QUEUED,
            queued_count: refresh_status.queued_count || pending_download_count
        });
    }
    await persistSubscriptionRefreshStatusIfChanged(subID, original_refresh_status, refresh_status);

    sub['refresh_status'] = {
        ...withWaitingSubscriptionCheck(sub.id, refresh_status),
        pending_download_count: pending_download_count,
        running_download_count: running_download_count
    };
    return sub;
}

exports.getSubscriptionByName = async (subName, user_uid = null) => {
    if (!config_api.getConfigItem('ytdl_multi_user_mode')) {
        return await db_api.getRecord('subscriptions', {name: subName});
    }
    return await db_api.getRecord('subscriptions', {name: subName, user_uid: user_uid});
}

function normalizePath(file_path = '') {
    return path.resolve(file_path);
}

function isSamePath(first_path = '', second_path = '') {
    return normalizePath(first_path) === normalizePath(second_path);
}

function isPathInsideOrSame(candidate_path = '', parent_path = '') {
    const normalized_candidate_path = normalizePath(candidate_path);
    const normalized_parent_path = normalizePath(parent_path);
    if (normalized_candidate_path === normalized_parent_path) return true;
    const relative_path = path.relative(normalized_parent_path, normalized_candidate_path);
    return !!relative_path && !relative_path.startsWith('..') && !path.isAbsolute(relative_path);
}

function getDestinationPathForSubscriptionMove(source_path, old_base_path, new_base_path) {
    if (isPathInsideOrSame(new_base_path, old_base_path) && isPathInsideOrSame(source_path, new_base_path)) {
        return source_path;
    }

    if (!isPathInsideOrSame(source_path, old_base_path)) return null;

    const relative_path = path.relative(path.resolve(old_base_path), path.resolve(source_path));
    return path.join(new_base_path, relative_path);
}

async function getExistingSubscriptionMediaPath(file_obj = null, type = 'video') {
    if (!file_obj || !file_obj.path) return null;

    const candidate_paths = [
        file_obj.path,
        utils.getTrueFileName(file_obj.path, type)
    ].filter((candidate_path, index, all_paths) => candidate_path && all_paths.indexOf(candidate_path) === index);

    for (const candidate_path of candidate_paths) {
        if (await fs.pathExists(candidate_path)) return candidate_path;
    }

    return null;
}

async function getSubscriptionSubtitleSidecarPaths(media_path) {
    const subtitle_sidecar_paths = [];
    const media_directory = path.dirname(media_path);
    const media_basename = path.basename(utils.removeFileExtension(media_path)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const subtitle_regex = new RegExp(`^${media_basename}\\.player-subtitles(?:\\.\\d+)?\\.vtt$`);

    let directory_entries;
    try {
        directory_entries = await fs.readdir(media_directory);
    } catch {
        return subtitle_sidecar_paths;
    }

    for (const directory_entry of directory_entries) {
        if (subtitle_regex.test(directory_entry)) {
            subtitle_sidecar_paths.push(path.join(media_directory, directory_entry));
        }
    }

    return subtitle_sidecar_paths;
}

async function getExistingSubscriptionSidecarPaths(media_path, type = 'video') {
    const file_path_no_extension = utils.removeFileExtension(media_path);
    const expected_extension = type === 'audio' ? '.mp3' : '.mp4';
    const actual_extension = path.extname(media_path);
    const sidecar_candidates = [
        `${media_path}.info.json`,
        `${file_path_no_extension}.info.json`,
        `${file_path_no_extension}${expected_extension}.info.json`,
        `${file_path_no_extension}.webp`,
        `${file_path_no_extension}.jpg`,
        `${file_path_no_extension}.png`,
        `${file_path_no_extension}.nfo`,
        ...await getSubscriptionSubtitleSidecarPaths(media_path)
    ];

    if (actual_extension && actual_extension !== expected_extension) {
        sidecar_candidates.push(`${file_path_no_extension}${actual_extension}.info.json`);
    }

    const existing_sidecar_paths = [];
    for (const sidecar_candidate of [...new Set(sidecar_candidates)]) {
        if (await fs.pathExists(sidecar_candidate)) existing_sidecar_paths.push(sidecar_candidate);
    }

    return existing_sidecar_paths;
}

function addSubscriptionMovePlanEntry(move_plan, source_path, destination_path) {
    if (!source_path || !destination_path || isSamePath(source_path, destination_path)) return;
    if (move_plan.some(plan_entry => isSamePath(plan_entry.source_path, source_path))) return;

    move_plan.push({
        source_path: source_path,
        destination_path: destination_path
    });
}

async function validateSubscriptionMovePlan(move_plan = [], source_base_path, destination_base_path) {
    const resolved_source_base_path = path.resolve(source_base_path);
    const resolved_destination_base_path = path.resolve(destination_base_path);
    const destination_paths = new Set();
    for (const plan_entry of move_plan) {
        const source_path = path.resolve(plan_entry.source_path);
        const destination_path = path.resolve(plan_entry.destination_path);
        const source_relative_path = path.relative(resolved_source_base_path, source_path);
        const destination_relative_path = path.relative(resolved_destination_base_path, destination_path);

        if (source_relative_path === '..' || source_relative_path.startsWith('..' + path.sep)) {
            logger.error(`Failed to move subscription files. Source is outside the old subscription folder: '${source_path}'.`);
            return false;
        }

        if (path.isAbsolute(source_relative_path)) {
            logger.error(`Failed to move subscription files. Source resolved to an absolute relative path: '${source_path}'.`);
            return false;
        }

        if (destination_relative_path === '..' || destination_relative_path.startsWith('..' + path.sep)) {
            logger.error(`Failed to move subscription files. Destination is outside the new subscription folder: '${destination_path}'.`);
            return false;
        }

        if (path.isAbsolute(destination_relative_path)) {
            logger.error(`Failed to move subscription files. Destination resolved to an absolute relative path: '${destination_path}'.`);
            return false;
        }

        const normalized_destination_path = normalizePath(destination_path);
        if (destination_paths.has(normalized_destination_path)) {
            logger.error(`Failed to move subscription files. Multiple files would move to '${destination_path}'.`);
            return false;
        }
        destination_paths.add(normalized_destination_path);

        if (await fs.pathExists(destination_path)) {
            logger.error(`Failed to move subscription files. Destination already exists: '${destination_path}'.`);
            return false;
        }
    }

    return true;
}

async function applySubscriptionMovePlan(move_plan = [], source_base_path, destination_base_path) {
    const resolved_source_base_path = path.resolve(source_base_path);
    const resolved_destination_base_path = path.resolve(destination_base_path);

    for (const plan_entry of move_plan) {
        const source_path = path.resolve(plan_entry.source_path);
        const destination_path = path.resolve(plan_entry.destination_path);
        const source_relative_path = path.relative(resolved_source_base_path, source_path);
        const destination_relative_path = path.relative(resolved_destination_base_path, destination_path);

        if (source_relative_path === '..' || source_relative_path.startsWith('..' + path.sep)) {
            throw new Error('Subscription file move source path failed validation.');
        }

        if (path.isAbsolute(source_relative_path)) {
            throw new Error('Subscription file move source path failed validation.');
        }

        if (destination_relative_path === '..' || destination_relative_path.startsWith('..' + path.sep)) {
            throw new Error('Subscription file move destination path failed validation.');
        }

        if (path.isAbsolute(destination_relative_path)) {
            throw new Error('Subscription file move path failed validation.');
        }

        await fs.ensureDir(path.dirname(destination_path));
        await fs.move(source_path, destination_path, {overwrite: false});
    }
}

async function cleanupEmptyDirectory(directory_path, stop_path) {
    let current_path = path.resolve(directory_path);
    const resolved_stop_path = path.resolve(stop_path);

    while (current_path !== resolved_stop_path && isPathInsideOrSame(current_path, resolved_stop_path)) {
        let directory_entries;
        try {
            directory_entries = await fs.readdir(current_path);
        } catch {
            return;
        }

        if (directory_entries.length > 0) return;
        await fs.remove(current_path);
        current_path = path.dirname(current_path);
    }
}

async function moveSubscriptionFilesForUpdatedPath(current_sub, updated_sub, user_uid = null) {
    const old_base_path = getSubscriptionsBasePathForSub(current_sub, user_uid);
    const new_base_path = getSubscriptionsBasePathForSub(updated_sub, user_uid);
    const old_subscription_type_path = utils.getSubscriptionTypePath(current_sub, old_base_path);
    const new_subscription_type_path = utils.getSubscriptionTypePath(updated_sub, new_base_path);
    const old_download_path = getAppendedBasePath(current_sub, old_base_path);
    const new_download_path = getAppendedBasePath(updated_sub, new_base_path);
    if (isSamePath(old_download_path, new_download_path)) return true;

    const sub_files_filter = {sub_id: current_sub.id};
    if (shouldRestrictToUser(user_uid)) sub_files_filter['user_uid'] = user_uid;
    const sub_files = await db_api.getRecords('files', sub_files_filter);
    const move_plan = [];
    const file_path_updates = {};

    for (const sub_file of sub_files) {
        const file_type = sub_file.isAudio || updated_sub.type === 'audio' ? 'audio' : 'video';
        const media_source_path = await getExistingSubscriptionMediaPath(sub_file, file_type);
        if (!media_source_path) continue;
        if (!isPathInsideOrSame(media_source_path, old_download_path)) {
            logger.warn(`Skipping move for subscription file '${sub_file.uid}' because its path is outside the old subscription folder.`);
            continue;
        }

        const media_destination_path = getDestinationPathForSubscriptionMove(media_source_path, old_download_path, new_download_path);
        addSubscriptionMovePlanEntry(move_plan, media_source_path, media_destination_path);

        if (!isSamePath(media_source_path, media_destination_path)) {
            file_path_updates[sub_file.uid] = {path: media_destination_path};
        }

        const sidecar_paths = await getExistingSubscriptionSidecarPaths(media_source_path, file_type);
        for (const sidecar_path of sidecar_paths) {
            addSubscriptionMovePlanEntry(
                move_plan,
                sidecar_path,
                getDestinationPathForSubscriptionMove(sidecar_path, old_download_path, new_download_path)
            );
        }
    }

    if (!(await validateSubscriptionMovePlan(move_plan, old_subscription_type_path, new_subscription_type_path))) return false;

    try {
        await applySubscriptionMovePlan(move_plan, old_subscription_type_path, new_subscription_type_path);
    } catch (e) {
        logger.error(`Failed to move files for subscription '${current_sub.name}'.`);
        logger.error(e);
        return false;
    }

    await db_api.bulkUpdateRecordsByKey('files', 'uid', file_path_updates);
    return true;
}

async function cleanupSubscriptionPathChange(current_sub, updated_sub, user_uid = null) {
    const old_base_path = getSubscriptionsBasePathForSub(current_sub, user_uid);
    const new_base_path = getSubscriptionsBasePathForSub(updated_sub, user_uid);
    const old_download_path = getAppendedBasePath(current_sub, old_base_path);
    const new_download_path = getAppendedBasePath(updated_sub, new_base_path);
    const old_metadata_path = getSubscriptionMetadataBasePath(current_sub, old_base_path);
    const new_metadata_path = getSubscriptionMetadataBasePath(updated_sub, new_base_path);
    const old_subscription_type_path = utils.getSubscriptionTypePath(current_sub, old_base_path);

    if (!isSamePath(old_metadata_path, new_metadata_path)) {
        await fs.remove(path.join(old_metadata_path, CONSTS.SUBSCRIPTION_BACKUP_PATH));
        await cleanupEmptyDirectory(old_metadata_path, old_subscription_type_path);
    }

    if (!isSamePath(old_download_path, new_download_path)) {
        await cleanupEmptyDirectory(old_download_path, old_subscription_type_path);
    }
}

exports.updateSubscription = async (sub_update, user_uid = null) => {
    if (!sub_update || !sub_update.id) return false;
    const filter_obj = {id: sub_update.id};
    if (shouldRestrictToUser(user_uid)) filter_obj['user_uid'] = user_uid;
    const stored_sub = await db_api.getRecord('subscriptions', filter_obj);
    if (!stored_sub) return false;
    const current_sub = JSON.parse(JSON.stringify(stored_sub));

    // The update is laid over the stored record, so it can name only the settings it changes,
    // and a copy fetched before a check started cannot overwrite that check's progress.
    const changes = _.omit(sub_update, SUBSCRIPTION_BACKEND_OWNED_FIELDS);
    const sub = _.omit({...current_sub, ...changes}, ['_id']);
    normalizeSubscriptionStorageOptions(sub);
    const updated_fields = _.omit(sub, SUBSCRIPTION_BACKEND_OWNED_FIELDS);

    normalizeSubscriptionStorageOptions(current_sub);
    const moved_files = await moveSubscriptionFilesForUpdatedPath(current_sub, sub, user_uid);
    if (!moved_files) return false;

    const updated = await db_api.updateRecord('subscriptions', filter_obj, updated_fields);
    if (!updated) return false;
    // Paused while it waited for its scheduled turn, it no longer has one.
    if (sub['paused'] && waiting_subscription_checks.some(check => check.sub_id === sub.id && check.scheduled)) {
        takeSubscriptionCheckOutOfLine(sub.id);
    }
    if (sub['auto_create_playlist'] === true || sub['retrieve_channel_playlists'] === true) {
        await files_api.syncSubscriptionPlaylist(sub.id, user_uid);
    }
    exports.writeSubscriptionMetadata(sub);
    await cleanupSubscriptionPathChange(current_sub, sub, user_uid);
    // The playlists are only found by a check, so one starts rather than leave the setting
    // looking like it did nothing until the next.
    if (sub['retrieve_channel_playlists'] === true && current_sub['retrieve_channel_playlists'] !== true && !sub.isPlaylist && !sub.paused) {
        exports.getVideosForSub(sub.id, user_uid);
    }
    return true;
}

exports.updateSubscriptionPropertyMultiple = async (subs, assignment_obj) => {
    subs.forEach(async sub => {
        await updateSubscriptionProperty(sub, assignment_obj);
    });
}

async function updateSubscriptionProperty(sub, assignment_obj) {
    // TODO: combine with updateSubscription
    await db_api.updateRecord('subscriptions', {id: sub.id}, assignment_obj);
    return true;
}

exports.writeSubscriptionMetadata = (sub) => {
    try {
        if (!sub || typeof sub !== 'object') {
            logger.warn('Skipping subscription metadata write for invalid subscription object.');
            return false;
        }

        const subscription_name = typeof sub.name === 'string' ? sub.name.trim() : '';
        if (!subscription_name) {
            logger.warn(`Skipping subscription metadata write for subscription '${sub.id || 'unknown'}' because name is missing.`);
            return false;
        }

        let basePath = getSubscriptionsBasePathForSub(sub);
        if (typeof basePath !== 'string' || basePath.trim() === '') {
            logger.warn(`Skipping subscription metadata write for subscription '${subscription_name}' because the base path is missing.`);
            return false;
        }

        basePath = basePath.trim();
        const metadata_sub = Object.assign({}, sub, {name: subscription_name});
        const appendedBasePath = getSubscriptionMetadataBasePath(metadata_sub, basePath);
        const resolvedBasePath = path.resolve(basePath);
        const resolvedSubscriptionPath = path.resolve(appendedBasePath);
        const relativeSubscriptionPath = path.relative(resolvedBasePath, resolvedSubscriptionPath);
        if (relativeSubscriptionPath.startsWith('..') || path.isAbsolute(relativeSubscriptionPath)) {
            logger.error(`Refusing to write subscription metadata outside subscriptions directory for subscription '${subscription_name}'.`);
            return false;
        }

        const metadata_path = path.resolve(resolvedSubscriptionPath, CONSTS.SUBSCRIPTION_BACKUP_PATH);

        fs.ensureDirSync(resolvedSubscriptionPath);
        fs.writeJSONSync(metadata_path, metadata_sub);
        return true;
    } catch (err) {
        logger.warn(`Skipping subscription metadata write for subscription '${sub && sub.id ? sub.id : 'unknown'}': ${err.message}`);
        return false;
    }
}

// helper functions

function getAppendedBasePath(sub, base_path) {
    return utils.getSubscriptionDownloadPath(sub, base_path);
}
