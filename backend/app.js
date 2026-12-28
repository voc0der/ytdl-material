const { v4: uuid } = require('uuid');
const fs = require('fs-extra');
const { promisify } = require('util');
const http = require('http');
const https = require('https');
const auth_api = require('./authentication/auth');
const { requireAdmin, requirePermission, requireAuthenticated, requireAuthenticatedOrShared } = require('./authentication/permissions');
const { hasAdminKey, optionalJwt, resolveJwtIfPresent, requireSessionOrAdminKey } = require('./authentication/optional-jwt');
const library_sharing = require('./authentication/library-sharing');
const { resolveLibraryOwner, libraryOwnerUid } = library_sharing;
const api_tokens_api = require('./authentication/api-tokens');
const adminKey = require('./authentication/admin-api-key');
const oidc_api = require('./authentication/oidc');
const header_auth_api = require('./authentication/header-auth');
const path = require('path');
const compression = require('compression');
const multer  = require('multer');
const express = require("express");
const rateLimit = require('express-rate-limit');
const unzipper = require('unzipper');
const zip_api = require('./zip');
const db_api = require('./db');
const { DelegatingRateLimitStore } = require('./rate-limit-store');
const { skipApiRateLimit, skipAuthRateLimit } = require('./rate-limit-paths');
const ip_ranges = require('./ip-ranges');
const redis_store = require('./redis-store');
const utils = require('./utils')
const low = require('./lowdb-compat')
const fetch = globalThis.fetch;
const URL = require('url').URL;
const CONSTS = require('./consts')
const read_last_lines = require('read-last-lines');
const mime = require('mime-types');

const logger = require('./logger');
const config_api = require('./config.js');
const downloader_api = require('./downloader');
const tasks_api = require('./tasks');
const subscriptions_api = require('./subscriptions');
const categories_api = require('./categories');
const twitch_api = require('./twitch');
const youtubedl_api = require('./youtube-dl');
const archive_api = require('./archive');
const files_api = require('./files');
const playback_links = require('./playback-links');
const remote_stream = require('./remote-stream');
const discover_api = require('./discover');
const share_links = require('./share-links');
const burn_links = require('./burn-links');
const share_manager = require('./share-manager');
const playback_transcode = require('./playback-transcode');
const codec_discovery = require('./codec-discovery');
const local_ai = require('./local-ai');
const ai_transcription = require('./ai-transcription');
const comments_api = require('./comments');
const trickplay_api = require('./trickplay');
const spotify_api = require('./spotify');
const youtube_playlist_api = require('./youtube-playlist');
const notifications_api = require('./notifications');
const transcoding_api = require('./transcoding');
const thumbnails_api = require('./thumbnails');
const hooks_api = require('./hooks');
const healthz = require('./healthz');
const library_hash = require('./library-hash');

const app = express();
// Names the framework on every response, which helps nobody but a scanner.
app.disable('x-powered-by');

// Ahead of every other middleware on purpose; see healthz.js.
app.get('/healthz', healthz.handler);

// Without it a browser may guess a response's type from its content, and run as a script
// or a stylesheet something that was served as neither.
app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    next();
});
const CONFIG_ROOT_KEY = 'YtdlMaterial';
const LEGACY_CONFIG_ROOT_KEY = ['Youtube', 'DLMaterial'].join('');

function normalizeConfigRoot(config_file) {
    if (!config_file || typeof config_file !== 'object') return config_file;
    if (config_file[CONFIG_ROOT_KEY] !== undefined) return config_file;
    if (config_file[LEGACY_CONFIG_ROOT_KEY] === undefined) return config_file;

    config_file[CONFIG_ROOT_KEY] = config_file[LEGACY_CONFIG_ROOT_KEY];
    delete config_file[LEGACY_CONFIG_ROOT_KEY];
    return config_file;
}

function parseTrustProxySetting(value) {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') return value;

    const trimmed = value.trim();
    if (trimmed === '') return undefined;

    const lowerValue = trimmed.toLowerCase();
    if (lowerValue === 'true') return true;
    if (lowerValue === 'false') return false;
    if (/^\d+$/.test(trimmed)) return parseInt(trimmed, 10);
    if (trimmed.includes(',')) return trimmed.split(',').map(item => item.trim()).filter(item => item !== '');

    return trimmed;
}

function getFirstDefinedEnvValue(envKeys = []) {
    for (const envKey of envKeys) {
        if (process.env[envKey] !== undefined) return {envKey, value: process.env[envKey]};
    }
    return {envKey: null, value: undefined};
}

function parseUmaskSetting(value) {
    if (value === undefined || value === null) return undefined;
    if (typeof value === 'number' && Number.isInteger(value)) return value;
    if (typeof value !== 'string') return undefined;

    const trimmed = value.trim();
    if (trimmed === '') return undefined;
    if (/^0o[0-7]+$/i.test(trimmed)) return parseInt(trimmed.slice(2), 8);
    if (/^[0-7]+$/.test(trimmed)) return parseInt(trimmed, 8);

    const parsed = Number.parseInt(trimmed, 10);
    return Number.isNaN(parsed) ? undefined : parsed;
}

function configureExpressTrustProxy() {
    const {envKey: trustProxyEnvKey, value: rawTrustProxyValue} = getFirstDefinedEnvValue(['ytdl_trust_proxy', 'YTDL_TRUST_PROXY']);
    const trustProxyFromEnv = parseTrustProxySetting(rawTrustProxyValue);
    if (trustProxyFromEnv !== undefined) {
        app.set('trust proxy', trustProxyFromEnv);
        logger.info(`Express trust proxy configured from ${trustProxyEnvKey}: ${JSON.stringify(trustProxyFromEnv)}`);
        return;
    }

    const reverseProxyWhitelist = config_api.getConfigItem('ytdl_reverse_proxy_whitelist');
    if (reverseProxyWhitelist && reverseProxyWhitelist.trim() !== '') {
        // Only the entries the whitelist itself can use, which it warns about the rest of.
        // express throws on anything that is not an address, such as a host name, and that
        // stopped the server from starting.
        const trustedProxies = getReverseProxyWhitelist(reverseProxyWhitelist).entries
            .map(entry => `${entry.address}/${entry.prefix}`);

        if (trustedProxies.length > 0) {
            app.set('trust proxy', trustedProxies);
            logger.info('Express trust proxy configured from reverse proxy whitelist.');
        }
    }
}

// database setup
const FileSync = require('./lowdb-compat/adapters/FileSync');

const adapter = new FileSync('./appdata/db.json');
const db = low(adapter)

const users_adapter = new FileSync('./appdata/users.json');
const users_db = low(users_adapter);

// env var setup

const {value: rawUmaskValue} = getFirstDefinedEnvValue(['ytdl_umask', 'YTDL_UMASK']);
const umask = parseUmaskSetting(rawUmaskValue);
if (umask !== undefined) process.umask(umask);

// What the process ended up running as, for Settings to show. Read once, here: process.umask()
// with no argument works by setting the mask and putting it back, which is only safe before
// anything else is running.
const runtime_permissions = {
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    gid: typeof process.getgid === 'function' ? process.getgid() : null,
    umask: process.umask()
};

function getServerRuntime() {
    const {value: trust_proxy} = getFirstDefinedEnvValue(['ytdl_trust_proxy', 'YTDL_TRUST_PROXY']);
    return {
        trust_proxy: typeof trust_proxy === 'string' && trust_proxy.trim() !== '' ? trust_proxy.trim() : null,
        log_level: logger.getEnvLogLevelOverride(),
        ...runtime_permissions
    };
}

// check if debug mode
let debugMode = process.env.YTDL_MODE === 'debug';

// logging setup

config_api.initialize();
db_api.initialize(db, users_db);
auth_api.initialize(db_api);

// Set some defaults
db.defaults(
    {
        playlists: [],
        files: [],
        configWriteFlag: false,
        downloads: {},
        subscriptions: [],
        files_to_db_migration_complete: false,
        tasks_manager_role_migration_complete: false,
        archives_migration_complete: false
}).write();

users_db.defaults(
    {
        users: [],
        roles: {
            "admin": {
                "permissions": [
                    'filemanager',
                    'settings',
                    'subscriptions',
                    'sharing',
                    'advanced_download',
                    'downloads_manager'
                ]
            }, "user": {
                "permissions": [
                    'filemanager',
                    'subscriptions',
                    'sharing'
                ]
            }
        }
    }
).write();

// config values
let url = null;
let backendPort = null;
let useDefaultDownloadingAgent = null;
let customDownloadingAgent = null;
let allowSubscriptions = null;

// other needed values
let url_domain = null;
let updaterStatus = null;

const concurrentStreams = {};

// Snipping re-encodes and can run for minutes, far longer than a request should stay open,
// so jobs are tracked here and the client polls for the result. These are deliberately
// in-memory: a snip that was interrupted by a restart is not worth resuming.
// A null-prototype map so a job_uid like '__proto__' cannot resolve to an inherited value.
const snipJobs = Object.create(null);
const SNIP_JOB_RETENTION_MS = 30 * 60 * 1000;
// Each snip is a full re-encode, so an unbounded queue would let one client saturate the
// server's CPU.
const MAX_ACTIVE_SNIP_JOBS = 3;

function pruneSnipJobs() {
    const now = Date.now();
    for (const job_uid of Object.keys(snipJobs)) {
        const job = snipJobs[job_uid];
        if (job['finished'] && now - job['finished'] > SNIP_JOB_RETENTION_MS) delete snipJobs[job_uid];
    }
}

function countActiveSnipJobs() {
    return Object.keys(snipJobs).filter(job_uid => snipJobs[job_uid]['status'] === 'snipping').length;
}
const OPENAPI_SPEC_PATH_CANDIDATES = [
    path.resolve(__dirname, '..', 'Public API v1.yaml'),
    path.resolve(__dirname, 'Public API v1.yaml')
];

let documentation_api_enabled = false;
let documentation_api_handler = null;
let openapi_spec_path = null;
let redisRateLimitClient = null;
let redisRateLimitReconnectTimer = null;
let redisRateLimitConnectionString = '';

if (debugMode) logger.info('ytdl-material in debug mode!');

// check if just updated
const just_updated = fs.existsSync('restart_update.json');
if (just_updated) {
    updaterStatus = {
        updating: false,
        details: 'Update complete! You are now on ' + CONSTS['CURRENT_VERSION']
    }
    fs.unlinkSync('restart_update.json');
}

if (fs.existsSync('restart_general.json')) fs.unlinkSync('restart_general.json');

// updates & starts youtubedl (commented out b/c of repo takedown)
// startYoutubeDL();

const validDownloadingAgents = [
    'aria2c',
    'avconv',
    'axel',
    'curl',
    'ffmpeg',
    'httpie',
    'wget'
];



let version_info = null;
if (fs.existsSync('version.json')) {
    version_info = fs.readJSONSync('version.json');
    logger.verbose(`Version info: ${JSON.stringify(version_info, null, 2)}`);
} else {
    version_info = {'type': 'N/A', 'tag': 'N/A', 'commit': 'N/A', 'date': 'N/A'};
}

// don't overwrite config if it already happened.. NOT
// let alreadyWritten = db.get('configWriteFlag').value();

// checks if config exists, if not, a config is auto generated
config_api.configExistsCheck();

setAndLoadConfig();

const rateLimitValidateOptions = {
    xForwardedForHeader: false
};

// Links that work once. Open to anybody on purpose, and a proxy may let /s/burn/ through where it
// guards the rest, so it comes ahead of everything that reads or answers a request, and what is
// not a link that still works is refused: see handler in burn-links.js.
const burnRateLimitStore = new DelegatingRateLimitStore('ytdl:rate-limit:burn-links:');
app.use('/s/burn',
    (req, res, next) => isFromAllowedProxy(req) ? next() : burn_links.refuse(req, res),
    rateLimit({
        windowMs: 60 * 1000,
        max: 300,
        standardHeaders: true,
        legacyHeaders: false,
        validate: rateLimitValidateOptions,
        store: burnRateLimitStore,
        passOnStoreError: false,
        skip: skipApiRateLimit,
        handler: burn_links.refuse
    }),
    burn_links.handler,
    (err, req, res, next) => burn_links.refuse(req, res) // eslint-disable-line no-unused-vars -- Express knows an error handler by its four arguments
);

app.use(express.urlencoded({ extended: false }));
app.use(express.json());

// use passport
app.use(auth_api.passport.initialize());

// reverse proxy whitelist
app.use(reverseProxyWhitelistMiddleware);

// actual functions

/*************************************************
 * Whether db.json or users.json still holds what
 * an install from before 4.3 kept in them, which
 * is what the migrations to 4.3 move into the
 * database. The defaults written at startup hold
 * nothing.
 ************************************************/
function hasPre43Records(db_json = {}, users_json = {}) {
    const holdsRecords = value => Array.isArray(value)
        ? value.length > 0
        : !!value && typeof value === 'object' && Object.values(value).some(holdsRecords);
    return ['files', 'playlists', 'categories', 'subscriptions'].some(key => holdsRecords(db_json[key]))
        || holdsRecords(users_json.users);
}

async function checkMigrations() {
    // The two migrations to 4.3 run whenever db.json lacks their flags, which is also true of
    // a new install, or one whose db.json was lost or deleted -- and the second starts by
    // emptying the database. With nothing from before 4.3 to move, they are done already.
    const pre_43_migrations_pending = !db.get('simplified_db_migration_complete').value() || !db.get('new_db_system_migration_complete').value();
    if (pre_43_migrations_pending && !hasPre43Records(db.value(), users_db.value())) {
        db.set('simplified_db_migration_complete', true).write();
        db.set('new_db_system_migration_complete', true).write();
    }

    // 4.1->4.2 migration

    const simplified_db_migration_complete = db.get('simplified_db_migration_complete').value();
    if (!simplified_db_migration_complete) {
        logger.info('Beginning migration: 4.1->4.2+')
        let success = await simplifyDBFileStructure();
        success = success && await files_api.addMetadataPropertyToDB('view_count');
        success = success && await files_api.addMetadataPropertyToDB('description');
        success = success && await files_api.addMetadataPropertyToDB('height');
        success = success && await files_api.addMetadataPropertyToDB('abr');
        // sets migration to complete
        db.set('simplified_db_migration_complete', true).write();
        if (success) { logger.info('4.1->4.2+ migration complete!'); }
        else { logger.error('Migration failed: 4.1->4.2+'); }
    }

    const new_db_system_migration_complete = db.get('new_db_system_migration_complete').value();
    if (!new_db_system_migration_complete && await db_api.hasLibraryRecords()) {
        // Old records left in users.json, say, on an install whose db.json went missing. The
        // import would replace the library the database already holds with them.
        logger.error('Skipped migration 4.2->4.3+: the database already holds a library, which it would replace. The records from before 4.3 stay in appdata/db.json and appdata/users.json.');
        db.set('new_db_system_migration_complete', true).write();
    } else if (!new_db_system_migration_complete) {
        logger.info('Beginning migration: 4.2->4.3+')
        let success = await db_api.importJSONToDB(db.value(), users_db.value());
        await tasks_api.setupTasks(); // necessary as tasks were not properly initialized at first
        // sets migration to complete
        db.set('new_db_system_migration_complete', true).write();
        if (success) { logger.info('4.2->4.3+ migration complete!'); }
        else { logger.error('Migration failed: 4.2->4.3+'); }
    }

    const tasks_manager_role_migration_complete = db.get('tasks_manager_role_migration_complete').value();
    if (!tasks_manager_role_migration_complete) {
        logger.info('Checking if tasks manager role permissions exist for admin user...');
        const success = await auth_api.changeRolePermissions('admin', 'tasks_manager', 'yes');
        if (success) logger.info('Task manager permissions check complete!');
        else logger.error('Failed to auto add tasks manager permissions to admin role!');
        db.set('tasks_manager_role_migration_complete', true).write();
    }

    const archives_migration_complete = db.get('archives_migration_complete').value();
    if (!archives_migration_complete) {
        logger.info('Checking if archives have been migrated...');
        const imported_archives = await archive_api.importArchives();
        if (imported_archives) logger.info('Archives migration complete!');
        else logger.error('Failed to migrate archives!');
        db.set('archives_migration_complete', true).write();
    }

    return true;
}

async function simplifyDBFileStructure() {
    // back up db files
    const old_db_file = fs.readJSONSync('./appdata/db.json');
    const old_users_db_file = fs.readJSONSync('./appdata/users.json');
    fs.writeJSONSync('appdata/db.old.json', old_db_file);
    fs.writeJSONSync('appdata/users.old.json', old_users_db_file);

    // simplify
    let users = users_db.get('users').value();
    for (let i = 0; i < users.length; i++) {
        const user = users[i];
        if (user['files']['video'] !== undefined && user['files']['audio'] !== undefined) {
            const user_files = user['files']['video'].concat(user['files']['audio']);
            const user_db_path = users_db.get('users').find({uid: user['uid']});
            user_db_path.assign({files: user_files}).write();
        }
        if (user['playlists']['video'] !== undefined && user['playlists']['audio'] !== undefined) {
            const user_playlists = user['playlists']['video'].concat(user['playlists']['audio']);
            const user_db_path = users_db.get('users').find({uid: user['uid']});
            user_db_path.assign({playlists: user_playlists}).write();
        }
    }

    if (db.get('files.video').value() !== undefined && db.get('files.audio').value() !== undefined) {
        const files = db.get('files.video').value().concat(db.get('files.audio').value());
        db.assign({files: files}).write();
    }

    if (db.get('playlists.video').value() !== undefined && db.get('playlists.audio').value() !== undefined) {
        const playlists = db.get('playlists.video').value().concat(db.get('playlists.audio').value());
        db.assign({playlists: playlists}).write();
    }


    return true;
}

// The whitelist as last parsed. It is read for every request, so it is only parsed again
// when it changes, which is also what keeps a bad entry to one warning.
let parsed_reverse_proxy_whitelist = {value: null, ranges: null};

function getReverseProxyWhitelist(whitelist) {
    if (parsed_reverse_proxy_whitelist.value !== whitelist) {
        const ranges = ip_ranges.parseAddressList(whitelist);
        for (const entry of ranges.invalid) logger.warn(`Invalid CIDR range in whitelist: ${entry}`);
        parsed_reverse_proxy_whitelist = {value: whitelist, ranges: ranges};
    }
    return parsed_reverse_proxy_whitelist.ranges;
}

// Reverse proxy whitelist middleware
function isFromAllowedProxy(req) {
    const whitelist = config_api.getConfigItem('ytdl_reverse_proxy_whitelist');

    if (!whitelist || whitelist.trim() === '') {
        // No whitelist configured, allow all
        return true;
    }

    // The direct connecting IP (the reverse proxy itself, not the end client)
    const proxyIp = req.socket.remoteAddress;
    if (ip_ranges.addressInList(getReverseProxyWhitelist(whitelist), proxyIp)) {
        return true;
    }

    logger.warn(`Access denied for reverse proxy IP ${ip_ranges.normalizeAddress(proxyIp) || proxyIp} - not in whitelist`);
    return false;
}

function reverseProxyWhitelistMiddleware(req, res, next) {
    if (isFromAllowedProxy(req)) return next();
    return res.status(403).send('Access forbidden');
}

async function startServer() {
    if (process.env.USING_HEROKU && process.env.PORT) {
        // default to heroku port if using heroku
        backendPort = process.env.PORT || backendPort;

        // set config to port
        await setPortItemFromENV();
    }

    // Check if SSL certificates are configured
    const sslCertPath = config_api.getConfigItem('ytdl_ssl_cert_path');
    const sslKeyPath = config_api.getConfigItem('ytdl_ssl_key_path');

    let server;

    if (sslCertPath && sslKeyPath && fs.existsSync(sslCertPath) && fs.existsSync(sslKeyPath)) {
        // Start HTTPS server
        const httpsOptions = {
            cert: fs.readFileSync(sslCertPath),
            key: fs.readFileSync(sslKeyPath)
        };

        server = https.createServer(httpsOptions, app);
        server.listen(backendPort, function() {
            logger.info(`ytdl-material ${CONSTS['CURRENT_VERSION']} started on HTTPS PORT ${backendPort}`);
            hooks_api.runStartedHooks(backendPort, config_api.getConfigItem('ytdl_url'));
        });
    } else {
        // Start HTTP server
        if (sslCertPath || sslKeyPath) {
            logger.warn('SSL certificate or key path configured but files not found. Starting HTTP server instead.');
        }

        server = http.createServer(app);
        server.listen(backendPort, function() {
            logger.info(`ytdl-material ${CONSTS['CURRENT_VERSION']} started on HTTP PORT ${backendPort}`);
            hooks_api.runStartedHooks(backendPort, config_api.getConfigItem('ytdl_url'));
        });
    }
}

async function updateServer(tag) {
    // no tag provided means update to the latest version
    if (!tag) {
        const new_version_available = await isNewVersionAvailable();
        if (!new_version_available) {
            logger.error('ERROR: Failed to update - no update is available.');
            return false;
        }
    }

    try {
        // backup current dir
        updaterStatus = {
            updating: true,
            'details': 'Backing up key server files...'
        }
        let backup_succeeded = await backupServerLite();
        if (!backup_succeeded) {
            return false;
        }

        updaterStatus = {
            updating: true,
            'details': 'Downloading requested release...'
        }
        // grab new package.json and public folder
        if (!await downloadReleaseFiles(tag)) throw new Error('Failed to download release files.');

        updaterStatus = {
            updating: true,
            'details': 'Installing new dependencies...'
        }
        // run npm install
        await installDependencies();

        updaterStatus = {
            updating: true,
            'details': 'Update complete! Restarting server...'
        }
        utils.restartServer(true);
        return true;
    } catch (err) {
        logger.error(err);
        updaterStatus = {
            updating: false,
            error: true,
            'details': 'Update failed. Check error logs for more info.'
        }
        return false;
    }
}

