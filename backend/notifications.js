const db_api = require('./db');
const config_api = require('./config');
const logger = require('./logger');
const utils = require('./utils');

const { v4: uuid } = require('uuid');

const fetch = globalThis.fetch;
const axios = require('axios');
let telegram_bot = null;
const REST = require('@discordjs/rest').REST;
const API = require('@discordjs/core').API;
const EmbedBuilder = require('@discordjs/builders').EmbedBuilder;

const NOTIFICATION_TYPE_TO_TITLE = {
    task_finished: 'Task finished',
    download_complete: 'Download complete',
    download_error: 'Download error'
}

// A body links to where the media came from, or to this app when given the event's app URL.
const NOTIFICATION_TYPE_TO_BODY = {
    task_finished: (notification) => notification['data']['task_title'],
    download_complete: (notification, app_url = null) => {return `${notification['data']['file_title']}\n${getBodyLink(notification['data']['original_url'], app_url)}`},
    download_error: (notification, app_url = null) => {return `Error: ${notification['data']['download_error_message']}\nError code: ${notification['data']['download_error_type']}\n\n${getBodyLink(notification['data']['download_url'], app_url)}`}
}

const NOTIFICATION_TYPE_TO_URL = {
    task_finished: (_notification, base_url) => {return `${base_url}/tasks`},
    download_complete: (notification, base_url) => {return `${base_url}/?uid=${notification['data']['file_uid']}`},
    download_error: (_notification, base_url) => {return `${base_url}/downloads`},
}

const NOTIFICATION_TYPE_TO_THUMBNAIL = {
    task_finished: () => null,
    download_complete: (notification) => notification['data']['file_thumbnail'],
    download_error: () => null
}

const NOTIFICATION_TYPE_TO_APPRISE_TYPE = {
    task_finished: 'success',
    download_complete: 'success',
    download_error: 'failure'
}

function getBodyLink(original_url, app_url) {
    return app_url ? `URL: ${app_url}` : `Original URL: ${original_url}`;
}

exports.sendNotification = async (notification) => {
    // info necessary if we are using 3rd party APIs
    const type = notification['type'];

    const data = {
        title: NOTIFICATION_TYPE_TO_TITLE[type],
        body: NOTIFICATION_TYPE_TO_BODY[type](notification),
        type: type,
        url: NOTIFICATION_TYPE_TO_URL[type](notification, utils.getBaseURL()),
        thumbnail: NOTIFICATION_TYPE_TO_THUMBNAIL[type](notification)
    }

    if (config_api.getConfigItem('ytdl_use_ntfy_API') && config_api.getConfigItem('ytdl_ntfy_topic_url')) {
        sendNtfyNotification(data);
    }
    if (config_api.getConfigItem('ytdl_use_gotify_API') && config_api.getConfigItem('ytdl_gotify_server_url') && config_api.getConfigItem('ytdl_gotify_app_token')) {
        await sendGotifyNotification(data);
    }
    if (config_api.getConfigItem('ytdl_use_telegram_API') && config_api.getConfigItem('ytdl_telegram_bot_token') && config_api.getConfigItem('ytdl_telegram_chat_id')) {
        exports.sendTelegramNotification(data);
    }
    if (config_api.getConfigItem('ytdl_webhook_url')) {
        const webhook_data = applyCustomWebhookTemplate(notification, data);
        sendGenericNotification(webhook_data);
    }
    if (config_api.getConfigItem('ytdl_discord_webhook_url')) {
        settleSend('Discord', sendDiscordNotification(data));
    }
    if (config_api.getConfigItem('ytdl_slack_webhook_url')) {
        sendSlackNotification(data);
    }

    await db_api.insertRecordIntoTable('notifications', notification);
    return notification;
}

exports.sendTaskNotification = async (task_obj, confirmed) => {
    if (!notificationEnabled('task_finished')) return;
    // workaround for tasks which are user_uid agnostic
    const user_uid = config_api.getConfigItem('ytdl_multi_user_mode') ? 'admin' : null;
    await db_api.removeAllRecords('notifications', {"data.task_key": task_obj.key});
    const data = {task_key: task_obj.key, task_title: task_obj.title, confirmed: confirmed};
    const notification = exports.createNotification('task_finished', ['view_tasks'], data, user_uid);
    return await exports.sendNotification(notification);
}

