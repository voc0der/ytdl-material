const fs = require('fs-extra');
const fetch = globalThis.fetch;
const path = require('path');
const { randomUUID } = require('crypto');
const { spawn } = require('child_process');
const { execa } = require('execa');
const kill = require('tree-kill');

const logger = require('./logger');
const utils = require('./utils');
const CONSTS = require('./consts');
const config_api = require('./config.js');

const is_windows = process.platform === 'win32';
const STREAMING_ERROR_BUFFER_LIMIT = 20000;
const KILL_PROCESS_TIMEOUT_MS = 10000;
const active_processes = new Set();

function trackYoutubeDLProcess(child_process) {
    active_processes.add(child_process);
    child_process.once('close', () => active_processes.delete(child_process));
    child_process.once('error', () => {
        if (!child_process.pid) active_processes.delete(child_process);
    });
    return child_process;
}

// Snapshot the children this instance owns, including subscription discovery. Process names
// cannot identify them reliably.
exports.killAllDownloads = async () => {
    const results = await Promise.allSettled(
        [...active_processes].map(async child_process => exports.killYoutubeDLProcess(child_process))
    );
    return {success: results.every(result => result.status === 'fulfilled' && result.value === true)};
};

const DEFAULT_YTDLP_IMPERSONATION_PATH = path.join('appdata', 'ytdlp-impersonation', 'python');

// The version check and the download must read the same source. Tags are created before
// the release that publishes the binary, so resolving versions from /tags while downloading
// from /releases/latest can record a version the binary on disk does not have -- and since
// the next check then sees recorded == latest, it never corrects itself.
exports.youtubedl_forks = {
    'youtube-dl': {
        'download_url': 'https://github.com/ytdl-org/youtube-dl/releases/latest/download/youtube-dl',
        'releases_url': 'https://api.github.com/repos/ytdl-org/youtube-dl/releases/latest'
    },
    'yt-dlp': {
        'download_url': 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp',
        'releases_url': 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest'
    }
}

// yt-dlp publishes three update channels from separate repositories. Stable can lag by
// weeks, so when YouTube breaks a client mid-cycle the only fix is a newer channel until
// upstream cuts a release. Each repo publishes identically named assets and tags, so the
// existing download/version-compare logic works unchanged against any of them.
exports.YTDLP_UPDATE_CHANNELS = {
    'stable': 'yt-dlp/yt-dlp',
    'nightly': 'yt-dlp/yt-dlp-nightly-builds',
    'master': 'yt-dlp/yt-dlp-master-builds'
};
const DEFAULT_YTDLP_UPDATE_CHANNEL = 'stable';

// Returns the configured channel, or null when an explicit value is not recognized.
// Null is deliberately not "fall back to stable": a typo while running nightly would
// silently downgrade to a stable build that may be the exact thing the user moved off.
// Callers skip the update instead, leaving the working binary in place.
function getYtDlpUpdateChannel() {
    const configured_channel = config_api.getConfigItem('ytdl_ytdlp_update_channel');
    if (configured_channel === null || configured_channel === undefined || String(configured_channel).trim() === '') {
        return DEFAULT_YTDLP_UPDATE_CHANNEL;
    }

    const normalized_channel = String(configured_channel).trim().toLowerCase();
    if (exports.YTDLP_UPDATE_CHANNELS[normalized_channel]) return normalized_channel;

    return null;
}
exports.getYtDlpUpdateChannel = getYtDlpUpdateChannel;