async function downloadReleaseFiles(tag) {
    tag = tag ? tag : await getLatestVersion();
    const safeTag = getValidatedReleaseTag(tag);
    const releaseZipPath = getSafeReleaseZipPath(tag);
    if (!safeTag || !releaseZipPath) {
        logger.error(`Refusing to install release with invalid tag: ${tag}`);
        return false;
    }

    logger.info('Downloading new files...')

    // downloads the latest release zip file
    const zipDownloaded = await downloadReleaseZip(safeTag);
    if (!zipDownloaded) {
        return false;
    }

    // deletes contents of public dir
    fs.removeSync(path.join(__dirname, 'public'));
    fs.mkdirSync(path.join(__dirname, 'public'));

    let replace_ignore_list = ['ytdl-material/appdata/default.json',
                                'ytdl-material/appdata/db.json',
                                'ytdl-material/appdata/users.json',
                                'ytdl-material/appdata/*']
    logger.info(`Installing update ${safeTag}...`)

    // downloads new package.json and adds new public dir files from the downloaded zip
    return new Promise((resolve, reject) => {
        fs.createReadStream(releaseZipPath).on('error', reject).pipe(unzipper.Parse())
        .on('error', reject)
        .on('entry', function (entry) {
            const fileName = entry.path;
            const is_dir = fileName.substring(fileName.length-1, fileName.length) === '/'
            if (!is_dir && fileName.includes('ytdl-material/public/')) {
                // get public folder files
                const actualFileName = fileName.replace('ytdl-material/public/', '');
                const publicBasePath = path.join(__dirname, 'public');
                const targetPublicPath = path.resolve(publicBasePath, actualFileName);
                const relativePublicPath = path.relative(publicBasePath, targetPublicPath);
                if (relativePublicPath.startsWith('..') || path.isAbsolute(relativePublicPath)) {
                    logger.warn(`Skipping unsafe public file path during update extraction: ${actualFileName}`);
                    entry.autodrain();
                    return;
                }

                fs.ensureDirSync(path.dirname(targetPublicPath));
                entry.pipe(fs.createWriteStream(targetPublicPath)).on('error', reject);
            } else if (!is_dir && !replace_ignore_list.includes(fileName)) {
                // get package.json
                const actualFileName = fileName.replace('ytdl-material/', '');
                const repoBasePath = path.resolve(__dirname);
                const targetFilePath = path.resolve(repoBasePath, actualFileName);
                const relativeRepoPath = path.relative(repoBasePath, targetFilePath);
                if (relativeRepoPath.startsWith('..') || path.isAbsolute(relativeRepoPath)) {
                    logger.warn(`Skipping unsafe file path during update extraction: ${actualFileName}`);
                    entry.autodrain();
                    return;
                }
                logger.verbose('Downloading file ' + actualFileName);
                entry.pipe(fs.createWriteStream(targetFilePath)).on('error', reject);
            } else {
                entry.autodrain();
            }
        })
        .on('close', function () {
            resolve(true);
        });
    });
}

async function downloadReleaseZip(tag) {
    const safeTag = getValidatedReleaseTag(tag);
    const resolvedOutputPath = getSafeReleaseZipPath(tag);
    if (!safeTag || !resolvedOutputPath) {
        logger.error(`Refusing to download release with invalid tag: ${tag}`);
        return false;
    }

    // get name of zip file, which depends on the version
    const tag_without_v = safeTag.substring(1, safeTag.length);
    const zip_file_name = `ytdl-material-${tag_without_v}.zip`;
    const latest_zip_link = `https://github.com/voc0der/ytdl-material/releases/download/${encodeURIComponent(safeTag)}/${encodeURIComponent(zip_file_name)}`;

    // download zip from release
    const res = await fetch(latest_zip_link);
    if (!res.ok) {
        logger.error(`Failed to download release zip for ${safeTag}: HTTP ${res.status}`);
        return false;
    }
    await utils.writeFetchResponseToFile(res, fs.createWriteStream(resolvedOutputPath), 'update ' + safeTag);
    return true;
}

async function installDependencies() {
    const child_process = require('child_process');
    const exec = promisify(child_process.exec);

    await exec('npm install',{stdio:[0,1,2]});
    return true;
}

/*************************************************
 * Zips the server's folder before an update, less
 * the media, earlier backups -- this one among
 * them -- and conversions that are made again when
 * wanted. Names starting with a dot stay out too,
 * .git above all, as they did when a glob chose
 * the files.
 *
 * A failure used to be logged and then reported as
 * a success, so the update went ahead without a
 * backup. Now it stops the update.
 ************************************************/
async function backupServerLite() {
    await fs.ensureDir(path.join(__dirname, 'appdata', 'backups'));
    const output_path = path.join('appdata', 'backups', `backup-${Date.now()}.zip`);
    logger.info(`Backing up your non-video/audio files to ${output_path}. This may take up to a few seconds/minutes.`);

    // Resolved, so a media folder configured as an absolute path inside this one is left out as
    // well. The glob compared it as written, against names relative to here, and took it in.
    const left_out = [
        config_api.getConfigItem('ytdl_subscriptions_base_path'),
        config_api.getConfigItem('ytdl_audio_folder_path'),
        config_api.getConfigItem('ytdl_video_folder_path'),
        'appdata/backups',
        'appdata/transcodes',
        'appdata/trickplay',
        'appdata/codec-work'
    ].filter(folder => typeof folder === 'string' && folder.trim() !== '').map(folder => path.resolve(__dirname, folder));

    try {
        await zip_api.zipFolder(path.join(__dirname, output_path), __dirname, {
            compress: true,
            skip: (absolute_path, entry) => entry.name.startsWith('.') || left_out.includes(absolute_path)
        });
    } catch (err) {
        logger.error(`Could not back up the server before updating: ${err.message}`);
        await fs.remove(path.join(__dirname, output_path)).catch(() => null);
        return false;
    }
    return true;
}

async function isNewVersionAvailable() {
    // gets tag of the latest version of ytdl-material, compare to current version
    const latest_tag = await getLatestVersion();
    const current_tag = CONSTS['CURRENT_VERSION'];
    if (compareReleaseVersions(latest_tag, current_tag) > 0) {
        return true;
    } else {
        return false;
    }
}

function parseReleaseVersion(tag) {
    if (!tag || typeof tag !== 'string') {
        return null;
    }

    const match = tag.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-rc(\d+))?$/i);
    if (!match) {
        return null;
    }

    return {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3]),
        prerelease: match[4] === undefined ? null : Number(match[4])
    };
}

function compareReleaseVersions(a, b) {
    const parsedA = parseReleaseVersion(a);
    const parsedB = parseReleaseVersion(b);

    if (!parsedA || !parsedB) {
        return String(a || '').localeCompare(String(b || ''), undefined, { numeric: true, sensitivity: 'base' });
    }

    for (const field of ['major', 'minor', 'patch']) {
        if (parsedA[field] !== parsedB[field]) {
            return parsedA[field] - parsedB[field];
        }
    }

    if (parsedA.prerelease === parsedB.prerelease) {
        return 0;
    }

    if (parsedA.prerelease === null) {
        return 1;
    }

    if (parsedB.prerelease === null) {
        return -1;
    }

    return parsedA.prerelease - parsedB.prerelease;
}

async function getLatestVersion() {
    const res = await fetch('https://api.github.com/repos/voc0der/ytdl-material/releases/latest', {method: 'Get'});
    const json = await res.json();

    if (json['message']) {
        // means there's an error in getting latest version
        logger.error(`ERROR: Received the following message from GitHub's API:`);
        logger.error(json['message']);
        if (json['documentation_url']) logger.error(`Associated URL: ${json['documentation_url']}`)
    }
    return json['tag_name'];
}


async function setPortItemFromENV() {
    config_api.setConfigItem('ytdl_port', backendPort.toString());
    await utils.wait(100);
    return true;
}

function getOIDCMigrateTargetFromEnv() {
    return process.env.ytdl_oidc_migrate_videos || process.env.YTDL_OIDC_MIGRATE_VIDEOS || null;
}

function getScopedFilterByUser(user_uid) {
    if (!config_api.getConfigItem('ytdl_multi_user_mode')) return {};
    return {user_uid: user_uid};
}

async function migrateUnassignedVideosToConfiguredUser() {
    const migrate_target = getOIDCMigrateTargetFromEnv();
    if (!migrate_target) return true;

    const normalized_target = String(migrate_target).trim();
    const safe_uid = auth_api.sanitizeUserUID(normalized_target);
    if (!safe_uid) {
        throw new Error(`Invalid ytdl_oidc_migrate_videos value '${normalized_target}'. It must be a valid uid.`);
    }

    let target_user = await db_api.getRecord('users', {uid: safe_uid});
    if (!target_user) {
        target_user = await db_api.getRecord('users', {name: normalized_target});
    }

    if (!target_user) {
        throw new Error(`ytdl_oidc_migrate_videos requested migration to '${normalized_target}', but no such user exists.`);
    }

    const unassigned_filter = {user_uid: null};
    const unassigned_file_count = await db_api.getRecords('files', unassigned_filter, true);
    const unassigned_playlist_count = await db_api.getRecords('playlists', unassigned_filter, true);

    if (!unassigned_file_count && !unassigned_playlist_count) {
        throw new Error('No unassigned videos/files or playlists exist for ytdl_oidc_migrate_videos. Remove this env variable to continue startup.');
    }

    if (unassigned_file_count) {
        const migrated_files = await db_api.updateRecords('files', unassigned_filter, {user_uid: target_user.uid});
        if (!migrated_files) {
            throw new Error(`Failed to migrate unassigned videos/files to user '${target_user.uid}'.`);
        }
    }

    if (unassigned_playlist_count) {
        const migrated_playlists = await db_api.updateRecords('playlists', unassigned_filter, {user_uid: target_user.uid});
        if (!migrated_playlists) {
            throw new Error(`Failed to migrate unassigned playlists to user '${target_user.uid}'.`);
        }
    }

    logger.info(`Migrated ${unassigned_file_count} unassigned videos/files and ${unassigned_playlist_count} unassigned playlists to user '${target_user.uid}' from ytdl_oidc_migrate_videos.`);
    return true;
}

async function setAndLoadConfig() {
    try {
        await setConfigFromEnv();
        await loadConfig();
    } catch (err) {
        logger.error(`Startup failed: ${err.message}`);
        process.exit(1);
    }
}

async function setConfigFromEnv() {
    const config_items = getEnvConfigItems();
    if (!config_items || config_items.length === 0) return true;
    const success = config_api.setConfigItems(config_items);
    if (success) {
        logger.info('Config items set using ENV variables.');
        await utils.wait(100);
        return true;
    } else {
        logger.error('ERROR: Failed to set config items using ENV variables.');
        return false;
    }
}

async function loadConfig() {
    loadConfigValues();
    // non-blocking hardware transcoding flight test
    transcoding_api.initialize();
    initializeDocumentationAPI();
    await initializeRateLimiters();

    // Ahead of OIDC, so that a server set up for both is told that, rather than whatever
    // OIDC's own startup makes of it first.
    try {
        header_auth_api.initialize();
    } catch (err) {
        logger.error(`Header sign-in startup failed: ${err.message}`);
        process.exit(1);
    }

    const oidc_enabled = oidc_api.isEnabled();
    if (oidc_enabled && !config_api.getConfigItem('ytdl_multi_user_mode')) {
        logger.error('OIDC startup failed: multi-user mode must be enabled when OIDC is enabled.');
        process.exit(1);
    }

    try {
        await oidc_api.initialize();
    } catch (err) {
        logger.error(`OIDC startup failed: ${err.message}`);
        process.exit(1);
    }

    // connect to DB
    if (!config_api.getConfigItem('ytdl_use_local_db')) {
        await db_api.runConfiguredDBMigration();
        await db_api.connectToDB();
        await db_api.bootstrapRemoteDBFromLocalIfNeeded();
    }
    db_api.database_initialized = true;
    db_api.database_initialized_bs.next(true);

    // check migrations
    await checkMigrations();
    await migrateUnassignedVideosToConfiguredUser();

    try {
        await share_links.assignMissingShareIds();
    } catch (err) {
        logger.error(`Could not give every file and playlist a short share link: ${err.message}`);
    }

    // The limit may have been set in the environment since these links were made.
    await share_manager.applyExpiryLimit().catch(err => logger.error(`Could not apply the shared link expiry: ${err.message}`));

    // A codec conversion the last shutdown cut off is undone before anything else can
    // reach its files. The task itself stays idle until it is next run.
    try {
        await codec_discovery.recoverInterruptedWork();
    } catch (err) {
        logger.error(`Could not clean up an interrupted codec conversion: ${err.message}`);
    }

    // now this is done here due to youtube-dl's repo takedown
    await startYoutubeDL();

    // get subscriptions
    if (allowSubscriptions) {
        // set downloading to false
        let subscriptions = await subscriptions_api.getAllSubscriptions();
        await Promise.all(subscriptions.map(async sub => {
            subscriptions_api.writeSubscriptionMetadata(sub);
            await db_api.updateRecord('subscriptions', {id: sub.id}, {
                downloading: false,
                child_process: null,
                refresh_status: subscriptions_api.buildInterruptedSubscriptionRefreshStatus(sub.refresh_status)
            });
        }));
        await tasks_api.executeRunOnStartup('subscriptions_check');
    }

    // start the server here
    startServer();

    return true;
}

function loadConfigValues() {
    url = !debugMode ? config_api.getConfigItem('ytdl_url') : 'http://localhost:4200';
    backendPort = config_api.getConfigItem('ytdl_port');
    useDefaultDownloadingAgent = config_api.getConfigItem('ytdl_use_default_downloading_agent');
    customDownloadingAgent = config_api.getConfigItem('ytdl_custom_downloading_agent');
    allowSubscriptions = config_api.getConfigItem('ytdl_allow_subscriptions');

    if (!useDefaultDownloadingAgent && validDownloadingAgents.indexOf(customDownloadingAgent) !== -1 ) {
        logger.info(`Using non-default downloading agent '${customDownloadingAgent}'`)
    } else {
        customDownloadingAgent = null;
    }

    // empty url defaults to default URL
    if (!url || url === '') url = 'http://example.com'
    url_domain = parseServerURL(url);

    if (!logger.hasEnvLogLevelOverride()) {
        let logger_level = config_api.getConfigItem('ytdl_logger_level');
        utils.updateLoggerLevel(logger_level);
    }

    configureExpressTrustProxy();
    keepLibrariesApart();
    checkDefaultLanguage();
}

/*************************************************
 * The language browsers start in has to be one the
 * interface has, spelled the way its catalog is
 * named, because the app loads the catalog by that
 * name. Anything else becomes English here, where
 * the log can say so, rather than in every browser.
 ************************************************/
function checkDefaultLanguage() {
    const configured = config_api.getConfigItem('ytdl_default_language');
    const wanted = String(configured ?? '').trim().replace(/_/g, '-').toLowerCase();
    const supported = CONSTS['INTERFACE_LANGUAGES'].find(language => language.toLowerCase() === wanted);
    if (!supported && wanted !== '') {
        logger.warn(`ytdl_default_language is '${configured}', which the interface is not translated into, so English `
            + `is used instead. Use one of: ${CONSTS['INTERFACE_LANGUAGES'].join(', ')}.`);
    }
    const language = supported || 'en';
    if (language !== configured) config_api.setConfigItem('ytdl_default_language', language);
}

/*************************************************
 * Users cannot share one copy of a video yet: each
 * keeps their own, downloaded into their own
 * folder. So the setting stays off, as Settings
 * shows it, whatever the environment or a saved
 * config file says.
 ************************************************/
function keepLibrariesApart() {
    if (config_api.getConfigItem('ytdl_dedupe_library') === false) return;
    logger.warn('ytdl_dedupe_library cannot be turned on yet: users do not share one copy of a video, '
        + 'and each keeps their own. It has been set to false.');
    config_api.setConfigItem('ytdl_dedupe_library', false);
}

function initializeDocumentationAPI() {
    const docs_enabled = !!config_api.getConfigItem('ytdl_enable_documentation_api');

    documentation_api_enabled = false;
    documentation_api_handler = null;
    openapi_spec_path = null;

    if (!docs_enabled) return;

    openapi_spec_path = OPENAPI_SPEC_PATH_CANDIDATES.find(spec_path => fs.existsSync(spec_path)) || null;
    if (!openapi_spec_path) {
        logger.error(`Documentation API startup failed: OpenAPI spec not found. Checked: ${OPENAPI_SPEC_PATH_CANDIDATES.join(', ')}`);
        return;
    }

    const { apiReference } = require('@scalar/express-api-reference');
    documentation_api_handler = apiReference({
        url: '/openapi.yaml',
        pageTitle: 'ytdl-material API Reference'
    });
    documentation_api_enabled = true;

    logger.info('Documentation API enabled at /docs. Restart required for config changes to take effect.');
}

/*************************************************
 * The URL the app is reached at, as configured. A
 * host and port written without the scheme is read
 * as http. new URL() threw on one, which stopped
 * the server from starting, and a Settings save
 * that set it failed only after it had been saved.
 ************************************************/
function parseServerURL(value) {
    const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`;
    try {
        const parsed = new URL(candidate);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed;
    } catch {
        // Not a URL at all; the warning below says so.
    }
    logger.warn(`The configured URL '${value}' is not a web address, so http://example.com is used instead.`);
    return new URL('http://example.com');
}

function getOrigin() {
    if (process.env.CODESPACES) return `https://${process.env.CODESPACE_NAME}-4200.${process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}`;
    return url_domain.origin;
}

const VALID_RELEASE_TAG_PATTERN = /^v[0-9A-Za-z][0-9A-Za-z._-]*$/;

function getValidatedReleaseTag(tag) {
    return (typeof tag === 'string' && VALID_RELEASE_TAG_PATTERN.test(tag)) ? tag : null;
}

function getSafeReleaseZipPath(tag) {
    const validTag = getValidatedReleaseTag(tag);
    if (!validTag) return null;

    const resolvedOutputPath = path.resolve(__dirname, `ytdl-material-release-${validTag}.zip`);
    const relativeOutputPath = path.relative(__dirname, resolvedOutputPath);
    if (relativeOutputPath.startsWith('..') || path.isAbsolute(relativeOutputPath)) return null;

    return resolvedOutputPath;
}

function isEnvConfigItemDefined(key) {
    return process.env[key] !== undefined || process.env[key.toUpperCase()] !== undefined;
}

// gets a list of config items that are stored as an environment variable
function getEnvConfigItems() {
    let config_items = [];

    let config_item_keys = Object.keys(config_api.CONFIG_ITEMS);
    for (let i = 0; i < config_item_keys.length; i++) {
        let key = config_item_keys[i];
        if (isEnvConfigItemDefined(key)) {
            const config_item = generateEnvVarConfigItem(key);
            config_items.push(config_item);
        }
    }

    return config_items;
}

// gets value of a config item and stores it in an object
function generateEnvVarConfigItem(key) {
    const value = process.env[key] !== undefined ? process.env[key] : process.env[key.toUpperCase()];
    return {key: key, value: value};
}

// youtube-dl functions

async function startYoutubeDL() {
    // auto update youtube-dl
    await youtubedl_api.checkForYoutubeDLUpdate();
}

app.use(function(req, res, next) {
    res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization");
    res.header("Access-Control-Allow-Origin", getOrigin());
    if (req.method === 'OPTIONS') {
        res.sendStatus(200);
    } else {
        next();
    }
});

app.use(compression());

const testCookiesRateLimitStore = new DelegatingRateLimitStore('ytdl:rate-limit:test-cookies:');
const apiRateLimitStore = new DelegatingRateLimitStore('ytdl:rate-limit:api:');
const authRateLimitStore = new DelegatingRateLimitStore('ytdl:rate-limit:auth:');
const docsRateLimitStore = new DelegatingRateLimitStore('ytdl:rate-limit:docs:');

const testCookiesRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    validate: rateLimitValidateOptions,
    store: testCookiesRateLimitStore,
    passOnStoreError: false,
    message: {
        success: false,
        error: 'Too many cookie test requests. Please wait a minute and try again.'
    }
});

const apiRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    validate: rateLimitValidateOptions,
    store: apiRateLimitStore,
    passOnStoreError: false,
    // Keep routine read-only browsing/status requests usable while protecting mutating/file-system routes.
    skip: skipApiRateLimit
});

const authRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 25,
    standardHeaders: true,
    legacyHeaders: false,
    validate: rateLimitValidateOptions,
    store: authRateLimitStore,
    passOnStoreError: false,
    skip: skipAuthRateLimit,
    message: {
        success: false,
        error: 'Too many authentication requests. Please wait and try again.'
    }
});

const docsRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    validate: rateLimitValidateOptions,
    store: docsRateLimitStore,
    passOnStoreError: false
});

// Wrong current passwords allowed per account when changing its password (see
// proveCurrentPassword). Counted in the store directly rather than by a limiter, which would
// count every request to the route by address.
const REAUTHENTICATION_WINDOW_MS = 15 * 60 * 1000;
const REAUTHENTICATION_TRIES = 5;
const reauthenticationRateLimitStore = new DelegatingRateLimitStore('ytdl:rate-limit:reauthentication:');
reauthenticationRateLimitStore.init({windowMs: REAUTHENTICATION_WINDOW_MS});

function clearRedisRateLimitReconnectTimer() {
    if (!redisRateLimitReconnectTimer) return;
    clearTimeout(redisRateLimitReconnectTimer);
    redisRateLimitReconnectTimer = null;
}

function scheduleRedisRateLimitReconnect(delayMs = 5000) {
    if (!redisRateLimitConnectionString || redisRateLimitReconnectTimer) return;

    redisRateLimitReconnectTimer = setTimeout(async () => {
        redisRateLimitReconnectTimer = null;
        const connected = await connectRedisRateLimitClient(redisRateLimitConnectionString, { scheduleRetryOnFailure: true });
        if (!connected) scheduleRedisRateLimitReconnect(delayMs);
    }, delayMs);
}

function attachRedisRateLimitClientEventHandlers(client) {
    client.on('ready', () => {
        logger.info('Redis rate-limit client ready.');
    });
    client.on('reconnecting', () => {
        logger.warn('Redis rate-limit client reconnecting. Using in-memory rate limiting until Redis is ready again.');
    });
    client.on('end', () => {
        logger.warn('Redis rate-limit client connection ended.');
    });
}