exports.sendDownloadNotification = async (file, user_uid) => {
    if (!notificationEnabled('download_complete')) return;
    const data = {file_uid: file.uid, file_title: file.title, file_thumbnail: file.thumbnailURL, original_url: file.url};
    const notification = exports.createNotification('download_complete', ['play'], data, user_uid);
    return await exports.sendNotification(notification);
}

exports.sendDownloadErrorNotification = async (download, user_uid, error_message, error_type = null) => {
    if (!notificationEnabled('download_error')) return;
    const data = {download_uid: download.uid, download_url: download.url, download_error_message: error_message, download_error_type: error_type};
    const notification = exports.createNotification('download_error', ['view_download_error', 'retry_download'], data, user_uid);
    return await exports.sendNotification(notification);
}

exports.createNotification = (type, actions, data, user_uid) => {
    const notification = {
        type: type,
        actions: actions,
        data: data,
        user_uid: user_uid,
        uid: uuid(),
        read: false,
        timestamp: Date.now()/1000
    }
    return notification;
}

function notificationEnabled(type) {
    return config_api.getConfigItem('ytdl_enable_notifications') && (config_api.getConfigItem('ytdl_enable_all_notifications') || config_api.getConfigItem('ytdl_allowed_notification_types').includes(type));
}

function getTemplateValueByPath(context, path) {
    if (!path) return '';

    const segments = path.split('.').map(segment => segment.trim()).filter(segment => segment.length > 0);
    if (segments.length === 0) return '';

    let value = context;
    for (const segment of segments) {
        if (value === undefined || value === null || typeof value !== 'object' || !(segment in value)) return '';
        value = value[segment];
    }

    if (value === undefined || value === null) return '';
    if (typeof value === 'object') return JSON.stringify(value);
    return `${value}`;
}

function renderWebhookTemplate(template, context) {
    if (typeof template !== 'string') return '';
    return template.replace(/{{\s*([^{}]+?)\s*}}/g, (_match, path) => getTemplateValueByPath(context, path));
}

function buildWebhookTemplateContext(notification, payload) {
    const type = notification['type'];
    const public_url = NOTIFICATION_TYPE_TO_URL[type](notification, utils.getBaseURLWithoutPort());
    const notification_data = notification['data'] ? notification['data'] : {};
    const video_original_url = notification_data['original_url'] ? notification_data['original_url'] : (notification_data['download_url'] ? notification_data['download_url'] : '');
    const context = Object.assign({}, notification_data);
    context['data'] = notification_data;
    context['event_name'] = payload['title'] ? payload['title'] : '';
    context['event_type'] = type ? type : '';
    context['event_body'] = NOTIFICATION_TYPE_TO_BODY[type](notification, public_url) || '';
    context['event_body_with_port'] = NOTIFICATION_TYPE_TO_BODY[type](notification, payload['url']) || '';
    context['event_body_original'] = payload['body'] ? payload['body'] : '';
    context['notification_url'] = payload['url'] ? payload['url'] : '';
    context['notification_thumbnail'] = payload['thumbnail'] ? payload['thumbnail'] : '';
    context['notification_uid'] = notification['uid'] ? notification['uid'] : '';
    context['timestamp'] = notification['timestamp'] ? notification['timestamp'] : '';
    context['video_name'] = notification_data['file_title'] ? notification_data['file_title'] : '';
    context['video_original_url'] = video_original_url;
    context['video_url'] = video_original_url;
    context['task_name'] = notification_data['task_title'] ? notification_data['task_title'] : '';
    context['error_message'] = notification_data['download_error_message'] ? notification_data['download_error_message'] : '';
    context['error_type'] = notification_data['download_error_type'] ? notification_data['download_error_type'] : '';
    return context;
}

function applyCustomWebhookTemplate(notification, payload) {
    const custom_enabled = config_api.getConfigItem('ytdl_use_custom_webhook_template');
    if (!custom_enabled) return payload;

    const title_template = config_api.getConfigItem('ytdl_custom_webhook_title_template');
    const body_template = config_api.getConfigItem('ytdl_custom_webhook_body_template');
    const context = buildWebhookTemplateContext(notification, payload);

    return Object.assign({}, payload, {
        title: renderWebhookTemplate(title_template, context),
        body: renderWebhookTemplate(body_template, context)
    });
}

