const config_api = require('../config');

const auth_api = require('./auth');
const api_tokens_api = require('./api-tokens');
const adminKey = require('./admin-api-key');
const {AVAILABLE_PERMISSIONS} = require('../consts');
const db_api = require('../db');
const files_api = require('../files');
const shadow = require('./shadow');

/*************************************************
 * Establishes *who* is calling, for every API
 * route. It says nothing about what they may do --
 * that is what the guards in permissions.js are for
 * -- and the two have to be read together, because
 * a guard can only be as good as the identity it
 * was handed.
 *
 * Lives in its own module so it can be mounted on a
 * bare express app and exercised directly. It used
 * to be a closure inside app.js, which meant the
 * only way to test it was to boot the entire
 * application -- so nothing tested it, and a bug in
 * how it composed with the register route went
 * unnoticed through a round of review.
 ************************************************/

/*************************************************
 * The routes a share link may reach, matched
 * exactly. These used to be substring tests, so
 * '/api/getFile' also matched '/api/getFileFormats'
 * and '/api/getPlaylist' matched '/api/getPlaylists'
 * -- anybody holding one shared item could reach
 * handlers the share was never issued for.
 ************************************************/
const SHARED_LINK_PATHS = new Set([
    '/api/getFile',
    '/api/stream',
    '/api/streamSubtitle',
    '/api/trickplay',
    '/api/getPlaylist',
    '/api/downloadFileFromServer',
    // Saved comments of a shared file, read only.
    '/api/getComments'
]);

exports.SHARED_LINK_PATHS = SHARED_LINK_PATHS;

// Everything a request on those routes can name a record with.
const SHARE_FIELDS = ['uuid', 'uid', 'playlist_id', 'sub_id'];

/*************************************************
 * Where a request names a share: the query of a
 * GET, the body of anything else, which is where
 * each route's handler reads what it acts on.
 *
 * The check used to take whichever of the two named
 * an owner, so a share named in one opened whatever
 * the other asked for.
 ************************************************/
function getShareParams(req) {
    const params = req.method === 'GET' || req.method === 'HEAD' ? req.query : req.body;
    return params && params.uuid ? params : null;
}

/*************************************************
 * Ids, given as strings. The database reads an
 * object such as {"$ne": null} as an operator, which
 * matches records whose ids the caller does not
 * know, both here and in the handler.
 *
 * A share also has to name what it is for: a file,
 * or a playlist.
 ************************************************/
function namesShare(params) {
    const are_ids = SHARE_FIELDS.every(field => params[field] === undefined || params[field] === null || typeof params[field] === 'string');
    return are_ids && !!(params.uid || params.playlist_id);
}

/*************************************************
 * Paths that must answer a caller who has no token
 * at all: you cannot require a session from someone
 * who is trying to establish one.
 ************************************************/
function isPublicAuthPath(req_path) {
    return req_path.includes('/api/auth/register')
        || req_path.includes('/api/auth/oidc/login')
        || req_path.includes('/api/auth/oidc/callback')
        || req_path.includes('/api/auth/oidc/status');
}

exports.isPublicAuthPath = isPublicAuthPath;

/*************************************************
 * Resolves a token when one is offered, and never
 * refuses a caller who has none.
 *
 * For the routes that have to answer an anonymous
 * caller -- playback state for a share link -- while
 * still knowing who a logged-in one is. optionalJwt
 * cannot do this: it 401s a request with no token,
 * and a route with no jwt middleware at all sees
 * req.isAuthenticated() as false for everybody,
 * including users who are plainly logged in.
 ************************************************/
/*************************************************
 * Logs in the caller from an API token, if they
 * presented one.
 *
 * A token resolves to a user and nothing else, so
 * everything downstream -- the guards, the ownership
 * checks, the per-route permissions -- treats the
 * request exactly as it would a browser session for
 * that account. There is no separate policy for
 * machine clients to drift out of step.
 ************************************************/
function getPresentedApiToken(req) {
    const header = req.headers ? req.headers.authorization : null;
    if (typeof header !== 'string') return null;

    // RFC 6750 bearer credentials. Accept the scheme case-insensitively, but require one
    // token and nothing else so malformed or combined Authorization values are refused.
    const match = /^Bearer +(\S+)$/i.exec(header);
    return match ? match[1] : null;
}

exports.getPresentedApiToken = getPresentedApiToken;

function hasAdminKey(req) {
    return adminKey.matches(getPresentedApiToken(req));
}
exports.hasAdminKey = hasAdminKey;

// Set the owner for account-scoped handlers without changing any account's role or permissions.
async function logInWithAdminKey(req, res, next) {
    const owner = req.query.library;
    if (owner !== undefined && (!auth_api.uidIsPathSafe(owner) || !await db_api.getRecord('users', {uid: owner}))) {
        return res.status(400).send({success: false, error: 'Select an existing account for the library.'});
    }
    req.authenticated_with_admin_key = true;
    req.effective_permissions = AVAILABLE_PERMISSIONS;
    return req.logIn({uid: owner ?? 'admin', role: 'admin'}, {session: false}, next);
}