async function connectRedisRateLimitClient(connectionString, options = {}) {
    const { scheduleRetryOnFailure = false } = options;

    try {
        const client = await redis_store.createConnection(connectionString, {
            onError: error => {
                logger.warn(`Redis rate-limit client error: ${error.message}`);
            }
        });

        attachRedisRateLimitClientEventHandlers(client);
        clearRedisRateLimitReconnectTimer();
        redisRateLimitClient = client;
        await testCookiesRateLimitStore.useRedisStore(redisRateLimitClient);
        await apiRateLimitStore.useRedisStore(redisRateLimitClient);
        await authRateLimitStore.useRedisStore(redisRateLimitClient);
        await docsRateLimitStore.useRedisStore(redisRateLimitClient);
        await burnRateLimitStore.useRedisStore(redisRateLimitClient);
        await reauthenticationRateLimitStore.useRedisStore(redisRateLimitClient);
        logger.info('Redis-backed rate limiting enabled.');
        return true;
    } catch (error) {
        logger.warn(`Redis rate-limit store initialization failed. Using in-memory rate limiting instead. ${error.message}`);
        if (scheduleRetryOnFailure) scheduleRedisRateLimitReconnect();
        return false;
    }
}

async function initializeRateLimiters() {
    await testCookiesRateLimitStore.useMemoryStore();
    await apiRateLimitStore.useMemoryStore();
    await authRateLimitStore.useMemoryStore();
    await docsRateLimitStore.useMemoryStore();
    await burnRateLimitStore.useMemoryStore();
    await reauthenticationRateLimitStore.useMemoryStore();
    clearRedisRateLimitReconnectTimer();

    if (redisRateLimitClient) {
        await redis_store.closeConnection(redisRateLimitClient).catch(() => null);
        redisRateLimitClient = null;
    }

    const redisConnectionString = config_api.getConfigItem('ytdl_redis_connection_string');
    redisRateLimitConnectionString = typeof redisConnectionString === 'string' ? redisConnectionString.trim() : '';
    if (!redisRateLimitConnectionString) {
        return true;
    }

    return connectRedisRateLimitClient(redisRateLimitConnectionString, { scheduleRetryOnFailure: true });
}

app.use('/api', apiRateLimiter);
app.use('/api/auth', authRateLimiter);

// Reachable before login on purpose: the frontend cannot render a login page without
// knowing the auth method, whether registration is open, and the theme. It cannot use
// optionalJwt for that reason -- an anonymous caller has to get a smaller answer rather
// than a 401 -- so entitlement is resolved here instead, and everyone else gets the file
// with the integration secrets removed.
app.get('/api/config', async function(req, res) {
    const multi_user_mode = !!config_api.getConfigItem('ytdl_multi_user_mode');
    let caller;
    if (multi_user_mode) {
        caller = hasAdminKey(req) ? {role: 'admin'} : await auth_api.getUserFromJWT(req.query.jwt);
    }

    let config_file;
    if (!multi_user_mode) {
        // No accounts exist, so there is nobody to withhold anything from.
        config_file = config_api.getConfigFile();
    } else if (!caller) {
        config_file = config_api.getAnonymousConfigFile();
    } else if (caller.role === 'admin' && !caller.shadow) {
        // Admin rather than the 'settings' permission: /api/setConfig is admin-only, so a
        // delegated user cannot save these anyway -- there is no reason to show them every
        // integration credential on the way to a page they cannot submit.
        config_file = config_api.getConfigFile();
    } else {
        config_file = config_api.getRedactedConfigFile();
    }
    res.send({
        config_file: config_file,
        ytdlp_impersonation_available: config_api.isYtDlpImpersonationDependencyEnvEnabled(),
        transcoding_status: transcoding_api.getStatus(),
        // How the server was started, which Settings shows but the config file does not hold.
        // Nobody who has not signed in needs it.
        server_runtime: config_file && (!multi_user_mode || caller) ? getServerRuntime() : null,
        success: !!config_file
    });
});

/*************************************************
 * Header sign-in is set in the environment, the
 * way OIDC is, and the settings page sends the
 * whole config back on every save. So the stored
 * header_auth section is kept whatever the page
 * sent, and a save that would stop the server from
 * starting again -- OIDC or LDAP alongside header
 * sign-in, or no multi-user mode -- is refused.
 *
 * Returns why the save is refused, or null.
 ************************************************/
function keepHeaderAuthSettings(new_config_file) {
    const new_root = new_config_file[CONFIG_ROOT_KEY];
    const stored_config = config_api.getConfigFile();
    const stored_users = stored_config && stored_config[CONFIG_ROOT_KEY] ? stored_config[CONFIG_ROOT_KEY]['Users'] : null;
    const stored_header_auth = stored_users ? stored_users['header_auth'] : undefined;

    if (new_root['Users'] && typeof new_root['Users'] === 'object') {
        if (stored_header_auth === undefined) delete new_root['Users']['header_auth'];
        else new_root['Users']['header_auth'] = stored_header_auth;
    }

    if (!header_auth_api.isEnabled() && !header_auth_api.isConfiguredOn(stored_header_auth)) return null;
    return header_auth_api.findConflictInConfig(new_root);
}

app.post('/api/setConfig', optionalJwt, requireAdmin, async function(req, res) {
    let new_config_file = normalizeConfigRoot(req.body.new_config_file);
    if (new_config_file && new_config_file[CONFIG_ROOT_KEY]) {
        try {
            local_ai.validateSettings(new_config_file[CONFIG_ROOT_KEY].Advanced?.ai);
        } catch (error) {
            return res.status(400).send({success: false, error: error.message});
        }
        const header_auth_conflict = keepHeaderAuthSettings(new_config_file);
        if (header_auth_conflict) {
            logger.error(`Refusing to save the config: ${header_auth_conflict}`);
            res.status(400).send({success: false, error: header_auth_conflict});
            return;
        }

        let success = config_api.setConfigFile(new_config_file);
        loadConfigValues(); // reloads config values that exist as variables
        await share_manager.applyExpiryLimit().catch(err => logger.error(`Could not apply the shared link expiry: ${err.message}`));
        res.send({
            success: success
        });
    } else {
        logger.error('Tried to save invalid config file!')
        res.sendStatus(400);
    }
});

// The AI server's address and key, saved on their own so its models can be listed before the
// rest of the settings are saved. The server is only ever asked for what is saved.
app.post('/api/setAIServer', optionalJwt, requireAdmin, (req, res) => {
    const server = {
        base_url: typeof req.body?.base_url === 'string' ? req.body.base_url.trim() : '',
        api_key: typeof req.body?.api_key === 'string' ? req.body.api_key : ''
    };
    try {
        local_ai.validateServer(server);
    } catch (error) {
        return res.status(400).send({success: false, error: error.message});
    }
    const success = config_api.setConfigItems([
        {key: 'ytdl_ai_base_url', value: server.base_url},
        {key: 'ytdl_ai_api_key', value: server.api_key}
    ]);
    res.send({success});
});

// The models on the saved AI server, for choosing one in the settings.
app.post('/api/getAIModels', optionalJwt, requireAdmin, async (req, res) => {
    try {
        const models = await local_ai.listModels();
        logger.verbose(`Found ${models.length} model(s) on the AI server at ${local_ai.apiRoot(local_ai.settings().base_url)}.`);
        res.send({models});
    } catch (error) {
        logger.warn(`Could not list the models on the AI server: ${error.message}`);
        res.status(400).send({success: false, error: error.message});
    }
});

// What the saved Whisper server runs, for the settings page to show it is the right one.
app.post('/api/getWhisperInfo', optionalJwt, requireAdmin, async (req, res) => {
    try {
        const info = await local_ai.describeWhisper(local_ai.settings(), {requireEnabled: false});
        logger.verbose(`The Whisper server at ${local_ai.whisperAddress(local_ai.settings().whisper_url).label} runs ${info.name}.`);
        res.send(info);
    } catch (error) {
        logger.warn(`Could not ask the Whisper server what it runs: ${error.message}`);
        res.status(400).send({success: false, error: error.message});
    }
});

app.get('/api/versionInfo', (req, res) => {
    res.send({
        version_info: version_info,
        downloader_info: youtubedl_api.getAllYoutubeDLDetails()
    });
});

app.get('/openapi.yaml', docsRateLimiter, (req, res) => {
    if (!documentation_api_enabled || !openapi_spec_path) {
        res.sendStatus(404);
        return;
    }

    res.type('application/yaml');
    res.sendFile(openapi_spec_path, utils.sendFileOptions());
});

app.use('/docs', docsRateLimiter, (req, res, next) => {
    if (!documentation_api_enabled || !documentation_api_handler) {
        res.sendStatus(404);
        return;
    }

    documentation_api_handler(req, res, next);
});

app.post('/api/restartServer', optionalJwt, requireAdmin, (req, res) => {
    // delayed by a little bit so that the client gets a response
    setTimeout(() => {utils.restartServer()}, 100);
    res.send({success: true});
});

app.get('/api/getDBInfo', optionalJwt, requireAdmin, async (req, res) => {
    const db_info = await db_api.getDBStats();
    res.send(db_info);
});

app.post('/api/transferDB', optionalJwt, requireAdmin, async (req, res) => {
    const local_to_remote = req.body.local_to_remote;
    let success;
    let error = '';
    const configured_remote_db_type = db_api.getConfiguredRemoteDBType({ preferMigrationTarget: true });
    const configured_remote_db_label = db_api.getDBLabel(configured_remote_db_type);
    if (local_to_remote === config_api.getConfigItem('ytdl_use_local_db')) {
        success = await db_api.transferDB(local_to_remote);
        if (!success) error = 'Unknown error';
        else config_api.setConfigItem('ytdl_use_local_db', !local_to_remote);
    } else {
        success = false;
        error = `Failed to transfer DB as it cannot transition into its current status: ${local_to_remote ? configured_remote_db_label : 'Local DB'}`;
        logger.error(error);
    }

    res.send({success: success, error: error});
});

app.post('/api/testConnectionString', optionalJwt, requireAdmin, async (req, res) => {
    const connection_string = req.body.connection_string;
    let success;
    let error = '';
    if (redis_store.isRedisConnectionString(connection_string)) {
        const result = await redis_store.testConnectionString(connection_string);
        success = result.success;
        error = result.error || '';
    } else {
        success = await db_api.connectToDB(0, true, connection_string);
        if (!success) error = 'Connection string failed.';
    }

    res.send({success: success, error: error});
});

/*************************************************
 * customArgs, additionalArgs and customOutput are
 * the advanced download feature. The permission
 * that names it was only ever checked on the dialog
 * that previews the arguments, not on the endpoints
 * that hand them to the downloader -- so it has to
 * be checked wherever they are accepted.
 *
 * The argument content is then checked regardless
 * of the answer: holding advanced_download is not
 * meant to include running commands as the server.
 ************************************************/
async function refuseUnsafeDownloadOptions(req, options, url = undefined) {
    if (utils.hasAdvancedDownloadOptions(options) && config_api.getConfigItem('ytdl_multi_user_mode')) {
        if (!req.user) return {status: 401, error: 'Authentication required'};
        const allowed = req.effective_permissions ? req.effective_permissions.includes('advanced_download')
            : await auth_api.userHasPermission(req.user.uid, 'advanced_download');
        if (!allowed) {
            return {status: 403, error: 'Missing the \'advanced_download\' permission'};
        }
    }

    for (const field of ['customArgs', 'additionalArgs']) {
        const disallowed_args = utils.findDisallowedDownloadArgs(options[field]);
        if (disallowed_args.length) {
            logger.error(`Refusing a download: ${field} contained ${disallowed_args.join(', ')}.`);
            return {status: 400, error: `These arguments are not allowed: ${disallowed_args.join(', ')}`};
        }
    }

    // Rejected here as well as at the downloader, so the caller is told why rather than
    // watching a download quietly fail to appear.
    if (url !== undefined && !utils.isAllowedDownloadURL(url)) {
        return {status: 400, error: 'Only http and https URLs can be downloaded'};
    }

    return null;
}

app.post('/api/downloadFile', optionalJwt, requireAuthenticated, async function(req, res) {
    req.setTimeout(0); // remove timeout in case of long videos
    const url = req.body.url;
    const type = req.body.type ? req.body.type : 'video';
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    const options = {
        customArgs: req.body.customArgs,
        additionalArgs: req.body.additionalArgs,
        customOutput: req.body.customOutput,
        selectedHeight: req.body.selectedHeight,
        maxHeight: req.body.maxHeight,
        customQualityConfiguration: req.body.customQualityConfiguration,
        selectedAudioLanguage: req.body.selectedAudioLanguage,
        selectedSubtitleLanguage: req.body.selectedSubtitleLanguage,
        selectedSubtitleType: req.body.selectedSubtitleType,
        youtubeUsername: req.body.youtubeUsername,
        youtubePassword: req.body.youtubePassword,
        ui_uid: req.body.ui_uid,
        cropFileSettings: req.body.cropFileSettings,
        ignoreArchive: req.body.ignoreArchive,
        disableSponsorBlock: req.body.disableSponsorBlock,
        channelSearchPlaylist: !!req.body.channelSearchPlaylist,
        // Leaves out what the library already has, whatever the duplicate warning setting says.
        skipDuplicates: req.body.skipDuplicates === true
    };

    const refusal = await refuseUnsafeDownloadOptions(req, options, url);
    if (refusal) {
        res.status(refusal.status).send({success: false, error: refusal.error});
        return;
    }

    // yt-dlp cannot read one, so it would only fail in the queue.
    if (spotify_api.parsePlaylistId(url)) {
        res.status(400).send({success: false, error: 'A Spotify playlist is synced, not downloaded: send it to /api/syncSpotifyPlaylist as audio or video.'});
        return;
    }

    const downloads = await downloader_api.createDownloads(url, type, options, user_uid);

    if (downloads && downloads.length > 0) {
        res.send({download: downloads[0], downloads: downloads});
    } else {
        res.sendStatus(500);
    }
});

/*************************************************
 * A pasted list of links, queued at the default
 * settings. A request per link runs into the API
 * rate limit a few hundred links in, so a list
 * comes in one request, or in a few when it is
 * long: the app sends 250 links at a time, which
 * keeps each well inside the request body limit.
 ************************************************/
const BULK_DOWNLOAD_MAX_URLS = 1000;

app.post('/api/downloadFiles', optionalJwt, requireAuthenticated, async function(req, res) {
    const urls = req.body.urls;
    if (!Array.isArray(urls) || urls.length === 0) {
        res.status(400).send({success: false, error: 'URLs must be provided as a non-empty array.'});
        return;
    }
    if (urls.length > BULK_DOWNLOAD_MAX_URLS) {
        res.status(400).send({success: false, error: `A maximum of ${BULK_DOWNLOAD_MAX_URLS} URLs may be queued at once.`});
        return;
    }

    const type = req.body.type === 'audio' ? 'audio' : 'video';
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    const result = await downloader_api.createBulkDownloads(urls, type, user_uid);
    res.send({success: true, ...result});
});

// Synced playlists: Spotify's, and YouTube's

function describeSyncedPlaylist(playlist) {
    return {
        id: playlist.id,
        url: playlist.url,
        name: playlist.name,
        owner: playlist.owner,
        cover_url: playlist.cover_url,
        track_count: playlist.tracks.length,
        total: playlist.total,
        complete: playlist.complete
    };
}

// The source's own failures are told to the user as they are. Anything else is a bug here.
function sendPlaylistReadFailure(res, sync_api, err) {
    const expected = err instanceof sync_api.SOURCE.Error;
    if (!expected) logger.error(`Reading a ${sync_api.SOURCE.label} playlist failed: ${err && err.stack ? err.stack : err}`);
    res.send({success: false, error: expected ? err.message : 'Could not read the playlist. The server log says why.'});
}

/*************************************************
 * A playlist pasted where a link goes, read for
 * the dialog that asks whether to sync it as audio
 * or video, with this user's sync of it if there
 * is one.
 ************************************************/
async function readPlaylistForSync(req, res, sync_api) {
    const playlist_id = sync_api.parsePlaylistId(req.body.url);
    if (!playlist_id) {
        res.status(400).send({success: false, error: `That is not a ${sync_api.SOURCE.label} playlist link.`});
        return;
    }
    const user_uid = req.isAuthenticated() ? req.user.uid : null;

    let playlist;
    try {
        playlist = await sync_api.fetchPlaylist(playlist_id);
    } catch (err) {
        sendPlaylistReadFailure(res, sync_api, err);
        return;
    }
    const sync = await sync_api.findSync(playlist_id, user_uid);
    res.send({success: true, playlist: describeSyncedPlaylist(playlist), sync: sync_api.describeSync(sync)});
}

/*************************************************
 * Syncs a playlist into the library, as audio or
 * video: makes its sync and the task that runs it,
 * or finds the ones it has, and runs it now unless
 * it is running already.
 ************************************************/
async function syncPlaylist(req, res, sync_api) {
    const playlist_id = sync_api.parsePlaylistId(req.body.url);
    if (!playlist_id) {
        res.status(400).send({success: false, error: `That is not a ${sync_api.SOURCE.label} playlist link.`});
        return;
    }
    const type = req.body.type;
    if (!sync_api.isValidType(type)) {
        res.status(400).send({success: false, error: 'The type has to be audio or video.'});
        return;
    }
    const user_uid = req.isAuthenticated() ? req.user.uid : null;

    let playlist;
    try {
        playlist = await sync_api.fetchPlaylist(playlist_id);
    } catch (err) {
        sendPlaylistReadFailure(res, sync_api, err);
        return;
    }

    const {sync, created} = await sync_api.createOrUpdateSync(playlist, type, user_uid, req.body.url);
    const task_key = await tasks_api.ensureSyncTask(sync_api, sync);
    const task = await db_api.getRecord('tasks', {key: task_key});
    const already_running = !!(task && (task.running || task.confirming));
    if (!already_running) {
        tasks_api.executeRun(task_key).catch(err => logger.error(`Task '${task_key}' failed: ${err.message}`));
    }

    res.send({
        success: true,
        created: created,
        already_running: already_running,
        task_key: task_key,
        playlist: describeSyncedPlaylist(playlist),
        sync: sync_api.describeSync(sync)
    });
}

app.post('/api/getSpotifyPlaylist', optionalJwt, requireAuthenticated, (req, res) => readPlaylistForSync(req, res, spotify_api));
app.post('/api/syncSpotifyPlaylist', optionalJwt, requireAuthenticated, (req, res) => syncPlaylist(req, res, spotify_api));
app.post('/api/getYouTubePlaylist', optionalJwt, requireAuthenticated, (req, res) => readPlaylistForSync(req, res, youtube_playlist_api));
app.post('/api/syncYouTubePlaylist', optionalJwt, requireAuthenticated, (req, res) => syncPlaylist(req, res, youtube_playlist_api));

app.post('/api/killAllDownloads', optionalJwt, requireAdmin, async function(req, res) {
    const result_obj = await youtubedl_api.killAllDownloads();
    res.send(result_obj);
});

app.post('/api/deleteOrphanFiles', optionalJwt, requireAdmin, async function(req, res) {
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    const result = await files_api.deleteOrphanFiles(user_uid);
    res.send(result);
});

app.post('/api/generateArgs', optionalJwt, requirePermission('advanced_download'), async function(req, res) {
    const url = req.body.url;
    const type = req.body.type;
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    const options = {
        customArgs: req.body.customArgs,
        additionalArgs: req.body.additionalArgs,
        customOutput: req.body.customOutput,
        selectedHeight: req.body.selectedHeight,
        maxHeight: req.body.maxHeight,
        customQualityConfiguration: req.body.customQualityConfiguration,
        selectedAudioLanguage: req.body.selectedAudioLanguage,
        selectedSubtitleLanguage: req.body.selectedSubtitleLanguage,
        selectedSubtitleType: req.body.selectedSubtitleType,
        youtubeUsername: req.body.youtubeUsername,
        youtubePassword: req.body.youtubePassword,
        ui_uid: req.body.ui_uid,
        cropFileSettings: req.body.cropFileSettings,
        disableSponsorBlock: req.body.disableSponsorBlock
    };

    const refusal = await refuseUnsafeDownloadOptions(req, options, url);
    if (refusal) {
        res.status(refusal.status).send({success: false, error: refusal.error});
        return;
    }

    // The preview is generated without the administrator's global arguments unless the
    // caller is one: advanced_download is delegable, and those arguments are a secret the
    // settings page already withholds from everybody else.
    const caller_may_see_global_args = !config_api.getConfigItem('ytdl_multi_user_mode')
        || (req.isAuthenticated() && !!req.user && req.user.role === 'admin');

    const args = await downloader_api.generateArgs(url, type, options, user_uid, true, caller_may_see_global_args);
    res.send({args: args});
});

// gets all download mp3s
app.get('/api/getMp3s', optionalJwt, requireAuthenticated, async function(req, res) {
    // TODO: simplify
    let mp3s = await db_api.getRecords('files', {isAudio: true});
    let playlists = await db_api.getRecords('playlists');
    const is_authenticated = req.isAuthenticated();
    if (is_authenticated) {
        // get user audio files/playlists
        auth_api.passport.authenticate('jwt')
        mp3s = await db_api.getRecords('files', {user_uid: req.user.uid, isAudio: true});
        playlists = await db_api.getRecords('playlists', {user_uid: req.user.uid}); // TODO: remove?
    }

    mp3s = JSON.parse(JSON.stringify(mp3s));

    res.send({
        mp3s: mp3s,
        playlists: playlists
    });
});