// Both URLs must resolve to the same channel. Mixing them (e.g. nightly binary, stable
// releases) makes the version comparison in checkForYoutubeDLUpdate compare unrelated
// series, which redownloads the binary on every check.
function getYoutubeDLSourceUrls(youtubedl_fork) {
    const fork_config = exports.youtubedl_forks[youtubedl_fork];
    if (!fork_config) throw new Error(`Unsupported downloader fork: ${youtubedl_fork}`);
    if (youtubedl_fork !== 'yt-dlp') return {download_url: fork_config['download_url'], releases_url: fork_config['releases_url']};

    const channel = getYtDlpUpdateChannel();
    if (!channel) {
        throw new Error(`Unknown yt-dlp update channel '${config_api.getConfigItem('ytdl_ytdlp_update_channel')}'. Valid channels: ${Object.keys(exports.YTDLP_UPDATE_CHANNELS).join(', ')}.`);
    }

    const repo = exports.YTDLP_UPDATE_CHANNELS[channel];
    return {
        download_url: `https://github.com/${repo}/releases/latest/download/yt-dlp`,
        releases_url: `https://api.github.com/repos/${repo}/releases/latest`
    };
}
exports.getYoutubeDLSourceUrls = getYoutubeDLSourceUrls;

function hasArg(args = [], target_arg = '') {
    if (!Array.isArray(args) || !target_arg) return false;
    return args.some(arg => typeof arg === 'string' && (arg === target_arg || arg.startsWith(`${target_arg}=`)));
}

// yt-dlp needs a JavaScript runtime to solve YouTube's JS challenge (nsig/signature
// deciphering). Getting this wrong is not a loud failure: extraction still succeeds and
// yt-dlp only fails later with "unable to download video data: HTTP Error 403: Forbidden".
// Pinning a runtime that isn't installed causes exactly that, so by default we pass no
// --js-runtimes flag at all and let yt-dlp auto-detect whatever is present.
function ensureJavascriptRuntimeArgs(args = [], youtubedl_fork = config_api.getConfigItem('ytdl_default_downloader')) {
    if (!Array.isArray(args)) return [];
    if (youtubedl_fork !== 'yt-dlp') return args;
    if (hasArg(args, '--js-runtimes')) return args;

    const configured_runtimes = config_api.getConfigItem('ytdl_js_runtimes');
    if (typeof configured_runtimes !== 'string' || !configured_runtimes.trim()) return args;

    return ['--js-runtimes', configured_runtimes.trim(), ...args];
}
exports.ensureJavascriptRuntimeArgs = ensureJavascriptRuntimeArgs;

function getYoutubeDLEnv() {
    return {
        ...process.env,
        DENO_NO_PROMPT: '1',
        DENO_DIR: '/tmp/deno',
        XDG_CACHE_HOME: '/tmp/cache',
        HOME: '/tmp'
    };
}

function getYtDlpImpersonationPath() {
    return process.env.ytdl_ytdlp_impersonation_python_path
        || process.env.YTDL_YTDLP_IMPERSONATION_PYTHON_PATH
        || DEFAULT_YTDLP_IMPERSONATION_PATH;
}

function isYtDlpImpersonationEnabled() {
    return config_api.isYtDlpImpersonationDependencyEnvEnabled()
        && !!config_api.getConfigItem('ytdl_use_ytdlp_impersonation');
}

function useYtDlpImpersonationRuntime(youtubedl_fork = config_api.getConfigItem('ytdl_default_downloader')) {
    return youtubedl_fork === 'yt-dlp' && isYtDlpImpersonationEnabled();
}

function getYoutubeDLRuntimeEnv(youtubedl_fork = config_api.getConfigItem('ytdl_default_downloader')) {
    const env = getYoutubeDLEnv();
    if (useYtDlpImpersonationRuntime(youtubedl_fork)) {
        const impersonation_path = getYtDlpImpersonationPath();
        env.PYTHONPATH = env.PYTHONPATH ? `${impersonation_path}${path.delimiter}${env.PYTHONPATH}` : impersonation_path;
    }
    return env;
}

function getYoutubeDLRuntimePath(youtubedl_fork = config_api.getConfigItem('ytdl_default_downloader')) {
    return getYoutubeDLPath(youtubedl_fork);
}
exports.getYoutubeDLRuntimePath = getYoutubeDLRuntimePath;

