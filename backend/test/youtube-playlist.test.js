const { assert, fs, path, uuid, db_api, downloader_api, useTemporaryMediaRoots } = require('./test-shared');

const youtube_playlist_api = require('../youtube-playlist');
const spotify_api = require('../spotify');
const tasks_api = require('../tasks');
const playlist_sync = require('../playlist-sync');

const PLAYLIST_ID = 'PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI';

const videoId = (n) => `vid${String(n).padStart(8, '0')}`;
const video = (n, overrides = {}) => ({id: videoId(n), title: `Video ${n}`, artist: `Channel ${n}`, duration_ms: 200000, ...overrides});
const gone = (n, kind = 'Private') => ({id: videoId(n), title: `[${kind} video]`, artist: '', duration_ms: null, unavailable: true});

// A flat listing as yt-dlp prints it for a YouTube playlist.
const entry = (n, overrides = {}) => ({_type: 'url', ie_key: 'Youtube', id: videoId(n), url: `https://www.youtube.com/watch?v=${videoId(n)}`,
    title: `Video ${n}`, duration: 200, channel: `Channel ${n}`, uploader: `Channel ${n}`, ...overrides});
const listing = (entries, overrides = {}) => ({_type: 'playlist', id: PLAYLIST_ID, title: 'Favorites', channel: 'Someone', uploader: 'Someone',
    playlist_count: entries.length, thumbnails: [{url: 'https://i.ytimg.com/small.jpg', width: 168, height: 94},
        {url: 'https://i.ytimg.com/large.jpg', width: 336, height: 188}], entries, ...overrides});

const scanOf = (tracks, {complete = true, name = 'Favorites', total = tracks.length} = {}) => ({
    id: PLAYLIST_ID, url: youtube_playlist_api.playlistUrl(PLAYLIST_ID), name, owner: 'Someone', cover_url: null,
    listed: tracks.length, total, complete, tracks
});

