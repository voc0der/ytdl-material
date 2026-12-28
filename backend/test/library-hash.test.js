const { assert, db_api, uuid } = require('./test-shared');
const library_hash = require('../library-hash');

describe('Library hash', function() {
    const prefix = 'library-hash-' + uuid();
    const owner = prefix + '-owner';
    const file_uid = prefix + '-file';
    const second_uid = prefix + '-second';
    const playlist_id = prefix + '-playlist';
    const sub_id = prefix + '-sub';

    async function cleanUp() {
        await db_api.removeAllRecords('files', {user_uid: owner});
        await db_api.removeAllRecords('playlists', {id: playlist_id});
        await db_api.removeAllRecords('subscriptions', {id: sub_id});
        await db_api.removeAllRecords('users', {uid: owner});
    }

    beforeEach(async function() {
        await cleanUp();
        await db_api.insertRecordIntoTable('users', {uid: owner, name: 'Owner', passhash: 'not-a-real-hash', role: 'user', library_shared: false});
        await db_api.insertRecordIntoTable('files', {
            uid: file_uid, user_uid: owner, title: 'First', description: 'Words', isAudio: false, duration: 60,
            registered: 1, category: {uid: 'c1', name: 'Science'}, local_view_count: 0, favorite: false
        });
        await db_api.insertRecordIntoTable('files', {uid: second_uid, user_uid: owner, title: 'Second', isAudio: false, registered: 2});
        await db_api.insertRecordIntoTable('playlists', {id: playlist_id, user_uid: owner, name: 'Mix', uids: [file_uid, second_uid]});
        await db_api.insertRecordIntoTable('subscriptions', {id: sub_id, user_uid: owner, name: 'Channel', isPlaylist: false, downloading: false});
    });

    after(cleanUp);

    async function changes(change) {
        const before = await library_hash.compute();
        await change();
        return before !== await library_hash.compute();
    }

    it('is a SHA-256 digest that does not change by itself', async function() {
        const hash = await library_hash.compute();

        assert.match(hash, /^[0-9a-f]{64}$/);
        assert.equal(await library_hash.compute(), hash);
    });

    it('moves when files are added, edited or removed', async function() {
        assert(await changes(() => db_api.updateRecord('files', {uid: file_uid}, {title: 'Renamed'})));
        assert(await changes(() => db_api.updateRecord('files', {uid: file_uid}, {thumbnail_updated_at: Date.now()})));
        assert(await changes(() => db_api.insertRecordIntoTable('files', {uid: prefix + '-third', user_uid: owner, title: 'Third'})));
        assert(await changes(() => db_api.removeRecord('files', {uid: second_uid})));
    });

    it('moves when a playlist is reordered, a subscription renamed, or sharing changes', async function() {
        assert(await changes(() => db_api.updateRecord('playlists', {id: playlist_id}, {uids: [second_uid, file_uid]})));
        assert(await changes(() => db_api.updateRecord('subscriptions', {id: sub_id}, {name: 'Renamed channel'})));
        assert(await changes(() => db_api.updateRecord('users', {uid: owner}, {library_shared: true})));
        assert(await changes(() => db_api.removeRecord('users', {uid: owner})));
    });

    it('stays put for view counts, favorites, Watch later and subscription refreshes', async function() {
        assert(!await changes(() => db_api.updateRecord('files', {uid: file_uid}, {local_view_count: 7})));
        assert(!await changes(() => db_api.updateRecord('files', {uid: file_uid}, {favorite: true})));
        assert(!await changes(() => db_api.updateRecord('files', {uid: file_uid}, {watch_later: true})));
        assert(!await changes(() => db_api.updateRecord('subscriptions', {id: sub_id}, {downloading: true, refresh_status: {state: 'checking'}})));
        assert(!await changes(() => db_api.updateRecord('users', {uid: owner}, {permissions: ['filemanager']})));
    });

    it('does not depend on the order keys come back in', function() {
        assert.deepEqual(
            JSON.stringify(library_hash.canonical({b: 1, a: {d: [2, {z: 1, y: undefined}], c: 3}})),
            JSON.stringify({a: {c: 3, d: [2, {y: null, z: 1}]}, b: 1}));
    });
});
