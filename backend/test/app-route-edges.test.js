const assert = require('assert');
const path = require('path');
const { createRouteHarness } = require('./helpers/app-routes');
const plain = value => JSON.parse(JSON.stringify(value));

// Route answers that only a failure, a missing record or an unusual caller reaches. Each handler
// is called directly with the collaborators it would fail on replaced.
describe('Server route edges', function() {
    let harness;
    afterEach(function() { if (harness) harness.close(); harness = null; });
    const logged = level => harness.messages.filter(([message_level]) => message_level === level).map(([, message]) => String(message));

    it('refuses to build arguments with custom ones for someone who has not signed in', async function() {
        harness = createRouteHarness({ config: { ytdl_multi_user_mode: true } });
        const { res } = await harness.request('post', '/api/generateArgs', { body: { url: 'https://example.com/clip', customArgs: '--embed-subs' } });
        assert.deepStrictEqual([res.statusCode, plain(res.body)], [401, { success: false, error: 'Authentication required' }]);
    });

    describe('counting a view from a share link', function() {
        let counted;
        beforeEach(function() {
            counted = [];
            harness = createRouteHarness({ config: { ytdl_multi_user_mode: true }, dependencies: {
                './files': {
                    getPlaylist: async (id, owner, shared) => id === 'mix' && owner === 'alice' && shared ? { uids: ['clip'] } : null,
                    getVideo: async (uid, owner) => ({ uid, user_uid: owner, local_view_count: 2 })
                },
                './db': { initialize() {}, setVideoProperty: async (uid, change, owner) => { counted.push([uid, change, owner]); return true; } }
            }});
        });
        const view = body => harness.request('post', '/api/incrementViewCount', { body: { file_uid: 'clip', ...body } });

        it('asks who shared it', async function() {
            assert.strictEqual((await view({})).res.statusCode, 401);
        });

        it('counts a file the shared playlist holds, and nothing it does not', async function() {
            assert.strictEqual((await view({ uuid: 'alice', playlist_id: 'mix' })).res.statusCode, 200);
            assert.strictEqual((await view({ uuid: 'alice', playlist_id: 'other' })).res.statusCode, 401);
            assert.deepStrictEqual(plain(counted), [['clip', { local_view_count: 3 }, 'alice']]);
        });
    });

    it('takes settings saved under the config\'s old top-level name', async function() {
        const saved = [];
        const config = require('../config');
        const values = { ytdl_multi_user_mode: false, ytdl_reverse_proxy_whitelist: '' };
        harness = createRouteHarness({ dependencies: {
            './config.js': { ...config, initialize() {}, configExistsCheck() {}, getConfigItem: key => values[key],
                getConfigFile: () => ({ YtdlMaterial: { Users: {} } }),
                setConfigFile: file => { saved.push(plain(file)); return true; } }
        }});
        const legacy_root = ['Youtube', 'DLMaterial'].join('');

        const { res } = await harness.request('post', '/api/setConfig', { body: { new_config_file: { [legacy_root]: { Host: { url: 'https://example.com' } } } } });

        assert.deepStrictEqual(plain(res.body), { success: true });
        assert.deepStrictEqual(saved, [{ YtdlMaterial: { Host: { url: 'https://example.com' } } }]);
    });

    it('answers a server error when a subscription file cannot be deleted', async function() {
        harness = createRouteHarness({ dependencies: { './files': {
            getVideo: async uid => ({ uid, sub_id: 'sub' }), deleteFile: async () => false
        } } });
        const { res } = await harness.request('post', '/api/deleteSubscriptionFile', { body: { file_uid: 'clip' } });
        assert.strictEqual(res.statusCode, 500);
    });

    it('adds nothing to a playlist it cannot find', async function() {
        const updated = [];
        harness = createRouteHarness({ dependencies: { './files': {
            getPlaylist: async () => null, updatePlaylist: async playlist => { updated.push(playlist); return true; }
        } } });
        const { res } = await harness.request('post', '/api/addFileToPlaylist', { body: { playlist_id: 'gone', file_uid: 'clip' }, user: { uid: 'alice' } });
        assert.deepStrictEqual(plain(res.body), { success: false });
        assert.deepStrictEqual(updated, []);
    });

    it('refuses to send a file whose path is not a regular file in its owner\'s media folder', async function() {
        harness = createRouteHarness({ dependencies: {
            './files': { getVideo: async uid => ({ uid, path: '/etc/passwd', user_uid: null }) },
            './utils': { isServableMediaFile: () => false }
        }});
        const { res } = await harness.request('post', '/api/downloadFileFromServer', { body: { uid: 'clip' } });
        assert.strictEqual(res.statusCode, 404);
        assert.deepStrictEqual(logged('error'), ['Refusing to send clip: its path is not a regular file inside its owner\'s media folder.']);
    });

    it('answers a bad request for an archive that cannot be made', async function() {
        harness = createRouteHarness({ dependencies: { './archive': { generateArchive: async () => null } } });
        const { res } = await harness.request('post', '/api/downloadArchive', { body: { type: 'video' } });
        assert.strictEqual(res.statusCode, 400);
    });

    describe('streaming', function() {
        let servable;
        let exists;
        let sent;
        beforeEach(function() {
            servable = true;
            exists = true;
            sent = [];
            harness = createRouteHarness({ dependencies: {
                'fs-extra': { existsSync: file => String(file).startsWith('/media/') && exists },
                './files': { getVideo: async uid => ({ uid, path: '/media/clip.mp4', user_uid: null }) },
                './utils': { isServableMediaFile: () => servable, sendMediaFile: (req, res, file_path, mimetype, uid) => sent.push([file_path, mimetype, uid]) }
            }});
        });
        const stream = fields => harness.request('get', '/api/stream', { query: { uid: 'clip' }, headers: { range: 'bytes=0-4' }, ...fields });

        it('refuses a file whose path is not a regular file in its owner\'s media folder', async function() {
            servable = false;
            const { res } = await stream();
            assert.deepStrictEqual([res.statusCode, res.body], [404, 'Media file not found']);
            assert.deepStrictEqual(logged('error'), ['Refusing to stream clip: its path is not a regular file inside its owner\'s media folder.']);
            assert.deepStrictEqual(sent, []);
        });

        it('says when the file is gone from the disk', async function() {
            exists = false;
            const { res } = await stream();
            assert.deepStrictEqual([res.statusCode, res.body], [404, 'Media file not found']);
            assert.deepStrictEqual(logged('error'), ['File /media/clip.mp4 could not be found! UID: clip, ID: undefined']);
        });

        it('sends the file as what its name says it is', async function() {
            await stream();
            assert.deepStrictEqual(sent, [['/media/clip.mp4', 'video/mp4', 'clip']]);
        });
    });

    it('lists a download saved without an id by what it holds', async function() {
        const records = [[{ title: 'File', container: { uid: 'clip', title: 'Clip' } }], [{ title: 'Playlist', container: { id: 'mix', uids: ['a'] } }],
            [{ title: 'Odd', container: { name: 'neither' } }]];
        harness = createRouteHarness({ dependencies: { './db': { initialize() {}, getRecords: async () => records.shift() } } });

        const containers = [];
        for (let i = 0; i < 3; i++) {
            const { res } = await harness.request('post', '/api/download', { body: { download_uid: 'legacy' } });
            containers.push(plain(res.body.download.container));
            assert.strictEqual(res.body.download.error, null);
        }

        assert.deepStrictEqual(containers, [{ uid: 'clip' }, { id: 'mix', uids: [] }, null]);
    });

    describe('tasks', function() {
        it('lists a task this version no longer has as it was saved', async function() {
            harness = createRouteHarness({ dependencies: { './db': { initialize() {},
                getRecords: async () => [{ key: 'retired_task', next_invocation: 123, schedule: null }] } } });
            const { res } = await harness.request('post', '/api/getTasks');
            assert.deepStrictEqual(plain(res.body), { tasks: [{ key: 'retired_task', schedule: null }] });
            assert(harness.messages.some(([level, message]) => level === 'verbose' && message === 'Task retired_task does not exist!'));
        });

        it('answers at once for a task that runs in the background, and logs it if it fails', async function() {
            let fail;
            const failed = new Promise(resolve => { fail = resolve; });
            harness = createRouteHarness({ dependencies: {
                './db': { initialize() {}, getRecord: async (table, filter) => ({ key: filter.key }) },
                './tasks': {
                    getTaskDefinition: task_key => task_key === 'long_task' ? { runInBackground: true } : null,
                    executeRun: () => failed.then(() => { throw new Error('ran out of disk'); })
                }
            }});

            const { res } = await harness.request('post', '/api/runTask', { body: { task_key: 'long_task' } });
            assert.deepStrictEqual(plain(res.body), { success: true });

            fail();
            await new Promise(resolve => setImmediate(resolve));
            assert.deepStrictEqual(logged('error'), ['Task \'long_task\' failed: ran out of disk']);
        });
    });

    describe('a synced playlist\'s task', function() {
        let asked;
        beforeEach(function() {
            asked = [];
            harness = createRouteHarness({ dependencies: {
                './db': { initialize() {}, updateRecord: async (...args) => { asked.push(['record', ...args]); return true; } },
                './tasks': {
                    isSyncTask: task_key => task_key.startsWith('spotify_playlist_'),
                    updateSyncTaskOptions: async (...args) => { asked.push(['sync', ...args]); return args[1].type === 'audio'; },
                    removeSyncTask: async task_key => { asked.push(['removed', task_key]); return true; }
                }
            }});
        });

        it('has its options checked by the sync, unlike any other task\'s', async function() {
            const update = async (task_key, new_options) =>
                plain((await harness.request('post', '/api/updateTaskOptions', { body: { task_key, new_options } })).res.body);

            assert.deepStrictEqual(await update('spotify_playlist_sync-1', { type: 'audio' }), { success: true });
            assert.deepStrictEqual(await update('spotify_playlist_sync-1', { type: 'flac' }), { success: false });
            assert.deepStrictEqual(await update('backup_local_db', { auto_confirm: true }), { success: true });

            assert.deepStrictEqual(plain(asked), [
                ['sync', 'spotify_playlist_sync-1', { type: 'audio' }],
                ['sync', 'spotify_playlist_sync-1', { type: 'flac' }],
                ['record', 'tasks', { key: 'backup_local_db' }, { options: { auto_confirm: true } }]
            ]);
        });

        it('is removed through its source\'s own route', async function() {
            const { res } = await harness.request('post', '/api/removeSpotifySync', { body: { task_key: 'spotify_playlist_sync-1' } });
            assert.deepStrictEqual(plain(res.body), { success: true });
            assert.deepStrictEqual(asked, [['removed', 'spotify_playlist_sync-1']]);
        });
    });

    describe('starting a stream of a link', function() {
        const { StreamError } = require('../remote-stream');
        let started;
        let failure;
        beforeEach(function() {
            started = [];
            failure = null;
            harness = createRouteHarness({ dependencies: { './remote-stream': { StreamError, serve() {},
                create: async (...args) => { started.push(args); if (failure) throw failure; return { id: 'stream-1' }; } } } });
        });
        const start = async (body, user = null) => {
            const { res } = await harness.request('post', '/api/createStream', { body, user });
            return [res.statusCode, plain(res.body)];
        };

        it('answers with the stream, as video unless audio is asked for', async function() {
            const url = 'https://example.test/clip';
            assert.deepStrictEqual(await start({ url, maxHeight: 720 }, { uid: 'alice' }), [200, { stream: { id: 'stream-1' } }]);
            assert.deepStrictEqual(await start({ url, type: 'audio' }), [200, { stream: { id: 'stream-1' } }]);
            assert.deepStrictEqual(plain(started), [[url, { type: 'video', max_height: 720 }, 'alice'], [url, { type: 'audio' }, null]]);
        });

        it('passes on why a link cannot be streamed, and keeps any other failure to the log', async function() {
            failure = new StreamError('Nothing in this link can be streamed.', 422);
            assert.deepStrictEqual(await start({}), [422, { error: 'Nothing in this link can be streamed.' }]);
            assert.deepStrictEqual(logged('error'), []);

            failure = new Error('spawn yt-dlp ENOENT');
            assert.deepStrictEqual(await start({}), [500, { error: 'Could not start the stream.' }]);
            assert.deepStrictEqual(logged('error'), ['Could not start a stream: spawn yt-dlp ENOENT']);
        });
    });

    it('answers a server error when the cookies just uploaded are not where they were put', async function() {
        const moved = [];
        harness = createRouteHarness({ dependencies: { 'fs-extra': { existsSync: () => false,
            pathExists: async () => moved.length === 0, rename: async (from, to) => { moved.push([from, to]); } } } });
        const appdata = path.join(harness.root, 'appdata');

        const { res } = await harness.request('post', '/api/uploadCookies', { file: { path: path.join(appdata, 'upload') } });

        assert.strictEqual(res.statusCode, 500);
        assert.deepStrictEqual(moved, [[path.join(appdata, 'upload'), path.join(appdata, 'cookies.txt')]]);
    });

    it('refuses a password sign-in while single sign-on is on', async function() {
        let enabled = true;
        harness = createRouteHarness({ dependencies: {
            './authentication/oidc': { ...require('../authentication/oidc'), isEnabled: () => enabled },
            './authentication/header-auth': { ...require('../authentication/header-auth'), isEnabled: () => false }
        }});
        const sign_in = () => harness.request('post', '/api/auth/login', { step: 0 });

        const refused = await sign_in();
        assert.deepStrictEqual([refused.res.statusCode, refused.res.body, refused.passed_on], [403, 'Password login is disabled when OIDC is enabled.', 0]);

        enabled = false;
        const allowed = await sign_in();
        assert.deepStrictEqual([allowed.res.statusCode, allowed.passed_on], [200, 1]);
    });

    describe('logs', function() {
        it('says where it looked when there is no log file', async function() {
            harness = createRouteHarness({ dependencies: { 'fs-extra': { existsSync: () => false, pathExists: async () => false } } });
            const { res } = await harness.request('post', '/api/logs', { body: {} });
            assert.deepStrictEqual(plain(res.body), { logs: null, success: false });
            assert.deepStrictEqual(logged('error'), ['Failed to find logs file at the expected location: appdata/logs/combined.log']);
        });

        it('reports a failure to clear them', async function() {
            harness = createRouteHarness({ dependencies: { 'fs-extra': { existsSync: () => false,
                writeFile: async () => { throw new Error('read-only file system'); } } } });
            const { res } = await harness.request('post', '/api/clearAllLogs');
            assert.deepStrictEqual(plain(res.body), { success: false });
            assert.deepStrictEqual(logged('error'), ['Error: read-only file system']);
        });
    });

    it('changes no password while it cannot count the attempts', async function() {
        const auth_api = require('../authentication/auth');
        const asked = [];
        harness = createRouteHarness({ config: { ytdl_multi_user_mode: true }, dependencies: { './authentication/auth': { ...auth_api, initialize() {},
            verifyUserPassword: async () => { asked.push('verified'); return true; },
            changeUserPassword: async () => { asked.push('changed'); return true; } } } });
        harness.read('reauthenticationRateLimitStore').increment = async () => { throw new Error('Redis is not there'); };

        const { res } = await harness.request('post', '/api/auth/changePassword', { user: { uid: 'alice', role: 'user' },
            body: { new_password: 'secret', current_password: 'old secret' } });

        assert.deepStrictEqual([res.statusCode, plain(res.body)], [500, { success: false, error: 'Could not check the current password' }]);
        assert.deepStrictEqual(asked, []);
        assert.deepStrictEqual(logged('error'), ['Could not count the attempts to change the password of "alice": Redis is not there']);
    });

    it('asks for a sign-in before changing a password when accounts are on', async function() {
        harness = createRouteHarness({ config: { ytdl_multi_user_mode: true } });
        const { res } = await harness.request('post', '/api/auth/changePassword', { body: { new_password: 'secret' } });
        assert.deepStrictEqual([res.statusCode, plain(res.body)], [401, { success: false, error: 'Authentication required' }]);
    });
});
