const assert = require('assert');
const path = require('path');
const { createRouteHarness } = require('./helpers/app-routes');

const real_spotify = require(path.join(__dirname, '..', 'spotify'));

// Objects made inside the app's context are not deep-equal to the test's own.
const plain = value => JSON.parse(JSON.stringify(value));

const PLAYLIST_ID = '37i9dQZF1DXcBWIGoYBM5M';
const PLAYLIST_URL = `https://open.spotify.com/playlist/${PLAYLIST_ID}?si=abc`;

describe('Spotify playlist routes', function() {
    let harness;
    let fetched;
    let fetch_error;
    let existing_sync;
    let saved;
    let runs;
    let task;

    const playlist = {
        id: PLAYLIST_ID, url: `https://open.spotify.com/playlist/${PLAYLIST_ID}`, name: 'Today’s Top Hits', owner: 'Spotify',
        cover_url: 'https://i.scdn.co/image/large', listed: 2, total: 2, complete: true,
        tracks: [{id: 'a', title: 'One'}, {id: 'b', title: 'Two'}]
    };

    beforeEach(function() {
        fetched = [];
        fetch_error = null;
        existing_sync = null;
        saved = [];
        runs = [];
        task = {key: 'spotify_playlist_sync-1', running: false, confirming: false};
        harness = createRouteHarness({ dependencies: {
            './spotify': {
                ...real_spotify,
                fetchPlaylist: async (spotify_id) => {
                    fetched.push(spotify_id);
                    if (fetch_error) throw fetch_error;
                    return playlist;
                },
                findSync: async (spotify_id, user_uid) => {
                    assert.strictEqual(spotify_id, PLAYLIST_ID);
                    return existing_sync && existing_sync.user_uid === user_uid ? existing_sync : null;
                },
                createOrUpdateSync: async (read_playlist, type, user_uid) => {
                    saved.push({read_playlist, type, user_uid});
                    const sync = {uid: 'sync-1', url: read_playlist.url, name: read_playlist.name, type, user_uid};
                    return {sync, created: !existing_sync};
                }
            },
            './tasks': {
                setupTasks: async () => {},
                ensureSyncTask: async (sync_api, sync) => `spotify_playlist_${sync.uid}`,
                executeRun: async (task_key) => { runs.push(task_key); },
                getTaskDefinition: () => ({runInBackground: true})
            },
            './db': {
                initialize() {},
                getRecord: async (table, filter) => {
                    assert.deepStrictEqual(plain([table, filter]), ['tasks', {key: 'spotify_playlist_sync-1'}]);
                    return task;
                }
            }
        }});
    });

    afterEach(function() { if (harness) harness.close(); });

    const post = (route, body, user = null) => harness.request('post', route, {body, user, setTimeout() {}});

    it('reads a pasted playlist for the dialog, with the sync this user already has of it', async function() {
        const {res} = await post('/api/getSpotifyPlaylist', {url: PLAYLIST_URL});
        assert.strictEqual(res.statusCode, 200);
        assert.deepStrictEqual(plain(res.body), {
            success: true,
            playlist: {id: PLAYLIST_ID, url: playlist.url, name: 'Today’s Top Hits', owner: 'Spotify', cover_url: playlist.cover_url,
                track_count: 2, total: 2, complete: true},
            sync: null
        });
        assert.deepStrictEqual(fetched, [PLAYLIST_ID]);

        existing_sync = {uid: 'sync-1', url: playlist.url, name: 'Today’s Top Hits', type: 'video', user_uid: 'alice', playlist_id: 'p1'};
        const mine = await post('/api/getSpotifyPlaylist', {url: PLAYLIST_URL}, {uid: 'alice'});
        assert.strictEqual(mine.res.body.sync.type, 'video');
        const theirs = await post('/api/getSpotifyPlaylist', {url: PLAYLIST_URL}, {uid: 'bob'});
        assert.strictEqual(theirs.res.body.sync, null);
    });

    it('turns down a link that is not a Spotify playlist, before asking Spotify', async function() {
        for (const url of ['https://www.youtube.com/playlist?list=PL1', `https://open.spotify.com/album/${PLAYLIST_ID}`, null]) {
            assert.strictEqual((await post('/api/getSpotifyPlaylist', {url})).res.statusCode, 400);
            assert.strictEqual((await post('/api/syncSpotifyPlaylist', {url, type: 'audio'})).res.statusCode, 400);
        }
        assert.deepStrictEqual(fetched, []);
    });

    it('passes on what Spotify said when the playlist cannot be read, and hides anything else', async function() {
        fetch_error = new real_spotify.SpotifyPlaylistError('Spotify has no public playlist at that link. A private playlist cannot be read.');
        let {res} = await post('/api/getSpotifyPlaylist', {url: PLAYLIST_URL});
        assert.deepStrictEqual(plain(res.body), {success: false, error: fetch_error.message});
        ({res} = await post('/api/syncSpotifyPlaylist', {url: PLAYLIST_URL, type: 'audio'}));
        assert.deepStrictEqual(plain(res.body), {success: false, error: fetch_error.message});
        assert.deepStrictEqual(saved, []);

        fetch_error = new TypeError('Cannot read properties of undefined');
        ({res} = await post('/api/getSpotifyPlaylist', {url: PLAYLIST_URL}));
        assert.strictEqual(res.body.success, false);
        assert.doesNotMatch(res.body.error, /undefined/);
        assert(harness.messages.some(([level, message]) => level === 'error' && /Cannot read properties/.test(message)));
    });

    it('syncs a playlist as audio or video and runs its task now', async function() {
        assert.strictEqual((await post('/api/syncSpotifyPlaylist', {url: PLAYLIST_URL, type: 'flac'})).res.statusCode, 400);
        assert.deepStrictEqual(fetched, []);

        const {res} = await post('/api/syncSpotifyPlaylist', {url: PLAYLIST_URL, type: 'audio'}, {uid: 'alice'});
        assert.strictEqual(res.body.success, true);
        assert.strictEqual(res.body.created, true);
        assert.strictEqual(res.body.already_running, false);
        assert.strictEqual(res.body.task_key, 'spotify_playlist_sync-1');
        assert.strictEqual(res.body.playlist.track_count, 2);
        assert.strictEqual(res.body.sync.type, 'audio');
        assert.deepStrictEqual(saved.map(entry => [entry.read_playlist.id, entry.type, entry.user_uid]), [[PLAYLIST_ID, 'audio', 'alice']]);
        assert.deepStrictEqual(runs, ['spotify_playlist_sync-1']);
    });

    it('does not start a second run of a sync already running', async function() {
        existing_sync = {uid: 'sync-1', user_uid: null};
        task.running = true;
        const {res} = await post('/api/syncSpotifyPlaylist', {url: PLAYLIST_URL, type: 'video'});
        assert.strictEqual(res.body.created, false);
        assert.strictEqual(res.body.already_running, true);
        assert.deepStrictEqual(runs, []);
    });

    it('lists a synced playlist\'s task with its sync, and whose library it fills', async function() {
        harness.close();
        harness = createRouteHarness({ config: {ytdl_multi_user_mode: true}, dependencies: {
            './spotify': {...real_spotify, getSyncSummaries: async () => [{uid: 'sync-1', url: playlist.url, name: 'Mix', type: 'video', user_uid: 'alice'}]},
            './db': {initialize() {}, getRecords: async (table) => table === 'tasks'
                ? [{key: 'backup_local_db', schedule: null}, {key: 'spotify_playlist_sync-1', schedule: null}, {key: 'spotify_playlist_gone', schedule: null}]
                : [{uid: 'alice', name: 'Alice'}]}
        }});
        const {res} = await harness.request('post', '/api/getTasks', {body: {}});
        const [backup, synced, orphan] = plain(res.body.tasks);
        assert.strictEqual(backup.spotify, undefined);
        assert.deepStrictEqual(synced.spotify, {uid: 'sync-1', url: playlist.url, name: 'Mix', type: 'video', cover_url: null,
            playlist_id: null, user_uid: 'alice', user_name: 'Alice'});
        assert.strictEqual(orphan.spotify, undefined);
    });

    it('sends a Spotify playlist given as a download to the sync instead', async function() {
        const {res} = await post('/api/downloadFile', {url: PLAYLIST_URL, type: 'audio'});
        assert.strictEqual(res.statusCode, 400);
        assert.match(res.body.error, /syncSpotifyPlaylist/);
    });
});

