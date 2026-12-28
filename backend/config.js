const logger = require('./logger');

const fs = require('fs');
const _ = require('lodash');
const { BehaviorSubject } = require('rxjs');

exports.CONFIG_ITEMS = require('./consts.js')['CONFIG_ITEMS'];
exports.descriptors = {}; // to get rid of file locks when needed, TODO: move to youtube-dl.js

const debugMode = process.env.YTDL_MODE === 'debug';

// The file the config is read from and written back to. YTDL_CONFIG_PATH points it
// elsewhere, which is how the test suite keeps a run from editing the config that ships
// with the app: every setConfigItem writes this file back out.
let configPath = process.env.YTDL_CONFIG_PATH || (debugMode ? '../src/assets/default.json' : 'appdata/default.json');
exports.config_updated = new BehaviorSubject();
const CONFIG_ROOT_KEY = 'YtdlMaterial';
const LEGACY_CONFIG_ROOT_KEY = ['Youtube', 'DLMaterial'].join('');
const YTDLP_IMPERSONATION_DEPENDENCY_ENV_KEYS = [
    'ytdl_enable_ytdlp_impersonation_dependencies',
    'YTDL_ENABLE_YTDLP_IMPERSONATION_DEPENDENCIES',
    'ytdl_enable_curl_cffi',
    'YTDL_ENABLE_CURL_CFFI'
];

