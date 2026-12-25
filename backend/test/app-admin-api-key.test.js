const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('fs-extra');
const {startApp, addSampleMedia} = require('./helpers/app-process');

describe('Server admin API key', function() {
    this.timeout(30000);
    const endpoint = '/api/adminAPIKey';
    const recordPath = root => path.join(root, 'appdata', 'users.json');
    const bearer = token => ({Authorization: 'Bearer ' + token});
    let app;

    afterEach(async function() {
        if (app) await app.stop();
        app = null;
    });

    it('generates once, persists only a verifier and revokes the selected generation', async function() {
        app = await startApp({env: {ytdl_admin_api_key: ''}});
        assert.deepEqual((await app.api.get(endpoint).expect(200)).body, {source: 'unset'});
        const results = await Promise.all([app.api.post(endpoint), app.api.post(endpoint)]);
        assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
        const created = results.find(result => result.status === 201);
        const {token, id} = created.body;
        assert.equal(created.headers['cache-control'], 'no-store');
        assert.match(token, /^ytdl_admin_[A-Za-z0-9_-]{43}$/);
        const stored = await fs.readJSON(recordPath(app.root));
        const hash = crypto.createHash('sha256').update(token).digest('hex');
        assert.deepEqual(stored.admin_api_key, {id, hash});
        assert(!JSON.stringify(stored).includes(token));

        // Start a multi-user server with the saved credential and no admin account.
        await app.stop();
        app = await startApp({env: {ytdl_multi_user_mode: 'true', ytdl_admin_api_key: ''},
            prepare: ({root}) => fs.writeJSON(recordPath(root), stored)});
        await app.api.get(endpoint).expect(401);
        await app.api.get(endpoint).set(bearer(hash)).expect(401);
        await app.api.get(endpoint).query({apiKey: token}).expect(401);
        const key = bearer(token);
        assert.deepEqual((await app.api.get(endpoint).set(key).expect(200)).body, {source: 'generated', id});
        const config = await app.api.get('/api/config').set(key).expect(200);
        assert(config.body.server_runtime);
        assert(!config.text.includes(hash) && !config.text.includes(token));
        await app.api.post('/api/getUsers').set(key).expect(200);
        await app.api.post('/api/getDuplicates').set(key).send({}).expect(200);
        await app.api.post('/api/generateAPIToken').set(key).send({}).expect(400);
        // A late DELETE from an old Settings page cannot revoke a different key.
        await app.api.delete(endpoint + '/old-id').set(key).expect(409);
        await app.api.delete(endpoint + '/' + id).set(key).expect(204);
        await app.api.post('/api/getUsers').set(key).expect(401);
        assert.equal((await fs.readJSON(recordPath(app.root))).admin_api_key, null);

        const password = crypto.randomUUID();
        await app.api.post('/api/auth/register').send({userid: 'admin', username: 'admin', password}).expect(200);
        const {token: jwt} = (await app.api.post('/api/auth/login').send({username: 'admin', password}).expect(200)).body;
        const replacement = (await app.api.post(endpoint).query({jwt}).expect(201)).body;
        await app.api.delete(endpoint + '/' + id).query({jwt}).expect(409);
        await app.api.post('/api/getUsers').set(bearer(replacement.token)).expect(200);
        await app.api.delete(endpoint + '/' + replacement.id).query({jwt}).expect(204);
        await app.api.get(endpoint).set(bearer(replacement.token)).expect(401);
    });

    it('uses only the environment key while it is set, including on private account routes', async function() {
        const token = crypto.randomBytes(32).toString('hex');
        const shadowedToken = 'ytdl_admin_' + crypto.randomBytes(32).toString('base64url');
        const record = {id: 'saved', hash: crypto.createHash('sha256').update(shadowedToken).digest('hex')};
        app = await startApp({
            env: {ytdl_multi_user_mode: 'true', ytdl_admin_api_key: token},
            prepare: ({root}) => fs.writeJSON(recordPath(root), {admin_api_key: record})
        });
        const key = bearer(token);
        await app.api.post('/api/getUsers').set(bearer(shadowedToken)).expect(401);
        await app.api.post('/api/getUsers').set(bearer(token.slice(0, -1) + 'x')).expect(401);
        assert.deepEqual((await app.api.get(endpoint).set(key).expect(200)).body, {source: 'environment'});
        await app.api.post(endpoint).set(key).expect(409);
        await app.api.delete(endpoint + '/saved').set(key).expect(409);
        assert.deepEqual((await fs.readJSON(recordPath(app.root))).admin_api_key, record);
        assert(!(await fs.readFile(app.config_path, 'utf8')).includes(token));
        assert(!(await app.api.get('/api/config').set(key)).text.includes(token));
        assert(!app.output().includes(token));

        const sessions = {};
        for (const uid of ['admin', 'alice']) {
            const password = crypto.randomUUID();
            await app.api.post('/api/auth/register').send({userid: uid, username: uid, password}).expect(200);
            sessions[uid] = (await app.api.post('/api/auth/login').send({username: uid, password}).expect(200)).body.token;
        }
        await app.api.get(endpoint).query({jwt: sessions.alice}).expect(403);
        const profile = (await app.api.post('/api/generateAPIToken').query({jwt: sessions.admin}).send({}).expect(200)).body.token;
        await app.api.get(endpoint).set(bearer(profile)).expect(403);
        await app.api.post(endpoint).set(bearer(profile)).expect(403);
        await app.api.delete(endpoint + '/saved').set(bearer(profile)).expect(403);

        await app.api.post('/api/changeUserPermissions').set(key)
            .send({user_uid: 'alice', permission: 'filemanager', new_value: 'no'}).expect(200);
        await app.api.post('/api/getDuplicates').query({jwt: sessions.alice}).expect(403);
        await app.api.post('/api/getDuplicates').set(key).query({library: 'alice'}).send({}).expect(200);
        await addSampleMedia(path.join(app.media.users, 'alice', 'video'));
        await app.api.post('/api/runTask').set(key).send({task_key: 'missing_db_records'}).expect(200);
        const {mp4s} = (await app.api.get('/api/getMp4s').set(key).query({library: 'alice'}).expect(200)).body;
        const created = await app.api.post('/api/createPlaylist').set(key).query({library: 'alice'})
            .send({playlistName: 'Private playlist', uids: [mp4s[0].uid]}).expect(200);
        const id = created.body.new_playlist.id;
        const read = await app.api.post('/api/getPlaylist').set(key).query({library: 'alice'}).send({playlist_id: id}).expect(200);
        assert.equal(read.body.playlist.user_uid, 'alice');
        await app.api.post('/api/getPlaylists').set(bearer(profile)).query({library: 'alice'}).send({}).expect(403);
        await app.api.post('/api/getPlaylists').set(key).query({library: 'missing-account'}).send({}).expect(400);
        assert.deepEqual((await app.api.post('/api/stopShadow').set(key).query({library: 'alice'}).expect(200)).body, {success: true});
        const passwordChange = await app.api.post('/api/auth/changePassword').set(key)
            .send({new_password: crypto.randomUUID()}).expect(200);
        assert.deepEqual(passwordChange.body, {success: true});
    });
});

describe('Saving the server admin API key', function() {
    const db_api = require('../db');
    const admin_api_key = require('../authentication/admin-api-key');
    const env_keys = ['ytdl_admin_api_key', 'YTDL_ADMIN_API_KEY'];
    const env = {};
    let users_db;

    beforeEach(function() {
        users_db = db_api.users_db;
        for (const key of env_keys) {
            env[key] = process.env[key];
            delete process.env[key];
        }
    });

    afterEach(function() {
        db_api.users_db = users_db;
        for (const key of env_keys) if (env[key] !== undefined) process.env[key] = env[key];
    });

    it('goes back to what is on disk when a key cannot be written, so it never answers to one nobody has', function() {
        const on_disk = {};
        let state = {...on_disk};
        db_api.users_db = {
            get: key => ({value: () => state[key]}),
            set: (key, value) => {
                state[key] = value;
                return {write() { throw new Error('ENOSPC: no space left on device'); }};
            },
            read: () => { state = {...on_disk}; }
        };

        assert.throws(() => admin_api_key.generate(), /ENOSPC/);
        assert.deepEqual(admin_api_key.status(), {source: 'unset'});
    });
});
