const assert = require('assert');
const path = require('path');
const { createRouteHarness } = require('./helpers/app-routes');

const real_youtube = require(path.join(__dirname, '..', 'youtube-playlist'));
const real_spotify = require(path.join(__dirname, '..', 'spotify'));

// Objects made inside the app's context are not deep-equal to the test's own.
const plain = value => JSON.parse(JSON.stringify(value));

const PLAYLIST_ID = 'PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI';
const PLAYLIST_URL = `https://www.youtube.com/watch?v=fOT0BUpITw8&list=${PLAYLIST_ID}&index=2`;

describe('YouTube playlist routes', function() {
    let harness;
    let fetched;
    let fetch_error;
    let existing_sync;
    let saved;
    let ensured;
    let runs;
    let task;

    const playlist = {
        id: PLAYLIST_ID, url: `https://www.youtube.com/playlist?list=${PLAYLIST_ID}`, name: 'Popular Music Videos', owner: 'Music',
        cover_url: 'https://i.ytimg.com/large.jpg', listed: 3, total: 3, complete: true,
        tracks: [{id: 'a'}, {id: 'b'}, {id: 'c', unavailable: true}]
    };

    beforeEach(function() {
        fetched = [];
        fetch_error = null;
        existing_sync = null;
        saved = [];
        ensured = [];
        runs = [];
        task = {key: 'youtube_playlist_sync-1', running: false, confirming: false};
        harness = createRouteHarness({ dependencies: {
            './youtube-playlist': {
                ...real_youtube,
                fetchPlaylist: async (playlist_id) => {
                    fetched.push(playlist_id);
                    if (fetch_error) throw fetch_error;
                    return playlist;
                },
                findSync: async (playlist_id, user_uid) => {
                    assert.strictEqual(playlist_id, PLAYLIST_ID);
                    return existing_sync && existing_sync.user_uid === user_uid ? existing_sync : null;
                },
                createOrUpdateSync: async (read_playlist, type, user_uid, link) => {
                    saved.push({read_playlist, type, user_uid, link});
                    const sync = {uid: 'sync-1', url: read_playlist.url, name: read_playlist.name, type, user_uid};
                    return {sync, created: !existing_sync};
                }
            },
            './tasks': {
                setupTasks: async () => {},
                ensureSyncTask: async (sync_api, sync) => {
                    ensured.push(sync_api.SOURCE.key);
                    return sync_api.taskKeyFor(sync.uid);
                },
                executeRun: async (task_key) => { runs.push(task_key); },
                getTaskDefinition: () => ({runInBackground: true}),
                isSyncTask: () => true,
                removeSyncTask: async (task_key) => { runs.push(`removed ${task_key}`); return true; }
            },
            './db': {
                initialize() {},
                getRecord: async (table, filter) => {
                    assert.deepStrictEqual(plain([table, filter]), ['tasks', {key: 'youtube_playlist_sync-1'}]);
                    return task;
                }
            }
        }});
    });

    afterEach(function() { if (harness) harness.close(); });

    const post = (route, body, user = null) => harness.request('post', route, {body, user, setTimeout() {}});

    it('reads a playlist for the dialog, from a link to a video in it, with the sync this user already has of it', async function() {
        const {res} = await post('/api/getYouTubePlaylist', {url: PLAYLIST_URL});
        assert.strictEqual(res.statusCode, 200);
        assert.deepStrictEqual(plain(res.body), {
            success: true,
            playlist: {id: PLAYLIST_ID, url: playlist.url, name: 'Popular Music Videos', owner: 'Music', cover_url: playlist.cover_url,
                track_count: 3, total: 3, complete: true},
            sync: null
        });
        assert.deepStrictEqual(fetched, [PLAYLIST_ID]);

        existing_sync = {uid: 'sync-1', url: playlist.url, name: 'Popular Music Videos', type: 'audio', user_uid: 'alice', playlist_id: 'p1'};
        const mine = await post('/api/getYouTubePlaylist', {url: PLAYLIST_URL}, {uid: 'alice'});
        assert.strictEqual(mine.res.body.sync.type, 'audio');
        const theirs = await post('/api/getYouTubePlaylist', {url: PLAYLIST_URL}, {uid: 'bob'});
        assert.strictEqual(theirs.res.body.sync, null);
    });

    it('turns down a link with no YouTube playlist in it, before asking yt-dlp', async function() {
        for (const url of ['https://www.youtube.com/watch?v=fOT0BUpITw8', 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M', null]) {
            const read = await post('/api/getYouTubePlaylist', {url});
            assert.strictEqual(read.res.statusCode, 400);
            assert.match(read.res.body.error, /not a YouTube playlist link/);
            assert.strictEqual((await post('/api/syncYouTubePlaylist', {url, type: 'audio'})).res.statusCode, 400);
        }
        assert.deepStrictEqual(fetched, []);
    });

    it('passes on why the playlist could not be read, and hides anything else', async function() {
        fetch_error = new real_youtube.YouTubePlaylistError('A Mix is different every time it is opened, so it cannot be synced. Download it once instead.');
        let {res} = await post('/api/getYouTubePlaylist', {url: PLAYLIST_URL});
        assert.deepStrictEqual(plain(res.body), {success: false, error: fetch_error.message});
        ({res} = await post('/api/syncYouTubePlaylist', {url: PLAYLIST_URL, type: 'video'}));
        assert.deepStrictEqual(plain(res.body), {success: false, error: fetch_error.message});
        assert.deepStrictEqual(saved, []);

        fetch_error = new TypeError('Cannot read properties of undefined');
        ({res} = await post('/api/getYouTubePlaylist', {url: PLAYLIST_URL}));
        assert.strictEqual(res.body.success, false);
        assert.doesNotMatch(res.body.error, /undefined/);
        assert(harness.messages.some(([level, message]) => level === 'error' && /Reading a YouTube playlist failed/.test(message)));
    });

    it('syncs a playlist as audio or video with the YouTube source, and runs its task now', async function() {
        assert.strictEqual((await post('/api/syncYouTubePlaylist', {url: PLAYLIST_URL, type: 'flac'})).res.statusCode, 400);
        assert.deepStrictEqual(fetched, []);

        const {res} = await post('/api/syncYouTubePlaylist', {url: PLAYLIST_URL, type: 'video'}, {uid: 'alice'});
        assert.strictEqual(res.body.success, true);
        assert.strictEqual(res.body.created, true);
        assert.strictEqual(res.body.already_running, false);
        assert.strictEqual(res.body.task_key, 'youtube_playlist_sync-1');
        assert.strictEqual(res.body.playlist.track_count, 3);
        assert.strictEqual(res.body.sync.type, 'video');
        // The link goes with it, which tells a YouTube Music playlist.
        assert.deepStrictEqual(saved.map(entry => [entry.read_playlist.id, entry.type, entry.user_uid, entry.link]),
            [[PLAYLIST_ID, 'video', 'alice', PLAYLIST_URL]]);
        assert.deepStrictEqual(ensured, ['youtube']);
        assert.deepStrictEqual(runs, ['youtube_playlist_sync-1']);
    });

    it('does not start a second run of a sync already running', async function() {
        existing_sync = {uid: 'sync-1', user_uid: null};
        task.running = true;
        const {res} = await post('/api/syncYouTubePlaylist', {url: PLAYLIST_URL, type: 'audio'});
        assert.strictEqual(res.body.created, false);
        assert.strictEqual(res.body.already_running, true);
        assert.deepStrictEqual(runs, []);
    });

    it('still downloads a playlist once when asked through downloadFile', async function() {
        harness.close();
        const queued = [];
        harness = createRouteHarness({ dependencies: {
            './downloader': {createDownloads: async (url, type) => { queued.push([url, type]); return [{uid: 'd1', url, type}]; }}
        }});
        const url = `https://www.youtube.com/playlist?list=${PLAYLIST_ID}`;
        const {res} = await post('/api/downloadFile', {url, type: 'video'});
        assert.strictEqual(res.statusCode, 200);
        assert.deepStrictEqual(queued, [[url, 'video']]);
        assert.deepStrictEqual(fetched, []);
    });

    it('stops a YouTube sync only through its own route', async function() {
        let {res} = await post('/api/removeYouTubeSync', {task_key: 'spotify_playlist_sync-1'});
        assert.strictEqual(res.body.success, false);
        ({res} = await post('/api/removeSpotifySync', {task_key: 'youtube_playlist_sync-1'}));
        assert.strictEqual(res.body.success, false);
        assert.deepStrictEqual(runs, []);

        ({res} = await post('/api/removeYouTubeSync', {task_key: 'youtube_playlist_sync-1'}));
        assert.strictEqual(res.body.success, true);
        assert.deepStrictEqual(runs, ['removed youtube_playlist_sync-1']);
    });
});

describe('Synced playlists on the Tasks page', function() {
    it('lists each sync\'s task with its sync under its source, and whose library it fills', async function() {
        const youtube_url = `https://www.youtube.com/playlist?list=${PLAYLIST_ID}`;
        const harness = createRouteHarness({ config: {ytdl_multi_user_mode: true}, dependencies: {
            './youtube-playlist': {...real_youtube, getSyncSummaries: async () => [{uid: 'yt-1', url: youtube_url, name: 'Favorites', type: 'audio', user_uid: 'bob'}]},
            './spotify': {...real_spotify, getSyncSummaries: async () => [{uid: 'sp-1', url: 'https://open.spotify.com/playlist/x', name: 'Mix', type: 'video', user_uid: 'alice'}]},
            './db': {initialize() {}, getRecords: async (table) => table === 'tasks'
                ? [{key: 'backup_local_db', schedule: null}, {key: 'spotify_playlist_sp-1', schedule: null}, {key: 'youtube_playlist_yt-1', schedule: null},
                    {key: 'youtube_playlist_gone', schedule: null}]
                : [{uid: 'alice', name: 'Alice'}, {uid: 'bob', name: 'Bob'}]}
        }});
        try {
            const {res} = await harness.request('post', '/api/getTasks', {body: {}});
            const [backup, spotify, youtube, orphan] = plain(res.body.tasks);
            assert.strictEqual(backup.spotify, undefined);
            assert.strictEqual(backup.youtube, undefined);
            assert.strictEqual(spotify.spotify.name, 'Mix');
            assert.strictEqual(spotify.youtube, undefined);
            assert.deepStrictEqual(youtube.youtube, {uid: 'yt-1', url: youtube_url, name: 'Favorites', type: 'audio', cover_url: null,
                playlist_id: null, user_uid: 'bob', user_name: 'Bob'});
            assert.strictEqual(youtube.spotify, undefined);
            assert.strictEqual(orphan.youtube, undefined);
        } finally {
            harness.close();
        }
    });
});
