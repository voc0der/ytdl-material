const assert = require('assert');
const path = require('path');
const {startApp, addSampleMedia, needsAppJs} = require('./helpers/app-process');

needsAppJs(describe)('Comments on a running server', function() {
    this.timeout(30000);
    let app;
    const tokens = {};
    const files = {};
    const as = (uid, route) => app.api.post(route).query({jwt: tokens[uid]});
    const read = async (uid, body, query = {}) => (await as(uid, '/api/getComments').query(query).send(body).expect(200)).body;

    async function retrieve(uid, file_uid) {
        const started = (await as(uid, '/api/retrieveComments').send({uid: file_uid}).expect(200)).body;
        if (!started.success) return started;
        for (let i = 0; i < 100; i++) {
            const status = (await as(uid, '/api/getCommentRetrievalStatus').send({uid: file_uid}).expect(200)).body;
            if (status.status !== 'running') return status;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        throw new Error('the retrieval did not finish');
    }

    async function setExtra(values) {
        const config_file = (await app.api.get('/api/config').query({jwt: tokens.admin}).expect(200)).body.config_file;
        Object.assign(config_file.YtdlMaterial.Extra, values);
        await as('admin', '/api/setConfig').send({new_config_file: config_file}).expect(200);
    }

    before(async function() {
        app = await startApp({env: {ytdl_multi_user_mode: 'true', ytdl_max_concurrent_downloads: '0', ytdl_enable_comments: 'true'},
            preload: path.join(__dirname, 'helpers', 'fake-comments.js')});
        for (const uid of ['admin', 'alice', 'bob']) {
            await app.api.post('/api/auth/register').send({userid: uid, username: uid, password: `${uid}-password`}).expect(200);
            tokens[uid] = (await app.api.post('/api/auth/login').send({username: uid, password: `${uid}-password`}).expect(200)).body.token;
        }
        for (const uid of ['alice', 'bob']) {
            await addSampleMedia(path.join(app.media.users, uid, 'video'),
                {info: {id: `${uid}-clip`, title: `${uid}'s clip`, webpage_url: `https://www.youtube.com/watch?v=${uid}`}});
        }
        await as('admin', '/api/runTask').send({task_key: 'missing_db_records'}).expect(200);
        for (const uid of ['alice', 'bob']) {
            [files[uid]] = (await app.api.get('/api/getMp4s').query({jwt: tokens[uid]}).expect(200)).body.mp4s;
            assert(files[uid]);
        }
    });
    after(async function() { if (app) await app.stop(); });

    it('lets the owner retrieve them and then read them', async function() {
        assert.deepStrictEqual(await read('alice', {uid: files.alice.uid}),
            {success: true, comments: [], fetched_at: null, supported: true, retrieving: false, can_retrieve: true});

        const status = await retrieve('alice', files.alice.uid);

        assert.strictEqual(status.status, 'complete');
        assert.deepStrictEqual(status.comments.map(comment => comment.id), ['first', 'first.reply']);
        const saved = await read('alice', {uid: files.alice.uid});
        assert.deepStrictEqual(saved.comments.map(comment => comment.parent), [null, 'first']);
        assert(saved.fetched_at);
    });

    it('keeps one user out of another\'s files', async function() {
        assert.strictEqual((await read('bob', {uid: files.alice.uid})).success, false);
        assert.strictEqual((await retrieve('bob', files.alice.uid)).success, false);
        assert.strictEqual((await as('bob', '/api/getCommentRetrievalStatus').send({uid: files.alice.uid}).expect(200)).body.success, false);
        await app.api.post('/api/getComments').send({uid: files.alice.uid}).expect(401);
        await app.api.post('/api/retrieveComments').send({uid: files.alice.uid}).expect(401);
    });

    it('only lets a shared library be read', async function() {
        await as('alice', '/api/setLibrarySharing').send({enabled: true}).expect(200);

        const shared = await read('bob', {uid: files.alice.uid}, {library: 'alice'});

        assert.strictEqual(shared.comments.length, 2);
        assert.strictEqual(shared.can_retrieve, false);
        await as('bob', '/api/retrieveComments').query({library: 'alice'}).send({uid: files.alice.uid}).expect(200)
            .expect(res => assert.strictEqual(res.body.success, false));
        await as('alice', '/api/setLibrarySharing').send({enabled: false}).expect(200);
    });

    it('lets a share link read them and nothing more', async function() {
        await as('alice', '/api/enableSharing').send({uid: files.alice.uid, is_playlist: false}).expect(200);
        const share = {uuid: 'alice', uid: files.alice.uid};

        const shared = (await app.api.post('/api/getComments').send(share).expect(200)).body;

        assert.strictEqual(shared.comments.length, 2);
        assert.strictEqual(shared.can_retrieve, false);
        await app.api.post('/api/retrieveComments').send(share).expect(401);
        await app.api.post('/api/getCommentRetrievalStatus').send(share).expect(401);
        // The share is for one file: not the owner's others, nor anybody else's.
        await app.api.post('/api/getComments').send({uuid: 'alice', uid: files.bob.uid}).expect(401);
        // A share named only in the URL does not read what the body asks for.
        const elsewhere = await app.api.post('/api/getComments').query(share).send({uid: files.alice.uid});
        assert(elsewhere.status === 401 || elsewhere.body.success === false, `${elsewhere.status} ${JSON.stringify(elsewhere.body)}`);
        for (const uuid of [{$ne: null}, ['alice']]) {
            const res = await app.api.post('/api/getComments').send({uuid, uid: files.alice.uid});
            assert(res.status === 401 || res.body.success === false, `${res.status} ${JSON.stringify(res.body)}`);
        }
        await as('alice', '/api/disableSharing').send({uid: files.alice.uid, is_playlist: false}).expect(200);
    });

    it('lets a read-only shadow read them but not ask for more', async function() {
        const assign = shadow => as('admin', '/api/updateUser').send({change_object: {uid: 'bob', shadow}}).expect(200);
        await assign({target_uid: 'alice', access: 'read_only'});

        const shadowed = await read('bob', {uid: files.alice.uid});

        assert.strictEqual(shadowed.comments.length, 2);
        assert.strictEqual(shadowed.can_retrieve, false);
        await as('bob', '/api/retrieveComments').send({uid: files.alice.uid}).expect(403);
        await assign({target_uid: 'alice', access: 'full'});
        assert.strictEqual((await read('bob', {uid: files.alice.uid})).can_retrieve, true);
        assert.strictEqual((await retrieve('bob', files.alice.uid)).status, 'complete');
        await assign(null);
    });

    it('finds nothing for a request that does not name a file, or whose it is', async function() {
        const not_found = {success: false, error: 'File could not be found'};
        assert.deepStrictEqual(await read('alice', {}), not_found);
        assert.deepStrictEqual(await read('alice', {uid: {$ne: null}}), not_found);
        assert.deepStrictEqual(await read('alice', {uid: 'no-such-file'}), not_found);
    });

    it('hides everything to do with them while they are off', async function() {
        const keys = async () => (await as('admin', '/api/getTasks').send({}).expect(200)).body.tasks.map(task => task.key);
        assert((await keys()).includes('retrieve_comments'));

        await setExtra({enable_comments: false});

        assert(!(await keys()).includes('retrieve_comments'));
        assert.strictEqual((await read('alice', {uid: files.alice.uid})).success, false);
        assert.strictEqual((await retrieve('alice', files.alice.uid)).success, false);
        const run = (await as('admin', '/api/runTask').send({task_key: 'retrieve_comments'}).expect(200)).body;
        assert.strictEqual(run.success, false);
        await setExtra({enable_comments: true});
        assert.strictEqual((await read('alice', {uid: files.alice.uid})).comments.length, 2);
    });
});