function appendStreamChunk(existing_output = '', chunk = null, limit = STREAMING_ERROR_BUFFER_LIMIT) {
    const chunk_text = chunk === null || chunk === undefined ? '' : chunk.toString();
    if (!chunk_text) return existing_output;

    const combined_output = `${existing_output}${chunk_text}`;
    if (combined_output.length <= limit) return combined_output;
    return combined_output.slice(combined_output.length - limit);
}

function createLineStreamHandler(stream = null, line_handler = null) {
    if (!stream || typeof stream.on !== 'function' || typeof line_handler !== 'function') {
        return () => {};
    }

    let stream_buffer = '';
    const emit_line = (line = '') => {
        try {
            line_handler(line);
        } catch (e) {
            logger.warn('A yt-dlp line handler failed while processing streamed output.');
            logger.debug(e);
        }
    };

    const on_data = (chunk) => {
        stream_buffer += chunk.toString();
        const lines = stream_buffer.split(/\r?\n|\r/g);
        stream_buffer = lines.pop() || '';
        for (const line of lines) emit_line(line);
    };

    const on_end = () => {
        if (!stream_buffer) return;
        emit_line(stream_buffer);
        stream_buffer = '';
    };

    stream.on('data', on_data);
    stream.on('end', on_end);

    return () => {
        if (typeof stream.off === 'function') {
            stream.off('data', on_data);
            stream.off('end', on_end);
        } else if (typeof stream.removeListener === 'function') {
            stream.removeListener('data', on_data);
            stream.removeListener('end', on_end);
        }
    };
}

exports.runYoutubeDL = async (url, args, customDownloadHandler = null, youtubedl_fork = null) => {
    const selected_fork = youtubedl_fork || config_api.getConfigItem('ytdl_default_downloader');
    const output_file_path = getYoutubeDLRuntimePath(selected_fork);
    if (!fs.existsSync(output_file_path)) {
        await exports.checkForYoutubeDLUpdate(selected_fork);
    }
    let callback;
    let child_process = null;
    if (customDownloadHandler) {
        callback = runYoutubeDLCustom(url, args, customDownloadHandler);
    } else {
        ({callback, child_process} = await runYoutubeDLProcess(url, args, selected_fork));
    }

    return {child_process, callback};
}

exports.runYoutubeDLLineStream = async (url, args, line_handlers = {}, youtubedl_fork = null) => {
    const selected_fork = youtubedl_fork || config_api.getConfigItem('ytdl_default_downloader');
    const output_file_path = getYoutubeDLRuntimePath(selected_fork);
    if (!fs.existsSync(output_file_path)) {
        await exports.checkForYoutubeDLUpdate(selected_fork);
    }

    const runtime_args = ensureJavascriptRuntimeArgs(args, selected_fork);
    logger.debug(`Spawning ${selected_fork} process in streaming mode with ${runtime_args.length + 1} arguments`);
    logger.debug(`${selected_fork} streaming args: ${utils.redactCommandArgsForLogging(runtime_args).join(' ')}`);
    // '--' first, URL last: yt-dlp parses an option wherever it appears, so a URL of
    // '--update-to=owner/repo@tag' would otherwise ask it to replace its own binary. Several
    // URLs go the same way, and one run then goes through them in turn.
    const urls = Array.isArray(url) ? url : [url];
    const child_process = trackYoutubeDLProcess(spawn(getYoutubeDLRuntimePath(selected_fork), [...runtime_args, '--', ...urls], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: getYoutubeDLRuntimeEnv(selected_fork)
    }));

    let recent_stdout = '';
    let recent_stderr = '';
    if (child_process.stdout) {
        child_process.stdout.on('data', (chunk) => {
            recent_stdout = appendStreamChunk(recent_stdout, chunk);
        });
    }
    if (child_process.stderr) {
        child_process.stderr.on('data', (chunk) => {
            recent_stderr = appendStreamChunk(recent_stderr, chunk);
        });
    }

    const detach_stdout_handler = createLineStreamHandler(child_process.stdout, line_handlers.onStdoutLine || line_handlers.onLine);
    const detach_stderr_handler = createLineStreamHandler(child_process.stderr, line_handlers.onStderrLine || line_handlers.onLine);

    const callback = new Promise(resolve => {
        let settled = false;
        const finalize = (payload) => {
            if (settled) return;
            settled = true;
            detach_stdout_handler();
            detach_stderr_handler();
            resolve(payload);
        };

        child_process.once('error', (error) => {
            logger.debug(`yt-dlp streaming process failed to start for URL: ${url} - Error: ${error.message}`);
            error.stdout = recent_stdout;
            error.stderr = recent_stderr;
            finalize({err: error});
        });

        child_process.once('close', (code, signal) => {
            if (code === 0) {
                logger.debug(`yt-dlp streaming process completed for URL: ${url}`);
                finalize({err: null});
                return;
            }

            const error = new Error(`yt-dlp process exited with code ${code}${signal ? ` (signal: ${signal})` : ''}`);
            error.code = code;
            error.signal = signal;
            error.stdout = recent_stdout;
            error.stderr = recent_stderr;
            logger.debug(`yt-dlp streaming process failed for URL: ${url} - Error: ${error.message}`);
            finalize({err: error});
        });
    });

    return {child_process, callback};
}

