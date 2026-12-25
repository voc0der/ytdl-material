const express = require('express');
const rateLimit = require('express-rate-limit');
const request = require('supertest');

const { assert, fs, path, config_api, db_api, useTemporaryMediaRoots } = require('./test-shared');
const burn_links = require('../burn-links');
const share_links = require('../share-links');

const OWNER = 'burn_owner';
const SAMPLE = path.join(__dirname, 'sample_mp4.mp4');
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

/*************************************************
 * A burn link is open to anybody, on a server that
 * may not be, so what matters is who it opens for,
 * how often, and what it gives away before it is
 * opened. The real handlers and database, on a bare
 * express app; app-burn-links.test.js has the
 * routes as the server registers them.
 ************************************************/
describe('Burn links', function() {
    this.timeout(10000);
    let media;

    const app = express();
    // As the server has in front of these routes.
    app.use(rateLimit({windowMs: 60 * 1000, limit: 1000}));
    app.use(express.json());
    app.use((req, res, next) => {
        req.user = {uid: req.headers['x-user'] || OWNER};
        next();
    });
    app.post('/create', burn_links.create);
    app.use('/s/burn', burn_links.handler);

    async function addFile(uid, fields = {}) {
        const file_path = path.join(media.users, OWNER, 'video', `${uid}.mp4`);
        await fs.copy(SAMPLE, file_path);
        await db_api.insertRecordIntoTable('files', {uid, user_uid: OWNER, title: `Title of ${uid}`, isAudio: false, duration: 60, path: file_path, ...fields});
        return file_path;
    }

    async function clear() {
        await db_api.removeAllRecords('files', {user_uid: OWNER});
        await db_api.removeAllRecords('playlists', {user_uid: OWNER});
        await db_api.removeAllRecords(burn_links.TABLE);
    }

    beforeEach(async function() {
        media = useTemporaryMediaRoots({ytdl_multi_user_mode: true, ytdl_allow_burn_links: true, ytdl_share_expiry_days: 0});
        await clear();
        await addFile('burn_file');
    });

    afterEach(async function() {
        await clear();
        media.restore();
    });

    const create = (body = {uid: 'burn_file'}) => request(app).post('/create').send(body);
    async function createLink(body) {
        return `/${(await create(body).expect(200)).body.link_path}`;
    }
    const slugOf = link => link.split('/').pop();
    const mediaOf = link => `/s/burn/media/${slugOf(link)}`;

    // One browser: it keeps the cookie it is given, as supertest's agent does for a Path-less one
    // only by guessing, so it is carried by hand.
    async function browser(link) {
        const asked = await request(app).get(link).expect(200);
        const cookie = asked.headers['set-cookie'][0].split(';')[0];
        return {
            asked,
            cookie,
            get: url => request(app).get(url).set('Cookie', cookie),
            press: () => request(app).post(link).set('Cookie', cookie)
        };
    }

    describe('making one', function() {
        it('gives an address of its own each time, and leaves sharing off', async function() {
            const first = (await create().expect(200)).body;
            const second = (await create().expect(200)).body;

            assert.match(first.link_path, /^s\/burn\/[A-Za-z0-9]{22}$/);
            assert.notStrictEqual(first.link_path, second.link_path);
            assert.strictEqual(first.expires, null);
            assert(!(await db_api.getRecord('files', {uid: 'burn_file'})).sharingEnabled);
        });

        it('is refused while the setting is off', async function() {
            config_api.setConfigItem('ytdl_allow_burn_links', false);
            await create().expect(403);
            assert.strictEqual((await db_api.getRecords(burn_links.TABLE)).length, 0);
        });

        it('takes only the caller\'s own files and playlists, named by an id', async function() {
            await create({uid: 'burn_file'}).set('x-user', 'somebody_else').expect(404);
            await create({uid: 'no_such_file'}).expect(404);
            await create({uid: 'burn_file', is_playlist: true}).expect(404);
            for (const uid of [{$ne: null}, ['burn_file'], '', null, undefined, 7]) await create({uid}).expect(400);
        });

        it('takes an expiry still to come, and keeps it within the limit in Settings', async function() {
            const tomorrow = Date.now() + 24 * 60 * 60 * 1000;
            assert.strictEqual((await create({uid: 'burn_file', expires: tomorrow}).expect(200)).body.expires, tomorrow);
            for (const expires of [Date.now() - 1, 0, -5, 'tomorrow', {$gt: 0}, 1e300]) await create({uid: 'burn_file', expires}).expect(400);

            config_api.setConfigItem('ytdl_share_expiry_days', '2');
            assert.strictEqual((await create({uid: 'burn_file', expires: tomorrow}).expect(200)).body.expires, tomorrow);
            for (const expires of [undefined, tomorrow + 7 * 24 * 60 * 60 * 1000]) {
                const limited = (await create({uid: 'burn_file', expires}).expect(200)).body.expires;
                assert(Math.abs(limited - (Date.now() + 2 * 24 * 60 * 60 * 1000)) < 5000);
            }
        });
    });

    it('is not given out when it could not be saved', async function() {
        const insert = db_api.insertRecordIntoTable;
        db_api.insertRecordIntoTable = async () => false;
        try {
            const res = await create().expect(500);
            assert.deepStrictEqual(res.body, {success: false, error: 'The link could not be saved.'});
        } finally {
            db_api.insertRecordIntoTable = insert;
        }
    });

    it('is cut off, rather than answered twice, when something already began to answer', function() {
        const done = [];
        burn_links.refuse({}, {headersSent: true, destroy: () => done.push('destroy'), writeHead: () => done.push('writeHead'), end: () => done.push('end')});
        assert.deepStrictEqual(done, ['destroy']);
    });

    describe('before it is opened', function() {
        it('asks first, and is not used up by being looked at', async function() {
            const link = await createLink();
            // As a chat app does for its preview, more than once.
            for (let i = 0; i < 3; i++) {
                await request(app).head(link).expect(200);
                const res = await request(app).get(link).expect(200);
                assert.match(res.text, /<form method="post">/);
                assert.doesNotMatch(res.text, /<video/);
                // Nothing about what it opens.
                assert.doesNotMatch(res.text, /Title of|burn_file|burn_owner/);
            }
            await (await browser(link)).press().expect(303);
        });

        it('gives no media, with or without the cookie', async function() {
            const link = await createLink();
            const visitor = await browser(link);
            await request(app).get(mediaOf(link)).expect(404);
            await visitor.get(mediaOf(link)).expect(404);
        });

        it('is kept when the browser sends no cookie back', async function() {
            const link = await createLink();
            const res = await request(app).post(link).expect(400);
            assert.match(res.text, /has not been used/);
            await (await browser(link)).press().expect(303);
        });

        it('sends a page that can load nothing but the media, and run nothing', async function() {
            const {asked} = await browser(await createLink());
            const policy = asked.headers['content-security-policy'];
            for (const rule of ["default-src 'none'", "media-src 'self'", "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'"]) {
                assert(policy.includes(rule), `${rule} is missing from ${policy}`);
            }
            assert.doesNotMatch(policy, /script-src|unsafe/);
            assert.doesNotMatch(asked.text, /<script|\son\w+=|https?:/i);
            assert.strictEqual(asked.headers['cache-control'], 'no-store');
            assert.strictEqual(asked.headers['referrer-policy'], 'no-referrer');
            assert.match(asked.headers['x-robots-tag'], /noindex/);

            // The policy lets in this one stylesheet, by its hash.
            const style = /<style>([\s\S]*)<\/style>/.exec(asked.text)[1];
            assert(policy.includes(require('crypto').createHash('sha256').update(style).digest('base64')));
        });

        it('gives a cookie scripts cannot read, for the folder the page is in', async function() {
            const {asked, cookie} = await browser(await createLink());
            const [given] = asked.headers['set-cookie'];
            assert.match(given, /^burn_viewer=[\w-]{43}; Max-Age=86400; HttpOnly; SameSite=Lax$/);

            // The same browser keeps the one it has.
            const again = await request(app).get(await createLink()).set('Cookie', `theme=dark; ${cookie}`).expect(200);
            assert.strictEqual(again.headers['set-cookie'][0].split(';')[0], cookie);
        });
    });

    describe('once opened', function() {
        it('plays for the browser that pressed Play, and for nobody else', async function() {
            const link = await createLink();
            const viewer = await browser(link);
            const other = await browser(link);

            const pressed = await viewer.press().expect(303);
            assert.strictEqual(pressed.headers.location, `./${slugOf(link)}`);

            // As often as it reloads, or seeks.
            for (let i = 0; i < 2; i++) {
                const page = await viewer.get(link).expect(200);
                assert(page.text.includes(`src="media/${slugOf(link)}"`));
                assert.match(page.text, /<h1>Title of burn_file<\/h1>/);
                const part = await viewer.get(mediaOf(link)).set('Range', 'bytes=0-9').expect(206);
                assert.strictEqual(part.headers['content-type'], 'video/mp4');
                assert.strictEqual(part.body.length, 10);
            }

            await other.get(link).expect(404);
            await other.press().expect(404);
            await other.get(mediaOf(link)).expect(404);
            await request(app).get(link).expect(404);
            await request(app).get(mediaOf(link)).expect(404);
        });

        it('leaves nothing in the database that the link or the cookie could be read from', async function() {
            const link = await createLink();
            const viewer = await browser(link);
            assert.strictEqual((await db_api.getRecords(burn_links.TABLE))[0].slug, slugOf(link));

            await viewer.press().expect(303);

            const [record] = await db_api.getRecords(burn_links.TABLE);
            assert.strictEqual(record.slug, null);
            const stored = JSON.stringify(record);
            assert(!stored.includes(slugOf(link)));
            assert(!stored.includes(viewer.cookie.split('=')[1]));
        });

        it('answers Play pressed twice the same way', async function() {
            const link = await createLink();
            const viewer = await browser(link);
            await Promise.all([viewer.press().expect(303), viewer.press().expect(303)]);
            await viewer.press().expect(303);
            await viewer.get(link).expect(200);
        });

        it('opens for one of the browsers that press Play together', async function() {
            const link = await createLink();
            const browsers = await Promise.all(Array.from({length: 8}, () => browser(link)));
            const statuses = await Promise.all(browsers.map(async each => (await each.press()).status));
            assert.deepStrictEqual(statuses.sort(), [303, 404, 404, 404, 404, 404, 404, 404]);
        });

        it('does not open another link for the same browser', async function() {
            const [link, second] = [await createLink(), await createLink()];
            const viewer = await browser(link);
            await viewer.press().expect(303);
            await viewer.get(mediaOf(second)).expect(404);
            assert.match((await viewer.get(second).expect(200)).text, /<form method="post">/);
        });

        it('ends six hours after the length of the video', async function() {
            const link = await createLink();
            const viewer = await browser(link);
            const pressed = await viewer.press().expect(303);

            const [view] = await db_api.getRecords(burn_links.TABLE);
            assert(Math.abs(view.expires - (Date.now() + SIX_HOURS_MS + 60 * 1000)) < 5000);
            assert.match(pressed.headers['set-cookie'][0], /Max-Age=216[56]\d;/);

            await db_api.updateRecord(burn_links.TABLE, {uid: view.uid}, {expires: Date.now() - 1});
            await viewer.get(link).expect(404);
            await viewer.get(mediaOf(link)).expect(404);
        });

        it('stops when the file is deleted, or the setting is turned off', async function() {
            const link = await createLink();
            const viewer = await browser(link);
            await viewer.press().expect(303);

            config_api.setConfigItem('ytdl_allow_burn_links', false);
            await viewer.get(link).expect(404);
            await viewer.get(mediaOf(link)).expect(404);
            config_api.setConfigItem('ytdl_allow_burn_links', true);
            await viewer.get(link).expect(200);

            await db_api.removeRecord('files', {uid: 'burn_file'});
            await viewer.get(link).expect(404);
            await viewer.get(mediaOf(link)).expect(404);
        });
    });

    it('does not open past its expiry, or for an address nothing has', async function() {
        const link = await createLink({uid: 'burn_file', expires: Date.now() + 60 * 1000});
        const viewer = await browser(link);
        await db_api.updateRecord(burn_links.TABLE, {slug: slugOf(link)}, {expires: Date.now() - 1});
        await viewer.get(link).expect(404);
        await viewer.press().expect(404);

        for (const slug of [share_links.generateShareId(22), 'short', 'x'.repeat(23), '%2e%2e%2fconfig', '[object%20Object]']) {
            await viewer.get(`/s/burn/${slug}`).expect(404);
            await viewer.get(`/s/burn/media/${slug}`).expect(404);
            await request(app).post(`/s/burn/${slug}`).set('Cookie', viewer.cookie).expect(404);
        }
    });

    it('is not used up when its file is missing from the disk', async function() {
        const link = await createLink();
        const viewer = await browser(link);
        const {path: file_path} = await db_api.getRecord('files', {uid: 'burn_file'});
        await fs.move(file_path, `${file_path}.away`);
        await viewer.press().expect(404);
        await fs.move(`${file_path}.away`, file_path);
        await viewer.press().expect(303);
    });

    it('plays the part it was made for', async function() {
        const parts = [[{start: 90, end: 120}, '#t=90,120'], [{start: 90}, '#t=90'], [{end: 30}, '#t=0,30'], [{start: 90, end: 30}, '#t=90'], [{start: '"><b>'}, '']];
        for (const [part, fragment] of parts) {
            const link = await createLink({uid: 'burn_file', ...part});
            const viewer = await browser(link);
            await viewer.press().expect(303);
            assert((await viewer.get(link).expect(200)).text.includes(`src="media/${slugOf(link)}${fragment}"`), JSON.stringify(part));
        }
    });

    it('shows a title as text, whatever is in it', async function() {
        await addFile('hostile', {title: '</title><script>alert(1)</script> "&\''});
        const link = await createLink({uid: 'hostile'});
        const viewer = await browser(link);
        await viewer.press().expect(303);
        const {text} = await viewer.get(link).expect(200);
        assert.doesNotMatch(text, /<script/);
        assert(text.includes('<h1>&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt; &quot;&amp;&#39;</h1>'));
    });

    it('sends every file as audio or video, whatever it is named', async function() {
        const page_path = path.join(media.users, OWNER, 'video', 'page.html');
        await fs.outputFile(page_path, '<script>alert(1)</script>');
        for (const [isAudio, type, tag] of [[false, 'video/mp4', /<video /], [true, 'audio/mpeg', /<audio /]]) {
            await addFile(`page_${isAudio}`, {path: page_path, isAudio});
            const link = await createLink({uid: `page_${isAudio}`});
            const viewer = await browser(link);
            await viewer.press().expect(303);
            assert.match((await viewer.get(link).expect(200)).text, tag);
            const res = await viewer.get(mediaOf(link)).expect(200);
            assert.strictEqual(res.headers['content-type'], type);
            assert.match(res.headers['content-security-policy'], /sandbox/);
        }
    });

    it('is closed when the database fails', async function() {
        const link = await createLink();
        const viewer = await browser(link);
        const original_getRecord = db_api.getRecord;
        db_api.getRecord = async () => { throw new Error('no database'); };
        try {
            for (const asked of [request(app).get(link), viewer.get(link), viewer.press(), viewer.get(mediaOf(link))]) {
                const res = await asked.expect(404);
                assert.deepStrictEqual([res.text || '', res.headers['set-cookie']], ['', undefined]);
            }
        } finally {
            db_api.getRecord = original_getRecord;
        }
        await viewer.press().expect(303);
    });

    describe('of a playlist', function() {
        let link, viewer;
        beforeEach(async function() {
            for (const uid of ['one', 'two', 'three']) await addFile(uid);
            await db_api.insertRecordIntoTable('playlists', {id: 'burn_list', user_uid: OWNER, name: 'A list', uids: ['one', 'gone', 'two', 'three']});
            link = await createLink({uid: 'burn_list', is_playlist: true, start: 5});
            viewer = await browser(link);
            await viewer.press().expect(303);
        });

        it('shows one file at a time, with a way to the next', async function() {
            const slug = slugOf(link);
            const first = (await viewer.get(link).expect(200)).text;
            assert.match(first, /<h1>Title of one<\/h1>/);
            assert(first.includes(`src="media/${slug}"`));
            assert(first.includes(`<nav><span>1 of 3</span><a href="${slug}?item=2">Next</a></nav>`));

            const second = (await viewer.get(`${link}?item=2`).expect(200)).text;
            assert.match(second, /<h1>Title of two<\/h1>/);
            assert(second.includes(`src="media/${slug}?item=2"`));
            assert(second.includes(`<nav><a href="${slug}">Previous</a><span>2 of 3</span><a href="${slug}?item=3">Next</a></nav>`));
            await viewer.get(`${mediaOf(link)}?item=2`).set('Range', 'bytes=0-9').expect(206);
        });

        it('starts from the first file there is, and gives only files in it', async function() {
            await db_api.updateRecord('playlists', {id: 'burn_list'}, {uids: ['gone', 'two']});
            const {text} = await viewer.get(link).expect(200);
            assert.match(text, /<h1>Title of two<\/h1>/);
            assert(text.includes(`src="media/${slugOf(link)}?item=1"`));
            assert.doesNotMatch(text, /<nav>/);
            for (const item of ['0', '2', '99', '-1', 'burn_file', '1e0']) await viewer.get(mediaOf(link)).query({item}).expect(404);
        });
    });

    it('works without accounts', async function() {
        config_api.setConfigItem('ytdl_multi_user_mode', false);
        const file_path = path.join(media.video, 'single.mp4');
        await fs.copy(SAMPLE, file_path);
        await db_api.insertRecordIntoTable('files', {uid: 'single', title: 'Single', path: file_path, isAudio: false, duration: 1});
        try {
            const link = await createLink({uid: 'single'});
            const viewer = await browser(link);
            await viewer.press().expect(303);
            await viewer.get(mediaOf(link)).expect(200);
            await request(app).get(link).expect(404);
        } finally {
            await db_api.removeRecord('files', {uid: 'single'});
        }
    });
});