// gets all download mp4s
app.get('/api/getMp4s', optionalJwt, requireAuthenticated, async function(req, res) {
    let mp4s = await db_api.getRecords('files', {isAudio: false});
    let playlists = await db_api.getRecords('playlists');

    const is_authenticated = req.isAuthenticated();
    if (is_authenticated) {
        // get user videos/playlists
        auth_api.passport.authenticate('jwt')
        mp4s = await db_api.getRecords('files', {user_uid: req.user.uid, isAudio: false});
        playlists = await db_api.getRecords('playlists', {user_uid: req.user.uid}); // TODO: remove?
    }

    mp4s = JSON.parse(JSON.stringify(mp4s));

    res.send({
        mp4s: mp4s,
        playlists: playlists
    });
});

app.post('/api/getFile', optionalJwt, requireAuthenticatedOrShared, resolveLibraryOwner, async function (req, res) {
    const uid = req.body.uid;
    const uuid = req.body.uuid;
    let file;
    if (req.isAuthenticated()) {
        file = await files_api.getVideo(uid, libraryOwnerUid(req));
    } else if (uuid) {
        file = await auth_api.getUserVideo(uuid, uid, true);
    } else {
        file = await files_api.getVideo(uid);
    }

    // check if chat exists for twitch videos
    if (file && file['url'].includes('twitch.tv')) file['chat_exists'] = fs.existsSync(file['path'].substring(0, file['path'].length - 4) + '.twitch_chat.json');
    if (file) file = await files_api.attachFilePlaybackMetadata(file, true);
    if (file) file = await ai_transcription.attachTranscript(file);

    if (file) {
        res.send({
            success: true,
            file: file
        });
    } else {
        res.send({
            success: false
        });
    }
});

app.post('/api/getAllFiles', optionalJwt, requireAuthenticated, resolveLibraryOwner, async function (req, res) {
    // these are returned
    const sort = req.body.sort;
    const range = req.body.range;
    const text_search = req.body.text_search;
    const file_type_filter = req.body.file_type_filter;
    const favorite_filter = req.body.favorite_filter;
    const watch_later_filter = req.body.watch_later_filter;
    const category_filter_uids = req.body.category_filter_uids;
    const sub_id = req.body.sub_id;
    const include_chapters = req.body.include_chapters === true;
    const uuid = libraryOwnerUid(req);

    const {files, file_count} = await files_api.getAllFiles(sort, range, text_search, file_type_filter, favorite_filter, sub_id, uuid, category_filter_uids, watch_later_filter);
    const parsed_files = include_chapters ? files_api.attachFileChaptersCollection(files) : files;

    res.send({
        files: parsed_files,
        file_count: file_count,
    });
});

// Administrators only: it covers every account's library, so it says when somebody's private
// library changed. library-hash.js describes what moves it.
app.get('/api/getLibraryHash', optionalJwt, requireAdmin, async function (req, res) {
    res.set('Cache-Control', 'no-store').send({hash: await library_hash.compute()});
});

app.post('/api/getDuplicateSummary', optionalJwt, requirePermission('filemanager'), async function (req, res) {
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    const summary = await files_api.getDuplicateSummary(user_uid);
    res.send(summary);
});

app.post('/api/getDuplicates', optionalJwt, requirePermission('filemanager'), async function (req, res) {
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    const duplicates = await files_api.getDuplicateGroups(user_uid);
    res.send({
        duplicates: duplicates
    });
});

app.post('/api/removeNewestDuplicates', optionalJwt, requirePermission('filemanager'), async function (req, res) {
    const duplicate_key = req.body.duplicate_key;
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    const result = await files_api.removeNewestDuplicates(duplicate_key, user_uid);
    res.send(result);
});

app.post('/api/removeDuplicates', optionalJwt, requirePermission('filemanager'), async function (req, res) {
    const duplicate_key = req.body.duplicate_key;
    const removal_mode = req.body.removal_mode;
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    const result = await files_api.removeDuplicates(duplicate_key, removal_mode, user_uid);
    res.send(result);
});

// Fields the video info dialog can edit. Anything else in change_obj is dropped rather
// than written: the record also holds ownership and identity fields, and this endpoint
// has no business letting a client rewrite those.
const EDITABLE_FILE_FIELDS = [
    'title', 'uploader', 'url', 'upload_date', 'description', 'view_count',
    'local_view_count', 'height', 'abr', 'size', 'isAudio', 'favorite', 'watch_later',
    'category', 'thumbnailURL', 'thumbnailPath'
];

// path is deliberately absent: the video info dialog only displays it, and letting a
// caller write it turns this into a way to point a record at another user's media -- or
// at a directory, which the delete path then removes recursively.
//
// thumbnailPath is editable because the dialog really does edit it, so it is checked
// instead: it has to land inside a directory this server already serves.
const PATH_FILE_FIELDS = ['thumbnailPath'];

app.post('/api/updateFile', optionalJwt, requirePermission('filemanager'), async function (req, res) {
    const uid = req.body.uid;
    const change_obj = req.body.change_obj;
    const user_uid = req.isAuthenticated() ? req.user.uid : null;

    if (!change_obj || typeof change_obj !== 'object' || Array.isArray(change_obj)) {
        res.send({success: false, error: 'No changes provided'});
        return;
    }

    const filtered_change_obj = {};
    for (const field of EDITABLE_FILE_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(change_obj, field)) filtered_change_obj[field] = change_obj[field];
    }

    for (const field of PATH_FILE_FIELDS) {
        if (!Object.prototype.hasOwnProperty.call(filtered_change_obj, field)) continue;
        if (!utils.isPathInsideMediaRoots(filtered_change_obj[field], user_uid)) {
            logger.error(`Refusing to set ${field} on file ${uid} to a path outside the caller's media folders.`);
            res.send({success: false, error: `${field} must be inside a configured media folder`});
            return;
        }
    }

    if (Object.keys(filtered_change_obj).length === 0) {
        res.send({success: false, error: 'No editable changes provided'});
        return;
    }

    // Scoped to the caller in multi-user mode, so one user cannot edit another's records.
    const updated = await files_api.updateFileRecord(uid, filtered_change_obj, user_uid);

    if (!updated) {
        res.send({
            success: false,
            error: 'File could not be found'
        });
    } else {
        res.send({
            success: true
        });
    }
});

app.post('/api/generateThumbnail', optionalJwt, requirePermission('filemanager'), async function (req, res) {
    const uid = req.body.uid;
    const timestamp_seconds = req.body.timestamp_seconds;
    const user_uid = req.isAuthenticated() ? req.user.uid : null;

    // Scoped to the caller in multi-user mode, so one user cannot rewrite another's art.
    const file_filter = {uid: uid};
    if (config_api.getConfigItem('ytdl_multi_user_mode') && user_uid) file_filter['user_uid'] = user_uid;

    const file_obj = await db_api.getRecord('files', file_filter);
    if (!file_obj) {
        res.send({success: false, error: 'File could not be found'});
        return;
    }

    const generated = await thumbnails_api.generateThumbnailForFile(file_obj, {timestamp_seconds: timestamp_seconds});
    if (!generated) {
        res.send({success: false, error: 'Could not generate cover art for this file'});
        return;
    }

    // method tells the caller whether the timestamp had any say in the result, so the UI can
    // offer to pick a different frame only when a frame is what it got.
    res.send({
        success: true,
        thumbnailPath: generated.thumbnail_path,
        thumbnail_updated_at: generated.thumbnail_updated_at,
        method: generated.method,
        seek_seconds: generated.seek_seconds
    });
});

// The file a request names, scoped to the caller in multi-user mode, so one user cannot have
// another's files transcribed or see how it is going.
async function getCallerFile(req) {
    const uid = req.body?.uid;
    if (typeof uid !== 'string' || !uid) return null;
    const file_filter = {uid: uid};
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    if (config_api.getConfigItem('ytdl_multi_user_mode') && user_uid) file_filter['user_uid'] = user_uid;
    return await db_api.getRecord('files', file_filter);
}

// Transcribes one file on its own, from its info dialog, with Auto-transcribe's options, for
// those who may run the task itself. That can take many minutes, so it runs in the background,
// and the dialog asks how it is going.
app.post('/api/transcribeFile', optionalJwt, requirePermission('tasks_manager'), async function (req, res) {
    const file_obj = await getCallerFile(req);
    if (!file_obj) {
        res.send({success: false, error: 'File could not be found'});
        return;
    }

    try {
        await ai_transcription.transcribe(file_obj);
    } catch (error) {
        logger.warn(`Could not start transcribing file ${file_obj.uid}: ${error.message}`);
        res.send({success: false, error: error.message});
        return;
    }
    res.send({success: true});
});

app.post('/api/getTranscriptionStatus', optionalJwt, requirePermission('tasks_manager'), async function (req, res) {
    const file_obj = await getCallerFile(req);
    if (!file_obj) {
        res.send({success: false, error: 'File could not be found'});
        return;
    }

    const status = ai_transcription.getStatus(file_obj.uid);
    res.send({success: true, status: status?.status ?? null, percent: status?.percent ?? null, error: status?.error ?? null});
});

// The comments saved for a file, for whoever may watch it.
app.post('/api/getComments', optionalJwt, requireAuthenticatedOrShared, resolveLibraryOwner, async function (req, res) {
    if (!comments_api.isEnabled()) {
        res.send({success: false, error: 'Comments are disabled.'});
        return;
    }
    const multi_user_mode = config_api.getConfigItem('ytdl_multi_user_mode');
    const uid = req.body.uid;
    // A share link has no user, and names the file's owner in the body, beside its uid.
    const owner_uid = !multi_user_mode ? null : (req.user ? libraryOwnerUid(req) : req.body.uuid);
    if (typeof uid !== 'string' || !uid || (multi_user_mode && (typeof owner_uid !== 'string' || !owner_uid))) {
        res.send({success: false, error: 'File could not be found'});
        return;
    }
    const file_obj = await files_api.getVideo(uid, owner_uid);
    if (!file_obj) {
        res.send({success: false, error: 'File could not be found'});
        return;
    }

    // Only the owner may ask the source for more, which also rewrites the file's metadata.
    const can_retrieve = !multi_user_mode || (!!req.user && !req.library_owner && file_obj.user_uid === req.user.uid
        && req.user.shadow_session?.access !== 'read_only');
    const comments = await comments_api.describeFile(file_obj);
    res.send({success: true, ...comments, can_retrieve});
});

// Starts retrieving a file's comments from its source. Page 1 is saved with the file, and each
// later page reads further than that. Answers as soon as it has started.
app.post('/api/retrieveComments', optionalJwt, requireAuthenticated, async function (req, res) {
    const file_obj = await getCallerFile(req);
    if (!file_obj) {
        res.send({success: false, error: 'File could not be found'});
        return;
    }

    try {
        await comments_api.retrieve(file_obj, req.body.page ?? 1);
    } catch (error) {
        logger.warn(`Could not start retrieving the comments of file ${file_obj.uid}: ${error.message}`);
        res.send({success: false, error: error.message});
        return;
    }
    res.send({success: true});
});

app.post('/api/getCommentRetrievalStatus', optionalJwt, requireAuthenticated, async function (req, res) {
    const file_obj = await getCallerFile(req);
    if (!file_obj || !comments_api.isEnabled()) {
        res.send({success: false, error: 'File could not be found'});
        return;
    }

    const status = comments_api.getStatus(file_obj.uid, req.body.page ?? 1);
    res.send({success: true, status: null, ...status});
});

app.post('/api/checkConcurrentStream', async (req, res) => {
    const uid = req.body.uid;

    const DEAD_SERVER_THRESHOLD = 10;

    if (concurrentStreams[uid] && Date.now()/1000 - concurrentStreams[uid]['unix_timestamp'] > DEAD_SERVER_THRESHOLD) {
        logger.verbose( `Killing dead stream on ${uid}`);
        delete concurrentStreams[uid];
    }

    res.send({stream: concurrentStreams[uid]})
});

app.post('/api/updateConcurrentStream', optionalJwt, requireAuthenticated, async (req, res) => {
    const uid = req.body.uid;
    const playback_timestamp = req.body.playback_timestamp;
    const unix_timestamp = req.body.unix_timestamp;
    const playing = req.body.playing;

    concurrentStreams[uid] = {
        playback_timestamp: playback_timestamp,
        unix_timestamp: unix_timestamp,
        playing: playing
    }

    res.send({stream: concurrentStreams[uid]})
});

app.post('/api/getFullTwitchChat', optionalJwt, requireAuthenticated, async (req, res) => {
    const id = req.body.id;
    const type = req.body.type;
    let uuid = req.body.uuid;
    const sub = req.body.sub;
    let user_uid = null;

    if (req.isAuthenticated()) {
        user_uid = req.user.uid;
        uuid = req.user.uid;
    }

    const chat_file = await twitch_api.getTwitchChatByFileID(id, type, user_uid, uuid, sub);

    res.send({
        chat: chat_file
    });
});

app.post('/api/downloadTwitchChatByVODID', optionalJwt, requireAuthenticated, async (req, res) => {
    const id = req.body.id;
    const type = req.body.type;
    const vodId = req.body.vodId;
    let uuid = req.body.uuid;
    const sub = req.body.sub;
    let user_uid = null;

    if (req.isAuthenticated()) {
        user_uid = req.user.uid;
        uuid = req.user.uid;
    }

    // check if file already exists. if so, send that instead
    const file_exists_check = await twitch_api.getTwitchChatByFileID(id, type, user_uid, uuid, sub);
    if (file_exists_check) {
        res.send({chat: file_exists_check});
        return;
    }

    const full_chat = await twitch_api.downloadTwitchChatByVODID(vodId, id, type, user_uid, sub);

    res.send({
        chat: full_chat
    });
});

// video sharing
app.post('/api/enableSharing', optionalJwt, requirePermission('sharing'), async (req, res) => {
    const uid = req.body.uid;
    const is_playlist = req.body.is_playlist;
    if (!share_links.isExpiry(req.body.expires)) {
        res.status(400).send({success: false, error: 'expires must be a time still to come, in milliseconds'});
        return;
    }
    const expires = share_links.limitExpiry(req.body.expires);
    let success;
    // multi-user mode
    if (req.isAuthenticated()) {
        // if multi user mode, use this method instead
        success = await auth_api.changeSharingMode(req.user.uid, uid, is_playlist, true, expires);
        res.send({success: success, expires: success ? expires : null});
        return;
    }

    // single-user mode
    try {
        success = true;
        if (is_playlist) {
            await db_api.updateRecord('playlists', {id: uid}, {sharingEnabled: true, share_expires: expires});
        } else {
            await db_api.updateRecord('files', {uid: uid}, {sharingEnabled: true, share_expires: expires});
        }
    } catch(err) {
        logger.error(err);
        success = false;
    }

    res.send({
        success: success,
        expires: success ? expires : null
    });
});

app.post('/api/disableSharing', optionalJwt, requirePermission('sharing'), async function(req, res) {
    const type = req.body.type;
    const uid = req.body.uid;
    const is_playlist = req.body.is_playlist;
    let success;

    // Was unscoped in exactly the way enableSharing was, and is fixed the same way: the
    // owner check lives in changeSharingMode so both directions go through it.
    if (req.isAuthenticated()) {
        success = await auth_api.changeSharingMode(req.user.uid, uid, is_playlist, false);
        res.send({success: success});
        return;
    }

    try {
        success = true;
        if (!is_playlist && type !== 'subscription') {
            await db_api.updateRecord('files', {uid: uid}, {sharingEnabled: false, share_expires: null})
        } else if (is_playlist) {
            await db_api.updateRecord(`playlists`, {id: uid}, {sharingEnabled: false, share_expires: null});
        } else {
            // error
            success = false;
        }

    } catch {
        success = false;
    }

    res.send({
        success: success
    });
});

// What is shared, with a file or playlist's ordinary link or a burn link.
app.post('/api/getSharedLinks', optionalJwt, requirePermission('sharing'), share_manager.list);
app.post('/api/deleteSharedLink', optionalJwt, requirePermission('sharing'), share_manager.remove);
app.post('/api/createBurnLink', optionalJwt, requirePermission('sharing'), burn_links.create);

// Short share links. Ahead of the pages below, which would send the link to the OIDC login.
app.get('/s/:share_id', apiRateLimiter, share_links.redirect);
app.get('/api/resolvePlayerLink/:share_id', optionalJwt, requireAuthenticated, resolveLibraryOwner, share_links.resolvePlayerLink);

/*************************************************
 * Unauthenticated by necessity: the player calls it
 * for a shared video, and a share link carries no
 * session. That is not a reason to accept any uid
 * that is named, though.
 *
 * An authenticated caller writes to their own
 * records. Anybody else has to demonstrate the same
 * capability a share link does -- the file is
 * shared, or it belongs to a shared playlist --
 * rather than merely knowing an owner uid and a
 * file uid, both of which appear in ordinary URLs.
 ************************************************/
app.post('/api/incrementViewCount', resolveJwtIfPresent, async (req, res) => {
    const file_uid = req.body.file_uid;
    const sub_id = req.body.sub_id;
    const playlist_id = req.body.playlist_id;
    const multi_user_mode = !!config_api.getConfigItem('ytdl_multi_user_mode');
    const authenticated_uid = req.isAuthenticated() && req.user ? req.user.uid : null;

    let file_obj = null;
    if (authenticated_uid || !multi_user_mode) {
        file_obj = await files_api.getVideo(file_uid, authenticated_uid, sub_id);
    } else {
        const uuid = req.body.uuid;
        if (!uuid) {
            res.sendStatus(401);
            return;
        }

        if (playlist_id) {
            const playlist = await files_api.getPlaylist(playlist_id, uuid, true);
            const playlist_uids = playlist && Array.isArray(playlist['uids']) ? playlist['uids'] : [];
            if (playlist_uids.includes(file_uid)) file_obj = await files_api.getVideo(file_uid, uuid, sub_id);
        } else {
            // Requires sharingEnabled, which is what a share link actually proves.
            file_obj = await auth_api.getUserVideo(uuid, file_uid, true);
        }

        if (!file_obj) {
            res.sendStatus(401);
            return;
        }
    }

    if (!file_obj) {
        // Used to fall through and write anyway, which incremented a counter on a record
        // the caller could not even read.
        res.sendStatus(404);
        return;
    }

    const current_view_count = file_obj['local_view_count'] ? file_obj['local_view_count'] : 0;
    const new_view_count = current_view_count + 1;

    await db_api.setVideoProperty(file_uid, {local_view_count: new_view_count}, file_obj['user_uid']);

    // A shared-link viewer must not dismiss the owner's notifications.
    if (authenticated_uid || !multi_user_mode) {
        await db_api.removeAllRecords('notifications', {
            type: 'download_complete',
            user_uid: authenticated_uid,
            'data.file_uid': file_uid
        });
    }

    res.send({
        success: true
    });
});

// categories

app.post('/api/getAllCategories', optionalJwt, requireAuthenticated, async (req, res) => {
    const categories = await db_api.getRecords('categories');
    res.send({categories: categories});
});

app.post('/api/createCategory', optionalJwt, requirePermission('settings'), async (req, res) => {
    const name = req.body.name;
    const new_category = {
        name: name,
        uid: uuid(),
        rules: [],
        show_as_filter: false,
        custom_output: ''
    };

    await db_api.insertRecordIntoTable('categories', new_category);

    res.send({
        new_category: new_category,
        success: !!new_category
    });
});

app.post('/api/createDefaultCategories', optionalJwt, requirePermission('settings'), async (req, res) => {
    const existing_categories = await db_api.getRecords('categories');
    if (existing_categories && existing_categories.length > 0) {
        res.send({
            success: false,
            categories: existing_categories,
            error: 'Default categories can only be added when no categories exist.'
        });
        return;
    }

    const categories = await categories_api.createDefaultCategories();
    res.send({
        success: true,
        categories: categories
    });
});

app.post('/api/deleteCategory', optionalJwt, requirePermission('settings'), async (req, res) => {
    const category_uid = req.body.category_uid;

    await db_api.removeRecord('categories', {uid: category_uid});

    res.send({
        success: true
    });
});

app.post('/api/updateCategory', optionalJwt, requirePermission('settings'), async (req, res) => {
    const category = req.body.category;
    await db_api.updateRecord('categories', {uid: category.uid}, category)
    res.send({success: true});
});

app.post('/api/updateCategories', optionalJwt, requirePermission('settings'), async (req, res) => {
    const categories = req.body.categories;
    await db_api.removeAllRecords('categories');
    await db_api.insertRecordsIntoTable('categories', categories);
    res.send({success: true});
});

// subscriptions

app.post('/api/subscribe', optionalJwt, requirePermission('subscriptions'), async (req, res) => {
    let name = req.body.name;
    let url = req.body.url;
    let maxQuality = req.body.maxQuality;
    let timerange = req.body.timerange;
    let audioOnly = req.body.audioOnly;
    let customArgs = req.body.customArgs;
    let customOutput = req.body.customFileOutput;
    let useSubfolder = req.body.useSubfolder;
    let autoCreatePlaylist = req.body.autoCreatePlaylist;
    let retrieveChannelPlaylists = req.body.retrieveChannelPlaylists;
    let titleInclude = req.body.titleInclude;
    let titleExclude = req.body.titleExclude;
    let user_uid = req.isAuthenticated() ? req.user.uid : null;
    const new_sub = {
                        name: name,
                        url: url,
                        maxQuality: maxQuality,
                        id: uuid(),
                        user_uid: user_uid,
                        type: audioOnly ? 'audio' : 'video',
                        use_subfolder: useSubfolder !== false,
                        auto_create_playlist: autoCreatePlaylist === true,
                        retrieve_channel_playlists: retrieveChannelPlaylists === true
                    };

    // adds timerange if it exists, otherwise all videos will be downloaded
    if (timerange) {
        new_sub.timerange = timerange;
    }

    if (customArgs && customArgs !== '') {
        new_sub.custom_args = customArgs;
    }

    if (customOutput && customOutput !== '') {
        new_sub.custom_output = customOutput;
    }

    // Both start blank, which lets every title through.
    if (typeof titleInclude === 'string' && titleInclude.trim() !== '') {
        new_sub.title_include = titleInclude.trim();
    }

    if (typeof titleExclude === 'string' && titleExclude.trim() !== '') {
        new_sub.title_exclude = titleExclude.trim();
    }

    const refusal = await refuseUnsafeDownloadOptions(req, {customArgs: customArgs, customOutput: customOutput}, url);
    if (refusal) {
        res.status(refusal.status).send({success: false, error: refusal.error});
        return;
    }

    const result_obj = await subscriptions_api.subscribe(new_sub, user_uid);

    if (result_obj.success) {
        res.send({
            new_sub: new_sub
        });
    } else {
        res.send({
            new_sub: null,
            error: result_obj.error
        })
    }
});

