const fs = require('fs-extra')
const path = require('path')
const { v4: uuid } = require('uuid');

const config_api = require('./config');
const db_api = require('./db');
const archive_api = require('./archive');
const utils = require('./utils')
const transcoding_api = require('./transcoding');
const codecs = require('./codecs');
const share_links = require('./share-links');
const logger = require('./logger');
const PLAYLIST_FILE_DELETE_BATCH_SIZE = 10;
const FILE_LIST_MAX_RANGE_SIZE = 250;
const PLAYER_SUBTITLE_SIDECAR_BASE_SUFFIX = '.player-subtitles';
const MEDIA_EXTENSIONS_BY_TYPE = {
    audio: ['mp3'],
    video: ['mp4']
};
const SIDECAR_SCAN_EXTENSIONS = ['json', 'webp', 'jpg', 'png', 'nfo', 'vtt'];
const MANAGED_SIDECAR_EXTENSIONS = ['.webp', '.jpg', '.png', '.nfo'];
const subscription_playlist_syncs = new Map();

function shouldRestrictToUser(user_uid) {
    return config_api.getConfigItem('ytdl_multi_user_mode') && user_uid !== null && user_uid !== undefined;
}

function escapeRegex(text = '') {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
exports.escapeRegex = escapeRegex;

function normalizeFileListRange(range = null) {
    if (!Array.isArray(range) || range.length !== 2) return null;

    const raw_start = Number(range[0]);
    const raw_end = Number(range[1]);
    const start = Number.isFinite(raw_start) ? Math.max(0, Math.floor(raw_start)) : 0;
    const end = Number.isFinite(raw_end) ? Math.max(start, Math.floor(raw_end)) : start;
    return [start, Math.min(end, start + FILE_LIST_MAX_RANGE_SIZE)];
}
exports.normalizeFileListRange = normalizeFileListRange;

function getExpectedMediaExtension(type = 'video') {
    return type === 'audio' ? '.mp3' : '.mp4';
}

function getMediaExtensions(type = 'video') {
    return MEDIA_EXTENSIONS_BY_TYPE[type] || MEDIA_EXTENSIONS_BY_TYPE.video;
}

function normalizePathForComparison(file_path = '') {
    return path.resolve(file_path);
}

function normalizeMediaBasePath(file_path = '') {
    if (typeof file_path !== 'string' || file_path.trim() === '') return null;
    return normalizePathForComparison(utils.removeFileExtension(file_path));
}

function uniqueNormalizedPaths(paths = []) {
    const seen_paths = new Set();
    return paths.filter(candidate_path => {
        if (!candidate_path) return false;
        const normalized_path = normalizePathForComparison(candidate_path);
        if (seen_paths.has(normalized_path)) return false;
        seen_paths.add(normalized_path);
        return true;
    });
}

function getExistingMediaPath(file_path, type) {
    const candidate_paths = [file_path, utils.getTrueFileName(file_path, type)]
        .filter((candidate_path, index, all_paths) => candidate_path && all_paths.indexOf(candidate_path) === index);

    for (const candidate_path of candidate_paths) {
        if (fs.existsSync(candidate_path)) return candidate_path;
    }

    return file_path;
}

async function getDownloadedMediaPathsByType(basePath, type) {
    const media_paths = [];
    for (const extension of getMediaExtensions(type)) {
        media_paths.push(...await utils.recFindByExt(basePath, extension));
    }

    return uniqueNormalizedPaths(media_paths);
}

async function getFileDirectoriesToCheck(user_uid = null) {
    return await getFileDirectoriesToCheckWithOptions(user_uid);
}

function getLegacySingleUserDirectories() {
    return [
        {
            basePath: config_api.getConfigItem('ytdl_audio_folder_path'),
            type: 'audio',
            legacy_single_user: true
        },
        {
            basePath: config_api.getConfigItem('ytdl_video_folder_path'),
            type: 'video',
            legacy_single_user: true
        }
    ];
}

function isUnassignedDirectory(dir_to_check = null) {
    return !!dir_to_check && (dir_to_check.user_uid === null || dir_to_check.user_uid === undefined);
}

function getDirectoryDeduplicationKey(dir_to_check = {}) {
    return [
        normalizePathForComparison(dir_to_check.basePath || ''),
        dir_to_check.type || ''
    ].join('\u0000');
}

function deduplicateDirectories(dirs_to_check = []) {
    const seen_directories = new Set();
    return dirs_to_check.filter(dir_to_check => {
        if (!dir_to_check || !dir_to_check.basePath || !dir_to_check.type) return false;
        const directory_key = getDirectoryDeduplicationKey(dir_to_check);
        if (seen_directories.has(directory_key)) return false;
        seen_directories.add(directory_key);
        return true;
    });
}

async function getFileDirectoriesToCheckWithOptions(user_uid = null, options = {}) {
    let dirs_to_check = await db_api.getFileDirectoriesAndDBs();
    if (options.include_legacy_single_user_dirs && config_api.getConfigItem('ytdl_multi_user_mode')) {
        dirs_to_check = dirs_to_check.concat(getLegacySingleUserDirectories());
    }

    dirs_to_check = deduplicateDirectories(dirs_to_check);
    if (!shouldRestrictToUser(user_uid)) return dirs_to_check;

    return dirs_to_check.filter(dir_to_check => {
        if (dir_to_check.user_uid === user_uid) return true;
        return options.include_unassigned_dirs && isUnassignedDirectory(dir_to_check);
    });
}

async function getRegisteredFilePathSummary(user_uid = null) {
    const filter_obj = {};
    if (shouldRestrictToUser(user_uid)) filter_obj['user_uid'] = user_uid;

    const all_files = await db_api.getRecords('files', filter_obj);
    const registered_paths = new Set();
    const registered_base_paths = new Set();

    all_files
        .filter(file_obj => file_obj && file_obj.path)
        .forEach(file_obj => {
            registered_paths.add(normalizePathForComparison(file_obj.path));
            const normalized_base_path = normalizeMediaBasePath(file_obj.path);
            if (normalized_base_path) registered_base_paths.add(normalized_base_path);
        });

    return {
        paths: registered_paths,
        base_paths: registered_base_paths
    };
}

async function getRegisteredFilePathSet(user_uid = null) {
    return (await getRegisteredFilePathSummary(user_uid)).paths;
}

function getSidecarMediaBasePath(sidecar_path, type) {
    if (typeof sidecar_path !== 'string' || sidecar_path.trim() === '') return null;

    const normalized_sidecar_path = normalizePathForComparison(sidecar_path);
    const lower_sidecar_path = normalized_sidecar_path.toLowerCase();
    const managed_media_extensions = getMediaExtensions(type).map(extension => `.${extension}`);

    if (lower_sidecar_path.endsWith('.info.json')) {
        const path_before_info_suffix = normalized_sidecar_path.substring(0, normalized_sidecar_path.length - '.info.json'.length);
        const path_before_info_extension = path.extname(path_before_info_suffix).toLowerCase();
        return managed_media_extensions.includes(path_before_info_extension)
            ? normalizeMediaBasePath(path_before_info_suffix)
            : normalizePathForComparison(path_before_info_suffix);
    }

    const subtitle_sidecar_match = normalized_sidecar_path.match(/\.player-subtitles(?:\.\d+)?\.vtt$/i);
    if (subtitle_sidecar_match) {
        return normalizePathForComparison(normalized_sidecar_path.substring(0, normalized_sidecar_path.length - subtitle_sidecar_match[0].length));
    }

    if (MANAGED_SIDECAR_EXTENSIONS.includes(path.extname(normalized_sidecar_path).toLowerCase())) {
        return normalizeMediaBasePath(normalized_sidecar_path);
    }

    return null;
}

async function getDownloadedSidecarPathsByType(basePath, type) {
    const sidecar_paths = [];
    for (const extension of SIDECAR_SCAN_EXTENSIONS) {
        sidecar_paths.push(...await utils.recFindByExt(basePath, extension));
    }

    return uniqueNormalizedPaths(sidecar_paths)
        .filter(sidecar_path => getSidecarMediaBasePath(sidecar_path, type));
}

function getSidecarCandidatePaths(file_path, type) {
    const file_path_no_extension = utils.removeFileExtension(file_path);
    const expected_extension = getExpectedMediaExtension(type);
    const actual_extension = path.extname(file_path);
    const info_json_paths = [
        `${file_path}.info.json`,
        `${file_path_no_extension}.info.json`,
        `${file_path_no_extension}${expected_extension}.info.json`
    ];

    if (actual_extension && actual_extension !== expected_extension) {
        info_json_paths.push(`${file_path_no_extension}${actual_extension}.info.json`);
    }

    return [
        ...info_json_paths,
        `${file_path_no_extension}.webp`,
        `${file_path_no_extension}.jpg`,
        `${file_path_no_extension}.png`,
        `${file_path_no_extension}.nfo`
    ].map(sidecar_path => path.resolve(sidecar_path));
}

async function getSubtitleSidecarPaths(file_path) {
    const subtitle_sidecar_paths = [];
    const subtitle_sidecar_directory = path.dirname(file_path);
    const subtitle_sidecar_basename = path.basename(utils.removeFileExtension(file_path));

    try {
        const subtitle_sidecar_files = await fs.readdir(subtitle_sidecar_directory);
        const subtitle_sidecar_regex = new RegExp(`^${escapeRegex(subtitle_sidecar_basename)}\\.player-subtitles(?:\\.\\d+)?\\.vtt$`);
        subtitle_sidecar_files
            .filter(file_name => subtitle_sidecar_regex.test(file_name))
            .forEach(file_name => subtitle_sidecar_paths.push(path.resolve(path.join(subtitle_sidecar_directory, file_name))));
    } catch {
        // Ignore directory read failures here; media deletion can continue.
    }

    return subtitle_sidecar_paths;
}

async function getExistingSidecarPaths(file_path, type) {
    const candidate_paths = [
        ...getSidecarCandidatePaths(file_path, type),
        ...await getSubtitleSidecarPaths(file_path)
    ];
    const unique_paths = [...new Set(candidate_paths)];
    const existing_paths = [];

    for (const candidate_path of unique_paths) {
        if (await fs.pathExists(candidate_path)) existing_paths.push(candidate_path);
    }

    return existing_paths;
}

async function deleteSidecarPaths(sidecar_paths = []) {
    const unique_sidecar_paths = uniqueNormalizedPaths(sidecar_paths);

    for (const sidecar_path of unique_sidecar_paths) {
        await fs.remove(sidecar_path);
    }

    for (const sidecar_path of unique_sidecar_paths) {
        if (await fs.pathExists(sidecar_path)) return false;
    }

    return true;
}

async function deleteMediaAndSidecars(file_path, type, additional_sidecar_paths = [], user_uid = null) {
    /*************************************************
     * fs.remove is recursive, and the path it is
     * given comes out of a database record. Closing
     * the endpoint that used to let a client write
     * that field does nothing for rows written before
     * it was closed, or by any other route.
     *
     * So the check happens here, at the sink: a
     * regular file, inside the media folders, and --
     * when the record has an owner -- inside that
     * owner's own directory.
     ************************************************/
    // Already gone, as when it was deleted by hand, there is nothing at the path to remove. It
    // was refused as no regular file, which kept its record in the library for good, and made
    // every "Delete and redownload" of its subscription fail.
    const media_exists = await fs.pathExists(file_path);
    if (media_exists && !utils.isServableMediaFile(file_path, user_uid)) {
        logger.error(`Refusing to delete ${file_path}: it is not a regular file inside `
            + `${user_uid ? `${user_uid}'s media folder` : 'the configured media folders'}.`);
        return false;
    }

    const sidecar_paths = uniqueNormalizedPaths([
        ...await getExistingSidecarPaths(file_path, type),
        ...additional_sidecar_paths
    ]).filter(sidecar_path => {
        if (utils.isServableMediaFile(sidecar_path, user_uid)) return true;
        logger.error(`Refusing to delete sidecar ${sidecar_path}: it is outside the media folders.`);
        return false;
    });

    const sidecars_deleted = await deleteSidecarPaths(sidecar_paths);

    // Only a path the check above has seen is removed.
    if (media_exists) {
        await fs.remove(file_path);
    }

    if (await fs.pathExists(file_path)) return false;
    return sidecars_deleted;
}

async function getCandidateMediaPathsForFileObject(file_obj = null, type = 'video') {
    if (!file_obj || !file_obj.path) return [];

    const expected_extension = getExpectedMediaExtension(type);
    const basename_candidates = new Set();
    const relative_path_candidates = new Set();
    const direct_candidates = uniqueNormalizedPaths([
        file_obj.path,
        utils.getTrueFileName(file_obj.path, type)
    ]);

    for (const direct_candidate of direct_candidates) {
        basename_candidates.add(path.basename(direct_candidate));
    }

    if (file_obj.id) {
        basename_candidates.add(`${path.basename(file_obj.id)}${expected_extension}`);
        const id_relative_path = path.normalize(`${file_obj.id}${expected_extension}`);
        if (!path.isAbsolute(id_relative_path) && !id_relative_path.startsWith('..')) {
            relative_path_candidates.add(id_relative_path);
        }
    }

    const directory_candidates = [];
    const dirs_to_check = await getFileDirectoriesToCheck(file_obj.user_uid);
    for (const dir_to_check of dirs_to_check) {
        if (dir_to_check.type !== type) continue;
        if (file_obj.sub_id && dir_to_check.sub_id !== file_obj.sub_id) continue;
        if (!file_obj.sub_id && dir_to_check.sub_id) continue;

        for (const basename_candidate of basename_candidates) {
            directory_candidates.push(path.join(dir_to_check.basePath, basename_candidate));
        }
        for (const relative_path_candidate of relative_path_candidates) {
            directory_candidates.push(path.join(dir_to_check.basePath, relative_path_candidate));
        }
    }

    return uniqueNormalizedPaths([
        ...direct_candidates,
        ...directory_candidates
    ]);
}

async function resolveExistingMediaPathForFileObject(file_obj = null, type = 'video') {
    const candidate_paths = await getCandidateMediaPathsForFileObject(file_obj, type);
    const existing_paths = [];

    for (const candidate_path of candidate_paths) {
        if (await fs.pathExists(candidate_path)) {
            existing_paths.push(normalizePathForComparison(candidate_path));
        }
    }

    if (existing_paths.length === 0) return file_obj && file_obj.path ? file_obj.path : null;

    const normalized_original_path = normalizePathForComparison(file_obj.path);
    if (existing_paths.includes(normalized_original_path)) return file_obj.path;

    const unique_existing_paths = [...new Set(existing_paths)];
    if (unique_existing_paths.length === 1) {
        logger.warn(`Resolved stale DB path '${file_obj.path}' to existing media file '${unique_existing_paths[0]}' before deletion.`);
        return unique_existing_paths[0];
    }

    logger.warn(`Could not safely resolve stale DB path '${file_obj.path}' because multiple matching files exist.`);
    return file_obj.path;
}

function normalizeChapter(raw_chapter) {
    if (!raw_chapter || typeof raw_chapter !== 'object') return null;

    const start_time = Number(raw_chapter.start_time);
    const end_time = Number(raw_chapter.end_time);
    const title = typeof raw_chapter.title === 'string' ? raw_chapter.title.trim() : '';

    if (!Number.isFinite(start_time) || start_time < 0) return null;
    if (!Number.isFinite(end_time) || end_time <= start_time) return null;
    if (!title) return null;

    return {
        title,
        start_time,
        end_time
    };
}

function normalizeSponsorBlockCutRanges(metadata_json = null) {
    if (!metadata_json || !Array.isArray(metadata_json.sponsorblock_chapters)) return [];

    const cut_ranges = metadata_json.sponsorblock_chapters
        .map((sponsorblock_chapter) => {
            if (!sponsorblock_chapter || typeof sponsorblock_chapter !== 'object') return null;
            const start_time = Number(sponsorblock_chapter.start_time);
            const end_time = Number(sponsorblock_chapter.end_time);
            const category = typeof sponsorblock_chapter.category === 'string'
                ? sponsorblock_chapter.category.trim().toLowerCase()
                : '';

            if (category !== 'sponsor') return null;
            if (!Number.isFinite(start_time) || start_time < 0) return null;
            if (!Number.isFinite(end_time) || end_time <= start_time) return null;
            return {start_time, end_time};
        })
        .filter(Boolean)
        .sort((range_1, range_2) => range_1.start_time - range_2.start_time);

    return cut_ranges.reduce((merged_ranges, cut_range) => {
        const previous_range = merged_ranges[merged_ranges.length - 1];
        if (!previous_range || cut_range.start_time > previous_range.end_time) {
            merged_ranges.push({...cut_range});
            return merged_ranges;
        }

        previous_range.end_time = Math.max(previous_range.end_time, cut_range.end_time);
        return merged_ranges;
    }, []);
}

function getSponsorBlockAdjustedTimestamp(timestamp, cut_ranges = []) {
    const original_timestamp = Number(timestamp);
    if (!Number.isFinite(original_timestamp) || original_timestamp <= 0) return 0;
    if (!Array.isArray(cut_ranges) || cut_ranges.length === 0) return original_timestamp;

    let removed_duration = 0;
    for (const cut_range of cut_ranges) {
        if (original_timestamp <= cut_range.start_time) break;
        removed_duration += Math.min(original_timestamp, cut_range.end_time) - cut_range.start_time;
        if (original_timestamp <= cut_range.end_time) break;
    }

    return Math.max(0, original_timestamp - removed_duration);
}

function getSponsorBlockAdjustedDuration(duration, cut_ranges = []) {
    const original_duration = Number(duration);
    if (!Number.isFinite(original_duration)) return duration;
    return getSponsorBlockAdjustedTimestamp(original_duration, cut_ranges);
}

function getSponsorBlockAdjustedFileDuration(file_obj = null, metadata_json = null, cut_ranges = []) {
    if (!file_obj || !metadata_json || !Array.isArray(cut_ranges) || cut_ranges.length === 0) return file_obj ? file_obj.duration : undefined;

    const original_duration = Number(metadata_json.duration);
    if (!Number.isFinite(original_duration)) return file_obj.duration;

    const adjusted_duration = getSponsorBlockAdjustedDuration(original_duration, cut_ranges);
    const current_duration = Number(file_obj.duration);
    if (!Number.isFinite(current_duration)) return adjusted_duration;

    const timestamp_tolerance_seconds = 0.5;
    const current_matches_original = Math.abs(current_duration - original_duration) <= timestamp_tolerance_seconds;
    const current_matches_adjusted = Math.abs(current_duration - adjusted_duration) <= timestamp_tolerance_seconds;
    return current_matches_original || current_matches_adjusted ? adjusted_duration : file_obj.duration;
}

function adjustChaptersForSponsorBlock(chapters = [], cut_ranges = []) {
    if (!Array.isArray(cut_ranges) || cut_ranges.length === 0) return chapters;

    return chapters
        .map((chapter) => {
            const start_time = getSponsorBlockAdjustedTimestamp(chapter.start_time, cut_ranges);
            const end_time = getSponsorBlockAdjustedTimestamp(chapter.end_time, cut_ranges);
            if (!Number.isFinite(start_time) || !Number.isFinite(end_time) || end_time <= start_time) return null;

            return {
                title: chapter.title,
                start_time,
                end_time
            };
        })
        .filter(Boolean);
}

function getPlaybackMetadataForFile(file_obj = null) {
    if (!file_obj || !file_obj.path) {
        return {
            duration: file_obj ? file_obj.duration : undefined,
            chapters: []
        };
    }

    /*************************************************
     * The .info.json this reads sits beside the
     * stored path, so this is a filesystem read of an
     * untrusted string and needs the same check the
     * subtitle path got.
     *
     * It lives here rather than in attachFileChapters
     * because that is not the only way in --
     * attachFilePlaybackMetadata calls chapters
     * before subtitles, and attachFileChaptersCollection
     * calls it directly for every file in a listing.
     ************************************************/
    if (!utils.isPathInsideMediaRoots(file_obj.path, file_obj.user_uid)) {
        logger.error(`Refusing to read playback metadata for ${file_obj.uid}: its path is outside `
            + `its owner's media folder.`);
        return {
            duration: file_obj.duration,
            chapters: []
        };
    }

    const type = file_obj.isAudio ? 'audio' : 'video';
    const metadata_json = utils.getJSON(file_obj.path, type);
    if (!metadata_json) {
        return {
            duration: file_obj.duration,
            chapters: []
        };
    }

    const sponsorblock_cut_ranges = normalizeSponsorBlockCutRanges(metadata_json);
    const chapters = Array.isArray(metadata_json.chapters)
        ? metadata_json.chapters.map(normalizeChapter).filter(Boolean)
        : [];
    return {
        duration: getSponsorBlockAdjustedFileDuration(file_obj, metadata_json, sponsorblock_cut_ranges),
        chapters: adjustChaptersForSponsorBlock(chapters, sponsorblock_cut_ranges)
    };
}

function normalizeSubtitleLanguage(language = '') {
    if (language === null || language === undefined) return null;
    const normalized_language = String(language).trim().toLowerCase();
    return normalized_language === '' ? null : normalized_language;
}

function getRequestedSubtitleTracks(file_obj = null) {
    if (!file_obj || file_obj.isAudio || !file_obj.path) return [];

    const metadata_json = utils.getJSON(file_obj.path, 'video');
    const requested_subtitles = metadata_json && typeof metadata_json === 'object'
        ? metadata_json.requested_subtitles
        : null;
    if (!requested_subtitles || typeof requested_subtitles !== 'object') return [];

    return Object.entries(requested_subtitles)
        .map(([language, subtitle_entry], index) => {
            const normalized_language = normalizeSubtitleLanguage(language);
            if (!normalized_language || !subtitle_entry || typeof subtitle_entry !== 'object') return null;

            const label = typeof subtitle_entry.name === 'string' && subtitle_entry.name.trim() !== ''
                ? subtitle_entry.name.trim()
                : normalized_language;
            return {
                index: index,
                language: normalized_language,
                label: label,
                kind: 'subtitles',
                default: index === 0
            };
        })
        .filter(Boolean);
}

function getSubtitleTrackLabel(stream = null, fallback_language = 'subtitle', track_index = 0) {
    const tags = stream && typeof stream === 'object' ? (stream.tags || {}) : {};
    const label_candidates = [tags.name, tags.title, tags.handler_name];
    for (const label_candidate of label_candidates) {
        if (typeof label_candidate !== 'string') continue;
        const normalized_label = label_candidate.trim();
        if (normalized_label !== '') return normalized_label;
    }

    return fallback_language === 'und'
        ? `Subtitle ${track_index + 1}`
        : fallback_language;
}

async function probeEmbeddedSubtitleTracks(file_path = '') {
    if (typeof file_path !== 'string' || file_path.trim() === '') return [];
    if (!(await fs.pathExists(file_path))) return [];

    const streams = await transcoding_api.probeStreams(file_path);
    if (!streams) {
        logger.debug(`Failed to probe subtitle streams for '${file_path}'.`);
        return [];
    }

    const subtitle_streams = streams.filter(stream => stream && stream.codec_type === 'subtitle');
    return subtitle_streams.map((stream, track_index) => {
        const normalized_language = normalizeSubtitleLanguage(stream?.tags?.language) || 'und';
        return {
            index: track_index,
            language: normalized_language,
            label: getSubtitleTrackLabel(stream, normalized_language, track_index),
            kind: 'subtitles',
            default: !!(stream?.disposition && stream.disposition.default === 1) || track_index === 0
        };
    });
}

async function getAvailableSubtitleTracks(file_obj = null) {
    if (!file_obj || file_obj.isAudio || !file_obj.path) return [];

    const requested_tracks = getRequestedSubtitleTracks(file_obj);
    const embedded_tracks = await probeEmbeddedSubtitleTracks(file_obj.path);
    if (embedded_tracks.length === 0) return requested_tracks;

    return embedded_tracks.map((embedded_track, index) => {
        const matching_requested_track = requested_tracks.find(track => track.index === index)
            || requested_tracks.find(track => track.language === embedded_track.language)
            || null;
        return {
            index: embedded_track.index,
            language: matching_requested_track?.language || embedded_track.language,
            label: matching_requested_track?.label || embedded_track.label,
            kind: 'subtitles',
            default: embedded_track.default
        };
    });
}



function getSubtitleSidecarPath(file_path = '', subtitle_track_index = 0) {
    if (typeof file_path !== 'string' || file_path.trim() === '') return null;
    const normalized_track_index = Number.isInteger(subtitle_track_index) && subtitle_track_index > 0
        ? subtitle_track_index
        : 0;
    const base_path = `${utils.removeFileExtension(file_path)}${PLAYER_SUBTITLE_SIDECAR_BASE_SUFFIX}`;
    return normalized_track_index === 0
        ? `${base_path}.vtt`
        : `${base_path}.${normalized_track_index}.vtt`;
}
exports.getSubtitleSidecarPath = getSubtitleSidecarPath;

async function extractSubtitleSidecar(file_path = '', subtitle_track_index = 0) {
    const subtitle_sidecar_path = getSubtitleSidecarPath(file_path, subtitle_track_index);
    if (!subtitle_sidecar_path) return null;
    if (!(await fs.pathExists(file_path))) return null;

    // This deletes a file and then hands ffmpeg somewhere to write. Both deserve a check of
    // their own rather than an inherited assumption about where the media file was.
    if (!utils.isPathInsideMediaRoots(subtitle_sidecar_path)) {
        logger.warn(`Refusing to write a subtitle sidecar outside the media roots: ${subtitle_sidecar_path}`);
        return null;
    }

    try {
        await fs.remove(subtitle_sidecar_path);
    } catch {
        logger.warn(`Failed to remove stale subtitle sidecar '${subtitle_sidecar_path}'.`);
    }

    const {success, error} = await transcoding_api.runFfmpeg([
        '-y',
        '-i', file_path,
        '-map', `0:s:${subtitle_track_index}`,
        '-f', 'webvtt',
        subtitle_sidecar_path
    ]);

    if (!success) {
        try {
            await fs.remove(subtitle_sidecar_path);
        } catch {
            // Non-fatal.
        }
        logger.warn(`Failed to extract subtitle sidecar for '${file_path}': ${error}`);
        return null;
    }

    try {
        await fs.chmod(subtitle_sidecar_path, 0o644);
    } catch {
        // Non-fatal.
    }
    return subtitle_sidecar_path;
}
exports.extractSubtitleSidecar = extractSubtitleSidecar;

exports.ensureSubtitleSidecarForFile = async (file_obj = null, subtitle_track_index = 0) => {
    if (!file_obj || file_obj.isAudio || !file_obj.path) return null;

    // ffprobe and ffmpeg are handed this path, so it gets the same check as the endpoints
    // that read it directly -- a regular file inside its owner's media folders.
    if (!utils.isServableMediaFile(file_obj.path, file_obj.user_uid)) {
        logger.error(`Refusing to extract subtitles from ${file_obj.path}: it is not a regular file `
            + `inside its owner's media folder.`);
        return null;
    }

    const available_tracks = await getAvailableSubtitleTracks(file_obj);
    if (available_tracks.length === 0) return null;
    if (!available_tracks.find(track => track.index === subtitle_track_index)) return null;

    const subtitle_sidecar_path = getSubtitleSidecarPath(file_obj.path, subtitle_track_index);
    if (!subtitle_sidecar_path) return null;

    /*************************************************
     * Checked before an existing sidecar is returned,
     * not only before a new one is written.
     *
     * An existing sidecar was handed straight back
     * for /api/streamSubtitle to serve. Deriving its
     * path as a sibling of the media file settles
     * where the name is, not where a symlink at that
     * name points, so a .player-subtitles.vtt link
     * beside a perfectly legitimate media file was
     * served from wherever it pointed.
     ************************************************/
    if (!utils.isPathInsideMediaRoots(subtitle_sidecar_path, file_obj.user_uid)) {
        logger.error(`Refusing the subtitle sidecar for ${file_obj.uid}: ${subtitle_sidecar_path} `
            + `resolves outside its owner's media folder.`);
        return null;
    }

    if (await fs.pathExists(subtitle_sidecar_path)) return subtitle_sidecar_path;

    return await extractSubtitleSidecar(file_obj.path, subtitle_track_index);
}

exports.attachFileSubtitles = async (file_obj = null, ensure_sidecar = false) => {
    if (!file_obj) return file_obj;

    /*************************************************
     * Checked here rather than only inside
     * ensureSubtitleSidecarForFile: discovering the
     * tracks already reads sidecar files next to the
     * stored path and shells out to ffprobe, so by
     * the time the deeper check ran, a record left
     * pointing somewhere it should not had already
     * reached the filesystem.
     ************************************************/
    // Containment rather than the stricter regular-file check: a record whose media has
    // been deleted still has subtitle metadata worth reading, and it is where the path
    // points that matters here. ensureSubtitleSidecarForFile still demands a real file
    // before anything is handed to ffprobe or ffmpeg.
    if (file_obj.path && !utils.isPathInsideMediaRoots(file_obj.path, file_obj.user_uid)) {
        logger.error(`Refusing to read subtitles for ${file_obj.uid}: its path is outside `
            + `its owner's media folder.`);
        return {
            ...file_obj,
            subtitles: []
        };
    }

    const available_tracks = await getAvailableSubtitleTracks(file_obj);
    if (available_tracks.length === 0) {
        return {
            ...file_obj,
            subtitles: []
        };
    }

    if (ensure_sidecar) {
        for (const available_track of available_tracks) {
            await exports.ensureSubtitleSidecarForFile(file_obj, available_track.index);
        }
    }

    return {
        ...file_obj,
        subtitles: available_tracks.map((available_track) => ({
            language: available_track.language,
            label: available_track.label,
            kind: 'subtitles',
            default: available_track.default
        }))
    };
}

exports.attachFilePlaybackMetadata = async (file_obj = null, ensure_subtitle_sidecar = false) => {
    if (!file_obj) return file_obj;
    const file_with_chapters = exports.attachFileChapters(file_obj);
    return await exports.attachFileSubtitles(file_with_chapters, ensure_subtitle_sidecar);
}

exports.attachFileChapters = (file_obj = null) => {
    if (!file_obj) return file_obj;
    const playback_metadata = getPlaybackMetadataForFile(file_obj);
    return {
        ...file_obj,
        duration: playback_metadata.duration,
        chapters: playback_metadata.chapters
    };
}

exports.attachFileChaptersCollection = (file_objs = []) => {
    if (!Array.isArray(file_objs)) return [];
    return file_objs.map(file_obj => exports.attachFileChapters(file_obj));
}

function normalizeSourceValue(value = null) {
    if (value === null || value === undefined) return null;
    const normalized_value = String(value).trim();
    return normalized_value === '' ? null : normalized_value;
}

function buildDuplicateKey(source_extractor = null, source_id = null, is_audio = false) {
    const normalized_source_id = normalizeSourceValue(source_id);
    if (!normalized_source_id) return null;

    const normalized_source_extractor = normalizeSourceValue(source_extractor) || 'unknown';
    return `${normalized_source_extractor}:${normalized_source_id}:${is_audio ? 'audio' : 'video'}`;
}
exports.buildDuplicateKey = buildDuplicateKey;

/*************************************************
 * Clips: part of a video, downloaded with Crop
 * file or snipped from a file in the library.
 *
 * A clip is not a copy of the video it came from,
 * so nothing that asks whether the library has the
 * video counts one: not the duplicate check, a
 * pasted list, Discover or a playback link for a
 * YouTube id. Its info JSON gives it an id of its
 * own, <id>-clip-<start>-<end>, the way a snip's
 * has long been <id>-snip-<start>-<end>, so its
 * duplicate key is its own too. ytdl_material.clip
 * in the same JSON holds the range, which the
 * record copies and a rebuild reads back.
 *
 * Snips made before the range was kept are told by
 * their id. Clips downloaded before then took the
 * video's id, name and duplicate key, and only
 * their length tells them apart: Crop file was the
 * one thing that left a record shorter than its
 * video. Find duplicate files in DB renames them
 * when Rename clips is on.
 ************************************************/
const LEGACY_SNIP_ID_PATTERN = /-snip-\d+-\d+$/;

function isClipFile(file_obj = null) {
    if (!file_obj || typeof file_obj !== 'object') return false;
    if (file_obj.clip) return true;
    return typeof file_obj.source_id === 'string' && LEGACY_SNIP_ID_PATTERN.test(file_obj.source_id);
}
exports.isClipFile = isClipFile;

// A record clearly shorter than the video it names: a clip downloaded before clips were marked.
function runsShorterThan(file_obj = null, video_duration = null) {
    const duration = Number(file_obj && file_obj.duration);
    const full_duration = Number(video_duration);
    return duration > 0 && full_duration > 0 && duration < full_duration && !codecs.durationsMatch(duration, full_duration);
}

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function finiteOrNull(value) {
    return value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
}

// The clip an info JSON describes, as {start, end}, or null for a whole video.
function getInfoClip(info_json = null) {
    const clip = isPlainObject(info_json) && isPlainObject(info_json.ytdl_material) ? info_json.ytdl_material.clip : null;
    return isPlainObject(clip) ? {start: finiteOrNull(clip.start), end: finiteOrNull(clip.end)} : null;
}

/**
 * The range Crop file asks for, in seconds, as {start, end}. The end is null when it runs to
 * the end of the video. Null when nothing is cut.
 */
function normalizeClipRange(crop_settings = null) {
    if (!isPlainObject(crop_settings)) return null;
    const start = Math.max(0, Number(crop_settings.cropFileStart) || 0);
    const end = Number(crop_settings.cropFileEnd);
    const clip_end = Number.isFinite(end) && end > start ? end : null;
    return start > 0 || clip_end !== null ? {start, end: clip_end} : null;
}
exports.normalizeClipRange = normalizeClipRange;

// What a range covers of a video this long: an end past the video's, or none at all, is the video's.
function resolveClipRange(range, video_duration = null) {
    const duration = Number(video_duration);
    const runs_to_end = duration > 0 && duration > range.start && (range.end === null || range.end > duration);
    return {start: range.start, end: runs_to_end ? duration : range.end};
}
exports.resolveClipRange = resolveClipRange;

// 'clip 00.10-00.25', the way a snip is labelled. A clip whose start is not known goes by its length.
function formatClipLabel(kind, clip, clip_duration = null) {
    if (clip.start === null) return `${kind} ${formatSnipTimestamp(clip_duration)} long`;
    return `${kind} ${formatSnipTimestamp(clip.start)}-${clip.end === null ? 'end' : formatSnipTimestamp(clip.end)}`;
}
exports.formatClipLabel = formatClipLabel;

function formatClipIdSuffix(kind, clip, clip_duration = null) {
    if (clip.start === null) return `-${kind}-${Math.round(Number(clip_duration) || 0)}s`;
    return `-${kind}-${Math.floor(clip.start)}${clip.end === null ? '' : `-${Math.floor(clip.end)}`}`;
}

/**
 * A clip's info JSON, made from its video's: an id and a title of its own, its own length,
 * and none of the video's chapters or SponsorBlock ranges, which describe the whole timeline.
 * kind is 'clip' or 'snip'. A clip whose start is not known passes its length instead.
 */
function buildClipInfo(info_json, kind, clip, clip_duration = null) {
    const clip_json = JSON.parse(JSON.stringify(info_json));
    let duration = null;
    if (clip.start === null) duration = Number(clip_duration) > 0 ? Number(clip_duration) : null;
    else if (clip.end !== null) duration = clip.end - clip.start;
    else if (Number(clip_json['duration']) > 0) duration = Number(clip_json['duration']) - clip.start;

    if (clip_json['id']) clip_json['id'] = `${clip_json['id']}${formatClipIdSuffix(kind, clip, duration)}`;
    if (clip_json['title']) clip_json['title'] = `${clip_json['title']} [${formatClipLabel(kind, clip, duration)}]`;
    if (duration !== null) clip_json['duration'] = duration;
    delete clip_json['chapters'];
    delete clip_json['sponsorblock_chapters'];
    clip_json['ytdl_material'] = {
        ...(isPlainObject(clip_json['ytdl_material']) ? clip_json['ytdl_material'] : {}),
        clip: {start: clip.start, end: clip.end}
    };
    return clip_json;
}
exports.buildClipInfo = buildClipInfo;

// The info JSON getJSON reads for this media, or null when there is none.
function findInfoJsonPath(file_path, type) {
    const expected_extension = getExpectedMediaExtension(type);
    const file_path_no_extension = utils.removeFileExtension(file_path);
    const actual_extension = path.extname(file_path);
    const candidates = [`${file_path_no_extension}.info.json`, `${file_path_no_extension}${expected_extension}.info.json`];
    if (actual_extension && actual_extension !== expected_extension) candidates.push(`${file_path_no_extension}${actual_extension}.info.json`);
    return utils.keepSiblingSidecarPaths(file_path, candidates).find(candidate => fs.existsSync(candidate)) || null;
}

/**
 * Makes the info JSON yt-dlp wrote beside a clip the clip's own, before it is registered.
 * Resolves the JSON written, or null when there was none to rewrite.
 */
exports.writeClipInfoJson = async (file_path, type, clip) => {
    const json_path = findInfoJsonPath(file_path, type);
    if (!json_path) return null;
    const clip_json = buildClipInfo(await fs.readJSON(json_path), 'clip', clip);
    await fs.writeJSON(json_path, clip_json);
    return clip_json;
}

function extractYouTubeIDFromUrl(raw_url = '') {
    if (typeof raw_url !== 'string' || raw_url.trim() === '') return null;

    try {
        const parsed_url = new URL(raw_url);
        const host = parsed_url.hostname.replace(/^www\./, '').toLowerCase();
        if (host === 'youtu.be') {
            const path_segment = parsed_url.pathname.replace(/^\/+/, '').split('/')[0];
            return normalizeSourceValue(path_segment);
        }

        const is_youtube_host = host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com';
        if (!is_youtube_host) return null;

        const watch_id = parsed_url.searchParams.get('v');
        if (watch_id) return normalizeSourceValue(watch_id);

        const path_parts = parsed_url.pathname.split('/').filter(Boolean);
        if ((path_parts[0] === 'shorts' || path_parts[0] === 'embed' || path_parts[0] === 'v' || path_parts[0] === 'vi') && path_parts[1]) {
            return normalizeSourceValue(path_parts[1]);
        }
    } catch {
        return null;
    }

    return null;
}

function extractTwitchVideoIDFromUrl(raw_url = '') {
    if (typeof raw_url !== 'string' || raw_url.trim() === '') return null;

    try {
        const parsed_url = new URL(raw_url);
        const host = parsed_url.hostname.replace(/^www\./, '').toLowerCase();
        if (host !== 'twitch.tv' && host !== 'm.twitch.tv') return null;

        const path_parts = parsed_url.pathname.split('/').filter(Boolean);
        if (path_parts[0] === 'videos' && path_parts[1]) return normalizeSourceValue(path_parts[1]);
    } catch {
        return null;
    }

    return null;
}

function extractSourceMetadataFromUrl(raw_url = '', type = 'video') {
    const normalized_url = typeof raw_url === 'string' ? raw_url.trim() : '';
    if (!normalized_url) return null;

    const youtube_id = extractYouTubeIDFromUrl(normalized_url);
    if (youtube_id) {
        const is_audio = type === 'audio';
        return {
            source_id: youtube_id,
            source_extractor: 'youtube',
            duplicate_key: buildDuplicateKey('youtube', youtube_id, is_audio)
        };
    }

    const twitch_video_id = extractTwitchVideoIDFromUrl(normalized_url);
    if (twitch_video_id) {
        const is_audio = type === 'audio';
        return {
            source_id: twitch_video_id,
            source_extractor: 'twitch',
            duplicate_key: buildDuplicateKey('twitch', twitch_video_id, is_audio)
        };
    }

    return null;
}
exports.extractSourceMetadataFromUrl = extractSourceMetadataFromUrl;

function extractSourceMetadataFromInfo(info_json = null, type = 'video') {
    if (!info_json || typeof info_json !== 'object') return null;

    const source_id = normalizeSourceValue(info_json['id']);
    const source_extractor = normalizeSourceValue(info_json['extractor_key'])
        || normalizeSourceValue(info_json['extractor']);
    const is_audio = type === 'audio';

    if (source_id) {
        return {
            source_id: source_id,
            source_extractor: source_extractor || 'unknown',
            duplicate_key: buildDuplicateKey(source_extractor || 'unknown', source_id, is_audio)
        };
    }

    return extractSourceMetadataFromUrl(info_json['webpage_url'], type);
}
exports.extractSourceMetadataFromInfo = extractSourceMetadataFromInfo;

function applySourceMetadataToFileObject(file_object = null, source_metadata = null, type = 'video') {
    if (!file_object) return file_object;
    file_object.source_metadata_checked = true;
    if (!source_metadata) return file_object;

    const normalized_metadata = {
        source_id: normalizeSourceValue(source_metadata.source_id),
        source_extractor: normalizeSourceValue(source_metadata.source_extractor),
        duplicate_key: normalizeSourceValue(source_metadata.duplicate_key)
    };
    if (!normalized_metadata.source_id) return file_object;

    const is_audio = type === 'audio' || file_object.isAudio === true;
    if (!normalized_metadata.duplicate_key) {
        normalized_metadata.duplicate_key = buildDuplicateKey(normalized_metadata.source_extractor, normalized_metadata.source_id, is_audio);
    }

    file_object.source_id = normalized_metadata.source_id;
    file_object.source_extractor = normalized_metadata.source_extractor || 'unknown';
    file_object.duplicate_key = normalized_metadata.duplicate_key;
    return file_object;
}

async function hydrateFileSourceMetadata(file_obj = null, persist = false) {
    if (!file_obj || typeof file_obj !== 'object') return file_obj;
    if (file_obj.source_metadata_checked && file_obj.duplicate_key && file_obj.source_id) return file_obj;

    const type = file_obj.isAudio ? 'audio' : 'video';
    const info_json = file_obj.path ? utils.getJSON(file_obj.path, type) : null;
    const source_metadata = extractSourceMetadataFromInfo(info_json, type) || extractSourceMetadataFromUrl(file_obj.url, type);
    if (!source_metadata) {
        file_obj.source_metadata_checked = true;
        if (persist && file_obj.uid) {
            await db_api.updateRecord('files', {uid: file_obj.uid}, {source_metadata_checked: true});
        }
        return file_obj;
    }

    const hydrated_file_obj = applySourceMetadataToFileObject(file_obj, source_metadata, type);
    if (persist && hydrated_file_obj && hydrated_file_obj.uid) {
        await db_api.updateRecord('files', {uid: hydrated_file_obj.uid}, {
            source_id: hydrated_file_obj.source_id,
            source_extractor: hydrated_file_obj.source_extractor,
            duplicate_key: hydrated_file_obj.duplicate_key,
            source_metadata_checked: true
        });
    }
    return hydrated_file_obj;
}
exports.hydrateFileSourceMetadata = hydrateFileSourceMetadata;

async function backfillMissingDuplicateMetadata(user_uid = null) {
    const filter_obj = {source_metadata_checked: null};
    if (shouldRestrictToUser(user_uid)) filter_obj['user_uid'] = user_uid;

    const files_missing_duplicate_metadata = await db_api.getRecords('files', filter_obj);
    for (const file_obj of files_missing_duplicate_metadata) {
        await hydrateFileSourceMetadata(file_obj, true);
    }
}

/*************************************************
 * The files of one duplicate key that really are
 * copies of each other. Copies of one clip are.
 * Otherwise clips are left out, along with clips
 * downloaded before clips were marked: they share
 * the video's key, and run shorter than the rest.
 ************************************************/
function getCopiesInDuplicateGroup(file_objs = []) {
    const files = file_objs.filter(Boolean);
    if (files.every(isClipFile)) return files;
    const whole_files = files.filter(file_obj => !isClipFile(file_obj));
    const longest_duration = Math.max(0, ...whole_files.map(file_obj => Number(file_obj.duration) || 0));
    return whole_files.filter(file_obj => !runsShorterThan(file_obj, longest_duration));
}

function groupDuplicateFiles(file_objs = []) {
    const duplicate_groups_by_key = new Map();

    for (const file_obj of file_objs) {
        if (!file_obj || !file_obj.duplicate_key) continue;
        if (!duplicate_groups_by_key.has(file_obj.duplicate_key)) {
            duplicate_groups_by_key.set(file_obj.duplicate_key, []);
        }
        duplicate_groups_by_key.get(file_obj.duplicate_key).push(file_obj);
    }

    return [...duplicate_groups_by_key.entries()]
        .map(([duplicate_key, duplicate_files]) => {
            const ordered_files = getCopiesInDuplicateGroup(duplicate_files)
                .sort((file_obj_1, file_obj_2) => Number(file_obj_1.registered || 0) - Number(file_obj_2.registered || 0));
            if (ordered_files.length <= 1) return null;

            const kept_file = ordered_files[0];
            const duplicate_count = ordered_files.length - 1;
            const newest_file = ordered_files[ordered_files.length - 1];
            return {
                duplicate_key: duplicate_key,
                source_id: kept_file.source_id || null,
                source_extractor: kept_file.source_extractor || null,
                isAudio: !!kept_file.isAudio,
                duplicate_count: duplicate_count,
                total_count: ordered_files.length,
                kept_file: kept_file,
                duplicate_files: ordered_files,
                newest_registered: newest_file ? newest_file.registered || null : null
            };
        })
        .filter(Boolean)
        .sort((group_1, group_2) => Number(group_2.newest_registered || 0) - Number(group_1.newest_registered || 0));
}

exports.getDuplicateSummary = async (user_uid = null) => {
    // Counted from the groups themselves: a key shared by a video and its clips is no group.
    const duplicate_groups = await findDuplicateGroups(user_uid, ['uid', 'duplicate_key', 'registered', 'duration', 'source_id', 'clip']);
    return {
        has_duplicates: duplicate_groups.length > 0,
        duplicate_group_count: duplicate_groups.length
    };
}

exports.getDuplicateGroups = async (user_uid = null) => {
    return await findDuplicateGroups(user_uid);
}

async function findDuplicateGroups(user_uid = null, projection_fields = null) {
    await backfillMissingDuplicateMetadata(user_uid);

    const filter_obj = {duplicate_key: {$ne: null}};
    if (shouldRestrictToUser(user_uid)) filter_obj['user_uid'] = user_uid;

    if (db_api.isUsingLocalDB()) {
        const files = await db_api.getRecords('files', filter_obj, false, null, null, projection_fields);
        return groupDuplicateFiles(files);
    }

    const duplicate_key_result = await db_api.aggregateRecords('files', [
        {$match: filter_obj},
        {$group: {
            _id: '$duplicate_key',
            count: {$sum: 1},
            newest_registered: {$max: '$registered'}
        }},
        {$match: {count: {$gt: 1}}},
        {$sort: {newest_registered: -1}}
    ]);
    const duplicate_keys = duplicate_key_result.map(result => result && result._id).filter(Boolean);
    if (duplicate_keys.length === 0) return [];

    const duplicate_files = await db_api.getRecords('files', {
        ...filter_obj,
        duplicate_key: {$in: duplicate_keys}
    }, false, null, null, projection_fields);
    return groupDuplicateFiles(duplicate_files);
}

async function ensureArchiveExistsForFile(file_obj = null) {
    if (!file_obj) return;

    const type = file_obj.isAudio ? 'audio' : 'video';
    let source_extractor = normalizeSourceValue(file_obj.source_extractor);
    let source_id = normalizeSourceValue(file_obj.source_id);
    if (!source_extractor || !source_id) {
        const info_json = file_obj.path ? utils.getJSON(file_obj.path, type) : null;
        const source_metadata = extractSourceMetadataFromInfo(info_json, type) || extractSourceMetadataFromUrl(file_obj.url, type);
        source_extractor = source_extractor || normalizeSourceValue(source_metadata && source_metadata.source_extractor);
        source_id = source_id || normalizeSourceValue(source_metadata && source_metadata.source_id);
    }
    if (!source_extractor || !source_id) return;

    const exists_in_archive = await archive_api.existsInArchive(source_extractor, source_id, type, file_obj.user_uid, file_obj.sub_id);
    if (!exists_in_archive) {
        await archive_api.addToArchive(source_extractor, source_id, type, file_obj.title, file_obj.user_uid, file_obj.sub_id);
    }
}

function normalizeDuplicateRemovalMode(removal_mode = 'newest') {
    return removal_mode === 'oldest' ? 'oldest' : 'newest';
}

exports.removeDuplicates = async (duplicate_key, removal_mode = 'newest', user_uid = null) => {
    const normalized_duplicate_key = normalizeSourceValue(duplicate_key);
    if (!normalized_duplicate_key) {
        return {success: false, removed_uids: []};
    }
    const normalized_removal_mode = normalizeDuplicateRemovalMode(removal_mode);

    const filter_obj = {duplicate_key: normalized_duplicate_key};
    if (shouldRestrictToUser(user_uid)) filter_obj['user_uid'] = user_uid;

    const duplicate_files = getCopiesInDuplicateGroup(await db_api.getRecords('files', filter_obj, false, {by: 'registered', order: 1}) || []);
    if (duplicate_files.length <= 1) {
        return {success: true, removed_uids: []};
    }

    const kept_file = normalized_removal_mode === 'oldest' ? duplicate_files[duplicate_files.length - 1] : duplicate_files[0];
    const files_to_remove = normalized_removal_mode === 'oldest' ? duplicate_files.slice(0, duplicate_files.length - 1) : duplicate_files.slice(1);
    const removed_uids = [];

    for (const file_obj of files_to_remove) {
        const removed = await exports.deleteFile(file_obj.uid, false, user_uid);
        if (removed) removed_uids.push(file_obj.uid);
    }

    await ensureArchiveExistsForFile(kept_file);
    return {
        success: removed_uids.length === files_to_remove.length,
        removed_uids: removed_uids
    };
}

exports.removeNewestDuplicates = async (duplicate_key, user_uid = null) => {
    return exports.removeDuplicates(duplicate_key, 'newest', user_uid);
}

/*************************************************
 * Clips downloaded before clips were marked, under
 * the name of the video they came from.
 *
 * Crop file kept the video's id, title and file
 * name, so the clip sat where the video would go,
 * and the video, downloaded after it, was named
 * [duplicate-...] instead. What still tells such a
 * clip apart is its record: Crop file was the one
 * thing that left a record shorter than the info
 * JSON beside it, which yt-dlp wrote for the whole
 * video. The media has to be that short too, so a
 * record that is only wrong is left alone.
 ************************************************/
async function getMisnamedClipInfo(file_obj = null) {
    if (!file_obj || !file_obj.path || isClipFile(file_obj)) return null;
    const type = file_obj.isAudio ? 'audio' : 'video';
    const json_path = findInfoJsonPath(file_obj.path, type);
    if (!json_path) return null;

    let info_json;
    try {
        info_json = await fs.readJSON(json_path);
    } catch {
        return null;
    }
    if (!isPlainObject(info_json) || getInfoClip(info_json) || info_json['_snip_source_path']) return null;
    if (!runsShorterThan(file_obj, info_json['duration'])) return null;

    const probed = utils.isServableMediaFile(file_obj.path, file_obj.user_uid) ? await transcoding_api.probeMedia(file_obj.path) : null;
    const media_duration = Number(probed && probed.format && probed.format.duration);
    return runsShorterThan({duration: media_duration}, info_json['duration']) ? info_json : null;
}

// The uids of the clips Rename clips would rename, leaving out those given.
exports.findMisnamedClips = async (excluded_uids = []) => {
    const excluded = new Set(excluded_uids);
    const files = await db_api.getRecords('files', null, false, null, null,
        ['uid', 'path', 'duration', 'isAudio', 'user_uid', 'source_id', 'clip']);
    const clip_uids = [];
    for (const file_obj of files || []) {
        if (excluded.has(file_obj.uid)) continue;
        if (await getMisnamedClipInfo(file_obj)) clip_uids.push(file_obj.uid);
    }
    return clip_uids;
}

// The range a clip was downloaded with, while its download is still in the list.
async function findClipDownloadRange(file_obj, info_json) {
    const downloads = await db_api.getRecords('download_queue', null, false, null, null, ['file_uids', 'options']);
    for (const download of downloads || []) {
        if (!Array.isArray(download.file_uids) || !download.file_uids.includes(file_obj.uid)) continue;
        const range = normalizeClipRange(download.options && download.options.cropFileSettings);
        if (!range) continue;
        const clip = resolveClipRange(range, info_json['duration']);
        if (clip.end !== null && codecs.durationsMatch(clip.end - clip.start, file_obj.duration)) return clip;
    }
    return null;
}

// A name beside the media that neither it nor any of its sidecars would collide with.
async function findFreeClipBase(media_path, sidecar_paths, label) {
    const media_base = path.resolve(utils.removeFileExtension(media_path));
    const media_extension = path.extname(media_path);
    for (let collision_index = 1; collision_index < 1000; collision_index++) {
        const disambiguator = collision_index === 1 ? '' : ` (${collision_index})`;
        const candidate_base = `${media_base} [${label}]${disambiguator}`;
        const candidate_paths = [`${candidate_base}${media_extension}`,
            ...sidecar_paths.map(sidecar_path => `${candidate_base}${sidecar_path.substring(media_base.length)}`)];
        const taken = await Promise.all(candidate_paths.map(candidate_path => fs.pathExists(candidate_path)));
        if (!taken.some(Boolean)) return candidate_base;
    }
    return null;
}

async function moveAll(moves) {
    const done = [];
    try {
        for (const [from, to] of moves) {
            await fs.move(from, to, {overwrite: false});
            done.push([from, to]);
        }
        return true;
    } catch (err) {
        for (const [from, to] of done.reverse()) {
            await fs.move(to, from, {overwrite: false}).catch(() => {});
        }
        logger.warn(`Could not move '${moves[done.length][0]}' to '${moves[done.length][1]}': ${err.message}`);
        return false;
    }
}

/*************************************************
 * A clip downloaded with Crop file kept the video
 * in the archive, which then refused the video.
 * The entry goes when the clip put it there: there
 * is no copy of the video in the same library, and
 * it was written as the clip was registered. One
 * written any later was a choice, a blacklisting.
 ************************************************/
const CLIP_ARCHIVE_ENTRY_WINDOW_MS = 60 * 1000;

async function removeArchiveEntryOfClip(file_obj, info_json, type) {
    const extractor = normalizeSourceValue(info_json['extractor']);
    const id = normalizeSourceValue(info_json['id']);
    const video_metadata = extractSourceMetadataFromInfo(info_json, type);
    if (!extractor || !id || !video_metadata) return;

    const filter_obj = {duplicate_key: video_metadata.duplicate_key};
    if (shouldRestrictToUser(file_obj.user_uid)) filter_obj['user_uid'] = file_obj.user_uid;
    const copies = (await db_api.getRecords('files', filter_obj)).filter(other_file => other_file.uid !== file_obj.uid
        && !isClipFile(other_file) && !runsShorterThan(other_file, info_json['duration']));
    if (copies.length > 0) return;

    const archive_item = await archive_api.getArchiveItem(extractor, id, type, file_obj.user_uid || null, file_obj.sub_id || null);
    if (!archive_item) return;
    if (Math.abs(Number(archive_item.timestamp) * 1000 - Number(file_obj.registered)) > CLIP_ARCHIVE_ENTRY_WINDOW_MS) return;
    await archive_api.removeFromArchive(extractor, id, type, file_obj.user_uid || null, file_obj.sub_id || null);
    logger.info(`Took ${extractor} ${id} out of the archive, which its clip '${file_obj.uid}' had put there.`);
}

/**
 * Gives a clip downloaded before clips were marked a clip's name, beside its sidecars, and
 * makes its record and info JSON a clip's. Resolves true once renamed, false when it could
 * not be, and null when it is no longer such a clip, as when it was renamed or deleted since.
 */
exports.renameMisnamedClip = async (uid) => {
    const file_obj = await db_api.getRecord('files', {uid: uid});
    const info_json = await getMisnamedClipInfo(file_obj);
    if (!info_json) return null;

    const type = file_obj.isAudio ? 'audio' : 'video';
    const records_on_path = await db_api.getRecords('files', {path: file_obj.path}, true);
    if (records_on_path > 1) {
        logger.warn(`Left the clip '${uid}' as it is: another record uses '${file_obj.path}'.`);
        return false;
    }

    const clip = await findClipDownloadRange(file_obj, info_json) || {start: null, end: null};
    const label = formatClipLabel('clip', clip, file_obj.duration);
    const media_path = path.resolve(file_obj.path);
    const media_base = path.resolve(utils.removeFileExtension(file_obj.path));
    const sidecar_paths = (await getExistingSidecarPaths(file_obj.path, type))
        .filter(sidecar_path => sidecar_path.startsWith(media_base) && sidecar_path !== media_path);
    const clip_base = await findFreeClipBase(file_obj.path, sidecar_paths, label);
    if (!clip_base) {
        logger.warn(`Left the clip '${uid}' as it is: no free name for it beside '${file_obj.path}'.`);
        return false;
    }

    const clip_media_path = `${clip_base}${path.extname(file_obj.path)}`;
    const moves = [[media_path, clip_media_path],
        ...sidecar_paths.map(sidecar_path => [sidecar_path, `${clip_base}${sidecar_path.substring(media_base.length)}`])];
    if (!await moveAll(moves)) return false;

    // Stored the way the record stored it, relative or not.
    const stored_path = path.isAbsolute(file_obj.path) ? clip_media_path : path.join(path.dirname(file_obj.path), path.basename(clip_media_path));
    const clip_info = buildClipInfo(info_json, 'clip', clip, file_obj.duration);
    const source_metadata = extractSourceMetadataFromInfo(clip_info, type);
    const moved_thumbnail = file_obj.thumbnailPath && moves.some(([from]) => from === path.resolve(file_obj.thumbnailPath));
    const updates = {
        path: stored_path,
        id: path.basename(utils.removeFileExtension(stored_path)),
        title: `${file_obj.title || info_json['title'] || path.basename(utils.removeFileExtension(file_obj.path))} [${label}]`,
        clip: clip,
        source_metadata_checked: true,
        ...(source_metadata ? {
            source_id: source_metadata.source_id,
            source_extractor: source_metadata.source_extractor,
            duplicate_key: source_metadata.duplicate_key
        } : {}),
        ...(moved_thumbnail ? {thumbnailPath: utils.getDownloadedThumbnail(stored_path)} : {})
    };
    if (!await db_api.updateRecord('files', {uid: uid}, updates)) {
        await moveAll(moves.map(([from, to]) => [to, from]).reverse());
        logger.warn(`Left the clip '${uid}' as it is: its record could not be updated.`);
        return false;
    }

    // Without it, a rebuild would take the clip for the video again.
    try {
        const clip_json_path = findInfoJsonPath(stored_path, type);
        if (clip_json_path) await fs.writeJSON(clip_json_path, clip_info);
    } catch (err) {
        logger.warn(`Renamed the clip '${uid}', but could not mark it as one in its info JSON: ${err.message}`);
    }

    try {
        await removeArchiveEntryOfClip(file_obj, info_json, type);
    } catch (err) {
        logger.warn(`Renamed the clip '${uid}', but could not check the archive for its video: ${err.message}`);
    }
    logger.info(`Renamed the clip '${file_obj.path}' to '${stored_path}'.`);
    return true;
}

/*************************************************
 * The file in the library that this info is: the
 * same video, or for a clip the same clip of it.
 *
 * A clip is never the video it came from, nor the
 * video one of its clips. Clips downloaded before
 * they were marked still carry the video's key,
 * and are known by running shorter than it. A clip
 * is found by its key alone: it shares its link
 * with the video and every other clip of it.
 ************************************************/
exports.findExistingDuplicateByInfo = async (info_obj = null, type = 'video', user_uid = null) => {
    const source_metadata = extractSourceMetadataFromInfo(info_obj, type);
    const scoped_filter = shouldRestrictToUser(user_uid) ? {user_uid: user_uid} : {};
    const looking_for_clip = !!getInfoClip(info_obj);
    const isSameKind = file_obj => looking_for_clip
        ? isClipFile(file_obj)
        : !isClipFile(file_obj) && !runsShorterThan(file_obj, info_obj && info_obj['duration']);

    if (source_metadata && source_metadata.duplicate_key) {
        const duplicate_matches = (await db_api.getRecords('files', {
            duplicate_key: source_metadata.duplicate_key,
            ...scoped_filter
        }, false, {by: 'registered', order: 1})).filter(isSameKind);
        if (duplicate_matches.length > 0) return hydrateFileSourceMetadata(duplicate_matches[0], true);
    }

    const fallback_url = normalizeSourceValue(info_obj && info_obj['webpage_url']);
    if (!fallback_url || looking_for_clip) return null;

    const url_matches = (await db_api.getRecords('files', {
        url: fallback_url,
        isAudio: type === 'audio',
        ...scoped_filter
    }, false, {by: 'registered', order: 1})).filter(isSameKind);
    if (url_matches.length === 0) return null;

    return hydrateFileSourceMetadata(url_matches[0], true);
}

/*************************************************
 * The links in a list that the library already
 * has, told from the links alone: by the source
 * and id a link carries, or by its being the link
 * a file was downloaded from. Anything else is
 * left to the duplicate check a download makes
 * once it has the link's info. A clip of a video
 * does not count as having the video.
 ************************************************/
exports.findLinksAlreadyInLibrary = async (urls = [], type = 'video', user_uid = null) => {
    const found_links = new Set();
    if (!Array.isArray(urls) || urls.length === 0) return found_links;

    const filter_obj = {isAudio: type === 'audio'};
    if (shouldRestrictToUser(user_uid)) filter_obj['user_uid'] = user_uid;

    // Compared without case, as a file's info and a link can spell the same source differently.
    const getSourceKey = (source_extractor, source_id) => `${String(source_extractor).toLowerCase()}:${source_id}`;
    const link_sources = new Map(urls.map(url => [url, extractSourceMetadataFromUrl(url, type)]));
    const source_ids = [...new Set([...link_sources.values()].filter(Boolean).map(source => source.source_id))];

    const file_source_keys = new Set();
    if (source_ids.length > 0) {
        const files_by_source = await db_api.getRecords('files', {...filter_obj, source_id: {$in: source_ids}},
            false, null, null, ['source_id', 'source_extractor', 'clip']);
        for (const file_obj of files_by_source) {
            if (!isClipFile(file_obj)) file_source_keys.add(getSourceKey(file_obj.source_extractor, file_obj.source_id));
        }
    }

    const files_by_url = await db_api.getRecords('files', {...filter_obj, url: {$in: urls}}, false, null, null, ['url', 'source_id', 'clip']);
    const file_urls = new Set(files_by_url.filter(file_obj => !isClipFile(file_obj)).map(file_obj => file_obj.url));

    for (const [url, source] of link_sources) {
        if (file_urls.has(url) || (source && file_source_keys.has(getSourceKey(source.source_extractor, source.source_id)))) {
            found_links.add(url);
        }
    }
    return found_links;
}

exports.registerFileDB = async (file_path, type, user_uid = null, category = null, sub_id = null, cropFileSettings = null, file_object = null, allow_missing_metadata = false, replace_uid = null) => {
    if (!file_object) file_object = generateFileObject(file_path, type);
    if (!file_object && allow_missing_metadata) file_object = await generateFallbackFileObject(file_path, type);
    if (!file_object) {
        logger.error(`Could not find associated JSON file for ${type} file ${file_path}`);
        return false;
    }

    const info_json = file_object.path ? utils.getJSON(file_object.path, type) : null;
    if (!file_object.source_metadata_checked) {
        const source_metadata = file_object.path ? extractSourceMetadataFromInfo(info_json, type) : extractSourceMetadataFromUrl(file_object.url, type);
        applySourceMetadataToFileObject(file_object, source_metadata, type);
    }

    // The fallback import already probed the file, so only a sidecar import gets here.
    if (file_object.vcodec === undefined && file_object.acodec === undefined) {
        Object.assign(file_object, await exports.readFileCodecs(file_object.path || file_path, type));
    }

    utils.fixVideoMetadataPerms(file_path, type);

    // add thumbnail path
    file_object['thumbnailPath'] = utils.getDownloadedThumbnail(file_path);

    // if category exists, only include essential info
    if (category) file_object['category'] = {name: category['name'], uid: category['uid']};

    // A clip's own info JSON already gives its length.
    const clip = getInfoClip(info_json);
    if (clip) {
        file_object['clip'] = clip;
    } else if (cropFileSettings) {
        file_object['duration'] = (cropFileSettings.cropFileEnd || file_object.duration) - cropFileSettings.cropFileStart;
    }

    if (user_uid) file_object['user_uid'] = user_uid;
    if (sub_id) file_object['sub_id'] = sub_id;

    const file_obj = replace_uid
        ? await replaceFileDB(file_object, replace_uid, user_uid)
        : await registerFileDBManual(file_object);

    if (sub_id && file_obj) {
        await exports.syncSubscriptionPlaylist(sub_id, user_uid, file_obj.uid);
    }

    // remove metadata JSON if needed
    if (!config_api.getConfigItem('ytdl_include_metadata')) {
        utils.deleteJSONFile(file_path, type)
    }

    return file_obj;
}

async function replaceFileDB(file_object, replace_uid, user_uid) {
    const existing_file = await exports.getVideo(replace_uid, user_uid);
    if (!existing_file || (existing_file.user_uid || null) !== user_uid
        || existing_file.isAudio !== file_object.isAudio
        || normalizeMediaBasePath(existing_file.path) === normalizeMediaBasePath(file_object.path)
        || !utils.isServableMediaFile(file_object.path, user_uid) || file_object.size <= 0) return false;
    const hydrated_file = await hydrateFileSourceMetadata(existing_file, true);
    if (!hydrated_file.duplicate_key || hydrated_file.duplicate_key !== file_object.duplicate_key) return false;

    // Only downloaded metadata changes. Keep the identity and library state that other records reference.
    const updates = {...file_object};
    for (const key of ['favorite', 'category', 'user_uid', 'sub_id']) delete updates[key];
    const old_path = existing_file.path;
    const replacement = {...existing_file, ...updates};
    if (!await db_api.updateRecord('files', {uid: replace_uid}, updates)) return false;

    // Legacy duplicate records can point to the same media. Leave it while another record uses it.
    const files = await db_api.getRecords('files', null, false, null, null, ['path']);
    const old_path_in_use = files.some(file => normalizeMediaBasePath(file.path) === normalizeMediaBasePath(old_path));
    if (!old_path_in_use) {
        try {
            if (!await deleteMediaAndSidecars(old_path, existing_file.isAudio ? 'audio' : 'video', [], user_uid)) {
                logger.warn(`Replaced file '${replace_uid}', but could not remove all of its old media and sidecars.`);
            }
        } catch (err) {
            logger.warn(`Replaced file '${replace_uid}', but could not remove its old media: ${err.message}`);
        }
    }
    return replacement;
}

/*************************************************
 * The codecs of a library file, for its record.
 *
 * Read from the file itself first: the sidecar
 * only says what yt-dlp fetched, and a crop or a
 * --recode-video in custom args can have changed
 * it since. The sidecar is the fallback for when
 * ffprobe cannot run at all.
 *
 * Resolves {} when neither can tell, so the record
 * is left without codec fields and the Codec
 * discovery task tries again later.
 ************************************************/
exports.readFileCodecs = async (file_path, type) => {
    // ffprobe is only worth spawning for a file we are allowed to read in the first place.
    const probed = file_path && utils.isServableMediaFile(file_path) ? await transcoding_api.probeMedia(file_path) : null;
    if (probed && probed.streams.length > 0) return codecs.readCodecsFromProbe(probed);
    return codecs.readCodecsFromInfo(file_path ? utils.getJSON(file_path, type) : null) || {};
}

// A snip shorter than this is almost certainly a mis-drag rather than an intentional
// selection, and ffmpeg can emit a zero-frame file for a sub-frame range.
const MIN_SNIP_DURATION_SECONDS = 1;
exports.MIN_SNIP_DURATION_SECONDS = MIN_SNIP_DURATION_SECONDS;

function formatSnipTimestamp(seconds) {
    const total_seconds = Math.max(0, Math.floor(Number(seconds) || 0));
    const hours = Math.floor(total_seconds / 3600);
    const minutes = Math.floor((total_seconds % 3600) / 60);
    const remaining_seconds = total_seconds % 60;
    const padded_minutes = String(minutes).padStart(2, '0');
    const padded_seconds = String(remaining_seconds).padStart(2, '0');
    return hours > 0 ? `${hours}.${padded_minutes}.${padded_seconds}` : `${padded_minutes}.${padded_seconds}`;
}

/**
 * Pick a path for the snip next to its source and claim it. Staying in the same directory
 * keeps the snip inside whatever per-user or per-subscription folder the source lives in,
 * which is what the rest of the file APIs assume.
 *
 * The path is reserved by creating the file exclusively rather than just testing for
 * absence, so two snips of the same range running at once cannot pick the same name and
 * clobber each other's sidecars. ffmpeg is invoked with -y and overwrites the placeholder.
 */
function generateSnipPath(source_path, start, end) {
    const parsed_source = path.parse(source_path);
    const suffix = ` [snip ${formatSnipTimestamp(start)}-${formatSnipTimestamp(end)}]`;

    for (let collision_index = 1; collision_index < 1000; collision_index++) {
        const disambiguator = collision_index === 1 ? '' : ` (${collision_index})`;
        const candidate_path = path.join(parsed_source.dir, `${parsed_source.name}${suffix}${disambiguator}${parsed_source.ext}`);
        try {
            fs.closeSync(fs.openSync(candidate_path, 'wx'));
            return candidate_path;
        } catch (e) {
            if (e.code !== 'EEXIST') throw e;
        }
    }
    return null;
}

/**
 * Rebuild an info JSON from the file's database record. Sidecars are deleted on download
 * when ytdl_include_metadata is off, so the source of a snip often has no JSON to copy.
 */
function buildInfoJsonFromRecord(source_file) {
    if (!source_file) return null;

    // The DB stores upload_date already formatted as YYYY-MM-DD, but registerFileDB runs
    // it back through formatDateString, which expects the raw YYYYMMDD form.
    const stored_upload_date = typeof source_file['upload_date'] === 'string' ? source_file['upload_date'] : '';
    const raw_upload_date = stored_upload_date.replace(/-/g, '');

    return {
        id: source_file['source_id'] || source_file['id'] || null,
        title: source_file['title'] || source_file['id'] || 'Snip',
        webpage_url: source_file['url'] || '',
        uploader: source_file['uploader'] || '',
        upload_date: raw_upload_date.length === 8 ? raw_upload_date : '',
        description: source_file['description'] || '',
        view_count: source_file['view_count'] || 0,
        height: source_file['height'] ?? null,
        abr: source_file['abr'] ?? null,
        thumbnail: source_file['thumbnailURL'] || '',
        duration: source_file['duration'] || 0,
        extractor: source_file['source_extractor'] || undefined
    };
}

/**
 * Write the snip's info JSON next to it so registerFileDB can build a full file object.
 * Prefers the source's own sidecar and falls back to its database record. It is a clip's,
 * with an id of its own, so the snip does not land in the same duplicate group as the file
 * it came from.
 */
function writeSnipInfoJson(source_path, snip_path, type, start, end, source_file = null) {
    const source_json = utils.getJSON(source_path, type) || buildInfoJsonFromRecord(source_file);
    if (!source_json) return false;

    const snip_json = buildClipInfo(source_json, 'snip', {start, end});
    snip_json['_snip_source_path'] = source_path;

    const snip_json_path = `${utils.removeFileExtension(snip_path)}.info.json`;
    fs.writeFileSync(snip_json_path, JSON.stringify(snip_json));
    return true;
}

function copySnipThumbnail(source_path, snip_path) {
    const source_thumbnail = utils.getDownloadedThumbnail(source_path);
    if (!source_thumbnail) return;
    const thumbnail_ext = path.extname(source_thumbnail);
    try {
        fs.copySync(source_thumbnail, `${utils.removeFileExtension(snip_path)}${thumbnail_ext}`);
    } catch (e) {
        // A snip without a thumbnail is still usable.
        logger.warn(`Could not copy thumbnail for snip of '${source_path}': ${e.message}`);
    }
}

/**
 * Check a requested snip range on its own, without needing the file record. Returns
 * {valid, error} so the caller can surface the reason to the user.
 */
exports.validateSnipRange = (start, end, source_duration = null) => {
    const numeric_start = Number(start);
    const numeric_end = Number(end);
    if (!Number.isFinite(numeric_start) || !Number.isFinite(numeric_end)) {
        return {valid: false, error: 'Snip range must be numeric'};
    }
    if (numeric_start < 0) return {valid: false, error: 'Snip cannot start before the beginning of the file'};
    if (numeric_end - numeric_start < MIN_SNIP_DURATION_SECONDS) {
        return {valid: false, error: `Snip must be at least ${MIN_SNIP_DURATION_SECONDS} second(s) long`};
    }

    const numeric_duration = Number(source_duration);
    if (Number.isFinite(numeric_duration) && numeric_duration > 0 && numeric_start >= numeric_duration) {
        return {valid: false, error: 'Snip cannot start after the end of the file'};
    }

    return {valid: true, error: null};
}

/**
 * Produce a new file containing only [start, end) of an existing file. The source file is
 * left untouched.
 * @param {string} file_uid uid of the file to snip
 * @param {number} start seconds
 * @param {number} end seconds
 * @param {string} [user_uid] restricts lookup to this user when multi-user mode is on
 * @param {function} [on_progress] called with a 0-100 percentage
 * @returns {object} {success, error, file}
 */
exports.snipFile = async (file_uid, start, end, user_uid = null, on_progress = null) => {
    const source_file = await exports.getVideo(file_uid, user_uid);
    if (!source_file) return {success: false, error: 'File could not be found'};

    const numeric_start = Number(start);
    const numeric_end = Number(end);
    const range_check = exports.validateSnipRange(numeric_start, numeric_end, source_file['duration']);
    if (!range_check.valid) return {success: false, error: range_check.error};

    const source_path = source_file['path'];
    if (!source_path || !fs.existsSync(source_path)) {
        return {success: false, error: 'Source file is missing from disk'};
    }

    const type = source_file['isAudio'] ? 'audio' : 'video';
    const ext = path.extname(source_path);
    const snip_path = generateSnipPath(source_path, numeric_start, numeric_end);
    if (!snip_path) return {success: false, error: 'Could not find a free filename for the snip'};

    const snip_success = await utils.snipFile(source_path, snip_path, numeric_start, numeric_end, ext, on_progress);
    if (!snip_success) return {success: false, error: 'Failed to snip file'};

    if (!writeSnipInfoJson(source_path, snip_path, type, numeric_start, numeric_end, source_file)) {
        // Without metadata registerFileDB cannot build a file object, so clean up rather
        // than leaving an orphaned media file on disk.
        fs.removeSync(snip_path);
        return {success: false, error: 'Source file is missing its metadata, so it cannot be snipped'};
    }
    copySnipThumbnail(source_path, snip_path);

    // cropFileSettings is what registerFileDB uses to derive the trimmed duration.
    const file_obj = await exports.registerFileDB(snip_path, type, source_file['user_uid'] || null, source_file['category'] || null, source_file['sub_id'] || null, {cropFileStart: numeric_start, cropFileEnd: numeric_end});
    if (!file_obj) {
        fs.removeSync(snip_path);
        return {success: false, error: 'Failed to register the snipped file'};
    }

    logger.info(`Created snip '${file_obj['uid']}' from '${file_uid}' covering ${numeric_start}s-${numeric_end}s.`);
    return {success: true, file: file_obj};
}

async function registerFileDBManual(file_object) {
    // add additional info
    file_object['uid'] = uuid();
    file_object['share_id'] = share_links.generateShareId();
    file_object['registered'] = Date.now();
    const path_object = path.parse(file_object['path']);
    file_object['path'] = path.format(path_object);

    await db_api.insertRecordIntoTable('files', file_object, {path: file_object['path']})

    return file_object;
}

function generateFileObject(file_path, type) {
    const jsonobj = utils.getJSON(file_path, type);
    if (!jsonobj) {
        return null;
    }
    // Use file_path directly rather than jsonobj['_filename']: _filename is set at download
    // time and can be stale (wrong container path, files moved, post-processing renamed the
    // file, etc.). file_path is the path we just confirmed exists on disk.
    const true_file_path = getExistingMediaPath(file_path, type);
    let stats;
    try {
        stats = fs.statSync(true_file_path);
    } catch (e) {
        logger.error(`Could not stat ${true_file_path}: ${e.message}`);
        return null;
    }

    const file_id = utils.removeFileExtension(path.basename(file_path));
    const title = jsonobj.title;
    const url = jsonobj.webpage_url;
    const uploader = jsonobj.uploader;
    const upload_date = utils.formatDateString(jsonobj.upload_date);

    const size = stats.size;

    const thumbnail = jsonobj.thumbnail;
    const sponsorblock_cut_ranges = normalizeSponsorBlockCutRanges(jsonobj);
    const duration = getSponsorBlockAdjustedDuration(jsonobj.duration, sponsorblock_cut_ranges);
    const isaudio = type === 'audio';
    const description = jsonobj.description;
    const source_metadata = extractSourceMetadataFromInfo(jsonobj, type);
    const file_obj = new utils.File(file_id, title, thumbnail, isaudio, duration, url, uploader, size, true_file_path, upload_date, description, jsonobj.view_count, jsonobj.height, jsonobj.abr, source_metadata && source_metadata.source_id, source_metadata && source_metadata.source_extractor, source_metadata && source_metadata.duplicate_key);
    file_obj.source_metadata_checked = true;
    return file_obj;
}

/*************************************************
 * The URL a download was made from, as written
 * into the container by yt-dlp's --add-metadata.
 *
 * mp4 stores it as 'purl', mkv and webm as 'PURL'
 * -- probeMedia lower-cases the keys, so only the
 * spelling differs here. 'comment' is the fallback
 * because yt-dlp writes the URL there too, and it
 * survives an mp4 muxed without use_metadata_tags,
 * where 'purl' is dropped.
 ************************************************/
function extractUrlFromContainerTags(tags = {}) {
    for (const tag_name of ['purl', 'comment', 'www']) {
        const value = tags[tag_name];
        if (typeof value !== 'string') continue;
        const trimmed = value.trim();
        // A comment is free text, so it only counts when the whole tag is one URL.
        if (/^https?:\/\/\S+$/i.test(trimmed)) return trimmed;
    }
    return '';
}
exports.extractUrlFromContainerTags = extractUrlFromContainerTags;

/*************************************************
 * yt-dlp writes the upload date as YYYYMMDD, but
 * a file that came from somewhere else can carry
 * anything, and ISO timestamps are common.
 ************************************************/
function normalizeContainerDate(raw_date = '') {
    const trimmed = typeof raw_date === 'string' ? raw_date.trim() : '';
    if (!trimmed) return null;

    if (/^\d{8}$/.test(trimmed)) return utils.formatDateString(trimmed);
    const iso_match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso_match) return `${iso_match[1]}-${iso_match[2]}-${iso_match[3]}`;
    return null;
}
exports.normalizeContainerDate = normalizeContainerDate;

/*************************************************
 * What the file itself can tell us when no
 * .info.json sits beside it.
 *
 * ffprobe covers duration and height for free,
 * and anything this app downloaded also carries
 * its own source URL, title and uploader, because
 * downloads run with --add-metadata.
 ************************************************/
async function recoverMetadataFromMedia(true_file_path, type) {
    const probed = await transcoding_api.probeMedia(true_file_path);
    if (!probed) return null;

    const tags = probed.tags || {};
    const video_stream = probed.streams.find(stream => stream.codec_type === 'video') || null;
    const duration = Number(probed.format && probed.format.duration);
    const height = video_stream && Number(video_stream.height);

    const url = extractUrlFromContainerTags(tags);
    return {
        url,
        title: typeof tags.title === 'string' && tags.title.trim() ? tags.title.trim() : '',
        uploader: typeof tags.artist === 'string' && tags.artist.trim() ? tags.artist.trim() : '',
        description: typeof tags.description === 'string' ? tags.description : '',
        upload_date: normalizeContainerDate(tags.date),
        duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
        // An audio file has no meaningful height, and a video one reports it per stream.
        height: type === 'audio' || !Number.isFinite(height) || height <= 0 ? null : height,
        source_metadata: url ? extractSourceMetadataFromUrl(url, type) : null,
        codecs: codecs.readCodecsFromProbe(probed)
    };
}

async function generateFallbackFileObject(file_path, type) {
    const true_file_path = getExistingMediaPath(file_path, type);
    let stats;
    try {
        stats = fs.statSync(true_file_path);
    } catch (e) {
        logger.error(`Could not stat ${true_file_path}: ${e.message}`);
        return null;
    }

    const file_id = utils.removeFileExtension(path.basename(true_file_path));
    const isaudio = type === 'audio';

    // ffprobe is only worth spawning for a file we are allowed to read in the first place.
    const recovered = utils.isServableMediaFile(true_file_path)
        ? await recoverMetadataFromMedia(true_file_path, type)
        : null;

    // Without a real upload date, the file's own mtime is the closest thing to when the
    // video is from. `registered` keeps meaning when it entered the library.
    const upload_date = (recovered && recovered.upload_date)
        || utils.formatDateString(formatMtimeAsDateString(stats.mtime));

    const source_metadata = recovered && recovered.source_metadata;
    const file_obj = new utils.File(
        file_id,
        (recovered && recovered.title) || file_id,
        '',
        isaudio,
        (recovered && recovered.duration) || 0,
        (recovered && recovered.url) || '',
        (recovered && recovered.uploader) || '',
        stats.size,
        true_file_path,
        upload_date,
        (recovered && recovered.description) || '',
        0,
        (recovered && recovered.height) || null,
        null,
        source_metadata && source_metadata.source_id,
        source_metadata && source_metadata.source_extractor,
        source_metadata && source_metadata.duplicate_key
    );
    file_obj.source_metadata_checked = true;
    // Still the handle the repair task filters on, so it only stays true when the file told
    // us nothing usable either.
    file_obj.imported_without_metadata = !(recovered && (recovered.url || recovered.title || recovered.duration));
    if (recovered) Object.assign(file_obj, recovered.codecs);
    return file_obj;
}

function formatMtimeAsDateString(mtime) {
    const date = mtime instanceof Date ? mtime : new Date(mtime);
    if (Number.isNaN(date.getTime())) return '';
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${date.getFullYear()}${month}${day}`;
}

exports.importUnregisteredFiles = async () => {
    const imported_files = [];
    const dirs_to_check = await getFileDirectoriesToCheck();
    const registered_file_paths = await getRegisteredFilePathSet();

    // run through check list and check each file to see if it's missing from the db
    for (let i = 0; i < dirs_to_check.length; i++) {
        const dir_to_check = dirs_to_check[i];
        // recursively get all files in dir's path
        const files = await getDownloadedMediaPathsByType(dir_to_check.basePath, dir_to_check.type);

        for (let j = 0; j < files.length; j++) {
            const file_path = files[j];

            try {
                const normalized_file_path = normalizePathForComparison(file_path);
                if (!registered_file_paths.has(normalized_file_path)) {
                    const file_obj = await exports.registerFileDB(file_path, dir_to_check.type, dir_to_check.user_uid, null, dir_to_check.sub_id, null, null, true);
                    if (file_obj) {
                        imported_files.push(file_obj['uid']);
                        registered_file_paths.add(normalizePathForComparison(file_obj.path || file_path));
                        logger.verbose(`Added discovered file to the database: ${file_obj.id}`);
                    } else {
                        logger.error(`Failed to import ${file_path} automatically.`);
                    }
                }
            } catch (e) {
                logger.error(`Unexpected error importing ${file_path}: ${e.message}`);
            }
        }
    }
    return imported_files;
}

exports.addMetadataPropertyToDB = async (property_key) => {
    try {
        const dirs_to_check = await db_api.getFileDirectoriesAndDBs();
        const update_obj = {};
        for (let i = 0; i < dirs_to_check.length; i++) {
            const dir_to_check = dirs_to_check[i];

            // recursively get all files in dir's path
            const files = await utils.getDownloadedFilesByType(dir_to_check.basePath, dir_to_check.type, true);
            for (let j = 0; j < files.length; j++) {
                const file = files[j];
                if (file[property_key]) {
                    update_obj[file.uid] = {[property_key]: file[property_key]};
                }
            }
        }

        return await db_api.bulkUpdateRecordsByKey('files', 'uid', update_obj);
    } catch(err) {
        logger.error(err);
        return false;
    }
}

exports.createPlaylist = async (playlist_name, uids, user_uid = null) => {
    const first_video = await exports.getVideo(uids[0], user_uid);
    if (!first_video) return null;
    const thumbnailToUse = first_video['thumbnailURL'];

    let new_playlist = {
        name: playlist_name,
        uids: uids,
        id: uuid(),
        share_id: share_links.generateShareId(),
        thumbnailURL: thumbnailToUse,
        registered: Date.now(),
        randomize_order: false
    };

    new_playlist.user_uid = user_uid ? user_uid : undefined;

    // One read of its files, for how long it runs and whether they are all audio.
    const file_objs = await exports.getVideosByUIDs(uids, user_uid);
    new_playlist.duration = await exports.calculatePlaylistDuration(new_playlist, file_objs);
    new_playlist.audio_only = allAudio(file_objs);

    await db_api.insertRecordIntoTable('playlists', new_playlist);

    return new_playlist;
}

function getFileSourceId(file_obj = null) {
    if (!file_obj) return null;
    if (file_obj['source_id']) return String(file_obj['source_id']);
    const source_metadata = extractSourceMetadataFromUrl(file_obj['url'], file_obj['isAudio'] ? 'audio' : 'video');
    return source_metadata ? source_metadata.source_id : null;
}

/*************************************************
 * A channel's own playlists, as playlists here:
 * one each, in the channel's order, holding
 * whichever of its videos have been downloaded.
 * The subscription keeps the ids from its last
 * check. A playlist is made once it has a video
 * to hold, and each is set to the channel's order
 * whenever a video of it arrives.
 ************************************************/
async function syncSubscriptionChannelPlaylists(subscription, user_uid = null, file_uid = null) {
    const channel_playlists = subscription['retrieve_channel_playlists'] === true && Array.isArray(subscription['channel_playlists'])
        ? subscription['channel_playlists'].filter(channel_playlist => channel_playlist && channel_playlist.id && Array.isArray(channel_playlist.video_ids))
        : [];
    if (channel_playlists.length === 0) return;

    if (file_uid) {
        const source_id = getFileSourceId(await exports.getVideo(file_uid, user_uid));
        if (!source_id || !channel_playlists.some(channel_playlist => channel_playlist.video_ids.includes(source_id))) return;
    }

    const files_filter = {sub_id: subscription.id};
    const playlist_filter = {source_sub_id: subscription.id};
    if (shouldRestrictToUser(user_uid)) {
        files_filter['user_uid'] = user_uid;
        playlist_filter['user_uid'] = user_uid;
    }
    const [subscription_files, stored_playlists] = await Promise.all([
        db_api.getRecords('files', files_filter),
        db_api.getRecords('playlists', playlist_filter)
    ]);
    const uid_by_source_id = new Map();
    for (const file of subscription_files) {
        const source_id = getFileSourceId(file);
        if (source_id && !uid_by_source_id.has(source_id)) uid_by_source_id.set(source_id, file.uid);
    }

    for (const channel_playlist of channel_playlists) {
        const uids = [...new Set(channel_playlist.video_ids.map(video_id => uid_by_source_id.get(video_id)).filter(Boolean))];
        const playlist = stored_playlists.find(stored_playlist => stored_playlist['source_playlist_id'] === channel_playlist.id);
        if (!playlist) {
            if (uids.length === 0) continue;
            const created_playlist = await exports.createPlaylist(channel_playlist.title || channel_playlist.id, uids, user_uid);
            if (created_playlist) {
                await db_api.updateRecord('playlists', {id: created_playlist.id}, {source_sub_id: subscription.id, source_playlist_id: channel_playlist.id});
            }
            continue;
        }

        const stored_uids = Array.isArray(playlist['uids']) ? playlist['uids'] : [];
        if (stored_uids.length === uids.length && stored_uids.every((uid, index) => uid === uids[index])) continue;
        playlist['uids'] = uids;
        await exports.updatePlaylist(playlist, user_uid);
    }
}

async function syncSubscriptionPlaylist(sub_id, user_uid = null, file_uid = null) {
    const subscription_filter = {id: sub_id};
    if (shouldRestrictToUser(user_uid)) subscription_filter['user_uid'] = user_uid;
    const subscription = await db_api.getRecord('subscriptions', subscription_filter);
    if (!subscription || !subscription['name']) return null;
    await syncSubscriptionChannelPlaylists(subscription, user_uid, file_uid);
    if (subscription['auto_create_playlist'] !== true) return null;

    // The subscription's own playlist, as opposed to those copied from the channel.
    const playlist_filter = {source_sub_id: sub_id};
    if (shouldRestrictToUser(user_uid)) playlist_filter['user_uid'] = user_uid;
    let playlist = (await db_api.getRecords('playlists', playlist_filter)).find(stored_playlist => !stored_playlist['source_playlist_id']) || null;

    if (playlist && file_uid) {
        const stored_uids = Array.isArray(playlist['uids']) ? playlist['uids'] : [];
        const existing_files = await exports.getVideosByUIDs(stored_uids, user_uid);
        const existing_uids = new Set(existing_files.map(file => file.uid));
        playlist['uids'] = stored_uids.filter(uid => existing_uids.has(uid));
        if (playlist['uids'].includes(file_uid) && playlist['uids'].length === stored_uids.length) return playlist;
        if (playlist['uids'].includes(file_uid)) {
            return await exports.updatePlaylist(playlist, user_uid) ? playlist : null;
        }
        playlist['uids'].push(file_uid);
        return await exports.updatePlaylist(playlist, user_uid) ? playlist : null;
    }

    const files_filter = {sub_id: sub_id};
    if (shouldRestrictToUser(user_uid)) files_filter['user_uid'] = user_uid;
    const subscription_files = await db_api.getRecords('files', files_filter, false, {by: 'registered', order: 1});
    if (subscription_files.length === 0) return playlist;

    if (!playlist) {
        playlist = await exports.createPlaylist(subscription['name'], subscription_files.map(file => file.uid), user_uid);
        if (!playlist) return null;
        playlist['source_sub_id'] = sub_id;
        await db_api.updateRecord('playlists', {id: playlist.id}, {source_sub_id: sub_id});
        return playlist;
    }

    const stored_uids = Array.isArray(playlist['uids']) ? playlist['uids'] : [];
    const playlist_files = await exports.getVideosByUIDs(stored_uids, user_uid);
    const valid_playlist_uids = new Set(playlist_files.map(file => file.uid));
    const merged_uids = stored_uids.filter(uid => valid_playlist_uids.has(uid));
    let playlist_changed = merged_uids.length !== stored_uids.length;
    const existing_uids = new Set(merged_uids);
    for (const file of subscription_files) {
        if (!existing_uids.has(file.uid)) {
            existing_uids.add(file.uid);
            merged_uids.push(file.uid);
            playlist_changed = true;
        }
    }
    if (!playlist_changed) return playlist;

    playlist['uids'] = merged_uids;
    return await exports.updatePlaylist(playlist, user_uid) ? playlist : null;
}

async function queueSubscriptionPlaylistWork(sub_id, user_uid, work) {
    const sync_key = `${user_uid || ''}:${sub_id}`;
    const previous_sync = subscription_playlist_syncs.get(sync_key) || Promise.resolve();
    const current_sync = previous_sync
        .catch(() => null)
        .then(work);
    subscription_playlist_syncs.set(sync_key, current_sync);

    try {
        return await current_sync;
    } finally {
        if (subscription_playlist_syncs.get(sync_key) === current_sync) {
            subscription_playlist_syncs.delete(sync_key);
        }
    }
}

async function cleanupSubscriptionPlaylists(sub_id, user_uid = null, source_file_uids = null) {
    const playlist_filter = {source_sub_id: sub_id};
    if (shouldRestrictToUser(user_uid)) playlist_filter['user_uid'] = user_uid;
    const playlists = await db_api.getRecords('playlists', playlist_filter);
    if (playlists.length === 0) return true;

    if (!Array.isArray(source_file_uids)) {
        const files_filter = {sub_id: sub_id};
        if (shouldRestrictToUser(user_uid)) files_filter['user_uid'] = user_uid;
        source_file_uids = (await db_api.getRecords('files', files_filter)).map(file => file.uid);
    }
    const source_uid_set = new Set(source_file_uids);
    let success = true;

    for (const playlist of playlists) {
        const stored_uids = Array.isArray(playlist['uids']) ? playlist['uids'] : [];
        const remaining_candidates = stored_uids.filter(uid => !source_uid_set.has(uid));
        const remaining_files = await exports.getVideosByUIDs(remaining_candidates, user_uid);
        const remaining_uid_set = new Set(remaining_files.map(file => file.uid));
        const remaining_uids = remaining_candidates.filter(uid => remaining_uid_set.has(uid));
        const stored_playlist_filter = {id: playlist.id};
        if (shouldRestrictToUser(user_uid)) stored_playlist_filter['user_uid'] = user_uid;

        if (remaining_uids.length === 0) {
            success = await db_api.removeRecord('playlists', stored_playlist_filter) && success;
            continue;
        }

        playlist['uids'] = remaining_uids;
        if (!(await exports.updatePlaylist(playlist, user_uid))) {
            success = false;
            continue;
        }

        const thumbnail_url = remaining_files[0] && remaining_files[0]['thumbnailURL'];
        if (thumbnail_url !== undefined) {
            success = await db_api.updateRecord('playlists', stored_playlist_filter, {thumbnailURL: thumbnail_url}) && success;
        }
        success = await db_api.removePropertyFromRecord('playlists', stored_playlist_filter, {source_sub_id: true}) && success;
    }

    return success;
}

exports.syncSubscriptionPlaylist = async (sub_id, user_uid = null, file_uid = null) => {
    if (!sub_id) return null;

    // Downloads for one subscription can finish concurrently. Serialize only this
    // subscription's updates so two completions cannot create duplicate playlists or
    // overwrite each other's appended uid. Teardown uses the same queue so an in-flight
    // completion cannot recreate a playlist after unsubscribe cleanup.
    try {
        return await queueSubscriptionPlaylistWork(
            sub_id,
            user_uid,
            () => syncSubscriptionPlaylist(sub_id, user_uid, file_uid)
        );
    } catch (err) {
        logger.error(`Failed to sync the automatic playlist for subscription ${sub_id}: ${err.message}`);
        return null;
    }
}

exports.cleanupSubscriptionPlaylists = async (sub_id, user_uid = null, source_file_uids = null) => {
    if (!sub_id) return true;

    try {
        return await queueSubscriptionPlaylistWork(
            sub_id,
            user_uid,
            () => cleanupSubscriptionPlaylists(sub_id, user_uid, source_file_uids)
        );
    } catch (err) {
        logger.error(`Failed to clean up automatic playlists for subscription ${sub_id}: ${err.message}`);
        return false;
    }
}

exports.getPlaylist = async (playlist_id, user_uid = null, require_sharing = false) => {
    const playlist_filter = {id: playlist_id};
    if (shouldRestrictToUser(user_uid)) playlist_filter['user_uid'] = user_uid;
    let playlist = await db_api.getRecord('playlists', playlist_filter);

    if (!playlist) {
        playlist = await db_api.getRecord('categories', {uid: playlist_id});
        if (playlist) {
            const files_filter = {'category.uid': playlist_id};
            if (shouldRestrictToUser(user_uid)) files_filter['user_uid'] = user_uid;
            const uids = (await db_api.getRecords('files', files_filter)).map(file => file.uid);
            playlist['uids'] = uids;
            playlist['auto'] = true;
        }
    }

    // converts playlists to new UID-based schema
    if (playlist && playlist['fileNames'] && !playlist['uids']) {
        playlist['uids'] = [];
        logger.verbose(`Converting playlist ${playlist['name']} to new UID-based schema.`);
        for (let i = 0; i < playlist['fileNames'].length; i++) {
            const fileName = playlist['fileNames'][i];
            const uid = await exports.getVideoUIDByID(fileName, user_uid);
            if (uid) playlist['uids'].push(uid);
            else logger.warn(`Failed to convert file with name ${fileName} to its UID while converting playlist ${playlist['name']} to the new UID-based schema. The original file is likely missing/deleted and it will be skipped.`);
        }
        exports.updatePlaylist(playlist, user_uid);
    }

    // prevent unauthorized users from accessing the file info
    if (require_sharing && (!playlist || !playlist['sharingEnabled'])) return null;

    return playlist;
}

/*************************************************
 * A playlist is shown with the cover art of the
 * file it plays first. It used to keep a copy of
 * that file's thumbnail URL from the day it was
 * made: the site's address, which can stop
 * working, or the 'local' a file with generated
 * art carries, which is no address at all. Neither
 * followed a change of order or new art.
 *
 * So the cover is borrowed when playlists are read,
 * the way a category's is: the file's uid names it
 * and the thumbnail endpoint serves that file's own
 * art. The stored URL is left for a first file with
 * no art of its own.
 ************************************************/
exports.withPlaylistCovers = async (playlists = [], user_uid = null) => {
    if (!Array.isArray(playlists) || playlists.length === 0) return [];
    const firstUid = playlist => Array.isArray(playlist?.uids) ? playlist.uids[0] : null;
    const first_files = await exports.getVideosByUIDs([...new Set(playlists.map(firstUid).filter(Boolean))], user_uid);
    const file_by_uid = new Map(first_files.map(file_obj => [file_obj.uid, file_obj]));
    const isAddress = url => typeof url === 'string' && url !== '' && url !== 'local';

    return playlists.map(playlist => {
        // A copy: the local database hands out the records it stores.
        const shown = {...playlist};
        const first_file = file_by_uid.get(firstUid(playlist));
        if (first_file && first_file.thumbnailPath) {
            shown.thumbnailPath = first_file.thumbnailPath;
            shown.thumbnailFileUid = first_file.uid;
            shown.thumbnail_updated_at = first_file.thumbnail_updated_at;
            // A card shows art only when there is a URL, then loads the endpoint instead.
            shown.thumbnailURL = first_file.thumbnailURL || shown.thumbnailURL || 'local';
        } else {
            const url = first_file && isAddress(first_file.thumbnailURL) ? first_file.thumbnailURL : shown.thumbnailURL;
            shown.thumbnailURL = isAddress(url) ? url : '';
        }
        return shown;
    });
}

// Whether a playlist of these files is all audio. One with none is not.
function allAudio(file_objs) {
    return file_objs.length > 0 && file_objs.every(file_obj => file_obj.isAudio === true);
}

/*************************************************
 * Works out audio_only for these playlists from
 * one read of their files, and stores it where it
 * changed. Resolves it by playlist id.
 ************************************************/
async function storeAudioOnly(playlists, user_uid = null) {
    const uids = [...new Set(playlists.flatMap(playlist => Array.isArray(playlist.uids) ? playlist.uids : []))];
    const filter_obj = {uid: {$in: uids}};
    if (shouldRestrictToUser(user_uid)) filter_obj['user_uid'] = user_uid;
    const files = uids.length > 0 ? await db_api.getRecords('files', filter_obj, false, null, null, ['uid', 'isAudio']) : [];
    const file_by_uid = new Map(files.map(file_obj => [file_obj.uid, file_obj]));

    const audio_only_by_id = new Map();
    for (const playlist of playlists) {
        const present = (Array.isArray(playlist.uids) ? playlist.uids : []).map(uid => file_by_uid.get(uid)).filter(Boolean);
        const audio_only = allAudio(present);
        audio_only_by_id.set(playlist.id, audio_only);
        if (playlist.audio_only !== audio_only) await db_api.updateRecord('playlists', {id: playlist.id}, {audio_only});
    }
    return audio_only_by_id;
}

/*************************************************
 * Each playlist with audio_only, whether every
 * file of it is audio. It is kept on the playlist,
 * set whenever its files change, so this reads it
 * straight back. Only a playlist from before it
 * was kept is worked out here, once, and stored.
 ************************************************/
exports.withAudioOnly = async (playlists = [], user_uid = null) => {
    if (!Array.isArray(playlists) || playlists.length === 0) return [];
    const unknown = playlists.filter(playlist => typeof playlist.audio_only !== 'boolean');
    const worked_out = unknown.length > 0 ? await storeAudioOnly(unknown, user_uid) : new Map();
    // A copy: the local database hands out the records it stores.
    return playlists.map(playlist => ({
        ...playlist,
        audio_only: worked_out.has(playlist.id) ? worked_out.get(playlist.id) : playlist.audio_only
    }));
}

/*************************************************
 * A deleted file stays in its playlists' uids, so
 * whether they are all audio is worked out again
 * for those it was in: one without its last video
 * now is, and one without its last file is not.
 ************************************************/
exports.refreshAudioOnlyForFiles = async (file_uids = []) => {
    const removed = new Set((Array.isArray(file_uids) ? file_uids : []).filter(Boolean));
    if (removed.size === 0) return;
    const playlists = await db_api.getRecords('playlists', null, false, null, null, ['id', 'uids', 'audio_only']);
    const affected = playlists.filter(playlist => Array.isArray(playlist.uids) && playlist.uids.some(uid => removed.has(uid)));
    if (affected.length > 0) await storeAudioOnly(affected);
}

/*************************************************
 * Fields the playlist editor may change. The whole
 * client object used to be written straight to the
 * record, so a caller could set user_uid,
 * sharingEnabled and uids directly -- handing
 * themselves somebody else's playlist, turning on
 * sharing without the sharing permission, or
 * building a shared playlist out of another user's
 * file uids.
 ************************************************/
const EDITABLE_PLAYLIST_FIELDS = ['name', 'uids'];

exports.updatePlaylist = async (playlist, user_uid = null) => {
    if (!playlist || typeof playlist !== 'object') return false;

    const filter_obj = {id: playlist.id};
    if (shouldRestrictToUser(user_uid)) filter_obj['user_uid'] = user_uid;

    // Read what is stored rather than trusting what arrived. Ownership and sharing come
    // from the stored record and are never taken from the request.
    const stored_playlist = await db_api.getRecord('playlists', filter_obj);
    if (!stored_playlist) {
        logger.error(`Refusing to update playlist ${playlist.id}: it does not exist or does not belong to the caller.`);
        return false;
    }

    const update_obj = {};
    for (const field of EDITABLE_PLAYLIST_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(playlist, field)) update_obj[field] = playlist[field];
    }
    let playlist_file_objs = null;

    if (Object.prototype.hasOwnProperty.call(update_obj, 'uids')) {
        if (!Array.isArray(update_obj['uids'])) {
            logger.error(`Refusing to update playlist ${playlist.id}: uids must be a list.`);
            return false;
        }

        // Every member has to be a file the caller owns, or a shared playlist becomes a
        // way to publish files chosen by uid alone.
        const owned_files = await exports.getVideosByUIDs(update_obj['uids'], user_uid);
        const owned_uids = new Set(owned_files.map(file => file['uid']));
        const unowned_uids = update_obj['uids'].filter(uid => !owned_uids.has(uid));
        if (unowned_uids.length) {
            logger.error(`Refusing to update playlist ${playlist.id}: `
                + `${unowned_uids.join(', ')} ${unowned_uids.length === 1 ? 'does' : 'do'} not belong to the caller.`);
            return false;
        }
        // Kept with the files, from the read that checked them, which the duration uses too.
        update_obj['audio_only'] = allAudio(owned_files);
        playlist_file_objs = owned_files;
    }

    update_obj['duration'] = await exports.calculatePlaylistDuration({
        ...stored_playlist,
        ...update_obj
    }, playlist_file_objs);

    return await db_api.updateRecord('playlists', filter_obj, update_obj);
}

exports.setPlaylistProperty = async (playlist_id, assignment_obj, user_uid = null) => {
    const playlist_filter_obj = {id: playlist_id};
    if (shouldRestrictToUser(user_uid)) playlist_filter_obj['user_uid'] = user_uid;
    let success = await db_api.updateRecord('playlists', playlist_filter_obj, assignment_obj);

    if (!success) {
        success = await db_api.updateRecord('categories', {uid: playlist_id}, assignment_obj);
    }

    if (!success) {
        logger.error(`Could not find playlist or category with ID ${playlist_id}`);
    }

    return success;
}

exports.calculatePlaylistDuration = async (playlist, playlist_file_objs = null) => {
    if (!playlist_file_objs) {
        const playlist_uids = Array.isArray(playlist['uids']) ? playlist['uids'] : [];
        const max_playlist_uids_to_scan = 10000;
        const playlist_uids_to_scan = playlist_uids.slice(0, max_playlist_uids_to_scan);
        playlist_file_objs = await exports.getVideosByUIDs(playlist_uids_to_scan, playlist.user_uid);
    }

    return playlist_file_objs.reduce((a, b) => a + utils.durationStringToNumber(b.duration), 0);
}

exports.deleteFileObject = async (file_obj, blacklistMode = false, {refresh_playlists = true} = {}) => {
    if (!file_obj) return false;
    const type = file_obj.isAudio ? 'audio' : 'video';
    const media_path_to_delete = await resolveExistingMediaPathForFileObject(file_obj, type);
    if (!media_path_to_delete) return false;
    const sidecarPaths = uniqueNormalizedPaths([
        ...await getExistingSidecarPaths(media_path_to_delete, type),
        ...(media_path_to_delete !== file_obj.path ? await getExistingSidecarPaths(file_obj.path, type) : [])
    ]);

    if (config_api.descriptors[file_obj.uid]) {
        try {
            for (let i = 0; i < config_api.descriptors[file_obj.uid].length; i++) {
                config_api.descriptors[file_obj.uid][i].destroy();
            }
        } catch {
            // Continue removing media if an already-closed descriptor cannot be destroyed.
        }
    }

    let useYoutubeDLArchive = config_api.getConfigItem('ytdl_use_youtubedl_archive');
    if (useYoutubeDLArchive || file_obj.sub_id) {
        // get id/extractor from JSON

        const info_json = utils.getJSON(media_path_to_delete, type) || utils.getJSON(file_obj.path, type);
        let retrievedID = null;
        let retrievedExtractor = null;
        if (info_json) {
            retrievedID = info_json['id'];
            retrievedExtractor = info_json['extractor'];
        }
        if (!retrievedID) retrievedID = file_obj.source_id || null;
        if (!retrievedExtractor) retrievedExtractor = file_obj.source_extractor || null;

        // Remove file ID from the archive file, and write it to the blacklist (if enabled)
        if (!blacklistMode) {
            await archive_api.removeFromArchive(retrievedExtractor, retrievedID, type, file_obj.user_uid, file_obj.sub_id)
        } else {
            const exists_in_archive = await archive_api.existsInArchive(retrievedExtractor, retrievedID, type, file_obj.user_uid, file_obj.sub_id);
            if (!exists_in_archive) {
                await archive_api.addToArchive(retrievedExtractor, retrievedID, type, file_obj.title, file_obj.user_uid, file_obj.sub_id);
            }
        }
    }

    const deleted = await deleteMediaAndSidecars(media_path_to_delete, type, sidecarPaths, file_obj.user_uid);
    if (!deleted) return false;

    if (file_obj.uid) {
        await db_api.removeRecord('files', {uid: file_obj.uid});
        if (refresh_playlists) await exports.refreshAudioOnlyForFiles([file_obj.uid]);
    }

    return true;
}

exports.deleteFile = async (uid, blacklistMode = false, user_uid = null) => {
    const file_obj = await exports.getVideo(uid, user_uid);
    if (!file_obj) return false;

    return await exports.deleteFileObject(file_obj, blacklistMode);
}

exports.deleteFilesInBatches = async (uids = [], blacklistMode = false, user_uid = null, batch_size = PLAYLIST_FILE_DELETE_BATCH_SIZE) => {
    if (!Array.isArray(uids) || uids.length === 0) {
        return {deleted_count: 0, failed_count: 0};
    }

    const unique_uids = [...new Set(uids.filter(uid => uid !== undefined && uid !== null))];
    if (unique_uids.length === 0) {
        return {deleted_count: 0, failed_count: 0};
    }

    const file_objs = await exports.getVideosByUIDs(unique_uids, user_uid);
    if (file_objs.length === 0) {
        return {deleted_count: 0, failed_count: 0};
    }

    const bounded_batch_size = Math.max(1, Number(batch_size) || PLAYLIST_FILE_DELETE_BATCH_SIZE);
    let deleted_count = 0;
    let failed_count = 0;

    for (let i = 0; i < file_objs.length; i += bounded_batch_size) {
        const batch_file_objs = file_objs.slice(i, i + bounded_batch_size);
        const batch_results = await Promise.allSettled(
            batch_file_objs.map(file_obj => exports.deleteFileObject(file_obj, blacklistMode, {refresh_playlists: false}))
        );

        for (const result of batch_results) {
            if (result.status === 'fulfilled' && result.value) {
                deleted_count += 1;
            } else {
                failed_count += 1;
            }
        }
    }

    return {deleted_count, failed_count};
}

exports.deleteOrphanFiles = async (user_uid = null) => {
    const dirs_to_check = await getFileDirectoriesToCheckWithOptions(user_uid, {
        include_legacy_single_user_dirs: true,
        include_unassigned_dirs: true
    });
    const registered_file_path_summary = await getRegisteredFilePathSummary(user_uid);
    const registered_file_paths = registered_file_path_summary.paths;
    const registered_file_base_paths = registered_file_path_summary.base_paths;
    const orphan_files = [];
    const orphan_media_base_paths = new Set();
    const orphan_sidecar_groups = new Map();

    for (const dir_to_check of dirs_to_check) {
        const files = await getDownloadedMediaPathsByType(dir_to_check.basePath, dir_to_check.type);
        for (const file_path of files) {
            if (!registered_file_paths.has(normalizePathForComparison(file_path))) {
                const media_base_path = normalizeMediaBasePath(file_path);
                if (media_base_path) orphan_media_base_paths.add(media_base_path);
                orphan_files.push({
                    path: file_path,
                    type: dir_to_check.type
                });
            }
        }

        const sidecar_paths = await getDownloadedSidecarPathsByType(dir_to_check.basePath, dir_to_check.type);
        for (const sidecar_path of sidecar_paths) {
            const media_base_path = getSidecarMediaBasePath(sidecar_path, dir_to_check.type);
            if (!media_base_path) continue;
            if (orphan_media_base_paths.has(media_base_path)) continue;
            if (registered_file_base_paths.has(media_base_path)) continue;

            if (!orphan_sidecar_groups.has(media_base_path)) {
                orphan_sidecar_groups.set(media_base_path, []);
            }
            orphan_sidecar_groups.get(media_base_path).push(sidecar_path);
        }
    }

    const orphan_sidecar_group_paths = [...orphan_sidecar_groups.values()];
    if (orphan_files.length === 0 && orphan_sidecar_group_paths.length === 0) return {deleted_count: 0, failed_count: 0};

    let deleted_count = 0;
    let failed_count = 0;
    for (let i = 0; i < orphan_files.length; i += PLAYLIST_FILE_DELETE_BATCH_SIZE) {
        const batch_orphan_files = orphan_files.slice(i, i + PLAYLIST_FILE_DELETE_BATCH_SIZE);
        const batch_results = await Promise.allSettled(
            batch_orphan_files.map(orphan_file =>
                deleteMediaAndSidecars(orphan_file.path, orphan_file.type, [], orphan_file.user_uid))
        );

        for (const result of batch_results) {
            if (result.status === 'fulfilled' && result.value) {
                deleted_count += 1;
            } else {
                failed_count += 1;
            }
        }
    }

    for (let i = 0; i < orphan_sidecar_group_paths.length; i += PLAYLIST_FILE_DELETE_BATCH_SIZE) {
        const batch_orphan_sidecar_groups = orphan_sidecar_group_paths.slice(i, i + PLAYLIST_FILE_DELETE_BATCH_SIZE);
        const batch_results = await Promise.allSettled(
            batch_orphan_sidecar_groups.map(sidecar_paths => deleteSidecarPaths(sidecar_paths))
        );

        for (const result of batch_results) {
            if (result.status === 'fulfilled' && result.value) {
                deleted_count += 1;
            } else {
                failed_count += 1;
            }
        }
    }

    return {deleted_count, failed_count};
}

// Video ID is basically just the file name without the base path and file extension - this method helps us get away from that
exports.getVideoUIDByID = async (file_id, uuid = null) => {
    const filter_obj = {id: file_id};
    if (shouldRestrictToUser(uuid)) filter_obj['user_uid'] = uuid;
    const file_obj = await db_api.getRecord('files', filter_obj);
    return file_obj ? file_obj['uid'] : null;
}

/*************************************************
 * Writes changes to one file record, if there is
 * one -- and in multi-user mode, if it is the
 * caller's.
 *
 * The owner used to go into the update filter and
 * the answer was taken as the result. That reads
 * like a check but is not one: updateRecord
 * reports success whether or not its filter matched
 * anything, so editing somebody else's file wrote
 * nothing and answered success anyway. The record
 * is looked up first instead, as changeSharingMode
 * does.
 ************************************************/
exports.updateFileRecord = async (file_uid, update_obj, user_uid = null) => {
    if (typeof file_uid !== 'string' || !file_uid) return false;

    const file_filter = {uid: file_uid};
    if (shouldRestrictToUser(user_uid)) file_filter['user_uid'] = user_uid;
    if (!await db_api.getRecord('files', file_filter)) return false;

    return !!await db_api.updateRecord('files', file_filter, update_obj);
}

exports.getVideo = async (file_uid, user_uid = null, sub_id = null) => {
    const filter_obj = {uid: file_uid};
    if (shouldRestrictToUser(user_uid)) filter_obj['user_uid'] = user_uid;
    if (sub_id) filter_obj['sub_id'] = sub_id;
    return await db_api.getRecord('files', filter_obj);
}

// Thumbnails are served straight off disk, so what may be served is fixed here rather than
// inferred from whatever a record happens to hold.
const ALLOWED_THUMBNAIL_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

/*************************************************
 * Resolves the thumbnail a given caller is allowed
 * to see for a given file, or null.
 *
 * The endpoint used to take the thumbnail's path
 * from the URL and serve anything that landed
 * inside a list of allowed roots -- a list that
 * included the backend directory, the parent of
 * every user's media on a default install. Any
 * logged-in user could read any other user's
 * thumbnails by naming the path.
 *
 * No path check can fix that on its own, because
 * the video and audio folders are shared between
 * users and a path does not say who owns it. The
 * record does, so the record decides and the caller
 * never names a path.
 *
 * It lives here rather than in the route handler so
 * it can be exercised without booting the server;
 * the last thing hidden behind that boot was a dead
 * code path that survived a round of review.
 ************************************************/
exports.getThumbnailPathForUser = async (file_uid, user_uid = null) => {
    if (typeof file_uid !== 'string' || !file_uid.trim()) return null;

    const file_obj = await exports.getVideo(file_uid, user_uid);
    if (!file_obj) return null;

    const stored_thumbnail_path = file_obj['thumbnailPath']
        || (file_obj['path'] ? utils.getDownloadedThumbnail(file_obj['path']) : null);
    if (!stored_thumbnail_path) return null;

    // Resolved against the working directory, which is what every other media path check
    // does and what getDownloadedThumbnail assumed when it recorded a relative path.
    const resolved_thumbnail_path = path.resolve(stored_thumbnail_path);
    if (!ALLOWED_THUMBNAIL_EXTENSIONS.has(path.extname(resolved_thumbnail_path).toLowerCase())) return null;

    // The record already settles ownership. This is the second lock: a stored thumbnailPath
    // pointing outside the caller's media is not served whatever the record says, so a bad
    // value written before that field was validated stays inert.
    if (!utils.isPathInsideMediaRoots(resolved_thumbnail_path, user_uid)) return null;

    return resolved_thumbnail_path;
}

exports.getVideosByUIDs = async (file_uids = [], user_uid = null) => {
    if (!Array.isArray(file_uids) || file_uids.length === 0) return [];

    const ordered_uids = file_uids.filter(uid => uid !== undefined && uid !== null);
    if (ordered_uids.length === 0) return [];

    const unique_uids = [...new Set(ordered_uids)];
    const filter_obj = {uid: {$in: unique_uids}};
    if (shouldRestrictToUser(user_uid)) filter_obj['user_uid'] = user_uid;

    const file_objs = await db_api.getRecords('files', filter_obj);
    const file_by_uid = new Map(file_objs.map(file_obj => [file_obj.uid, file_obj]));
    return ordered_uids.map(uid => file_by_uid.get(uid)).filter(Boolean);
}

exports.getAllFiles = async (sort, range, text_search, file_type_filter, favorite_filter, sub_id, uuid, category_filter_uids = null) => {
    const filter_obj = {};
    if (config_api.getConfigItem('ytdl_multi_user_mode')) {
        filter_obj['user_uid'] = uuid;
    }

    if (text_search) {
        const normalized_text_search = text_search.trim();
        if (normalized_text_search !== '') {
            if (db_api.isUsingMongoDB()) {
                filter_obj['$text'] = { $search: utils.createEdgeNGrams(normalized_text_search) };
            } else {
                filter_obj['title'] = {$regex: escapeRegex(normalized_text_search), $options: 'i'};
            }
        }
    }

    if (favorite_filter) {
        filter_obj['favorite'] = true;
    }

    const sanitized_category_filter_uids = Array.isArray(category_filter_uids)
        ? category_filter_uids.filter(category_uid => !!category_uid)
        : [];
    if (sanitized_category_filter_uids.length > 0) {
        filter_obj['category.uid'] = {$in: sanitized_category_filter_uids};
    }

    if (sub_id) {
        filter_obj['sub_id'] = sub_id;
    }

    if (file_type_filter === 'audio_only') filter_obj['isAudio'] = true;
    else if (file_type_filter === 'video_only') filter_obj['isAudio'] = false;

    const normalized_range = normalizeFileListRange(range);
    const files = await db_api.getRecords('files', filter_obj, false, sort, normalized_range);
    const file_count = await db_api.getRecords('files', filter_obj, true);

    return {files, file_count};
}