// Run youtube-dl directly (not cancellable)
const runYoutubeDLCustom = async (url, args, customDownloadHandler) => {
    const downloadHandler = customDownloadHandler;
    return new Promise(resolve => {
        downloadHandler(url, args, {maxBuffer: Infinity}, async function(err, output) {
            const parsed_output = utils.parseOutputJSON(output, err);
            resolve({parsed_output, err});
        });
    });
}

// Run youtube-dl in a subprocess (cancellable)
const runYoutubeDLProcess = async (url, args, youtubedl_fork = config_api.getConfigItem('ytdl_default_downloader')) => {
    const youtubedl_path = getYoutubeDLRuntimePath(youtubedl_fork);
    const binary_exists = fs.existsSync(youtubedl_path);
    if (!binary_exists) {
        const err = `Could not find path for ${youtubedl_fork} at ${youtubedl_path}`;
        logger.error(err);
        // Answered like a run that failed, so the download says why rather than failing on
        // the missing result.
        return {child_process: null, callback: Promise.resolve({parsed_output: null, err: new Error(err)})};
    }
    const runtime_args = ensureJavascriptRuntimeArgs(args, youtubedl_fork);
    logger.debug(`Spawning ${youtubedl_fork} process with ${runtime_args.length + 1} arguments`);
    logger.debug(`${youtubedl_fork} args: ${utils.redactCommandArgsForLogging(runtime_args).join(' ')}`);
    // See the streaming launcher: options first, then '--', then the URL.
    const subprocess = execa(youtubedl_path, [...runtime_args, '--', url], {
        maxBuffer: Infinity,
        stdin: 'ignore',
        buffer: true,
        cleanup: true,    // Kill all child processes when parent exits
        killSignal: 'SIGKILL',  // Force kill instead of graceful SIGTERM
        env: getYoutubeDLRuntimeEnv(youtubedl_fork)
    });
    const child_process = trackYoutubeDLProcess(subprocess.nodeChildProcess);

    // Log when process exits
    subprocess.then(() => {
        active_processes.delete(child_process);
        logger.debug(`yt-dlp process completed for URL: ${url}`);
    }).catch((e) => {
        active_processes.delete(child_process);
        logger.debug(`yt-dlp process failed for URL: ${url} - Error: ${e.message}`);
    });

    const callback = (async () => {
        try {
            logger.debug(`Waiting for yt-dlp process to complete for URL: ${url}`);
            const {stdout, stderr} = await subprocess;
            logger.debug('yt-dlp process exited successfully');
            logger.debug(`yt-dlp stdout length: ${stdout ? stdout.length : 0}, stderr length: ${stderr ? stderr.length : 0}`);
            logger.debug(`yt-dlp stdout (first 500 chars): ${stdout ? stdout.substring(0, 500) : 'N/A'}`);
            if (stderr) logger.debug(`yt-dlp stderr (first 500 chars): ${stderr.substring(0, 500)}`);
            const parsed_output = utils.parseOutputJSON(stdout.trim().split(/\r?\n/), stderr);
            logger.debug(`Parsed output length: ${parsed_output ? parsed_output.length : 'null'}`);
            return {parsed_output, err: stderr};
        } catch (e) {
            logger.debug(`Error in callback: ${e.message}`);
            if (e.stdout) logger.debug(`stdout from failed process: ${e.stdout.substring(0, 500)}`);
            if (e.stderr) logger.debug(`stderr from failed process: ${e.stderr.substring(0, 500)}`);

            // Only recover partial JSON output for the known benign per-item errors
            // (e.g. playlist runs where some entries are private/unavailable). Any other
            // error (network failure, 403, etc.) should be reported as a real failure
            // instead of being masked by stale info-lookup JSON that printed before the
            // download itself failed.
            const parsed_output = utils.parseOutputJSON(null, e);
            return {parsed_output, err: e};
        }
    })();
    return {child_process, callback}
}