app.post('/api/unsubscribe', optionalJwt, requirePermission('subscriptions'), async (req, res) => {
    let deleteMode = req.body.deleteMode
    let sub_id = req.body.sub_id;
    let user_uid = req.isAuthenticated() ? req.user.uid : null;

    let result_obj = await subscriptions_api.unsubscribe(sub_id, deleteMode, user_uid);
    if (result_obj.success) {
        res.send({
            success: result_obj.success
        });
    } else {
        res.send({
            success: false,
            error: result_obj.error
        });
    }
});

app.post('/api/deleteSubscriptionFile', optionalJwt, requirePermission('subscriptions'), async (req, res) => {
    let deleteForever = req.body.deleteForever;
    let file_uid = req.body.file_uid;
    const user_uid = req.isAuthenticated() ? req.user.uid : null;

    // Only for what a subscription downloaded. Any other file is deleted through /api/deleteFile,
    // which asks for the filemanager permission this route was a way around.
    const file = await files_api.getVideo(file_uid, user_uid);
    if (!file || !file.sub_id) {
        res.sendStatus(404);
        return;
    }

    let success = await files_api.deleteFile(file_uid, deleteForever, user_uid);

    if (success) {
        res.send({
            success: success
        });
    } else {
        res.sendStatus(500);
    }

});

app.post('/api/getSubscription', optionalJwt, requirePermission('subscriptions'), async (req, res) => {
    let subID = req.body.id;
    let subName = req.body.name; // if included, subID is optional
    const include_videos = req.body.include_videos !== false;
    let user_uid = req.isAuthenticated() ? req.user.uid : null;

    // get sub from db
    let subscription = null;
    if (subID) {
        subscription = await subscriptions_api.getSubscription(subID, user_uid)
    } else if (subName) {
        subscription = await subscriptions_api.getSubscriptionByName(subName, user_uid)
    }

    if (!subscription) {
        // failed to get subscription from db, send 400 error
        res.sendStatus(400);
        return;
    }

    subscription = JSON.parse(JSON.stringify(subscription));
    if (!include_videos) delete subscription['videos'];

    // A subscription whose link could not be read has no name. It is answered for all the
    // same, so its page can show it and offer to remove it.
    const sub_files_filter = {sub_id: subscription.id, ...getScopedFilterByUser(user_uid)};
    const file_count = await db_api.getRecords('files', sub_files_filter, true);
    subscription['file_count'] = file_count;
    subscription['thumbnail_file_uid'] = await subscriptions_api.getSubscriptionThumbnailFileUid(subscription.id);

    if (include_videos) {
        const parsed_files = files_api.attachFileChaptersCollection(await db_api.getRecords('files', sub_files_filter)); // subscription.videos;
        subscription['videos'] = parsed_files;
        // loop through files for extra processing
        for (let i = 0; i < parsed_files.length; i++) {
            const file = parsed_files[i];
            // check if chat exists for twitch videos
            if (file && file['url'].includes('twitch.tv')) file['chat_exists'] = fs.existsSync(file['path'].substring(0, file['path'].length - 4) + '.twitch_chat.json');
        }

        res.send({
            subscription: subscription,
            files: parsed_files
        });
        return;
    }

    res.send({
        subscription: subscription,
        files: []
    });
});

app.post('/api/downloadVideosForSubscription', optionalJwt, requirePermission('subscriptions'), async (req, res) => {
    const subID = req.body.subID;
    const user_uid = req.isAuthenticated() ? req.user.uid : null;

    const sub = await subscriptions_api.getSubscription(subID, user_uid);
    if (!sub) {
        res.send({success: false});
        return;
    }
    subscriptions_api.getVideosForSub(sub.id);
    res.send({
        success: true
    });
});

app.post('/api/updateSubscription', optionalJwt, requirePermission('subscriptions'), async (req, res) => {
    const updated_sub = req.body.subscription;
    const user_uid = req.isAuthenticated() ? req.user.uid : null;

    const refusal = await refuseUnsafeDownloadOptions(req, {
        customArgs: updated_sub && updated_sub['custom_args'],
        customOutput: updated_sub && updated_sub['custom_output']
    });
    if (refusal) {
        res.status(refusal.status).send({success: false, error: refusal.error});
        return;
    }

    const success = await subscriptions_api.updateSubscription(updated_sub, user_uid);
    res.send({
        success: success
    });
});

app.post('/api/checkSubscription', optionalJwt, requirePermission('subscriptions'), async (req, res) => {
    let sub_id = req.body.sub_id;
    let user_uid = req.isAuthenticated() ? req.user.uid : null;

    const success = await subscriptions_api.getVideosForSub(sub_id, user_uid);
    res.send({
        success: success
    });
});

app.post('/api/redownloadSubscription', optionalJwt, requirePermission('subscriptions'), async (req, res) => {
    let sub_id = req.body.sub_id;
    let user_uid = req.isAuthenticated() ? req.user.uid : null;

    const result = await subscriptions_api.redownloadSubscription(sub_id, user_uid);
    res.send(result);
});

app.post('/api/cancelCheckSubscription', optionalJwt, requirePermission('subscriptions'), async (req, res) => {
    let sub_id = req.body.sub_id;
    let user_uid = req.isAuthenticated() ? req.user.uid : null;

    const success = await subscriptions_api.cancelCheckSubscription(sub_id, user_uid);
    res.send({
        success: success
    });
});

app.post('/api/getSubscriptions', optionalJwt, requirePermission('subscriptions'), async (req, res) => {
    let user_uid = req.isAuthenticated() ? req.user.uid : null;

    const subscriptions = await subscriptions_api.getSubscriptionSummaries(user_uid);

    res.send({
        subscriptions: subscriptions
    });
});

app.post('/api/getSubscriptionChecks', optionalJwt, requirePermission('subscriptions'), async (req, res) => {
    const user_uid = req.isAuthenticated() ? req.user.uid : null;

    res.send({
        subscriptions: await subscriptions_api.getSubscriptionChecks(user_uid)
    });
});

app.post('/api/createPlaylist', optionalJwt, requireAuthenticated, async (req, res) => {
    let playlistName = req.body.playlistName;
    let uids = req.body.uids;

    const new_playlist = await files_api.createPlaylist(playlistName, uids, req.isAuthenticated() ? req.user.uid : null);

    res.send({
        new_playlist: new_playlist,
        success: !!new_playlist // always going to be true
    })
});

app.post('/api/getPlaylist', optionalJwt, requireAuthenticatedOrShared, resolveLibraryOwner, async (req, res) => {
    let playlist_id = req.body.playlist_id;
    let uuid = req.body.uuid ? req.body.uuid : (req.user && req.user.uid ? req.user.uid : null);
    let include_file_metadata = req.body.include_file_metadata;
    if (req.user && req.user.uid) uuid = libraryOwnerUid(req);

    const playlist = await files_api.getPlaylist(playlist_id, uuid);
    const file_objs = [];

    if (playlist && include_file_metadata) {
        file_objs.push(...files_api.attachFileChaptersCollection(await files_api.getVideosByUIDs(playlist['uids'], uuid)));
        // TODO: remove file from playlist if could not be found
    }

    // Retrieve comments leaves out a synced Spotify or YouTube Music playlist when told to, and
    // the player then plays it as music if every file is audio.
    const comments_excluded = await comments_api.excludesPlaylist(playlist);

    res.send({
        playlist: playlist,
        file_objs: file_objs,
        comments_excluded: comments_excluded,
        success: !!playlist
    });
});

app.post('/api/getPlaylists', optionalJwt, requireAuthenticated, resolveLibraryOwner, async (req, res) => {
    const uuid = libraryOwnerUid(req);
    const include_categories = req.body.include_categories;
    const audio_only = req.body.audio_only === true;
    const filter_obj = getScopedFilterByUser(uuid);

    let playlists = await db_api.getRecords('playlists', filter_obj);
    // Only those whose files are all audio. A category is not one of them.
    if (audio_only) playlists = (await files_api.withAudioOnly(playlists, uuid)).filter(playlist => playlist.audio_only);
    playlists = await files_api.withPlaylistCovers(playlists, uuid);
    if (include_categories && !audio_only) {
        const categories = await categories_api.getCategoriesAsPlaylists(uuid);
        if (categories) {
            playlists = playlists.concat(categories);
        }
    }

    res.send({
        playlists: playlists
    });
});

app.post('/api/addFileToPlaylist', optionalJwt, requireAuthenticated, async (req, res) => {
    let playlist_id = req.body.playlist_id;
    let file_uid = req.body.file_uid;

    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    const playlist = await files_api.getPlaylist(playlist_id, user_uid);
    if (!playlist) {
        res.send({
            success: false
        });
        return;
    }
    const file_obj = await files_api.getVideo(file_uid, user_uid);
    if (!file_obj) {
        res.send({
            success: false
        });
        return;
    }

    playlist.uids.push(file_uid);

    let success = await files_api.updatePlaylist(playlist, user_uid);
    res.send({
        success: success
    });
});

app.post('/api/updatePlaylist', optionalJwt, requireAuthenticated, async (req, res) => {
    let playlist = req.body.playlist;
    let success = await files_api.updatePlaylist(playlist, req.user && req.user.uid);
    res.send({
        success: success
    });
});

app.post('/api/deletePlaylist', optionalJwt, requireAuthenticated, async (req, res) => {
    let playlistID = req.body.playlist_id;
    const delete_files = req.body.delete_files === true;
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    const playlist_filter = {id: playlistID, ...getScopedFilterByUser(user_uid)};

    const playlist = await db_api.getRecord('playlists', playlist_filter);
    if (!playlist) {
        res.send({
            success: false,
            playlist_removed: false,
            deleted_file_count: 0,
            failed_file_count: 0
        });
        return;
    }

    let success;
    let playlist_removed = false;
    let deleted_file_count = 0;
    let failed_file_count = 0;
    try {
        // removes playlist from playlists
        playlist_removed = await db_api.removeRecord('playlists', playlist_filter);

        if (playlist_removed && delete_files) {
            const delete_results = await files_api.deleteFilesInBatches(playlist.uids || [], false, user_uid);
            deleted_file_count = delete_results.deleted_count;
            failed_file_count = delete_results.failed_count;
        }

        success = playlist_removed && failed_file_count === 0;
    } catch {
        success = false;
    }

    res.send({
        success: success,
        playlist_removed: playlist_removed,
        deleted_file_count: deleted_file_count,
        failed_file_count: failed_file_count
    })
});

// deletes non-subscription files
app.post('/api/deleteFile', optionalJwt, requirePermission('filemanager'), async (req, res) => {
    const uid = req.body.uid;
    const blacklistMode = req.body.blacklistMode;
    const user_uid = req.isAuthenticated() ? req.user.uid : null;

    let wasDeleted;
    wasDeleted = await files_api.deleteFile(uid, blacklistMode, user_uid);
    res.send(wasDeleted);
});

// creates a new file containing only the selected range of an existing file
app.post('/api/snipFile', optionalJwt, requirePermission('filemanager'), async (req, res) => {
    const uid = req.body.uid;
    const start = req.body.start;
    const end = req.body.end;
    const user_uid = req.isAuthenticated() ? req.user.uid : null;

    if (!uid) {
        res.send({success: false, error: 'uid is required'});
        return;
    }

    pruneSnipJobs();

    if (countActiveSnipJobs() >= MAX_ACTIVE_SNIP_JOBS) {
        res.send({success: false, error: 'Too many snips are already running. Please wait for one to finish.'});
        return;
    }

    const job_uid = uuid();
    snipJobs[job_uid] = {
        uid: job_uid,
        file_uid: uid,
        user_uid: user_uid,
        status: 'snipping',
        percent: 0,
        started: Date.now(),
        finished: null,
        error: null,
        file: null
    };

    // Kick the work off without awaiting it so the request returns immediately with a
    // handle the client can poll.
    files_api.snipFile(uid, start, end, user_uid, (percent) => {
        if (snipJobs[job_uid]) snipJobs[job_uid]['percent'] = percent;
    }).then(result => {
        const job = snipJobs[job_uid];
        if (!job) return;
        job['status'] = result['success'] ? 'complete' : 'failed';
        job['percent'] = result['success'] ? 100 : job['percent'];
        job['error'] = result['error'] || null;
        job['file'] = result['file'] || null;
        job['finished'] = Date.now();
    }).catch(err => {
        logger.error(`Snip job ${job_uid} threw an unexpected error.`);
        logger.error(err);
        const job = snipJobs[job_uid];
        if (!job) return;
        job['status'] = 'failed';
        job['error'] = 'Snip failed unexpectedly';
        job['finished'] = Date.now();
    });

    res.send({success: true, job_uid: job_uid});
});

app.post('/api/getSnipStatus', optionalJwt, requirePermission('filemanager'), async (req, res) => {
    const job_uid = req.body.job_uid;
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    const job = typeof job_uid === 'string' ? snipJobs[job_uid] : null;

    if (!job) {
        res.send({success: false, error: 'Snip job could not be found'});
        return;
    }

    // Job handles are unguessable, but scoping to the requesting user keeps one user's
    // snip from being observable by another in multi-user mode.
    if (job['user_uid'] && job['user_uid'] !== user_uid) {
        res.send({success: false, error: 'Snip job could not be found'});
        return;
    }

    res.send({
        success: true,
        status: job['status'],
        percent: job['percent'],
        error: job['error'],
        file: job['file']
    });
});

app.post('/api/deleteAllFiles', optionalJwt, requirePermission('filemanager'), async (req, res) => {
    const blacklistMode = false;
    const uuid = req.isAuthenticated() ? req.user.uid : null;

    let files;
    let text_search = req.body.text_search;
    let file_type_filter = req.body.file_type_filter;

    const filter_obj = getScopedFilterByUser(uuid);
    if (text_search) {
        // Titles containing the text as written. Read as a pattern, '.' matched, and so
        // deleted, every file, and '(' failed the request.
        filter_obj['title'] = {$regex: files_api.escapeRegex(String(text_search)), $options: 'i'};
    }

    if (file_type_filter === 'audio_only') filter_obj['isAudio'] = true;
    else if (file_type_filter === 'video_only') filter_obj['isAudio'] = false;

    files = await db_api.getRecords('files', filter_obj);

    let file_count = await db_api.getRecords('files', filter_obj, true);
    let delete_count = 0;

    for (let i = 0; i < files.length; i++) {    
        let wasDeleted;
        wasDeleted = await files_api.deleteFile(files[i].uid, blacklistMode, uuid);
        if (wasDeleted) {
            delete_count++;
        }
    }

    res.send({
        file_count: file_count,
        delete_count: delete_count
    });
});

app.post('/api/downloadFileFromServer', optionalJwt, requireAuthenticatedOrShared, async (req, res) => {
    let uid = req.body.uid;
    let uuid = req.body.uuid;
    let playlist_id = req.body.playlist_id;
    let sub_id = req.body.sub_id;

    let file_path_to_download = null;
    // The container's own name is now only ever a display name -- the archive on disk is
    // named by the server -- so it is carried separately and used for the header.
    let download_display_name = null;

    // Container archives are prepared before Express starts sending the response. Tie
    // that work to the connection so cancelling the browser request stops the archive and
    // removes its partial file instead of filling appdata in the background.
    const createContainerArchive = async (name, file_objs, user_uid) => {
        const controller = new AbortController();
        const abortArchive = () => controller.abort();
        req.once('aborted', abortArchive);
        res.once('close', abortArchive);
        try {
            return await utils.createContainerZipFile(name, file_objs, user_uid, {signal: controller.signal});
        } finally {
            req.removeListener('aborted', abortArchive);
            res.removeListener('close', abortArchive);
        }
    };

    if (req.user && req.user.uid) uuid = req.user.uid;

    let zip_file_generated = false;
    if (playlist_id) {
        zip_file_generated = true;
        const playlist_files_to_download = [];
        const playlist = await files_api.getPlaylist(playlist_id, uuid);
        if (!playlist) {
            res.sendStatus(404);
            return;
        }
        for (let i = 0; i < playlist['uids'].length; i++) {
            const playlist_file_uid = playlist['uids'][i];
            const file_obj = await files_api.getVideo(playlist_file_uid, uuid);
            if (file_obj) playlist_files_to_download.push(file_obj);
        }

        // generate zip
        download_display_name = playlist['name'];
        file_path_to_download = await createContainerArchive(playlist['name'], playlist_files_to_download, uuid);
    } else if (sub_id && !uid) {
        zip_file_generated = true;
        const sub = await subscriptions_api.getSubscription(sub_id, req.isAuthenticated() ? req.user.uid : null);
        if (!sub) {
            res.sendStatus(404);
            return;
        }
        const sub_files_to_download = await db_api.getRecords('files', {sub_id: sub_id, ...getScopedFilterByUser(req.isAuthenticated() ? req.user.uid : null)});

        // generate zip
        download_display_name = sub['name'];
        file_path_to_download = await createContainerArchive(sub['name'], sub_files_to_download,
            req.isAuthenticated() ? req.user.uid : null);
    } else {
        const file_obj = await files_api.getVideo(uid, uuid, sub_id)
        if (!file_obj) {
            res.sendStatus(404);
            return;
        }
        file_path_to_download = file_obj.path;
        // Same reasoning as /api/stream: this is the point where a stored string becomes
        // a filesystem read. The generated-zip branches above are exempt because their
        // paths are built here rather than read out of a record.
        if (!utils.isServableMediaFile(file_path_to_download, file_obj['user_uid'])) {
            logger.error(`Refusing to send ${uid}: its path is not a regular file inside its owner's media folder.`);
            res.sendStatus(404);
            return;
        }
    }
    if (!file_path_to_download) {
        if (req.aborted || res.destroyed) return;
        // The archive could not be built -- every record was refused, or the write failed.
        logger.error('Failed to build an archive to send.');
        res.sendStatus(500);
        return;
    }

    if (!path.isAbsolute(file_path_to_download)) file_path_to_download = path.join(__dirname, file_path_to_download);

    const afterSend = function (err) {
        if (err) {
          logger.error(err);
        }
        if (zip_file_generated) {
          try {
            // delete generated zip file, whether or not the send succeeded
            fs.unlinkSync(file_path_to_download);
          } catch {
            logger.error(`Failed to remove file after sending to client: ${file_path_to_download}`);
          }
        }
    };

    if (download_display_name) {
        // res.download builds the Content-Disposition header itself, which is where the
        // caller's chosen name belongs -- it names the file in their browser and never
        // touches a path on this machine.
        res.download(file_path_to_download, `${download_display_name}.zip`, utils.sendFileOptions(), afterSend);
    } else {
        res.sendFile(file_path_to_download, utils.sendFileOptions(), afterSend);
    }
});

app.post('/api/getArchives', optionalJwt, requirePermission('filemanager'), async (req, res) => {
    const uuid = req.isAuthenticated() ? req.user.uid : null;
    const sub_id = req.body.sub_id;
    const filter_obj = {sub_id: sub_id, ...getScopedFilterByUser(uuid)};
    const type = req.body.type;

    // we do this for file types because if type is null, that means get files of all types
    if (type) filter_obj['type'] = type;

    const archives = await db_api.getRecords('archives', filter_obj);

    res.send({
        archives: archives
    });
});

app.post('/api/downloadArchive', optionalJwt, requirePermission('filemanager'), async (req, res) => {
    const uuid = req.isAuthenticated() ? req.user.uid : null;
    const sub_id = req.body.sub_id; 
    const type = req.body.type;

    const archive_text = await archive_api.generateArchive(type, uuid, sub_id);

    if (archive_text !== null && archive_text !== undefined) {
        res.setHeader('Content-type', "application/octet-stream");
        res.setHeader('Content-disposition', 'attachment; filename=archive.txt');
        res.send(archive_text);
    } else {
        res.sendStatus(400);
    }

});

app.post('/api/importArchive', optionalJwt, requirePermission('filemanager'), async (req, res) => {
    const uuid = req.isAuthenticated() ? req.user.uid : null;
    const archive = req.body.archive;
    const sub_id = req.body.sub_id; 
    const type = req.body.type;

    const archive_text = Buffer.from(archive.split(',')[1], 'base64').toString();

    const imported_count = await archive_api.importArchiveFile(archive_text, type, uuid, sub_id);

    res.send({
        success: !!imported_count,
        imported_count: imported_count
    });
});

app.post('/api/deleteArchiveItems', optionalJwt, requirePermission('filemanager'), async (req, res) => {
    const uuid = req.isAuthenticated() ? req.user.uid : null;
    const archives = req.body.archives;

    let success = true;
    for (const archive of archives) {
        success &= await archive_api.removeFromArchive(archive['extractor'], archive['id'], archive['type'], uuid, archive['sub_id']);
    }

    res.send({
        success: success
    });
});

// The limit matters as much as the guard: multer writes the body to disk while it parses,
// so without one an upload is a way to fill the volume before any handler runs.
const MAX_COOKIE_UPLOAD_BYTES = 2 * 1024 * 1024;
const upload_multer = multer({
    dest: __dirname + '/appdata/',
    limits: {fileSize: MAX_COOKIE_UPLOAD_BYTES, files: 1}
});