function isTruthyEnvValue(value) {
    return typeof value === 'string' && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function isYtDlpImpersonationDependencyEnvEnabled() {
    return YTDLP_IMPERSONATION_DEPENDENCY_ENV_KEYS.some(env_key => isTruthyEnvValue(process.env[env_key]));
}
exports.isYtDlpImpersonationDependencyEnvEnabled = isYtDlpImpersonationDependencyEnvEnabled;

function getDefaultConfig() {
    const default_config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    if (isYtDlpImpersonationDependencyEnvEnabled()) {
        default_config.YtdlMaterial.Downloader.use_ytdlp_impersonation = true;
    }
    return default_config;
}

function getDefaultConfigItemValue(key) {
    const default_config = getDefaultConfig();
    return _.get(default_config, exports.CONFIG_ITEMS[key]['path']);
}

function normalizeConfigRoot(config_json) {
    if (!config_json || typeof config_json !== 'object') return {normalized_config: config_json, migrated: false};
    if (config_json[CONFIG_ROOT_KEY] !== undefined) return {normalized_config: config_json, migrated: false};
    if (config_json[LEGACY_CONFIG_ROOT_KEY] === undefined) return {normalized_config: config_json, migrated: false};

    config_json[CONFIG_ROOT_KEY] = config_json[LEGACY_CONFIG_ROOT_KEY];
    delete config_json[LEGACY_CONFIG_ROOT_KEY];
    return {normalized_config: config_json, migrated: true};
}

// Settings that no longer exist. They are stripped from the config on startup so they do
// not linger as dead keys, and anyone who had one enabled gets told what replaced it
// rather than silently losing the behavior.
const RETIRED_CONFIG_ITEMS = [
    {
        path: 'YtdlMaterial.Downloader.use_extractor_client_fallback',
        enabled_warning: 'The \'use extractor client fallback\' setting has been removed. It always applied a fixed'
            + ' yt-dlp client list (--extractor-args youtube:player_client=tv,web) which no longer works and now'
            + ' causes the HTTP 403 download errors it was meant to prevent. yt-dlp now selects its own clients.'
            + ' If you still need to pin one, add it to your global custom args, for example:'
            + ' --extractor-args,,youtube:player_client=default'
    },
    {
        path: 'YtdlMaterial.Advanced.allow_advanced_download',
        disabled_warning: 'The \'allow advanced download\' setting has been removed. Advanced download options are'
            + ' now always available from the Download button menu, so users who previously could not reach them'
            + ' will see them. Access is still controlled by the \'advanced_download\' user permission, which can'
            + ' be revoked per role under Settings if you want to keep it hidden.'
    },
    {path: 'YtdlMaterial.API.use_API_key'},
    {path: 'YtdlMaterial.API.API_key'},
    {
        path: 'YtdlMaterial.Subscriptions.redownload_fresh_uploads',
        enabled_warning: 'The \'redownload fresh uploads\' setting has been removed. It never replaced a file'
            + ' with a better copy, so downloads are unchanged.'
    },
    // A development build had a server type and a separate speech server. The model's own
    // Audio now does the speech, on the one server, which says what it is through its API.
    {path: 'YtdlMaterial.Advanced.ai.provider'},
    {path: 'YtdlMaterial.Advanced.ai.transcription_provider'},
    {path: 'YtdlMaterial.Advanced.ai.transcription_url'},
    {path: 'YtdlMaterial.Advanced.ai.transcription_model'},
    {path: 'YtdlMaterial.Advanced.ai.transcription_api_key'},
    {path: 'YtdlMaterial.Advanced.ai.language'}
];

// Setting values that are no longer accepted. The setting itself stays; a stored retired
// value is replaced on startup, with a warning, so the instance keeps working.
const RETIRED_CONFIG_VALUES = [
    {
        path: 'YtdlMaterial.Advanced.default_downloader',
        value: 'youtube-dlc',
        replacement: 'yt-dlp',
        warning: 'The youtube-dlc downloader has been removed; its upstream stopped publishing releases in 2020.'
            + ' The default downloader has been switched to yt-dlp. The old appdata/bin/youtube-dlc binary is no'
            + ' longer used and can be deleted.'
    }
];

exports.initialize = () => {
    ensureConfigFileExists();
    ensureConfigFileReadable();
    removeRetiredConfigItems();
    replaceRetiredConfigValues();
    ensureConfigItemsExist();
}

function removeRetiredConfigItems() {
    const config_json = exports.getConfigFile();
    if (!config_json) return;

    let removed_any = false;
    for (const retired_item of RETIRED_CONFIG_ITEMS) {
        const parent_object = _.get(config_json, getParentPath(retired_item.path));
        const element_name = getElementNameInConfig(retired_item.path);
        if (!parent_object || !(element_name in parent_object)) continue;

        // Which stored value is worth warning about depends on the setting: removing an
        // opt-in matters to whoever turned it on, removing an opt-out matters to whoever
        // turned it off.
        const stored_warning = parent_object[element_name] ? retired_item.enabled_warning : retired_item.disabled_warning;
        if (stored_warning) logger.warn(stored_warning);
        delete parent_object[element_name];
        removed_any = true;
    }

    // Retired paths must actually be deleted. setConfigFile deliberately carries forward
    // absent secret fields, which is correct for a redacted client save but would restore a
    // retired secret during this startup migration.
    if (removed_any) fs.writeFileSync(configPath, JSON.stringify(config_json, null, 2));
}

function replaceRetiredConfigValues() {
    const config_json = exports.getConfigFile();
    if (!config_json) return;

    let replaced_any = false;
    for (const retired_value of RETIRED_CONFIG_VALUES) {
        if (_.get(config_json, retired_value.path) !== retired_value.value) continue;
        logger.warn(retired_value.warning);
        _.set(config_json, retired_value.path, retired_value.replacement);
        replaced_any = true;
    }

    if (replaced_any) fs.writeFileSync(configPath, JSON.stringify(config_json, null, 2));
}

function ensureConfigItemsExist() {
    const config_keys = Object.keys(exports.CONFIG_ITEMS);
    for (let i = 0; i < config_keys.length; i++) {
        const config_key = config_keys[i];
        exports.getConfigItem(config_key);
    }
}

function ensureConfigFileExists() {
    if (!fs.existsSync(configPath)) {
        logger.info('Cannot find config file. Creating one with default values...');
        fs.writeFileSync(configPath, JSON.stringify(getDefaultConfig(), null, 2));
    }
}

// A config file that is there but cannot be read stops the start here, saying why. Past
// this point every read of it comes back null, and the first setting it lacked crashed in
// setConfigItem with a TypeError that said nothing about the file (#764). It is not
// replaced with the defaults: the settings in it may still be recoverable, and the defaults
// turn multi-user mode off, which would open a server that had sign-in to anyone.
function ensureConfigFileReadable() {
    try {
        readConfigFile();
    } catch (err) {
        throw new Error(`The config file ${configPath} cannot be used: ${err.message}. Restore it from a backup`
            + ' or fix it, or move it away to start again with the default settings.', {cause: err});
    }
}

function readConfigFile() {
    const raw_data = fs.readFileSync(configPath, 'utf8');
    if (raw_data.trim() === '') throw new Error('it is empty');
    const parsed_data = JSON.parse(raw_data);
    if (!parsed_data || typeof parsed_data !== 'object' || Array.isArray(parsed_data)) {
        throw new Error('it does not hold a JSON object');
    }
    return parsed_data;
}

function getParentPath(path) {
    let elements = path.split('.');
    elements.splice(elements.length - 1, 1);
    return elements.join('.');
}

function getElementNameInConfig(path) {
    let elements = path.split('.');
    return elements[elements.length - 1];
}

/**
 * Check if config exists. If not, write default config to config path
 */
exports.configExistsCheck = () => {
    let exists = fs.existsSync(configPath);
    if (!exists) {
        exports.setConfigFile(getDefaultConfig());
    }
}

/*
* Gets config file and returns as a json
*/
exports.getConfigFile = () => {
    try {
        const {normalized_config, migrated} = normalizeConfigRoot(readConfigFile());
        if (migrated) {
            fs.writeFileSync(configPath, JSON.stringify(normalized_config, null, 2));
            logger.info(`Migrated config root key to '${CONFIG_ROOT_KEY}'.`);
        }
        return normalized_config;
    } catch (err) {
        logger.error(`Failed to get config file: ${err.message}`);
        return null;
    }
}

exports.setConfigFile = (config) => {
    try {
        const {normalized_config} = normalizeConfigRoot(config);
        const old_config = exports.getConfigFile();
        preserveRedactedSecrets(normalized_config, old_config);
        fs.writeFileSync(configPath, JSON.stringify(normalized_config, null, 2));
        const changes = exports.findChangedConfigItems(old_config, normalized_config);
        if (changes.length > 0) {
            for (const change of changes) exports.config_updated.next(change);
        }
        return true;
    } catch {
        return false;
    }
}

exports.getConfigItem = (key) => {
    let config_json = exports.getConfigFile();
    if (!exports.CONFIG_ITEMS[key]) {
        logger.error(`Config item with key '${key}' is not recognized.`);
        return null;
    }
    let path = exports.CONFIG_ITEMS[key]['path'];
    const val = _.get(config_json, path);
    if (val === undefined && _.get(DEFAULT_CONFIG, path) !== undefined) {
        logger.warn(`Cannot find config with key '${key}'. Creating one with the default value...`);
        const default_value = getDefaultConfigItemValue(key);
        exports.setConfigItem(key, default_value);
        return default_value;
    }
    return _.get(config_json, path);
}

exports.setConfigItem = (key, value) => {
    let success;
    let config_json = exports.getConfigFile();
    let path = exports.CONFIG_ITEMS[key]['path'];
    let element_name = getElementNameInConfig(path);
    let parent_path = getParentPath(path);
    let parent_object = _.get(config_json, parent_path);
    if (!parent_object) {
        let parent_parent_path = getParentPath(parent_path);
        let parent_parent_object = _.get(config_json, parent_parent_path);
        let parent_path_arr = parent_path.split('.');
        let parent_parent_single_key = parent_path_arr[parent_path_arr.length-1];
        parent_parent_object[parent_parent_single_key] = {};
        parent_object = _.get(config_json, parent_path);
    }
    if (value === 'false') value = false;
    if (value === 'true') value = true;
    parent_object[element_name] = value;

    success = exports.setConfigFile(config_json);

    return success;
}

exports.setConfigItems = (items) => {
    let success;
    let config_json = exports.getConfigFile();
    for (let i = 0; i < items.length; i++) {
        let key = items[i].key;
        let value = items[i].value;

        // if boolean strings, set to booleans again
        if (value === 'false' || value === 'true') {
            value = (value === 'true');
        }

        let item_path = exports.CONFIG_ITEMS[key]['path'];
        let item_parent_path = getParentPath(item_path);
        let item_element_name = getElementNameInConfig(item_path);

        let item_parent_object = _.get(config_json, item_parent_path);
        item_parent_object[item_element_name] = value;
    }

    success = exports.setConfigFile(config_json);
    return success;
}

exports.findChangedConfigItems = (old_config, new_config, path = '', changedConfigItems = [], depth = 0) => {
    if (typeof old_config === 'object' && typeof new_config === 'object' && depth < 3) {
        for (const key in old_config) {
            if (Object.prototype.hasOwnProperty.call(new_config, key)) {
                exports.findChangedConfigItems(old_config[key], new_config[key], `${path}${path ? '.' : ''}${key}`, changedConfigItems, depth + 1);
            }
        }
    } else {
        if (JSON.stringify(old_config) !== JSON.stringify(new_config)) {
            const key = getConfigItemKeyByPath(path);
            changedConfigItems.push({
                key: key ? key : path.split('.')[path.split('.').length - 1], // return key in CONFIG_ITEMS or the object key
                old_value: JSON.parse(JSON.stringify(old_config)),
                new_value: JSON.parse(JSON.stringify(new_config))
            });
        }
    }
    return changedConfigItems;
}

function getConfigItemKeyByPath(path) {
    const found_item = Object.values(exports.CONFIG_ITEMS).find(item => item.path === path);
    if (found_item) return found_item['key'];
    else return null;
}

const DEFAULT_CONFIG = {
    "YtdlMaterial": {
      "Host": {
        "url": "http://example.com",
        "port": "17442"
      },
      "Downloader": {
        "path-audio": "audio/",
        "path-video": "video/",
        "default_file_output": "",
        "replace_invalid_filename_chars": false,
        "invalid_filename_chars": "\\/:*?\"<>|",
        "invalid_filename_replacement": "_",
        "use_youtubedl_archive": false,
        "custom_args": "",
        "include_thumbnail": true,
        "include_metadata": true,
        "max_concurrent_downloads": 5,
        "max_concurrent_subscription_checks": 2,
        "min_sleep_between_downloads": 0,
        "playlist_chunk_size": 20,
        "download_rate_limit": "",
        "skip_join_only_videos": false,
        "use_ytdlp_impersonation": false,
        "js_runtimes": "",
        "transcoding": false,
        "preferred_codec": ""
      },
      "Extra": {
        "title_top": "ytdl-material",
        "file_manager_enabled": true,
        "allow_quality_select": true,
        "warn_on_duplicate": false,
        "download_only_mode": false,
        "force_autoplay": false,
        "enable_downloads_manager": true,
        "allow_playlist_categorization": true,
        "enable_notifications": true,
        "enable_all_notifications": true,
        "allowed_notification_types": [],
        "enable_rss_feed": false,
        "enable_comments": false,
        "allow_interactive_comment_scroll": false,
        "auto_retrieve_comments": true,
        "enable_trickplay": false,
        "trickplay_quality": 7,
        "allow_burn_links": false,
        "share_expiry_days": 0,
      },
      "API": {
        "enable_documentation_api": false,
        "use_youtube_API": false,
        "youtube_API_key": "",
        "twitch_auto_download_chat": false,
        "use_sponsorblock_API": false,
        "generate_NFO_files": false,
        "use_ntfy_API": false,
        "ntfy_topic_URL": "",
        "use_gotify_API": false,
        "gotify_server_URL": "",
        "gotify_app_token": "",
        "use_telegram_API": false,
        "telegram_bot_token": "",
        "telegram_chat_id": "",
        "telegram_webhook_proxy": "",
        "telegram_webhook_secret": "",
        "webhook_URL": "",
        "use_custom_webhook_template": false,
        "custom_webhook_title_template": "{{event_name}}",
        "custom_webhook_body_template": "{{event_body}}",
        "discord_webhook_URL": "",
        "slack_webhook_URL": "",
      },
      "Themes": {
        "default_theme": "default",
        "allow_theme_change": true,
        "default_language": "en",
        "default_auto_theater": false,
        "default_library_page_size": 10
      },
      "Discover": {
        "enabled": false,
        "region": "",
        "live": false
      },
      "Subscriptions": {
        "allow_subscriptions": true,
        "subscriptions_base_path": "subscriptions/"
      },
      "Users": {
        "base_path": "users/",
        "allow_registration": true,
        "dedupe_library": false,
        "auth_method": "internal",
        "ldap_config": {
            "url": "ldap://localhost:389",
            "bindDN": "cn=root",
            "bindCredentials": "secret",
            "searchBase": "ou=people,dc=example,dc=com",
            "searchFilter": "(uid={{username}})"
        },
        "oidc": {
            "enabled": false,
            "issuer_url": "",
            "client_id": "",
            "client_secret": "",
            "redirect_uri": "",
            "scope": "openid profile email",
            "auto_register": true,
            "admin_claim": "groups",
            "admin_value": "admin",
            "group_claim": "groups",
            "allowed_groups": "",
            "username_claim": "preferred_username",
            "display_name_claim": "preferred_username"
        },
        "header_auth": {
            "enabled": false,
            "trusted_proxies": "",
            "user_header": "Remote-User",
            "auto_register": true,
            "groups_header": "",
            "admin_group": "admin",
            "allowed_groups": ""
        }
      },
      "Database": {
        "use_local_db": true,
        "remote_db_type": "",
        "mongodb_connection_string": "mongodb://127.0.0.1:27017/?compressors=zlib",
        "postgresdb_connection_string": "",
        "redis_connection_string": "",
        "db_migrate": ""
      },
      "Advanced": {
        "ai": {
            "enabled": false,
            "base_url": "",
            "model": "",
            "api_key": "",
            "vision": false,
            "audio": false,
            "whisper_url": ""
        },
        "default_downloader": "yt-dlp",
        "ytdlp_update_channel": "stable",
        "use_default_downloading_agent": true,
        "custom_downloading_agent": "",
        "multi_user_mode": false,
        "use_cookies": false,
        "jwt_expiration": 86400,
        "logger_level": "info"
      }
    }
  }

/*************************************************
 * /api/config is reachable before login, because
 * the frontend needs to know things like the auth
 * method and whether registration is open before it
 * can render anything. The config file also holds
 * every integration secret the app has been given.
 *
 * So the file is redacted for callers who are not
 * entitled to the whole thing. Callers who can edit
 * settings get it intact, which is the only way the
 * settings page can work -- and means a redacted
 * value never round-trips back into setConfig.
 ************************************************/
const SENSITIVE_CONFIG_PATHS = [
    'YtdlMaterial.Advanced.ai.api_key',
    'YtdlMaterial.API.API_key',
    'YtdlMaterial.API.twitch_client_ID',
    'YtdlMaterial.API.twitch_client_secret',
    // The name this used to have. Installs that predate the client-ID/secret split still
    // carry it, and redaction that only knows the new names walks straight past it.
    'YtdlMaterial.API.twitch_API_key',
    'YtdlMaterial.API.ntfy_topic_URL',
    'YtdlMaterial.API.gotify_server_URL',
    'YtdlMaterial.API.gotify_app_token',
    'YtdlMaterial.API.telegram_bot_token',
    'YtdlMaterial.API.telegram_chat_id',
    'YtdlMaterial.API.telegram_webhook_proxy',
    'YtdlMaterial.API.telegram_webhook_secret',
    'YtdlMaterial.API.webhook_URL',
    'YtdlMaterial.API.discord_webhook_URL',
    'YtdlMaterial.API.slack_webhook_URL',
    'YtdlMaterial.Users.ldap_config.bindDN',
    'YtdlMaterial.Users.ldap_config.bindCredentials',
    'YtdlMaterial.Users.ldap_config.url',
    'YtdlMaterial.Users.ldap_config.searchBase',
    'YtdlMaterial.Users.ldap_config.searchFilter',
    'YtdlMaterial.Users.oidc.client_id',
    'YtdlMaterial.Users.oidc.client_secret',
    'YtdlMaterial.Users.oidc.issuer_url',
    // Not credentials, but a map of who to impersonate and from where: the addresses whose
    // headers are believed, the headers, and the groups that get in and get administrator rights.
    'YtdlMaterial.Users.header_auth.trusted_proxies',
    'YtdlMaterial.Users.header_auth.user_header',
    'YtdlMaterial.Users.header_auth.groups_header',
    'YtdlMaterial.Users.header_auth.admin_group',
    'YtdlMaterial.Users.header_auth.allowed_groups',
    // Connection strings carry a username and password in the URL itself, so the whole
    // value is the secret. A key-name heuristic would never have caught these.
    'YtdlMaterial.Database.mongodb_connection_string',
    'YtdlMaterial.Database.postgresdb_connection_string',
    'YtdlMaterial.Database.redis_connection_string',
    // Free-form yt-dlp arguments, which routinely hold --proxy and --username/--password.
    'YtdlMaterial.Downloader.custom_args'
];

exports.SENSITIVE_CONFIG_PATHS = SENSITIVE_CONFIG_PATHS;

/*************************************************
 * Fields that read like credentials but are handed
 * to every client on purpose, because something
 * outside the settings page needs them. Listed
 * explicitly so the redaction test can tell them
 * apart from an oversight.
 ************************************************/
exports.CLIENT_VISIBLE_CONFIG_PATHS = {
    'YtdlMaterial.API.youtube_API_key': 'the search runs in the browser, so the key has to reach it. Protecting it means moving search to the backend first.'
};

/*************************************************
 * Fields a logged-in client is given but an
 * anonymous one is not.
 *
 * youtube_API_key has to reach the browser because
 * search runs there -- but "a logged-in user may
 * see it" is not a reason to publish it to anybody
 * who can reach the login page.
 ************************************************/
const AUTHENTICATED_ONLY_CONFIG_PATHS = [
    'YtdlMaterial.API.youtube_API_key'
];

exports.AUTHENTICATED_ONLY_CONFIG_PATHS = AUTHENTICATED_ONLY_CONFIG_PATHS;

function resolveParent(root, dotted_path) {
    const parts = dotted_path.split('.');
    const field = parts.pop();
    let node = root;
    for (const part of parts) {
        if (!node || typeof node !== 'object') return {node: null, field: field};
        node = node[part];
    }
    return {node: node && typeof node === 'object' ? node : null, field: field};
}

function deletePath(root, dotted_path) {
    const {node, field} = resolveParent(root, dotted_path);
    if (node && field in node) delete node[field];
}

function hasPath(root, dotted_path) {
    const {node, field} = resolveParent(root, dotted_path);
    return !!node && field in node;
}

function getPath(root, dotted_path) {
    const {node, field} = resolveParent(root, dotted_path);
    return node ? node[field] : undefined;
}

function setPath(root, dotted_path, value) {
    const parts = dotted_path.split('.');
    const field = parts.pop();
    let node = root;
    for (const part of parts) {
        if (!node[part] || typeof node[part] !== 'object') node[part] = {};
        node = node[part];
    }
    node[field] = value;
}

/*************************************************
 * A client that was handed a redacted config must
 * not be able to erase the secrets it could not see
 * simply by saving the settings page back: the
 * settings page submits the whole document, and
 * setConfigFile replaces the whole document.
 *
 * Absence means "this was never shown to me", so
 * the stored value is carried forward. Clearing a
 * secret on purpose is done by sending an empty
 * value, which is present and therefore honoured.
 ************************************************/
function preserveRedactedSecrets(new_config, old_config) {
    if (!new_config || !old_config) return;
    // Both lists, not just the sensitive one: a field withheld from anonymous callers is
    // equally missing from a document one of them was handed, and would be erased the
    // same way if it were saved back.
    for (const sensitive_path of [...SENSITIVE_CONFIG_PATHS, ...AUTHENTICATED_ONLY_CONFIG_PATHS]) {
        if (hasPath(new_config, sensitive_path)) continue;
        if (!hasPath(old_config, sensitive_path)) continue;
        setPath(new_config, sensitive_path, getPath(old_config, sensitive_path));
    }
}

exports.preserveRedactedSecrets = preserveRedactedSecrets;

exports.getRedactedConfigFile = () => {
    const config_json = exports.getConfigFile();
    if (!config_json) return config_json;

    // Structured clone rather than a shallow copy: the paths below are nested, and the
    // caller must not be able to reach the live object the rest of the process is using.
    const redacted = JSON.parse(JSON.stringify(config_json));
    for (const sensitive_path of SENSITIVE_CONFIG_PATHS) deletePath(redacted, sensitive_path);
    return redacted;
}

/*************************************************
 * What an anonymous caller gets in multi-user mode.
 *
 * An allowlist is the safer shape and it was tried
 * first. The trouble is that the pre-login surface
 * is not only the login page: a share link renders
 * the player, and the application shell reads
 * Subscriptions, Extra and Downloader without
 * checking whether they are there -- so a
 * projection that withholds them white-screens
 * every anonymous visitor. Breaking every shared
 * link is a worse outcome than the one being
 * defended against.
 *
 * So this stays subtractive, and the compensating
 * control is that SENSITIVE_CONFIG_PATHS is
 * enumerated and tested rather than inferred. A
 * test also fails on any field whose name reads
 * like a credential, which is what catches a
 * setting added later by somebody who did not think
 * to update the list.
 ************************************************/
exports.getAnonymousConfigFile = () => {
    const config_json = exports.getRedactedConfigFile();
    if (!config_json) return config_json;

    for (const authenticated_path of AUTHENTICATED_ONLY_CONFIG_PATHS) deletePath(config_json, authenticated_path);
    return config_json;
}
