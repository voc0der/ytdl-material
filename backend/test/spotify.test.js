const crypto = require('crypto');
const { assert, fs, path, uuid, db_api, downloader_api, useTemporaryMediaRoots } = require('./test-shared');

const spotify_api = require('../spotify');
const tasks_api = require('../tasks');
const playlist_sync = require('../playlist-sync');

const PLAYLIST_ID = '37i9dQZF1DXcBWIGoYBM5M';

const trackId = (n) => `T${String(n).padStart(21, '0')}`;
const track = (n, overrides = {}) => ({id: trackId(n), title: `Song ${n}`, artist: `Artist ${n}`, duration_ms: 200000, ...overrides});

function embedPage(id, {name = 'Mix', tracks = [], extra = []} = {}) {
    const trackList = tracks.map(item => ({uri: `spotify:track:${item.id}`, title: item.title, subtitle: item.artist, duration: item.duration_ms}));
    const next_data = {props: {pageProps: {state: {data: {entity: {
        type: 'playlist', id, name, subtitle: 'Someone',
        coverArt: {sources: [{url: 'https://i.scdn.co/image/small', width: 64}, {url: 'https://i.scdn.co/image/large', width: 640}]},
        trackList: [...trackList, ...extra]
    }}}}}};
    return `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(next_data)}</script></body></html>`;
}

const scanOf = (tracks, {complete = true, name = 'Mix', total = tracks.length} = {}) => ({
    id: PLAYLIST_ID, url: spotify_api.playlistUrl(PLAYLIST_ID), name, owner: 'Someone', cover_url: null,
    listed: tracks.length, total, complete, tracks
});

const videoIdFor = (text) => crypto.createHash('md5').update(text).digest('base64url').slice(0, 11);