describe('A synced playlist in the player', function() {
    let harness;
    let excluded;
    let asked;
    const stored = {
        synced: {id: 'p-synced', name: 'Road trip', uids: ['f1'], source_spotify_uid: 'sync-1'},
        music: {id: 'p-music', name: 'Chill', uids: ['f1'], source_youtube_uid: 'yt-1'},
        plain: {id: 'p-plain', name: 'Mix', uids: ['f1']}
    };

    beforeEach(function() {
        excluded = true;
        asked = [];
        harness = createRouteHarness({ dependencies: {
            './files': {
                ...require(path.join(__dirname, '..', 'files')),
                getPlaylist: async (playlist_id) => stored[playlist_id.slice(2)] || null,
                getVideosByUIDs: async () => [],
                attachFileChaptersCollection: file_objs => file_objs
            },
            // Which playlists the task leaves out is the comments module's to say, and tested there.
            './comments': {...require(path.join(__dirname, '..', 'comments')), excludesPlaylist: async (playlist) => {
                asked.push(playlist ? playlist.id : null);
                return excluded && !!playlist && !!(playlist.source_spotify_uid || playlist.source_youtube_uid);
            }}
        }});
    });

    afterEach(function() { if (harness) harness.close(); });

    const getPlaylist = async (playlist_id) => (await harness.request('post', '/api/getPlaylist',
        {body: {playlist_id, include_file_metadata: true}})).res.body;

    it('is left out of comments, and so plays as music, only while Retrieve comments leaves its playlists out', async function() {
        assert.strictEqual((await getPlaylist('p-synced')).comments_excluded, true);
        assert.strictEqual((await getPlaylist('p-music')).comments_excluded, true);
        assert.strictEqual((await getPlaylist('p-plain')).comments_excluded, false);
        assert.deepStrictEqual(plain(await getPlaylist('p-missing')), {playlist: null, file_objs: [], comments_excluded: false, success: false});
        assert.deepStrictEqual(asked, ['p-synced', 'p-music', 'p-plain', null]);

        excluded = false;
        assert.strictEqual((await getPlaylist('p-synced')).comments_excluded, false);
        assert.strictEqual((await getPlaylist('p-music')).comments_excluded, false);
    });
});