function getYoutubeDLPath(youtubedl_fork = config_api.getConfigItem('ytdl_default_downloader')) {
    const binary_file_name = youtubedl_fork + (is_windows ? '.exe' : '');
    const binary_path = path.join('appdata', 'bin', binary_file_name);
    return binary_path;
}

function getStoredYoutubeDLDetails() {
    return fs.existsSync(CONSTS.DETAILS_BIN_PATH)
        ? fs.readJSONSync(CONSTS.DETAILS_BIN_PATH)
        : {};
}

exports.getYoutubeDLDetails = (youtubedl_fork = config_api.getConfigItem('ytdl_default_downloader')) => {
    const output_file_path = getYoutubeDLPath(youtubedl_fork);
    const stored_details = getStoredYoutubeDLDetails();
    const details = stored_details[youtubedl_fork] || {};
    const binary_exists = fs.existsSync(output_file_path);
    const loaded = !!(binary_exists && details['downloader'] === youtubedl_fork && details['version']);

    return {
        downloader: youtubedl_fork,
        version: loaded ? details['version'] : null,
        binary_exists: binary_exists,
        loaded: loaded
    };
}

exports.getAllYoutubeDLDetails = () => {
    return Object.fromEntries(
        Object.keys(exports.youtubedl_forks).map((fork) => [fork, exports.getYoutubeDLDetails(fork)])
    );
}

// tree-kill walks the process tree with `ps` before it delivers a single signal, so kill()
// returning tells us nothing -- the child is usually still running at that point. Callers
// cancel a check and immediately drop their reference to the process, so returning early
// leaves yt-dlp writing to a download that has already been marked cancelled.
exports.killYoutubeDLProcess = async (child_process, timeout_ms = KILL_PROCESS_TIMEOUT_MS) => {
    if (!child_process) return true;

    // A remote db round-trips a subscription's child_process into a plain {pid} object, so the
    // pid is all we can rely on. Still kill it -- there is just no handle left to wait on.
    const pid = parseInt(child_process['pid'], 10);
    if (Number.isNaN(pid)) {
        logger.warn('Skipping kill of youtube-dl process: no pid was recorded for it.');
        return true;
    }

    const live_handle = typeof child_process.once === 'function';
    const already_exited = live_handle && (child_process.exitCode !== null || child_process.signalCode !== null);
    if (already_exited) return true;
    // Registered before the kill so a child that dies in between cannot be missed. Waiting on a
    // 'close' that has already fired would never resolve, hence the already_exited check.
    const closed = live_handle && !already_exited
        ? new Promise(resolve => child_process.once('close', resolve))
        : null;

    const killed = await new Promise(resolve => kill(pid, 'SIGKILL', (err) => {
        // tree-kill swallows ESRCH itself. Anything else -- EPERM, a `ps` that failed to run --
        // would otherwise throw straight out of here and reject on callers that only cancel.
        if (err) logger.warn(`Failed to fully kill youtube-dl process ${pid}: ${err.message}`);
        resolve(!err);
    }));

    if (!closed) return killed;

    let timeout_handle = null;
    const timed_out = await Promise.race([
        closed.then(() => false),
        new Promise(resolve => { timeout_handle = setTimeout(() => resolve(true), timeout_ms); })
    ]);
    clearTimeout(timeout_handle);

    // A child stuck in uninterruptible I/O can outlive its own SIGKILL, and a cancel request
    // that never returns is worse than a late reap. Node keeps the process handle registered
    // either way, so it still gets reaped once the kernel lets the process go.
    if (timed_out) logger.warn(`Timed out waiting for youtube-dl process ${pid} to exit after SIGKILL.`);
    return killed && !timed_out;
}