describe('Spotify playlists', function() {
    describe('Reading links', function() {
        it('finds the playlist in every form of link', function() {
            for (const link of [
                `https://open.spotify.com/playlist/${PLAYLIST_ID}`,
                `https://open.spotify.com/playlist/${PLAYLIST_ID}?si=abc123`,
                `https://open.spotify.com/intl-de/playlist/${PLAYLIST_ID}`,
                `https://open.spotify.com/embed/playlist/${PLAYLIST_ID}`,
                `https://open.spotify.com/user/playlist/playlist/${PLAYLIST_ID}`,
                `open.spotify.com/playlist/${PLAYLIST_ID}`,
                `  http://play.spotify.com/playlist/${PLAYLIST_ID}  `,
                `spotify:playlist:${PLAYLIST_ID}`,
                `spotify:user:someone:playlist:${PLAYLIST_ID}`
            ]) {
                assert.strictEqual(spotify_api.parsePlaylistId(link), PLAYLIST_ID, link);
            }
        });

        it('turns down anything that is not a Spotify playlist', function() {
            for (const link of [
                `https://open.spotify.com/album/${PLAYLIST_ID}`,
                `https://open.spotify.com/track/${PLAYLIST_ID}`,
                `https://example.com/playlist/${PLAYLIST_ID}`,
                `https://open.spotify.com.example.com/playlist/${PLAYLIST_ID}`,
                'https://open.spotify.com/playlist/tooShort',
                `ftp://open.spotify.com/playlist/${PLAYLIST_ID}`,
                `javascript:alert(1)//open.spotify.com/playlist/${PLAYLIST_ID}`,
                'https://www.youtube.com/playlist?list=PL123',
                '', null, 42
            ]) {
                assert.strictEqual(spotify_api.parsePlaylistId(link), null, String(link));
            }
        });
    });

    describe('Reading a playlist', function() {
        it('reads the tracks the embed player lists, once each', function() {
            const html = embedPage(PLAYLIST_ID, {name: 'Today’s Top Hits', tracks: [track(1), track(2), track(1)],
                extra: [{uri: 'spotify:episode:abc', title: 'A podcast'}, {uri: 'spotify:local:::Mine:120', title: 'Mine'}]});
            const playlist = spotify_api.parseEmbedPage(html, PLAYLIST_ID);

            assert.strictEqual(playlist.name, 'Today’s Top Hits');
            assert.strictEqual(playlist.url, `https://open.spotify.com/playlist/${PLAYLIST_ID}`);
            assert.strictEqual(playlist.cover_url, 'https://i.scdn.co/image/large');
            // Every entry counts toward its length, the episode and local file included.
            assert.strictEqual(playlist.listed, 5);
            assert.deepStrictEqual(playlist.tracks.map(item => item.id), [trackId(1), trackId(2)]);
            assert.deepStrictEqual(playlist.tracks[0], {id: trackId(1), title: 'Song 1', artist: 'Artist 1', duration_ms: 200000});
        });

        it('says plainly when there is no public playlist, or a page it cannot read', function() {
            const not_found = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({props: {pageProps: {status: 404}}})}</script>`;
            assert.throws(() => spotify_api.parseEmbedPage(not_found, PLAYLIST_ID), /no public playlist/);
            assert.throws(() => spotify_api.parseEmbedPage('<html>nothing here</html>', PLAYLIST_ID), /cannot read/);
            assert.throws(() => spotify_api.parseEmbedPage(not_found.replace('404', '500'), PLAYLIST_ID), /cannot read/);
            assert.throws(() => spotify_api.parseEmbedPage('<script id="__NEXT_DATA__" type="application/json">{oops</script>', PLAYLIST_ID), /cannot read/);
            assert.throws(() => spotify_api.parseEmbedPage(embedPage('0000000000000000000000'), PLAYLIST_ID), /different playlist/);
        });

        describe('whether the whole playlist was read', function() {
            const original_http = spotify_api.http;
            afterEach(function() { spotify_api.http = original_http; });

            function serve(tracks, track_count) {
                const requested = [];
                spotify_api.http = {get: async (url) => {
                    requested.push(url);
                    if (url.includes('/embed/')) return {status: 200, data: embedPage(PLAYLIST_ID, {tracks})};
                    if (track_count === 'fails') throw new Error('socket hang up');
                    return {status: 200, data: track_count === null ? '<html></html>' : `<meta name="music:song_count" content="${track_count}"/>`};
                }};
                return requested;
            }
            const many = (count) => Array.from({length: count}, (_, index) => track(index + 1));

            it('is complete when it lists as many tracks as the playlist has', async function() {
                const requested = serve(many(50), 50);
                const playlist = await spotify_api.fetchPlaylist(PLAYLIST_ID);
                assert.strictEqual(playlist.complete, true);
                assert.strictEqual(playlist.total, 50);
                assert.deepStrictEqual(requested, [
                    `https://open.spotify.com/embed/playlist/${PLAYLIST_ID}`,
                    `https://open.spotify.com/playlist/${PLAYLIST_ID}`
                ]);
            });

            it('is partial when the embed stops at 100 of a longer playlist', async function() {
                serve(many(100), 150);
                const playlist = await spotify_api.fetchPlaylist(PLAYLIST_ID);
                assert.strictEqual(playlist.complete, false);
                assert.strictEqual(playlist.total, 150);
            });

            it('goes by the embed\'s limit when the playlist does not say how long it is', async function() {
                serve(many(100), null);
                assert.strictEqual((await spotify_api.fetchPlaylist(PLAYLIST_ID)).complete, false);
                serve(many(40), 'fails');
                const playlist = await spotify_api.fetchPlaylist(PLAYLIST_ID);
                assert.strictEqual(playlist.complete, true);
                assert.strictEqual(playlist.total, null);
            });

            it('fails with Spotify\'s answer when the playlist cannot be read', async function() {
                spotify_api.http = {get: async () => ({status: 404, data: ''})};
                await assert.rejects(spotify_api.fetchPlaylist(PLAYLIST_ID), spotify_api.SpotifyPlaylistError);
                spotify_api.http = {get: async () => ({status: 503, data: ''})};
                await assert.rejects(spotify_api.fetchPlaylist(PLAYLIST_ID), /HTTP 503/);
                spotify_api.http = {get: async () => { throw new Error('getaddrinfo ENOTFOUND'); }};
                await assert.rejects(spotify_api.fetchPlaylist(PLAYLIST_ID), /Could not reach Spotify: getaddrinfo ENOTFOUND/);
                await assert.rejects(spotify_api.fetchPlaylist('../../etc'), /not a Spotify playlist/);
            });
        });
    });

    describe('Finding a track on YouTube', function() {
        it('looks for a song on YouTube Music for audio, and a video on YouTube for video', function() {
            const song = track(1, {title: 'Flower In A Hurricane', artist: 'Justice, Tame Impala'});
            assert.deepStrictEqual(spotify_api.searchTargetFor(song, 'audio'),
                {target: 'https://music.youtube.com/search?q=Justice%20Flower%20In%20A%20Hurricane#songs', max_items: 5});
            assert.deepStrictEqual(spotify_api.searchTargetFor(song, 'video'),
                {target: 'ytsearch5:Justice - Flower In A Hurricane', max_items: null});
            assert.strictEqual(spotify_api.watchUrlFor('abcdefghijk', 'audio'), 'https://music.youtube.com/watch?v=abcdefghijk');
            assert.strictEqual(spotify_api.watchUrlFor('abcdefghijk', 'video'), 'https://www.youtube.com/watch?v=abcdefghijk');
        });

        it('takes the first result that could be the song', function() {
            const song = track(1, {duration_ms: 211000});
            const entries = [
                {id: 'not-an-id'},
                {id: 'loop0000000', duration: 3600},
                {id: 'short000000', duration: 30},
                {id: 'official000', duration: 253},
                {id: 'lyrics00000', duration: 211}
            ];
            // A music video running longer than the song still counts.
            assert.strictEqual(spotify_api.pickEntry(entries, song).id, 'official000');
            assert.strictEqual(spotify_api.pickEntry([{id: 'nolength000'}], song).id, 'nolength000');
            assert.strictEqual(spotify_api.pickEntry([{id: 'loop0000000', duration: 3600}], song), null);
            assert.strictEqual(spotify_api.pickEntry([], song), null);
        });
    });

    describe('Syncing', function() {
        let roots;
        let scan;
        let searches;
        let queued;
        let search_result;
        let library_by_source;
        let download_state;
        const originals = {};

        const getSync = (uid) => db_api.getRecord('spotify_playlists', {uid});

        async function addFile(title, type, url = null) {
            const folder = type === 'audio' ? roots.audio : roots.video;
            const file_path = path.join(folder, `${title.replace(/[^\w]+/g, '_')}-${uuid().slice(0, 8)}.${type === 'audio' ? 'mp3' : 'mp4'}`);
            await fs.writeFile(file_path, 'media');
            const file = {uid: uuid(), title, path: file_path, isAudio: type === 'audio', user_uid: null, url, duration: '3:20', registered: Date.now()};
            await db_api.insertRecordIntoTable('files', file);
            return file;
        }

        async function makeSync(type = 'audio') {
            const {sync} = await spotify_api.createOrUpdateSync(scanOf([]), type, null);
            await tasks_api.ensureSyncTask(spotify_api, sync);
            return sync;
        }

        beforeEach(async function() {
            roots = useTemporaryMediaRoots({ytdl_multi_user_mode: false, ytdl_use_youtubedl_archive: false});
            await db_api.removeAllRecords('spotify_playlists');
            for (const task of await db_api.getRecords('tasks')) {
                if (spotify_api.syncUidFromTaskKey(task.key)) await tasks_api.removeSyncTask(task.key);
            }
            searches = [];
            queued = [];
            library_by_source = new Map();
            download_state = {};
            search_result = (target) => [{id: videoIdFor(target)}];

            originals.fetchPlaylist = spotify_api.fetchPlaylist;
            originals.searchEntries = downloader_api.searchEntries;
            originals.createDownload = downloader_api.createDownload;
            originals.poll = spotify_api.download_poll_interval_ms;
            spotify_api.download_poll_interval_ms = 20;
            spotify_api.fetchPlaylist = async (spotify_id) => {
                assert.strictEqual(spotify_id, PLAYLIST_ID);
                if (scan instanceof Error) throw scan;
                return scan;
            };
            downloader_api.searchEntries = async (target, max_items) => {
                searches.push({target, max_items});
                return search_result(target);
            };
            // Downloads at once, or finds the file the library already has for the link.
            downloader_api.createDownload = async (url, type, options, user_uid, sub_id, sub_name, prefetched_info, paused, title) => {
                queued.push({url, type, options, user_uid, title});
                const key = `${type} ${url}`;
                const existing = library_by_source.get(key);
                const file = existing || await addFile(title, type, url);
                library_by_source.set(key, file);
                const download = {
                    uid: uuid(), url, type, user_uid, title, options, finished: true, finished_step: true, running: false, paused: false,
                    error: null, file_uids: [file.uid], duplicate_skip_only: !!existing, timestamp_start: Date.now(),
                    ...(download_state[url] || {})
                };
                if (download.error) download.file_uids = [];
                await db_api.insertRecordIntoTable('download_queue', download);
                return download;
            };
        });

        afterEach(async function() {
            spotify_api.fetchPlaylist = originals.fetchPlaylist;
            downloader_api.searchEntries = originals.searchEntries;
            downloader_api.createDownload = originals.createDownload;
            spotify_api.download_poll_interval_ms = originals.poll;
            for (const task of await db_api.getRecords('tasks')) {
                if (spotify_api.syncUidFromTaskKey(task.key)) await tasks_api.removeSyncTask(task.key);
            }
            await db_api.removeAllRecords('spotify_playlists');
            roots.restore();
        });

        it('downloads each track as audio from YouTube Music, tagged as Spotify lists it, into a playlist in Spotify\'s order', async function() {
            const sync = await makeSync('audio');
            scan = scanOf([track(1), track(2), track(3)], {name: 'Road trip'});

            const result = await spotify_api.runSync(sync.uid);

            assert.deepStrictEqual(searches.map(search => search.target), [1, 2, 3].map(n =>
                `https://music.youtube.com/search?q=Artist%20${n}%20Song%20${n}#songs`));
            assert.deepStrictEqual(queued.map(item => [item.url, item.type, item.title]), [1, 2, 3].map(n => [
                `https://music.youtube.com/watch?v=${videoIdFor(searches[n - 1].target)}`, 'audio', `Artist ${n} - Song ${n}`]));
            assert.deepStrictEqual(queued[0].options, {skipDuplicates: true, spotifySyncUid: sync.uid, trackMetadata: {title: 'Song 1', artist: 'Artist 1'},
                playlistSync: {source: 'spotify', sync_uid: sync.uid, track_id: trackId(1)}});

            const stored = await getSync(sync.uid);
            assert.strictEqual(stored.name, 'Road trip');
            assert.deepStrictEqual(stored.tracks.map(item => [item.id, item.status, item.downloaded]),
                [[trackId(1), 'done', true], [trackId(2), 'done', true], [trackId(3), 'done', true]]);
            const playlist = await db_api.getRecord('playlists', {id: stored.playlist_id});
            assert.strictEqual(playlist.name, 'Road trip');
            assert.strictEqual(playlist.source_spotify_uid, sync.uid);
            assert.deepStrictEqual(playlist.uids, stored.tracks.map(item => item.file_uid));

            assert.deepStrictEqual(result, {listed: 3, total: 3, complete: true, added: 3, removed: 0, deleted: 0, kept: 0,
                tracks: 3, waiting: 0, not_found: 0, failed: 0});
            const task = await db_api.getRecord('tasks', {key: spotify_api.taskKeyFor(sync.uid)});
            assert.deepStrictEqual(task.result, result);
            // Renamed on Spotify, the task is renamed with it.
            assert.strictEqual(task.title, 'Spotify: Road trip');
        });

        it('looks for a video on YouTube for a video sync', async function() {
            const sync = await makeSync('video');
            scan = scanOf([track(1)]);
            await spotify_api.runSync(sync.uid);
            assert.deepStrictEqual(searches, [{target: 'ytsearch5:Artist 1 - Song 1', max_items: null}]);
            assert.strictEqual(queued[0].url, `https://www.youtube.com/watch?v=${videoIdFor('ytsearch5:Artist 1 - Song 1')}`);
            assert.strictEqual(queued[0].type, 'video');
        });

        it('deletes what it downloaded for a track that left the playlist, and adds what joined it', async function() {
            const sync = await makeSync();
            scan = scanOf([track(1), track(2), track(3)]);
            await spotify_api.runSync(sync.uid);
            const first = await getSync(sync.uid);
            const left = first.tracks[1];
            const left_file = await db_api.getRecord('files', {uid: left.file_uid});

            scan = scanOf([track(4), track(1), track(3)]);
            queued = [];
            const result = await spotify_api.runSync(sync.uid);

            assert.deepStrictEqual(queued.map(item => item.title), ['Artist 4 - Song 4']);
            assert.strictEqual(await db_api.getRecord('files', {uid: left.file_uid}) ?? null, null);
            assert.strictEqual(await fs.pathExists(left_file.path), false);
            const second = await getSync(sync.uid);
            assert.deepStrictEqual(second.tracks.map(item => item.id), [trackId(4), trackId(1), trackId(3)]);
            const playlist = await db_api.getRecord('playlists', {id: second.playlist_id});
            assert.strictEqual(playlist.id, first.playlist_id);
            assert.deepStrictEqual(playlist.uids, second.tracks.map(item => item.file_uid));
            assert.strictEqual(result.added, 1);
            assert.strictEqual(result.removed, 1);
            assert.strictEqual(result.deleted, 1);
        });

        it('removes nothing when Spotify listed only part of the playlist', async function() {
            const sync = await makeSync();
            scan = scanOf([track(1), track(2)]);
            await spotify_api.runSync(sync.uid);
            const kept = (await getSync(sync.uid)).tracks[0];

            // Track 1 slid past the first 100 of a longer playlist.
            scan = scanOf([track(2), track(3)], {complete: false, total: 150});
            const result = await spotify_api.runSync(sync.uid);

            assert(await db_api.getRecord('files', {uid: kept.file_uid}));
            const stored = await getSync(sync.uid);
            assert.deepStrictEqual(stored.tracks.map(item => [item.id, item.listed]),
                [[trackId(2), true], [trackId(3), true], [trackId(1), false]]);
            const playlist = await db_api.getRecord('playlists', {id: stored.playlist_id});
            assert.deepStrictEqual(playlist.uids, stored.tracks.map(item => item.file_uid));
            assert.strictEqual(result.removed, 0);
            assert.strictEqual(result.kept, 1);
            assert.strictEqual(result.complete, false);
        });

        it('removes nothing when Spotify listed no tracks at all', async function() {
            const sync = await makeSync();
            scan = scanOf([track(1)]);
            await spotify_api.runSync(sync.uid);
            const file_uid = (await getSync(sync.uid)).tracks[0].file_uid;

            scan = scanOf([]);
            const result = await spotify_api.runSync(sync.uid);
            assert(await db_api.getRecord('files', {uid: file_uid}));
            assert.strictEqual(result.removed, 0);
            assert.strictEqual(result.kept, 1);
        });

        it('changes nothing when the playlist cannot be read', async function() {
            const sync = await makeSync();
            scan = scanOf([track(1)]);
            await spotify_api.runSync(sync.uid);
            const before = await getSync(sync.uid);

            scan = new spotify_api.SpotifyPlaylistError('Could not reach Spotify: timeout');
            await assert.rejects(spotify_api.runSync(sync.uid), /Could not reach Spotify/);
            assert.deepStrictEqual((await getSync(sync.uid)).tracks, before.tracks);
            assert(await db_api.getRecord('files', {uid: before.tracks[0].file_uid}));
        });

        it('keeps a file the library already had, and one a playlist of yours holds, when its track leaves', async function() {
            const sync = await makeSync();
            const search_1 = 'https://music.youtube.com/search?q=Artist%201%20Song%201#songs';
            const owned = await addFile('Mine already', 'audio');
            library_by_source.set(`audio https://music.youtube.com/watch?v=${videoIdFor(search_1)}`, owned);
            scan = scanOf([track(1), track(2), track(3)]);
            await spotify_api.runSync(sync.uid);

            const tracks = (await getSync(sync.uid)).tracks;
            assert.strictEqual(tracks[0].file_uid, owned.uid);
            assert.strictEqual(tracks[0].downloaded, false);
            const favourites = {id: uuid(), name: 'Favourites', uids: [tracks[1].file_uid], user_uid: null};
            await db_api.insertRecordIntoTable('playlists', favourites);

            scan = scanOf([track(3)]);
            const result = await spotify_api.runSync(sync.uid);
            assert(await db_api.getRecord('files', {uid: owned.uid}));
            assert(await db_api.getRecord('files', {uid: tracks[1].file_uid}));
            assert.strictEqual(result.removed, 2);
            assert.strictEqual(result.deleted, 0);
        });

        it('downloads every track again as the other type after a switch, and leaves the old files alone', async function() {
            const sync = await makeSync('video');
            scan = scanOf([track(1)]);
            await spotify_api.runSync(sync.uid);
            const video_file_uid = (await getSync(sync.uid)).tracks[0].file_uid;

            assert.strictEqual(await spotify_api.setType(sync.uid, 'audio'), true);
            queued = [];
            searches = [];
            await spotify_api.runSync(sync.uid);

            assert.deepStrictEqual(searches.map(search => search.target), ['https://music.youtube.com/search?q=Artist%201%20Song%201#songs']);
            assert.strictEqual(queued[0].type, 'audio');
            const stored = await getSync(sync.uid);
            assert.notStrictEqual(stored.tracks[0].file_uid, video_file_uid);
            assert.strictEqual(stored.tracks[0].file_type, 'audio');
            assert(await db_api.getRecord('files', {uid: video_file_uid}));
            const playlist = await db_api.getRecord('playlists', {id: stored.playlist_id});
            assert.deepStrictEqual(playlist.uids, [stored.tracks[0].file_uid]);
        });

        it('downloads a track again when its file went missing, from the link it found before', async function() {
            const sync = await makeSync();
            scan = scanOf([track(1)]);
            await spotify_api.runSync(sync.uid);
            const first = (await getSync(sync.uid)).tracks[0];
            await db_api.removeRecord('files', {uid: first.file_uid});
            library_by_source.clear();
            searches = [];
            queued = [];

            await spotify_api.runSync(sync.uid);
            assert.deepStrictEqual(searches, []);
            assert.strictEqual(queued[0].url, first.source_url);
            assert.notStrictEqual((await getSync(sync.uid)).tracks[0].file_uid, first.file_uid);
        });

        it('counts tracks it found nothing for, or whose download failed, and tries them again next time', async function() {
            const sync = await makeSync();
            scan = scanOf([track(1), track(2)]);
            search_result = (target) => target.includes('Song%201') ? [] : [{id: videoIdFor(target)}];
            download_state[`https://music.youtube.com/watch?v=${videoIdFor('https://music.youtube.com/search?q=Artist%202%20Song%202#songs')}`] = {error: 'HTTP Error 403: Forbidden'};

            const result = await spotify_api.runSync(sync.uid);
            assert.strictEqual(result.not_found, 1);
            assert.strictEqual(result.failed, 1);
            assert.strictEqual(result.tracks, 0);
            const tracks = (await getSync(sync.uid)).tracks;
            assert.deepStrictEqual(tracks.map(item => item.status), ['not_found', 'failed']);
            assert.strictEqual(tracks[1].error, 'HTTP Error 403: Forbidden');
            assert.strictEqual((await getSync(sync.uid)).playlist_id, null);

            search_result = (target) => [{id: videoIdFor(target)}];
            download_state = {};
            searches = [];
            const retried = await spotify_api.runSync(sync.uid);
            // The failed download keeps the link it was found at; only the other is looked for.
            assert.strictEqual(searches.length, 1);
            assert.strictEqual(retried.tracks, 2);
        });

        describe('when the video it found cannot be downloaded', function() {
            const link = (id) => spotify_api.watchUrlFor(id, 'audio');
            // As the downloader records it for a video the server cannot play, such as one not
            // offered in its country.
            const unplayable = (id) => ({error: `Error while retrieving info on video with URL ${link(id)} with the following message: `
                + `ERROR: [youtube] ${id}: Video unavailable. This video is not available`});

            it('passes it over for the next result, in the same run', async function() {
                const sync = await makeSync();
                scan = scanOf([track(1)]);
                search_result = () => [{id: 'unplayable1'}, {id: 'playable001'}];
                download_state[link('unplayable1')] = unplayable('unplayable1');

                const result = await spotify_api.runSync(sync.uid);

                assert.deepStrictEqual(queued.map(item => item.url), [link('unplayable1'), link('playable001')]);
                assert.strictEqual(searches.length, 2);
                assert.deepStrictEqual([result.tracks, result.failed, result.not_found], [1, 0, 0]);
                const [stored] = (await getSync(sync.uid)).tracks;
                assert.deepStrictEqual([stored.status, stored.source_url, stored.passed_over], ['done', link('playable001'), [link('unplayable1')]]);
                const playlist = await db_api.getRecord('playlists', {id: (await getSync(sync.uid)).playlist_id});
                assert.deepStrictEqual(playlist.uids, [stored.file_uid]);

                // The next run has its file, and looks for nothing.
                searches = [];
                queued = [];
                await spotify_api.runSync(sync.uid);
                assert.deepStrictEqual([searches.length, queued.length], [0, 0]);
            });

            it('lets go of one that failed in a run before, instead of downloading it again', async function() {
                const sync = await makeSync();
                scan = scanOf([track(1)]);
                // As every run before this change left it, and queued it again.
                await db_api.updateRecord('spotify_playlists', {uid: sync.uid}, {tracks: [{
                    ...track(1), listed: true, status: 'failed', download_uid: null,
                    source_url: link('unplayable1'), source_type: 'audio', error: unplayable('unplayable1').error
                }]});
                search_result = () => [{id: 'unplayable1'}, {id: 'playable001'}];
                download_state[link('unplayable1')] = unplayable('unplayable1');

                const result = await spotify_api.runSync(sync.uid);

                assert.deepStrictEqual(queued.map(item => item.url), [link('playable001')]);
                assert.deepStrictEqual([result.tracks, result.failed], [1, 0]);
                assert.deepStrictEqual((await getSync(sync.uid)).tracks[0].passed_over, [link('unplayable1')]);
            });

            it('finds nothing for the track when no result can be downloaded, and does not download them again', async function() {
                const sync = await makeSync();
                scan = scanOf([track(1)]);
                search_result = () => [{id: 'unplayable1'}, {id: 'unplayable2'}];
                download_state[link('unplayable1')] = unplayable('unplayable1');
                download_state[link('unplayable2')] = unplayable('unplayable2');

                const result = await spotify_api.runSync(sync.uid);
                assert.deepStrictEqual(queued.map(item => item.url), [link('unplayable1'), link('unplayable2')]);
                assert.deepStrictEqual([result.tracks, result.failed, result.not_found], [0, 0, 1]);

                searches = [];
                queued = [];
                const next = await spotify_api.runSync(sync.uid);
                assert.strictEqual(searches.length, 1);
                assert.deepStrictEqual(queued, []);
                assert.strictEqual(next.not_found, 1);

                // A new result is downloaded.
                search_result = () => [{id: 'unplayable1'}, {id: 'unplayable2'}, {id: 'playable001'}];
                const found = await spotify_api.runSync(sync.uid);
                assert.deepStrictEqual(queued.map(item => item.url), [link('playable001')]);
                assert.strictEqual(found.tracks, 1);
            });

            it('passes it over as either kind of link, so a switch to video does not find it again', async function() {
                search_result = () => [{id: 'unplayable1'}, {id: 'playable001'}];
                assert.strictEqual(await spotify_api.SOURCE.findSource(track(1), 'video', [link('unplayable1')]),
                    spotify_api.watchUrlFor('playable001', 'video'));
                assert.strictEqual(await spotify_api.SOURCE.findSource(track(1), 'audio', [spotify_api.watchUrlFor('unplayable1', 'video')]),
                    link('playable001'));
                assert.strictEqual(await spotify_api.SOURCE.findSource(track(1), 'audio'), link('unplayable1'));
            });
        });

        it('takes a failed track\'s download into the playlist once Restart gets it through, after the run has ended', async function() {
            const sync = await makeSync();
            scan = scanOf([track(1), track(2), track(3)]);
            const failing_url = `https://music.youtube.com/watch?v=${videoIdFor('https://music.youtube.com/search?q=Artist%202%20Song%202#songs')}`;
            download_state[failing_url] = {error: 'HTTP Error 403: Forbidden'};

            await spotify_api.runSync(sync.uid);
            const before = await getSync(sync.uid);
            assert.deepStrictEqual(before.tracks.map(item => item.status), ['done', 'failed', 'done']);
            const failed_download = queued.find(item => item.url === failing_url);

            // Restart queues a new download with the failed one's options, which name the sync and the track.
            // The failed download made no file, so this one is downloaded, not found in the library.
            download_state = {};
            library_by_source.delete(`audio ${failing_url}`);
            const restarted = await downloader_api.createDownload(failed_download.url, failed_download.type, failed_download.options,
                null, null, null, null, false, failed_download.title);
            assert.strictEqual(await playlist_sync.downloadFinished(restarted.uid), true);

            const after = await getSync(sync.uid);
            assert.deepStrictEqual(after.tracks.map(item => item.status), ['done', 'done', 'done']);
            assert.strictEqual(after.tracks[1].file_uid, restarted.file_uids[0]);
            // Downloaded for the sync, so it goes when the track leaves.
            assert.strictEqual(after.tracks[1].downloaded, true);
            const playlist = await db_api.getRecord('playlists', {id: after.playlist_id});
            assert.deepStrictEqual(playlist.uids, after.tracks.map(item => item.file_uid));

            // Told again, it changes nothing.
            assert.strictEqual(await playlist_sync.downloadFinished(restarted.uid), false);
        });

        it('stops searching once YouTube search keeps failing, and says so', async function() {
            const sync = await makeSync();
            scan = scanOf([track(1), track(2), track(3), track(4), track(5)]);
            search_result = () => null;

            await assert.rejects(spotify_api.runSync(sync.uid), /YouTube searches kept failing/);
            assert.strictEqual(searches.length, 3);
            assert.deepStrictEqual((await getSync(sync.uid)).tracks.map(item => item.status),
                ['failed', 'failed', 'failed', 'pending', 'pending']);
        });

        it('waits for its downloads, and leaves a paused one to the next run', async function() {
            const sync = await makeSync();
            scan = scanOf([track(1), track(2)]);
            const original = downloader_api.createDownload;
            const finish_later = [];
            downloader_api.createDownload = async (...args) => {
                const download = await original(...args);
                const paused = args[8] === 'Artist 2 - Song 2';
                await db_api.updateRecord('download_queue', {uid: download.uid}, {finished: false, paused});
                finish_later.push(download);
                return download;
            };
            const first_done = setTimeout(() => db_api.updateRecord('download_queue', {uid: finish_later[0].uid}, {finished: true}), 100);

            const result = await spotify_api.runSync(sync.uid);
            clearTimeout(first_done);
            assert.strictEqual(result.tracks, 1);
            assert.strictEqual(result.waiting, 1);
            assert.deepStrictEqual((await getSync(sync.uid)).tracks.map(item => item.status), ['done', 'queued']);

            downloader_api.createDownload = original;
            await db_api.updateRecord('download_queue', {uid: finish_later[1].uid}, {finished: true, paused: false});
            queued = [];
            const next = await spotify_api.runSync(sync.uid);
            assert.deepStrictEqual(queued, []);
            assert.strictEqual(next.tracks, 2);
        });

        it('downloads two tracks found as the same video once', async function() {
            const sync = await makeSync();
            scan = scanOf([track(1), track(2, {title: 'Song 1', artist: 'Artist 1'}), track(3)]);
            const result = await spotify_api.runSync(sync.uid);

            assert.deepStrictEqual(queued.map(item => item.title), ['Artist 1 - Song 1', 'Artist 3 - Song 3']);
            const tracks = (await getSync(sync.uid)).tracks;
            assert.strictEqual(tracks[0].file_uid, tracks[1].file_uid);
            const playlist = await db_api.getRecord('playlists', {id: (await getSync(sync.uid)).playlist_id});
            assert.deepStrictEqual(playlist.uids, [tracks[0].file_uid, tracks[2].file_uid]);
            assert.strictEqual(result.tracks, 3);

            // One of them leaving keeps the file the other still has.
            scan = scanOf([track(2, {title: 'Song 1', artist: 'Artist 1'}), track(3)]);
            await spotify_api.runSync(sync.uid);
            assert(await db_api.getRecord('files', {uid: tracks[0].file_uid}));
        });

        it('keeps the playlist to files the library has, when one goes during a run', async function() {
            const sync = await makeSync();
            scan = scanOf([track(1), track(2)]);
            const original = downloader_api.createDownload;
            let vanished = null;
            downloader_api.createDownload = async (...args) => {
                const download = await original(...args);
                // Written over by another download of the same name, as the downloader once let happen.
                if (args[8] === 'Artist 2 - Song 2') {
                    vanished = download.file_uids[0];
                    await db_api.removeRecord('files', {uid: vanished});
                }
                return download;
            };
            const result = await spotify_api.runSync(sync.uid);

            const stored = await getSync(sync.uid);
            const playlist = await db_api.getRecord('playlists', {id: stored.playlist_id});
            assert.deepStrictEqual(playlist.uids, [stored.tracks[0].file_uid]);
            assert.strictEqual(stored.tracks[1].file_uid, null);
            assert.strictEqual(stored.tracks[1].status, 'pending');
            assert.strictEqual(result.tracks, 1);

            downloader_api.createDownload = original;
            library_by_source.clear();
            await spotify_api.runSync(sync.uid);
            const again = await getSync(sync.uid);
            assert.deepStrictEqual((await db_api.getRecord('playlists', {id: again.playlist_id})).uids, again.tracks.map(item => item.file_uid));
        });

        it('stops when the sync is removed while it runs', async function() {
            const sync = await makeSync();
            scan = scanOf([track(1), track(2)]);
            downloader_api.searchEntries = async (target) => {
                await tasks_api.removeSyncTask(spotify_api.taskKeyFor(sync.uid));
                return [{id: videoIdFor(target)}];
            };
            await spotify_api.runSync(sync.uid);
            assert.strictEqual(queued.length, 1);
            assert.strictEqual(await getSync(sync.uid) ?? null, null);
            assert.deepStrictEqual(await db_api.getRecords('playlists', {source_spotify_uid: sync.uid}), []);
        });

        it('refuses to sync for an account that no longer exists', async function() {
            const sync = await makeSync();
            roots.restore();
            roots = useTemporaryMediaRoots({ytdl_multi_user_mode: true, ytdl_use_youtubedl_archive: false});
            await db_api.updateRecord('spotify_playlists', {uid: sync.uid}, {user_uid: 'gone'});
            scan = scanOf([track(1)]);
            await assert.rejects(spotify_api.runSync(sync.uid), /no longer exists/);
            assert.deepStrictEqual(queued, []);
        });
    });

    describe('Its task', function() {
        let roots;

        beforeEach(async function() {
            roots = useTemporaryMediaRoots({ytdl_multi_user_mode: false});
            await db_api.removeAllRecords('spotify_playlists');
        });

        afterEach(async function() {
            for (const task of await db_api.getRecords('tasks')) {
                if (spotify_api.syncUidFromTaskKey(task.key)) await tasks_api.removeSyncTask(task.key);
            }
            await db_api.removeAllRecords('spotify_playlists');
            roots.restore();
        });

        it('gets a task of its own that runs daily, and finds the same sync when pasted again', async function() {
            const playlist = scanOf([], {name: 'Mix'});
            const {sync, created} = await spotify_api.createOrUpdateSync(playlist, 'audio', null);
            assert.strictEqual(created, true);
            const task_key = await tasks_api.ensureSyncTask(spotify_api, sync);
            assert.strictEqual(task_key, `spotify_playlist_${sync.uid}`);

            const task = await db_api.getRecord('tasks', {key: task_key});
            assert.strictEqual(task.title, 'Spotify: Mix');
            assert.deepStrictEqual(task.options, {type: 'audio'});
            assert.strictEqual(task.schedule.type, 'recurring');
            assert.strictEqual(task.schedule.data.hour, 3);
            assert(tasks_api.getNextRun(task_key) instanceof Date);
            assert.strictEqual(tasks_api.getTaskDefinition(task_key).runInBackground, true);

            const again = await spotify_api.createOrUpdateSync({...playlist, name: 'Renamed'}, 'video', null);
            assert.strictEqual(again.created, false);
            assert.strictEqual(again.sync.uid, sync.uid);
            assert.strictEqual(again.sync.type, 'video');
            await tasks_api.ensureSyncTask(spotify_api, again.sync);
            const updated = await db_api.getRecord('tasks', {key: task_key});
            assert.strictEqual(updated.title, 'Spotify: Renamed');
            assert.deepStrictEqual(updated.options, {type: 'video'});
            assert.strictEqual((await db_api.getRecords('spotify_playlists')).length, 1);
        });

        it('makes one sync of two pastes at once', async function() {
            const playlist = scanOf([]);
            const results = await Promise.all([
                spotify_api.createOrUpdateSync(playlist, 'audio', null),
                spotify_api.createOrUpdateSync(playlist, 'audio', null)
            ]);
            assert.deepStrictEqual(results.map(result => result.created).sort(), [false, true]);
            assert.strictEqual((await db_api.getRecords('spotify_playlists')).length, 1);
        });

        it('comes back after Reset tasks, and goes when its sync does', async function() {
            const {sync} = await spotify_api.createOrUpdateSync(scanOf([]), 'audio', null);
            const task_key = await tasks_api.ensureSyncTask(spotify_api, sync);
            await tasks_api.updateTaskSchedule(task_key, null);

            await db_api.removeAllRecords('tasks');
            await tasks_api.setupTasks();
            const restored = await db_api.getRecord('tasks', {key: task_key});
            assert(restored);
            assert.strictEqual(restored.schedule.type, 'recurring');

            await db_api.removeRecord('spotify_playlists', {uid: sync.uid});
            await tasks_api.setupTasks();
            assert.strictEqual(await db_api.getRecord('tasks', {key: task_key}) ?? null, null);
            assert.strictEqual(tasks_api.getNextRun(task_key), null);
        });

        it('takes only a type as its options, and keeps it on the sync', async function() {
            const {sync} = await spotify_api.createOrUpdateSync(scanOf([]), 'audio', null);
            const task_key = await tasks_api.ensureSyncTask(spotify_api, sync);

            assert.strictEqual(await tasks_api.updateSyncTaskOptions(task_key, {type: 'karaoke'}), false);
            assert.strictEqual(await tasks_api.updateSyncTaskOptions(task_key, {type: 'video', auto_confirm: true}), true);
            assert.strictEqual((await db_api.getRecord('spotify_playlists', {uid: sync.uid})).type, 'video');
            assert.deepStrictEqual((await db_api.getRecord('tasks', {key: task_key})).options, {type: 'video'});
            assert.strictEqual(await tasks_api.updateSyncTaskOptions('spotify_playlist_missing', {type: 'video'}), false);
        });

        it('stops syncing, leaving the playlist it made as an ordinary one', async function() {
            const {sync} = await spotify_api.createOrUpdateSync(scanOf([]), 'audio', null);
            const task_key = await tasks_api.ensureSyncTask(spotify_api, sync);
            const playlist = {id: uuid(), name: 'Mix', uids: [], source_spotify_uid: sync.uid};
            await db_api.insertRecordIntoTable('playlists', playlist);
            await db_api.updateRecord('spotify_playlists', {uid: sync.uid}, {playlist_id: playlist.id});

            assert.strictEqual(await tasks_api.removeSyncTask(task_key), true);
            assert.strictEqual(await db_api.getRecord('spotify_playlists', {uid: sync.uid}) ?? null, null);
            assert.strictEqual(await db_api.getRecord('tasks', {key: task_key}) ?? null, null);
            assert.strictEqual(tasks_api.getNextRun(task_key), null);
            const kept = await db_api.getRecord('playlists', {id: playlist.id});
            assert(kept);
            assert.strictEqual(kept.source_spotify_uid, undefined);
            assert.strictEqual(await tasks_api.updateTaskSchedule(task_key, null), false);
        });

        it('runs as a task, which records what went wrong', async function() {
            const {sync} = await spotify_api.createOrUpdateSync(scanOf([]), 'audio', null);
            const task_key = await tasks_api.ensureSyncTask(spotify_api, sync);
            const original = spotify_api.runSync;
            spotify_api.runSync = async (sync_uid) => {
                assert.strictEqual(sync_uid, sync.uid);
                throw new Error('Spotify answered with HTTP 503.');
            };
            try {
                await tasks_api.executeRun(task_key);
            } finally {
                spotify_api.runSync = original;
            }
            const task = await db_api.getRecord('tasks', {key: task_key});
            assert.strictEqual(task.running, false);
            assert.strictEqual(task.error, 'Spotify answered with HTTP 503.');
            assert(task.last_ran > 0);
        });
    });
});
