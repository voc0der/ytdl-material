const assert = require('assert');
const net = require('net');
const path = require('path');
const { startApp, addSampleMedia } = require('./helpers/app-process');

/*************************************************
 * Sharing on the server as it runs, with accounts:
 * the setting, the routes that make and list links,
 * and what somebody without an account can open.
 * What a burn link does is in burn-links.test.js.
 ************************************************/
describe('Burn links and expiring shares on a running server', function() {
    this.timeout(30000);
    let app;
    const tokens = {};
    const files = {};
    const as = (uid, route, body = {}) => app.api.post(route).query({jwt: tokens[uid]}).send(body);

    before(async function() {
        app = await startApp({env: {ytdl_multi_user_mode: 'true', ytdl_max_concurrent_downloads: '0'}});
        for (const uid of ['admin', 'alice', 'bob']) {
            await app.api.post('/api/auth/register').send({userid: uid, username: uid, password: `${uid}-password`}).expect(200);
            tokens[uid] = (await app.api.post('/api/auth/login').send({username: uid, password: `${uid}-password`}).expect(200)).body.token;
            await addSampleMedia(path.join(app.media.users, uid, 'video'), {name: uid, info: {id: uid, title: `of ${uid}`}});
        }
        await as('admin', '/api/runTask', {task_key: 'missing_db_records'}).expect(200);
        for (const uid of ['admin', 'alice', 'bob']) {
            files[uid] = (await app.api.get('/api/getMp4s').query({jwt: tokens[uid]}).expect(200)).body.mp4s[0].uid;
        }
    });
    after(async function() { if (app) await app.stop(); });

    async function setSettings(settings) {
        const {config_file} = (await app.api.get('/api/config').query({jwt: tokens.admin}).expect(200)).body;
        Object.assign(config_file.YtdlMaterial.Extra, settings);
        await as('admin', '/api/setConfig', {new_config_file: config_file}).expect(200, {success: true});
    }

    it('starts with burn links off', async function() {
        await as('alice', '/api/createBurnLink', {uid: files.alice}).expect(403);
        await app.api.get('/s/burn/AAAAAAAAAAAAAAAAAAAAAA').expect(404);
    });

    it('opens one for somebody without an account, once, under /s/burn/ alone', async function() {
        await setSettings({allow_burn_links: true});
        for (const route of ['/api/createBurnLink', '/api/getSharedLinks', '/api/deleteSharedLink']) {
            await app.api.post(route).send({uid: files.alice}).expect(401);
        }
        await as('bob', '/api/createBurnLink', {uid: files.alice}).expect(404);
        const {link_path} = (await as('alice', '/api/createBurnLink', {uid: files.alice}).expect(200)).body;
        const link = `/${link_path}`;
        const media = link.replace('/s/burn/', '/s/burn/media/');

        const asked = await app.api.get(link).expect(200);
        const cookie = asked.headers['set-cookie'][0].split(';')[0];
        await app.api.post(link).set('Cookie', cookie).expect(303);
        await app.api.get(link).set('Cookie', cookie).expect(200);
        const part = await app.api.get(media).set('Cookie', cookie).set('Range', 'bytes=0-9').expect(206);
        // Exempt from the limit on the rest: a player asks for many parts.
        assert.strictEqual(part.headers['ratelimit-limit'], undefined);
        assert(asked.headers['ratelimit-limit']);

        await app.api.get(link).expect(404);
        await app.api.get(media).expect(404);
        // It opened that page and no more: not the file through the app, nor its ordinary link.
        await app.api.post('/api/getFile').set('Cookie', cookie).send({uid: files.alice, uuid: 'alice'}).expect(401);
        assert.deepStrictEqual((await as('alice', '/api/getSharedLinks').expect(200)).body, {links: []});
    });

    // The order headers are sent in means nothing.
    function sortHeaders(response) {
        const [head, ...body] = response.split('\r\n\r\n');
        const [status, ...headers] = head.split('\r\n');
        return [[status, ...headers.sort()].join('\r\n'), ...body].join('\r\n\r\n');
    }

    // Everything the server sends, but for the time, until it closes the connection.
    function raw(method, target, {headers = [], body = ''} = {}) {
        return new Promise((resolve, reject) => {
            const socket = net.connect(new URL(app.url).port, '127.0.0.1');
            let received = '';
            socket.setTimeout(5000, () => socket.destroy(new Error(`${method} ${target} was left open`)));
            socket.on('data', data => received += data);
            socket.on('error', reject);
            socket.on('close', () => resolve(sortHeaders(received.replace(/^Date: .*\r\n/m, ''))));
            socket.write([`${method} ${target} HTTP/1.1`, 'Host: localhost', ...headers, '', body].join('\r\n'));
        });
    }
    const REFUSED = 'HTTP/1.1 404 Not Found\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
    const NO_SUCH_LINK = `/s/burn/${'A'.repeat(22)}`;

    it('has nothing under /s/burn but links that still work', async function() {
        const createLink = async () => `/${(await as('alice', '/api/createBurnLink', {uid: files.alice}).expect(200)).body.link_path}`;
        const mediaOf = link => link.replace('/s/burn/', '/s/burn/media/');
        const live = await createLink();
        const used = await createLink();
        const cookie = (await app.api.get(used).expect(200)).headers['set-cookie'][0].split(';')[0];
        await app.api.post(used).set('Cookie', cookie).expect(303);

        const json = body => ({headers: ['Content-Type: application/json', `Content-Length: ${body.length}`], body});
        const signed_in = {headers: [`Authorization: Bearer ${tokens.admin}`]};
        const requests = [
            ['GET', '/s/burn'], ['GET', '/s/burn/'], ['GET', '/s/burn?jwt=x'], ['POST', '/s/burn/'], ['GET', '/s/burn/media'], ['GET', '/s/burn/media/'],
            ['GET', '/s/burn/short'], ['GET', '/s/burn/%'], ['GET', '/s/burn/%2e%2e/api/config'], ['GET', '/s/burn/../../api/config'], ['GET', '/s/burn/index.html'],
            // No such link, as whoever and however it is asked for.
            ...['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH', 'PROPFIND'].flatMap(method => [[method, NO_SUCH_LINK], [method, mediaOf(NO_SUCH_LINK)]]),
            ['GET', `${NO_SUCH_LINK}/`], ['GET', NO_SUCH_LINK, signed_in], ['GET', `${NO_SUCH_LINK}?jwt=${tokens.admin}`], ['GET', NO_SUCH_LINK, {headers: [`Cookie: ${cookie}`]}],
            // Bodies the app would complain about, and one that never comes.
            ['POST', NO_SUCH_LINK, json('{"broken')], ['POST', '/s/burn/', json('{"broken')], ['POST', NO_SUCH_LINK, {headers: ['Content-Length: 9999999999']}],
            // A used one, for anybody but the browser that used it.
            ['GET', used], ['HEAD', used], ['POST', used], ['GET', mediaOf(used)],
            // One that works, any other way than it is meant to be opened.
            ['GET', `${live}/`], ['GET', `${live}/x`], ['GET', mediaOf(live)], ['GET', mediaOf(live), {headers: [`Cookie: ${cookie}`]}], ['POST', mediaOf(live)],
            ...['OPTIONS', 'PUT', 'DELETE', 'PATCH'].map(method => [method, live])
        ];
        for (const [method, target, options] of requests) assert.strictEqual(await raw(method, target, options), REFUSED, `${method} ${target}`);
        // Which left the one that works as it was.
        await app.api.get(live).expect(200);

        await setSettings({allow_burn_links: false});
        assert.strictEqual(await raw('GET', live), REFUSED);
        assert.strictEqual(await raw('GET', used, {headers: [`Cookie: ${cookie}`]}), REFUSED);

        await setSettings({allow_burn_links: true});
        for (const link of (await as('alice', '/api/getSharedLinks').expect(200)).body.links) await as('alice', '/api/deleteSharedLink', link).expect(200);
        assert.strictEqual(await raw('GET', live), REFUSED);
    });

    it('lists and removes links by whose they are', async function() {
        await as('bob', '/api/enableSharing', {uid: files.bob}).expect(200, {success: true, expires: null});
        await as('alice', '/api/createBurnLink', {uid: files.alice}).expect(200);

        assert.deepStrictEqual((await as('bob', '/api/getSharedLinks').expect(200)).body.links.map(link => [link.id, link.burn]), [[files.bob, false]]);
        await as('bob', '/api/getSharedLinks', {all: true}).expect(403);
        const {links} = (await as('admin', '/api/getSharedLinks', {all: true}).expect(200)).body;
        assert.deepStrictEqual(links.map(link => [link.title, link.user_name, link.burn]), [['of alice', 'alice', true], ['of bob', 'bob', false]]);

        for (const link of links) await as('admin', '/api/deleteSharedLink', link).expect(200, {success: true});
        assert.deepStrictEqual((await as('admin', '/api/getSharedLinks', {all: true}).expect(200)).body.links, []);
        await app.api.get(`/${links[0].link_path}`).expect(404);
        await app.api.post('/api/getFile').send({uid: files.bob, uuid: 'bob'}).expect(401);
    });

    it('ends a share on time', async function() {
        const share = {uid: files.alice, uuid: 'alice'};
        const expires = Date.now() + 1500;
        await as('alice', '/api/enableSharing', {uid: files.alice, expires}).expect(200, {success: true, expires});
        await app.api.post('/api/getFile').send(share).expect(200);
        await app.api.get('/api/stream').query(share).set('Range', 'bytes=0-9').expect(206);

        await new Promise(resolve => setTimeout(resolve, expires - Date.now() + 50));
        await app.api.post('/api/getFile').send(share).expect(401);
        await app.api.get('/api/stream').query(share).expect(401);

        await as('alice', '/api/enableSharing', {uid: files.alice, expires: Date.now() - 1}).expect(400);
        await app.api.post('/api/getFile').send(share).expect(401);
    });

    it('gives the links there are a date as soon as Settings puts a limit on them', async function() {
        await as('alice', '/api/enableSharing', {uid: files.alice}).expect(200, {success: true, expires: null});
        await setSettings({share_expiry_days: 3});
        const [link] = (await as('alice', '/api/getSharedLinks').expect(200)).body.links;
        assert(Math.abs(link.expires - (Date.now() + 3 * 24 * 60 * 60 * 1000)) < 10000);
    });

    it('forgets the burn links of an account that is deleted', async function() {
        const {link_path} = (await as('bob', '/api/createBurnLink', {uid: files.bob}).expect(200)).body;
        await as('admin', '/api/deleteUser', {uid: 'bob'}).expect(200, {success: true});
        await app.api.get(`/${link_path}`).expect(404);
        await app.api.post('/api/auth/register').query({jwt: tokens.admin}).send({userid: 'bob', username: 'bob', password: 'bob-password'}).expect(200);
        tokens.bob = (await app.api.post('/api/auth/login').send({username: 'bob', password: 'bob-password'}).expect(200)).body.token;
        assert.deepStrictEqual((await as('bob', '/api/getSharedLinks').expect(200)).body.links, []);
    });

    // Last, since neither can be undone from here.
    it('refuses too many requests, and an address the proxy allowlist does not have, the same way', async function() {
        const {link_path} = (await as('alice', '/api/createBurnLink', {uid: files.alice}).expect(200)).body;
        const {config_file} = (await app.api.get('/api/config').query({jwt: tokens.admin}).expect(200)).body;
        await app.api.get(`/${link_path}`).expect(200);
        for (let sent = 0; sent < 300; sent += 50) await Promise.all(Array.from({length: 50}, () => raw('GET', NO_SUCH_LINK)));
        assert.strictEqual(await raw('GET', `/${link_path}`), REFUSED);

        config_file.YtdlMaterial.Host.reverse_proxy_whitelist = '203.0.113.7';
        await as('admin', '/api/setConfig', {new_config_file: config_file}).expect(200, {success: true});
        await app.api.get('/').expect(403);
        // The media, which is not counted.
        assert.strictEqual(await raw('GET', link_path.replace('s/burn/', '/s/burn/media/')), REFUSED);
    });
});