/*************************************************
 * Notifications go out to the services without
 * waiting on them, so each send settles its own
 * failure. A rejection left unhandled ends the
 * process: an ntfy server that could not be reached
 * took the whole backend down with the first
 * notification it should have received, and a
 * deleted Discord webhook did the same.
 ************************************************/
function settleSend(service, sending) {
    return Promise.resolve(sending)
        .then(response => {
            if (response && response.ok === false) logger.warn(`The ${service} notification was refused: HTTP ${response.status}`);
        })
        .catch(err => {
            const cause = err && err.cause && err.cause.message ? ` (${err.cause.message})` : '';
            logger.warn(`Failed to send the ${service} notification: ${err && err.message ? err.message : err}${cause}`);
        });
}

// ntfy

function sendNtfyNotification({body, title, type, url, thumbnail}) {
    logger.verbose('Sending notification to ntfy');
    const headers = {
        'Title': title,
        'Tags': type,
        'Click': url
    };
    // Only when there is one: fetch sends a null header as the text "null", which is not
    // an attachment URL, on every event that has no thumbnail.
    if (thumbnail) headers['Attach'] = thumbnail;
    settleSend('ntfy', fetch(config_api.getConfigItem('ytdl_ntfy_topic_url'), {
        method: 'POST',
        body: body,
        headers: headers
    }));
}

// Gotify

async function sendGotifyNotification({body, title, url, thumbnail}) {
    logger.verbose('Sending notification to gotify');
    try {
        // Preserve reverse-proxy base paths whether or not the configured URL ends in '/'.
        const server = config_api.getConfigItem('ytdl_gotify_server_url').replace(/\/+$/, '');
        await axios.post(`${server}/message`, {
            title,
            message: body,
            priority: 5,
            extras: {
                "client::notification": {
                    click: { url },
                    bigImageUrl: thumbnail
                }
            }
        }, {
            headers: {'X-Gotify-Key': config_api.getConfigItem('ytdl_gotify_app_token')},
            timeout: 15000
        });
    } catch (err) {
        // Axios errors include the request headers; do not log the application token.
        logger.warn(`Failed to send Gotify notification: ${err.response?.status || err.code || 'request failed'}`);
    }
}

// Telegram

/*************************************************
 * Telegram will send a secret of our choosing back
 * on every webhook delivery, in the
 * X-Telegram-Bot-Api-Secret-Token header. Without
 * one the endpoint has no way to tell Telegram from
 * anybody else who knows the URL, so one is
 * generated the first time the bot is set up and
 * kept in the config afterwards.
 ************************************************/
exports.ensureTelegramWebhookSecret = () => {
    const existing_secret = config_api.getConfigItem('ytdl_telegram_webhook_secret');
    if (typeof existing_secret === 'string' && existing_secret.trim()) return existing_secret.trim();

    // Telegram restricts the secret to 1-256 characters of A-Z, a-z, 0-9, _ and -.
    const generated_secret = uuid().replace(/-/g, '');
    config_api.setConfigItem('ytdl_telegram_webhook_secret', generated_secret);
    logger.info('Generated a Telegram webhook secret so incoming requests can be verified.');
    return generated_secret;
}

async function setupTelegramBot() {
    const use_telegram_api = config_api.getConfigItem('ytdl_use_telegram_API');
    const bot_token = config_api.getConfigItem('ytdl_telegram_bot_token');
    if (!use_telegram_api || !bot_token) {
        telegram_bot = null;
        return;
    }
    
    telegram_bot = createTelegramBot(bot_token);
    const webhook_proxy = config_api.getConfigItem('ytdl_telegram_webhook_proxy');
    const webhook_url = webhook_proxy ? webhook_proxy : `${utils.getBaseURL()}/api/telegramRequest`;
    await telegram_bot.setWebHook(webhook_url, exports.ensureTelegramWebhookSecret());
}

exports.sendTelegramNotification = async ({body, title, url, thumbnail}) => {
    if (!telegram_bot){
        logger.error('Telegram bot not found!');
        return;
    }

    const chat_id = config_api.getConfigItem('ytdl_telegram_chat_id');
    if (!chat_id){
        logger.error('Telegram chat ID required!');
        return;
    }
    
    logger.verbose('Sending notification to Telegram');
    if (thumbnail) await telegram_bot.sendPhoto(chat_id, thumbnail);
    await telegram_bot.sendMessage(chat_id, `<b>${title}</b>\n\n${body}\n<a href="${url}">${url}</a>`, {parse_mode: 'HTML'});
}