function allowedApiTokenTypes(req) {
    // Match the feed route as Express does, including links the dialog previously
    // generated with a trailing slash. Prefixes and child paths are not feed routes.
    return /^\/api\/rss\/?$/i.test(req.path)
        ? [api_tokens_api.TOKEN_TYPES.API, api_tokens_api.TOKEN_TYPES.RSS]
        : [api_tokens_api.TOKEN_TYPES.API];
}

async function logInWithApiToken(req) {
    const token = getPresentedApiToken(req);
    if (!token) return false;

    const user = await api_tokens_api.resolveToken(token, allowedApiTokenTypes(req));
    if (!user) return false;

    await new Promise((resolve, reject) => req.logIn(user, {session: false}, err => err ? reject(err) : resolve()));
    req.authenticated_with_api_token = true;
    return true;
}

exports.logInWithApiToken = logInWithApiToken;

// A profile token must not be able to mint a replacement or a server key.
exports.requireSessionOrAdminKey = function (req, res, next) {
    if (config_api.getConfigItem('ytdl_multi_user_mode') && req.authenticated_with_api_token) {
        res.sendStatus(403);
        return;
    }
    next();
};

const resolveJwtIfPresent = async function (req, res, next) {
    if (getPresentedApiToken(req)) {
        await logInWithApiToken(req);
        return next();
    }

    if (!req.query || !req.query.jwt) return next();

    return auth_api.passport.authenticate('jwt', {session: false}, (err, user) => {
        if (err || !user) return next();
        return req.logIn(user, {session: false}, () => next());
    })(req, res, next);
}

const optionalJwt = async function (req, res, next) {
    const share = SHARED_LINK_PATHS.has(req.path) ? getShareParams(req) : null;
    if (share) {
        // check if shared video
        const {uuid, uid, playlist_id} = share;
        let authorized;
        if (!namesShare(share)) {
            authorized = false;
        } else if (!playlist_id) {
            authorized = !!await auth_api.getUserVideo(uuid, uid, true);
        } else {
            const playlist = await files_api.getPlaylist(playlist_id, uuid, true);
            /*************************************************
             * A shared playlist authorizes the files that are
             * in it, not everything its owner happens to own.
             *
             * Only the playlist was being checked, so a share
             * link plus any file uid belonging to the same
             * user streamed that user's private media.
             *
             * A request with no uid is asking for the playlist
             * itself, which is what the share is for.
             ************************************************/
            const playlist_uids = playlist && Array.isArray(playlist['uids']) ? playlist['uids'] : [];
            authorized = !!playlist && (!uid || playlist_uids.includes(uid));
        }

        if (authorized) {
            req.can_watch = true;
            return next();
        } else {
            res.sendStatus(401);
            return;
        }
    } else if (!isPublicAuthPath(req.path)) {
        // An API token is accepted anywhere a jwt is. It resolves to the same user record
        // the jwt would, so nothing downstream has to know which one was presented.
        if (getPresentedApiToken(req)) {
            if (await logInWithApiToken(req)) return next();
            res.sendStatus(401);
            return;
        }
        if (!req.query.jwt) {
            res.sendStatus(401);
            return;
        }
        return auth_api.passport.authenticate('jwt', { session: false })(req, res, next);
    } else if (getPresentedApiToken(req)) {
        await logInWithApiToken(req);
        return next();
    } else if (req.query.jwt) {
        // A public auth path still has to be able to tell who is calling when a token is
        // offered. Registration is the case that matters: it is open to strangers, but it
        // is also how an administrator adds an account from the settings page, and that is
        // the same endpoint with a JWT attached. A bad or expired token is not fatal here
        // -- the caller simply stays anonymous and gets the stranger's treatment.
        return auth_api.passport.authenticate('jwt', {session: false}, (err, user) => {
            if (err || !user) return next();
            return req.logIn(user, {session: false}, () => next());
        })(req, res, next);
    }
    return next();
};

// Resolve assignments on every request, for both JWTs and API tokens, so a permission
// change or unshadow takes effect without waiting for credentials to expire.
function withRequestIdentity(authenticate) {
    return (req, res, next) => {
        if (!config_api.getConfigItem('ytdl_multi_user_mode')) return next();
        if (hasAdminKey(req)) return logInWithAdminKey(req, res, next);
        return authenticate(req, res, err => {
            if (err) return next(err);
            return shadow.apply(req, res, next).catch(next);
        });
    };
}
exports.optionalJwt = withRequestIdentity(optionalJwt);
exports.resolveJwtIfPresent = withRequestIdentity(resolveJwtIfPresent);