exports.checkForYoutubeDLUpdate = async (youtubedl_fork = config_api.getConfigItem('ytdl_default_downloader')) => {
    const selected_fork = youtubedl_fork;
    const output_file_path = getYoutubeDLPath(selected_fork);
    await narrowWorldWritableBinary(output_file_path);

    // Refuse to guess at a misspelled channel. Falling back to stable here could silently
    // downgrade a user who moved to nightly specifically to escape a broken stable build.
    if (selected_fork === 'yt-dlp' && !getYtDlpUpdateChannel()) {
        logger.error(`Skipping yt-dlp update: unknown update channel '${config_api.getConfigItem('ytdl_ytdlp_update_channel')}'. Valid channels: ${Object.keys(exports.YTDLP_UPDATE_CHANNELS).join(', ')}. The existing binary has been left in place.`);
        return;
    }

    let current_app_details = fs.existsSync(CONSTS.DETAILS_BIN_PATH)
        ? fs.readJSONSync(CONSTS.DETAILS_BIN_PATH)
        : {};

    // Initialize details when file/fork metadata is missing.
    if (!current_app_details[selected_fork]) {
        logger.warn(`Failed to get youtube-dl binary details at location '${CONSTS.DETAILS_BIN_PATH}'. Generating file...`);
        updateDetailsJSON(CONSTS.OUTDATED_YOUTUBEDL_VERSION, selected_fork, output_file_path);
        current_app_details = fs.readJSONSync(CONSTS.DETAILS_BIN_PATH);
    }

    const current_version = current_app_details[selected_fork]['version'];
    const current_fork = current_app_details[selected_fork]['downloader'];
    const binary_exists = fs.existsSync(output_file_path);

    const latest_version = await exports.getLatestUpdateVersion(selected_fork);
    const has_latest_version = !!latest_version;

    // if the binary does not exist, or default_downloader doesn't match existing fork, or if the fork has been updated, redownload
    // TODO: don't redownload if fork already exists
    const should_redownload = !binary_exists
        || current_fork !== selected_fork
        || !current_version
        || (has_latest_version && current_version !== latest_version);

    if (should_redownload) {
        const target_version = latest_version || current_version || CONSTS.OUTDATED_YOUTUBEDL_VERSION;
        logger.warn(`Updating ${selected_fork} binary to '${output_file_path}', downloading...`);
        await exports.updateYoutubeDL(target_version, null, selected_fork);
    }
}

exports.updateYoutubeDL = async (latest_update_version, custom_output_path = null, youtubedl_fork = config_api.getConfigItem('ytdl_default_downloader')) => {
    await fs.ensureDir(path.join('appdata', 'bin'));
    await downloadLatestYoutubeDLBinaryGeneric(youtubedl_fork, latest_update_version, custom_output_path);
}