function createTelegramBot(bot_token) {
    const base_url = `https://api.telegram.org/bot${bot_token}`;

    async function callTelegram(method, data) {
        try {
            const response = await axios.post(`${base_url}/${method}`, data, { timeout: 15000 });
            return response.data;
        } catch (err) {
            const description = err?.response?.data?.description;
            logger.error(`Telegram API ${method} failed${description ? `: ${description}` : ''}`);
            if (!description && err) {
                logger.error(err);
            }
            return null;
        }
    }

    return {
        setWebHook(url, secret_token) {
            return callTelegram('setWebhook', secret_token ? { url, secret_token } : { url });
        },
        sendPhoto(chat_id, photo) {
            return callTelegram('sendPhoto', { chat_id, photo });
        },
        sendMessage(chat_id, text, extra = {}) {
            return callTelegram('sendMessage', Object.assign({ chat_id, text }, extra));
        }
    };
}

/*************************************************
 * Below everything it uses, on purpose. Started from
 * the top of this section, the setup ran before
 * ensureTelegramWebhookSecret was assigned, and the
 * rejection stopped any server that already had
 * Telegram switched on from starting at all. A
 * failure is logged rather than left unhandled,
 * which would end the process the same way.
 ************************************************/
function startTelegramBot() {
    setupTelegramBot().catch(err => logger.error(`Failed to set up the Telegram bot: ${err.message}`));
}

startTelegramBot();
config_api.config_updated.subscribe(change => {
    const use_telegram_api = config_api.getConfigItem('ytdl_use_telegram_API');
    const bot_token = config_api.getConfigItem('ytdl_telegram_bot_token');
    if (!use_telegram_api || !bot_token) return;
    if (!change) return;
    if (change['key'] === 'ytdl_use_telegram_API' || change['key'] === 'ytdl_telegram_bot_token' || change['key'] === 'ytdl_telegram_webhook_proxy') {
        logger.debug('Telegram bot setting up');
        startTelegramBot();
    }
});

// Discord

async function sendDiscordNotification({body, title, type, url, thumbnail}) {
    const discord_webhook_url = config_api.getConfigItem('ytdl_discord_webhook_url');
    const url_split = discord_webhook_url.split('webhooks/');
    const [webhook_id, webhook_token] = url_split[1].split('/');
    const rest = new REST({ version: '10' });
    const api = new API(rest);
    const embed = new EmbedBuilder()
        .setTitle(title)
        .setColor(0x00FFFF)
        .setURL(url)
        .setDescription(`ID: ${type}`);
    if (thumbnail) embed.setThumbnail(thumbnail);
    if (type === 'download_error') embed.setColor(0xFC2003);

    const result = await api.webhooks.execute(webhook_id, webhook_token, {
        content: body,
        username: 'ytdl-material',
        avatar_url: utils.getPublicAssetURL('assets/images/logo_128px.png'),
        embeds: [embed],
    });
    return result;
}

// Slack

function sendSlackNotification({body, title, type, url, thumbnail}) {
    const slack_webhook_url = config_api.getConfigItem('ytdl_slack_webhook_url');
    logger.verbose(`Sending slack notification to ${slack_webhook_url}`);
    const data = {
        blocks: [
            {
                type: "section",
                text: {
                    type: "mrkdwn",
                    text: `*${title}*`
                }
            },
            {
                type: "section",
                text: {
                    type: "plain_text",
                    text: body
                }
            }
        ]
    }

    // add thumbnail if exists
    if (thumbnail) {
        data['blocks'].push({
            type: "image",
            image_url: thumbnail,
            alt_text: "notification_thumbnail"
        });
    }

    data['blocks'].push(
        {
            type: "section",
            text: {
                type: "mrkdwn",
                text: `<${url}|${url}>`
            }
        },
        {
            type: "context",
            elements: [
                {
                    type: "mrkdwn",
                    text: `*ID:* ${type}`
                }
            ]
        }
    );

    settleSend('Slack', fetch(slack_webhook_url, {
        method: 'POST',
        headers: {
            "Content-Type": "application/json"
        },
        body: JSON.stringify(data),
    }));
}