// cookies.txt is one file shared by every download on the server, so replacing it is an
// administrator's action. The guards run before multer, so an unauthenticated request is
// refused before its body is written anywhere.
app.post('/api/uploadCookies', optionalJwt, requireAdmin, upload_multer.single('cookies'), async (req, res) => {
    if (!req.file || !req.file.path) {
        res.sendStatus(400);
        return;
    }

    const new_path = path.join(__dirname, 'appdata', 'cookies.txt');
    const uploadBasePath = path.join(__dirname, 'appdata');
    const resolvedUploadedPath = path.resolve(req.file.path);
    const relativeUploadedPath = path.relative(uploadBasePath, resolvedUploadedPath);
    if (relativeUploadedPath.startsWith('..') || path.isAbsolute(relativeUploadedPath)) {
        logger.error(`Refusing to move uploaded cookies file outside appdata: ${req.file.path}`);
        res.sendStatus(400);
        return;
    }

    if (await fs.pathExists(resolvedUploadedPath)) {
        await fs.rename(resolvedUploadedPath, new_path);
    } else {
        res.sendStatus(500);
        return;
    }

    if (await fs.pathExists(new_path)) {
        res.send({success: true});
    } else {
        res.sendStatus(500);
    }

});

function getCookiesFileSummary(cookies_text) {
    const lines = cookies_text.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0);
    const cookie_lines = lines.filter(line => !line.startsWith('#') || line.startsWith('#HttpOnly_'));
    let invalid_entries = 0;

    for (const line of cookie_lines) {
        // Netscape cookie format should contain at least 7 tab-separated values.
        if (line.split('\t').length < 7) invalid_entries++;
    }

    return {
        total_lines: lines.length,
        cookie_entries: cookie_lines.length,
        invalid_entries: invalid_entries
    };
}

function normalizeCookieTestError(err) {
    if (!err) return 'Unknown error.';

    let message;
    if (typeof err === 'string') {
        message = err;
    } else if (err.stderr) {
        message = err.stderr.toString();
    } else if (err.message) {
        message = err.message.toString();
    } else {
        message = JSON.stringify(err);
    }

    if (!message) return 'Unknown error.';
    const max_error_length = 1200;
    return message.length > max_error_length ? message.substring(0, max_error_length) + '...' : message;
}

app.post('/api/testCookies', testCookiesRateLimiter, optionalJwt, requireAdmin, async (req, res) => {
    const logs = [];
    const use_cookies_enabled = config_api.getConfigItem('ytdl_use_cookies');
    const downloader = config_api.getConfigItem('ytdl_default_downloader');
    const test_url = req.body && req.body.url ? req.body.url.trim() : '';
    const cookie_path = path.join(__dirname, 'appdata', 'cookies.txt');
    const relative_cookie_path = path.join('appdata', 'cookies.txt');

    logs.push('Starting cookie test.');
    logs.push(`Downloader: ${downloader}`);
    logs.push(`Use Cookies setting is ${use_cookies_enabled ? 'enabled' : 'disabled'}.`);

    if (!test_url) {
        logs.push('No URL was provided for cookie testing.');
        res.status(400).send({
            success: false,
            error: 'Missing URL to test.',
            logs: logs,
            use_cookies_enabled: use_cookies_enabled,
            cookie_file_found: false
        });
        return;
    }

    let parsed_test_url;
    try {
        parsed_test_url = new URL(test_url);
    } catch {
        parsed_test_url = null;
    }

    if (!parsed_test_url || (parsed_test_url.protocol !== 'http:' && parsed_test_url.protocol !== 'https:')) {
        logs.push(`Invalid test URL provided: ${test_url}`);
        res.status(400).send({
            success: false,
            error: 'Invalid URL. Only http/https URLs are allowed.',
            logs: logs,
            use_cookies_enabled: use_cookies_enabled,
            cookie_file_found: false
        });
        return;
    }

    if (!(await fs.pathExists(cookie_path))) {
        logs.push(`Cookie file was not found at ${cookie_path}.`);
        res.send({
            success: false,
            error: 'Cookies file not found.',
            logs: logs,
            use_cookies_enabled: use_cookies_enabled,
            cookie_file_found: false
        });
        return;
    }

    const cookie_stats = await fs.stat(cookie_path);
    logs.push(`Cookie file found (${cookie_stats.size} bytes).`);

    if (cookie_stats.size === 0) {
        logs.push('Cookie file is empty.');
        res.send({
            success: false,
            error: 'Cookies file is empty.',
            logs: logs,
            use_cookies_enabled: use_cookies_enabled,
            cookie_file_found: true,
            cookie_file_size: cookie_stats.size
        });
        return;
    }

    const cookies_text = await fs.readFile(cookie_path, 'utf8');
    const cookie_summary = getCookiesFileSummary(cookies_text);

    logs.push(`Detected ${cookie_summary.cookie_entries} cookie entries from ${cookie_summary.total_lines} non-empty lines.`);
    if (cookie_summary.invalid_entries > 0) {
        logs.push(`Detected ${cookie_summary.invalid_entries} entries that may not be valid Netscape cookie rows.`);
    }

    const args = [
        '--skip-download',
        '--no-warnings',
        '--no-playlist',
        '--dump-single-json',
        '--cookies',
        relative_cookie_path
    ];
    logs.push(`Testing URL: ${test_url}`);
    logs.push(`Executing test command with cookies at ${relative_cookie_path}.`);

    let run_response;
    try {
        run_response = await youtubedl_api.runYoutubeDL(test_url, args);
    } catch (err) {
        const error_message = normalizeCookieTestError(err);
        logs.push(`Failed to start downloader process. ${error_message}`);
        res.status(500).send({
            success: false,
            error: error_message,
            logs: logs,
            use_cookies_enabled: use_cookies_enabled,
            cookie_file_found: true,
            cookie_summary: cookie_summary
        });
        return;
    }

    if (!run_response || !run_response.callback) {
        logs.push('Downloader process did not initialize correctly.');
        res.status(500).send({
            success: false,
            error: 'Failed to initialize downloader process.',
            logs: logs,
            use_cookies_enabled: use_cookies_enabled,
            cookie_file_found: true,
            cookie_summary: cookie_summary
        });
        return;
    }

    const {parsed_output, err} = await run_response.callback;
    if (parsed_output && parsed_output.length > 0) {
        const info_obj = parsed_output[0];
        const title = info_obj && info_obj.title ? info_obj.title : null;
        const extractor = info_obj && info_obj.extractor ? info_obj.extractor : null;

        if (title) logs.push(`Metadata fetch succeeded: "${title}".`);
        else logs.push('Metadata fetch succeeded.');

        if (extractor) logs.push(`Extractor used: ${extractor}.`);

        res.send({
            success: true,
            logs: logs,
            use_cookies_enabled: use_cookies_enabled,
            cookie_file_found: true,
            cookie_file_size: cookie_stats.size,
            cookie_summary: cookie_summary,
            result: {
                title: title,
                extractor: extractor
            }
        });
        return;
    }

    const error_message = normalizeCookieTestError(err);
    logs.push('Metadata fetch failed while using cookies.');
    logs.push(error_message);
    res.send({
        success: false,
        error: error_message,
        logs: logs,
        use_cookies_enabled: use_cookies_enabled,
        cookie_file_found: true,
        cookie_file_size: cookie_stats.size,
        cookie_summary: cookie_summary
    });
});

// Updater API calls

app.get('/api/updaterStatus', optionalJwt, requireAdmin, async (req, res) => {
    let status = updaterStatus;

    if (status) {
        res.send(updaterStatus);
    } else {
        res.sendStatus(404);
    }

});

app.post('/api/updateServer', optionalJwt, requireAdmin, async (req, res) => {
    let tag = req.body.tag;

    updateServer(tag);

    res.send({
        success: true
    });

});

// Streaming API calls

app.post('/api/createPlaybackLink', optionalJwt, requirePermission('sharing'), playback_links.create);

app.get('/api/stream', playback_links.authorizeStream(optionalJwt, requireAuthenticatedOrShared), resolveLibraryOwner, async (req, res) => {
    const type = req.query.type;
    const uuid = req.playback ? req.playback.owner : (req.user ? libraryOwnerUid(req) : (req.query.uuid ? req.query.uuid : null));
    const sub_id = req.query.sub_id;
    const requestedUID = typeof req.query.uid === 'string' ? req.query.uid : '';
    const uid = req.playback ? req.playback.uid : (requestedUID ? decodeURIComponent(requestedUID) : '');

    if (!uid) {
        res.status(400).type('text/plain').send('Missing media uid');
        return;
    }

    let file_path = null;
    let file_obj = null;

    const multiUserMode = config_api.getConfigItem('ytdl_multi_user_mode');
    if (!multiUserMode || req.isAuthenticated() || req.can_watch || req.playback) {
        file_obj = await files_api.getVideo(uid, uuid, sub_id);
        if (file_obj) file_path = file_obj['path'];
        else file_path = null;
    }
    if (!file_path || !file_obj) {
        logger.warn(`Stream lookup failed for UID ${uid}.`);
        res.status(404).type('text/plain').send('Media file not found');
        return;
    }
    // The path comes out of the database, so it is checked here as well as where it is
    // written. This route turns a stored string into a filesystem read, which makes it
    // the last place the check is still cheap.
    if (!utils.isServableMediaFile(file_path, file_obj['user_uid'])) {
        logger.error(`Refusing to stream ${uid}: its path is not a regular file inside its owner's media folder.`);
        res.status(404).type('text/plain').send('Media file not found');
        return;
    }
    if (!fs.existsSync(file_path)) {
        logger.error(`File ${file_path} could not be found! UID: ${uid}, ID: ${file_obj && file_obj.id}`);
        res.status(404).type('text/plain').send('Media file not found');
        return;
    }
    // A transcoding link is only ever served its copy. Nothing is started here: creating
    // the link queued the work, and the player waits it out on the Retry-After.
    if (req.playback && req.playback.transcode) {
        const copy = playback_transcode.getCopy(file_obj.uid);
        if (copy.status === 'pending') {
            res.set('Retry-After', '10');
            res.status(503).type('text/plain').send('Transcoding in progress');
            return;
        }
        if (copy.status === 'failed') {
            res.status(500).type('text/plain').send('Transcoding failed');
            return;
        }
        if (copy.status !== 'ready') {
            res.status(404).type('text/plain').send('Transcoded copy not found');
            return;
        }
        file_path = copy.path;
    }
    const mimetype = mime.lookup(file_path) || (type === 'audio' ? 'audio/mpeg' : 'video/mp4');
    utils.sendMediaFile(req, res, file_path, mimetype, uid);
});

app.get('/api/streamSubtitle', optionalJwt, requireAuthenticatedOrShared, resolveLibraryOwner, async (req, res) => {
    const uuid = req.user ? libraryOwnerUid(req) : (req.query.uuid ? req.query.uuid : null);
    const sub_id = req.query.sub_id;
    const requestedUID = typeof req.query.uid === 'string' ? req.query.uid : '';
    const uid = requestedUID ? decodeURIComponent(requestedUID) : '';
    const subtitle_track_index = Number.isInteger(Number(req.query.index)) && Number(req.query.index) >= 0
        ? Number(req.query.index)
        : 0;

    if (!uid) {
        res.status(400).type('text/plain').send('Missing media uid');
        return;
    }

    let file_obj = null;
    const multiUserMode = config_api.getConfigItem('ytdl_multi_user_mode');
    if (!multiUserMode || req.isAuthenticated() || req.can_watch) {
        file_obj = await files_api.getVideo(uid, uuid, sub_id);
    }
    if (!file_obj) {
        logger.warn(`Subtitle stream lookup failed for UID ${uid}.`);
        res.status(404).type('text/plain').send('Subtitle track not found');
        return;
    }

    const subtitle_sidecar_path = await files_api.ensureSubtitleSidecarForFile(file_obj, subtitle_track_index);
    if (!subtitle_sidecar_path) {
        res.status(404).type('text/plain').send('Subtitle track not found');
        return;
    }

    const resolved_subtitle_path = path.isAbsolute(subtitle_sidecar_path)
        ? subtitle_sidecar_path
        : path.join(__dirname, subtitle_sidecar_path);
    if (!fs.existsSync(resolved_subtitle_path)) {
        res.status(404).type('text/plain').send('Subtitle track not found');
        return;
    }

    res.type('text/vtt; charset=utf-8');
    res.sendFile(resolved_subtitle_path, utils.sendFileOptions());
});

app.get('/api/thumbnail/:uid', optionalJwt, requireAuthenticated, resolveLibraryOwner, async (req, res) => {
    /*************************************************
     * Identifies the thumbnail by the uid of the file
     * it belongs to, never by a path off the URL.
     * files_api.getThumbnailPathForUser carries the
     * reasoning and the checks.
     *
     * One answer for "no such file", "not yours" and
     * "the record points somewhere it should not", so
     * the endpoint cannot be used to find out which
     * uids exist.
     ************************************************/
    const owner_uid = req.isAuthenticated() && req.user ? libraryOwnerUid(req) : null;
    const thumbnail_path = await files_api.getThumbnailPathForUser(req.params.uid, owner_uid);
    if (!thumbnail_path) {
        res.sendStatus(404);
        return;
    }

    res.sendFile(thumbnail_path, utils.sendFileOptions(), (err) => {
        if (!err) return;
        if (res.headersSent) return;
        if (err.statusCode === 404) {
            res.sendStatus(404);
            return;
        }
        logger.error(err);
        res.sendStatus(500);
    });
});

// One sheet of a video's trickplay images. Its trickplay field says how many there are and what
// is on them. Whoever may watch the video gets them, on a share link too.
app.get('/api/trickplay', optionalJwt, requireAuthenticatedOrShared, resolveLibraryOwner, async (req, res) => {
    const multi_user_mode = config_api.getConfigItem('ytdl_multi_user_mode');
    const uid = req.query.uid;
    // A share link has no user, and names the file's owner beside its uid.
    const owner_uid = !multi_user_mode ? null : (req.user ? libraryOwnerUid(req) : req.query.uuid);
    if (typeof uid !== 'string' || !uid || (multi_user_mode && (typeof owner_uid !== 'string' || !owner_uid))) {
        res.sendStatus(404);
        return;
    }
    const sheet_path = await trickplay_api.getSheetPath(await files_api.getVideo(uid, owner_uid), req.query.sheet);
    if (!sheet_path) {
        res.sendStatus(404);
        return;
    }
    res.sendFile(sheet_path, utils.sendFileOptions());
});

// A subscription's own image, its channel avatar or playlist cover. Looked up by the
// subscription, so the answer is the same for one that does not exist and one that is not yours.
app.get('/api/subscriptionArtwork/:sub_id', optionalJwt, requirePermission('subscriptions'), async (req, res) => {
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    const artwork_path = await subscriptions_api.getSubscriptionArtworkPath(req.params.sub_id, user_uid);
    if (!artwork_path) {
        res.sendStatus(404);
        return;
    }

    res.sendFile(artwork_path, utils.sendFileOptions(), (err) => {
        if (!err) return;
        if (res.headersSent) return;
        if (err.statusCode === 404) {
            res.sendStatus(404);
            return;
        }
        logger.error(err);
        res.sendStatus(500);
    });
});

// Downloads management

const DOWNLOADS_DEFAULT_PAGE_SIZE = 20;
const DOWNLOADS_MAX_PAGE_SIZE = 100;
const DOWNLOADS_MAX_UID_FILTER_SIZE = 100;
const DOWNLOADS_MAX_ACTIVE_RESULTS = 100;
const DOWNLOAD_LIST_PROJECTION_FIELDS = Object.freeze([
    'uid',
    'ui_uid',
    'running',
    'finished',
    'paused',
    'cancelled',
    'finished_step',
    'url',
    'type',
    'title',
    'step_index',
    'percent_complete',
    'timestamp_start',
    'error_type',
    'error_summary',
    'retry_at',
    'retry_count',
    'retry_reason',
    'sub_id',
    'sub_name',
    'playlist_item_progress',
    'file_uids',
    'container.id',
    'container.uid',
    'duplicate_skip_only',
    'duplicate_skip_count',
    'options.playlistBatchId',
    'options.playlistChunkRange',
    'options.playlistChunkIndex',
    'options.playlistChunkCount',
    'options.playlistChunkTitle'
]);

function clampDownloadsInteger(value, fallback, minimum, maximum) {
    if (value === null || value === undefined || value === '') return fallback;
    const parsed_value = Number(value);
    if (!Number.isFinite(parsed_value)) return fallback;
    return Math.min(maximum, Math.max(minimum, Math.floor(parsed_value)));
}

function normalizeDownloadContainerForList(container = null) {
    if (!container || typeof container !== 'object') return null;
    if (container.uid) return {uid: container.uid};
    if (container.id) return {id: container.id, uids: []};
    return null;
}

function getDownloadErrorPlaceholder(error_type = null) {
    const normalized_error_type = typeof error_type === 'string'
        ? error_type.trim().slice(0, 100)
        : '';
    return normalized_error_type
        ? `Download failed (${normalized_error_type}). Detailed output is unavailable for this legacy queue entry.`
        : 'Download failed. Detailed output is unavailable for this legacy queue entry.';
}

async function attachDownloadListErrorState(downloads = [], scoped_filter = {}) {
    if (!Array.isArray(downloads) || downloads.length === 0) return downloads;

    const download_uids = downloads.map(download => download && download.uid).filter(Boolean);
    if (download_uids.length === 0) {
        return downloads.map(download => ({
            ...download,
            container: normalizeDownloadContainerForList(download.container),
            error: null,
            error_details_omitted: false
        }));
    }
    const errored_downloads = await db_api.getRecords(
        'download_queue',
        {...scoped_filter, uid: {$in: download_uids}, error: {$ne: null}},
        false,
        null,
        [0, download_uids.length],
        ['uid']
    );
    const errored_uids = new Set(errored_downloads.map(download => download.uid));

    return downloads.map(download => {
        const normalized_download = {
            ...download,
            container: normalizeDownloadContainerForList(download.container)
        };
        const has_error_summary = typeof download.error_summary === 'string' && download.error_summary.trim() !== '';
        if (errored_uids.has(download.uid) || has_error_summary) {
            normalized_download.error = has_error_summary
                ? download.error_summary
                : getDownloadErrorPlaceholder(download.error_type);
            normalized_download.error_details_omitted = true;
        } else {
            normalized_download.error = null;
            normalized_download.error_details_omitted = false;
        }
        return normalized_download;
    });
}

async function hasScopedDownload(download_uid, user_uid) {
    if (typeof download_uid !== 'string' || download_uid.trim() === '') return false;
    const downloads = await db_api.getRecords(
        'download_queue',
        {uid: download_uid, ...getScopedFilterByUser(user_uid)},
        false,
        null,
        [0, 1],
        ['uid']
    );
    return downloads.length > 0;
}

app.post('/api/downloads', optionalJwt, requirePermission('downloads_manager'), async (req, res) => {
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    const uids = req.body.uids;
    const only_unfinished = req.body.only_unfinished === true;
    const filter_obj = getScopedFilterByUser(user_uid);

    if (uids !== null && uids !== undefined && !Array.isArray(uids)) {
        res.status(400).send({error: 'Download UIDs must be provided as an array.'});
        return;
    }

    if (Array.isArray(uids)) {
        if (uids.length === 0) {
            res.send({downloads: [], total_count: 0, page: 0, page_size: 0});
            return;
        }
        const normalized_uids = [...new Set(
            uids
                .filter(uid => typeof uid === 'string')
                .map(uid => uid.trim())
                .filter(uid => uid !== '')
        )];
        if (normalized_uids.length > DOWNLOADS_MAX_UID_FILTER_SIZE) {
            res.status(400).send({
                error: `A maximum of ${DOWNLOADS_MAX_UID_FILTER_SIZE} download UIDs may be requested at once.`
            });
            return;
        }

        if (normalized_uids.length === 0) {
            res.send({downloads: [], total_count: 0, page: 0, page_size: 0});
            return;
        }
        filter_obj['uid'] = {$in: normalized_uids};
        const downloads = await db_api.getRecords(
            'download_queue',
            filter_obj,
            false,
            {by: 'timestamp_start', order: -1},
            [0, normalized_uids.length],
            DOWNLOAD_LIST_PROJECTION_FIELDS
        );
        const projected_downloads = await attachDownloadListErrorState(downloads, getScopedFilterByUser(user_uid));
        res.send({
            downloads: projected_downloads,
            total_count: projected_downloads.length,
            page: 0,
            page_size: normalized_uids.length
        });
        return;
    }

    if (only_unfinished) {
        filter_obj['finished'] = false;
        const [downloads, total_count] = await Promise.all([
            db_api.getRecords(
                'download_queue',
                filter_obj,
                false,
                {by: 'timestamp_start', order: -1},
                [0, DOWNLOADS_MAX_ACTIVE_RESULTS],
                DOWNLOAD_LIST_PROJECTION_FIELDS
            ),
            db_api.getRecords('download_queue', filter_obj, true)
        ]);
        const projected_downloads = await attachDownloadListErrorState(downloads, getScopedFilterByUser(user_uid));
        res.send({
            downloads: projected_downloads,
            total_count: total_count,
            page: 0,
            page_size: DOWNLOADS_MAX_ACTIVE_RESULTS
        });
        return;
    }

    const page_size = clampDownloadsInteger(req.body.page_size, DOWNLOADS_DEFAULT_PAGE_SIZE, 1, DOWNLOADS_MAX_PAGE_SIZE);
    const requested_page = clampDownloadsInteger(req.body.page, 0, 0, Number.MAX_SAFE_INTEGER);
    const total_count = await db_api.getRecords('download_queue', filter_obj, true);
    const last_page = total_count > 0 ? Math.floor((total_count - 1) / page_size) : 0;
    const page = Math.min(requested_page, last_page);
    const range_start = page * page_size;
    const downloads = await db_api.getRecords(
        'download_queue',
        filter_obj,
        false,
        {by: 'timestamp_start', order: -1},
        [range_start, range_start + page_size],
        DOWNLOAD_LIST_PROJECTION_FIELDS
    );
    const projected_downloads = await attachDownloadListErrorState(downloads, getScopedFilterByUser(user_uid));

    res.send({
        downloads: projected_downloads,
        total_count: total_count,
        page: page,
        page_size: page_size
    });
});

