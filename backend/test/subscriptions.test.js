const { assert, path, fs, uuid, db_api, utils, subscriptions_api, archive_api, youtubedl_api, config_api } = require('./test-shared');

describe('Subscriptions', function() {
    const downloader_api = require('../downloader');
    const files_api = require('../files');
    const new_sub = {
        name: 'test_sub',
        url: 'https://www.youtube.com/channel/UCzofo-P8yMMCOv8rsPfIR-g',
        maxQuality: null,
        id: uuid(),
        user_uid: null,
        type: 'video',
        paused: true
    };
    // A check asks the source for the channel's own record before listing its uploads. Tests
    // that do not replace this get an empty record, rather than a real yt-dlp process.
    let original_runYoutubeDL = null;
    beforeEach(async function() {
        original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        youtubedl_api.runYoutubeDL = async () => ({
            child_process: null,
            callback: Promise.resolve({parsed_output: [{}], err: null})
        });
        await db_api.removeAllRecords('subscriptions');
        await db_api.removeAllRecords('download_queue');
        await db_api.removeAllRecords('files');
        await db_api.removeAllRecords('archives');
        await db_api.removeAllRecords('playlists');
        config_api.setConfigItem('ytdl_allow_subscriptions', true);
        config_api.setConfigItem('ytdl_custom_args', '');
        config_api.setConfigItem('ytdl_skip_join_only_videos', false);
        config_api.setConfigItem('ytdl_replace_invalid_filename_chars', false);
        config_api.setConfigItem('ytdl_invalid_filename_chars', '\\/:*?"<>|');
        config_api.setConfigItem('ytdl_invalid_filename_replacement', '_');
    });
    afterEach(function() {
        youtubedl_api.runYoutubeDL = original_runYoutubeDL;
    });

    async function waitForCondition(predicate, timeout_ms = 2000) {
        const start = Date.now();
        while ((Date.now() - start) < timeout_ms) {
            if (await predicate()) return true;
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        return false;
    }
    it('Subscribe', async function () {
        const success = await subscriptions_api.subscribe(new_sub, null, true);
        assert(success);
        const sub_exists = await db_api.getRecord('subscriptions', {id: new_sub['id']});
        assert(sub_exists);
    });
    it('Applies custom args when retrieving subscription metadata', async function () {
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: null,
            custom_args: '--sleep-interval,,2,,--playlist-end,,250'
        });
        let captured_args = null;

        youtubedl_api.runYoutubeDL = async (requested_url, args) => {
            captured_args = args;
            return {
                callback: Promise.resolve({
                    parsed_output: [{
                        uploader: 'metadata_args_sub',
                        playlist_title: 'metadata_args_sub'
                    }],
                    err: null
                })
            };
        };

        try {
            config_api.setConfigItem('ytdl_custom_args', '--resize-buffer');
            const result = await subscriptions_api.subscribe(sub, null, false);
            assert.strictEqual(result.success, true);
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
        }

        const sleep_interval_index = captured_args.indexOf('--sleep-interval');
        const playlist_items_index = captured_args.indexOf('--playlist-items');
        assert(captured_args.includes('--resize-buffer'));
        assert(sleep_interval_index !== -1);
        assert.strictEqual(captured_args[sleep_interval_index + 1], '2');
        // The channel's own record, none of its entries: no video is extracted to learn a name.
        assert(captured_args.includes('--dump-single-json'));
        assert(captured_args.includes('--flat-playlist'));
        assert(playlist_items_index !== -1);
        assert.strictEqual(captured_args[playlist_items_index + 1], '0');
        const stored_sub = await db_api.getRecord('subscriptions', {id: sub.id});
        assert.strictEqual(stored_sub.name, 'metadata_args_sub');
    });
    it('Unsubscribe', async function () {
        await subscriptions_api.subscribe(new_sub, null, true);
        await subscriptions_api.unsubscribe(new_sub);
        const sub_exists = await db_api.getRecord('subscriptions', {id: new_sub['id']});
        assert(!sub_exists);
    });
    it('Cleans up an automatic playlist when unsubscribing', async function () {
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'unsubscribe_playlist_sub',
            auto_create_playlist: true
        });
        const source_file = {
            uid: uuid(),
            sub_id: sub.id,
            title: 'Subscription file',
            thumbnailURL: 'https://example.com/source.jpg',
            duration: 30,
            registered: 100
        };

        await db_api.insertRecordIntoTable('subscriptions', sub);
        await db_api.insertRecordIntoTable('files', source_file);
        await files_api.syncSubscriptionPlaylist(sub.id);
        assert(await db_api.getRecord('playlists', {source_sub_id: sub.id}));

        const result = await subscriptions_api.unsubscribe(sub.id, true);

        assert.strictEqual(result.success, true);
        assert.strictEqual(await db_api.getRecord('playlists', {source_sub_id: sub.id}), undefined);
    });
    it('Keeps custom playlist entries when unsubscribing from its automatic source', async function () {
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'detach_playlist_sub',
            auto_create_playlist: true
        });
        const source_file = {
            uid: uuid(),
            sub_id: sub.id,
            title: 'Subscription file',
            thumbnailURL: 'https://example.com/source.jpg',
            duration: 30,
            registered: 100
        };
        const custom_file = {
            uid: uuid(),
            title: 'Custom file',
            thumbnailURL: 'https://example.com/custom.jpg',
            duration: 45,
            registered: 200
        };

        await db_api.insertRecordIntoTable('subscriptions', sub);
        await db_api.insertRecordIntoTable('files', source_file);
        await db_api.insertRecordIntoTable('files', custom_file);
        let playlist = await files_api.syncSubscriptionPlaylist(sub.id);
        playlist['uids'].push(custom_file.uid);
        assert.strictEqual(await files_api.updatePlaylist(playlist), true);

        const result = await subscriptions_api.unsubscribe(sub.id, true);

        assert.strictEqual(result.success, true);
        playlist = await db_api.getRecord('playlists', {id: playlist.id});
        assert(playlist);
        assert.deepStrictEqual(playlist.uids, [custom_file.uid]);
        assert.strictEqual(playlist.source_sub_id, undefined);
        assert.strictEqual(playlist.thumbnailURL, custom_file.thumbnailURL);
        assert.strictEqual(playlist.duration, 45);
    });
    it('Does not recreate an automatic playlist when a download finishes during unsubscribe', async function () {
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'concurrent_unsubscribe_sub',
            auto_create_playlist: true
        });
        const source_file = {
            uid: uuid(),
            sub_id: sub.id,
            title: 'Subscription file',
            thumbnailURL: 'https://example.com/source.jpg',
            duration: 30,
            registered: 100
        };
        const original_create_playlist = files_api.createPlaylist;
        let release_create_playlist;
        let signal_create_started;
        const create_started = new Promise(resolve => { signal_create_started = resolve; });
        const create_released = new Promise(resolve => { release_create_playlist = resolve; });

        files_api.createPlaylist = async (...args) => {
            signal_create_started();
            await create_released;
            return await original_create_playlist(...args);
        };

        try {
            await db_api.insertRecordIntoTable('subscriptions', sub);
            await db_api.insertRecordIntoTable('files', source_file);
            const sync_promise = files_api.syncSubscriptionPlaylist(sub.id);
            await create_started;

            const unsubscribe_promise = subscriptions_api.unsubscribe(sub.id, true);
            assert(await waitForCondition(async () => {
                const stored_sub = await db_api.getRecord('subscriptions', {id: sub.id});
                return stored_sub && stored_sub.auto_create_playlist === false;
            }));
            release_create_playlist();

            await sync_promise;
            const result = await unsubscribe_promise;
            assert.strictEqual(result.success, true);
            assert.strictEqual(await db_api.getRecord('playlists', {source_sub_id: sub.id}), undefined);
        } finally {
            files_api.createPlaylist = original_create_playlist;
            release_create_playlist();
        }
    });
    it('Deletes subscription files and starts a fresh redownload', async function () {
        const original_deleteFile = files_api.deleteFile;
        const original_getVideosForSub = subscriptions_api.getVideosForSub;
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'redownload_sub'});
        const file_one = {uid: uuid(), sub_id: sub.id, url: 'https://example.com/video-1', path: 'subscriptions/video-1.mp4'};
        const file_two = {uid: uuid(), sub_id: sub.id, url: 'https://example.com/video-2', path: 'subscriptions/video-2.mp4'};
        const queued_download = {
            uid: uuid(),
            sub_id: sub.id,
            url: 'https://example.com/video-queued',
            running: false,
            finished: false,
            error: null
        };
        const deleted_files = [];
        let refresh_sub_id = null;

        files_api.deleteFile = async (uid, blacklistMode, user_uid) => {
            deleted_files.push({uid, blacklistMode, user_uid});
            return true;
        };
        subscriptions_api.getVideosForSub = async (sub_id, user_uid) => {
            refresh_sub_id = sub_id;
            assert.strictEqual(user_uid, null);
            return true;
        };

        try {
            await db_api.insertRecordIntoTable('subscriptions', sub);
            await db_api.insertRecordIntoTable('files', file_one);
            await db_api.insertRecordIntoTable('files', file_two);
            await db_api.insertRecordIntoTable('download_queue', queued_download);

            const result = await subscriptions_api.redownloadSubscription(sub.id);

            assert.strictEqual(result.success, true);
            assert.strictEqual(result.deleted_count, 2);
            assert.strictEqual(result.failed_count, 0);
            assert.strictEqual(result.refresh_started, true);
            assert.strictEqual(refresh_sub_id, sub.id);
            assert.deepStrictEqual(deleted_files.map(file => file.uid).sort(), [file_one.uid, file_two.uid].sort());
            assert(deleted_files.every(file => file.blacklistMode === false));

            const remaining_downloads = await db_api.getRecords('download_queue', {sub_id: sub.id});
            assert.strictEqual(remaining_downloads.length, 0);
        } finally {
            files_api.deleteFile = original_deleteFile;
            subscriptions_api.getVideosForSub = original_getVideosForSub;
        }
    });
    it('Does not start redownload refresh when deleting a subscription file fails', async function () {
        const original_deleteFile = files_api.deleteFile;
        const original_getVideosForSub = subscriptions_api.getVideosForSub;
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'redownload_failure_sub'});
        const file_one = {uid: uuid(), sub_id: sub.id, url: 'https://example.com/video-1', path: 'subscriptions/video-1.mp4'};
        const file_two = {uid: uuid(), sub_id: sub.id, url: 'https://example.com/video-2', path: 'subscriptions/video-2.mp4'};
        let refresh_started = false;

        files_api.deleteFile = async (uid) => uid === file_one.uid;
        subscriptions_api.getVideosForSub = async () => {
            refresh_started = true;
            return true;
        };

        try {
            await db_api.insertRecordIntoTable('subscriptions', sub);
            await db_api.insertRecordIntoTable('files', file_one);
            await db_api.insertRecordIntoTable('files', file_two);

            const result = await subscriptions_api.redownloadSubscription(sub.id);

            assert.strictEqual(result.success, false);
            assert.strictEqual(result.deleted_count, 1);
            assert.strictEqual(result.failed_count, 1);
            assert.strictEqual(result.refresh_started, false);
            assert.strictEqual(refresh_started, false);
        } finally {
            files_api.deleteFile = original_deleteFile;
            subscriptions_api.getVideosForSub = original_getVideosForSub;
        }
    });
    it('Does not redownload a missing subscription', async function () {
        const result = await subscriptions_api.redownloadSubscription(uuid());

        assert.strictEqual(result.success, false);
        assert(result.error.includes('Subscription not found'));
    });
    it('Cancels active subscription work before redownloading', async function () {
        const original_cancelCheckSubscription = subscriptions_api.cancelCheckSubscription;
        const original_getVideosForSub = subscriptions_api.getVideosForSub;
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'active_redownload_sub',
            downloading: true
        });
        let cancelled_sub_id = null;
        let refresh_sub_id = null;

        subscriptions_api.cancelCheckSubscription = async (sub_id, user_uid) => {
            cancelled_sub_id = sub_id;
            assert.strictEqual(user_uid, null);
            return true;
        };
        subscriptions_api.getVideosForSub = async (sub_id, user_uid) => {
            refresh_sub_id = sub_id;
            assert.strictEqual(user_uid, null);
            return true;
        };

        try {
            await db_api.insertRecordIntoTable('subscriptions', sub);

            const result = await subscriptions_api.redownloadSubscription(sub.id);

            assert.strictEqual(result.success, true);
            assert.strictEqual(cancelled_sub_id, sub.id);
            assert.strictEqual(refresh_sub_id, sub.id);
        } finally {
            subscriptions_api.cancelCheckSubscription = original_cancelCheckSubscription;
            subscriptions_api.getVideosForSub = original_getVideosForSub;
        }
    });
    it('Get subscription by name', async function () {
        await subscriptions_api.subscribe(new_sub, null, true);
        const sub_by_name = await subscriptions_api.getSubscriptionByName('test_sub');
        assert(sub_by_name);
    });
    it('Get subscriptions', async function() {
        await subscriptions_api.subscribe(new_sub, null, true);
        const subs = await subscriptions_api.getSubscriptions(null);
        assert(subs && subs.length === 1);
    });
    it('Checks all valid subscriptions in one run', async function() {
        const original_get_videos_for_sub = subscriptions_api.getVideosForSub;
        const checked_sub_ids = [];
        const sub_one = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'check_all_sub_one',
            paused: false
        });
        const sub_two = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'check_all_sub_two',
            url: 'https://www.youtube.com/channel/check-all-two',
            paused: false
        });
        const paused_sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'check_all_paused_sub',
            url: 'https://www.youtube.com/channel/check-all-paused',
            paused: true
        });

        subscriptions_api.getVideosForSub = async (sub_id) => {
            checked_sub_ids.push(sub_id);
            return true;
        };

        try {
            await db_api.insertRecordIntoTable('subscriptions', sub_one);
            await db_api.insertRecordIntoTable('subscriptions', sub_two);
            await db_api.insertRecordIntoTable('subscriptions', paused_sub);

            const result = await subscriptions_api.checkSubscriptions();

            assert.strictEqual(result.success, true);
            assert.strictEqual(result.checked, true);
            assert.strictEqual(result.checked_count, 2);
            assert.strictEqual(result.skipped_count, 0);
            assert.deepStrictEqual(result.sub_ids, [sub_one.id, sub_two.id]);
            assert.deepStrictEqual(checked_sub_ids, [sub_one.id, sub_two.id]);
        } finally {
            subscriptions_api.getVideosForSub = original_get_videos_for_sub;
        }
    });
    it('Skips the scheduled check while subscriptions are off, or when there is none to check', async function() {
        config_api.setConfigItem('ytdl_allow_subscriptions', false);
        const turned_off = await subscriptions_api.checkSubscriptions();
        assert.deepStrictEqual(turned_off, {success: true, checked: false, checked_count: 0, skipped_count: 0, reason: 'subscriptions_disabled'});

        config_api.setConfigItem('ytdl_allow_subscriptions', true);
        await db_api.insertRecordIntoTable('subscriptions', Object.assign({}, new_sub, {id: uuid(), paused: true}));
        const all_paused = await subscriptions_api.checkSubscriptions();
        assert.strictEqual(all_paused.checked, false);
        assert.strictEqual(all_paused.reason, 'no_valid_subscriptions');
    });
    it('Leaves out of a scheduled check a subscription still checking, and one whose name was never read', async function() {
        const original_get_videos_for_sub = subscriptions_api.getVideosForSub;
        const checking_sub = Object.assign({}, new_sub, {id: uuid(), name: 'still_checking_sub', paused: false, downloading: true});
        const nameless_sub = Object.assign({}, new_sub, {id: uuid(), name: null, url: 'https://example.com/c/nameless', paused: false});
        const checked_sub_ids = [];
        subscriptions_api.getVideosForSub = async (sub_id) => {
            checked_sub_ids.push(sub_id);
            return true;
        };

        try {
            await db_api.insertRecordIntoTable('subscriptions', checking_sub);
            await db_api.insertRecordIntoTable('subscriptions', nameless_sub);

            const result = await subscriptions_api.checkSubscriptions();

            assert.strictEqual(result.checked, false);
            assert.strictEqual(result.skipped_count, 2);
            assert.deepStrictEqual(result.skipped_sub_ids.sort(), [checking_sub.id, nameless_sub.id].sort());
            assert.deepStrictEqual(checked_sub_ids, []);
        } finally {
            subscriptions_api.getVideosForSub = original_get_videos_for_sub;
        }
    });
    it('Refuses a second subscription to a link without a name of its own', async function() {
        const first = Object.assign({}, new_sub, {id: uuid(), url: 'https://example.com/c/twice'});
        await subscriptions_api.subscribe(first, null, true);

        const second = Object.assign({}, new_sub, {id: uuid(), name: null, url: 'https://example.com/c/twice'});
        const result = await subscriptions_api.subscribe(second, null, true);

        assert.strictEqual(result.success, false);
        assert.match(result.error, /already exists/);
        assert(!(await db_api.getRecord('subscriptions', {id: second.id})));
    });
    it('Counts what a check finds from what yt-dlp prints, whatever else is among it', async function() {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'noisy_output_sub', source_info_checked_at: Date.now()});
        const found = {id: 'noisy-1', extractor: 'generic', title: 'Noisy 1', webpage_url: 'https://example.com/watch/noisy-1'};
        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args, line_handlers) => {
            for (const line of [
                '[download] Downloading item 1 of 4',
                'WARNING: [generic] Falling back on generic information extractor',
                `[info] ${JSON.stringify(found)}`,
                JSON.stringify(found),
                '{"id": "cut-short',
                JSON.stringify({title: 'No id', webpage_url: 'https://example.com/watch/no-id'}),
                ''
            ]) {
                line_handlers.onStdoutLine(line);
            }
            return {child_process: {pid: 4321}, callback: Promise.resolve({err: null})};
        };

        try {
            await subscriptions_api.subscribe(sub, null, true);
            assert.strictEqual(await subscriptions_api.getVideosForSub(sub.id), true);
            assert(await waitForCondition(async () => !(await subscriptions_api.getSubscription(sub.id)).downloading));

            const {refresh_status} = await subscriptions_api.getSubscription(sub.id);
            // Found once however often it is listed; the size of the listing from its progress.
            assert.strictEqual(refresh_status.discovered_count, 2);
            assert.strictEqual(refresh_status.total_count, 4);
            assert.strictEqual(refresh_status.queued_count, 2);
            const queued = await db_api.getRecords('download_queue', {sub_id: sub.id});
            assert.deepStrictEqual(queued.map(download => download.url).sort(), ['https://example.com/watch/no-id', 'https://example.com/watch/noisy-1']);
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }
    });
    it('Starts one check of a subscription at a time', async function() {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'one_check_sub', source_info_checked_at: Date.now()});
        const finish_listings = [];
        youtubedl_api.runYoutubeDLLineStream = async () => ({
            child_process: {pid: 4321},
            callback: new Promise(resolve => finish_listings.push(() => resolve({err: null})))
        });
        const finished = () => waitForCondition(async () => !(await subscriptions_api.getSubscription(sub.id)).downloading);

        try {
            await subscriptions_api.subscribe(sub, null, true);

            // Asked twice at once, as "Check now" and a scheduled check can be. Both found the
            // subscription idle, and each started a check, listing and queueing it twice over.
            const started = await Promise.all([
                subscriptions_api.getVideosForSub(sub.id),
                subscriptions_api.getVideosForSub(sub.id)
            ]);

            assert.deepStrictEqual(started, [true, false]);
            assert(await waitForCondition(() => finish_listings.length > 0));
            await new Promise(resolve => setTimeout(resolve, 100));
            assert.strictEqual(finish_listings.length, 1);

            // Once it is over, the next can start.
            finish_listings[0]();
            assert(await finished());
            assert.strictEqual(await subscriptions_api.getVideosForSub(sub.id), true);
            assert(await waitForCondition(() => finish_listings.length === 2));
            finish_listings[1]();
            assert(await finished());
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }
    });
    it('Queues nothing a check found once it is stopped', async function() {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const original_killYoutubeDLProcess = youtubedl_api.killYoutubeDLProcess;
        const original_cancelDownload = downloader_api.cancelDownload;
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'stopped_check_sub', source_info_checked_at: Date.now()});
        let exit_listing = null;
        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args, line_handlers) => {
            setTimeout(() => {
                for (const id of ['stopped-1', 'stopped-2', 'stopped-3']) {
                    line_handlers.onStdoutLine(JSON.stringify({id, extractor: 'generic', title: id, webpage_url: `https://example.com/watch/${id}`}));
                }
            }, 0);
            return {
                child_process: {pid: 4321},
                callback: new Promise(resolve => {
                    exit_listing = () => resolve({err: new Error('yt-dlp process exited with code null (signal: SIGKILL)')});
                })
            };
        };
        // Killed, the listing exits at once...
        youtubedl_api.killYoutubeDLProcess = async () => {
            exit_listing();
            return true;
        };
        // ...while Stop waits on a download of the subscription to be cancelled, as it waits on
        // that download's own yt-dlp.
        downloader_api.cancelDownload = async (download_uid) => {
            await new Promise(resolve => setTimeout(resolve, 50));
            await db_api.updateRecord('download_queue', {uid: download_uid}, {running: false, finished: true, cancelled: true, error: 'Cancelled'});
            return true;
        };

        try {
            await subscriptions_api.subscribe(sub, null, true);
            assert.strictEqual(await subscriptions_api.getVideosForSub(sub.id), true);
            assert(await waitForCondition(async () => (await db_api.getRecord('subscriptions', {id: sub.id})).refresh_status.discovered_count > 0));
            await db_api.insertRecordIntoTable('download_queue', {
                uid: uuid(),
                url: 'https://example.com/watch/earlier',
                type: 'video',
                options: {},
                sub_id: sub.id,
                running: true,
                paused: false,
                finished_step: true,
                finished: false,
                error: null,
                timestamp_start: Date.now()
            });

            assert.strictEqual(await subscriptions_api.cancelCheckSubscription(sub.id), true);

            // The listing ended while Stop was still at work, and the check went on to queue all
            // it had found, under a status that said it was cancelled.
            await new Promise(resolve => setTimeout(resolve, 100));
            const queued = await db_api.getRecords('download_queue', {sub_id: sub.id, finished: false});
            assert.deepStrictEqual(queued.map(download => download.url), []);
            const stopped = await db_api.getRecord('subscriptions', {id: sub.id});
            assert.strictEqual(stopped.downloading, false);
            assert.strictEqual(stopped.refresh_status.phase, 'cancelled');
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
            youtubedl_api.killYoutubeDLProcess = original_killYoutubeDLProcess;
            downloader_api.cancelDownload = original_cancelDownload;
        }
    });
    it('Get subscription refresh status with pending queue counts', async function() {
        await subscriptions_api.subscribe(new_sub, null, true);
        await db_api.updateRecord('subscriptions', {id: new_sub['id']}, {
            refresh_status: {
                active: false,
                phase: 'idle',
                discovered_count: 25,
                total_count: 25,
                new_items_count: 2,
                queued_count: 2
            }
        });

        await db_api.insertRecordIntoTable('download_queue', {
            uid: uuid(),
            url: 'https://example.com/video-1',
            type: 'video',
            options: {},
            sub_id: new_sub['id'],
            running: true,
            paused: false,
            finished_step: false,
            finished: false,
            error: null,
            timestamp_start: Date.now()
        });
        await db_api.insertRecordIntoTable('download_queue', {
            uid: uuid(),
            url: 'https://example.com/video-2',
            type: 'video',
            options: {},
            sub_id: new_sub['id'],
            running: false,
            paused: false,
            finished_step: false,
            finished: false,
            error: null,
            timestamp_start: Date.now()
        });

        const refreshed_sub = await subscriptions_api.getSubscription(new_sub['id']);
        assert(refreshed_sub);
        assert.strictEqual(refreshed_sub['refresh_status']['phase'], 'queued');
        assert.strictEqual(refreshed_sub['refresh_status']['queued_count'], 2);
        assert.strictEqual(refreshed_sub['refresh_status']['pending_download_count'], 2);
        assert.strictEqual(refreshed_sub['refresh_status']['running_download_count'], 1);
    });
    it('Removes archived pending subscription downloads before reporting refresh status', async function() {
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'archived_pending_sub'});
        const archived_download = {
            uid: uuid(),
            url: 'https://www.youtube.com/watch?v=join-only-video',
            type: 'video',
            title: 'Members-only video',
            options: {},
            sub_id: sub.id,
            user_uid: null,
            running: false,
            paused: false,
            finished_step: true,
            finished: false,
            error: null,
            timestamp_start: Date.now()
        };

        await db_api.insertRecordIntoTable('subscriptions', {
            ...sub,
            refresh_status: {
                active: false,
                phase: 'queued',
                discovered_count: 1,
                total_count: 1,
                new_items_count: 1,
                queued_count: 1
            }
        });
        await archive_api.addToArchive('youtube', 'join-only-video', 'video', 'Members-only video', null, sub.id);
        await db_api.insertRecordIntoTable('download_queue', archived_download);

        const refreshed_sub = await subscriptions_api.getSubscription(sub.id);

        assert(refreshed_sub);
        assert.strictEqual(refreshed_sub['refresh_status']['pending_download_count'], 0);
        assert.strictEqual(refreshed_sub['refresh_status']['running_download_count'], 0);
        assert.strictEqual(refreshed_sub['refresh_status']['queued_count'], 0);
        assert.strictEqual(refreshed_sub['refresh_status']['new_items_count'], 0);
        assert.strictEqual(refreshed_sub['refresh_status']['skipped_count'], 1);
        assert.strictEqual(refreshed_sub['refresh_status']['phase'], 'complete');

        const remaining_downloads = await db_api.getRecords('download_queue', {sub_id: sub.id});
        assert.strictEqual(remaining_downloads.length, 0);
    });
    it('Cancels an archived subscription download already running before removing it', async function() {
        const original_cancelDownload = downloader_api.cancelDownload;
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'archived_running_sub'});
        const running_download = {
            uid: uuid(),
            url: 'https://example.com/watch/archived-running',
            type: 'video',
            title: 'Archived and running',
            options: {},
            sub_id: sub.id,
            user_uid: null,
            prefetched_info: [{id: 'archived-running', extractor: 'generic', webpage_url: 'https://example.com/watch/archived-running'}],
            running: true,
            paused: false,
            finished_step: true,
            finished: false,
            error: null,
            timestamp_start: Date.now()
        };
        const cancelled = [];
        // Gone by the time it is cancelled, which does not stop it being removed.
        downloader_api.cancelDownload = async (download_uid) => {
            cancelled.push(download_uid);
            throw new Error('No such download');
        };

        try {
            await db_api.insertRecordIntoTable('subscriptions', sub);
            await archive_api.addToArchive('generic', 'archived-running', 'video', 'Archived and running', null, sub.id);
            await db_api.insertRecordIntoTable('download_queue', running_download);

            await subscriptions_api.getSubscription(sub.id);

            assert.deepStrictEqual(cancelled, [running_download.uid]);
            assert.deepStrictEqual(await db_api.getRecords('download_queue', {sub_id: sub.id}), []);
        } finally {
            downloader_api.cancelDownload = original_cancelDownload;
        }
    });
    it('Reports skipped finished subscription downloads in refresh status', async function() {
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'skipped_finished_sub'});

        await db_api.insertRecordIntoTable('subscriptions', {
            ...sub,
            refresh_status: {
                active: false,
                phase: 'queued',
                discovered_count: 2,
                total_count: 2,
                new_items_count: 2,
                queued_count: 2
            }
        });
        await db_api.insertRecordIntoTable('download_queue', {
            uid: uuid(),
            url: 'https://www.youtube.com/watch?v=join-only-video-1',
            type: 'video',
            title: 'Members-only video 1',
            options: {},
            sub_id: sub.id,
            user_uid: null,
            running: false,
            paused: false,
            finished_step: true,
            finished: true,
            error: 'Error while retrieving info on video: Join this channel to get access to members-only content',
            error_type: 'join_only',
            timestamp_start: Date.now()
        });
        await db_api.insertRecordIntoTable('download_queue', {
            uid: uuid(),
            url: 'https://www.youtube.com/watch?v=join-only-video-2',
            type: 'video',
            title: 'Members-only video 2',
            options: {},
            sub_id: sub.id,
            user_uid: null,
            running: false,
            paused: false,
            finished_step: true,
            finished: true,
            error: 'Error while retrieving info on video: Join this channel to get access to members-only content',
            error_type: 'join_only',
            timestamp_start: Date.now()
        });

        const refreshed_sub = await subscriptions_api.getSubscription(sub.id);

        assert(refreshed_sub);
        assert.strictEqual(refreshed_sub['refresh_status']['pending_download_count'], 0);
        assert.strictEqual(refreshed_sub['refresh_status']['running_download_count'], 0);
        assert.strictEqual(refreshed_sub['refresh_status']['queued_count'], 2);
        assert.strictEqual(refreshed_sub['refresh_status']['new_items_count'], 2);
        assert.strictEqual(refreshed_sub['refresh_status']['skipped_count'], 2);
        assert.strictEqual(refreshed_sub['refresh_status']['phase'], 'complete');

        const stored_sub = await db_api.getRecord('subscriptions', {id: sub.id});
        assert.strictEqual(stored_sub['refresh_status']['skipped_count'], 2);
        assert.strictEqual(stored_sub['refresh_status']['phase'], 'complete');
    });
    it('Projects heavyweight queue records while retrieving subscription status', async function() {
        const original_get_records = db_api.getRecords;
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'projected_status_sub'});
        const refresh_started_at = Date.now() - 1000;
        const pending_uid = uuid();

        await db_api.insertRecordIntoTable('subscriptions', {
            ...sub,
            refresh_status: {
                active: false,
                phase: 'queued',
                discovered_count: 2,
                total_count: 2,
                new_items_count: 2,
                queued_count: 2,
                started_at: refresh_started_at
            }
        });
        await archive_api.addToArchive('youtube', 'archived-pending-video', 'video', 'Archived pending video', null, sub.id);
        await db_api.insertRecordIntoTable('download_queue', {
            uid: pending_uid,
            url: 'https://example.com/not-a-source-url',
            type: 'video',
            title: 'Archived pending video',
            sub_id: sub.id,
            running: false,
            finished: false,
            error: null,
            prefetched_info: [{
                extractor: 'youtube',
                id: 'archived-pending-video',
                title: 'Archived pending video',
                formats: [{
                    manifest: 'unused-heavy-format-data'
                }]
            }],
            unused_heavy_payload: 'unused-heavy-queue-data'
        });
        await db_api.insertRecordIntoTable('download_queue', {
            uid: uuid(),
            url: 'https://www.youtube.com/watch?v=skipped-video',
            type: 'video',
            title: 'Skipped video',
            sub_id: sub.id,
            running: false,
            finished: true,
            error: 'Join this channel to get access to members-only content',
            error_summary: 'Join this channel to get access to members-only content',
            error_type: 'join_only',
            timestamp_start: Date.now(),
            prefetched_info: [{
                formats: [{
                    manifest: 'unused-heavy-finished-data'
                }]
            }],
            unused_heavy_payload: 'unused-heavy-finished-queue-data'
        });

        const captured_calls = [];
        try {
            db_api.getRecords = async (...args) => {
                captured_calls.push(args);
                return await original_get_records(...args);
            };

            const refreshed_sub = await subscriptions_api.getSubscription(sub.id);

            assert(refreshed_sub);
            assert.strictEqual(refreshed_sub['refresh_status']['pending_download_count'], 0);
            assert.strictEqual(refreshed_sub['refresh_status']['skipped_count'], 2);
        } finally {
            db_api.getRecords = original_get_records;
        }

        const pending_read = captured_calls.find(call =>
            call[0] === 'download_queue'
            && call[1] && call[1].finished === false
            && call[2] === false
        );
        const skipped_read = captured_calls.find(call =>
            call[0] === 'download_queue'
            && call[1] && call[1].finished === true
            && call[1].error
            && call[2] === false
        );
        const archive_read = captured_calls.find(call => call[0] === 'archives');

        assert(pending_read);
        assert(pending_read[5].includes('prefetched_info.0.id'));
        assert(!pending_read[5].includes('prefetched_info'));
        assert(!pending_read[5].includes('unused_heavy_payload'));
        assert(skipped_read);
        assert.deepStrictEqual(skipped_read[5], [
            'error',
            'error_summary',
            'error_type',
            'timestamp_start'
        ]);
        assert(archive_read);
        assert.deepStrictEqual(archive_read[5], ['extractor', 'id']);
    });
    it('Uses Mongo-compatible nested array projections for pending subscription downloads', async function() {
        const original_get_records = db_api.getRecords;
        const original_is_using_mongo_db = db_api.isUsingMongoDB;
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'mongo_projection_sub'});
        const captured_calls = [];

        await db_api.insertRecordIntoTable('subscriptions', sub);

        try {
            db_api.isUsingMongoDB = () => true;
            db_api.getRecords = async (...args) => {
                captured_calls.push(args);
                return await original_get_records(...args);
            };

            const refreshed_sub = await subscriptions_api.getSubscription(sub.id);
            assert(refreshed_sub);
        } finally {
            db_api.getRecords = original_get_records;
            db_api.isUsingMongoDB = original_is_using_mongo_db;
        }

        const pending_read = captured_calls.find(call =>
            call[0] === 'download_queue'
            && call[1] && call[1].finished === false
            && call[2] === false
        );
        assert(pending_read);
        assert(pending_read[5].includes('prefetched_info.id'));
        assert(!pending_read[5].includes('prefetched_info.0.id'));
    });
    it('Update subscription', async function () {
        await subscriptions_api.subscribe(new_sub, null, true);
        const sub_update = Object.assign({}, new_sub, {name: 'updated_name'});
        await subscriptions_api.updateSubscription(sub_update);
        const updated_sub = await db_api.getRecord('subscriptions', {id: new_sub['id']});
        assert(updated_sub['name'] === 'updated_name');
    });
    it('Update subscription applies a partial update over the stored settings', async function () {
        await subscriptions_api.subscribe(Object.assign({}, new_sub, {maxQuality: '1080', custom_args: '--verbose'}), null, true);

        assert.strictEqual(await subscriptions_api.updateSubscription({id: new_sub['id'], paused: false}), true);

        const updated_sub = await db_api.getRecord('subscriptions', {id: new_sub['id']});
        assert.strictEqual(updated_sub['paused'], false);
        assert.strictEqual(updated_sub['maxQuality'], '1080');
        assert.strictEqual(updated_sub['custom_args'], '--verbose');
        assert.strictEqual(updated_sub['name'], 'test_sub');
    });
    it('Update subscription leaves the fields the backend owns alone', async function () {
        await subscriptions_api.subscribe(new_sub, null, true);
        const refresh_status = {active: true, phase: 'collecting', discovered_count: 7};
        await db_api.updateRecord('subscriptions', {id: new_sub['id']}, {
            downloading: true,
            refresh_status: refresh_status,
            artwork_file: `${new_sub['id']}.jpg`,
            artwork_updated_at: 1234
        });

        // What a page holding a copy from before the check started would send back.
        const stale_update = Object.assign({}, new_sub, {
            paused: true,
            downloading: false,
            refresh_status: {active: false, phase: 'idle', discovered_count: 0},
            file_count: 99,
            thumbnail_file_uid: 'not-a-file',
            artwork_file: '../../users.json',
            artwork_updated_at: 1
        });
        assert.strictEqual(await subscriptions_api.updateSubscription(stale_update), true);

        const updated_sub = await db_api.getRecord('subscriptions', {id: new_sub['id']});
        assert.strictEqual(updated_sub['paused'], true);
        assert.strictEqual(updated_sub['downloading'], true);
        assert.strictEqual(updated_sub['refresh_status'].phase, 'collecting');
        assert.strictEqual(updated_sub['refresh_status'].discovered_count, 7);
        assert.strictEqual(updated_sub['file_count'], undefined);
        assert.strictEqual(updated_sub['thumbnail_file_uid'], undefined);
        assert.strictEqual(updated_sub['artwork_file'], `${new_sub['id']}.jpg`);
        assert.strictEqual(updated_sub['artwork_updated_at'], 1234);
    });
    it('Update subscription refuses an update that names no subscription', async function () {
        assert.strictEqual(await subscriptions_api.updateSubscription(null), false);
        assert.strictEqual(await subscriptions_api.updateSubscription({paused: true}), false);
        assert.strictEqual(await subscriptions_api.updateSubscription({id: 'missing-sub', paused: true}), false);
    });
    it('Summarises subscriptions with what their cards show', async function () {
        await subscriptions_api.subscribe(new_sub, null, true);
        const older_file = {uid: uuid(), sub_id: new_sub['id'], title: 'Older', thumbnailPath: 'video/older.jpg', registered: 100};
        const newest_file = {uid: uuid(), sub_id: new_sub['id'], title: 'Newest', thumbnailPath: 'video/newest.jpg', registered: 300};
        const without_thumbnail = {uid: uuid(), sub_id: new_sub['id'], title: 'No thumbnail', registered: 400};
        await db_api.insertRecordsIntoTable('files', [older_file, newest_file, without_thumbnail]);
        await db_api.insertRecordIntoTable('download_queue', {
            uid: uuid(), sub_id: new_sub['id'], running: true, finished: false, timestamp_start: Date.now()
        });
        await db_api.insertRecordIntoTable('download_queue', {
            uid: uuid(), sub_id: new_sub['id'], running: false, finished: false, timestamp_start: Date.now()
        });

        const summaries = await subscriptions_api.getSubscriptionSummaries(null);

        assert.strictEqual(summaries.length, 1);
        const summary = summaries[0];
        assert.strictEqual(summary.file_count, 3);
        // The newest file that has a thumbnail, not simply the newest file.
        assert.strictEqual(summary.thumbnail_file_uid, newest_file.uid);
        assert.strictEqual(summary.refresh_status.pending_download_count, 2);
        assert.strictEqual(summary.refresh_status.running_download_count, 1);
        assert.strictEqual(summary.downloading, true);
        assert.strictEqual(summary.videos, undefined);
        assert.strictEqual(summary.child_process, undefined);
    });
    it('Summarises a subscription that has downloaded nothing yet', async function () {
        await subscriptions_api.subscribe(new_sub, null, true);

        const [summary] = await subscriptions_api.getSubscriptionSummaries(null);

        assert.strictEqual(summary.file_count, 0);
        assert.strictEqual(summary.thumbnail_file_uid, null);
        assert.strictEqual(summary.refresh_status.phase, 'idle');
        assert.strictEqual(summary.downloading, false);
    });
    it('Backfills and appends to an automatic subscription playlist', async function () {
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'automatic_playlist_sub',
            auto_create_playlist: false
        });
        const first_file = {
            uid: uuid(),
            sub_id: sub.id,
            title: 'First file',
            thumbnailURL: 'https://example.com/first.jpg',
            duration: 30,
            registered: 100
        };
        const second_file = {
            uid: uuid(),
            sub_id: sub.id,
            title: 'Second file',
            thumbnailURL: 'https://example.com/second.jpg',
            duration: 45,
            registered: 200
        };
        const third_file = {
            uid: uuid(),
            sub_id: sub.id,
            title: 'Third file',
            thumbnailURL: 'https://example.com/third.jpg',
            duration: 60,
            registered: 300
        };

        await subscriptions_api.subscribe(sub, null, true);
        await db_api.insertRecordIntoTable('files', second_file);
        await db_api.insertRecordIntoTable('files', first_file);

        const enabled_sub = Object.assign({}, sub, {auto_create_playlist: true});
        assert.strictEqual(await subscriptions_api.updateSubscription(enabled_sub), true);

        let playlists = await db_api.getRecords('playlists', {source_sub_id: sub.id});
        assert.strictEqual(playlists.length, 1);
        assert.strictEqual(playlists[0].name, sub.name);
        assert.deepStrictEqual(playlists[0].uids, [first_file.uid, second_file.uid]);
        assert.strictEqual(playlists[0].duration, 75);

        await db_api.updateRecord('playlists', {id: playlists[0].id}, {
            uids: [...playlists[0].uids, 'deleted-file']
        });
        await db_api.insertRecordIntoTable('files', third_file);
        await Promise.all([
            files_api.syncSubscriptionPlaylist(sub.id, null, third_file.uid),
            files_api.syncSubscriptionPlaylist(sub.id, null, third_file.uid)
        ]);

        playlists = await db_api.getRecords('playlists', {source_sub_id: sub.id});
        assert.strictEqual(playlists.length, 1);
        assert.deepStrictEqual(playlists[0].uids, [first_file.uid, second_file.uid, third_file.uid]);
        assert.strictEqual(playlists[0].duration, 135);
    });
    it('Update subscription property', async function () {
        await subscriptions_api.subscribe(new_sub, null, true);
        const sub_update = Object.assign({}, new_sub, {name: 'updated_name'});
        await subscriptions_api.updateSubscriptionPropertyMultiple([sub_update], {name: 'updated_name'});
        const updated_sub = await db_api.getRecord('subscriptions', {id: new_sub['id']});
        assert(updated_sub['name'] === 'updated_name');
    });
    it('Write subscription metadata', async function() {
        const metadata_path = path.join('subscriptions', 'channels', 'test_sub', 'subscription_backup.json');
        if (fs.existsSync(metadata_path)) fs.unlinkSync(metadata_path);
        await subscriptions_api.subscribe(new_sub, null, true);
        assert(fs.existsSync(metadata_path));
    });
    it('Writes subscription metadata into the sanitized folder used for downloads', async function() {
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'Full Documentaries | FRONTLINE',
            isPlaylist: true
        });
        const expected_subscription_path = path.join('subscriptions', 'playlists', 'Full Documentaries - FRONTLINE');
        const raw_subscription_path = path.join('subscriptions', 'playlists', 'Full Documentaries | FRONTLINE');
        const metadata_path = path.join(expected_subscription_path, 'subscription_backup.json');

        config_api.setConfigItem('ytdl_replace_invalid_filename_chars', true);
        config_api.setConfigItem('ytdl_invalid_filename_replacement', '-');

        try {
            await fs.remove(expected_subscription_path);
            await fs.remove(raw_subscription_path);

            const success = subscriptions_api.writeSubscriptionMetadata(sub);
            const download_options = subscriptions_api.generateOptionsForSubscriptionDownload(sub, null);
            await db_api.insertRecordIntoTable('subscriptions', sub);
            const subscription_dir = (await db_api.getFileDirectoriesAndDBs()).find(dir => dir.sub_id === sub.id);

            assert.strictEqual(success, true);
            assert.strictEqual(fs.existsSync(metadata_path), true);
            assert.strictEqual(fs.existsSync(path.join(raw_subscription_path, 'subscription_backup.json')), false);
            assert.strictEqual(download_options.customFileFolderPath, expected_subscription_path);
            assert.strictEqual(download_options.customArchivePath, path.join('subscriptions', 'archives', 'Full Documentaries - FRONTLINE'));
            assert(subscription_dir);
            assert.strictEqual(subscription_dir.basePath, expected_subscription_path);
            assert.strictEqual(subscription_dir.archive_path, path.join('subscriptions', 'archives', 'Full Documentaries - FRONTLINE'));
        } finally {
            await fs.remove(expected_subscription_path);
            await fs.remove(raw_subscription_path);
        }
    });
    it('Writes flat subscription metadata outside the downloads folder', async function() {
        const original_subscriptions_base_path = config_api.getConfigItem('ytdl_subscriptions_base_path');
        const test_base_path = path.join('appdata', 'flat-subscription-metadata');
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'flat_metadata_sub',
            isPlaylist: false,
            use_subfolder: false
        });
        const metadata_path = path.join(test_base_path, 'channels', '.metadata', 'flat_metadata_sub', 'subscription_backup.json');
        const root_metadata_path = path.join(test_base_path, 'channels', 'subscription_backup.json');

        config_api.setConfigItem('ytdl_subscriptions_base_path', test_base_path);

        try {
            await fs.remove(test_base_path);

            const success = subscriptions_api.writeSubscriptionMetadata(sub);
            const download_options = subscriptions_api.generateOptionsForSubscriptionDownload(sub, null);
            await db_api.insertRecordIntoTable('subscriptions', sub);
            const subscription_dir = (await db_api.getFileDirectoriesAndDBs()).find(dir => dir.sub_id === sub.id);

            assert.strictEqual(success, true);
            assert.strictEqual(fs.existsSync(metadata_path), true);
            assert.strictEqual(fs.existsSync(root_metadata_path), false);
            assert.strictEqual(download_options.customFileFolderPath, path.join(test_base_path, 'channels'));
            assert(subscription_dir);
            assert.strictEqual(subscription_dir.basePath, path.join(test_base_path, 'channels'));
        } finally {
            config_api.setConfigItem('ytdl_subscriptions_base_path', original_subscriptions_base_path);
            await fs.remove(test_base_path);
        }
    });
    it('Moves subscription files when toggling the subscription name folder setting', async function() {
        const original_subscriptions_base_path = config_api.getConfigItem('ytdl_subscriptions_base_path');
        const test_base_path = path.join('appdata', 'subscription-folder-toggle');
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'move_sub',
            isPlaylist: false,
            use_subfolder: true
        });
        const nested_dir = path.join(test_base_path, 'channels', 'move_sub');
        const flat_dir = path.join(test_base_path, 'channels');
        const nested_media_path = path.join(nested_dir, 'Episode 1.mp4');
        const nested_info_path = path.join(nested_dir, 'Episode 1.info.json');
        const nested_thumbnail_path = path.join(nested_dir, 'Episode 1.jpg');
        const flat_media_path = path.join(flat_dir, 'Episode 1.mp4');
        const flat_info_path = path.join(flat_dir, 'Episode 1.info.json');
        const flat_thumbnail_path = path.join(flat_dir, 'Episode 1.jpg');
        const file_uid = uuid();

        config_api.setConfigItem('ytdl_subscriptions_base_path', test_base_path);

        try {
            await fs.remove(test_base_path);
            await fs.outputFile(nested_media_path, 'video');
            await fs.outputJSON(nested_info_path, {id: 'episode-1', extractor: 'youtube'});
            await fs.outputFile(nested_thumbnail_path, 'thumb');
            await db_api.insertRecordIntoTable('subscriptions', sub);
            await db_api.insertRecordIntoTable('files', {
                uid: file_uid,
                sub_id: sub.id,
                path: nested_media_path,
                isAudio: false,
                url: 'https://example.com/episode-1',
                title: 'Episode 1'
            });

            const flat_sub_update = Object.assign({}, sub, {use_subfolder: false});
            const flattened = await subscriptions_api.updateSubscription(flat_sub_update);

            assert.strictEqual(flattened, true);
            assert.strictEqual(fs.existsSync(flat_media_path), true);
            assert.strictEqual(fs.existsSync(flat_info_path), true);
            assert.strictEqual(fs.existsSync(flat_thumbnail_path), true);
            assert.strictEqual(fs.existsSync(nested_media_path), false);
            assert.strictEqual(fs.existsSync(nested_dir), false);
            assert.strictEqual(fs.existsSync(path.join(flat_dir, '.metadata', 'move_sub', 'subscription_backup.json')), true);

            let moved_file = await db_api.getRecord('files', {uid: file_uid});
            assert.strictEqual(moved_file.path, flat_media_path);

            const nested_sub_update = Object.assign({}, flat_sub_update, {use_subfolder: true});
            const nested = await subscriptions_api.updateSubscription(nested_sub_update);

            assert.strictEqual(nested, true);
            assert.strictEqual(fs.existsSync(nested_media_path), true);
            assert.strictEqual(fs.existsSync(nested_info_path), true);
            assert.strictEqual(fs.existsSync(nested_thumbnail_path), true);
            assert.strictEqual(fs.existsSync(flat_media_path), false);
            assert.strictEqual(fs.existsSync(path.join(nested_dir, 'subscription_backup.json')), true);
            assert.strictEqual(fs.existsSync(path.join(flat_dir, '.metadata', 'move_sub', 'subscription_backup.json')), false);

            moved_file = await db_api.getRecord('files', {uid: file_uid});
            assert.strictEqual(moved_file.path, nested_media_path);
        } finally {
            config_api.setConfigItem('ytdl_subscriptions_base_path', original_subscriptions_base_path);
            await fs.remove(test_base_path);
        }
    });
    it('Does not remove other flat subscription files when unsubscribing with delete mode', async function() {
        const original_subscriptions_base_path = config_api.getConfigItem('ytdl_subscriptions_base_path');
        const test_base_path = path.join('appdata', 'flat-subscription-unsubscribe');
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'flat_delete_sub',
            use_subfolder: false
        });
        const other_sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'flat_keep_sub',
            use_subfolder: false
        });
        const delete_file_path = path.join(test_base_path, 'channels', 'Delete Me.mp4');
        const keep_file_path = path.join(test_base_path, 'channels', 'Keep Me.mp4');

        config_api.setConfigItem('ytdl_subscriptions_base_path', test_base_path);

        try {
            await fs.remove(test_base_path);
            await fs.outputFile(delete_file_path, 'delete');
            await fs.outputFile(keep_file_path, 'keep');
            await db_api.insertRecordIntoTable('subscriptions', sub);
            await db_api.insertRecordIntoTable('subscriptions', other_sub);
            await db_api.insertRecordIntoTable('files', {
                uid: 'delete-flat-file',
                sub_id: sub.id,
                path: delete_file_path,
                isAudio: false,
                url: 'https://example.com/delete',
                title: 'Delete Me'
            });
            await db_api.insertRecordIntoTable('files', {
                uid: 'keep-flat-file',
                sub_id: other_sub.id,
                path: keep_file_path,
                isAudio: false,
                url: 'https://example.com/keep',
                title: 'Keep Me'
            });

            const result = await subscriptions_api.unsubscribe(sub.id, true);

            assert.strictEqual(result.success, true);
            assert.strictEqual(fs.existsSync(delete_file_path), false);
            assert.strictEqual(fs.existsSync(keep_file_path), true);
            assert.strictEqual(!!(await db_api.getRecord('subscriptions', {id: sub.id})), false);
            assert.strictEqual(!!(await db_api.getRecord('subscriptions', {id: other_sub.id})), true);
        } finally {
            config_api.setConfigItem('ytdl_subscriptions_base_path', original_subscriptions_base_path);
            await fs.remove(test_base_path);
        }
    });
    it('Leaves the files of another subscription in the same folder when unsubscribing with delete mode', async function() {
        const original_subscriptions_base_path = config_api.getConfigItem('ytdl_subscriptions_base_path');
        const test_base_path = path.join('appdata', 'shared-subscription-folder');
        // Two names that make the one folder, as what a folder name cannot hold is replaced.
        const kept_sub = Object.assign({}, new_sub, {id: uuid(), name: 'AC/DC', url: 'https://example.com/c/acdc'});
        const leaving_sub = Object.assign({}, new_sub, {id: uuid(), name: 'AC_DC', url: 'https://example.com/c/ac_dc'});
        const kept_file_path = path.join(test_base_path, 'channels', 'AC_DC', 'Highway.mp4');
        const leaving_file_path = path.join(test_base_path, 'channels', 'AC_DC', 'Thunder.mp4');

        config_api.setConfigItem('ytdl_subscriptions_base_path', test_base_path);

        try {
            await fs.remove(test_base_path);
            await fs.outputFile(kept_file_path, 'kept');
            await fs.outputFile(leaving_file_path, 'leaving');
            await db_api.insertRecordIntoTable('subscriptions', kept_sub);
            await db_api.insertRecordIntoTable('subscriptions', leaving_sub);
            await db_api.insertRecordIntoTable('files', {
                uid: 'kept-shared-file',
                sub_id: kept_sub.id,
                path: kept_file_path,
                isAudio: false,
                url: 'https://example.com/highway',
                title: 'Highway'
            });
            await db_api.insertRecordIntoTable('files', {
                uid: 'leaving-shared-file',
                sub_id: leaving_sub.id,
                path: leaving_file_path,
                isAudio: false,
                url: 'https://example.com/thunder',
                title: 'Thunder'
            });

            const result = await subscriptions_api.unsubscribe(leaving_sub.id, true);

            assert.strictEqual(result.success, true);
            assert.strictEqual(fs.existsSync(leaving_file_path), false);
            // The folder was deleted whole, with the other subscription's files in it.
            assert.strictEqual(fs.existsSync(kept_file_path), true);
            assert(await db_api.getRecord('files', {uid: 'kept-shared-file'}));
        } finally {
            config_api.setConfigItem('ytdl_subscriptions_base_path', original_subscriptions_base_path);
            await fs.remove(test_base_path);
        }
    });
    it('Moves no file over one already where it would go, and keeps the setting as it was', async function() {
        const original_subscriptions_base_path = config_api.getConfigItem('ytdl_subscriptions_base_path');
        const test_base_path = path.join('appdata', 'subscription-move-conflict');
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'move_conflict_sub', use_subfolder: true});
        const own_file_path = path.join(test_base_path, 'channels', 'move_conflict_sub', 'Clash.mp4');
        const other_file_path = path.join(test_base_path, 'channels', 'Clash.mp4');

        config_api.setConfigItem('ytdl_subscriptions_base_path', test_base_path);

        try {
            await fs.remove(test_base_path);
            await fs.outputFile(own_file_path, 'own');
            await fs.outputFile(other_file_path, 'other');
            await db_api.insertRecordIntoTable('subscriptions', sub);
            await db_api.insertRecordIntoTable('files', {
                uid: 'move-conflict-file',
                sub_id: sub.id,
                path: own_file_path,
                isAudio: false,
                url: 'https://example.com/clash',
                title: 'Clash'
            });

            // Out of its own folder, its file would land on one already there.
            const updated = await subscriptions_api.updateSubscription({id: sub.id, use_subfolder: false});

            assert.strictEqual(updated, false);
            assert.strictEqual(await fs.readFile(own_file_path, 'utf8'), 'own');
            assert.strictEqual(await fs.readFile(other_file_path, 'utf8'), 'other');
            assert.strictEqual((await db_api.getRecord('subscriptions', {id: sub.id})).use_subfolder, true);
            assert.strictEqual((await db_api.getRecord('files', {uid: 'move-conflict-file'})).path, own_file_path);
        } finally {
            config_api.setConfigItem('ytdl_subscriptions_base_path', original_subscriptions_base_path);
            await fs.remove(test_base_path);
        }
    });
    it('Does not let path separators split subscription metadata folders', async function() {
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'Folder/Playlist',
            isPlaylist: true
        });
        const expected_subscription_path = path.join('subscriptions', 'playlists', 'Folder_Playlist');
        const nested_subscription_path = path.join('subscriptions', 'playlists', 'Folder');
        const metadata_path = path.join(expected_subscription_path, 'subscription_backup.json');

        try {
            await fs.remove(expected_subscription_path);
            await fs.remove(nested_subscription_path);

            const success = subscriptions_api.writeSubscriptionMetadata(sub);

            assert.strictEqual(success, true);
            assert.strictEqual(fs.existsSync(metadata_path), true);
            assert.strictEqual(fs.existsSync(path.join(nested_subscription_path, 'Playlist', 'subscription_backup.json')), false);
        } finally {
            await fs.remove(expected_subscription_path);
            await fs.remove(nested_subscription_path);
        }
    });
    it('Streams subscription videos with flat playlist metadata and queues them in batches before discovery completes', async function() {
        // Queueing 65 real database records can exceed the default two-second limit
        // under coverage. Allow both progress checks to finish before Mocha times out.
        this.timeout(15000);
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'batched_sub'});
        const fake_outputs = Array.from({length: 65}, (_, index) => ({
            webpage_url: `https://www.youtube.com/watch?v=video-${index}`,
            title: `Video ${index}`,
            extractor: 'youtube',
            id: `video-${index}`,
            playlist_count: 65,
            playlist_index: index + 1
        }));
        let captured_args = null;
        let resolve_stream = null;
        let callback_resolved = false;

        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args, line_handlers = {}) => {
            captured_args = args;
            return {
                child_process: {pid: 4321},
                callback: new Promise(resolve => {
                    resolve_stream = () => {
                        callback_resolved = true;
                        resolve({err: null});
                    };

                    setTimeout(() => {
                        for (const output_json of fake_outputs) {
                            if (typeof line_handlers.onStdoutLine === 'function') {
                                line_handlers.onStdoutLine(JSON.stringify(output_json));
                            }
                        }
                    }, 0);
                })
            };
        };

        try {
            await subscriptions_api.subscribe(sub, null, true);
            const started = await subscriptions_api.getVideosForSub(sub.id);
            assert.strictEqual(started, true);

            const queued_before_completion = await waitForCondition(async () => {
                if (callback_resolved) return false;
                const in_progress_sub = await subscriptions_api.getSubscription(sub.id);
                return !!(in_progress_sub
                    && in_progress_sub.refresh_status.phase === 'queueing'
                    && in_progress_sub.refresh_status.queued_count > 0
                    && in_progress_sub.refresh_status.queued_count < fake_outputs.length
                    && in_progress_sub.refresh_status.discovered_count === fake_outputs.length);
            }, 5000);
            assert.strictEqual(queued_before_completion, true);
            assert.strictEqual(callback_resolved, false);

            const in_progress_sub = await subscriptions_api.getSubscription(sub.id);
            const queued_before_completion_count = in_progress_sub.refresh_status.queued_count;
            assert(in_progress_sub);
            assert(queued_before_completion_count > 0);
            assert(queued_before_completion_count < fake_outputs.length);

            const queued_downloads_before_completion = await db_api.getRecords('download_queue', {sub_id: sub.id});
            assert(queued_downloads_before_completion.length > 0);
            assert(queued_downloads_before_completion.length < fake_outputs.length);

            resolve_stream();

            const completed = await waitForCondition(async () => {
                const refreshed_sub = await subscriptions_api.getSubscription(sub.id);
                return !!(refreshed_sub && !refreshed_sub.downloading);
            }, 5000);
            assert.strictEqual(completed, true);

            assert(captured_args.includes('--flat-playlist'));
            assert(captured_args.includes('--dump-json'));
            assert(!captured_args.includes('-o'));
            assert(!captured_args.includes('--write-info-json'));
            assert(!captured_args.includes('--print-json'));

            const queued_downloads = await db_api.getRecords('download_queue', {sub_id: sub.id});
            assert.strictEqual(queued_downloads.length, fake_outputs.length);
            assert(queued_downloads.every(download => download.prefetched_info === null));
            assert(queued_downloads.every(download => download.options.concurrentQueueGroupKey === 'subscription-downloads'));
            assert(queued_downloads.every(download => download.options.concurrentQueueGroupLimit === downloader_api.getExclusivePlaylistConcurrencyLimit()));

            const refreshed_sub = await subscriptions_api.getSubscription(sub.id);
            assert(refreshed_sub);
            assert.strictEqual(refreshed_sub.refresh_status.phase, 'queued');
            assert.strictEqual(refreshed_sub.refresh_status.queued_count, fake_outputs.length);
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }
    });
    it('Compacts prefetched subscription formats while retaining expected-size fields', async function() {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'compacted_formats_sub',
            timerange: 'now-7days'
        });
        const fake_output = {
            webpage_url: 'https://www.youtube.com/watch?v=compacted-formats',
            _filename: 'subscriptions/channels/compacted_formats_sub/Compacted formats.mp4',
            title: 'Compacted formats',
            extractor: 'youtube',
            id: 'compacted-formats',
            format_id: '137+140',
            duration: 10,
            formats: [
                {
                    format_id: '137',
                    filesize: null,
                    filesize_approx: null,
                    duration: 10,
                    tbr: 800,
                    vbr: 750,
                    abr: 0,
                    url: `https://media.example/video?payload=${'v'.repeat(20000)}`,
                    fragments: Array.from({length: 100}, (_, index) => ({path: `fragment-${index}`}))
                },
                {
                    format_id: '140',
                    filesize: 500,
                    filesize_approx: 600,
                    duration: 10,
                    tbr: 128,
                    vbr: 0,
                    abr: 128,
                    url: `https://media.example/audio?payload=${'a'.repeat(20000)}`
                }
            ]
        };

        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args, line_handlers = {}) => {
            if (typeof line_handlers.onStdoutLine === 'function') {
                line_handlers.onStdoutLine(JSON.stringify(fake_output));
            }
            return {
                child_process: {pid: 4321},
                callback: Promise.resolve({err: null})
            };
        };

        try {
            await subscriptions_api.subscribe(sub, null, true);
            const started = await subscriptions_api.getVideosForSub(sub.id);
            assert.strictEqual(started, true);

            const completed = await waitForCondition(async () => {
                const refreshed_sub = await subscriptions_api.getSubscription(sub.id);
                return !!(refreshed_sub && !refreshed_sub.downloading);
            });
            assert.strictEqual(completed, true);
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }

        const queued_downloads = await db_api.getRecords('download_queue', {sub_id: sub.id});
        assert.strictEqual(queued_downloads.length, 1);

        const prefetched_info = queued_downloads[0].prefetched_info;
        assert(Array.isArray(prefetched_info));
        assert.strictEqual(prefetched_info.length, 1);
        assert.deepStrictEqual(
            Object.keys(prefetched_info[0].formats[0]).sort(),
            ['abr', 'duration', 'filesize', 'filesize_approx', 'format_id', 'tbr', 'vbr'].sort()
        );
        assert.strictEqual(prefetched_info[0].formats[0].url, undefined);
        assert.strictEqual(prefetched_info[0].formats[0].fragments, undefined);
        assert.strictEqual(utils.getExpectedFileSize(prefetched_info), 1000500);
    });
    it('Applies global custom args when discovering subscription videos', async function() {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'global_args_sub',
            custom_args: '--sleep-interval,,2'
        });
        let captured_args = null;

        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args) => {
            captured_args = args;
            return {
                child_process: {pid: 4321},
                callback: Promise.resolve({err: null})
            };
        };

        try {
            config_api.setConfigItem('ytdl_custom_args', '--resize-buffer');
            await subscriptions_api.subscribe(sub, null, true);
            const started = await subscriptions_api.getVideosForSub(sub.id);
            assert.strictEqual(started, true);

            const completed = await waitForCondition(async () => {
                const refreshed_sub = await subscriptions_api.getSubscription(sub.id);
                return !!(refreshed_sub && !refreshed_sub.downloading);
            });
            assert.strictEqual(completed, true);
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }

        const sleep_interval_index = captured_args.indexOf('--sleep-interval');
        assert(captured_args.includes('--resize-buffer'));
        assert(sleep_interval_index !== -1);
        assert.strictEqual(captured_args[sleep_interval_index + 1], '2');
    });
    it('Skips join-only flat playlist entries before queueing subscription downloads', async function() {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const original_skip_join_only = config_api.getConfigItem('ytdl_skip_join_only_videos');
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'skip_join_only_sub'});
        const public_output = {
            _type: 'url',
            ie_key: 'Youtube',
            extractor: 'youtube',
            extractor_key: 'Youtube',
            id: 'public-video',
            url: 'https://www.youtube.com/watch?v=public-video',
            webpage_url: 'https://www.youtube.com/watch?v=public-video',
            title: 'Public video',
            availability: null
        };
        const join_only_output = {
            _type: 'url',
            ie_key: 'Youtube',
            extractor: 'youtube',
            extractor_key: 'Youtube',
            id: 'join-only-video',
            url: 'https://www.youtube.com/watch?v=join-only-video',
            webpage_url: 'https://www.youtube.com/watch?v=join-only-video',
            title: 'Members-only video',
            availability: 'subscriber_only'
        };

        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args, line_handlers = {}) => {
            if (typeof line_handlers.onStdoutLine === 'function') {
                line_handlers.onStdoutLine(JSON.stringify(public_output));
                line_handlers.onStdoutLine(JSON.stringify(join_only_output));
            }
            return {
                child_process: {pid: 4321},
                callback: Promise.resolve({err: null})
            };
        };

        try {
            config_api.setConfigItem('ytdl_skip_join_only_videos', true);
            await subscriptions_api.subscribe(sub, null, true);
            const started = await subscriptions_api.getVideosForSub(sub.id);
            assert.strictEqual(started, true);

            const completed = await waitForCondition(async () => {
                const refreshed_sub = await subscriptions_api.getSubscription(sub.id);
                return !!(refreshed_sub && !refreshed_sub.downloading);
            });
            assert.strictEqual(completed, true);
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
            config_api.setConfigItem('ytdl_skip_join_only_videos', original_skip_join_only);
        }

        const queued_downloads = await db_api.getRecords('download_queue', {sub_id: sub.id});
        assert.strictEqual(queued_downloads.length, 1);
        assert.strictEqual(queued_downloads[0].url, public_output.webpage_url);
        assert.strictEqual(await archive_api.existsInArchive('youtube', join_only_output.id, sub.type, sub.user_uid, sub.id), true);

        const refreshed_sub = await subscriptions_api.getSubscription(sub.id);
        assert.strictEqual(refreshed_sub.refresh_status.queued_count, 1);
        assert.strictEqual(refreshed_sub.refresh_status.skipped_count, 1);
        assert.strictEqual(refreshed_sub.refresh_status.new_items_count, 2);
    });
    it('Goes by the reported availability of an upload, not its description, to skip join-only ones', async function() {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const original_skip_join_only = config_api.getConfigItem('ytdl_skip_join_only_videos');
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'join_only_availability_sub'});
        // Full metadata, as a check with a date filter gets it: the channel's stock footer
        // invites viewers to join, on public uploads as on members-only ones.
        const channel_footer = 'Join this channel to get access to perks:\nhttps://www.youtube.com/channel/UC0123456789abcdefghijkl/join';
        const public_output = {
            extractor: 'youtube',
            extractor_key: 'Youtube',
            id: 'public-full-info',
            webpage_url: 'https://www.youtube.com/watch?v=public-full-info',
            title: 'Why I stopped making members-only videos',
            description: `A public upload.\n\n${channel_footer}`,
            availability: 'public'
        };
        const join_only_output = {
            extractor: 'youtube',
            extractor_key: 'Youtube',
            id: 'join-only-full-info',
            webpage_url: 'https://www.youtube.com/watch?v=join-only-full-info',
            title: 'Early access',
            description: 'Thanks for being a member.',
            availability: 'subscriber_only'
        };
        // A source that says nothing of availability is still judged by its title.
        const unlabelled_exclusive_output = {
            extractor: 'generic',
            extractor_key: 'Generic',
            id: 'unlabelled-exclusive',
            webpage_url: 'https://example.com/posts/unlabelled-exclusive',
            title: 'Patron-exclusive cut'
        };

        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args, line_handlers = {}) => {
            if (typeof line_handlers.onStdoutLine === 'function') {
                for (const output of [public_output, join_only_output, unlabelled_exclusive_output]) {
                    line_handlers.onStdoutLine(JSON.stringify(output));
                }
            }
            return {
                child_process: {pid: 4322},
                callback: Promise.resolve({err: null})
            };
        };

        try {
            config_api.setConfigItem('ytdl_skip_join_only_videos', true);
            await subscriptions_api.subscribe(sub, null, true);
            assert.strictEqual(await subscriptions_api.getVideosForSub(sub.id), true);

            const completed = await waitForCondition(async () => {
                const refreshed_sub = await subscriptions_api.getSubscription(sub.id);
                return !!(refreshed_sub && !refreshed_sub.downloading);
            });
            assert.strictEqual(completed, true);
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
            config_api.setConfigItem('ytdl_skip_join_only_videos', original_skip_join_only);
        }

        const queued_downloads = await db_api.getRecords('download_queue', {sub_id: sub.id});
        assert.deepStrictEqual(queued_downloads.map(download => download.url), [public_output.webpage_url]);
        assert.strictEqual(await archive_api.existsInArchive('youtube', public_output.id, sub.type, sub.user_uid, sub.id), false);
        assert.strictEqual(await archive_api.existsInArchive('youtube', join_only_output.id, sub.type, sub.user_uid, sub.id), true);
        assert.strictEqual(await archive_api.existsInArchive('generic', unlabelled_exclusive_output.id, sub.type, sub.user_uid, sub.id), true);

        const refreshed_sub = await subscriptions_api.getSubscription(sub.id);
        assert.strictEqual(refreshed_sub.refresh_status.queued_count, 1);
        assert.strictEqual(refreshed_sub.refresh_status.skipped_count, 2);
    });
    it('Filters archived flat playlist entries from cached subscription archive state', async function() {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const original_existsInArchive = archive_api.existsInArchive;
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'cached_archive_sub'});
        const archived_output = {
            _type: 'url',
            ie_key: 'Youtube',
            extractor: 'youtube',
            extractor_key: 'Youtube',
            id: 'archived-video',
            url: 'https://www.youtube.com/watch?v=archived-video',
            webpage_url: 'https://www.youtube.com/watch?v=archived-video',
            title: 'Archived video',
            availability: null
        };
        const public_output = {
            _type: 'url',
            ie_key: 'Youtube',
            extractor: 'youtube',
            extractor_key: 'Youtube',
            id: 'public-video',
            url: 'https://www.youtube.com/watch?v=public-video',
            webpage_url: 'https://www.youtube.com/watch?v=public-video',
            title: 'Public video',
            availability: null
        };

        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args, line_handlers = {}) => {
            if (typeof line_handlers.onStdoutLine === 'function') {
                line_handlers.onStdoutLine(JSON.stringify(archived_output));
                line_handlers.onStdoutLine(JSON.stringify(public_output));
            }
            return {
                child_process: {pid: 4321},
                callback: Promise.resolve({err: null})
            };
        };

        try {
            await subscriptions_api.subscribe(sub, null, true);
            await archive_api.addToArchive('youtube', archived_output.id, sub.type, archived_output.title, sub.user_uid, sub.id);
            archive_api.existsInArchive = async () => {
                throw new Error('archive lookups should be served from the subscription context');
            };

            const started = await subscriptions_api.getVideosForSub(sub.id);
            assert.strictEqual(started, true);

            const completed = await waitForCondition(async () => {
                const refreshed_sub = await subscriptions_api.getSubscription(sub.id);
                return !!(refreshed_sub && !refreshed_sub.downloading);
            });
            assert.strictEqual(completed, true);
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
            archive_api.existsInArchive = original_existsInArchive;
        }

        const queued_downloads = await db_api.getRecords('download_queue', {sub_id: sub.id});
        assert.strictEqual(queued_downloads.length, 1);
        assert.strictEqual(queued_downloads[0].url, public_output.webpage_url);
    });
    it('Applies availability match filters while queueing flat subscription entries', async function() {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'availability_filter_sub'});
        const fake_outputs = [
            {
                _type: 'url',
                ie_key: 'Youtube',
                extractor: 'youtube',
                extractor_key: 'Youtube',
                id: 'public-video',
                url: 'https://www.youtube.com/watch?v=public-video',
                webpage_url: 'https://www.youtube.com/watch?v=public-video',
                title: 'Public video',
                availability: null
            },
            {
                _type: 'url',
                ie_key: 'Youtube',
                extractor: 'youtube',
                extractor_key: 'Youtube',
                id: 'join-only-video',
                url: 'https://www.youtube.com/watch?v=join-only-video',
                webpage_url: 'https://www.youtube.com/watch?v=join-only-video',
                title: 'Members-only video',
                availability: 'subscriber_only'
            },
            {
                _type: 'url',
                ie_key: 'Youtube',
                extractor: 'youtube',
                extractor_key: 'Youtube',
                id: 'private-video',
                url: 'https://www.youtube.com/watch?v=private-video',
                webpage_url: 'https://www.youtube.com/watch?v=private-video',
                title: 'Private video',
                availability: 'private'
            }
        ];
        let captured_args = null;

        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args, line_handlers = {}) => {
            captured_args = args;
            if (typeof line_handlers.onStdoutLine === 'function') {
                for (const output_json of fake_outputs) {
                    line_handlers.onStdoutLine(JSON.stringify(output_json));
                }
            }
            return {
                child_process: {pid: 4321},
                callback: Promise.resolve({err: null})
            };
        };

        try {
            config_api.setConfigItem('ytdl_custom_args', '--match-filters,,availability=public');
            await subscriptions_api.subscribe(sub, null, true);
            const started = await subscriptions_api.getVideosForSub(sub.id);
            assert.strictEqual(started, true);

            const completed = await waitForCondition(async () => {
                const refreshed_sub = await subscriptions_api.getSubscription(sub.id);
                return !!(refreshed_sub && !refreshed_sub.downloading);
            });
            assert.strictEqual(completed, true);
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }

        assert(!captured_args.includes('--match-filters'));
        assert(!captured_args.includes('availability=public'));

        const queued_downloads = await db_api.getRecords('download_queue', {sub_id: sub.id});
        assert.strictEqual(queued_downloads.length, 1);
        assert.strictEqual(queued_downloads[0].url, fake_outputs[0].webpage_url);

        const archived_items = await db_api.getRecords('archives', {sub_id: sub.id});
        assert.strictEqual(archived_items.length, 0);
    });
    it('Uses full metadata discovery for timeranged subscriptions so date filters are honored', async function() {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'timeranged_sub',
            timerange: 'now-7days'
        });
        let captured_args = null;

        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args) => {
            captured_args = args;
            return {
                child_process: {pid: 4321},
                callback: Promise.resolve({err: null})
            };
        };

        try {
            await subscriptions_api.subscribe(sub, null, true);
            const started = await subscriptions_api.getVideosForSub(sub.id);
            assert.strictEqual(started, true);

            const completed = await waitForCondition(async () => {
                const refreshed_sub = await subscriptions_api.getSubscription(sub.id);
                return !!(refreshed_sub && !refreshed_sub.downloading);
            });
            assert.strictEqual(completed, true);
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }

        const dateafter_index = captured_args.indexOf('--dateafter');
        assert(dateafter_index !== -1);
        assert.strictEqual(captured_args[dateafter_index + 1], 'now-7days');
        assert(!captured_args.includes('--flat-playlist'));
        assert(captured_args.includes('--dump-json'));
        assert(captured_args.includes('-o'));
        assert(captured_args.includes('-f'));
    });
    it('Reports the progress of a download from a subscription with a date range', async function() {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const original_subscriptions_base_path = config_api.getConfigItem('ytdl_subscriptions_base_path');
        const test_base_path = path.resolve('appdata', 'dated-subscription-progress');
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'dated_progress_sub', timerange: 'now-7days', source_info_checked_at: Date.now()});

        // A date range has the check ask for full metadata, where yt-dlp fills in the file name
        // the output template gives.
        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args, line_handlers) => {
            const template = args[args.indexOf('-o') + 1];
            line_handlers.onStdoutLine(JSON.stringify({
                id: 'dated-1',
                extractor: 'generic',
                extractor_key: 'Generic',
                title: 'Dated Upload',
                webpage_url: 'https://example.com/watch/dated-1',
                ext: 'mp4',
                filesize: 10,
                formats: [],
                _filename: template.replace('%(title)s', 'Dated Upload').replace('%(ext)s', 'mp4')
            }));
            return {child_process: {pid: 4321}, callback: Promise.resolve({err: null})};
        };
        config_api.setConfigItem('ytdl_subscriptions_base_path', test_base_path);

        try {
            await subscriptions_api.subscribe(sub, null, true);
            assert.strictEqual(await subscriptions_api.getVideosForSub(sub.id), true);
            assert(await waitForCondition(async () => !(await subscriptions_api.getSubscription(sub.id)).downloading));
            const [download] = await db_api.getRecords('download_queue', {sub_id: sub.id});

            await downloader_api.collectInfo(download.uid);

            // The template was in quotes, which are part of the path when there is no shell to
            // take them off: the progress of the download was looked for in a folder that was not there.
            const {files_to_check_for_progress} = await db_api.getRecord('download_queue', {uid: download.uid});
            assert.deepStrictEqual(files_to_check_for_progress, [path.join(test_base_path, 'channels', 'dated_progress_sub', 'Dated Upload')]);
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
            config_api.setConfigItem('ytdl_subscriptions_base_path', original_subscriptions_base_path);
            await fs.remove(test_base_path);
        }
    });
    it('Skips writing metadata for subscriptions without a name', async function() {
        const nameless_sub = Object.assign({}, new_sub, {id: uuid(), name: null});
        const metadata_path = path.join('subscriptions', 'channels', 'null', 'subscription_backup.json');
        if (fs.existsSync(metadata_path)) fs.unlinkSync(metadata_path);

        const success = subscriptions_api.writeSubscriptionMetadata(nameless_sub);

        assert.strictEqual(success, false);
        assert.strictEqual(fs.existsSync(metadata_path), false);
    });
    it('Leaves a subscription still without a name out of the folders to look through', async function() {
        const unnamed = Object.assign({}, new_sub, {id: uuid(), name: null});
        await db_api.insertRecordIntoTable('subscriptions', unnamed);

        const directories = await db_api.getFileDirectoriesAndDBs();

        assert(directories.length > 0);
        assert(!directories.some(directory => directory.sub_id === unnamed.id));
    });
    it('Skips writing metadata for something that is no subscription, or with nowhere to write it', async function() {
        const logger = require('../logger');
        const original_warn = logger.warn;
        const original_base_path = config_api.getConfigItem('ytdl_subscriptions_base_path');
        const warnings = [];
        logger.warn = message => warnings.push(message);
        try {
            assert.strictEqual(subscriptions_api.writeSubscriptionMetadata(null), false);
            config_api.setConfigItem('ytdl_subscriptions_base_path', '');
            assert.strictEqual(subscriptions_api.writeSubscriptionMetadata(Object.assign({}, new_sub, {id: uuid(), name: 'nowhere'})), false);
        } finally {
            logger.warn = original_warn;
            config_api.setConfigItem('ytdl_subscriptions_base_path', original_base_path);
        }
        assert.deepStrictEqual(warnings, [
            'Skipping subscription metadata write for invalid subscription object.',
            'Skipping subscription metadata write for subscription \'nowhere\' because the base path is missing.'
        ]);
    });
    it('Stops a check that a restart left marked as running, and refuses one that is gone', async function() {
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'stale_check_sub'});
        await subscriptions_api.subscribe(sub, null, true);
        // What a check in progress leaves stored when the server restarts under it: no tracker
        // in memory, only the stored status saying it is still collecting.
        await db_api.updateRecord('subscriptions', {id: sub.id}, {
            downloading: true,
            refresh_status: {active: true, phase: 'collecting', discovered_count: 3}
        });

        assert.strictEqual(await subscriptions_api.cancelCheckSubscription(sub.id), true);

        const stopped = await db_api.getRecord('subscriptions', {id: sub.id});
        assert.strictEqual(stopped.refresh_status.phase, 'cancelled');
        assert.strictEqual(stopped.refresh_status.active, false);
        assert.strictEqual(await subscriptions_api.cancelCheckSubscription(uuid()), false);
    });
    it('Downloads an audio-only subscription as mp3', async function() {
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'audio_only_sub', type: 'audio'});

        const args = await subscriptions_api.generateArgsForSubscription(sub, null);

        const format_index = args.indexOf('-f');
        assert.deepStrictEqual(args.slice(format_index, format_index + 5), ['-f', 'bestaudio', '-x', '--audio-format', 'mp3']);
    });
    it('Never adds extractor args to subscription download args on its own', async function() {
        const original_downloader = config_api.getConfigItem('ytdl_default_downloader');
        try {
            config_api.setConfigItem('ytdl_default_downloader', 'yt-dlp');

            const args = await subscriptions_api.generateArgsForSubscription(new_sub, null);
            assert(!args.includes('--extractor-args'));
        } finally {
            config_api.setConfigItem('ytdl_default_downloader', original_downloader);
        }
    });

    it('Passes a user configured extractor-args through to subscription args', async function() {
        const original_global_args = config_api.getConfigItem('ytdl_custom_args');
        try {
            config_api.setConfigItem('ytdl_custom_args', '--extractor-args,,youtube:player_client=default');

            const args = await subscriptions_api.generateArgsForSubscription(new_sub, null);
            const extractor_args_matches = args.filter(arg => arg === '--extractor-args');
            assert.strictEqual(extractor_args_matches.length, 1);
            assert.strictEqual(args[args.indexOf('--extractor-args') + 1], 'youtube:player_client=default');
        } finally {
            config_api.setConfigItem('ytdl_custom_args', original_global_args);
        }
    });

    async function checkAndWait(sub_id) {
        assert.strictEqual(await subscriptions_api.getVideosForSub(sub_id), true);
        assert(await waitForCondition(async () => {
            const refreshed_sub = await subscriptions_api.getSubscription(sub_id);
            return !!(refreshed_sub && !refreshed_sub.downloading);
        }));
    }

    // What is logged as a warning or an error while fn runs, in order.
    async function captureWarningsAndErrors(fn) {
        const logger = require('../logger');
        const originals = {warn: logger.warn, error: logger.error};
        const logged = [];
        logger.warn = message => logged.push(`warn: ${message}`);
        logger.error = message => logged.push(`error: ${message}`);
        try {
            await fn();
        } finally {
            Object.assign(logger, originals);
        }
        return logged;
    }

    it('Keeps the channel id and avatar from the channel record', async function () {
        const axios = require('axios');
        const original_get = axios.get;
        const sub = Object.assign({}, new_sub, {id: uuid(), name: null});
        const requested_images = [];
        youtubedl_api.runYoutubeDL = async () => ({
            child_process: null,
            callback: Promise.resolve({parsed_output: [{
                _type: 'playlist',
                title: 'Channel - Videos',
                uploader: 'Channel',
                channel_id: 'UCzofo-P8yMMCOv8rsPfIR-g',
                thumbnails: [
                    {id: 'banner', url: 'https://img.example/banner', width: 2560, height: 424},
                    {id: '7', url: 'https://img.example/avatar-900', width: 900, height: 900},
                    {id: '6', url: 'https://img.example/avatar-88', width: 88, height: 88},
                    {id: 'avatar_uncropped', url: 'https://img.example/avatar-full'}
                ]
            }], err: null})
        });
        axios.get = async (url) => {
            requested_images.push(url);
            return {headers: {'content-type': 'image/jpeg'}, data: Buffer.from('avatar-bytes')};
        };

        let artwork_path = null;
        try {
            const result = await subscriptions_api.subscribe(sub, null, false);
            assert.strictEqual(result.success, true);

            const stored_sub = await db_api.getRecord('subscriptions', {id: sub.id});
            assert.strictEqual(stored_sub.name, 'Channel');
            assert.strictEqual(stored_sub.channel_id, 'UCzofo-P8yMMCOv8rsPfIR-g');
            assert.strictEqual(stored_sub.artwork_file, `${sub.id}.jpg`);
            assert.strictEqual(stored_sub.artwork_source_url, 'https://img.example/avatar-900');
            assert(stored_sub.artwork_updated_at > 0);
            assert.deepStrictEqual(requested_images, ['https://img.example/avatar-900']);

            artwork_path = await subscriptions_api.getSubscriptionArtworkPath(sub.id);
            assert(artwork_path);
            assert.strictEqual(fs.readFileSync(artwork_path, 'utf8'), 'avatar-bytes');

            await subscriptions_api.unsubscribe(sub.id, false);
            assert.strictEqual(fs.existsSync(artwork_path), false);
        } finally {
            axios.get = original_get;
            if (artwork_path) fs.removeSync(artwork_path);
        }
    });

    it('Asks for the avatar on a check at most daily, and downloads it again only once it changes', async function () {
        const axios = require('axios');
        const original_get = axios.get;
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'avatar_refresh_sub'});
        let avatar_url = 'https://img.example/avatar-a';
        let info_requests = 0;
        const requested_images = [];
        youtubedl_api.runYoutubeDL = async () => {
            info_requests += 1;
            return {child_process: null, callback: Promise.resolve({parsed_output: [{
                channel_id: 'UCzofo-P8yMMCOv8rsPfIR-g',
                thumbnails: [{url: avatar_url, width: 900, height: 900}]
            }], err: null})};
        };
        youtubedl_api.runYoutubeDLLineStream = async () => ({child_process: {pid: 4321}, callback: Promise.resolve({err: null})});
        axios.get = async (url) => {
            requested_images.push(url);
            return {headers: {'content-type': 'image/png'}, data: Buffer.from(url)};
        };

        try {
            await subscriptions_api.subscribe(sub, null, true);
            await checkAndWait(sub.id);
            assert.strictEqual(info_requests, 1);
            assert.deepStrictEqual(requested_images, ['https://img.example/avatar-a']);

            await checkAndWait(sub.id);
            assert.strictEqual(info_requests, 1, 'a second check the same day does not ask again');

            await db_api.updateRecord('subscriptions', {id: sub.id}, {source_info_checked_at: Date.now() - 2 * 24 * 60 * 60 * 1000});
            await checkAndWait(sub.id);
            assert.strictEqual(info_requests, 2);
            assert.strictEqual(requested_images.length, 1, 'the same avatar is not downloaded again');

            avatar_url = 'https://img.example/avatar-b';
            await db_api.updateRecord('subscriptions', {id: sub.id}, {source_info_checked_at: 0});
            await checkAndWait(sub.id);
            assert.deepStrictEqual(requested_images, ['https://img.example/avatar-a', 'https://img.example/avatar-b']);
            const artwork_path = await subscriptions_api.getSubscriptionArtworkPath(sub.id);
            assert(artwork_path.endsWith(`${sub.id}.png`));
            assert.strictEqual(fs.readFileSync(artwork_path, 'utf8'), 'https://img.example/avatar-b');
        } finally {
            axios.get = original_get;
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
            const artwork_path = await subscriptions_api.getSubscriptionArtworkPath(sub.id);
            if (artwork_path) fs.removeSync(artwork_path);
        }
    });

    it('Picks a channel avatar or a playlist cover from the source images', function () {
        const banner = {id: 'banner', url: 'https://img.example/banner', width: 2560, height: 424};
        const small_avatar = {id: '1', url: 'https://img.example/avatar-88', width: 88, height: 88};
        const large_avatar = {id: '2', url: 'https://img.example/avatar-900', width: 900, height: 900};
        const uncropped_avatar = {id: 'avatar_uncropped', url: 'https://img.example/avatar-full'};
        const pick = subscriptions_api.pickSubscriptionArtworkUrl;

        assert.strictEqual(pick({thumbnails: [banner, small_avatar, large_avatar, uncropped_avatar]}, false), large_avatar.url);
        // Without sizes only an image named as the avatar will do. A banner never stands in.
        assert.strictEqual(pick({thumbnails: [banner, uncropped_avatar]}, false), uncropped_avatar.url);
        assert.strictEqual(pick({thumbnails: [banner]}, false), null);
        assert.strictEqual(pick({thumbnails: [{url: 'file:///etc/passwd', width: 10, height: 10}]}, false), null);

        const playlist_covers = [
            {url: 'https://img.example/cover-320', width: 320, height: 180},
            {url: 'https://img.example/cover-800', width: 800, height: 450}
        ];
        assert.strictEqual(pick({thumbnails: playlist_covers}, true), 'https://img.example/cover-800');
        assert.strictEqual(pick({thumbnail: 'https://img.example/cover'}, true), 'https://img.example/cover');
        assert.strictEqual(pick(null, true), null);
    });

    it('Reads the lower bound of a date filter the way yt-dlp does', function () {
        const now = Date.UTC(2026, 2, 31, 15, 30);
        const bound = args => subscriptions_api.getSubscriptionDiscoveryDateLowerBound(args, now);

        assert.strictEqual(bound(['--dateafter', 'now-1week']), Date.UTC(2026, 2, 24));
        assert.strictEqual(bound(['--dateafter', 'now-3days']), Date.UTC(2026, 2, 28));
        assert.strictEqual(bound(['--dateafter', 'today']), Date.UTC(2026, 2, 31));
        assert.strictEqual(bound(['--dateafter', 'yesterday']), Date.UTC(2026, 2, 30));
        // Calendar months with the day clamped: a month before March 31st is February 28th.
        assert.strictEqual(bound(['--dateafter', 'now-1month']), Date.UTC(2026, 1, 28));
        assert.strictEqual(bound(['--dateafter', 'now-1year']), Date.UTC(2025, 2, 31));
        assert.strictEqual(bound(['--dateafter', '20260101']), Date.UTC(2026, 0, 1));
        assert.strictEqual(bound(['--dateafter=20260101']), Date.UTC(2026, 0, 1));
        // The last one given wins, and --date wins over --dateafter.
        assert.strictEqual(bound(['--dateafter', '20250101', '--dateafter', '20260101']), Date.UTC(2026, 0, 1));
        assert.strictEqual(bound(['--date', '20240505', '--dateafter', '20260101']), Date.UTC(2024, 4, 5));
        // No lower bound, or a form yt-dlp itself refuses.
        assert.strictEqual(bound(['--datebefore', '20260101']), null);
        assert.strictEqual(bound(['--dateafter', 'last tuesday']), null);
        assert.strictEqual(bound([]), null);
    });

    it('Leaves a margin before the cutoff that grows with the range', function () {
        const day = 24 * 60 * 60 * 1000;
        const now = Date.UTC(2026, 8, 26);
        assert.strictEqual(subscriptions_api.getSubscriptionListingDateThreshold(now - 7 * day, now), now - 10 * day);
        assert.strictEqual(subscriptions_api.getSubscriptionListingDateThreshold(now - 365 * day, now), now - 365 * day - 36.5 * day);
    });

    it('Dates listing entries by timestamp, or by upload date when that is all there is', function () {
        const lines = subscriptions_api.getListingEntriesDatedBefore([
            {ie_key: 'Youtube', id: 'by-timestamp', timestamp: Date.UTC(2025, 11, 1) / 1000},
            {ie_key: 'Youtube', id: 'by-upload-date', timestamp: null, upload_date: '20251201'},
            {ie_key: 'Youtube', id: 'recent', timestamp: Date.UTC(2026, 0, 2) / 1000},
            // A missing timestamp is not the epoch.
            {ie_key: 'Youtube', id: 'undated', timestamp: null, upload_date: null},
            {id: 'no-extractor', timestamp: 0},
            {extractor_key: 'Youtube', id: 'by-timestamp', timestamp: 0}
        ], Date.UTC(2026, 0, 1));

        assert.deepStrictEqual(lines, ['youtube by-timestamp', 'youtube by-upload-date']);
    });

    it('Lists a channel\'s uploads by date first, so a date filter does not fetch every older upload', async function () {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const day = 24 * 60 * 60;
        const now_seconds = Math.floor(Date.now() / 1000);
        // Where the user set the check's end, it is not stopped early, and everything is listed.
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'dated_listing_sub',
            custom_args: '--playlist-end,,500',
            timerange: 'now-1week',
            channel_id: 'UCzofo-P8yMMCOv8rsPfIR-g',
            source_info_checked_at: Date.now()
        });
        let listing_request = null;
        let discovery_args = null;
        let discovery_archive = null;
        youtubedl_api.runYoutubeDL = async (requested_url, args) => {
            listing_request = {url: requested_url, args: args};
            return {child_process: null, callback: Promise.resolve({parsed_output: [
                {ie_key: 'Youtube', id: 'new-video', timestamp: now_seconds - 2 * day},
                // Inside the margin: left for the exact check.
                {ie_key: 'Youtube', id: 'edge-video', timestamp: now_seconds - 9 * day},
                {ie_key: 'Youtube', id: 'old-video', timestamp: now_seconds - 30 * day},
                {ie_key: 'Youtube', id: 'old-short', timestamp: null, upload_date: '20200101'},
                {ie_key: 'Youtube', id: 'undated-short', timestamp: null, upload_date: null}
            ], err: null})};
        };
        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args) => {
            discovery_args = args;
            const archive_index = args.indexOf('--download-archive');
            discovery_archive = archive_index === -1 ? '' : fs.readFileSync(args[archive_index + 1], 'utf8');
            return {child_process: {pid: 4321}, callback: Promise.resolve({err: null})};
        };

        try {
            await subscriptions_api.subscribe(sub, null, true);
            await checkAndWait(sub.id);
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }

        // A channel's own tabs leave Shorts undated; its uploads playlist dates everything.
        assert.strictEqual(listing_request.url, 'https://www.youtube.com/playlist?list=UUzofo-P8yMMCOv8rsPfIR-g');
        assert(listing_request.args.includes('--flat-playlist'));
        assert.strictEqual(listing_request.args[listing_request.args.indexOf('--extractor-args') + 1], 'youtubetab:approximate_date');

        assert.deepStrictEqual(discovery_archive.split('\n').filter(Boolean).sort(), ['youtube old-short', 'youtube old-video']);
        // yt-dlp still makes the exact call on everything the listing did not rule out.
        assert.strictEqual(discovery_args[discovery_args.indexOf('--dateafter') + 1], 'now-1week');
        assert(!discovery_args.includes('--flat-playlist'));
    });

    it('Merges the approximate date into extractor args the user set for the listing', async function () {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'merged_extractor_args_sub',
            timerange: 'now-1week',
            custom_args: '--extractor-args,,youtubetab:skip=authcheck,,--extractor-args,,youtube:player_client=default',
            source_info_checked_at: Date.now()
        });
        let listing_args = null;
        youtubedl_api.runYoutubeDL = async (requested_url, args) => {
            listing_args = args;
            return {child_process: null, callback: Promise.resolve({parsed_output: [], err: null})};
        };
        youtubedl_api.runYoutubeDLLineStream = async () => ({child_process: {pid: 4321}, callback: Promise.resolve({err: null})});

        try {
            await subscriptions_api.subscribe(sub, null, true);
            await checkAndWait(sub.id);
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }

        const extractor_args = listing_args.filter((arg, index) => index > 0 && listing_args[index - 1] === '--extractor-args');
        assert.deepStrictEqual(extractor_args.sort(), ['youtube:player_client=default', 'youtubetab:skip=authcheck;approximate_date']);
    });

    it('Leaves discovery as it was when a dated listing cannot help', async function () {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const listing_requests = [];
        youtubedl_api.runYoutubeDL = async (requested_url) => {
            listing_requests.push(requested_url);
            return {child_process: null, callback: Promise.resolve({parsed_output: [], err: null})};
        };
        youtubedl_api.runYoutubeDLLineStream = async () => ({child_process: {pid: 4321}, callback: Promise.resolve({err: null})});

        try {
            for (const settings of [
                {name: 'no_date_filter_sub'},
                // Skipped entries would be where --break-on-existing stops.
                {name: 'break_on_existing_sub', timerange: 'now-1week', custom_args: '--break-on-existing'},
                // Entries added to an archive of the administrator's own would count as
                // downloaded for good. A subscription's arguments can't name one:
                // --download-archive chooses a path, which they may not.
                {name: 'own_archive_sub', timerange: 'now-1week', global_args: '--download-archive,,own-archive.txt'}
            ]) {
                const {global_args = '', ...sub_settings} = settings;
                config_api.setConfigItem('ytdl_custom_args', global_args);
                const sub = Object.assign({}, new_sub, sub_settings, {id: uuid(), source_info_checked_at: Date.now()});
                await subscriptions_api.subscribe(sub, null, true);
                await checkAndWait(sub.id);
            }
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
            config_api.setConfigItem('ytdl_custom_args', '');
        }

        assert.deepStrictEqual(listing_requests, []);
    });

    it('Knows which of a channel\'s pages list its uploads newest first, and which have dates', function () {
        const newest_first = (url, settings = {}) => subscriptions_api.getSubscriptionNewestFirstListing(Object.assign({url: url, channel_id: 'UCzofo-P8yMMCOv8rsPfIR-g'}, settings));
        const uploads_playlist = {url: 'https://www.youtube.com/playlist?list=UUzofo-P8yMMCOv8rsPfIR-g', dated: true};

        // The channel itself is gone through as its uploads playlist: yt-dlp makes it a run of
        // tabs, and a stop in the first would leave the others out.
        assert.deepStrictEqual(newest_first('https://www.youtube.com/@channel'), uploads_playlist);
        assert.deepStrictEqual(newest_first('https://www.youtube.com/channel/UCzofo-P8yMMCOv8rsPfIR-g/'), uploads_playlist);
        assert.deepStrictEqual(newest_first('https://m.youtube.com/c/channel?si=shared'), uploads_playlist);
        assert.deepStrictEqual(newest_first('http://youtube.com/user/channel'), uploads_playlist);
        // Its tabs are gone through as they are. Shorts carry no date.
        assert.deepStrictEqual(newest_first('https://www.youtube.com/@channel/videos'), {url: 'https://www.youtube.com/@channel/videos', dated: true});
        assert.deepStrictEqual(newest_first('https://www.youtube.com/@channel/streams'), {url: 'https://www.youtube.com/@channel/streams', dated: true});
        assert.deepStrictEqual(newest_first('https://www.youtube.com/@channel/shorts'), {url: 'https://www.youtube.com/@channel/shorts', dated: false});

        for (const url of [
            // The other tabs are not in date order.
            'https://www.youtube.com/@channel/featured',
            'https://www.youtube.com/@channel/search?query=talk',
            'https://www.youtube.com/@channel/videos?view=0&sort=p',
            'https://music.youtube.com/channel/UCzofo-P8yMMCOv8rsPfIR-g',
            'not a link'
        ]) {
            assert.strictEqual(newest_first(url), null, url);
        }
        assert.strictEqual(newest_first('https://www.youtube.com/@channel', {channel_id: null}), null);
        assert.strictEqual(newest_first('https://www.youtube.com/playlist?list=PL0123456789', {isPlaylist: true}), null);
    });

    it('Stops a check with a date filter at the first upload before it, rather than going through the whole channel', async function () {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const day = 24 * 60 * 60;
        const now_seconds = Math.floor(Date.now() / 1000);
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'date_stop_sub',
            timerange: 'now-1week',
            channel_id: 'UCzofo-P8yMMCOv8rsPfIR-g',
            source_info_checked_at: Date.now()
        });
        const runs = [];
        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args, handlers) => {
            const archive_index = args.indexOf('--download-archive');
            runs.push({url: requested_url, args: args, archive: archive_index === -1 ? null : fs.readFileSync(args[archive_index + 1], 'utf8')});
            const lines = args.includes('--print')
                ? [
                    {ie_key: 'Youtube', id: 'new-video', timestamp: now_seconds - 2 * day},
                    {ie_key: 'Youtube', id: 'have-it', timestamp: now_seconds - 3 * day}
                ]
                : [{webpage_url: 'https://www.youtube.com/watch?v=new-video', title: 'new-video', extractor: 'youtube', id: 'new-video'}];
            lines.forEach(line => handlers.onStdoutLine(JSON.stringify(line)));
            // Each stops at the first upload before the date filter.
            return {child_process: {pid: 4321}, callback: Promise.resolve({err: Object.assign(new Error('yt-dlp process exited with code 101'), {code: 101})})};
        };

        let logged;
        try {
            await subscriptions_api.subscribe(sub, null, true);
            await archive_api.addToArchive('youtube', 'have-it', 'video', 'Have it', null, sub.id);
            await archive_api.addToArchive('youtube', 'had-it-long-ago', 'video', 'Had it long ago', null, sub.id);
            logged = await captureWarningsAndErrors(() => checkAndWait(sub.id));
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }

        const uploads_playlist = 'https://www.youtube.com/playlist?list=UUzofo-P8yMMCOv8rsPfIR-g';
        assert.strictEqual(runs.length, 2);
        const [listing, check] = runs;
        assert.strictEqual(listing.url, uploads_playlist);
        assert(listing.args.includes('--flat-playlist'));
        // The listing finds every upload inside the range. The user's filters are the check's.
        assert(listing.args.includes('--no-match-filters'));
        assert(!check.args.includes('--no-match-filters'));
        assert.strictEqual(check.url, uploads_playlist);
        assert(!check.args.includes('--flat-playlist'));
        // yt-dlp still makes the exact call on everything before the stop.
        assert.strictEqual(check.args[check.args.indexOf('--dateafter') + 1], 'now-1week');
        for (const run of runs) {
            assert(run.args.includes('--lazy-playlist'));
            assert.strictEqual(run.args[run.args.indexOf('--extractor-args') + 1], 'youtubetab:approximate_date');
        }
        // Both stop where the listing dates an upload clearly before the cutoff a week back.
        const break_filter = check.args[check.args.indexOf('--break-match-filters') + 1];
        assert.strictEqual(listing.args[listing.args.indexOf('--break-match-filters') + 1], break_filter);
        const stop_at = Number(break_filter.match(/^timestamp>=\?(\d+)$/)[1]);
        assert(stop_at > now_seconds - 11 * day && stop_at <= now_seconds - 10 * day + 60, break_filter);
        // An archived upload is skipped before any filter is looked at, so one older than the
        // listing went would carry the check on past the stop.
        assert.strictEqual(check.archive, 'youtube have-it');

        const queued = await db_api.getRecords('download_queue', {sub_id: sub.id});
        assert.deepStrictEqual(queued.map(download => download.url), ['https://www.youtube.com/watch?v=new-video']);
        assert.strictEqual((await db_api.getRecord('subscriptions', {id: sub.id})).refresh_status.phase, 'queued');
        // Stopping there is what it was set to do, not an error.
        assert.deepStrictEqual(logged, []);
    });

    it('Goes through no more of a Shorts tab than the uploads inside its date filter', async function () {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const day = 24 * 60 * 60;
        const now_seconds = Math.floor(Date.now() / 1000);
        const shorts_tab = 'https://www.youtube.com/channel/UCzofo-P8yMMCOv8rsPfIR-g/shorts';
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'shorts_window_sub',
            url: shorts_tab,
            timerange: 'now-1week',
            channel_id: 'UCzofo-P8yMMCOv8rsPfIR-g',
            source_info_checked_at: Date.now()
        });
        const runs = [];
        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args, handlers) => {
            const archive_index = args.indexOf('--download-archive');
            runs.push({url: requested_url, args: args, archive: archive_index === -1 ? null : fs.readFileSync(args[archive_index + 1], 'utf8')});
            const stopped = args.includes('--break-match-filters');
            let lines = [{webpage_url: 'https://www.youtube.com/watch?v=new-short', title: 'new-short', extractor: 'youtube', id: 'new-short'}];
            if (stopped) {
                lines = [
                    {ie_key: 'Youtube', id: 'new-short', timestamp: now_seconds - 2 * day},
                    {ie_key: 'Youtube', id: 'new-video', timestamp: now_seconds - 3 * day}
                ];
            } else if (args.includes('--print')) {
                lines = ['new-short', 'old-short', 'older-short'].map(id => ({ie_key: 'Youtube', id: id}));
            }
            lines.forEach(line => handlers.onStdoutLine(JSON.stringify(line)));
            const err = stopped ? Object.assign(new Error('yt-dlp process exited with code 101'), {code: 101}) : null;
            return {child_process: {pid: 4321}, callback: Promise.resolve({err: err})};
        };

        let logged;
        try {
            await subscriptions_api.subscribe(sub, null, true);
            await archive_api.addToArchive('youtube', 'have-short', 'video', 'Have it', null, sub.id);
            logged = await captureWarningsAndErrors(() => checkAndWait(sub.id));
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }

        assert.strictEqual(runs.length, 3);
        const [listing, shorts_listing, check] = runs;
        // Shorts carry no date, so the uploads playlist says which uploads are inside the range.
        assert.strictEqual(listing.url, 'https://www.youtube.com/playlist?list=UUzofo-P8yMMCOv8rsPfIR-g');
        assert(listing.args.includes('--lazy-playlist'));
        // Those Shorts are among the first two on the tab, and ten more allow for any posted since.
        for (const run of [shorts_listing, check]) {
            assert.strictEqual(run.url, shorts_tab);
            assert.strictEqual(run.args[run.args.indexOf('--playlist-items') + 1], '1:12');
            assert(!run.args.includes('--break-match-filters'));
        }
        assert(shorts_listing.args.includes('--flat-playlist'));
        assert(!check.args.includes('--flat-playlist'));
        assert.strictEqual(check.args[check.args.indexOf('--dateafter') + 1], 'now-1week');
        // Shorts the listing did not find inside the range are older, and skipped. With the
        // count rather than a filter ending the check, the archive keeps all it had.
        assert.deepStrictEqual(check.archive.split('\n').filter(Boolean).sort(), ['youtube have-short', 'youtube old-short', 'youtube older-short']);

        const queued = await db_api.getRecords('download_queue', {sub_id: sub.id});
        assert.deepStrictEqual(queued.map(download => download.url), ['https://www.youtube.com/watch?v=new-short']);
        assert.deepStrictEqual(logged, []);
    });

    it('Lets a title through its title filters by what it contains, case and spacing aside', function () {
        const filtered = {title_include: ' Weekly  Talk ', title_exclude: 'TRAILER'};
        assert.strictEqual(subscriptions_api.matchesSubscriptionTitleFilters('The weekly talk, part 3', filtered), true);
        assert.strictEqual(subscriptions_api.matchesSubscriptionTitleFilters('Weekly\ttalk', filtered), true);
        assert.strictEqual(subscriptions_api.matchesSubscriptionTitleFilters('Weekly roundup', filtered), false);
        assert.strictEqual(subscriptions_api.matchesSubscriptionTitleFilters('Weekly Talk: the trailer', filtered), false);
        // A missing title contains neither.
        assert.strictEqual(subscriptions_api.matchesSubscriptionTitleFilters(undefined, filtered), false);
        assert.strictEqual(subscriptions_api.matchesSubscriptionTitleFilters(undefined, {title_exclude: 'trailer'}), true);
        // Blank, absent or not text at all, a filter lets everything through.
        for (const sub of [{}, {title_include: '', title_exclude: '   '}, {title_include: 42}, null]) {
            assert.strictEqual(subscriptions_api.matchesSubscriptionTitleFilters('Anything', sub), true);
        }
        // Only a listing entry whose title is known is ruled out before the check reads it.
        assert.deepStrictEqual(subscriptions_api.getListingEntriesFailingTitleFilters([
            {ie_key: 'Youtube', id: 'talk', title: 'Weekly talk'},
            {ie_key: 'Youtube', id: 'roundup', title: 'Weekly roundup'},
            {ie_key: 'Youtube', id: 'untitled'},
            {id: 'no-extractor', title: 'Weekly roundup'}
        ], filtered), ['youtube roundup']);
    });

    it('Skips the uploads inside a date filter that its title filters turn away, without fetching them', async function () {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const day = 24 * 60 * 60;
        const now_seconds = Math.floor(Date.now() / 1000);
        // Nothing archived yet, so the check has no archive of its own until the filters give it one.
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'title_filtered_stop_sub',
            timerange: 'now-1week',
            title_include: 'weekly talk',
            title_exclude: 'trailer',
            channel_id: 'UCzofo-P8yMMCOv8rsPfIR-g',
            source_info_checked_at: Date.now()
        });
        const runs = [];
        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args, handlers) => {
            const archive_index = args.indexOf('--download-archive');
            runs.push({url: requested_url, args: args, archive: archive_index === -1 ? null : fs.readFileSync(args[archive_index + 1], 'utf8')});
            const watch = id => `https://www.youtube.com/watch?v=${id}`;
            const lines = args.includes('--print')
                ? [
                    {ie_key: 'Youtube', id: 'talk', title: 'Weekly Talk #12', timestamp: now_seconds - day},
                    {ie_key: 'Youtube', id: 'roundup', title: 'Roundup', timestamp: now_seconds - 2 * day},
                    {ie_key: 'Youtube', id: 'talk-trailer', title: 'Weekly talk trailer', timestamp: now_seconds - 3 * day},
                    {ie_key: 'Youtube', id: 'untitled', timestamp: now_seconds - 4 * day}
                ]
                // What the check fetches. The upload the listing had no title for is read here.
                : [
                    {webpage_url: watch('talk'), title: 'Weekly Talk #12', extractor: 'youtube', id: 'talk'},
                    {webpage_url: watch('untitled'), title: 'Behind the scenes', extractor: 'youtube', id: 'untitled'}
                ];
            lines.forEach(line => handlers.onStdoutLine(JSON.stringify(line)));
            return {child_process: {pid: 4321}, callback: Promise.resolve({err: Object.assign(new Error('yt-dlp process exited with code 101'), {code: 101})})};
        };

        let logged;
        try {
            await subscriptions_api.subscribe(sub, null, true);
            logged = await captureWarningsAndErrors(() => checkAndWait(sub.id));
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }

        assert.strictEqual(runs.length, 2);
        const [listing, check] = runs;
        assert.strictEqual(listing.archive, null);
        // The listing prints each title, so the filters can rule uploads out before they are fetched.
        assert.match(listing.args[listing.args.indexOf('--print') + 1], /\btitle\b/);
        assert.deepStrictEqual(check.archive.split('\n').filter(Boolean).sort(), ['youtube roundup', 'youtube talk-trailer']);
        // Still stopped where the date filter ends.
        assert(check.args.includes('--break-match-filters'));

        const queued = await db_api.getRecords('download_queue', {sub_id: sub.id});
        assert.deepStrictEqual(queued.map(download => download.url), ['https://www.youtube.com/watch?v=talk']);
        // The user's archive is left alone: a filter changed later gets them all back.
        assert.deepStrictEqual(await db_api.getRecords('archives', {sub_id: sub.id}), []);
        assert.deepStrictEqual(logged, []);
    });

    it('Skips the uploads its title filters turn away along with the older ones, when a check goes through every upload', async function () {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const day = 24 * 60 * 60;
        const now_seconds = Math.floor(Date.now() / 1000);
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'title_filtered_full_sub',
            custom_args: '--playlist-end,,500',
            timerange: 'now-1week',
            title_exclude: 'Trailer',
            channel_id: 'UCzofo-P8yMMCOv8rsPfIR-g',
            source_info_checked_at: Date.now()
        });
        youtubedl_api.runYoutubeDL = async () => ({child_process: null, callback: Promise.resolve({parsed_output: [
            {ie_key: 'Youtube', id: 'new-talk', title: 'New talk', timestamp: now_seconds - day},
            {ie_key: 'Youtube', id: 'new-trailer', title: 'New TRAILER', timestamp: now_seconds - day},
            {ie_key: 'Youtube', id: 'old-talk', title: 'Old talk', timestamp: now_seconds - 30 * day}
        ], err: null})});
        let discovery_archive = null;
        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args) => {
            discovery_archive = fs.readFileSync(args[args.indexOf('--download-archive') + 1], 'utf8');
            return {child_process: {pid: 4321}, callback: Promise.resolve({err: null})};
        };

        try {
            await subscriptions_api.subscribe(sub, null, true);
            await archive_api.addToArchive('youtube', 'had-it', 'video', 'Had it', null, sub.id);
            await checkAndWait(sub.id);
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }

        assert.deepStrictEqual(discovery_archive.split('\n').filter(Boolean).sort(), ['youtube had-it', 'youtube new-trailer', 'youtube old-talk']);
    });

    it('Skips the Shorts its title filters turn away along with the older ones', async function () {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const day = 24 * 60 * 60;
        const now_seconds = Math.floor(Date.now() / 1000);
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'title_filtered_shorts_sub',
            url: 'https://www.youtube.com/channel/UCzofo-P8yMMCOv8rsPfIR-g/shorts',
            timerange: 'now-1week',
            title_include: 'tip',
            channel_id: 'UCzofo-P8yMMCOv8rsPfIR-g',
            source_info_checked_at: Date.now()
        });
        let check_archive = null;
        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args, handlers) => {
            let lines = [];
            if (args.includes('--break-match-filters')) {
                lines = ['tip-short', 'joke-short'].map(id => ({ie_key: 'Youtube', id: id, timestamp: now_seconds - day}));
            } else if (args.includes('--print')) {
                lines = [
                    {ie_key: 'Youtube', id: 'tip-short', title: 'Quick tip'},
                    {ie_key: 'Youtube', id: 'joke-short', title: 'A joke'},
                    {ie_key: 'Youtube', id: 'old-short', title: 'Old tip'}
                ];
            } else {
                check_archive = fs.readFileSync(args[args.indexOf('--download-archive') + 1], 'utf8');
            }
            lines.forEach(line => handlers.onStdoutLine(JSON.stringify(line)));
            const err = args.includes('--break-match-filters') ? Object.assign(new Error('yt-dlp process exited with code 101'), {code: 101}) : null;
            return {child_process: {pid: 4321}, callback: Promise.resolve({err: err})};
        };

        try {
            await subscriptions_api.subscribe(sub, null, true);
            await checkAndWait(sub.id);
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }

        assert.deepStrictEqual(check_archive.split('\n').filter(Boolean).sort(), ['youtube joke-short', 'youtube old-short']);
    });

    it('Goes through every upload as before where a check cannot stop at its date filter', async function () {
        // Six checks, one after another, can take longer than the default two seconds on a
        // busy machine, and one cut off would carry on into the next test.
        this.timeout(15000);
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const full_listings = [];
        const checks = [];
        youtubedl_api.runYoutubeDL = async (requested_url) => {
            full_listings.push(requested_url);
            return {child_process: null, callback: Promise.resolve({parsed_output: [], err: null})};
        };
        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args) => {
            checks.push({url: requested_url, args: args});
            return {child_process: {pid: 4321}, callback: Promise.resolve({err: null})};
        };

        const subs = [
            // Neither a channel's search results nor a playlist need be in date order.
            {url: 'https://www.youtube.com/channel/UCzofo-P8yMMCOv8rsPfIR-g/search?query=talk'},
            {url: 'https://www.youtube.com/playlist?list=PL0123456789', isPlaylist: true},
            // The user already set where a check stops, or what it goes through.
            {custom_args: '--playlist-end,,20'},
            {custom_args: '-I,,1:5'},
            {custom_args: '--break-match-filters,,duration>60'},
            {custom_args: '--max-downloads,,3'}
        ].map((settings, index) => Object.assign({}, new_sub, {
            id: uuid(),
            name: `full_check_sub_${index}`,
            timerange: 'now-1week',
            channel_id: 'UCzofo-P8yMMCOv8rsPfIR-g',
            source_info_checked_at: Date.now()
        }, settings));

        try {
            for (const sub of subs) {
                await subscriptions_api.subscribe(sub, null, true);
                await checkAndWait(sub.id);
            }
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }

        assert.strictEqual(full_listings.length, subs.length);
        assert.deepStrictEqual(checks.map(check => check.url), subs.map(sub => sub.url));
        assert(checks.every(check => !check.args.includes('--lazy-playlist')
            && !check.args.some(arg => String(arg).startsWith('timestamp>=?'))));
    });

    it('Goes through every upload as before when the recent uploads cannot be listed', async function () {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'unlisted_recent_sub',
            timerange: 'now-1week',
            channel_id: 'UCzofo-P8yMMCOv8rsPfIR-g',
            source_info_checked_at: Date.now()
        });
        const full_listings = [];
        const checks = [];
        youtubedl_api.runYoutubeDL = async (requested_url) => {
            full_listings.push(requested_url);
            return {child_process: null, callback: Promise.resolve({parsed_output: [], err: null})};
        };
        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args) => {
            // A yt-dlp too old to stop a listing partway refuses to start.
            if (args.includes('--print')) {
                const refused = Object.assign(new Error('yt-dlp process exited with code 2'), {code: 2, stderr: 'yt-dlp: error: no such option: --lazy-playlist'});
                return {child_process: {pid: 4321}, callback: Promise.resolve({err: refused})};
            }
            checks.push({url: requested_url, args: args});
            return {child_process: {pid: 4321}, callback: Promise.resolve({err: null})};
        };

        let logged;
        try {
            await subscriptions_api.subscribe(sub, null, true);
            logged = await captureWarningsAndErrors(() => checkAndWait(sub.id));
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }

        assert.deepStrictEqual(full_listings, ['https://www.youtube.com/playlist?list=UUzofo-P8yMMCOv8rsPfIR-g']);
        assert.strictEqual(checks.length, 1);
        assert.strictEqual(checks[0].url, sub.url);
        assert(!checks[0].args.includes('--lazy-playlist'));
        assert.strictEqual((await db_api.getRecord('subscriptions', {id: sub.id})).refresh_status.phase, 'complete');
        assert.deepStrictEqual(logged, ['warn: Subscription: could not list the recent uploads of unlisted_recent_sub: yt-dlp: error: no such option: --lazy-playlist']);
    });

    it('Goes through a Shorts tab as before when its Shorts cannot be listed', async function () {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const shorts_tab = 'https://www.youtube.com/channel/UCzofo-P8yMMCOv8rsPfIR-g/shorts';
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'unlisted_shorts_sub',
            url: shorts_tab,
            timerange: 'now-1week',
            channel_id: 'UCzofo-P8yMMCOv8rsPfIR-g',
            source_info_checked_at: Date.now()
        });
        const full_listings = [];
        const checks = [];
        youtubedl_api.runYoutubeDL = async (requested_url) => {
            full_listings.push(requested_url);
            return {child_process: null, callback: Promise.resolve({parsed_output: [], err: null})};
        };
        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args) => {
            if (args.includes('--break-match-filters')) {
                return {child_process: {pid: 4321}, callback: Promise.resolve({err: Object.assign(new Error('yt-dlp process exited with code 101'), {code: 101})})};
            }
            if (args.includes('--print')) {
                const failed = Object.assign(new Error('yt-dlp process exited with code 1'), {code: 1, stderr: 'ERROR: [youtube:tab] UCzofo-P8yMMCOv8rsPfIR-g: HTTP Error 503: Service Unavailable'});
                return {child_process: {pid: 4321}, callback: Promise.resolve({err: failed})};
            }
            checks.push({url: requested_url, args: args});
            return {child_process: {pid: 4321}, callback: Promise.resolve({err: null})};
        };

        let logged;
        try {
            await subscriptions_api.subscribe(sub, null, true);
            logged = await captureWarningsAndErrors(() => checkAndWait(sub.id));
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }

        assert.deepStrictEqual(full_listings, ['https://www.youtube.com/playlist?list=UUzofo-P8yMMCOv8rsPfIR-g']);
        assert.strictEqual(checks.length, 1);
        assert.strictEqual(checks[0].url, shorts_tab);
        assert(!checks[0].args.includes('--playlist-items'));
        assert.deepStrictEqual(logged, ['warn: Subscription: could not list the recent Shorts of unlisted_shorts_sub: ERROR: [youtube:tab] UCzofo-P8yMMCOv8rsPfIR-g: HTTP Error 503: Service Unavailable']);
    });

    it('Retrieves a channel\'s playlists: their videos download with its uploads, and each is kept in order', async function () {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const original_createDownload = downloader_api.createDownload;
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'channel_playlists_sub',
            channel_id: 'UCzofo-P8yMMCOv8rsPfIR-g',
            retrieve_channel_playlists: true,
            source_info_checked_at: Date.now()
        });
        const downloaded_file = {
            uid: uuid(),
            sub_id: sub.id,
            title: 'Already here',
            url: 'https://www.youtube.com/watch?v=have-it',
            source_id: 'have-it',
            source_extractor: 'youtube',
            duration: 30,
            registered: 100
        };
        const entry = (playlist_id, id) => JSON.stringify({
            _type: 'url', ie_key: 'Youtube', id: id, playlist_id: playlist_id, title: id, webpage_url: `https://www.youtube.com/watch?v=${id}`
        });
        let tab_url = null;
        let playlist_run = null;
        const queued_urls = [];
        youtubedl_api.runYoutubeDL = async (requested_url) => {
            tab_url = requested_url;
            return {child_process: null, callback: Promise.resolve({parsed_output: [{entries: [
                {id: 'PL-a', title: 'Series A', url: 'https://www.youtube.com/playlist?list=PL-a'},
                {id: 'PL-b', title: 'Series B', url: 'https://www.youtube.com/playlist?list=PL-b'}
            ]}], err: null})};
        };
        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args, handlers) => {
            if (Array.isArray(requested_url)) {
                playlist_run = {urls: requested_url, args: args};
                [entry('PL-a', 'new-one'), entry('PL-a', 'have-it'), entry('PL-b', 'have-it'), entry('PL-z', 'elsewhere')]
                    .forEach(line => handlers.onStdoutLine(line));
            }
            return {child_process: {pid: 4321}, callback: Promise.resolve({err: null})};
        };
        downloader_api.createDownload = async (url) => { queued_urls.push(url); };

        try {
            await subscriptions_api.subscribe(sub, null, true);
            await db_api.insertRecordIntoTable('files', downloaded_file);
            await checkAndWait(sub.id);
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
            downloader_api.createDownload = original_createDownload;
        }

        assert.strictEqual(tab_url, 'https://www.youtube.com/channel/UCzofo-P8yMMCOv8rsPfIR-g/playlists');
        // One run for every playlist, listing what is already downloaded too.
        assert.deepStrictEqual(playlist_run.urls, ['https://www.youtube.com/playlist?list=PL-a', 'https://www.youtube.com/playlist?list=PL-b']);
        assert(playlist_run.args.includes('--flat-playlist'));
        assert(playlist_run.args.includes('--no-download-archive'));
        assert.deepStrictEqual(queued_urls, ['https://www.youtube.com/watch?v=new-one']);

        const stored_sub = await db_api.getRecord('subscriptions', {id: sub.id});
        assert.deepStrictEqual(stored_sub.channel_playlists, [
            {id: 'PL-a', title: 'Series A', video_ids: ['new-one', 'have-it']},
            {id: 'PL-b', title: 'Series B', video_ids: ['have-it']}
        ]);
        assert.strictEqual((await subscriptions_api.getSubscription(sub.id)).channel_playlists, undefined);

        const series_a = await db_api.getRecord('playlists', {source_playlist_id: 'PL-a'});
        assert.strictEqual(series_a.name, 'Series A');
        assert.strictEqual(series_a.source_sub_id, sub.id);
        assert.deepStrictEqual(series_a.uids, [downloaded_file.uid]);
        assert.deepStrictEqual((await db_api.getRecord('playlists', {source_playlist_id: 'PL-b'})).uids, [downloaded_file.uid]);

        // The new video lands ahead of the old one, where the channel has it.
        const new_file = Object.assign({}, downloaded_file, {uid: uuid(), url: 'https://www.youtube.com/watch?v=new-one', source_id: 'new-one'});
        await db_api.insertRecordIntoTable('files', new_file);
        await files_api.syncSubscriptionPlaylist(sub.id, null, new_file.uid);
        assert.deepStrictEqual((await db_api.getRecord('playlists', {source_playlist_id: 'PL-a'})).uids, [new_file.uid, downloaded_file.uid]);
        assert.deepStrictEqual((await db_api.getRecord('playlists', {source_playlist_id: 'PL-b'})).uids, [downloaded_file.uid]);
    });

    it('Keeps the automatic playlist apart from the channel\'s playlists', async function () {
        const sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'both_playlists_sub',
            auto_create_playlist: true,
            retrieve_channel_playlists: true,
            channel_playlists: [{id: 'PL-a', title: 'Series A', video_ids: ['second', 'first']}]
        });
        const first = {uid: uuid(), sub_id: sub.id, title: 'First', source_id: 'first', duration: 30, registered: 100};
        const second = {uid: uuid(), sub_id: sub.id, title: 'Second', source_id: 'second', duration: 30, registered: 200};
        await db_api.insertRecordIntoTable('subscriptions', sub);
        await db_api.insertRecordIntoTable('files', first);
        await db_api.insertRecordIntoTable('files', second);

        const automatic = await files_api.syncSubscriptionPlaylist(sub.id);
        await files_api.syncSubscriptionPlaylist(sub.id);

        const playlists = await db_api.getRecords('playlists', {source_sub_id: sub.id});
        assert.strictEqual(playlists.length, 2);
        assert.strictEqual(automatic.name, 'both_playlists_sub');
        assert.deepStrictEqual(automatic.uids, [first.uid, second.uid]);
        assert.deepStrictEqual(playlists.find(playlist => playlist.source_playlist_id === 'PL-a').uids, [second.uid, first.uid]);
    });

    it('Says what yt-dlp said when a check fails, and does not fail one for an upload it could not read', async function () {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const now_seconds = Math.floor(Date.now() / 1000);
        const failing_sub = Object.assign({}, new_sub, {id: uuid(), name: 'failing_sub', source_info_checked_at: Date.now()});
        const dated_sub = Object.assign({}, new_sub, {
            id: uuid(),
            name: 'one_bad_upload_sub',
            timerange: 'now-1week',
            channel_id: 'UCzofo-P8yMMCOv8rsPfIR-g',
            source_info_checked_at: Date.now()
        });
        let error_line = null;
        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args, handlers) => {
            // The dated sub's uploads are listed first, as far as its date filter goes.
            if (args.includes('--print')) {
                handlers.onStdoutLine(JSON.stringify({ie_key: 'Youtube', id: 'recent-video', timestamp: now_seconds - 60}));
                return {child_process: {pid: 4321}, callback: Promise.resolve({err: Object.assign(new Error('yt-dlp process exited with code 101'), {code: 101})})};
            }
            handlers.onStderrLine(error_line);
            // The dated check stops at its date filter, with an upload it could not read on the way.
            const exit_error = args.includes('--lazy-playlist')
                ? Object.assign(new Error('yt-dlp process exited with code 101'), {code: 101})
                : new Error('yt-dlp process exited with code 1');
            return {child_process: {pid: 4321}, callback: Promise.resolve({err: exit_error})};
        };

        let logged;
        try {
            await subscriptions_api.subscribe(failing_sub, null, true);
            await subscriptions_api.subscribe(dated_sub, null, true);
            logged = await captureWarningsAndErrors(async () => {
                error_line = 'ERROR: [youtube:tab] nope: This channel does not exist.';
                await checkAndWait(failing_sub.id);
                error_line = 'ERROR: [youtube] recent-video: This live event will begin in a few moments.';
                await checkAndWait(dated_sub.id);
            });
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }

        const failed = (await db_api.getRecord('subscriptions', {id: failing_sub.id})).refresh_status;
        assert.strictEqual(failed.phase, 'error');
        assert.strictEqual(failed.error, '[youtube:tab] nope: This channel does not exist.');
        // Its uploads were listed a moment before, so the channel itself answers.
        assert.strictEqual((await db_api.getRecord('subscriptions', {id: dated_sub.id})).refresh_status.phase, 'complete');
        // The log says so too, once each, in yt-dlp's words rather than as its exit code.
        assert.deepStrictEqual(logged, [
            "error: Subscription check for 'failing_sub' failed: [youtube:tab] nope: This channel does not exist.",
            "warn: Subscription check for 'one_bad_upload_sub' could not read an upload: [youtube] recent-video: This live event will begin in a few moments."
        ]);
    });

    it('Queues what a check found, and names once what it could not read', async function () {
        const original_runYoutubeDLLineStream = youtubedl_api.runYoutubeDLLineStream;
        const sub = Object.assign({}, new_sub, {id: uuid(), name: 'some_bad_uploads_sub', source_info_checked_at: Date.now()});
        const upload = id => JSON.stringify({webpage_url: `https://www.youtube.com/watch?v=${id}`, title: id, extractor: 'youtube', id: id});
        let lines = [];
        let exit_error = null;
        youtubedl_api.runYoutubeDLLineStream = async (requested_url, args, handlers) => {
            for (const line of lines) {
                if (line.startsWith('ERROR:')) handlers.onStderrLine(line);
                else handlers.onStdoutLine(line);
            }
            return {child_process: {pid: 4321}, callback: Promise.resolve({err: exit_error})};
        };

        let logged;
        try {
            await subscriptions_api.subscribe(sub, null, true);
            logged = await captureWarningsAndErrors(async () => {
                // yt-dlp goes on past an upload it cannot read, and exits with an error once done.
                lines = [
                    'ERROR: [youtube] private-one: Video unavailable. This video is private.',
                    upload('new-upload'),
                    'ERROR: [youtube] upcoming-one: This live event will begin in 5 hours.'
                ];
                exit_error = new Error('yt-dlp process exited with code 1');
                await checkAndWait(sub.id);

                // With no error line, as when it is killed, it may have stopped partway.
                lines = [upload('another-upload')];
                exit_error = new Error('yt-dlp process exited with code null (signal: SIGKILL)');
                await checkAndWait(sub.id);
            });
        } finally {
            youtubedl_api.runYoutubeDLLineStream = original_runYoutubeDLLineStream;
        }

        const queued = await db_api.getRecords('download_queue', {sub_id: sub.id});
        assert.deepStrictEqual(queued.map(download => download.url).sort(), [
            'https://www.youtube.com/watch?v=another-upload',
            'https://www.youtube.com/watch?v=new-upload'
        ]);
        assert.strictEqual((await db_api.getRecord('subscriptions', {id: sub.id})).refresh_status.phase, 'queued');
        assert.deepStrictEqual(logged, [
            "warn: Subscription check for 'some_bad_uploads_sub' could not read 2 uploads, the last: [youtube] upcoming-one: This live event will begin in 5 hours.",
            "warn: Subscription check for 'some_bad_uploads_sub' may not have finished: Error: yt-dlp process exited with code null (signal: SIGKILL)"
        ]);
    });
});