// Generic

function parseWebhookURL(webhook_url) {
    if (typeof webhook_url !== 'string') return null;
    const trimmed_url = webhook_url.trim();
    if (!trimmed_url) return null;

    let request_url = trimmed_url;
    let explicit_apprise = false;

    const apprises_match = trimmed_url.match(/^apprises:\/\/(.+)$/i);
    const apprise_match = trimmed_url.match(/^apprise:\/\/(.+)$/i);
    if (apprises_match) {
        request_url = `https://${apprises_match[1]}`;
        explicit_apprise = true;
    } else if (apprise_match) {
        request_url = `http://${apprise_match[1]}`;
        explicit_apprise = true;
    }

    try {
        const parsed_url = new URL(request_url);
        if (explicit_apprise) normalizeExplicitAppriseURL(parsed_url);
        return {
            request_url: parsed_url.toString(),
            parsed_url: parsed_url,
            explicit_apprise: explicit_apprise
        };
    } catch {
        return null;
    }
}

function normalizeExplicitAppriseURL(parsed_url) {
    const key_pattern = /^[\w-]{1,128}$/;
    const segments = (parsed_url.pathname || '').split('/').filter(segment => !!segment);
    const query_key = parsed_url.searchParams.get('key');
    const key_from_query = query_key && key_pattern.test(query_key) ? query_key : null;

    // Apprise URL semantics:
    //   apprise(s)://host/<token>           -> https://host/notify/<token>
    //   apprise(s)://host/<path>/<token>    -> https://host/<path>/notify/<token>
    if (segments.length > 0 && !key_from_query) {
        const token = segments[segments.length - 1];
        const fullpath = segments.slice(0, -1);
        parsed_url.pathname = `/${[...fullpath, 'notify', token].join('/')}`;
        return;
    }

    // Convenience for existing URL style:
    //   apprise(s)://host/apprise?key=<token> -> /notify/<token>
    if (key_from_query) {
        parsed_url.pathname = `/notify/${key_from_query}`;
        parsed_url.searchParams.delete('key');
    }
}

function mapNotificationTypeToAppriseType(type) {
    return NOTIFICATION_TYPE_TO_APPRISE_TYPE[type] ? NOTIFICATION_TYPE_TO_APPRISE_TYPE[type] : 'info';
}

function isLikelyAppriseWebhookURL(webhook_info) {
    if (!webhook_info || !webhook_info['parsed_url']) return false;
    if (webhook_info['explicit_apprise']) return true;

    const path = webhook_info['parsed_url'].pathname.toLowerCase();
    const host = webhook_info['parsed_url'].hostname.toLowerCase();

    // Apprise commonly exposes /notify[/<key>], while reverse proxies often include /apprise.
    return /(^|\/)notify(\/[\w-]{1,128})?\/?$/.test(path) || /(^|\/)apprise(\/|$)/.test(path) || host.includes('apprise');
}

function getWebhookPayload(webhook_info, data) {
    if (!isLikelyAppriseWebhookURL(webhook_info)) return data;

    const payload = {
        title: data['title'],
        body: data['body'],
        type: mapNotificationTypeToAppriseType(data['type']),
        event_type: data['type'],
        url: data['url'],
        thumbnail: data['thumbnail'],
        // Declare the body's input format so Apprise does not fall back to its server
        // default. Custom templates may use Markdown; default bodies stay literal text.
        format: config_api.getConfigItem('ytdl_use_custom_webhook_template') ? 'markdown' : 'text'
    };

    const apprise_tag = webhook_info['parsed_url'].searchParams.get('tag') || webhook_info['parsed_url'].searchParams.get('tags');
    if (apprise_tag) payload['tag'] = apprise_tag;

    return payload;
}

function sendGenericNotification(data) {
    const webhook_url = config_api.getConfigItem('ytdl_webhook_url');
    const webhook_info = parseWebhookURL(webhook_url);
    const request_url = webhook_info ? webhook_info['request_url'] : webhook_url;
    logger.verbose(`Sending generic notification to ${request_url}`);
    const payload = getWebhookPayload(webhook_info, data);
    settleSend('webhook', fetch(request_url, {
        method: 'POST',
        headers: {
            "Content-Type": "application/json"
        },
        body: JSON.stringify(payload),
    }));
}