async function downloadLatestYoutubeDLBinaryGeneric(youtubedl_fork, new_version, custom_output_path = null) {
    const file_ext = is_windows ? '.exe' : '';

    // build the URL
    const download_url = `${getYoutubeDLSourceUrls(youtubedl_fork)['download_url']}${file_ext}`;
    const output_path = custom_output_path || getYoutubeDLPath(youtubedl_fork);

    // The download goes to a new file beside the binary and is renamed over it once complete,
    // so a failed download leaves the old binary whole, and a running yt-dlp keeps reading the
    // file it started from.
    const temporary_path = `${output_path}.${randomUUID()}.download`;
    try {
        const res = await fetch(download_url);
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        // A new file gets 0755 less the umask. Should the umask take the owner's access too,
        // that is put back, since the app has to run the file. Some network shares refuse
        // chmod, and their files' modes come from the mount anyway.
        await utils.writeFetchResponseToFile(res, fs.createWriteStream(temporary_path, {flags: 'wx', mode: 0o755}), `${youtubedl_fork} ${new_version}`);
        const created_mode = (await fs.stat(temporary_path)).mode & 0o777;
        if ((created_mode & 0o700) !== 0o700) await fs.chmod(temporary_path, created_mode | 0o700).catch(() => undefined);
        await fs.rename(temporary_path, output_path);

        updateDetailsJSON(new_version, youtubedl_fork, output_path);
    } catch (e) {
        logger.error(`Failed to download new ${youtubedl_fork} version: ${new_version}`);
        logger.error(e);
        return;
    } finally {
        await fs.remove(temporary_path);
    }
}

// Up to 1.4.2 every download set the binary to 0777, which let anyone who could reach the
// file rewrite what the app runs (#797). This takes that back for a binary already on disk,
// rather than waiting for the next yt-dlp release to replace it. A mode of exactly 0777 is
// what that code left, and becomes 0755; any other mode was set by someone else and is left
// alone.
async function narrowWorldWritableBinary(binary_path) {
    try {
        const stats = await fs.stat(binary_path);
        if ((stats.mode & 0o777) !== 0o777) return;
        await fs.chmod(binary_path, 0o755);
        logger.info(`Made '${binary_path}' writable by its owner only.`);
    } catch (e) {
        if (e.code !== 'ENOENT') logger.warn(`Could not narrow the permissions of '${binary_path}': ${e.message}`);
    }
}

exports.getLatestUpdateVersion = async (youtubedl_fork) => {
    const releases_url = getYoutubeDLSourceUrls(youtubedl_fork)['releases_url'];
    return new Promise(resolve => {
        fetch(releases_url, {method: 'Get'})
        .then(async res => res.json())
        .then(async (json) => {
            if (!json || !json['tag_name']) {
                logger.error(`Failed to check ${youtubedl_fork} version for an update.`)
                resolve(null);
                return;
            }
            const latest_update_version = json['tag_name'];
            resolve(latest_update_version);
        })
        .catch(err => {
            logger.error(`Failed to check ${youtubedl_fork} version for an update.`)
            logger.error(err);
            resolve(null);
        });
    });
}

function updateDetailsJSON(new_version, fork, output_path) {
    const file_ext = is_windows ? '.exe' : '';
    const details_json = fs.existsSync(CONSTS.DETAILS_BIN_PATH) ? fs.readJSONSync(CONSTS.DETAILS_BIN_PATH) : {};
    if (!details_json[fork]) details_json[fork] = {};
    const fork_json = details_json[fork];
    const sanitized_version = new_version || fork_json['version'] || CONSTS.OUTDATED_YOUTUBEDL_VERSION;
    fork_json['version'] = sanitized_version;
    fork_json['downloader'] = fork;
    fork_json['path'] = output_path; // unused
    fork_json['exec'] = fork + file_ext; // unused
    fs.writeJSONSync(CONSTS.DETAILS_BIN_PATH, details_json);
}
