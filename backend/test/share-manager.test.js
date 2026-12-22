const express = require('express');
const request = require('supertest');

const { assert, config_api, db_api, auth_api, files_api } = require('./test-shared');
const burn_links = require('../burn-links');
const share_links = require('../share-links');
const share_manager = require('../share-manager');

const DAY_MS = 24 * 60 * 60 * 1000;

describe('Shared links', function() {
    const original_getConfigItem = config_api.getConfigItem;
    let settings;

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        if (settings.ytdl_multi_user_mode) req.user = {uid: req.headers['x-user'], role: req.headers['x-user'] === 'shares_admin' ? 'admin' : 'user'};
        next();
    });
    app.post('/list', share_manager.list);
    app.post('/remove', share_manager.remove);

    const as = (user, route, body = {}) => request(app).post(route).set('x-user', user).send(body);
    const titles = async (user, body) => (await as(user, '/list', body).expect(200)).body.links.map(link => link.title);
    const file = uid => db_api.getRecord('files', {uid});
    const burnLink = (uid, fields = {}) => ({uid, slug: `${uid}`.padEnd(22, '0'), viewer: null, user_uid: 'shares_alice', file_uid: 'shares_a1',
        playlist_id: null, start: null, end: null, created: 1, expires: null, ...fields});

    async function clear() {
        for (const user_uid of ['shares_alice', 'shares_bob']) {
            await db_api.removeAllRecords('files', {user_uid});
            await db_api.removeAllRecords('playlists', {user_uid});
            await db_api.removeRecord('users', {uid: user_uid});
        }
        await db_api.removeAllRecords(burn_links.TABLE);
    }

    before(function() {
        config_api.getConfigItem = key => Object.hasOwn(settings, key) ? settings[key] : original_getConfigItem(key);
    });

    after(async function() {
        config_api.getConfigItem = original_getConfigItem;
        await clear();
    });

    beforeEach(async function() {
        settings = {ytdl_multi_user_mode: true, ytdl_allow_burn_links: true, ytdl_share_expiry_days: 0};
        await clear();
        await db_api.insertRecordIntoTable('users', {uid: 'shares_alice', name: 'Alice'});
        const shared = {sharingEnabled: true, user_uid: 'shares_alice'};
        await db_api.insertRecordIntoTable('files', {uid: 'shares_a1', title: 'Beta', isAudio: false, share_id: 'AliceFile01', ...shared});
        await db_api.insertRecordIntoTable('files', {uid: 'shares_a2', title: 'Not shared', isAudio: false, user_uid: 'shares_alice'});
        await db_api.insertRecordIntoTable('playlists', {id: 'shares_ap', name: 'Alpha', audio_only: true, share_id: 'AliceList01', uids: [], ...shared});
        await db_api.insertRecordIntoTable('files', {uid: 'shares_b1', title: 'Of bob', isAudio: true, share_id: 'BobFile0001', sharingEnabled: true, user_uid: 'shares_bob'});
        await db_api.insertRecordIntoTable(burn_links.TABLE, burnLink('burn_old', {created: 1}));
        await db_api.insertRecordIntoTable(burn_links.TABLE, burnLink('burn_new', {created: 2, file_uid: null, playlist_id: 'shares_ap'}));
    });

    describe('the list', function() {
        it('has the caller\'s own: burn links, newest first, and then shares by title', async function() {
            const {links} = (await as('shares_alice', '/list').expect(200)).body;
            const owner = {user_uid: 'shares_alice'};
            assert.deepStrictEqual(links, [
                {type: 'playlist', title: 'Alpha', is_audio: true, ...owner, id: 'burn_new', burn: true, link_path: 's/burn/burn_new00000000000000', created: 2, expires: null},
                {type: 'file', title: 'Beta', is_audio: false, ...owner, id: 'burn_old', burn: true, link_path: 's/burn/burn_old00000000000000', created: 1, expires: null},
                {type: 'playlist', title: 'Alpha', is_audio: true, ...owner, id: 'shares_ap', burn: false, link_path: 's/AliceList01', created: null, expires: null},
                {type: 'file', title: 'Beta', is_audio: false, ...owner, id: 'shares_a1', burn: false, link_path: 's/AliceFile01', created: null, expires: null}
            ]);
            assert.deepStrictEqual(await titles('shares_bob'), ['Of bob']);
        });

        it('has everybody\'s for an administrator who asks, and for nobody else', async function() {
            assert.deepStrictEqual(await titles('shares_admin'), []);
            const {links} = (await as('shares_admin', '/list', {all: true}).expect(200)).body;
            // Everybody is also whoever another suite left a share of.
            assert.strictEqual(links.filter(link => ['shares_alice', 'shares_bob'].includes(link.user_uid)).length, 5);
            assert.strictEqual(links.find(link => link.id === 'shares_a1').user_name, 'Alice');
            // An account that is gone is still said by its uid.
            assert.strictEqual(links.find(link => link.id === 'shares_b1').user_name, 'shares_bob');

            await as('shares_alice', '/list', {all: true}).expect(403);
        });

        it('leaves out what no longer opens anything', async function() {
            await db_api.updateRecord('files', {uid: 'shares_a1'}, {share_expires: Date.now() - 1});
            await db_api.updateRecord(burn_links.TABLE, {uid: 'burn_new'}, {expires: Date.now() - 1});
            await db_api.updateRecord(burn_links.TABLE, {uid: 'burn_old'}, {slug: null, viewer: 'somebody'});
            await db_api.insertRecordIntoTable(burn_links.TABLE, burnLink('orphan', {file_uid: 'deleted'}));
            assert.deepStrictEqual(await titles('shares_alice'), ['Alpha']);
        });

        it('is of everything in single-user mode', async function() {
            settings.ytdl_multi_user_mode = false;
            const listed = await titles('nobody', {all: true});
            for (const title of ['Alpha', 'Beta', 'Of bob']) assert(listed.includes(title), title);
        });
    });

    describe('removing one', function() {
        it('turns a share off, and keeps its short link', async function() {
            await db_api.updateRecord('files', {uid: 'shares_a1'}, {share_expires: Date.now() + DAY_MS});
            await as('shares_alice', '/remove', {type: 'file', id: 'shares_a1', burn: false}).expect(200, {success: true});
            const record = await file('shares_a1');
            assert.deepStrictEqual([record.sharingEnabled, record.share_expires, record.share_id], [false, null, 'AliceFile01']);

            await as('shares_alice', '/remove', {type: 'playlist', id: 'shares_ap'}).expect(200, {success: true});
            assert.strictEqual((await db_api.getRecord('playlists', {id: 'shares_ap'})).sharingEnabled, false);
            // Its burn links are links of their own.
            assert.strictEqual((await titles('shares_alice')).length, 2);
        });

        it('deletes a burn link, and leaves the file as it is', async function() {
            await as('shares_alice', '/remove', {type: 'file', id: 'burn_old', burn: true}).expect(200, {success: true});
            assert(!await db_api.getRecord(burn_links.TABLE, {uid: 'burn_old'}));
            assert(await db_api.getRecord(burn_links.TABLE, {uid: 'burn_new'}));
            assert.strictEqual((await file('shares_a1')).sharingEnabled, true);
        });

        it('is for the owner and administrators', async function() {
            for (const link of [{type: 'file', id: 'shares_a1'}, {type: 'file', id: 'burn_old', burn: true}]) {
                await as('shares_bob', '/remove', link).expect(404);
                await as('shares_admin', '/remove', link).expect(200, {success: true});
            }
            assert.strictEqual((await file('shares_a1')).sharingEnabled, false);
            assert(!await db_api.getRecord(burn_links.TABLE, {uid: 'burn_old'}));
        });

        it('takes only an id, not a database operator', async function() {
            for (const link of [{type: 'file', id: {$ne: null}}, {type: 'file'}, {type: 'users', id: 'shares_alice'}, {id: 'shares_a1'}, {type: '__proto__', id: 'x'}]) {
                await as('shares_admin', '/remove', link).expect(400);
            }
            assert.strictEqual((await file('shares_a1')).sharingEnabled, true);
        });
    });

    describe('an expiry date', function() {
        it('ends a share when it passes, without waiting for the task', async function() {
            const opens = async () => [
                !!await auth_api.getUserVideo('shares_alice', 'shares_a1', true),
                !!await files_api.getPlaylist('shares_ap', 'shares_alice', true),
                (await share_links.resolveShareLink('AliceFile01')).includes('uuid=')
            ];
            for (const [expires, open] of [[null, true], [Date.now() + DAY_MS, true], [Date.now() - 1, false]]) {
                await db_api.updateRecord('files', {uid: 'shares_a1'}, {share_expires: expires});
                await db_api.updateRecord('playlists', {id: 'shares_ap'}, {share_expires: expires});
                assert.deepStrictEqual(await opens(), [open, open, open], `${expires}`);
            }
            // Only the share has ended. The owner still has their file.
            assert(await auth_api.getUserVideo('shares_alice', 'shares_a1'));
        });

        it('is the one asked for, up to the limit in Settings', function() {
            const soon = Date.now() + DAY_MS;
            const late = Date.now() + 100 * DAY_MS;
            const near = (expires, days) => assert(Math.abs(expires - (Date.now() + days * DAY_MS)) < 5000, `${expires}`);

            for (const off of [0, '0', '', null, undefined, -3, 'soon']) {
                settings.ytdl_share_expiry_days = off;
                assert.deepStrictEqual([share_links.limitExpiry(), share_links.limitExpiry(soon), share_links.limitExpiry(late)], [null, soon, late]);
            }
            // The environment gives it as text.
            for (const days of [30, '30']) {
                settings.ytdl_share_expiry_days = days;
                near(share_links.limitExpiry(), 30);
                near(share_links.limitExpiry(late), 30);
                assert.strictEqual(share_links.limitExpiry(soon), soon);
            }
            // Still a date.
            settings.ytdl_share_expiry_days = 1e300;
            assert(!Number.isNaN(new Date(share_links.limitExpiry()).getTime()));
        });

        it('is given to every link there is when a limit is set', async function() {
            const soon = Date.now() + DAY_MS;
            await db_api.updateRecord('files', {uid: 'shares_a1'}, {share_expires: soon});
            await db_api.updateRecord('files', {uid: 'shares_b1'}, {share_expires: Date.now() + 100 * DAY_MS});
            assert.strictEqual(await share_manager.applyExpiryLimit(), 0);

            settings.ytdl_share_expiry_days = 7;
            assert(await share_manager.applyExpiryLimit() >= 4);
            const limited = [await file('shares_b1'), await db_api.getRecord('playlists', {id: 'shares_ap'})].map(record => record.share_expires)
                .concat((await db_api.getRecords(burn_links.TABLE)).map(link => link.expires));
            for (const expires of limited) assert(Math.abs(expires - (Date.now() + 7 * DAY_MS)) < 5000);
            assert.strictEqual((await file('shares_a1')).share_expires, soon);
            assert(!(await file('shares_a2')).share_expires);

            // Again, as at every start, moves nothing.
            assert.strictEqual(await share_manager.applyExpiryLimit(), 0);
            assert.strictEqual((await file('shares_b1')).share_expires, limited[0]);
        });
    });

    describe('the task', function() {
        it('clears away what has expired, and burn links with nothing to open', async function() {
            const past = Date.now() - 1;
            await db_api.updateRecord('files', {uid: 'shares_a1'}, {share_expires: past});
            await db_api.updateRecord(burn_links.TABLE, {uid: 'burn_new'}, {expires: past});
            await db_api.insertRecordIntoTable(burn_links.TABLE, burnLink('orphan', {file_uid: 'deleted'}));
            await db_api.insertRecordIntoTable(burn_links.TABLE, burnLink('orphan_too', {file_uid: null, playlist_id: 'deleted'}));
            await db_api.insertRecordIntoTable(burn_links.TABLE, burnLink('watched', {slug: null, viewer: 'one', expires: past}));
            await db_api.insertRecordIntoTable(burn_links.TABLE, burnLink('watching', {slug: null, viewer: 'two', expires: Date.now() + DAY_MS}));

            await share_manager.removeExpired();

            const record = await file('shares_a1');
            assert.deepStrictEqual([record.sharingEnabled, record.share_expires], [false, null]);
            assert.strictEqual((await file('shares_b1')).sharingEnabled, true);
            assert.deepStrictEqual((await db_api.getRecords(burn_links.TABLE)).map(link => link.uid).sort(), ['burn_old', 'watching']);
        });
    });

    describe('a restored backup', function() {
        const uids = async () => (await db_api.getRecords(burn_links.TABLE)).map(link => link.uid).sort();

        it('does not bring back a burn link that has been used, or deleted, since', async function() {
            await db_api.insertRecordIntoTable(burn_links.TABLE, burnLink('burn_deleted'));
            const backup = (await db_api.getRecords(burn_links.TABLE)).map(link => ({...link}));
            await db_api.updateRecord(burn_links.TABLE, {uid: 'burn_old'}, {slug: null, viewer: 'somebody'});
            await db_api.removeRecord(burn_links.TABLE, {uid: 'burn_deleted'});

            const success = await share_manager.keepBurnedLinksGone(async () => {
                await db_api.removeAllRecords(burn_links.TABLE);
                await db_api.insertRecordsIntoTable(burn_links.TABLE, backup);
                return true;
            });
            assert.strictEqual(success, true);
            assert.deepStrictEqual(await uids(), ['burn_new']);
        });

        it('changes nothing when it could not be restored', async function() {
            assert.strictEqual(await share_manager.keepBurnedLinksGone(async () => false), false);
            assert.deepStrictEqual(await uids(), ['burn_new', 'burn_old']);
        });
    });
});