app.post('/api/download', optionalJwt, requirePermission('downloads_manager'), async (req, res) => {
    const download_uid = req.body.download_uid;
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    const scoped_filter = getScopedFilterByUser(user_uid);
    const filter_obj = {uid: download_uid, ...scoped_filter};
    const downloads = await db_api.getRecords(
        'download_queue',
        filter_obj,
        false,
        null,
        [0, 1],
        DOWNLOAD_LIST_PROJECTION_FIELDS
    );
    const projected_downloads = await attachDownloadListErrorState(downloads, scoped_filter);
    const download = projected_downloads.length > 0 ? projected_downloads[0] : null;

    if (download) {
        res.send({download: download});
    } else {
        res.send({download: null});
    }
});

app.post('/api/clearDownloads', optionalJwt, requirePermission('downloads_manager'), async (req, res) => {
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    const scoped_filter = getScopedFilterByUser(user_uid);
    const clear_finished = req.body.clear_finished;
    const clear_paused = req.body.clear_paused;
    const clear_errors = req.body.clear_errors;
    let success = true;
    if (clear_finished) success &= await db_api.removeAllRecords('download_queue', {finished: true, ...scoped_filter, error: null});
    if (clear_paused) {
        const paused_downloads = await db_api.getRecords(
            'download_queue',
            {paused: true, ...scoped_filter},
            false,
            null,
            null,
            ['uid']
        );
        for (const paused_download of paused_downloads) {
            success &= await downloader_api.clearDownload(paused_download['uid']);
        }
    }
    if (clear_errors) {
        const errored_downloads = await db_api.getRecords(
            'download_queue',
            {error: {$ne: null}, ...scoped_filter},
            false,
            null,
            null,
            ['uid']
        );
        for (const errored_download of errored_downloads) {
            success &= await downloader_api.clearDownload(errored_download['uid']);
        }
    }
    res.send({success: success});
});

app.post('/api/clearDownload', optionalJwt, requirePermission('downloads_manager'), async (req, res) => {
    const download_uid = req.body.download_uid;
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    if (!(await hasScopedDownload(download_uid, user_uid))) {
        res.send({success: false});
        return;
    }
    const success = await downloader_api.clearDownload(download_uid);
    res.send({success: success});
});

app.post('/api/pauseDownload', optionalJwt, requirePermission('downloads_manager'), async (req, res) => {
    const download_uid = req.body.download_uid;
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    if (!(await hasScopedDownload(download_uid, user_uid))) {
        res.send({success: false});
        return;
    }
    const success = await downloader_api.pauseDownload(download_uid);
    res.send({success: success});
});

app.post('/api/pauseAllDownloads', optionalJwt, requirePermission('downloads_manager'), async (req, res) => {
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    let success = true;
    const all_running_downloads = await db_api.getRecords(
        'download_queue',
        {paused: false, finished: false, ...getScopedFilterByUser(user_uid)},
        false,
        null,
        null,
        ['uid']
    );
    for (let i = 0; i < all_running_downloads.length; i++) {
        success &= await downloader_api.pauseDownload(all_running_downloads[i]['uid']);
    }
    res.send({success: success});
});

app.post('/api/resumeDownload', optionalJwt, requirePermission('downloads_manager'), async (req, res) => {
    const download_uid = req.body.download_uid;
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    if (!(await hasScopedDownload(download_uid, user_uid))) {
        res.send({success: false});
        return;
    }
    const success = await downloader_api.resumeDownload(download_uid);
    res.send({success: success});
});

app.post('/api/resumeAllDownloads', optionalJwt, requirePermission('downloads_manager'), async (req, res) => {
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    let success = true;
    const all_paused_downloads = await db_api.getRecords(
        'download_queue',
        {paused: true, ...getScopedFilterByUser(user_uid), error: null},
        false,
        null,
        null,
        ['uid']
    );
    for (let i = 0; i < all_paused_downloads.length; i++) {
        success &= await downloader_api.resumeDownload(all_paused_downloads[i]['uid']);
    }
    res.send({success: success});
});

app.post('/api/retryDuplicateDownload', optionalJwt, requireAuthenticated, async (req, res, next) => {
    if (req.body.action === 'overwrite') return requirePermission('filemanager')(req, res, next);
    return next();
}, async (req, res) => {
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    const download = await downloader_api.retryDuplicateDownload(req.body.download_uid, req.body.action, user_uid);
    if (!download) {
        res.status(400).send({success: false, error: 'This skipped duplicate is no longer available to retry.'});
        return;
    }
    res.send({download});
});

app.post('/api/restartDownload', optionalJwt, requirePermission('downloads_manager'), async (req, res) => {
    const download_uid = req.body.download_uid;
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    if (!(await hasScopedDownload(download_uid, user_uid))) {
        res.send({success: false, new_download_uid: null});
        return;
    }
    const new_download = await downloader_api.restartDownload(download_uid);
    res.send({success: !!new_download, new_download_uid: new_download ? new_download['uid'] : null});
});

app.post('/api/cancelDownload', optionalJwt, requirePermission('downloads_manager'), async (req, res) => {
    const download_uid = req.body.download_uid;
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    if (!(await hasScopedDownload(download_uid, user_uid))) {
        res.send({success: false});
        return;
    }
    const success = await downloader_api.cancelDownload(download_uid);
    res.send({success: success});
});

// tasks

/*************************************************
 * The task as the tasks page shows it: the record,
 * plus when it next runs if it is scheduled.
 *
 * A copy. The local database hands out its live
 * records, so the next run used to be written onto
 * the stored task, and an unscheduled one went on
 * showing it. A next run an older version saved
 * that way is dropped here too.
 ************************************************/
function taskWithNextRun(task) {
    if (!task) return task;
    const task_with_next_run = {...task};
    delete task_with_next_run['next_invocation'];
    if (!tasks_api.getTaskDefinition(task['key'])) {
        logger.verbose(`Task ${task['key']} does not exist!`);
        return task_with_next_run;
    }
    const next_invocation = tasks_api.getNextRun(task['key']);
    if (task['schedule'] && next_invocation) task_with_next_run['next_invocation'] = next_invocation.getTime();
    return task_with_next_run;
}

/*************************************************
 * A synced playlist's task, with the sync it runs:
 * the playlist's link and name, what it downloads,
 * and whose library it fills. A Spotify sync is
 * under spotify, a YouTube one under youtube.
 ************************************************/
const SYNC_DETAILS = [{field: 'spotify', sync_api: spotify_api}, {field: 'youtube', sync_api: youtube_playlist_api}];

async function withSyncDetails(tasks) {
    const wanted = SYNC_DETAILS.filter(({sync_api}) => tasks.some(task => task && sync_api.syncUidFromTaskKey(task.key)));
    if (wanted.length === 0) return tasks;
    const syncs = new Map();
    for (const {field, sync_api} of wanted) {
        syncs.set(field, new Map((await sync_api.getSyncSummaries()).map(sync => [sync.uid, sync])));
    }
    const user_names = new Map();
    if (config_api.getConfigItem('ytdl_multi_user_mode')) {
        for (const user of await db_api.getRecords('users')) user_names.set(user.uid, user.name);
    }
    return tasks.map(task => {
        if (!task) return task;
        for (const {field, sync_api} of wanted) {
            const sync = syncs.get(field).get(sync_api.syncUidFromTaskKey(task.key));
            if (sync) return {...task, [field]: sync_api.describeSync(sync, user_names.get(sync.user_uid))};
        }
        return task;
    });
}

app.post('/api/getTasks', optionalJwt, requirePermission('tasks_manager'), async (req, res) => {
    // In a set order: without one, PostgreSQL returns whichever was written to last at the end,
    // so running a task moved it, and every task after it, on the page.
    const tasks = await db_api.getRecords('tasks', null, false, {by: 'key', order: 1});
    res.send({tasks: await withSyncDetails(tasks.filter(task => isTaskAvailable(task.key)).map(taskWithNextRun))});
});

app.post('/api/resetTasks', optionalJwt, requirePermission('tasks_manager'), async (req, res) => {
    const tasks_keys = Object.keys(tasks_api.TASKS);
    for (let i = 0; i < tasks_keys.length; i++) {
        const task_key = tasks_keys[i];
        tasks_api.TASKS[task_key]['job'] = null;
    }
    await db_api.removeAllRecords('tasks');
    await tasks_api.setupTasks();
    res.send({success: true});
});

app.post('/api/getTask', optionalJwt, requirePermission('tasks_manager'), async (req, res) => {
    const task_key = req.body.task_key;
    const task = await db_api.getRecord('tasks', {key: task_key});
    const [task_with_details] = await withSyncDetails([taskWithNextRun(task) || null]);
    res.send({task: task_with_details});
});

// Tasks for a feature that is turned off are neither listed nor run by hand.
function isTaskAvailable(task_key) {
    if (task_key === 'auto_transcribe') return local_ai.isEnabled();
    if (task_key === comments_api.TASK_KEY) return comments_api.isEnabled();
    if (task_key === trickplay_api.TASK_KEY) return trickplay_api.isEnabled();
    return true;
}

// A task this version does not have. Running or confirming one failed the request with a 500.
async function getKnownTask(task_key) {
    if (!tasks_api.getTaskDefinition(task_key)) return null;
    return await db_api.getRecord('tasks', {key: task_key});
}

app.post('/api/runTask', optionalJwt, requirePermission('tasks_manager'), async (req, res) => {
    const task_key = req.body.task_key;
    const task = await getKnownTask(task_key);

    let success = true;
    if (!task || task['running'] || task['confirming'] || !isTaskAvailable(task_key)) success = false;
    else if (tasks_api.getTaskDefinition(task_key)['runInBackground']) {
        // The tasks page polls, so it sees the run start and finish without waiting on this.
        tasks_api.executeRun(task_key).catch(err => logger.error(`Task '${task_key}' failed: ${err.message}`));
    } else await tasks_api.executeRun(task_key);

    res.send({success: success});
});

app.post('/api/confirmTask', optionalJwt, requirePermission('tasks_manager'), async (req, res) => {
    const task_key = req.body.task_key;
    const task = await getKnownTask(task_key);

    const success = !task || task['running'] || task['confirming'] || !task['data']
        ? false
        : await tasks_api.executeConfirm(task_key);

    res.send({success: success});
});

// A failed run's error otherwise stays on the task until it next runs, which for an
// unscheduled task can be never.
app.post('/api/dismissTaskError', optionalJwt, requirePermission('tasks_manager'), async (req, res) => {
    const task_key = req.body.task_key;

    const success = await db_api.updateRecord('tasks', {key: task_key}, {error: null});

    res.send({success: success});
});

app.post('/api/updateTaskSchedule', optionalJwt, requirePermission('tasks_manager'), async (req, res) => {
    const task_key = req.body.task_key;
    const new_schedule = req.body.new_schedule;
  
    const success = await tasks_api.updateTaskSchedule(task_key, new_schedule);

    res.send({success: success});
});

app.post('/api/updateTaskData', optionalJwt, requirePermission('tasks_manager'), async (req, res) => {
    const task_key = req.body.task_key;
    const new_data = req.body.new_data;
  
    const success = await db_api.updateRecord('tasks', {key: task_key}, {data: new_data});

    res.send({success: success});
});

app.post('/api/updateTaskOptions', optionalJwt, requirePermission('tasks_manager'), async (req, res) => {
    const task_key = req.body.task_key;
    const new_options = req.body.new_options;

    if (tasks_api.isSyncTask(task_key)) {
        res.send({success: await tasks_api.updateSyncTaskOptions(task_key, new_options)});
        return;
    }
  
    const success = await db_api.updateRecord('tasks', {key: task_key}, {options: new_options});

    res.send({success: success});
});

// Stops syncing a playlist. What it downloaded stays in the library.
app.post('/api/removeSpotifySync', optionalJwt, requirePermission('tasks_manager'), async (req, res) => {
    const task_key = req.body.task_key;
    const success = !!spotify_api.syncUidFromTaskKey(task_key) && await tasks_api.removeSyncTask(task_key);
    res.send({success: success});
});

app.post('/api/removeYouTubeSync', optionalJwt, requirePermission('tasks_manager'), async (req, res) => {
    const task_key = req.body.task_key;
    const success = !!youtube_playlist_api.syncUidFromTaskKey(task_key) && await tasks_api.removeSyncTask(task_key);
    res.send({success: success});
});

// <local|remote>_db.json.<seconds since the epoch>.bak, the seconds with a fraction unless the
// backup was taken on the second exactly. Counting the dots in the name, as this used to,
// left those out, so about one backup in a thousand could never be restored from here.
const DB_BACKUP_NAME = /^([a-z]+)_db\.json\.(\d+)(?:\.\d+)?\.bak$/;

app.post('/api/getDBBackups', optionalJwt, requireAdmin, async (req, res) => {
    const backup_dir = path.join('appdata', 'db_backup');
    fs.ensureDirSync(backup_dir);
    const db_backups = [];

    const candidate_backups = await utils.recFindByExt(backup_dir, 'bak', null, [], false);
    for (let i = 0; i < candidate_backups.length; i++) {
        const candidate_backup = candidate_backups[i];
        const name = path.basename(candidate_backup);
        const name_parts = name.match(DB_BACKUP_NAME);
        if (!name_parts) continue;

        const stats = fs.statSync(candidate_backup);

        db_backups.push({ name: name, timestamp: parseInt(name_parts[2]), size: stats.size, source: name_parts[1] === 'local' ? 'local' : 'remote' });
    }

    db_backups.sort((a,b) => b.timestamp - a.timestamp);

    res.send({db_backups: db_backups});
});

app.post('/api/restoreDBBackup', optionalJwt, requireAdmin, async (req, res) => {
    const file_name = req.body.file_name;

    const success = await share_manager.keepBurnedLinksGone(() => db_api.restoreDB(file_name));
    if (success) {
        // The restored tasks bring their own schedules, which nothing ran until a restart, while
        // the jobs of the tasks they replaced went on firing.
        await tasks_api.setupTasks();
        // A backup from before short share links has records without one.
        await share_links.assignMissingShareIds();
        await share_manager.applyExpiryLimit();
    }

    res.send({success: success});
});

// logs management

app.post('/api/logs', optionalJwt, requireAdmin, async function(req, res) {
    let logs = null;
    let lines = req.body.lines;
    const logs_path = path.join('appdata', 'logs', 'combined.log')
    if (await fs.pathExists(logs_path)) {
        if (lines) logs = await read_last_lines.read(logs_path, lines);
        else       logs = await fs.readFile(logs_path, 'utf8');
    }
    else
        logger.error(`Failed to find logs file at the expected location: ${logs_path}`)

    res.send({
        logs: logs,
        success: !!logs
    });
});

app.post('/api/clearAllLogs', optionalJwt, requireAdmin, async function(req, res) {
    const logs_path = path.join('appdata', 'logs', 'combined.log');
    const logs_err_path = path.join('appdata', 'logs', 'error.log');
    let success = false;
    try {
        await Promise.all([
            fs.writeFile(logs_path, ''),
            fs.writeFile(logs_err_path, '')
        ])
        success = true;
    } catch(e) {
        logger.error(e);
    }

    res.send({
        success: success
    });
});

  app.post('/api/getFileFormats', optionalJwt, requireAuthenticated, async (req, res) => {
    const url = req.body.url;
    const result = await downloader_api.getVideoInfoByURL(url, [], null, {forceYtDlp: true});
    res.send({
        result: result && result.length === 1 ? result[0] : null,
        success: result && result.length === 0
    })
});

  app.post('/api/searchVideos', optionalJwt, requireAuthenticated, async (req, res) => {
    const query = typeof req.body.query === 'string' ? req.body.query.trim() : '';
    if (!query || query.length > 200) {
        res.sendStatus(400);
        return;
    }

    const results = await downloader_api.searchVideos(query);
    if (!results) {
        res.sendStatus(500);
        return;
    }
    res.send({results: results});
});

/*************************************************
 * Plays a link without downloading it: see
 * remote-stream.js. Looking the link up starts
 * yt-dlp, so this sits behind the API rate limit;
 * the media route below does not, because a seek
 * is a request of its own.
 ************************************************/
app.post('/api/createStream', optionalJwt, requireAuthenticated, async (req, res) => {
    const type = req.body.type === 'audio' ? 'audio' : 'video';
    try {
        const stream = await remote_stream.create(req.body.url, {type, max_height: req.body.maxHeight}, req.user ? req.user.uid : null);
        res.send({stream: stream});
    } catch (err) {
        if (err instanceof remote_stream.StreamError) {
            res.status(err.status).send({error: err.message});
            return;
        }
        logger.error(`Could not start a stream: ${err.message}`);
        res.status(500).send({error: 'Could not start the stream.'});
    }
});

app.get('/api/streamRemote/:id', optionalJwt, requireAuthenticated, remote_stream.serve);

/*************************************************
 * Discover: see discover.js. Answers as if it did
 * not exist until it is turned on in Settings, and
 * then for anyone signed in, as search does. The
 * Live page reads one feed of it, behind a setting
 * of its own, so either can be on without the other.
 ************************************************/
function refuseUnlessDiscoverEnabled(res) {
    if (discover_api.isEnabled()) return false;
    res.status(404).send({error: 'Discover is turned off.'});
    return true;
}

app.post('/api/getDiscoverOptions', optionalJwt, requireAuthenticated, async (req, res) => {
    if (refuseUnlessDiscoverEnabled(res)) return;
    res.send(await discover_api.getOptions());
});

app.post('/api/discover', optionalJwt, requireAuthenticated, async (req, res) => {
    if (req.body?.feed === 'live') {
        if (!discover_api.isLiveEnabled()) {
            res.status(404).send({error: 'Live is turned off.'});
            return;
        }
    } else if (refuseUnlessDiscoverEnabled(res)) return;
    try {
        res.send(await discover_api.discover(req.body, req.user ? req.user.uid : null));
    } catch (err) {
        if (err instanceof discover_api.DiscoverError) {
            res.status(err.status).send({error: err.message});
            return;
        }
        logger.error(`Discover failed: ${err.message}`);
        res.status(500).send({error: 'Discover failed.'});
    }
});

// user authentication

app.get('/api/auth/oidc/status', (req, res) => {
    res.send(oidc_api.getStatus());
});

app.get('/api/auth/oidc/login', async (req, res) => {
    if (!oidc_api.isEnabled()) {
        res.status(404).send('OIDC is disabled.');
        return;
    }

    try {
        const return_to = req.query.returnTo ? String(req.query.returnTo) : '/';
        const authorization_url = await oidc_api.createAuthorizationURL(return_to, req.query.handoff);
        res.redirect(authorization_url);
    } catch (err) {
        logger.error(`OIDC login redirect failed: ${err.message}`);
        res.sendStatus(500);
    }
});

app.get('/api/auth/oidc/callback', async (req, res) => {
    if (!oidc_api.isEnabled()) {
        res.status(404).send('OIDC is disabled.');
        return;
    }

    try {
        const callback_result = await oidc_api.consumeAuthorizationCallback(req);
        const claims = callback_result.claims || {};
        if (!oidc_api.isClaimsAllowed(claims)) {
            logger.error('OIDC login rejected: user does not match allowed groups policy.');
            res.sendStatus(403);
            return;
        }

        const oidc_config = oidc_api.getConfiguration();
        const user_obj = await auth_api.upsertOIDCUser(claims, {
            auto_register: oidc_config.auto_register,
            admin_claim: oidc_config.admin_claim,
            admin_value: oidc_config.admin_value,
            groups_claim: oidc_config.groups_claim,
            username_claim: oidc_config.username_claim,
            display_name_claim: oidc_config.display_name_claim
        });
        if (!user_obj) {
            res.sendStatus(403);
            return;
        }

        const auth_response = await auth_api.getAuthResponseObject(user_obj);
        const return_to = callback_result.return_to ? callback_result.return_to : '/';
        // The login page takes the token only alongside the handoff value its own tab sent with
        // the sign-in, so neither a link nor someone else's callback can sign it in.
        const handoff = callback_result.handoff ? `&handoff=${encodeURIComponent(callback_result.handoff)}` : '';
        const redirect_path = `${getOrigin()}/login#oidc_token=${encodeURIComponent(auth_response.token)}&redirect=${encodeURIComponent(return_to)}${handoff}`;
        res.redirect(redirect_path);
    } catch (err) {
        logger.error(`OIDC callback failed: ${err.message}`);
        res.sendStatus(401);
    }
});

/*************************************************
 * Turns the header a trusted reverse proxy sets
 * into the same session a password login gets, so
 * nothing past this point needs to know how the
 * caller signed in. header-auth.js decides whether
 * the header is believed.
 ************************************************/
app.post('/api/auth/header/login', async (req, res) => {
    const result = await header_auth_api.signIn(req);
    if (result.error) {
        res.status(result.status).send({success: false, error: result.error});
        return;
    }

    // The answer carries a session token, which nothing between here and the browser should keep.
    res.set('Cache-Control', 'no-store');
    res.send(await auth_api.getAuthResponseObject(result.user));
});

// For the settings page. Administrators only: it lists the trusted proxies and the groups that
// get in and get administrator rights.
app.get('/api/auth/header/status', optionalJwt, requireAdmin, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.send(header_auth_api.getStatus(req));
});

// For a quoted name in the log: never more than a line, whatever a request sends.
function quoteForLog(value) {
    return JSON.stringify(String(value ?? '').slice(0, 100));
}

/*************************************************
 * A wrong password said nothing in the log, so
 * guessing could not be seen, nor banned by a tool
 * that watches the log. One line per refusal, with
 * the name tried and the address, which is the
 * proxy's client address when trust proxy says so.
 ************************************************/
function logFailedSignIn(req, res, next) {
    res.on('finish', () => {
        if (res.statusCode !== 401) return;
        const username = req.body ? req.body.username : undefined;
        logger.warn(`Failed password sign-in for ${quoteForLog(username)} from ${req.ip}.`);
    });
    next();
}