describe('YouTube playlists', function() {
    describe('Reading links', function() {
        it('finds the playlist in a YouTube or YouTube Music link', function() {
            for (const [link, id] of [
                [`https://www.youtube.com/playlist?list=${PLAYLIST_ID}`, PLAYLIST_ID],
                [`youtube.com/watch?v=abcdefghijk&list=${PLAYLIST_ID}&index=3`, PLAYLIST_ID],
                ['https://m.youtube.com/playlist?list=PLx_1-a', 'PLx_1-a'],
                ['https://music.youtube.com/playlist?list=OLAK5uy_abc', 'OLAK5uy_abc'],
                ['https://music.youtube.com/playlist?list=RDCLAK5uy_lxFy22_u1ew69yeuNCkIy3CbtOdelW6U4', 'RDCLAK5uy_lxFy22_u1ew69yeuNCkIy3CbtOdelW6U4'],
                ['  https://youtu.be/abcdefghijk?list=WL  ', 'WL']
            ]) {
                assert.strictEqual(youtube_playlist_api.parsePlaylistId(link), id, link);
            }
        });

        it('turns down anything else', function() {
            for (const link of [
                'https://www.youtube.com/watch?v=abcdefghijk',
                `https://www.youtube.com.example.com/playlist?list=${PLAYLIST_ID}`,
                `ftp://www.youtube.com/playlist?list=${PLAYLIST_ID}`,
                `javascript:alert(1)//youtube.com/?list=${PLAYLIST_ID}`,
                'https://www.youtube.com/playlist?list=PL%20abc',
                'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
                null
            ]) {
                assert.strictEqual(youtube_playlist_api.parsePlaylistId(link), null, String(link));
            }
        });

        it('tells a Mix from YouTube Music\'s curated playlists', function() {
            assert.strictEqual(youtube_playlist_api.isMix('RDabcdefghijk'), true);
            assert.strictEqual(youtube_playlist_api.isMix('RDMMabcdefghijk'), true);
            assert.strictEqual(youtube_playlist_api.isMix('RDCLAK5uy_kmPRjHDECIcuVwnKsx2Ng7fyNgFKWNJFs'), false);
            assert.strictEqual(youtube_playlist_api.isMix(PLAYLIST_ID), false);
        });

        it('tells a YouTube Music playlist by its link, or by an id only YouTube Music makes', function() {
            const curated = 'RDCLAK5uy_lxFy22_u1ew69yeuNCkIy3CbtOdelW6U4';
            const album = 'OLAK5uy_kbWm0PGOR6gaVQ5ALW1MCxhCBNZ2GDOXQ';
            for (const [link, id, music] of [
                [`https://music.youtube.com/playlist?list=${PLAYLIST_ID}`, PLAYLIST_ID, true],
                [`MUSIC.youtube.com/watch?v=fOT0BUpITw8&list=${PLAYLIST_ID}`, PLAYLIST_ID, true],
                [`https://www.youtube.com/playlist?list=${curated}`, curated, true],
                [`https://www.youtube.com/playlist?list=${album}`, album, true],
                [null, album, true],
                [`https://www.youtube.com/playlist?list=${PLAYLIST_ID}`, PLAYLIST_ID, false],
                [`https://youtu.be/fOT0BUpITw8?list=${PLAYLIST_ID}`, PLAYLIST_ID, false],
                [`https://music.youtube.com.example.org/playlist?list=${PLAYLIST_ID}`, PLAYLIST_ID, false],
                [null, PLAYLIST_ID, false]
            ]) {
                assert.strictEqual(youtube_playlist_api.isYouTubeMusic(link, id), music, String(link));
            }
        });
    });

    describe('Reading a playlist', function() {
        let original_read;
        let reads;
        let answer;

        beforeEach(function() {
            original_read = downloader_api.readFlatPlaylist;
            reads = [];
            downloader_api.readFlatPlaylist = async (url) => {
                reads.push(url);
                return answer;
            };
        });

        afterEach(function() {
            downloader_api.readFlatPlaylist = original_read;
        });

        it('lists each video, keeping private and deleted ones as unavailable', async function() {
            answer = {playlist: listing([
                entry(1),
                entry(2, {title: '[Private video]', duration: null, channel: null, uploader: null}),
                entry(3, {title: '[Deleted video]', duration: null, channel: null, uploader: null}),
                // A real video whose title happens to look like one.
                entry(4, {title: '[Private video]'}),
                entry(1),
                {_type: 'url', ie_key: 'YoutubeTab', id: 'UCabcdefghijklmnopqrstuv', title: 'A channel'}
            ], {playlist_count: 6})};

            const playlist = await youtube_playlist_api.fetchPlaylist(PLAYLIST_ID);

            assert.deepStrictEqual(reads, [`https://www.youtube.com/playlist?list=${PLAYLIST_ID}`]);
            assert.strictEqual(playlist.name, 'Favorites');
            assert.strictEqual(playlist.owner, 'Someone');
            assert.strictEqual(playlist.cover_url, 'https://i.ytimg.com/large.jpg');
            assert.deepStrictEqual(playlist.tracks, [
                {id: videoId(1), title: 'Video 1', artist: 'Channel 1', duration_ms: 200000},
                {id: videoId(2), title: '[Private video]', artist: '', duration_ms: null, unavailable: true},
                {id: videoId(3), title: '[Deleted video]', artist: '', duration_ms: null, unavailable: true},
                {id: videoId(4), title: '[Private video]', artist: 'Channel 4', duration_ms: 200000}
            ]);
            assert.strictEqual(playlist.listed, 6);
            assert.strictEqual(playlist.total, 6);
            assert.strictEqual(playlist.complete, true);
        });

        it('takes a cover YouTube sent rather than the unsigned one yt-dlp adds, which may not exist', async function() {
            const id = 'RDCLAK5uy_lxFy22_u1ew69yeuNCkIy3CbtOdelW6U4';
            const art = `https://i9.ytimg.com/s_p/${id}`;
            answer = {playlist: listing([entry(1)], {id, title: 'Country Christmas', channel: 'YouTube Music', thumbnails: [
                {url: `${art}/mqdefault.jpg?sqp=abc&rs=def`, width: 180, height: 180},
                {url: `${art}/sddefault.jpg?sqp=abc&rs=ghi`, width: 640, height: 640},
                {url: `${art}/maxresdefault.jpg`, width: 1200, height: 1200}
            ]})};
            const playlist = await youtube_playlist_api.fetchPlaylist(id);
            assert.strictEqual(playlist.cover_url, `${art}/sddefault.jpg?sqp=abc&rs=ghi`);
            assert.strictEqual(playlist.complete, true);
            // A curated YouTube Music playlist is read from its www.youtube.com page, which is where yt-dlp sends it anyway.
            assert.strictEqual(reads.at(-1), `https://www.youtube.com/playlist?list=${id}`);
        });

        it('knows a list read only in part, or with no count, cannot be told whole', async function() {
            answer = {playlist: listing([entry(1), entry(2)], {playlist_count: 5})};
            assert.strictEqual((await youtube_playlist_api.fetchPlaylist(PLAYLIST_ID)).complete, false);

            answer = {playlist: listing([entry(1), entry(2)], {playlist_count: undefined, thumbnails: []})};
            const playlist = await youtube_playlist_api.fetchPlaylist(PLAYLIST_ID);
            assert.strictEqual(playlist.total, null);
            assert.strictEqual(playlist.complete, false);
            // With no thumbnail of its own, the playlist shows its first video's.
            assert.strictEqual(playlist.cover_url, `https://i.ytimg.com/vi/${videoId(1)}/hqdefault.jpg`);
        });

        it('refuses a Mix without asking yt-dlp, and passes on what yt-dlp said otherwise', async function() {
            await assert.rejects(youtube_playlist_api.fetchPlaylist('RDabcdefghijk'), /A Mix is different every time/);
            assert.deepStrictEqual(reads, []);

            answer = {error: 'ERROR: [youtube:tab] PLmissing: The playlist does not exist.'};
            await assert.rejects(youtube_playlist_api.fetchPlaylist('PLmissing'),
                err => err instanceof youtube_playlist_api.YouTubePlaylistError && /The playlist does not exist/.test(err.message));

            answer = {playlist: listing([entry(1)], {id: 'PLsomethingElse'})};
            await assert.rejects(youtube_playlist_api.fetchPlaylist(PLAYLIST_ID), /different playlist/);
        });
    });

    describe('Syncing', function() {
        let roots;
        let scan;
        let queued;
        let library_by_source;
        let download_state;
        const originals = {};

        const getSync = (uid) => db_api.getRecord('youtube_playlists', {uid});

        async function addFile(title, type, url = null) {
            const folder = type === 'audio' ? roots.audio : roots.video;
            const file_path = path.join(folder, `${title.replace(/[^\w]+/g, '_')}-${uuid().slice(0, 8)}.${type === 'audio' ? 'mp3' : 'mp4'}`);
            await fs.writeFile(file_path, 'media');
            const file = {uid: uuid(), title, path: file_path, isAudio: type === 'audio', user_uid: null, url, duration: '3:20', registered: Date.now()};
            await db_api.insertRecordIntoTable('files', file);
            return file;
        }

        async function makeSync(type = 'video') {
            const {sync} = await youtube_playlist_api.createOrUpdateSync(scanOf([]), type, null);
            await tasks_api.ensureSyncTask(youtube_playlist_api, sync);
            return sync;
        }

        async function removeSyncTasks() {
            for (const task of await db_api.getRecords('tasks')) {
                if (tasks_api.isSyncTask(task.key)) await tasks_api.removeSyncTask(task.key);
            }
        }

        beforeEach(async function() {
            roots = useTemporaryMediaRoots({ytdl_multi_user_mode: false, ytdl_use_youtubedl_archive: false});
            await removeSyncTasks();
            await db_api.removeAllRecords('youtube_playlists');
            await db_api.removeAllRecords('spotify_playlists');
            queued = [];
            library_by_source = new Map();
            download_state = {};

            originals.fetchPlaylist = youtube_playlist_api.fetchPlaylist;
            originals.createDownload = downloader_api.createDownload;
            originals.searchEntries = downloader_api.searchEntries;
            originals.poll = youtube_playlist_api.download_poll_interval_ms;
            youtube_playlist_api.download_poll_interval_ms = 20;
            youtube_playlist_api.fetchPlaylist = async (playlist_id) => {
                assert.strictEqual(playlist_id, PLAYLIST_ID);
                if (scan instanceof Error) throw scan;
                return scan;
            };
            downloader_api.searchEntries = async () => { throw new Error('A YouTube playlist has nothing to search for.'); };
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
                if (download.error || !download.finished) download.file_uids = [];
                await db_api.insertRecordIntoTable('download_queue', download);
                return download;
            };
        });

        afterEach(async function() {
            youtube_playlist_api.fetchPlaylist = originals.fetchPlaylist;
            downloader_api.createDownload = originals.createDownload;
            downloader_api.searchEntries = originals.searchEntries;
            youtube_playlist_api.download_poll_interval_ms = originals.poll;
            await removeSyncTasks();
            await db_api.removeAllRecords('youtube_playlists');
            await db_api.removeAllRecords('spotify_playlists');
            roots.restore();
        });

        it('downloads each video as it is, without searching, into a playlist in YouTube\'s order', async function() {
            const sync = await makeSync('video');
            scan = scanOf([video(1), video(2), video(3)], {name: 'Road trip'});

            const result = await youtube_playlist_api.runSync(sync.uid);

            assert.deepStrictEqual(queued.map(item => [item.url, item.type, item.title]), [1, 2, 3].map(n =>
                [`https://www.youtube.com/watch?v=${videoId(n)}`, 'video', `Video ${n}`]));
            // No Spotify tags or marks: yt-dlp's own metadata, and comments as for any download.
            assert.deepStrictEqual(queued[0].options, {skipDuplicates: true, playlistSync: {source: 'youtube', sync_uid: sync.uid, track_id: videoId(1)}});

            const stored = await getSync(sync.uid);
            assert.strictEqual(stored.name, 'Road trip');
            assert.strictEqual(stored.youtube_id, PLAYLIST_ID);
            const playlist = await db_api.getRecord('playlists', {id: stored.playlist_id});
            assert.strictEqual(playlist.name, 'Road trip');
            assert.strictEqual(playlist.source_youtube_uid, sync.uid);
            assert.strictEqual(playlist.source_spotify_uid, undefined);
            assert.deepStrictEqual(playlist.uids, stored.tracks.map(item => item.file_uid));

            assert.deepStrictEqual(result, {listed: 3, total: 3, complete: true, added: 3, removed: 0, deleted: 0, kept: 0,
                tracks: 3, waiting: 0, not_found: 0, failed: 0, unavailable: 0});
            const task = await db_api.getRecord('tasks', {key: youtube_playlist_api.taskKeyFor(sync.uid)});
            assert.strictEqual(task.title, 'YouTube: Road trip');
            assert.deepStrictEqual(task.result, result);
        });

        it('downloads the audio of each video for an audio sync', async function() {
            const sync = await makeSync('audio');
            scan = scanOf([video(1)]);
            await youtube_playlist_api.runSync(sync.uid);
            assert.deepStrictEqual(queued.map(item => [item.url, item.type]), [[`https://www.youtube.com/watch?v=${videoId(1)}`, 'audio']]);
        });

        it('keeps the file of a video made private, and downloads nothing for one it never had', async function() {
            const sync = await makeSync('video');
            scan = scanOf([video(1), video(2)]);
            await youtube_playlist_api.runSync(sync.uid);
            const before = await getSync(sync.uid);
            const file_of_2 = before.tracks[1].file_uid;
            queued = [];

            // Video 2 goes private; video 3 joins already deleted.
            scan = scanOf([video(1), gone(2), gone(3, 'Deleted')]);
            const result = await youtube_playlist_api.runSync(sync.uid);

            assert.deepStrictEqual(queued, []);
            assert(await db_api.getRecord('files', {uid: file_of_2}), 'the private video\'s file is still there');
            const stored = await getSync(sync.uid);
            assert.deepStrictEqual(stored.tracks.map(item => [item.id, item.title, item.status, !!item.unavailable, item.file_uid === file_of_2]), [
                [videoId(1), 'Video 1', 'done', false, false],
                // It keeps the title it had before it went private.
                [videoId(2), 'Video 2', 'done', true, true],
                [videoId(3), '[Deleted video]', 'unavailable', true, false]
            ]);
            const playlist = await db_api.getRecord('playlists', {id: stored.playlist_id});
            assert.strictEqual(playlist.uids.length, 2);
            assert.strictEqual(playlist.uids[1], file_of_2);
            assert.strictEqual(result.removed, 0);
            assert.strictEqual(result.tracks, 2);
            assert.strictEqual(result.unavailable, 1);

            // Made public again, it is a video like any other, and its file is the one it had.
            scan = scanOf([video(1), video(2), gone(3, 'Deleted')]);
            await youtube_playlist_api.runSync(sync.uid);
            assert.deepStrictEqual(queued, []);
            const after = await getSync(sync.uid);
            assert.strictEqual(after.tracks[1].unavailable, undefined);
            assert.strictEqual(after.tracks[1].file_uid, file_of_2);
        });

        it('deletes what it downloaded for a video that left, unless another sync of either source holds it', async function() {
            const sync = await makeSync('video');
            scan = scanOf([video(1), video(2), video(3)]);
            await youtube_playlist_api.runSync(sync.uid);
            const [file_1, file_2] = (await getSync(sync.uid)).tracks.map(item => item.file_uid);

            // A Spotify sync downloaded video 2 too.
            await db_api.insertRecordIntoTable('spotify_playlists', {uid: uuid(), spotify_id: '37i9dQZF1DXcBWIGoYBM5M', name: 'Mix', type: 'video',
                user_uid: null, playlist_id: null, tracks: [{id: 'T1', file_uid: file_2, status: 'done', downloaded: true}]});

            scan = scanOf([video(3)]);
            const result = await youtube_playlist_api.runSync(sync.uid);

            assert.strictEqual(await db_api.getRecord('files', {uid: file_1}) ?? null, null);
            assert(await db_api.getRecord('files', {uid: file_2}), 'the file a Spotify sync holds stays');
            assert.strictEqual(result.removed, 2);
            assert.strictEqual(result.deleted, 1);
            assert.deepStrictEqual((await getSync(sync.uid)).tracks.map(item => item.id), [videoId(3)]);
        });

        it('removes nothing when YouTube listed only part of the playlist', async function() {
            const sync = await makeSync('video');
            scan = scanOf([video(1), video(2)]);
            await youtube_playlist_api.runSync(sync.uid);

            scan = scanOf([video(1)], {complete: false, total: 2});
            const result = await youtube_playlist_api.runSync(sync.uid);

            assert.strictEqual(result.removed, 0);
            assert.strictEqual(result.kept, 1);
            const stored = await getSync(sync.uid);
            assert.deepStrictEqual(stored.tracks.map(item => [item.id, item.listed]), [[videoId(1), true], [videoId(2), false]]);
            assert.strictEqual((await db_api.getRecord('playlists', {id: stored.playlist_id})).uids.length, 2);
        });

        it('changes nothing when the playlist cannot be read, and says why', async function() {
            const sync = await makeSync('video');
            scan = new youtube_playlist_api.YouTubePlaylistError('yt-dlp could not read the playlist: ERROR: This playlist is private');
            await tasks_api.executeRun(youtube_playlist_api.taskKeyFor(sync.uid));
            const task = await db_api.getRecord('tasks', {key: youtube_playlist_api.taskKeyFor(sync.uid)});
            assert.match(task.error, /This playlist is private/);
            assert.deepStrictEqual(queued, []);
        });

        it('queues a video that could not be downloaded again next time: the playlist has nothing else to offer for it', async function() {
            const sync = await makeSync('video');
            scan = scanOf([video(1)]);
            const url = youtube_playlist_api.watchUrlFor(videoId(1));
            download_state[url] = {error: `ERROR: [youtube] ${videoId(1)}: Video unavailable. This video is not available`};

            const result = await youtube_playlist_api.runSync(sync.uid);
            assert.strictEqual(result.failed, 1);
            const [failed] = (await getSync(sync.uid)).tracks;
            assert.deepStrictEqual([failed.status, failed.source_url, failed.passed_over], ['failed', url, undefined]);

            download_state = {};
            queued = [];
            const next = await youtube_playlist_api.runSync(sync.uid);
            assert.deepStrictEqual(queued.map(item => item.url), [url]);
            assert.strictEqual(next.tracks, 1);
        });

        it('takes a download started again into the run still waiting, and saves it with the rest', async function() {
            const sync = await makeSync('video');
            scan = scanOf([video(1), video(2)]);
            const url_1 = youtube_playlist_api.watchUrlFor(videoId(1));
            const url_2 = youtube_playlist_api.watchUrlFor(videoId(2));
            download_state[url_1] = {error: 'HTTP Error 403: Forbidden'};
            // Video 2 is still downloading, so the run waits.
            download_state[url_2] = {finished: false, finished_step: false, running: true};

            const running = youtube_playlist_api.runSync(sync.uid);
            while (queued.length < 2) await new Promise(resolve => setTimeout(resolve, 10));
            await new Promise(resolve => setTimeout(resolve, 60));

            // Video 1 is restarted and gets through while the run waits for video 2.
            download_state = {};
            const failed = queued.find(item => item.url === url_1);
            const restarted = await downloader_api.createDownload(url_1, 'video', failed.options, null, null, null, null, false, failed.title);
            queued.pop();
            assert.strictEqual(await playlist_sync.downloadFinished(restarted.uid), true);
            const waited = {uid: (await getSync(sync.uid)).tracks[1].download_uid};
            const file_2 = (await downloader_api.createDownload(url_2, 'video', {}, null, null, null, null, false, 'Video 2')).file_uids[0];
            await db_api.updateRecord('download_queue', {uid: waited.uid}, {finished: true, running: false, file_uids: [file_2]});

            const result = await running;
            assert.strictEqual(result.tracks, 2);
            assert.strictEqual(result.failed, 0);
            const stored = await getSync(sync.uid);
            assert.deepStrictEqual(stored.tracks.map(item => [item.status, item.file_uid]), [['done', restarted.file_uids[0]], ['done', file_2]]);
            assert.deepStrictEqual((await db_api.getRecord('playlists', {id: stored.playlist_id})).uids, [restarted.file_uids[0], file_2]);
        });

        it('takes a download that finished while the playlist was still being read', async function() {
            const sync = await makeSync('video');
            scan = scanOf([video(1)]);
            const url = youtube_playlist_api.watchUrlFor(videoId(1));
            download_state[url] = {error: 'HTTP Error 403: Forbidden'};
            await youtube_playlist_api.runSync(sync.uid);
            const [failed] = queued;

            let release, reading;
            const being_read = new Promise(resolve => { reading = resolve; });
            const held = new Promise(resolve => { release = resolve; });
            youtube_playlist_api.fetchPlaylist = async () => {
                reading();
                await held;
                return scan;
            };
            const running = youtube_playlist_api.runSync(sync.uid);
            await being_read;
            download_state = {};
            const restarted = await downloader_api.createDownload(url, 'video', failed.options, null, null, null, null, false, failed.title);
            assert.strictEqual(await playlist_sync.downloadFinished(restarted.uid), true);
            queued = [];
            release();

            assert.strictEqual((await running).tracks, 1);
            assert.deepStrictEqual(queued, [], 'what the restarted download got is not downloaded again');
            assert.strictEqual((await getSync(sync.uid)).tracks[0].file_uid, restarted.file_uids[0]);
        });

        it('gets a video again next time when its download was cleared from the queue', async function() {
            const sync = await makeSync('video');
            scan = scanOf([video(1)]);
            download_state[youtube_playlist_api.watchUrlFor(videoId(1))] = {finished: false, paused: true};
            assert.strictEqual((await youtube_playlist_api.runSync(sync.uid)).waiting, 1);
            const [{download_uid}] = (await getSync(sync.uid)).tracks;
            await db_api.removeRecord('download_queue', {uid: download_uid});

            download_state = {};
            const result = await youtube_playlist_api.runSync(sync.uid);
            assert.deepStrictEqual([result.tracks, result.waiting, result.failed], [1, 0, 0]);
            assert.strictEqual(queued.length, 2);
        });

        it('cancels the download of a video that left, or deletes what it got meanwhile', async function() {
            const sync = await makeSync('video');
            scan = scanOf([video(1), video(2), video(3)]);
            for (const n of [1, 2]) download_state[youtube_playlist_api.watchUrlFor(videoId(n))] = {finished: false, paused: true};
            await youtube_playlist_api.runSync(sync.uid);
            const [first, second] = (await getSync(sync.uid)).tracks.map(item => item.download_uid);
            const file = await addFile('Video 2', 'video');
            await db_api.updateRecord('download_queue', {uid: second}, {finished: true, paused: false, file_uids: [file.uid]});

            const cancel = downloader_api.cancelDownload;
            const cancelled = [];
            downloader_api.cancelDownload = async uid => { cancelled.push(uid); };
            let result;
            try {
                scan = scanOf([video(3)]);
                result = await youtube_playlist_api.runSync(sync.uid);
            } finally {
                downloader_api.cancelDownload = cancel;
            }

            assert.deepStrictEqual(cancelled, [first]);
            assert.deepStrictEqual([result.removed, result.deleted], [2, 1]);
            assert(!await fs.pathExists(file.path));
        });

        it('counts a video as failed when its download could not be queued', async function() {
            const sync = await makeSync('video');
            scan = scanOf([video(1)]);
            downloader_api.createDownload = async () => null;
            assert.strictEqual((await youtube_playlist_api.runSync(sync.uid)).failed, 1);
            const [failed] = (await getSync(sync.uid)).tracks;
            assert.deepStrictEqual([failed.status, failed.error], ['failed', 'The download could not be queued.']);
        });

        it('leaves a download started again of the other type alone, once the sync has switched', async function() {
            const sync = await makeSync('video');
            scan = scanOf([video(1)]);
            download_state[youtube_playlist_api.watchUrlFor(videoId(1))] = {error: 'HTTP Error 403: Forbidden'};
            await youtube_playlist_api.runSync(sync.uid);
            const failed = queued[0];

            await youtube_playlist_api.setType(sync.uid, 'audio');
            download_state = {};
            const restarted = await downloader_api.createDownload(failed.url, 'video', failed.options, null, null, null, null, false, failed.title);
            assert.strictEqual(await playlist_sync.downloadFinished(restarted.uid), false);
            assert.strictEqual((await getSync(sync.uid)).tracks[0].file_uid, undefined);
        });

        it('keeps the sync and track a download names when Restart queues it again', async function() {
            const options = {skipDuplicates: true, playlistSync: {source: 'youtube', sync_uid: 'sync-1', track_id: videoId(1)}};
            const failed = {uid: uuid(), url: youtube_playlist_api.watchUrlFor(videoId(1)), type: 'video', options, user_uid: null,
                title: 'Video 1', finished: true, error: 'HTTP Error 403: Forbidden', timestamp_start: Date.now()};
            await db_api.insertRecordIntoTable('download_queue', failed);

            await downloader_api.restartDownload(failed.uid);

            assert.deepStrictEqual(queued.map(item => [item.url, item.type, item.options]), [[failed.url, 'video', options]]);
        });

        it('gets a task of its own, which survives Reset tasks and takes only a type', async function() {
            const sync = await makeSync('video');
            const task_key = youtube_playlist_api.taskKeyFor(sync.uid);
            assert.strictEqual(task_key, `youtube_playlist_${sync.uid}`);
            const task = await db_api.getRecord('tasks', {key: task_key});
            assert.strictEqual(task.title, 'YouTube: Favorites');
            assert.deepStrictEqual(task.options, {type: 'video'});
            assert.strictEqual(task.schedule.data.hour, 3);
            assert.strictEqual(tasks_api.getTaskDefinition(task_key).runInBackground, true);

            await db_api.removeAllRecords('tasks');
            await tasks_api.setupTasks();
            assert(await db_api.getRecord('tasks', {key: task_key}));

            assert.strictEqual(await tasks_api.updateSyncTaskOptions(task_key, {type: 'flac'}), false);
            assert.strictEqual(await tasks_api.updateSyncTaskOptions(task_key, {type: 'audio'}), true);
            assert.strictEqual((await getSync(sync.uid)).type, 'audio');

            // A Spotify task key is not a YouTube sync's, and the other way round.
            assert.strictEqual(spotify_api.syncUidFromTaskKey(task_key), null);
            assert.strictEqual(youtube_playlist_api.syncUidFromTaskKey(spotify_api.taskKeyFor(sync.uid)), null);

            const playlist = {id: uuid(), name: 'Favorites', uids: [], source_youtube_uid: sync.uid};
            await db_api.insertRecordIntoTable('playlists', playlist);
            await db_api.updateRecord('youtube_playlists', {uid: sync.uid}, {playlist_id: playlist.id});
            assert.strictEqual(await tasks_api.removeSyncTask(task_key), true);
            assert.strictEqual(await getSync(sync.uid) ?? null, null);
            assert.strictEqual(await db_api.getRecord('tasks', {key: task_key}) ?? null, null);
            assert.strictEqual((await db_api.getRecord('playlists', {id: playlist.id})).source_youtube_uid, undefined);

            // A task whose sync is gone goes too.
            const other = await makeSync('video');
            await db_api.removeRecord('youtube_playlists', {uid: other.uid});
            await tasks_api.setupTasks();
            assert.strictEqual(await db_api.getRecord('tasks', {key: youtube_playlist_api.taskKeyFor(other.uid)}) ?? null, null);
        });

        it('brings its task up to date as the server starts, idle and on the schedule it had', async function() {
            const sync = await makeSync('video');
            const task_key = youtube_playlist_api.taskKeyFor(sync.uid);
            const weekly = {type: 'recurring', data: {dayOfWeek: [1], hour: 5, minute: 0}};
            await tasks_api.updateTaskSchedule(task_key, weekly);
            // What a server stopped partway through a run leaves.
            await db_api.updateRecord('tasks', {key: task_key}, {running: true, confirming: true, title: 'An old name', 'options.type': 'audio'}, true);

            await tasks_api.setupTasks();

            const task = await db_api.getRecord('tasks', {key: task_key});
            assert.deepStrictEqual([task.running, task.confirming, task.title, task.options.type],
                [false, false, `YouTube: ${sync.name}`, 'video']);
            assert.deepStrictEqual(task.schedule, weekly);
        });

        it('keeps whether it is a YouTube Music playlist, from the link it was last synced from', async function() {
            const music_link = `https://music.youtube.com/playlist?list=${PLAYLIST_ID}`;
            const youtube_link = `https://www.youtube.com/playlist?list=${PLAYLIST_ID}`;
            const {sync, created} = await youtube_playlist_api.createOrUpdateSync(scanOf([]), 'audio', null, music_link);
            assert.strictEqual(created, true);
            assert.strictEqual(sync.youtube_music, true);
            assert.strictEqual((await getSync(sync.uid)).youtube_music, true);
            // The playlist is still read, and opened, on YouTube.
            assert.strictEqual(sync.url, youtube_link);

            const again = await youtube_playlist_api.createOrUpdateSync(scanOf([]), 'audio', null, youtube_link);
            assert.strictEqual(again.created, false);
            assert.strictEqual(again.sync.uid, sync.uid);
            assert.strictEqual((await getSync(sync.uid)).youtube_music, false);

            await youtube_playlist_api.createOrUpdateSync(scanOf([]), 'audio', null, music_link);
            assert.strictEqual((await getSync(sync.uid)).youtube_music, true);

            // A Spotify sync keeps nothing of its link.
            const spotify_playlist = {id: '37i9dQZF1DXcBWIGoYBM5M', name: 'Hits', cover_url: null, tracks: []};
            const spotify_sync = (await spotify_api.createOrUpdateSync(spotify_playlist, 'audio', null)).sync;
            assert.strictEqual('youtube_music' in spotify_sync, false);
        });
    });
});
