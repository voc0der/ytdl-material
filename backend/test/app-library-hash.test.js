const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const {startApp, addSampleMedia} = require('./helpers/app-process');

describe('Library hash route', function() {
    this.timeout(30000);
    const endpoint = '/api/getLibraryHash';
    let app;

    afterEach(async function() {
        if (app) await app.stop();
        app = null;
    });

    it('answers only administrators in multi-user mode, and moves with the library', async function() {
        const token = crypto.randomBytes(32).toString('hex');
        app = await startApp({env: {ytdl_multi_user_mode: 'true', ytdl_admin_api_key: token}});
        const key = {Authorization: 'Bearer ' + token};

        const sessions = {};
        for (const uid of ['admin', 'alice']) {
            const password = crypto.randomUUID();
            await app.api.post('/api/auth/register').send({userid: uid, username: uid, password}).expect(200);
            sessions[uid] = (await app.api.post('/api/auth/login').send({username: uid, password}).expect(200)).body.token;
        }

        await app.api.get(endpoint).expect(401);
        await app.api.get(endpoint).query({jwt: sessions.alice}).expect(403);
        const first = await app.api.get(endpoint).set(key).expect(200);
        assert.equal(first.headers['cache-control'], 'no-store');
        assert.match(first.body.hash, /^[0-9a-f]{64}$/);
        assert.equal((await app.api.get(endpoint).query({jwt: sessions.admin}).expect(200)).body.hash, first.body.hash);

        await addSampleMedia(path.join(app.media.users, 'alice', 'video'));
        await app.api.post('/api/runTask').set(key).send({task_key: 'missing_db_records'}).expect(200);
        const imported = (await app.api.get(endpoint).set(key).expect(200)).body.hash;
        assert.notEqual(imported, first.body.hash);

        // Watching is not a change to the library.
        const {mp4s} = (await app.api.get('/api/getMp4s').query({jwt: sessions.alice}).expect(200)).body;
        await app.api.post('/api/incrementViewCount').query({jwt: sessions.alice}).send({file_uid: mp4s[0].uid}).expect(200);
        assert.equal((await app.api.get(endpoint).set(key).expect(200)).body.hash, imported);

        await app.api.post('/api/createPlaylist').query({jwt: sessions.alice}).send({playlistName: 'Mix', uids: [mp4s[0].uid]}).expect(200);
        const with_playlist = (await app.api.get(endpoint).set(key).expect(200)).body.hash;
        assert.notEqual(with_playlist, imported);

        await app.api.post('/api/setLibrarySharing').query({jwt: sessions.alice}).send({enabled: true}).expect(200);
        assert.notEqual((await app.api.get(endpoint).set(key).expect(200)).body.hash, with_playlist);
    });

    it('needs no credential in single-user mode, like the rest of the API', async function() {
        app = await startApp();

        const {hash} = (await app.api.get(endpoint).expect(200)).body;

        assert.match(hash, /^[0-9a-f]{64}$/);
    });
});
