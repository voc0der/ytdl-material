const { EventEmitter } = require('events');
const { assert, path, fs, db_api, config_api, downloader_api, youtubedl_api, files_api, archive_api, categories_api, utils,
    useTemporaryMediaRoots } = require('./test-shared');
const notifications = require('../notifications');
const hooks = require('../hooks');
const logger = require('../logger');
const cut_audio = require('../cut-audio');
const playlist_sync = require('../playlist-sync');
const { requireFresh } = require('./helpers/require-fresh');

// The download queue's quieter branches: what it refuses, what a step does when it finds nothing
// to do, and how a finished batch settles on what to show for itself.
describe('Download queue edges', function() {
    let media;
    let originals;
    let next_uid = 0;
    const stub = (object, name, value) => { originals.push([object, name, object[name]]); object[name] = value; };
    const queued = (fields = {}) => ({
        uid: `queue-edge-${++next_uid}`, url: 'https://example.test/clip', type: 'video', title: 'Clip', options: {},
        user_uid: null, sub_id: null, paused: false, finished: false, finished_step: true, running: false,
        step_index: 0, error: null, timestamp_start: Date.now(), ...fields
    });
    const insert = async record => { await db_api.insertRecordIntoTable('download_queue', record); return record; };
    const stored = uid => db_api.getRecord('download_queue', {uid});
    const cookies = path.join(__dirname, '..', 'appdata', 'cookies.txt');
    const uploadedCookies = exist => {
        const real_path_exists = fs.pathExists;
        stub(fs, 'pathExists', async file => file === cookies ? exist : real_path_exists(file));
    };
    const waitFor = async (predicate, timeout_ms = 2000) => {
        const start = Date.now();
        while (Date.now() - start < timeout_ms) {
            if (await predicate()) return true;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        return false;
    };

    beforeEach(async function() {
        originals = [];
        // No download may start on its own while these run: the queue check runs every second.
        media = useTemporaryMediaRoots({ ytdl_max_concurrent_downloads: 0, ytdl_min_sleep_between_downloads: 0,
            ytdl_use_youtubedl_archive: false, ytdl_warn_on_duplicate: false, ytdl_generate_nfo_files: false,
            ytdl_allow_playlist_categorization: false, ytdl_playlist_chunk_size: 20 });
        await db_api.removeAllRecords('download_queue');
        stub(notifications, 'sendDownloadErrorNotification', async () => {});
        stub(notifications, 'sendDownloadNotification', async () => {});
        downloader_api.resetDownloadQueueStartThrottle();
    });

    afterEach(async function() {
        for (const [object, name, value] of originals.reverse()) object[name] = value;
        await db_api.removeAllRecords('download_queue');
        media.restore();
    });

    it('refuses to queue an address that is not http or https', async function() {
        assert.strictEqual(await downloader_api.createDownload('file:///etc/passwd', 'video', {}), null);
        assert.deepStrictEqual(await downloader_api.createDownloads('--exec=touch pwned', 'video', {}), []);
        assert.deepStrictEqual(await db_api.getRecords('download_queue'), []);
    });

    describe('telling a playlist apart', function() {
        const exclusive = (url, options = {}) => downloader_api.isExclusivePlaylistDownload({ url, options });

        it('reads an address saved without its scheme', function() {
            assert.strictEqual(exclusive('example.test/watch?list=PL1'), true);
            assert.strictEqual(exclusive('www.youtube.com/@channel/videos'), true);
            assert.strictEqual(exclusive('www.youtube.com/@channel/search?query=talks', { channelSearchPlaylist: true }), true);
            assert.strictEqual(exclusive('example.test/clip'), false);
        });

        it('gives up on an address that cannot be read either way', function() {
            assert.strictEqual(exclusive('not an address'), false);
            assert.strictEqual(exclusive('not an address', { channelSearchPlaylist: true }), false);
        });

        it('takes a channel by its id or its old custom name, with or without a tab', function() {
            assert.strictEqual(exclusive('https://www.youtube.com/channel/UC123'), true);
            assert.strictEqual(exclusive('https://www.youtube.com/c/Name/videos'), true);
            assert.strictEqual(exclusive('https://www.youtube.com/channel/UC123/unknown-tab'), false);
        });

        it('groups a playlist with no batch or page id by its owner, kind and address', function() {
            assert.strictEqual(downloader_api.getExclusivePlaylistGroupKey({ url: 'https://example.test/?list=PL1', options: {} }),
                'playlist-url:global:video:https://example.test/?list=PL1');
            assert.strictEqual(downloader_api.getExclusivePlaylistGroupKey({ url: 'https://example.test/?list=PL1', type: 'audio',
                user_uid: 'alice', options: {} }), 'playlist-url:alice:audio:https://example.test/?list=PL1');
        });
    });

    describe('queueing a playlist', function() {
        let probes;
        beforeEach(function() {
            probes = [];
            stub(youtubedl_api, 'runYoutubeDL', async (url, args) => {
                probes.push([url, args]);
                return { callback: Promise.resolve({ parsed_output: [{ title: 'Uploads', entries: [{}, {}, {}] }] }) };
            });
        });

        it('still splits it up when the extra arguments do not pick the items', async function() {
            const downloads = await downloader_api.createDownloads('https://example.test/?list=PL1', 'video',
                { additionalArgs: '--embed-subs' }, null, null, null, null, true);
            assert.strictEqual(probes.length, 1);
            assert.strictEqual(downloads.length, 1);
            assert.strictEqual(downloads[0].options.playlistExclusive, true);
        });

        it('queues it as an ordinary download when custom arguments turn the playlist off', async function() {
            const downloads = await downloader_api.createDownloads('https://example.test/?list=PL1', 'video',
                { customArgs: '--no-playlist' }, null, null, null, null, true);
            assert.strictEqual(probes.length, 0);
            assert.strictEqual(downloads.length, 1);
            assert.strictEqual(downloads[0].options.playlistExclusive, undefined);
        });

        it('names a channel search after the channel in its address when the listing does not say', async function() {
            const downloads = await downloader_api.createDownloads('https://www.youtube.com/@Talks/search?query=keynote', 'video',
                { channelSearchPlaylist: true }, null, null, null, null, true);
            assert.strictEqual(downloads.length, 1);
            assert.strictEqual(downloads[0].title, 'Talks: keynote');
        });
    });

    describe('as a server starts', function() {
        const env_name = 'ytdl_max_playlist_chunks';
        let intervals;
        let original_env;
        // A copy of the module, loaded with the database already open.
        const start = async () => {
            stub(db_api, 'database_initialized', true);
            stub(global, 'setInterval', (...args) => { intervals.push(args); });
            const started = requireFresh('downloader');
            assert(await waitFor(() => intervals.length > 0));
            return started;
        };
        beforeEach(function() {
            intervals = [];
            original_env = process.env[env_name];
        });
        afterEach(function() {
            if (original_env === undefined) delete process.env[env_name];
            else process.env[env_name] = original_env;
        });

        it('pauses what was running and starts watching the queue, when the database is ready first', async function() {
            const interrupted = await insert(queued({ running: true, finished_step: false, step_index: 2 }));

            const started = await start();

            assert.deepStrictEqual(intervals, [[started.checkDownloads, 1000]]);
            const record = await stored(interrupted.uid);
            assert.deepStrictEqual([record.paused, record.running, record.finished_step, record.step_index], [true, false, true, 1]);
        });

        it('queues a long playlist whole when only one chunk is allowed', async function() {
            process.env[env_name] = '1';
            const started = await start();
            stub(youtubedl_api, 'runYoutubeDL', async () => ({ callback: Promise.resolve({
                parsed_output: [{ title: 'Uploads', entries: Array.from({ length: 45 }, () => ({})) }] }) }));

            const downloads = await started.createDownloads('https://example.test/?list=PL1', 'video', {}, null, null, null, null, true);

            assert.strictEqual(downloads.length, 1);
            assert.strictEqual(downloads[0].options.playlistChunkRange, undefined);
            assert.strictEqual(downloads[0].options.additionalArgs, undefined);
        });
    });

    it('starts no more of a playlist while as many of its parts run as may', async function() {
        config_api.setConfigItem('ytdl_max_concurrent_downloads', 1);
        const options = { playlistExclusive: true, playlistBatchId: 'batch-full' };
        const running = await downloader_api.createDownload('https://example.test/?list=PL1', 'video', options);
        const waiting = await downloader_api.createDownload('https://example.test/?list=PL1', 'video', options);
        const started = [];
        stub(downloader_api, 'collectInfo', async uid => { started.push(uid); });
        await db_api.updateRecord('download_queue', { uid: running.uid }, { running: true, finished_step: false, step_index: 1 });

        await downloader_api.checkDownloads();

        assert.deepStrictEqual(started, []);
        assert.strictEqual((await stored(waiting.uid)).step_index, 0);
    });

    describe('settling a finished batch', function() {
        const batch_options = extra => ({ playlistExclusive: true, playlistBatchId: 'batch-1', ...extra });
        let made;
        beforeEach(function() {
            made = [];
            stub(files_api, 'createPlaylist', async (name, uids, user_uid) => {
                made.push(['playlist', name, uids, user_uid]);
                return { id: `playlist-${made.length}`, name, uids };
            });
            stub(files_api, 'getVideo', async (uid, user_uid) => { made.push(['file', uid, user_uid]); return { uid, title: 'One' }; });
        });

        it('marks a batch in which nothing came through as settled, with nothing to show', async function() {
            const failed = await insert(queued({ user_uid: 'alice', finished: true, error: 'gone', file_uids: [], options: batch_options() }));
            await insert(queued({ user_uid: 'alice', finished: true, cancelled: true, file_uids: [], options: batch_options() }));

            assert.strictEqual(await downloader_api.finalizePlaylistBatchContainer(failed.uid), null);

            const records = await db_api.getRecords('download_queue', { 'options.playlistBatchId': 'batch-1' });
            assert.deepStrictEqual(records.map(record => [record.playlist_batch_finalized, record.playlist_batch_container_id]),
                [[true, null], [true, null]]);
            assert.deepStrictEqual(made, []);
        });

        it('keeps the container of the one part that came through', async function() {
            const part = await insert(queued({ finished: true, file_uids: ['file-a'], container: { uid: 'file-a', title: 'One' },
                options: batch_options() }));

            assert.deepStrictEqual(await downloader_api.finalizePlaylistBatchContainer(part.uid), { uid: 'file-a', title: 'One' });

            // The record keeps a reference, not the whole file.
            assert.deepStrictEqual((await stored(part.uid)).container, { uid: 'file-a' });
            assert.deepStrictEqual(made, []);
        });

        it('keeps a container that points at nothing as it is', async function() {
            const part = await insert(queued({ finished: true, file_uids: ['file-a'], container: { name: 'From long ago' },
                options: batch_options() }));

            assert.deepStrictEqual(await downloader_api.finalizePlaylistBatchContainer(part.uid), { name: 'From long ago' });

            const record = await stored(part.uid);
            assert.deepStrictEqual([record.container, record.playlist_batch_container_id], [{ name: 'From long ago' }, null]);
        });

        it('makes a playlist of the one part that came through, named without its part number', async function() {
            const part = await insert(queued({ title: 'Series [Chunk 1/2: 1-2]', user_uid: 'alice', finished: true,
                file_uids: ['file-a', 'file-b'], options: batch_options() }));

            const container = await downloader_api.finalizePlaylistBatchContainer(part.uid);

            assert.strictEqual(container.name, 'Series');
            assert.deepStrictEqual(made, [['playlist', 'Series', ['file-a', 'file-b'], 'alice']]);
            assert.deepStrictEqual((await stored(part.uid)).container, { id: 'playlist-1', uids: [] });
        });

        it('shows the single file of the one part that came through', async function() {
            const part = await insert(queued({ finished: true, file_uids: ['file-a'], options: batch_options() }));
            assert.deepStrictEqual(await downloader_api.finalizePlaylistBatchContainer(part.uid), { uid: 'file-a', title: 'One' });
            assert.deepStrictEqual(made, [['file', 'file-a', null]]);
        });

        it('orders parts with no part number by when they started, then by id, and shows a lone file', async function() {
            const now = Date.now();
            await insert(queued({ uid: 'part-b', finished: true, file_uids: [''], timestamp_start: now, options: batch_options() }));
            await insert(queued({ uid: 'part-a', finished: true, file_uids: ['file-a'], timestamp_start: now, options: batch_options() }));
            await insert(queued({ uid: 'part-c', finished: true, file_uids: [null], timestamp_start: now - 1, options: batch_options() }));

            assert.deepStrictEqual(await downloader_api.finalizePlaylistBatchContainer('part-a'), { uid: 'file-a', title: 'One' });
            assert.deepStrictEqual(made, [['file', 'file-a', null]]);
        });
    });

    it('archives a cleared subscription item by the id in an address its listing gave without a scheme', async function() {
        const archived = [];
        stub(archive_api, 'addToArchive', async (extractor, id) => { archived.push([extractor, id]); return true; });
        const clear = async prefetched => {
            const download = await downloader_api.createDownload('https://example.test/clip', 'video', {}, 'alice', 'edge-sub', 'Sub',
                [{ _type: 'url', title: 'Clip', ...prefetched }], true);
            assert.strictEqual(await downloader_api.clearDownload(download.uid), true);
        };

        await clear({ extractor: 'youtube', webpage_url: 'youtube.com/watch?v=watch-id' });
        await clear({ extractor: 'youtube', webpage_url: 'youtu.be/short-id' });
        await clear({ extractor: 'youtube', webpage_url: 'youtube.com/feed' });
        await clear({ webpage_url: 'not an address' });

        assert.deepStrictEqual(archived, [['youtube', 'watch-id'], ['youtube', 'short-id']]);
    });

    it('fails a queued download whose subscription has since been deleted', async function() {
        config_api.setConfigItem('ytdl_max_concurrent_downloads', 1);
        const download = await downloader_api.createDownload('https://example.test/clip', 'video', {}, null, 'deleted-sub', 'Deleted');

        await downloader_api.checkDownloads();

        assert(await waitFor(async () => (await stored(download.uid)).error_type === 'sub_id_missing'));
        assert.match((await stored(download.uid)).error, /subscription with id 'deleted-sub' is missing/);
    });

    it('stops the process of a download cancelled mid-transfer', async function() {
        const download = await insert(queued({ step_index: 1, args: [] }));
        const child = Object.assign(new EventEmitter(), { stdout: null, stderr: null });
        let finish = null;
        const killed = [];
        stub(youtubedl_api, 'runYoutubeDL', async () => ({ child_process: child, callback: new Promise(resolve => { finish = resolve; }) }));
        stub(youtubedl_api, 'killYoutubeDLProcess', async process => { killed.push(process); });

        const running = downloader_api.downloadQueuedFile(download.uid);
        assert(await waitFor(() => finish !== null));
        await new Promise(resolve => setTimeout(resolve, 10));
        await downloader_api.cancelDownload(download.uid);
        finish({ parsed_output: null, err: new Error('terminated') });
        await running;

        assert.deepStrictEqual(killed, [child]);
        const record = await stored(download.uid);
        assert.deepStrictEqual([record.cancelled, record.error_type, record.error], [true, 'cancelled', 'Cancelled']);
    });

    describe('gathering info', function() {
        const item = (fields = {}) => ({ _filename: path.join(media.video, 'Clip.mp4'), title: 'Clip', id: 'clip', extractor: 'generic',
            ext: 'mp4', ...fields });
        let lookups;
        let answers;
        beforeEach(function() {
            lookups = [];
            answers = [];
            stub(downloader_api, 'getVideoInfoByURL', async (url, args, download_uid, options) => {
                lookups.push([url, options && options.customFileFolderPath]);
                return answers.shift();
            });
            stub(categories_api, 'categorize', async () => null);
        });

        it('leaves a paused download alone', async function() {
            const download = await insert(queued({ paused: true }));
            await downloader_api.collectInfo(download.uid);
            assert.deepStrictEqual(lookups, []);
        });

        it('stops when there is no info to be had, from the queue or from a fresh lookup', async function() {
            const unknown = await insert(queued());
            const flat = await insert(queued({ prefetched_info: [{ _type: 'url', id: 'clip' }] }));
            answers.push(null, null);

            await downloader_api.collectInfo(unknown.uid);
            await downloader_api.collectInfo(flat.uid);

            assert.strictEqual(lookups.length, 2);
            for (const uid of [unknown.uid, flat.uid]) {
                const record = await stored(uid);
                assert.deepStrictEqual([record.finished, record.error, record.args], [false, null, undefined]);
            }
        });

        it('fails a download whose info lists nothing that could be downloaded', async function() {
            const download = await insert(queued());
            answers.push([{ title: 'A listing, not a file' }]);

            await downloader_api.collectInfo(download.uid);

            const record = await stored(download.uid);
            assert.strictEqual(record.error_type, 'no_downloadable_items');
            assert.match(record.error, /No downloadable items were found/);
        });

        it('fails a redownload that turns out to be more than one file', async function() {
            const download = await insert(queued({ options: { duplicateAction: 'copy' } }));
            answers.push([item(), item({ _filename: path.join(media.video, 'Other.mp4'), id: 'other' })]);

            await downloader_api.collectInfo(download.uid);

            const record = await stored(download.uid);
            assert.deepStrictEqual([record.error_type, record.error], ['duplicate_retry_failed', 'A duplicate retry must contain exactly one file.']);
        });

        it('saves an account\'s download in that account\'s folder, and labels a part with no number by its range', async function() {
            const download = await insert(queued({ user_uid: 'alice', options: { playlistChunkRange: '3-4' } }));
            answers.push([item()]);

            await downloader_api.collectInfo(download.uid);

            const folder = path.join(media.users, 'alice', 'video') + path.sep;
            assert.deepStrictEqual(lookups, [['https://example.test/clip', folder]]);
            const record = await stored(download.uid);
            assert.strictEqual(record.options.customFileFolderPath, folder);
            assert.strictEqual(record.title, 'Clip [3-4]');
            assert.strictEqual(record.finished_step, true);
        });

        it('shows a playlist the library already has in full as that playlist', async function() {
            config_api.setConfigItem('ytdl_warn_on_duplicate', true);
            const download = await insert(queued({ title: 'Mix' }));
            answers.push([item({ playlist_index: 1, playlist_title: 'Mix' }),
                item({ _filename: path.join(media.video, 'Other.mp4'), id: 'other', playlist_index: 2, playlist_title: 'Mix' })]);
            const playlists = [];
            stub(files_api, 'createPlaylist', async (name, uids) => { playlists.push([name, uids]); return { id: 'mix', name, uids }; });
            stub(files_api, 'findExistingDuplicateByInfo', async info => ({ uid: `have-${info.id}` }));

            await downloader_api.collectInfo(download.uid);

            const record = await stored(download.uid);
            assert.strictEqual(record.duplicate_skip_only, true);
            assert.deepStrictEqual(playlists, [['Mix', ['have-clip', 'have-other']]]);
            assert.deepStrictEqual(record.container, { id: 'mix', name: 'Mix', uids: ['have-clip', 'have-other'] });
        });

        it('asks for the items the library is missing, in place of the ones the arguments picked', async function() {
            config_api.setConfigItem('ytdl_warn_on_duplicate', true);
            const download = await insert(queued({ options: { additionalArgs: '--playlist-items,,1-6,,--embed-subs' } }));
            answers.push([1, 2, 3, 4, 5, 6].map(index => item({ _filename: path.join(media.video, `Clip ${index}.mp4`), id: `${index}`,
                playlist_index: index, playlist_title: 'Mix' })));
            stub(files_api, 'findExistingDuplicateByInfo', async info => ['2', '5'].includes(info.id) ? { uid: `have-${info.id}` } : null);

            await downloader_api.collectInfo(download.uid);

            const { args } = await stored(download.uid);
            assert.strictEqual(args.filter(arg => arg === '--playlist-items').length, 1);
            assert.deepStrictEqual(args.slice(-2), ['--playlist-items', '1,3-4,6']);
            assert(args.includes('--embed-subs') && !args.includes('1-6'));
        });

        it('counts an item whose size cannot be worked out as nothing towards the progress', async function() {
            const download = await insert(queued());
            answers.push([item({ title: 'Odd' }), item({ title: 'Known', _filename: path.join(media.video, 'Known.mp4') })]);
            stub(utils, 'getExpectedFileSize', info => {
                if (info.title === 'Odd') throw new Error('no size in this');
                return 1000;
            });

            await downloader_api.collectInfo(download.uid);

            const { playlist_item_progress } = await stored(download.uid);
            assert.deepStrictEqual(playlist_item_progress.map(progress => [progress.title, progress.expected_file_size]), [['Odd', 0], ['Known', 1000]]);
        });

        it('names only the items with a file when a category\'s second lookup lists one without', async function() {
            const download = await insert(queued({ options: { cropFileSettings: { cropFileStart: 10, cropFileEnd: 25 } } }));
            downloader_api.getVideoInfoByURL = async () => answers.shift();
            categories_api.categorize = async () => ({ name: 'Talks', uid: 'talks', custom_output: 'talks/%(title)s' });
            answers.push([item()], [item(), { id: 'listing', title: 'Listing without a file' }]);

            await downloader_api.collectInfo(download.uid);

            const record = await stored(download.uid);
            assert.strictEqual(record.finished_step, true);
            assert.deepStrictEqual(record.files_to_check_for_progress, [path.join(media.video, 'Clip [clip 00.10-00.25]')]);
            assert.deepStrictEqual(record.playlist_item_progress.map(progress => progress.id), ['clip', 'listing']);
        });

        describe('naming its file', function() {
            const suffixOf = record => ` [duplicate-${record.uid.slice(0, 8)}]`;

            it('gives two different songs of the same name a file each, looked up one after the other', async function() {
                // Two songs called Babydoll, queued together: neither file exists yet when the second is looked up.
                const first = await insert(queued({ url: 'https://example.test/one' }));
                const second = await insert(queued({ url: 'https://example.test/two' }));
                answers.push([item({ _filename: path.join(media.video, 'Babydoll.mp4'), id: 'one' })],
                    [item({ _filename: path.join(media.video, 'Babydoll.mp4'), id: 'two' })]);

                await downloader_api.collectInfo(first.uid);
                await downloader_api.collectInfo(second.uid);

                assert.deepStrictEqual((await stored(first.uid)).files_to_check_for_progress, [path.join(media.video, 'Babydoll')]);
                assert.deepStrictEqual((await stored(second.uid)).files_to_check_for_progress,
                    [path.join(media.video, `Babydoll${suffixOf(second)}`)]);
            });

            it('gives them a file each when they are looked up at once', async function() {
                const first = await insert(queued({ url: 'https://example.test/one' }));
                const second = await insert(queued({ url: 'https://example.test/two' }));
                answers.push([item({ _filename: path.join(media.video, 'Babydoll.mp4'), id: 'one' })],
                    [item({ _filename: path.join(media.video, 'Babydoll.mp4'), id: 'two' })]);

                await Promise.all([downloader_api.collectInfo(first.uid), downloader_api.collectInfo(second.uid)]);

                const paths = [(await stored(first.uid)).files_to_check_for_progress[0], (await stored(second.uid)).files_to_check_for_progress[0]];
                assert.notStrictEqual(paths[0], paths[1]);
                assert(paths.includes(path.join(media.video, 'Babydoll')));
            });

            it('sees the MP3 an audio download of the same name left, not only the file yt-dlp names', async function() {
                fs.writeFileSync(path.join(media.audio, 'Babydoll.mp3'), 'another song');
                const download = await insert(queued({ type: 'audio' }));
                answers.push([item({ _filename: path.join(media.audio, 'Babydoll.webm'), id: 'two', ext: 'webm' })]);

                await downloader_api.collectInfo(download.uid);

                assert.deepStrictEqual((await stored(download.uid)).files_to_check_for_progress,
                    [path.join(media.audio, `Babydoll${suffixOf(download)}`)]);
            });

            it('takes the name a finished download used, once its file is gone', async function() {
                await insert(queued({ uid: 'done-earlier', finished: true, files_to_check_for_progress: [path.join(media.video, 'Babydoll')] }));
                const download = await insert(queued());
                answers.push([item({ _filename: path.join(media.video, 'Babydoll.mp4') })]);

                await downloader_api.collectInfo(download.uid);

                assert.deepStrictEqual((await stored(download.uid)).files_to_check_for_progress, [path.join(media.video, 'Babydoll')]);
            });
        });

        describe('for a clip', function() {
            const link = 'https://example.test/clip';
            const library = [];
            const addToLibrary = async (fields) => {
                const file = { isAudio: false, url: link, registered: Date.now() - 1000, source_id: 'clip', source_extractor: 'generic',
                    source_metadata_checked: true, ...fields };
                library.push(file.uid);
                await db_api.insertRecordIntoTable('files', file);
                return file;
            };
            const outputOf = record => record.args[record.args.indexOf('-o') + 1];

            afterEach(async function() {
                for (const uid of library.splice(0)) await db_api.removeAllRecords('files', { uid });
            });

            it('names it for its range, so it never takes the name the whole video would have', async function() {
                const ranged = await insert(queued({ options: { cropFileSettings: { cropFileStart: 10, cropFileEnd: 25 } } }));
                const to_the_end = await insert(queued({ options: { cropFileSettings: { cropFileStart: '10' } } }));
                answers.push([item({ duration: 212 })], [item({ duration: 212 })]);

                await downloader_api.collectInfo(ranged.uid);
                await downloader_api.collectInfo(to_the_end.uid);

                const ranged_record = await stored(ranged.uid);
                assert.deepStrictEqual(ranged_record.files_to_check_for_progress, [path.join(media.video, 'Clip [clip 00.10-00.25]')]);
                assert.strictEqual(path.basename(outputOf(ranged_record)), '%(title)s [clip 00.10-00.25].mp4');
                assert.deepStrictEqual((await stored(to_the_end.uid)).files_to_check_for_progress, [path.join(media.video, 'Clip [clip 00.10-03.32]')]);
            });

            it('is a duplicate of the same clip only, not of the video', async function() {
                config_api.setConfigItem('ytdl_warn_on_duplicate', true);
                await addToLibrary({ uid: 'whole', duplicate_key: files_api.buildDuplicateKey('generic', 'clip'), duration: 212 });
                const first = await insert(queued({ options: { cropFileSettings: { cropFileStart: 10, cropFileEnd: 25 } } }));
                answers.push([item({ duration: 212, webpage_url: link })]);

                await downloader_api.collectInfo(first.uid);
                assert.deepStrictEqual([(await stored(first.uid)).duplicate_skip_only, (await stored(first.uid)).finished], [false, false]);

                await addToLibrary({ uid: 'same-clip', source_id: 'clip-clip-10-25', duration: 15, clip: { start: 10, end: 25 },
                    duplicate_key: files_api.buildDuplicateKey('generic', 'clip-clip-10-25') });
                const again = await insert(queued({ options: { cropFileSettings: { cropFileStart: 10, cropFileEnd: 25 } } }));
                const other_range = await insert(queued({ options: { cropFileSettings: { cropFileStart: 30, cropFileEnd: 45 } } }));
                answers.push([item({ duration: 212, webpage_url: link })], [item({ duration: 212, webpage_url: link })]);

                await downloader_api.collectInfo(again.uid);
                await downloader_api.collectInfo(other_range.uid);

                const again_record = await stored(again.uid);
                assert.deepStrictEqual([again_record.duplicate_skip_only, again_record.file_uids], [true, ['same-clip']]);
                assert.strictEqual((await stored(other_range.uid)).duplicate_skip_only, false);
            });

            it('does not stop the video being downloaded, even with the video\'s key and name', async function() {
                config_api.setConfigItem('ytdl_warn_on_duplicate', true);
                // Downloaded with Crop file before clips were marked: the video's key and name, the clip's length.
                const old_clip_path = path.join(media.video, 'Clip.mp4');
                fs.writeFileSync(old_clip_path, 'clip');
                await addToLibrary({ uid: 'old-clip', duplicate_key: files_api.buildDuplicateKey('generic', 'clip'), duration: 15, path: old_clip_path });
                await addToLibrary({ uid: 'new-clip', source_id: 'clip-clip-30-45', duration: 15, clip: { start: 30, end: 45 },
                    duplicate_key: files_api.buildDuplicateKey('generic', 'clip-clip-30-45') });
                const download = await insert(queued());
                answers.push([item({ duration: 212, webpage_url: link })]);

                await downloader_api.collectInfo(download.uid);

                const record = await stored(download.uid);
                assert.deepStrictEqual([record.duplicate_skip_only, record.finished, record.error], [false, false, null]);
                const suffix = ` [duplicate-${download.uid.slice(0, 8)}]`;
                assert.deepStrictEqual(record.files_to_check_for_progress, [path.join(media.video, `Clip${suffix}`)]);
                assert(outputOf(record).includes(suffix), 'the clip keeps its file');
            });

            it('is not refused for its video being in the archive', async function() {
                config_api.setConfigItem('ytdl_use_youtubedl_archive', true);
                stub(archive_api, 'existsInArchive', async () => true);
                const clip = await insert(queued({ options: { cropFileSettings: { cropFileStart: 10, cropFileEnd: 25 } } }));
                const whole = await insert(queued());
                answers.push([item({ duration: 212 })], [item({ duration: 212 })]);

                await downloader_api.collectInfo(clip.uid);
                await downloader_api.collectInfo(whole.uid);

                assert.deepStrictEqual([(await stored(clip.uid)).error, (await stored(clip.uid)).finished_step], [null, true]);
                assert.strictEqual((await stored(whole.uid)).error_type, 'exists_in_archive');
            });
        });
    });

    describe('downloading', function() {
        let registered;
        beforeEach(function() {
            registered = [];
            stub(files_api, 'registerFileDB', async (file_path, type, user_uid, category, sub_id, crop) => {
                registered.push([file_path, crop]);
                return { uid: `file-${registered.length}`, path: file_path };
            });
            stub(files_api, 'getVideo', async uid => ({ uid }));
            stub(files_api, 'createPlaylist', async (name, uids) => ({ id: 'playlist', name, uids }));
            stub(archive_api, 'addToArchive', async () => true);
            stub(hooks, 'queueDownloadFinishedHooks', () => {});
        });
        const output = parsed_output => stub(youtubedl_api, 'runYoutubeDL', async () =>
            ({ child_process: null, callback: Promise.resolve({ parsed_output, err: null }) }));

        it('leaves a paused download alone', async function() {
            const download = await insert(queued({ paused: true, step_index: 1 }));
            output([]);
            assert.strictEqual(await downloader_api.downloadQueuedFile(download.uid), undefined);
            assert.strictEqual((await stored(download.uid)).step_index, 1);
        });

        it('saves into the folder the download names, skips output with no file, and finishes what it got', async function() {
            const folder = path.join(media.base, 'picked') + path.sep;
            const file = path.join(folder, 'Clip.mp4');
            fs.ensureDirSync(folder);
            // yt-dlp sometimes leaves a merged file with its intermediate extension still on.
            fs.writeFileSync(`${file}.webm`, 'video');
            const download = await insert(queued({ step_index: 1, args: [],
                options: { customFileFolderPath: folder, cropFileSettings: { cropFileStart: 1, cropFileEnd: 5 } } }));
            config_api.setConfigItem('ytdl_generate_nfo_files', true);
            const nfo = [];
            const cropped = [];
            stub(downloader_api, 'generateNFOFile', (info, nfo_path) => nfo.push(nfo_path));
            stub(utils, 'cropFile', async (...args) => { cropped.push(args); return true; });
            output([{ title: 'Listing without a file' }, { _filename: file, title: 'Clip', id: 'clip', extractor: 'generic' }]);

            assert.deepStrictEqual(await downloader_api.downloadQueuedFile(download.uid), ['file-1']);

            assert(fs.existsSync(file) && !fs.existsSync(`${file}.webm`));
            assert.deepStrictEqual(registered, [[file, { cropFileStart: 1, cropFileEnd: 5 }]]);
            assert.deepStrictEqual(nfo, [path.join(folder, 'Clip.nfo')]);
            assert.deepStrictEqual(cropped, [[file, 1, 5, '.mp4']]);
            const record = await stored(download.uid);
            assert.deepStrictEqual([record.finished, record.container], [true, { uid: 'file-1' }]);
        });

        it('makes a clip\'s info JSON its own, and leaves its video out of the archive', async function() {
            const file = path.join(media.video, 'Clip [clip 00.10-03.32].mp4');
            const info_path = path.join(media.video, 'Clip [clip 00.10-03.32].info.json');
            fs.writeFileSync(file, 'video');
            fs.writeJSONSync(info_path, { id: 'clip', title: 'Clip', duration: 212, extractor: 'generic',
                chapters: [{ title: 'Intro', start_time: 0, end_time: 30 }] });
            const download = await insert(queued({ step_index: 1, args: [], options: { cropFileSettings: { cropFileStart: 10 } } }));
            const cropped = [];
            const archived = [];
            stub(utils, 'cropFile', async (...args) => { cropped.push(args); return true; });
            stub(archive_api, 'addToArchive', async (...args) => { archived.push(args); return true; });
            output([{ _filename: file, title: 'Clip', id: 'clip', extractor: 'generic', duration: 212 }]);

            assert.deepStrictEqual(await downloader_api.downloadQueuedFile(download.uid), ['file-1']);

            assert.deepStrictEqual(cropped, [[file, 10, 212, '.mp4']]);
            assert.deepStrictEqual(registered, [[file, { cropFileStart: 10, cropFileEnd: 212 }]]);
            const info = fs.readJSONSync(info_path);
            assert.deepStrictEqual([info.id, info.title, info.duration, info.chapters, info.ytdl_material],
                ['clip-clip-10-212', 'Clip [clip 00.10-03.32]', 202, undefined, { clip: { start: 10, end: 212 } }]);
            assert.deepStrictEqual(archived, []);
        });

        it('registers a clip whose crop failed as the whole video it still is', async function() {
            const file = path.join(media.video, 'Clip [clip 00.10-00.25].mp4');
            fs.writeFileSync(file, 'video');
            const download = await insert(queued({ step_index: 1, args: [], options: { cropFileSettings: { cropFileStart: 10, cropFileEnd: 25 } } }));
            const archived = [];
            stub(utils, 'cropFile', async () => false);
            stub(archive_api, 'addToArchive', async (...args) => { archived.push(args); return true; });
            output([{ _filename: file, title: 'Clip', id: 'clip', extractor: 'generic', duration: 212 }]);

            assert.deepStrictEqual(await downloader_api.downloadQueuedFile(download.uid), ['file-1']);

            assert.deepStrictEqual(registered, [[file, null]]);
            assert.deepStrictEqual(archived.map(args => args.slice(0, 3)), [['generic', 'clip', 'video']]);
        });

        it('goes on when the audio cannot be put back in sync, or a clip not marked as one', async function() {
            const file = path.join(media.video, 'Clip [clip 00.10-00.25].mp4');
            fs.writeFileSync(file, 'video');
            const warnings = [];
            stub(logger, 'warn', message => warnings.push(message));
            stub(cut_audio, 'resync', async () => { throw new Error('unreadable audio'); });
            stub(utils, 'cropFile', async () => true);
            stub(files_api, 'writeClipInfoJson', async () => { throw new Error('read-only folder'); });
            const download = await insert(queued({ step_index: 1, args: ['--sponsorblock-remove', 'sponsor'],
                options: { cropFileSettings: { cropFileStart: 10, cropFileEnd: 25 } } }));
            // An entry yt-dlp could not read comes out as nothing at all.
            output([{ _filename: file, title: 'Clip', id: 'clip', extractor: 'generic', duration: 212 }, null]);

            assert.deepStrictEqual(await downloader_api.downloadQueuedFile(download.uid), ['file-1']);

            assert.deepStrictEqual(registered, [[file, { cropFileStart: 10, cropFileEnd: 25 }]]);
            assert.deepStrictEqual(warnings, [
                `Could not put the audio of '${file}' back in sync after cutting it: unreadable audio`,
                `Could not mark '${file}' as a clip in its info JSON: read-only folder`
            ]);
        });

        it('hands crop settings that make no range to the crop as they are', async function() {
            const file = path.join(media.video, 'Clip.mp4');
            fs.writeFileSync(file, 'video');
            const cropped = [];
            stub(utils, 'cropFile', async (...args) => { cropped.push(args); return true; });
            const download = await insert(queued({ step_index: 1, args: [], options: { cropFileSettings: { cropFileStart: 0, cropFileEnd: 0 } } }));
            output([{ _filename: file, title: 'Clip', id: 'clip', extractor: 'generic' }]);

            assert.deepStrictEqual(await downloader_api.downloadQueuedFile(download.uid), ['file-1']);

            assert.deepStrictEqual(cropped, [[file, 0, 0, '.mp4']]);
        });

        it('says when a synced playlist could not be given its file', async function() {
            const file = path.join(media.video, 'Clip.mp4');
            fs.writeFileSync(file, 'video');
            const errors = [];
            stub(logger, 'error', message => errors.push(message));
            stub(playlist_sync, 'downloadFinished', async () => { throw 'the playlist is gone'; });
            const download = await insert(queued({ step_index: 1, args: [], options: { playlistSync: { source: 'youtube', sync_uid: 'sync' } } }));
            output([{ _filename: file, title: 'Clip', id: 'clip', extractor: 'generic' }]);

            assert.deepStrictEqual(await downloader_api.downloadQueuedFile(download.uid), ['file-1']);

            assert(await waitFor(() => errors.length > 0));
            assert.deepStrictEqual(errors, [`Could not give finished download ${download.uid} to its synced playlist: the playlist is gone`]);
            assert.strictEqual((await stored(download.uid)).finished, true);
        });

        it('goes on when the folder it saves into cannot be listed for its progress', async function() {
            const file = path.join(media.video, 'Clip.mp4');
            fs.writeFileSync(file, 'video');
            const download = await insert(queued({ step_index: 1, args: [], expected_file_size: 1000,
                files_to_check_for_progress: [path.join(media.video, 'Clip')] }));
            let listed = 0;
            const real_readdir = fs.readdir;
            stub(fs, 'readdir', async (directory, ...rest) => {
                if (directory !== path.dirname(file)) return await real_readdir(directory, ...rest);
                listed++;
                throw new Error('permission denied');
            });
            let finish = null;
            stub(youtubedl_api, 'runYoutubeDL', async () => ({ child_process: null, callback: new Promise(resolve => { finish = resolve; }) }));

            const downloading = downloader_api.downloadQueuedFile(download.uid);
            assert(await waitFor(() => finish && listed > 0));
            finish({ parsed_output: [{ _filename: file, title: 'Clip', id: 'clip', extractor: 'generic' }], err: null });

            assert.deepStrictEqual(await downloading, ['file-1']);
        });

        it('goes on with the file as it is when the stray extension cannot be taken off', async function() {
            const file = path.join(media.video, 'Clip.mp4');
            fs.writeFileSync(`${file}.webm`, 'video');
            const download = await insert(queued({ step_index: 1, args: [] }));
            stub(fs, 'renameSync', () => { throw new Error('read-only folder'); });
            output([{ _filename: file, title: 'Clip', id: 'clip', extractor: 'generic' }]);

            assert.deepStrictEqual(await downloader_api.downloadQueuedFile(download.uid), ['file-1']);
            assert(fs.existsSync(`${file}.webm`));
            assert.deepStrictEqual(registered.map(([file_path]) => file_path), [file]);
        });
    });

    describe('looking up info', function() {
        it('drops arguments that write files, and keeps going past a playlist\'s broken entries', async function() {
            const seen = [];
            stub(youtubedl_api, 'runYoutubeDL', async (url, args) => {
                seen.push(args);
                return { callback: Promise.resolve({ parsed_output: [{ id: 'a' }] }) };
            });

            const info = await downloader_api.getVideoInfoByURL('https://example.test/watch?list=PL1', ['-f', 'best',
                '--print-to-file', '%(id)s', 'ids.txt', '--download-archive', 'archive.txt', '-o', 'out.%(ext)s']);

            assert.deepStrictEqual(info, [{ id: 'a' }]);
            assert.deepStrictEqual(seen[0].slice(0, 6), ['-f', 'best', '-o', 'out.%(ext)s', '--ignore-errors', '--dump-json']);
        });

        it('sends the uploaded cookies with every kind of lookup', async function() {
            const seen = [];
            uploadedCookies(true);
            stub(youtubedl_api, 'runYoutubeDL', async (url, args) => {
                seen.push(args.slice(args.indexOf('--cookies'), args.indexOf('--cookies') + 2));
                return { callback: Promise.resolve({ parsed_output: [{ title: 'Uploads', entries: [{}] }] }) };
            });

            await downloader_api.getVideoInfoByURL('https://example.test/clip');
            await downloader_api.readFlatPlaylist('https://example.test/?list=PL1');
            await downloader_api.createDownloads('https://example.test/?list=PL1', 'video', {}, null, null, null, null, true);

            const sent = ['--cookies', path.join('appdata', 'cookies.txt')];
            assert.deepStrictEqual(seen, [sent, sent, sent]);
        });

        it('warns rather than passing a cookies file that is not there', async function() {
            uploadedCookies(false);
            config_api.setConfigItem('ytdl_use_cookies', true);
            const warnings = [];
            stub(logger, 'warn', message => warnings.push(String(message)));

            const args = await downloader_api.generateArgs('https://example.test/clip', 'video', {}, null, true);

            assert(!args.includes('--cookies'));
            assert(warnings.some(message => message.startsWith('Cookies file could not be found.')));
        });
    });
});