app.post('/api/auth/register', optionalJwt, async (req, res) => {
    if (oidc_api.isEnabled()) {
        res.status(403).send('Registration is disabled when OIDC is enabled.');
        return;
    }
    if (header_auth_api.isEnabled()) {
        res.status(403).send('Registration is disabled when header sign-in is enabled.');
        return;
    }

    const userid = req.body.userid;
    const username = req.body.username;
    const plaintextPassword = req.body.password;

    // Closing registration is meant to stop strangers signing themselves up, not to stop
    // an administrator adding an account from the settings page. That exception was
    // written as `exports.userHasPermission(...)`, which app.js does not define and never
    // awaited -- so it either threw or, more usually, was skipped entirely by the
    // short-circuit in front of it, and the settings page could not add users at all.
    // Admin rather than the 'settings' permission: every other user-management route
    // (getUsers, getRoles, changeUser, deleteUser) is admin-only, and creating an account
    // is no smaller a power than editing one.
    const registration_open = !!config_api.getConfigItem('ytdl_allow_registration');
    const caller_may_create_users = req.isAuthenticated() && !!req.user && req.user.role === 'admin';

    if (userid !== 'admin' && !registration_open && !caller_may_create_users) {
        logger.error(`Registration failed for user ${userid}. Registration is disabled.`);
        res.sendStatus(409);
        return;
    }

    if (plaintextPassword === "") {
        logger.error(`Registration failed for user ${userid}. A password must be provided.`);
        res.sendStatus(409);
        return;
    }

    if (!userid || !username) {
        logger.error(`Registration failed for user ${userid}. Username or userid is invalid.`);
        res.sendStatus(409);
        return;
    }
  
    const new_user = await auth_api.registerUser(userid, username, plaintextPassword);
  
    if (!new_user) {
      res.sendStatus(409);
      return;
    }
  
    res.send({
      user: auth_api.sanitizeUserForResponse(new_user)
    });
});
app.post('/api/auth/login'
        , (req, res, next) => {
            if (oidc_api.isEnabled()) {
                res.status(403).send('Password login is disabled when OIDC is enabled.');
                return;
            }
            if (header_auth_api.isEnabled()) {
                res.status(403).send('Password login is disabled when header sign-in is enabled.');
                return;
            }
            next();
        }
        , logFailedSignIn
        , (req, res, next) => auth_api.passport.authenticate(auth_api.passwordLoginStrategies(), { session: false })(req, res, next)
        , auth_api.generateJWT
        , auth_api.returnAuthResponse
);
app.post('/api/auth/jwtAuth'
        , auth_api.passport.authenticate('jwt', { session: false })
        , auth_api.passport.authorize('jwt')
        , auth_api.generateJWT
        , auth_api.returnAuthResponse
);
app.get('/api/adminAPIKey', optionalJwt, requireAdmin, requireSessionOrAdminKey, (req, res) => {
    res.set('Cache-Control', 'no-store').send(adminKey.status());
});

app.post('/api/adminAPIKey', optionalJwt, requireAdmin, requireSessionOrAdminKey, (req, res) => {
    const result = adminKey.generate();
    if (!result) return res.sendStatus(409);
    res.set('Cache-Control', 'no-store').status(201).send(result);
});

app.delete('/api/adminAPIKey/:id', optionalJwt, requireAdmin, requireSessionOrAdminKey, (req, res) => {
    res.sendStatus(adminKey.revoke(req.params.id) ? 204 : 409);
});

/*************************************************
 * Per-user API tokens: the replacement for the
 * Public API key.
 *
 * The middleware selects the account. A session
 * manages its own tokens, and the server admin key
 * can manage tokens for the selected account.
 *
 * They are pointless in single-user mode, which has
 * no accounts and asks for no credentials, so they
 * say so rather than issuing a token that means
 * nothing.
 ************************************************/
function refuseTokensInSingleUserMode(res) {
    res.status(400).send({
        success: false,
        error: 'API tokens are only used in multi-user mode. Single-user mode does not require a credential.'
    });
}

app.post('/api/listAPITokens', optionalJwt, requireAuthenticated, requireSessionOrAdminKey, async (req, res) => {
    if (!config_api.getConfigItem('ytdl_multi_user_mode')) return refuseTokensInSingleUserMode(res);

    res.send({success: true, tokens: await api_tokens_api.listTokensForUser(req.user.uid)});
});

app.post('/api/generateAPIToken', optionalJwt, requireAuthenticated, requireSessionOrAdminKey, async (req, res) => {
    if (!config_api.getConfigItem('ytdl_multi_user_mode')) return refuseTokensInSingleUserMode(res);

    const token_request = req.body || {};
    const result = await api_tokens_api.generateTokenForUser(req.user.uid, token_request.label, token_request.type);
    if (!result || result.error) {
        res.status(400).send({success: false, error: result ? result.error : 'Could not generate a token'});
        return;
    }

    // The token itself appears here and nowhere else, ever again.
    res.send({success: true, ...result});
});

app.post('/api/revokeAPIToken', optionalJwt, requireAuthenticated, requireSessionOrAdminKey, async (req, res) => {
    if (!config_api.getConfigItem('ytdl_multi_user_mode')) return refuseTokensInSingleUserMode(res);

    const success = await api_tokens_api.revokeTokenForUser(req.user.uid, req.body && req.body.token_id);
    res.send({success: success});
});

// library sharing

app.post('/api/getSharedLibraries', optionalJwt, requireAuthenticated, async (req, res) => {
    const libraries = await library_sharing.getSharedLibraries(req.user ? req.user.uid : null);
    res.send({libraries: libraries});
});

app.post('/api/setLibrarySharing', optionalJwt, requireAuthenticated, async (req, res) => {
    if (!config_api.getConfigItem('ytdl_multi_user_mode')) {
        res.status(400).send({success: false, error: 'Libraries are only shared in multi-user mode, where there is more than one.'});
        return;
    }

    const enabled = req.body ? req.body.enabled : undefined;
    if (typeof enabled !== 'boolean') {
        res.status(400).send({success: false, error: 'enabled must be true or false'});
        return;
    }

    const success = await library_sharing.setLibrarySharing(req.user.uid, enabled);
    res.send({success: !!success});
});

/*************************************************
 * The uid used to come straight off the request
 * body and was written without any check at all, so
 * any account could reset any other -- including
 * admin. A caller changes their own password and
 * has to prove they know it; resetting somebody
 * else's is an administrator's job.
 ************************************************/
app.post('/api/auth/changePassword', optionalJwt, requireAuthenticated, async (req, res) => {
    const enforcing = !!config_api.getConfigItem('ytdl_multi_user_mode');
    const new_password = req.body.new_password;

    if (typeof new_password !== 'string' || new_password === '') {
        res.status(400).send({success: false, error: 'A new password must be provided'});
        return;
    }

    if (!enforcing) {
        const success = await auth_api.changeUserPassword(req.body.user_uid, new_password);
        res.send({success: success});
        return;
    }

    if (!req.user) {
        res.status(401).send({success: false, error: 'Authentication required'});
        return;
    }

    const target_uid = req.body.user_uid ? req.body.user_uid : req.user.uid;
    const changing_own_password = target_uid === req.user.uid;

    if (!changing_own_password && req.user.role !== 'admin') {
        logger.error(`User ${req.user.uid} tried to change the password of ${target_uid}.`);
        res.status(403).send({success: false, error: 'Only an administrator can change another user\'s password'});
        return;
    }

    // Administrators too. An unattended browser is signed in all the same, and theirs is the
    // account most worth taking over. Setting somebody else's password still needs no proof.
    if (changing_own_password && !req.authenticated_with_admin_key && !await proveCurrentPassword(req, res)) return;

    const success = await auth_api.changeUserPassword(target_uid, new_password);
    if (success && changing_own_password && req.session_auth_time !== undefined) {
        // The new password ended every session on the account, this one included. This one
        // carries on with a token for the new password, which ends when the old one would have.
        const user = await db_api.getRecord('users', {uid: target_uid});
        res.send({success: true, token: auth_api.createJWTForUser(user, req.session_auth_time)});
        return;
    }
    res.send({success: success});
});

/*************************************************
 * Checks the password a caller is replacing, and
 * answers for them when it is wrong.
 *
 * Every attempt counts against the account until
 * one is right, from whatever address, so guesses
 * sent all at once count too. Past the allowance,
 * changing the account's password waits out the
 * window even with the right one: otherwise a
 * borrowed session could guess the password here,
 * from as many addresses as it could find.
 ************************************************/
async function proveCurrentPassword(req, res) {
    const uid = req.user.uid;
    let hits;
    try {
        hits = await reauthenticationRateLimitStore.increment(uid);
    } catch (err) {
        logger.error(`Could not count the attempts to change the password of ${quoteForLog(uid)}: ${err.message}`);
        res.status(500).send({success: false, error: 'Could not check the current password'});
        return false;
    }

    if (hits && hits.totalHits > REAUTHENTICATION_TRIES) {
        logger.warn(`Refused to change the password of ${quoteForLog(uid)} from ${req.ip}: too many wrong current passwords.`);
        const reset_at = hits.resetTime instanceof Date ? hits.resetTime.getTime() : Date.now() + REAUTHENTICATION_WINDOW_MS;
        res.set('Retry-After', String(Math.max(1, Math.ceil((reset_at - Date.now()) / 1000))));
        res.status(429).send({success: false, error: 'Too many wrong current passwords. Please wait and try again.'});
        return false;
    }

    if (!await auth_api.verifyUserPassword(uid, req.body.current_password)) {
        logger.warn(`Wrong current password given to change the password of ${quoteForLog(uid)} from ${req.ip}.`);
        res.status(403).send({success: false, error: 'The current password is incorrect'});
        return false;
    }

    await reauthenticationRateLimitStore.resetKey(uid);
    return true;
}
app.post('/api/auth/adminExists', async (req, res) => {
    let exists = await auth_api.adminExists();
    res.send({exists: exists});
});

// user management
app.post('/api/getUsers', optionalJwt, requireAdmin, async (req, res) => {
    let users = await db_api.getRecords('users');
    res.send({users: auth_api.sanitizeUsersForResponse(users)});
});
app.post('/api/getRoles', optionalJwt, requireAdmin, async (req, res) => {
    let roles = await db_api.getRecords('roles');
    res.send({roles: roles});
});

app.post('/api/updateUser', optionalJwt, requireAdmin, async (req, res) => {
    try {
        const result = await require('./authentication/shadow').updateUser(req.body.change_object);
        res.status(result.status || 200).send(result);
    } catch (err) {
        logger.error(err);
        res.send({success: false});
    }
});

// Administrators only. shadow.apply leaves this route on the signed-in account, so the check
// sees that account's own role. Anyone else stays on the assignment until an administrator
// ends it in Settings.
app.post('/api/stopShadow', optionalJwt, requireAdmin, requireSessionOrAdminKey, async (req, res) => {
    if (!req.user) return res.sendStatus(400);
    const success = await db_api.updateRecord('users', {uid: req.user.uid}, {shadow: null});
    if (!success) return res.status(500).send({success: false, error: 'Could not end shadow access.'});
    if (req.authenticated_with_admin_key) return res.send({success: true});
    const user = await db_api.getRecord('users', {uid: req.user.uid});
    // The same sign-in, so the same expiry: returning from shadow access must not renew it.
    res.send(await auth_api.getAuthResponseObject(user, req.session_auth_time));
});

app.post('/api/deleteUser', optionalJwt, requireAdmin, async (req, res) => {
    let uid = req.body.uid;
    try {
        const success = await auth_api.deleteUser(uid);
        // A token must not outlive the account it belongs to. resolveToken cleans up an
        // orphan when it meets one, but that leaves a window where the credential is still
        // presentable, and nothing should have to rely on being asked.
        if (success) await api_tokens_api.revokeAllTokensForUser(uid);
        // Nor its burn links, which a later account given the same uid would take over.
        if (success) await db_api.removeAllRecords(burn_links.TABLE, {user_uid: uid});
        res.send({success: success});
    } catch (err) {
        logger.error(err);
        res.send({success: false});
    }
});

app.post('/api/changeUserPermissions', optionalJwt, requireAdmin, async (req, res) => {
    const user_uid = req.body.user_uid;
    const permission = req.body.permission;
    const new_value = req.body.new_value;

    if (!permission || !new_value) {
        res.sendStatus(400);
        return;
    }

    const success = await auth_api.changeUserPermissions(user_uid, permission, new_value);

    res.send({success: success});
});

app.post('/api/changeRolePermissions', optionalJwt, requireAdmin, async (req, res) => {
    const role = req.body.role;
    const permission = req.body.permission;
    const new_value = req.body.new_value;

    if (!permission || !new_value) {
        res.sendStatus(400);
        return;
    }

    const success = await auth_api.changeRolePermissions(role, permission, new_value);

    res.send({success: success});
});

// notifications

app.post('/api/getNotifications', optionalJwt, requireAuthenticated, async (req, res) => {
    const uuid = req.isAuthenticated() ? req.user.uid : null;

    const notifications = await db_api.getRecords('notifications', {user_uid: uuid});

    res.send({notifications: notifications});
});

// set notifications to read
app.post('/api/setNotificationsToRead', optionalJwt, requireAuthenticated, async (req, res) => {
    const uuid = req.isAuthenticated() ? req.user.uid : null;

    const success = await db_api.updateRecords('notifications', {user_uid: uuid}, {read: true});

    res.send({success: success});
});

app.post('/api/deleteNotification', optionalJwt, requireAuthenticated, async (req, res) => {
    const user_uid = req.isAuthenticated() ? req.user.uid : null;
    const notification_uid = req.body.uid;
    if (!notification_uid) {
        res.send({success: false});
        return;
    }

    const success = await db_api.removeRecord('notifications', {uid: notification_uid, user_uid: user_uid});

    res.send({success: success});
});

app.post('/api/deleteAllNotifications', optionalJwt, requireAuthenticated, async (req, res) => {
    const uuid = req.isAuthenticated() ? req.user.uid : null;

    const success = await db_api.removeAllRecords('notifications', {user_uid: uuid});

    res.send({success: success});
});

/*************************************************
 * Telegram's webhook. It was reachable by anybody
 * who knew the URL: no check that Telegram sent it,
 * none that the integration was even switched on,
 * and the user_uid it queued downloads against came
 * straight off the query string.
 *
 * The secret header is what proves the caller is
 * Telegram. Once it matches, the query string is
 * trustworthy too -- the webhook URL, and therefore
 * the uid in it, is configured by the administrator
 * on Telegram's side.
 ************************************************/
app.post('/api/telegramRequest', async (req, res) => {
    if (!config_api.getConfigItem('ytdl_use_telegram_API')) {
        logger.error('Rejecting a Telegram request: the Telegram integration is disabled.');
        res.sendStatus(404);
        return;
    }

    const expected_secret = config_api.getConfigItem('ytdl_telegram_webhook_secret');
    if (!expected_secret || !utils.timingSafeEquals(req.get('X-Telegram-Bot-Api-Secret-Token'), expected_secret)) {
        logger.error('Rejecting a Telegram request: the webhook secret did not match.');
        res.sendStatus(401);
        return;
    }

    if (!req.body.message || !req.body.message.text) {
        logger.error('Invalid Telegram request received!');
        res.sendStatus(400);
        return;
    }

    // The secret proves Telegram delivered this; it says nothing about who typed it.
    // Anybody who can find the bot can message it, so the chat has to match the one that
    // was configured.
    const configured_chat_id = config_api.getConfigItem('ytdl_telegram_chat_id');
    const message_chat_id = req.body.message.chat && req.body.message.chat.id;
    if (!configured_chat_id || `${message_chat_id}` !== `${configured_chat_id}`) {
        logger.error(`Rejecting a Telegram request from chat ${message_chat_id}: it is not the configured chat.`);
        res.sendStatus(403);
        return;
    }

    const text = req.body.message.text;
    const regex_exp = /https?:\/\/(www\.)?[-a-zA-Z0-9@:%._+~#=]{1,256}\.[a-zA-Z0-9()]{1,6}\b([-a-zA-Z0-9()@:%_+.~#?&//=]*)?/gi;
    const url_regex = new RegExp(regex_exp);
    const matched_urls = text.match(url_regex);
    if (matched_urls && matched_urls.length) {
        let parsed_url;
        try {
            parsed_url = new URL(matched_urls[0]);
        } catch {
            parsed_url = null;
        }

        if (!parsed_url || (parsed_url.protocol !== 'http:' && parsed_url.protocol !== 'https:')) {
            logger.error('Invalid Telegram request received! URL protocol is not allowed.');
            res.sendStatus(400);
            return;
        }

        const requested_user_uid = req.query.user_uid ? `${req.query.user_uid}` : null;
        if (requested_user_uid && !await db_api.getRecord('users', {uid: requested_user_uid})) {
            logger.error(`Rejecting a Telegram request: there is no user '${requested_user_uid}'.`);
            res.sendStatus(400);
            return;
        }

        downloader_api.createDownload(parsed_url.toString(), 'video', {}, requested_user_uid);
        res.sendStatus(200);
    } else {
        logger.error('Invalid Telegram request received! Make sure you only send a valid URL.');
        notifications_api.sendTelegramNotification({title: 'Invalid Telegram Request', body: 'Make sure you only send a valid URL.', url: text});
        res.sendStatus(400);
    }
});

// rss feed

app.get('/api/rss', optionalJwt, requireAuthenticated, async function (req, res) {
    if (!config_api.getConfigItem('ytdl_enable_rss_feed')) {
        logger.error('RSS feed is disabled! It must be enabled in the settings before it can be generated.');
        res.sendStatus(403);
        return;
    }

    // these are returned
    const sort = req.query.sort ? JSON.parse(decodeURIComponent(req.query.sort)) : {by: 'registered', order: -1};
    const range = req.query.range ? req.query.range.map(range_num => parseInt(range_num)) : null;
    const text_search = req.query.text_search ? decodeURIComponent(req.query.text_search) : null;
    const file_type_filter = req.query.file_type_filter;
    const favorite_filter = req.query.favorite_filter === 'true';
    const category_filter_uids = Array.isArray(req.query.category_filter_uids)
        ? req.query.category_filter_uids.map(category_uid => decodeURIComponent(category_uid))
        : req.query.category_filter_uids
            ? `${req.query.category_filter_uids}`.split(',').map(category_uid => decodeURIComponent(category_uid))
            : null;
    const sub_id = req.query.sub_id ? decodeURIComponent(req.query.sub_id) : null;
    // The credential, not a caller-supplied uid, decides whose feed this is. In
    // single-user mode the guard is intentionally inert and records have no owner.
    const uuid = req.isAuthenticated() ? req.user.uid : null;

    const {files} = await files_api.getAllFiles(sort, range, text_search, file_type_filter, favorite_filter, sub_id, uuid, category_filter_uids);

    const { Feed } = await import('feed');
    const feed = new Feed({
            title: 'Downloads',
            description: 'ytdl-material downloads',
            id: utils.getBaseURL(),
            link: utils.getBaseURL(),
            image: utils.getPublicAssetURL('assets/images/logo_128px.png'),
            favicon: utils.getPublicAssetURL('favicon.ico'),
            generator: 'ytdl-material'
    });

    files.forEach(file => {
        feed.addItem({
            title: file.title,
            link: `${utils.getBaseURL()}/?${file.share_id ? 'v=' + encodeURIComponent(file.share_id) : 'uid=' + encodeURIComponent(file.uid)}`,
            description: file.description,
            author: [
                {
                    name: file.uploader,
                    link: file.url
                }
            ],
            contributor: [],
            // When it joined the library, which is also what the feed is sorted by. This read
            // a 'timestamp' that file records have never had, so no item carried a date.
            date: Number.isFinite(file.registered) ? new Date(file.registered) : undefined,
            // feed escapes it. Escaping it here as well, as older versions of feed needed,
            // turned every & in a thumbnail URL into &amp;amp;.
            image: file.thumbnailURL
        });
      });
    res.type('application/rss+xml');
    res.send(feed.rss2());
});

// web server

// Page requests load the SPA, which restores the session and preserves the full return URL.
app.use(function(req, res, next) {
    const page_path = (req.path.replace(/\/$/, '').split(';')[0] || '/');
    const pages = ['/', '/downloads', '/watch-later', '/subscriptions', '/subscription', '/live', '/settings', '/login', '/duplicates', '/tasks'];
    if (!pages.includes(page_path)) return next();
    // A relative base href must resolve beside the page, not inside a trailing-slash folder.
    if (req.path !== '/' && req.path.endsWith('/')) {
        const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
        return res.redirect(308, '../' + req.path.slice(1, -1) + query);
    }
    //if the request is not html then move along
    const accept = req.accepts('html', 'json', 'xml');
    if (accept !== 'html') {
        return next();
    }

    // if the request has a '.' assume that it's for a file, move along
    const ext = path.extname(req.path);
    if (ext !== '') {
        return next();
    }

    let index_path = path.join(__dirname, 'public', 'index.html');

    res.setHeader('Content-Type', 'text/html');

    // A failed read has to go somewhere. Unhandled, it was an uncaught exception that took
    // the server down, for any page request while there is no index.html: a backend run
    // without a frontend build, or an update that has removed public/ to replace it.
    fs.createReadStream(index_path).on('error', next).pipe(res);

});

let public_dir = path.join(__dirname, 'public');

app.use(express.static(public_dir));

/*************************************************
 * The answer for any error a route or middleware
 * passes on. Express's own carries the stack trace
 * -- every file path and dependency on the way --
 * unless NODE_ENV is production, which nothing
 * sets, and it made every refused upload a 500.
 *
 * Only messages that describe the request are sent
 * back: multer's, and body-parser's for a body it
 * could not read. Anything else gets its status
 * text, and a server error is logged in full.
 ************************************************/
app.use(function(err, req, res, next) {
    if (res.headersSent) return next(err);

    let status = 500;
    let message = null;
    if (err instanceof multer.MulterError) {
        status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
        message = err.message;
    } else if (Number.isInteger(err.status) && err.status >= 400 && err.status < 600) {
        status = err.status;
        if (status < 500 && typeof err.type === 'string' && err.type.startsWith('entity.')) message = err.message;
    }

    if (status >= 500) logger.error(err);
    // Set outright: a route may have named another type before it failed, and json() keeps
    // one that is already there.
    res.status(status).type('json').send({success: false, error: message || http.STATUS_CODES[status]});
});
