const { PassThrough } = require('stream');
const {
    assert,
    os,
    path,
    fs,
    uuid,
    NodeID3,
    exec,
    logger,
    db_api,
    utils,
    subscriptions_api,
    files_api,
    archive_api,
    youtubedl_api,
    config_api,
    generateEmptyVideoFile,
    generateEmptyAudioFile
} = require('./test-shared');

describe('Downloader', function() {
    const downloader_api = require('../downloader');
    const notifications_api = require('../notifications');
    const hooks_api = require('../hooks');
    // These tests are intended to be unit-style. By default we do NOT hit live
    // YouTube/yt-dlp during CI because it is inherently flaky (bot checks,
    // removed videos, geo/auth restrictions, etc.).
    //
    // To run full integration tests locally, set: RUN_INTEGRATION=1
    const RUN_INTEGRATION = process.env.RUN_INTEGRATION === '1';

    // A stable public video (used only when RUN_INTEGRATION=1)
    const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    const playlist_url = 'https://www.youtube.com/playlist?list=PLbZT16X07RLhqK-ZgSkRuUyiz9B_WLdNK';
    const channel_url = 'https://www.youtube.com/@SimonizeShow/videos';
    const channel_search_url = 'https://www.youtube.com/@SimonizeShow/search?query=TBC';

    // Offline fixtures (used when RUN_INTEGRATION is not enabled)
    const fixture_single = [fs.readJSONSync('./test/sample_mp4.info.json')];
    const fixture_playlist = [
        {
            ...fixture_single[0],
            playlist_index: 1
        },
        {
            ...fixture_single[0],
            id: `${fixture_single[0].id}_2`,
            _filename: fixture_single[0]._filename.replace(/\.mp4$/i, '_2.mp4'),
            playlist_index: 2
        }
    ];

    const _originalGetVideoInfoByURL = downloader_api.getVideoInfoByURL;
    const sub_id = 'dc834388-3454-41bf-a618-e11cb8c7de1c';
    const options = {
        ui_uid: uuid()
    }

    async function waitForCondition(predicate, timeout_ms = 2000) {
        const start = Date.now();
        while (Date.now() - start < timeout_ms) {
            if (await predicate()) return true;
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        return false;
    }

    async function createCategory(url) {
        // get info
        const args = await downloader_api.generateArgs(url, 'video', options, null, true);
        const [info] = await downloader_api.getVideoInfoByURL(url, args);

        // create category
        await db_api.removeAllRecords('categories');
        const new_category = {
            name: 'test_category',
            uid: uuid(),
            rules: [],
            custom_output: ''
        };
        await db_api.insertRecordIntoTable('categories', new_category);
        await db_api.pushToRecordsArray('categories', {name: 'test_category'}, 'rules', {
            preceding_operator: null,
            comparator: 'includes',
            property: 'title',
            value: info['title']
        });
    }

    before(async function() {
        const update_available = await youtubedl_api.checkForYoutubeDLUpdate();
        if (update_available) await youtubedl_api.updateYoutubeDL(update_available);
        config_api.setConfigItem('ytdl_max_concurrent_downloads', 0);

        // Stub yt-dlp calls for CI/unit runs so we don't rely on live URLs.
        if (!RUN_INTEGRATION) {
            downloader_api.getVideoInfoByURL = async (requestedUrl) => {
                if (String(requestedUrl).includes('playlist?list=')) return fixture_playlist;
                return fixture_single;
            };
        }
    });

    after(function() {
        downloader_api.getVideoInfoByURL = _originalGetVideoInfoByURL;
    });

    beforeEach(async function() {
        // await db_api.connectToDB();
        await db_api.removeAllRecords('download_queue');
        await db_api.removeAllRecords('archives');
        config_api.setConfigItem('ytdl_allow_playlist_categorization', true);
        config_api.setConfigItem('ytdl_min_sleep_between_downloads', 0);
        config_api.setConfigItem('ytdl_playlist_chunk_size', 100);
        downloader_api.resetDownloadQueueStartThrottle();
    });

    it('Get file info', async function() {
        this.timeout(300000);
        const info = await downloader_api.getVideoInfoByURL(url);
        assert(!!info && info.length > 0);
    });

    it('Get file info preserves safe args used for progress prediction', async function() {
        let captured_args = null;
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        youtubedl_api.runYoutubeDL = async (requestedUrl, run_args) => {
            captured_args = run_args;
            return {
                callback: Promise.resolve({parsed_output: fixture_single, err: null})
            };
        };

        try {
            await _originalGetVideoInfoByURL(url, [
                '-o', '/tmp/%(title)s.%(ext)s',
                '-f', 'bestvideo+bestaudio',
                '--write-info-json',
                '--no-clean-info-json',
                '-j',
                '--no-simulate'
            ]);
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
        }

        assert(captured_args);
        assert(captured_args.includes('-o'));
        assert(captured_args.includes('/tmp/%(title)s.%(ext)s'));
        assert(captured_args.includes('-f'));
        assert(captured_args.includes('bestvideo+bestaudio'));
        assert(captured_args.includes('--dump-json'));
        assert(!captured_args.includes('--write-info-json'));
        assert(!captured_args.includes('--no-clean-info-json'));
        assert(!captured_args.includes('-j'));
        assert(!captured_args.includes('--no-simulate'));
    });

    it('Get file info records a useful error when the downloader returns no output', async function() {
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        const returned_download = await downloader_api.createDownload(url, 'video', options);

        youtubedl_api.runYoutubeDL = async () => ({
            callback: Promise.resolve({parsed_output: null, err: ''})
        });

        try {
            const info = await _originalGetVideoInfoByURL(url, [], returned_download.uid);
            assert.strictEqual(info, null);
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
        }

        const failed_download = await db_api.getRecord('download_queue', {uid: returned_download.uid});
        assert(failed_download.error.includes('returned no JSON output and did not provide stderr.'));
        assert.strictEqual(failed_download.error_type, 'info_retrieve_failed');
    });

    it('Get file info persists stderr without captured stdout or duplicated Execa output', async function() {
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        const returned_download = await downloader_api.createDownload(url, 'video', options);
        const captured_stdout = `CAPTURED_STDOUT_SHOULD_NOT_BE_STORED:${'x'.repeat(20000)}`;
        const actionable_stderr = 'ERROR: [youtube] test-id: Video unavailable';
        const execa_error = new Error(`Command failed with exit code 1\n${captured_stdout}\n${actionable_stderr}`);
        execa_error.stdout = captured_stdout;
        execa_error.stderr = actionable_stderr;

        youtubedl_api.runYoutubeDL = async () => ({
            callback: Promise.resolve({parsed_output: null, err: execa_error})
        });

        try {
            const info = await _originalGetVideoInfoByURL(url, [], returned_download.uid);
            assert.strictEqual(info, null);
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
        }

        const failed_download = await db_api.getRecord('download_queue', {uid: returned_download.uid});
        assert(failed_download.error.includes(actionable_stderr));
        assert(!failed_download.error.includes('CAPTURED_STDOUT_SHOULD_NOT_BE_STORED'));
        assert(!failed_download.error.includes('Command failed with exit code 1'));
        assert(failed_download.error.length <= downloader_api.MAX_PERSISTED_DOWNLOAD_ERROR_LENGTH);
        assert.strictEqual(failed_download.error_summary, failed_download.error);
    });

    it('Search runs yt-dlp search on the query and maps entries for the results list', async function() {
        let captured = null;
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        const original_downloader = config_api.getConfigItem('ytdl_default_downloader');
        config_api.setConfigItem('ytdl_default_downloader', 'youtube-dl');
        youtubedl_api.runYoutubeDL = async (requestedUrl, run_args, custom_handler, selected_fork) => {
            captured = {requestedUrl, run_args, selected_fork};
            return {callback: Promise.resolve({parsed_output: [{_type: 'playlist', entries: [
                {id: 'video-1', title: 'Moon landing', channel: 'NASA', url: 'https://example.com/watch?v=video-1',
                    thumbnails: [{url: 'https://example.com/small.jpg'}, {url: 'https://example.com/large.jpg'}]},
                {id: 'video-2', title: 'Mars rover', uploader: 'JPL', webpage_url: 'https://example.com/watch?v=video-2'},
                {id: 'no-url', title: 'Unusable'},
                null
            ]}], err: null})};
        };

        let results;
        try {
            results = await downloader_api.searchVideos('-f moon & mars');
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
            config_api.setConfigItem('ytdl_default_downloader', original_downloader);
        }

        assert.strictEqual(captured.requestedUrl, 'ytsearch5:-f moon & mars');
        assert.strictEqual(captured.selected_fork, 'yt-dlp');
        assert(captured.run_args.includes('--flat-playlist'));
        assert(captured.run_args.includes('--dump-single-json'));
        assert.deepStrictEqual(results, [
            {id: 'video-1', title: 'Moon landing', channelTitle: 'NASA', thumbnailUrl: 'https://example.com/large.jpg', videoUrl: 'https://example.com/watch?v=video-1'},
            {id: 'video-2', title: 'Mars rover', channelTitle: 'JPL', thumbnailUrl: null, videoUrl: 'https://example.com/watch?v=video-2'}
        ]);
    });

    it('Search reports failure separately from an empty result', async function() {
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        const outputs = [{parsed_output: null, err: 'ERROR: unable to download'}, {parsed_output: [{_type: 'playlist', entries: []}], err: null}];
        youtubedl_api.runYoutubeDL = async () => ({callback: Promise.resolve(outputs.shift())});

        try {
            assert.strictEqual(await downloader_api.searchVideos('moon'), null);
            assert.deepStrictEqual(await downloader_api.searchVideos('moon'), []);
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
        }
    });

    it('Get file info uses yt-dlp when an audio language is requested', async function() {
        let captured_fork = null;
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        const original_downloader = config_api.getConfigItem('ytdl_default_downloader');
        youtubedl_api.runYoutubeDL = async (requestedUrl, run_args, custom_handler, selected_fork) => {
            captured_fork = selected_fork;
            return {
                callback: Promise.resolve({parsed_output: fixture_single, err: null})
            };
        };

        try {
            config_api.setConfigItem('ytdl_default_downloader', 'youtube-dl');
            await _originalGetVideoInfoByURL(url, ['-f', 'bestvideo+bestaudio[language=fr]/bestvideo+bestaudio/best'], null, {selectedAudioLanguage: 'fr'});
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
            config_api.setConfigItem('ytdl_default_downloader', original_downloader);
        }

        assert.strictEqual(captured_fork, 'yt-dlp');
    });

    it('Get file info uses yt-dlp when format probing forces it', async function() {
        let captured_fork = null;
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        const original_downloader = config_api.getConfigItem('ytdl_default_downloader');
        youtubedl_api.runYoutubeDL = async (requestedUrl, run_args, custom_handler, selected_fork) => {
            captured_fork = selected_fork;
            return {
                callback: Promise.resolve({parsed_output: fixture_single, err: null})
            };
        };

        try {
            config_api.setConfigItem('ytdl_default_downloader', 'youtube-dl');
            await _originalGetVideoInfoByURL(url, [], null, {forceYtDlp: true});
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
            config_api.setConfigItem('ytdl_default_downloader', original_downloader);
        }

        assert.strictEqual(captured_fork, 'yt-dlp');
    });

    it('Generate args supports configured invalid filename replacement', async function() {
        const original_default_downloader = config_api.getConfigItem('ytdl_default_downloader');
        const original_replace_invalid = config_api.getConfigItem('ytdl_replace_invalid_filename_chars');
        const original_invalid_chars = config_api.getConfigItem('ytdl_invalid_filename_chars');
        const original_replacement = config_api.getConfigItem('ytdl_invalid_filename_replacement');

        try {
            config_api.setConfigItem('ytdl_default_downloader', 'yt-dlp');
            config_api.setConfigItem('ytdl_replace_invalid_filename_chars', true);
            config_api.setConfigItem('ytdl_invalid_filename_chars', '|');
            config_api.setConfigItem('ytdl_invalid_filename_replacement', '_');

            const args = await downloader_api.generateArgs(url, 'video', {ui_uid: uuid()}, null, true);
            const replace_index = args.indexOf('--replace-in-metadata');
            assert(replace_index !== -1);
            assert.strictEqual(args[replace_index + 1], 'title,fulltitle,playlist_title,uploader,channel,series,chapter,album,artist');
            assert.strictEqual(args[replace_index + 2], '[|]');
            assert.strictEqual(args[replace_index + 3], '_');
        } finally {
            config_api.setConfigItem('ytdl_default_downloader', original_default_downloader);
            config_api.setConfigItem('ytdl_replace_invalid_filename_chars', original_replace_invalid);
            config_api.setConfigItem('ytdl_invalid_filename_chars', original_invalid_chars);
            config_api.setConfigItem('ytdl_invalid_filename_replacement', original_replacement);
        }
    });

    it('Generate args appends yt-dlp browser impersonation when enabled', async function() {
        const original_default_downloader = config_api.getConfigItem('ytdl_default_downloader');
        const original_impersonation = config_api.getConfigItem('ytdl_use_ytdlp_impersonation');
        const original_dependency_env = process.env.ytdl_enable_ytdlp_impersonation_dependencies;

        try {
            process.env.ytdl_enable_ytdlp_impersonation_dependencies = 'true';
            config_api.setConfigItem('ytdl_default_downloader', 'youtube-dl');
            config_api.setConfigItem('ytdl_use_ytdlp_impersonation', true);

            const args = await downloader_api.generateArgs(url, 'video', {ui_uid: uuid()}, null, true);
            assert(args.includes('--impersonate='));
            assert.strictEqual(downloader_api.getPreferredDownloaderFork({}), 'yt-dlp');
        } finally {
            if (original_dependency_env === undefined) {
                delete process.env.ytdl_enable_ytdlp_impersonation_dependencies;
            } else {
                process.env.ytdl_enable_ytdlp_impersonation_dependencies = original_dependency_env;
            }
            config_api.setConfigItem('ytdl_default_downloader', original_default_downloader);
            config_api.setConfigItem('ytdl_use_ytdlp_impersonation', original_impersonation);
        }
    });

    it('Generate args does not append yt-dlp browser impersonation without the env flag', async function() {
        const original_impersonation = config_api.getConfigItem('ytdl_use_ytdlp_impersonation');
        const original_dependency_env = process.env.ytdl_enable_ytdlp_impersonation_dependencies;
        const original_upper_dependency_env = process.env.YTDL_ENABLE_YTDLP_IMPERSONATION_DEPENDENCIES;

        try {
            delete process.env.ytdl_enable_ytdlp_impersonation_dependencies;
            delete process.env.YTDL_ENABLE_YTDLP_IMPERSONATION_DEPENDENCIES;
            config_api.setConfigItem('ytdl_use_ytdlp_impersonation', true);

            const args = await downloader_api.generateArgs(url, 'video', {ui_uid: uuid()}, null, true);
            assert(!args.includes('--impersonate='));
        } finally {
            config_api.setConfigItem('ytdl_use_ytdlp_impersonation', original_impersonation);
            if (original_dependency_env === undefined) {
                delete process.env.ytdl_enable_ytdlp_impersonation_dependencies;
            } else {
                process.env.ytdl_enable_ytdlp_impersonation_dependencies = original_dependency_env;
            }
            if (original_upper_dependency_env === undefined) {
                delete process.env.YTDL_ENABLE_YTDLP_IMPERSONATION_DEPENDENCIES;
            } else {
                process.env.YTDL_ENABLE_YTDLP_IMPERSONATION_DEPENDENCIES = original_upper_dependency_env;
            }
        }
    });

    it('Generate args does not duplicate manually configured impersonation args', async function() {
        const original_impersonation = config_api.getConfigItem('ytdl_use_ytdlp_impersonation');
        const original_dependency_env = process.env.ytdl_enable_ytdlp_impersonation_dependencies;

        try {
            process.env.ytdl_enable_ytdlp_impersonation_dependencies = 'true';
            config_api.setConfigItem('ytdl_use_ytdlp_impersonation', true);

            const args = await downloader_api.generateArgs(url, 'video', {
                customArgs: '--impersonate,,chrome',
                ui_uid: uuid()
            }, null, true);
            const impersonate_args = args.filter(arg => arg === '--impersonate');
            assert.strictEqual(impersonate_args.length, 1);
            assert.strictEqual(args[args.indexOf('--impersonate') + 1], 'chrome');
        } finally {
            config_api.setConfigItem('ytdl_use_ytdlp_impersonation', original_impersonation);
            if (original_dependency_env === undefined) {
                delete process.env.ytdl_enable_ytdlp_impersonation_dependencies;
            } else {
                process.env.ytdl_enable_ytdlp_impersonation_dependencies = original_dependency_env;
            }
        }
    });

    it('Generate args never adds extractor args on its own', async function() {
        const original_downloader = config_api.getConfigItem('ytdl_default_downloader');
        try {
            config_api.setConfigItem('ytdl_default_downloader', 'yt-dlp');

            const args = await downloader_api.generateArgs(url, 'video', {ui_uid: uuid()}, null, true);
            assert(!args.includes('--extractor-args'));
        } finally {
            config_api.setConfigItem('ytdl_default_downloader', original_downloader);
        }
    });

    it('Generate args passes a user configured extractor-args through untouched', async function() {
        const original_global_args = config_api.getConfigItem('ytdl_custom_args');
        try {
            config_api.setConfigItem('ytdl_custom_args', '--extractor-args,,youtube:player_client=default');

            const args = await downloader_api.generateArgs(url, 'video', {ui_uid: uuid()}, null, true);
            const extractor_args_matches = args.filter(arg => arg === '--extractor-args');
            assert.strictEqual(extractor_args_matches.length, 1);
            assert.strictEqual(args[args.indexOf('--extractor-args') + 1], 'youtube:player_client=default');
        } finally {
            config_api.setConfigItem('ytdl_custom_args', original_global_args);
        }
    });

    it('Generate args lets global custom args set the format without a duplicate -f', async function() {
        const original_global_args = config_api.getConfigItem('ytdl_custom_args');
        try {
            config_api.setConfigItem('ytdl_custom_args', '-f,,bestvideo*+bestaudio/best');

            const args = await downloader_api.generateArgs(url, 'video', {ui_uid: uuid()}, null, true);
            const format_flags = args.filter(arg => arg === '-f' || arg === '--format');
            assert.strictEqual(format_flags.length, 1);
            assert.strictEqual(args[args.indexOf('-f') + 1], 'bestvideo*+bestaudio/best');
        } finally {
            config_api.setConfigItem('ytdl_custom_args', original_global_args);
        }
    });

    it('Generate args still applies default format args custom args did not set', async function() {
        const original_global_args = config_api.getConfigItem('ytdl_custom_args');
        try {
            config_api.setConfigItem('ytdl_custom_args', '-f,,bestvideo*+bestaudio/best');

            const args = await downloader_api.generateArgs(url, 'video', {ui_uid: uuid()}, null, true);
            // custom args supplied no --merge-output-format, so the default should still land
            assert(args.includes('--merge-output-format'));
            assert.strictEqual(args[args.indexOf('--merge-output-format') + 1], 'mp4');
        } finally {
            config_api.setConfigItem('ytdl_custom_args', original_global_args);
        }
    });

    it('Generate args lets an explicit height selection override global custom args', async function() {
        const original_global_args = config_api.getConfigItem('ytdl_custom_args');
        try {
            config_api.setConfigItem('ytdl_custom_args', '-f,,bestvideo*+bestaudio/best');

            const args = await downloader_api.generateArgs(url, 'video', {selectedHeight: '720', ui_uid: uuid()}, null, true);
            const format_flags = args.filter(arg => arg === '-f' || arg === '--format');
            assert.strictEqual(format_flags.length, 1);
            assert(!args.includes('bestvideo*+bestaudio/best'));
            assert(args[args.indexOf('-f') + 1].includes('height=720'));
        } finally {
            config_api.setConfigItem('ytdl_custom_args', original_global_args);
        }
    });

    it('Download file', async function() {
        this.timeout(300000);
        await downloader_api.setupDownloads();
        const args = await downloader_api.generateArgs(url, 'video', options, null, true);
        const [info] = await downloader_api.getVideoInfoByURL(url, args);
        if (fs.existsSync(info['_filename'])) fs.unlinkSync(info['_filename']);
        const returned_download = await downloader_api.createDownload(url, 'video', options);
        assert(returned_download);
        const custom_download_method = async (url, args, options, callback) => {
            fs.writeJSONSync(utils.getTrueFileName(info['_filename'], 'video', '.info.json'), info);
            await generateEmptyVideoFile(info['_filename']);
            return await callback(null, [JSON.stringify(info)]);
        }
        const success = await downloader_api.downloadQueuedFile(returned_download['uid'], custom_download_method);
        assert(success);
    });

    // The chat is fetched beside the download, not awaited, so a failure there used to go
    // unhandled, and an unhandled rejection takes the server down with every other download.
    it('Download file finishes when its Twitch chat cannot be fetched', async function() {
        const twitch_api = require('../twitch');
        const backend_logger = require('../logger');
        const original_download_chat = twitch_api.downloadTwitchChatByVODID;
        const original_logger_error = backend_logger.error;
        const original_auto_download = config_api.getConfigItem('ytdl_twitch_auto_download_chat');
        const unhandled = [];
        const keepUnhandled = reason => unhandled.push(reason);
        const requested = [];
        const logged = [];
        let info_json_path = null;
        let video_path = null;
        process.on('unhandledRejection', keepUnhandled);
        twitch_api.downloadTwitchChatByVODID = async (...args) => {
            requested.push(args);
            throw new Error('the chat file was not written');
        };
        backend_logger.error = message => logged.push(String(message));
        config_api.setConfigItem('ytdl_twitch_auto_download_chat', true);
        try {
            const twitch_url = 'https://www.twitch.tv/videos/123456789?t=1m';
            const returned_download = await downloader_api.createDownload(twitch_url, 'video', options);
            const custom_download_method = async (download_url, args, method_options, callback) => {
                const [info] = fixture_single;
                video_path = info['_filename'];
                await generateEmptyVideoFile(video_path);
                info_json_path = `${utils.removeFileExtension(video_path)}.info.json`;
                fs.writeJSONSync(info_json_path, info);
                return await callback(null, [JSON.stringify(info)]);
            };

            assert(await downloader_api.downloadQueuedFile(returned_download['uid'], custom_download_method));
            await new Promise(resolve => setTimeout(resolve, 20));

            assert.deepStrictEqual(requested.map(([vod_id]) => vod_id), ['123456789']);
            assert.deepStrictEqual(unhandled, []);
            assert.deepStrictEqual(logged, ['Could not download the Twitch chat of VOD 123456789: the chat file was not written']);
            assert((await db_api.getRecord('download_queue', {uid: returned_download['uid']})).finished);
        } finally {
            process.removeListener('unhandledRejection', keepUnhandled);
            twitch_api.downloadTwitchChatByVODID = original_download_chat;
            backend_logger.error = original_logger_error;
            config_api.setConfigItem('ytdl_twitch_auto_download_chat', original_auto_download);
            if (info_json_path) fs.rmSync(info_json_path, {force: true});
            if (video_path) fs.rmSync(video_path, {force: true});
        }
    });

    it('Download file runs the download-finished hooks for the new file', async function() {
        this.timeout(300000);
        const hooks_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdl-download-hooks-'));
        const output = path.join(hooks_dir, 'output');
        fs.mkdirSync(path.join(hooks_dir, 'download-finished.d'));
        fs.writeFileSync(
            path.join(hooks_dir, 'download-finished.d', 'record'),
            `#!/bin/sh\nprintf '%s|%s|%s\\n' "$YTDL_FILE_UID" "$YTDL_FILE_PATH" "$YTDL_DOWNLOAD_UID" >> "${output}"\n`,
            {mode: 0o755}
        );
        const original_hooks_dir = hooks_api.getHooksDir();
        hooks_api.setHooksDir(hooks_dir);
        let info_json_path = null;
        try {
            await downloader_api.setupDownloads();
            const args = await downloader_api.generateArgs(url, 'video', options, null, true);
            const [info] = await downloader_api.getVideoInfoByURL(url, args);
            if (fs.existsSync(info['_filename'])) fs.unlinkSync(info['_filename']);
            const returned_download = await downloader_api.createDownload(url, 'video', options);
            // Beside the file, where registration looks for it, as yt-dlp leaves it.
            const custom_download_method = async (url, args, options, callback) => {
                await generateEmptyVideoFile(info['_filename']);
                info_json_path = `${utils.removeFileExtension(info['_filename'])}.info.json`;
                fs.writeJSONSync(info_json_path, info);
                return await callback(null, [JSON.stringify(info)]);
            };
            assert(await downloader_api.downloadQueuedFile(returned_download['uid'], custom_download_method));

            assert(await waitForCondition(() => fs.existsSync(output)), 'the hook never ran');
            const finished = await db_api.getRecord('download_queue', {uid: returned_download['uid']});
            const [file_uid, file_path, download_uid] = fs.readFileSync(output, 'utf8').trim().split('|');
            assert.strictEqual(file_uid, finished.file_uids[0]);
            assert(path.isAbsolute(file_path) && file_path.endsWith(path.basename(info['_filename'])), file_path);
            assert.strictEqual(download_uid, returned_download['uid']);
        } finally {
            hooks_api.setHooksDir(original_hooks_dir);
            fs.rmSync(hooks_dir, {recursive: true, force: true});
            if (info_json_path) fs.rmSync(info_json_path, {force: true});
        }
    });

    it('Download failure persists a bounded stderr diagnostic', async function() {
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        const returned_download = await downloader_api.createDownload(url, 'video', options);
        const captured_stdout = `CAPTURED_DOWNLOAD_STDOUT_SHOULD_NOT_BE_STORED:${'j'.repeat(20000)}`;
        const oversized_stderr = `ERROR: actionable download failure\n${'detail '.repeat(3000)}\nFINAL ERROR DETAIL`;
        const execa_error = new Error(`Command failed with exit code 1\n${captured_stdout}\n${oversized_stderr}`);
        execa_error.stdout = captured_stdout;
        execa_error.stderr = oversized_stderr;

        await db_api.updateRecord('download_queue', {uid: returned_download.uid}, {
            args: [],
            finished_step: true,
            step_index: 1
        });
        youtubedl_api.runYoutubeDL = async () => ({
            child_process: null,
            callback: Promise.resolve({parsed_output: null, err: execa_error})
        });

        try {
            const success = await downloader_api.downloadQueuedFile(returned_download.uid);
            assert.strictEqual(success, false);
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
        }

        const failed_download = await db_api.getRecord('download_queue', {uid: returned_download.uid});
        assert.strictEqual(failed_download.error_type, 'unknown_error');
        assert.strictEqual(failed_download.error.length, downloader_api.MAX_PERSISTED_DOWNLOAD_ERROR_LENGTH);
        assert(failed_download.error.includes('ERROR: actionable download failure'));
        assert(failed_download.error.includes('FINAL ERROR DETAIL'));
        assert(failed_download.error.includes(downloader_api.DOWNLOAD_ERROR_TRUNCATION_MARKER));
        assert(!failed_download.error.includes('CAPTURED_DOWNLOAD_STDOUT_SHOULD_NOT_BE_STORED'));
        assert(!failed_download.error.includes('Command failed with exit code 1'));
        assert.strictEqual(failed_download.error_summary, failed_download.error);
    });

    it('Archives no-output subscription downloads so future refreshes skip them', async function() {
        const prefetched_info = [{
            _type: 'url',
            ie_key: 'Youtube',
            extractor_key: 'Youtube',
            id: 'bad-subscription-video',
            webpage_url: 'https://www.youtube.com/watch?v=bad-subscription-video',
            title: 'Bad subscription video'
        }];
        const returned_download = await downloader_api.createDownload(
            prefetched_info[0].webpage_url,
            'video',
            {ui_uid: uuid()},
            'test_user',
            sub_id,
            'Test subscription',
            prefetched_info
        );
        await db_api.updateRecord('download_queue', {uid: returned_download['uid']}, {
            args: [],
            finished_step: true,
            step_index: 1
        });

        const empty_output_download_method = async (download_url, args, method_options, callback) => {
            return await callback(null, []);
        };
        const success = await downloader_api.downloadQueuedFile(returned_download['uid'], empty_output_download_method);
        const updated_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});

        assert.strictEqual(success, false);
        assert.strictEqual(updated_download.error_type, 'no_output');
        assert.strictEqual(
            await archive_api.existsInArchive('youtube', prefetched_info[0].id, 'video', 'test_user', sub_id),
            true
        );
    });

    it('Archives paused subscription downloads when clearing them from the queue', async function() {
        const prefetched_info = [{
            _type: 'url',
            extractor: 'youtube',
            id: 'cleared-subscription-video',
            webpage_url: 'https://www.youtube.com/watch?v=cleared-subscription-video',
            title: 'Cleared subscription video'
        }];
        const returned_download = await downloader_api.createDownload(
            prefetched_info[0].webpage_url,
            'video',
            {ui_uid: uuid()},
            'test_user',
            sub_id,
            'Test subscription',
            prefetched_info,
            true
        );

        const success = await downloader_api.clearDownload(returned_download['uid']);
        const cleared_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});

        assert.strictEqual(success, true);
        assert.strictEqual(cleared_download, undefined);
        assert.strictEqual(
            await archive_api.existsInArchive('youtube', prefetched_info[0].id, 'video', 'test_user', sub_id),
            true
        );
    });

    it('Does not archive subscription downloads from YouTube lookalike hostnames', async function() {
        const returned_download = await downloader_api.createDownload(
            'https://youtube.com.attacker.test/watch?v=lookalike-video',
            'video',
            {ui_uid: uuid()},
            'test_user',
            sub_id,
            'Test subscription',
            null,
            true
        );

        const success = await downloader_api.clearDownload(returned_download['uid']);
        const archived_items = await db_api.getRecords('archives', {sub_id: sub_id});

        assert.strictEqual(success, true);
        assert.strictEqual(archived_items.length, 0);
    });

    it('Archives skippable errored subscription downloads when clearing them from the queue', async function() {
        const prefetched_info = [{
            _type: 'url',
            extractor: 'youtube',
            id: 'cleared-error-subscription-video',
            webpage_url: 'https://www.youtube.com/watch?v=cleared-error-subscription-video',
            title: 'Cleared errored subscription video'
        }];
        const returned_download = await downloader_api.createDownload(
            prefetched_info[0].webpage_url,
            'video',
            {ui_uid: uuid()},
            'test_user',
            sub_id,
            'Test subscription',
            prefetched_info
        );
        await db_api.updateRecord('download_queue', {uid: returned_download['uid']}, {
            error: 'No output received for video download, check if it exists in your archive.',
            error_type: 'no_output',
            finished: true,
            running: false
        });

        const success = await downloader_api.clearDownload(returned_download['uid']);

        assert.strictEqual(success, true);
        assert.strictEqual(
            await archive_api.existsInArchive('youtube', prefetched_info[0].id, 'video', 'test_user', sub_id),
            true
        );
    });

    it('Does not notify for skippable subscription info lookup errors', async function() {
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        const original_sendDownloadErrorNotification = notifications_api.sendDownloadErrorNotification;
        const prefetched_info = [{
            _type: 'url',
            extractor: 'youtube',
            id: 'future-live-subscription-video',
            webpage_url: 'https://www.youtube.com/watch?v=future-live-subscription-video',
            title: 'Future live subscription video'
        }];
        const returned_download = await downloader_api.createDownload(
            prefetched_info[0].webpage_url,
            'video',
            {ui_uid: uuid()},
            'test_user',
            sub_id,
            'Test subscription',
            prefetched_info
        );
        const sent_notifications = [];

        youtubedl_api.runYoutubeDL = async () => ({
            callback: Promise.resolve({
                parsed_output: null,
                err: {stderr: 'ERROR: [youtube] future-live-subscription-video: This live event will begin in 26 hours.'}
            })
        });
        notifications_api.sendDownloadErrorNotification = async (...args) => {
            sent_notifications.push(args);
        };

        try {
            const info = await _originalGetVideoInfoByURL(prefetched_info[0].webpage_url, [], returned_download.uid);
            assert.strictEqual(info, null);
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
            notifications_api.sendDownloadErrorNotification = original_sendDownloadErrorNotification;
        }

        const cleared_download = await db_api.getRecord('download_queue', {uid: returned_download.uid});
        assert.strictEqual(sent_notifications.length, 0);
        assert.strictEqual(cleared_download, undefined);
        assert.strictEqual(
            await archive_api.existsInArchive('youtube', prefetched_info[0].id, 'video', 'test_user', sub_id),
            false
        );
    });

    it('Still notifies for non-subscription info lookup errors', async function() {
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        const original_sendDownloadErrorNotification = notifications_api.sendDownloadErrorNotification;
        const returned_download = await downloader_api.createDownload(
            'https://www.youtube.com/watch?v=future-live-manual-video',
            'video',
            {ui_uid: uuid()}
        );
        const sent_notifications = [];

        youtubedl_api.runYoutubeDL = async () => ({
            callback: Promise.resolve({
                parsed_output: null,
                err: {stderr: 'ERROR: [youtube] future-live-manual-video: This live event will begin in 26 hours.'}
            })
        });
        notifications_api.sendDownloadErrorNotification = async (...args) => {
            sent_notifications.push(args);
        };

        try {
            const info = await _originalGetVideoInfoByURL(returned_download.url, [], returned_download.uid);
            assert.strictEqual(info, null);
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
            notifications_api.sendDownloadErrorNotification = original_sendDownloadErrorNotification;
        }

        const failed_download = await db_api.getRecord('download_queue', {uid: returned_download.uid});
        assert.strictEqual(sent_notifications.length, 1);
        assert.strictEqual(failed_download.finished, true);
        assert.strictEqual(failed_download.error_type, 'info_retrieve_failed');
    });

    it('Marks queue-step exceptions as failed downloads instead of leaving them running', async function() {
        const original_max_concurrent_downloads = config_api.getConfigItem('ytdl_max_concurrent_downloads');
        const original_collect_info = downloader_api.collectInfo;
        const returned_download = await downloader_api.createDownload(`${url}&throwing_collect_info=1`, 'video', {ui_uid: uuid()});
        const captured_stdout = `QUEUE_STEP_STDOUT_SHOULD_NOT_BE_STORED:${'x'.repeat(20000)}`;

        try {
            config_api.setConfigItem('ytdl_max_concurrent_downloads', 1);
            downloader_api.collectInfo = () => {
                const queue_step_error = new Error(`Command failed\n${captured_stdout}`);
                queue_step_error.stdout = captured_stdout;
                queue_step_error.stderr = 'synthetic collectInfo failure';
                throw queue_step_error;
            };

            await downloader_api.checkDownloads();
            const failed = await waitForCondition(async () => {
                const updated_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});
                return !!(updated_download && updated_download.finished && updated_download.error);
            });
            assert.strictEqual(failed, true);
        } finally {
            downloader_api.collectInfo = original_collect_info;
            config_api.setConfigItem('ytdl_max_concurrent_downloads', original_max_concurrent_downloads);
        }

        const updated_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});
        assert.strictEqual(updated_download.finished, true);
        assert.strictEqual(updated_download.running, false);
        assert.strictEqual(updated_download.error_type, 'info_retrieve_failed');
        assert(updated_download.error.includes('synthetic collectInfo failure'));
        assert(!updated_download.error.includes('QUEUE_STEP_STDOUT_SHOULD_NOT_BE_STORED'));
        assert.strictEqual(updated_download.error_summary, updated_download.error);
    });

    it('fixDownloadState only pauses downloads that were actively running', async function() {
        const original_get_records = db_api.getRecords;
        const running_download = await downloader_api.createDownload(`${url}&running_recovery=1`, 'video', {ui_uid: uuid()});
        const waiting_download = await downloader_api.createDownload(`${url}&waiting_recovery=1`, 'video', {ui_uid: uuid()});
        let recovery_query_args = null;

        await db_api.updateRecord('download_queue', {uid: running_download['uid']}, {
            step_index: 1,
            finished_step: false,
            running: true
        });

        db_api.getRecords = async (...args) => {
            recovery_query_args = args;
            return await original_get_records(...args);
        };

        try {
            await downloader_api.fixDownloadState();
        } finally {
            db_api.getRecords = original_get_records;
        }

        const recovered_running_download = await db_api.getRecord('download_queue', {uid: running_download['uid']});
        const recovered_waiting_download = await db_api.getRecord('download_queue', {uid: waiting_download['uid']});

        assert.deepStrictEqual(recovery_query_args, [
            'download_queue',
            {running: true, finished: false, error: null},
            false,
            {by: 'timestamp_start', order: 1},
            null,
            ['uid', 'running', 'finished_step', 'step_index']
        ]);
        assert.strictEqual(recovered_running_download.paused, true);
        assert.strictEqual(recovered_running_download.running, false);
        assert.strictEqual(recovered_running_download.finished_step, true);
        assert.strictEqual(recovered_running_download.step_index, 0);

        assert.strictEqual(recovered_waiting_download.paused, false);
        assert.strictEqual(recovered_waiting_download.running, false);
        assert.strictEqual(recovered_waiting_download.finished_step, true);
        assert.strictEqual(recovered_waiting_download.step_index, 0);
    });

    it('Does not overlap download queue checks', async function() {
        const original_get_records = db_api.getRecords;
        let release_first_query;
        let mark_first_query_started;
        let queue_query_count = 0;
        const first_query_started = new Promise(resolve => {
            mark_first_query_started = resolve;
        });
        const first_query_release = new Promise(resolve => {
            release_first_query = resolve;
        });

        await downloader_api.createDownload(`${url}&overlapping_queue_checks=1`, 'video', {ui_uid: uuid()}, null, null, null, null, true);
        db_api.getRecords = async (...args) => {
            if (args[0] === 'download_queue' && args[1] && args[1].finished === false) {
                queue_query_count += 1;
                if (queue_query_count === 1) {
                    mark_first_query_started();
                    await first_query_release;
                }
            }
            return await original_get_records(...args);
        };

        try {
            const first_check = downloader_api.checkDownloads();
            await first_query_started;
            await downloader_api.checkDownloads();
            assert.strictEqual(queue_query_count, 1);
            release_first_query();
            await first_check;
        } finally {
            release_first_query();
            db_api.getRecords = original_get_records;
        }
    });

    it('Queries only scheduler fields while checking the download queue', async function() {
        const original_get_records = db_api.getRecords;
        const heavy_prefetched_info = [{
            id: 'heavy-prefetched-info',
            formats: [{format_id: 'heavy', url: 'x'.repeat(20000)}]
        }];
        const queued_download = await downloader_api.createDownload(
            `${url}&projected_queue_check=1`,
            'video',
            {
                ui_uid: uuid(),
                concurrentQueueGroupKey: 'projection-test',
                concurrentQueueGroupLimit: 1
            },
            null,
            null,
            null,
            heavy_prefetched_info,
            true
        );
        await db_api.updateRecord('download_queue', {uid: queued_download.uid}, {
            args: ['--heavy-arg', 'y'.repeat(20000)],
            error: `legacy-heavy-error:${'z'.repeat(20000)}`,
            playlist_item_progress: [{title: 'heavy-progress', detail: 'p'.repeat(20000)}]
        });

        let queue_query_args = null;
        let projected_download = null;
        db_api.getRecords = async (...args) => {
            const records = await original_get_records(...args);
            if (args[0] === 'download_queue' && args[1] && args[1].finished === false) {
                queue_query_args = args;
                projected_download = records.find(download => download.uid === queued_download.uid);
            }
            return records;
        };

        try {
            await downloader_api.checkDownloads();
        } finally {
            db_api.getRecords = original_get_records;
        }

        assert(queue_query_args);
        assert.deepStrictEqual(queue_query_args[3], {by: 'timestamp_start', order: 1});
        assert(Array.isArray(queue_query_args[5]));
        assert(!queue_query_args[5].includes('prefetched_info'));
        assert(!queue_query_args[5].includes('args'));
        assert(!queue_query_args[5].includes('error'));
        assert(!queue_query_args[5].includes('playlist_item_progress'));
        assert(projected_download);
        assert.strictEqual(projected_download.prefetched_info, undefined);
        assert.strictEqual(projected_download.args, undefined);
        assert.strictEqual(projected_download.error, undefined);
        assert.strictEqual(projected_download.playlist_item_progress, undefined);
        assert.strictEqual(projected_download.options.concurrentQueueGroupKey, 'projection-test');
    });

    it('Restart download preserves subscription metadata', async function() {
        const prefetched_info = [{
            webpage_url: url,
            extractor: 'youtube',
            id: 'prefetched-video',
            title: 'Prefetched subscription video'
        }];
        const sub_name = 'test_sub';
        const user_uid = 'test-user';
        const original_download = await downloader_api.createDownload(
            url,
            'video',
            {...options, customFileFolderPath: 'subscriptions/channels/test_sub/'},
            user_uid,
            sub_id,
            sub_name,
            prefetched_info,
            false,
            'Subscription retry title'
        );

        await db_api.updateRecord('download_queue', {uid: original_download['uid']}, {
            error: 'Previous failure',
            finished: true,
            error_type: 'info_retrieve_failed'
        });

        const restarted_download = await downloader_api.restartDownload(original_download['uid']);
        const cleared_download = await db_api.getRecord('download_queue', {uid: original_download['uid']});
        const stored_restarted_download = await db_api.getRecord('download_queue', {uid: restarted_download['uid']});

        assert(!cleared_download);
        assert.strictEqual(stored_restarted_download['sub_id'], sub_id);
        assert.strictEqual(stored_restarted_download['sub_name'], sub_name);
        assert.strictEqual(stored_restarted_download['user_uid'], user_uid);
        assert.deepStrictEqual(stored_restarted_download['prefetched_info'], prefetched_info);
        assert.strictEqual(stored_restarted_download['title'], 'Subscription retry title');
        assert.strictEqual(stored_restarted_download['error'], null);
    });

    it('Downloader - categorize', async function() {
        this.timeout(300000);
        await createCategory(url);
        // collect info
        const returned_download = await downloader_api.createDownload(url, 'video', options);
        await downloader_api.collectInfo(returned_download['uid']);
        assert(returned_download['category']);
        assert(returned_download['category']['name'] === 'test_category');
    });

    it('Downloader - categorize playlist', async function() {
        this.timeout(300000);
        await createCategory(playlist_url);
        // collect info
        const returned_download_pass = await downloader_api.createDownload(playlist_url, 'video', options);
        await downloader_api.collectInfo(returned_download_pass['uid']);
        assert(returned_download_pass['category']);
        assert(returned_download_pass['category']['name'] === 'test_category');

        // test with playlist categorization disabled
        config_api.setConfigItem('ytdl_allow_playlist_categorization', false);
        const returned_download_fail = await downloader_api.createDownload(playlist_url, 'video', options);
        await downloader_api.collectInfo(returned_download_fail['uid']);
        assert(!returned_download_fail['category']);
    });

    it('Collect info keeps single-download expected size when yt-dlp only provides requested formats', async function() {
        const original_get_video_info = downloader_api.getVideoInfoByURL;
        const fixture_with_requested_formats = [{
            ...fixture_single[0],
            format_id: '401+251',
            formats: [
                {format_id: '401'},
                {format_id: '251'}
            ],
            requested_formats: [
                {format_id: '401', filesize_approx: 1000},
                {format_id: '251', filesize: 500}
            ],
            filesize: undefined,
            filesize_approx: 1500
        }];

        try {
            downloader_api.getVideoInfoByURL = async () => fixture_with_requested_formats;
            const returned_download = await downloader_api.createDownload(url, 'video', {ui_uid: uuid()});
            await downloader_api.collectInfo(returned_download['uid']);
            const updated_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});
            assert.strictEqual(updated_download.expected_file_size, 1500);
            assert(Array.isArray(updated_download.files_to_check_for_progress));
            assert.strictEqual(updated_download.files_to_check_for_progress.length, 1);
            assert.strictEqual(updated_download.percent_complete, null);
        } finally {
            downloader_api.getVideoInfoByURL = original_get_video_info;
        }
    });

    it('Collect info estimates expected size from bitrate when yt-dlp omits filesize fields', async function() {
        const original_get_video_info = downloader_api.getVideoInfoByURL;
        const fixture_with_bitrate_only = [{
            ...fixture_single[0],
            format_id: '401+251',
            duration: 10,
            formats: [
                {format_id: '401'},
                {format_id: '251'}
            ],
            requested_formats: [
                {format_id: '401', tbr: 1000},
                {format_id: '251', abr: 128}
            ],
            filesize: undefined,
            filesize_approx: undefined
        }];

        try {
            downloader_api.getVideoInfoByURL = async () => fixture_with_bitrate_only;
            const returned_download = await downloader_api.createDownload(url, 'video', {ui_uid: uuid()});
            await downloader_api.collectInfo(returned_download['uid']);
            const updated_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});
            assert(updated_download.expected_file_size > 0);
            assert.strictEqual(updated_download.expected_file_size, ((1000 + 128) * 1000 / 8) * 10);
        } finally {
            downloader_api.getVideoInfoByURL = original_get_video_info;
        }
    });

    it('Collect info falls back to live info retrieval when prefetched metadata is not downloadable', async function() {
        const original_get_video_info = downloader_api.getVideoInfoByURL;
        let get_video_info_calls = 0;

        try {
            downloader_api.getVideoInfoByURL = async () => {
                get_video_info_calls += 1;
                return fixture_single;
            };

            const returned_download = await downloader_api.createDownload(url, 'video', {ui_uid: uuid()}, null, null, null, [{
                webpage_url: url,
                extractor: 'youtube',
                id: 'flat-playlist-only',
                title: 'Flat Playlist Entry'
            }]);
            await downloader_api.collectInfo(returned_download['uid']);
            const updated_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});

            assert.strictEqual(get_video_info_calls, 1);
            assert.strictEqual(updated_download.error, null);
            assert.strictEqual(updated_download.finished, false);
            assert.strictEqual(updated_download.running, false);
            assert.strictEqual(updated_download.finished_step, true);
            assert(Array.isArray(updated_download.files_to_check_for_progress));
            assert.strictEqual(updated_download.files_to_check_for_progress.length, 1);
        } finally {
            downloader_api.getVideoInfoByURL = original_get_video_info;
        }
    });

    it('Collect info rejects archived single downloads using the info extractor', async function() {
        const original_use_archive = config_api.getConfigItem('ytdl_use_youtubedl_archive');

        try {
            config_api.setConfigItem('ytdl_use_youtubedl_archive', true);
            await archive_api.addToArchive(
                fixture_single[0].extractor,
                fixture_single[0].id,
                'video',
                fixture_single[0].title
            );

            const returned_download = await downloader_api.createDownload(url, 'video', {ui_uid: uuid()});
            await downloader_api.collectInfo(returned_download['uid']);
            const updated_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});

            assert.strictEqual(updated_download['finished'], true);
            assert.strictEqual(updated_download['running'], false);
            assert.strictEqual(updated_download['error_type'], 'exists_in_archive');
            assert(updated_download['error'].includes('already exists in archive'));
        } finally {
            config_api.setConfigItem('ytdl_use_youtubedl_archive', original_use_archive);
        }
    });

    it('Collect info skips duplicate single downloads without starting yt-dlp', async function() {
        const original_find_existing_duplicate = files_api.findExistingDuplicateByInfo;
        const original_warn_on_duplicate = config_api.getConfigItem('ytdl_warn_on_duplicate');
        const existing_file_uid = uuid();

        try {
            config_api.setConfigItem('ytdl_warn_on_duplicate', true);
            await db_api.insertRecordIntoTable('files', {
                uid: existing_file_uid,
                id: fixture_single[0].id,
                title: fixture_single[0].title,
                isAudio: false,
                url: fixture_single[0].webpage_url,
                path: fixture_single[0]._filename,
                registered: Date.now()
            });
            files_api.findExistingDuplicateByInfo = async () => ({uid: existing_file_uid});

            const returned_download = await downloader_api.createDownload(url, 'video', {ui_uid: uuid()});
            await downloader_api.collectInfo(returned_download['uid']);
            const updated_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});

            assert.strictEqual(updated_download.finished, true);
            assert.strictEqual(updated_download.duplicate_skip_only, true);
            assert.deepStrictEqual(updated_download.file_uids, [existing_file_uid]);
            assert.strictEqual(updated_download.step_index, 3);
        } finally {
            files_api.findExistingDuplicateByInfo = original_find_existing_duplicate;
            config_api.setConfigItem('ytdl_warn_on_duplicate', original_warn_on_duplicate);
        }
    });

    it('Collect info allows duplicate single downloads when duplicate warnings are disabled', async function() {
        const original_find_existing_duplicate = files_api.findExistingDuplicateByInfo;
        const original_warn_on_duplicate = config_api.getConfigItem('ytdl_warn_on_duplicate');

        try {
            config_api.setConfigItem('ytdl_warn_on_duplicate', false);
            files_api.findExistingDuplicateByInfo = async () => {
                throw new Error('duplicate lookup should not run when warnings are disabled');
            };

            const returned_download = await downloader_api.createDownload(url, 'video', {ui_uid: uuid()});
            await downloader_api.collectInfo(returned_download['uid']);
            const updated_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});

            assert.strictEqual(updated_download.finished, false);
            assert.strictEqual(updated_download.duplicate_skip_only, false);
            assert.strictEqual(updated_download.duplicate_skip_count, 0);
            assert(Array.isArray(updated_download.files_to_check_for_progress));
            assert.strictEqual(updated_download.files_to_check_for_progress.length, 1);
            assert(updated_download.files_to_check_for_progress[0].startsWith(utils.removeFileExtension(fixture_single[0]._filename)));
        } finally {
            files_api.findExistingDuplicateByInfo = original_find_existing_duplicate;
            config_api.setConfigItem('ytdl_warn_on_duplicate', original_warn_on_duplicate);
        }
    });

    it('Collect info skips a duplicate single download asked to skip duplicates, with duplicate warnings off', async function() {
        const original_find_existing_duplicate = files_api.findExistingDuplicateByInfo;
        const original_warn_on_duplicate = config_api.getConfigItem('ytdl_warn_on_duplicate');
        const existing_file_uid = uuid();

        try {
            config_api.setConfigItem('ytdl_warn_on_duplicate', false);
            files_api.findExistingDuplicateByInfo = async () => ({uid: existing_file_uid});

            const returned_download = await downloader_api.createDownload(url, 'video', {ui_uid: uuid(), skipDuplicates: true});
            await downloader_api.collectInfo(returned_download['uid']);
            const updated_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});

            assert.strictEqual(updated_download.finished, true);
            assert.strictEqual(updated_download.duplicate_skip_only, true);
            assert.deepStrictEqual(updated_download.file_uids, [existing_file_uid]);
        } finally {
            files_api.findExistingDuplicateByInfo = original_find_existing_duplicate;
            config_api.setConfigItem('ytdl_warn_on_duplicate', original_warn_on_duplicate);
        }
    });

    it('Collect info changes the output path when duplicate warnings are disabled and the target file already exists', async function() {
        const original_warn_on_duplicate = config_api.getConfigItem('ytdl_warn_on_duplicate');
        const original_exists_sync = fs.existsSync;

        try {
            config_api.setConfigItem('ytdl_warn_on_duplicate', false);
            fs.existsSync = (target_path) => target_path === fixture_single[0]._filename || original_exists_sync(target_path);

            const returned_download = await downloader_api.createDownload(url, 'video', {ui_uid: uuid()});
            await downloader_api.collectInfo(returned_download['uid']);
            const updated_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});
            const duplicate_suffix = ` [duplicate-${returned_download['uid'].slice(0, 8)}]`;

            assert(Array.isArray(updated_download.files_to_check_for_progress));
            assert.strictEqual(updated_download.files_to_check_for_progress.length, 1);
            assert(updated_download.files_to_check_for_progress[0].includes(duplicate_suffix));
            assert(Array.isArray(updated_download.args));
            assert(updated_download.args.includes('-o'));
            assert(updated_download.args[updated_download.args.indexOf('-o') + 1].includes(duplicate_suffix));
        } finally {
            fs.existsSync = original_exists_sync;
            config_api.setConfigItem('ytdl_warn_on_duplicate', original_warn_on_duplicate);
        }
    });

    describe('A pasted list of links', function() {
        const watch = id => `https://www.youtube.com/watch?v=${id}`;
        const getQueue = () => db_api.getRecords('download_queue', null, false, {by: 'timestamp_start', order: 1});

        it('queues each link once, in the order pasted, in one write', async function() {
            const original_insert_record = db_api.insertRecordIntoTable;
            const original_insert_records = db_api.insertRecordsIntoTable;
            const writes = [];
            db_api.insertRecordIntoTable = (table, ...rest) => { writes.push(table); return original_insert_record(table, ...rest); };
            db_api.insertRecordsIntoTable = (table, ...rest) => { writes.push(table); return original_insert_records(table, ...rest); };

            try {
                const result = await downloader_api.createBulkDownloads([
                    watch('aaaaaaaaaaa'),
                    'https://youtu.be/aaaaaaaaaaa',
                    ' https://example.com/clips/1 ',
                    'file:///etc/passwd',
                    '',
                    42,
                    'https://example.com/clips/2'
                ], 'video', null);

                assert.deepStrictEqual(result, {queued_count: 3, duplicate_count: 1, invalid_count: 3});
                assert.deepStrictEqual(writes, ['download_queue']);

                const queue = await getQueue();
                assert.deepStrictEqual(queue.map(download => download.url), [watch('aaaaaaaaaaa'), 'https://example.com/clips/1', 'https://example.com/clips/2']);
                assert(queue.every(download => download.type === 'video' && download.options.skipDuplicates === true && !download.finished));
                // The info step writes to a download's options, so no two may share them.
                assert.notStrictEqual(queue[0].options, queue[1].options);
            } finally {
                db_api.insertRecordIntoTable = original_insert_record;
                db_api.insertRecordsIntoTable = original_insert_records;
            }
        });

        it('counts what is already queued or in the library as duplicates', async function() {
            const file_uids = [uuid(), uuid(), uuid()];
            await db_api.insertRecordsIntoTable('files', [
                // Found by the id its link carries, though it was saved from another link to it.
                {uid: file_uids[0], id: 'by-source', title: 'By source', isAudio: false, url: 'https://music.youtube.com/watch?v=bbbbbbbbbbb',
                    source_id: 'bbbbbbbbbbb', source_extractor: 'Youtube', duplicate_key: 'Youtube:bbbbbbbbbbb:video', registered: Date.now()},
                // Found by its link, with no source recorded.
                {uid: file_uids[1], id: 'by-link', title: 'By link', isAudio: false, url: 'https://example.com/clips/3', registered: Date.now()},
                // Audio, so not the video the list asks for.
                {uid: file_uids[2], id: 'audio', title: 'Audio', isAudio: true, url: watch('ccccccccccc'),
                    source_id: 'ccccccccccc', source_extractor: 'Youtube', registered: Date.now()}
            ]);
            await downloader_api.createDownload('https://example.com/clips/4', 'video', {});
            const finished_download = await downloader_api.createDownload('https://example.com/clips/5', 'video', {});
            await db_api.updateRecord('download_queue', {uid: finished_download.uid}, {finished: true});

            try {
                const result = await downloader_api.createBulkDownloads([
                    watch('bbbbbbbbbbb'),
                    'https://example.com/clips/3',
                    watch('ccccccccccc'),
                    'https://example.com/clips/4',
                    'https://example.com/clips/5'
                ], 'video', null);

                assert.deepStrictEqual(result, {queued_count: 2, duplicate_count: 3, invalid_count: 0});
                const waiting = (await getQueue()).filter(download => !download.finished).map(download => download.url);
                assert.deepStrictEqual(waiting, ['https://example.com/clips/4', watch('ccccccccccc'), 'https://example.com/clips/5']);
            } finally {
                for (const uid of file_uids) await db_api.removeRecord('files', {uid: uid});
            }
        });

        it('queues a playlist in the list the usual way, in batches', async function() {
            const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
            youtubedl_api.runYoutubeDL = async () => ({
                callback: Promise.resolve({
                    parsed_output: [{title: 'Fixture Playlist', entries: Array.from({length: 205}, (_, i) => ({id: `id-${i}`}))}],
                    err: null
                })
            });

            try {
                const result = await downloader_api.createBulkDownloads([playlist_url, watch('ddddddddddd')], 'video', null);

                assert.deepStrictEqual(result, {queued_count: 2, duplicate_count: 0, invalid_count: 0});
                const batches = (await getQueue()).filter(download => download.url === playlist_url);
                assert.strictEqual(batches.length, 3);
                assert(batches.every(download => download.options.skipDuplicates === true && download.options.playlistExclusive === true));
            } finally {
                youtubedl_api.runYoutubeDL = original_runYoutubeDL;
            }
        });

        it('skips a duplicate its info reveals, with duplicate warnings off', async function() {
            const original_find_existing_duplicate = files_api.findExistingDuplicateByInfo;
            const original_warn_on_duplicate = config_api.getConfigItem('ytdl_warn_on_duplicate');
            const existing_file_uid = uuid();

            try {
                config_api.setConfigItem('ytdl_warn_on_duplicate', false);
                files_api.findExistingDuplicateByInfo = async () => ({uid: existing_file_uid});

                await downloader_api.createBulkDownloads(['https://example.com/clips/6'], 'video', null);
                const [queued_download] = await getQueue();
                await downloader_api.collectInfo(queued_download.uid);
                const updated_download = await db_api.getRecord('download_queue', {uid: queued_download.uid});

                assert.strictEqual(updated_download.finished, true);
                assert.strictEqual(updated_download.duplicate_skip_only, true);
                assert.deepStrictEqual(updated_download.file_uids, [existing_file_uid]);
            } finally {
                files_api.findExistingDuplicateByInfo = original_find_existing_duplicate;
                config_api.setConfigItem('ytdl_warn_on_duplicate', original_warn_on_duplicate);
            }
        });
    });

    it('Collect info keeps category custom output relative to the download folder', async function() {
        const original_get_video_info = downloader_api.getVideoInfoByURL;
        const custom_output = path.join('categorized', '%(title)s');
        const expected_output_template = `${path.join(config_api.getConfigItem('ytdl_video_folder_path'), custom_output)}.%(ext)s`;

        try {
            await db_api.removeAllRecords('categories');
            await db_api.insertRecordIntoTable('categories', {
                name: 'categorized',
                uid: uuid(),
                rules: [{
                    preceding_operator: null,
                    comparator: 'includes',
                    property: 'title',
                    value: fixture_single[0].title
                }],
                custom_output: custom_output
            });

            downloader_api.getVideoInfoByURL = async (requestedUrl, requested_args = []) => {
                const output_arg_index = requested_args.indexOf('-o');
                const output_template = output_arg_index >= 0 ? requested_args[output_arg_index + 1] : fixture_single[0]._filename;
                return [{
                    ...fixture_single[0],
                    _filename: output_template
                        .replace('%(title)s', fixture_single[0].title)
                        .replace('%(ext)s', 'mp4')
                }];
            };

            const returned_download = await downloader_api.createDownload(url, 'video', {ui_uid: uuid()});
            await downloader_api.collectInfo(returned_download['uid']);
            const updated_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});
            const output_arg_index = updated_download.args.indexOf('-o');

            assert(output_arg_index >= 0);
            assert.strictEqual(updated_download.args[output_arg_index + 1], expected_output_template);
        } finally {
            downloader_api.getVideoInfoByURL = original_get_video_info;
            await db_api.removeAllRecords('categories');
        }
    });

    it('Collect info filters duplicate playlist items down to remaining playlist indices', async function() {
        const original_get_video_info = downloader_api.getVideoInfoByURL;
        const original_find_existing_duplicate = files_api.findExistingDuplicateByInfo;
        const original_warn_on_duplicate = config_api.getConfigItem('ytdl_warn_on_duplicate');
        const fixture_playlist_with_indices = [
            {
                ...fixture_single[0],
                id: 'playlist-item-1',
                playlist_index: 1
            },
            {
                ...fixture_single[0],
                id: 'playlist-item-2',
                _filename: fixture_single[0]._filename.replace(/\.mp4$/i, '_playlist_2.mp4'),
                playlist_index: 2
            }
        ];

        try {
            config_api.setConfigItem('ytdl_warn_on_duplicate', true);
            downloader_api.getVideoInfoByURL = async () => fixture_playlist_with_indices;
            files_api.findExistingDuplicateByInfo = async (info_obj) => {
                return info_obj && info_obj.id === 'playlist-item-1' ? {uid: 'existing-playlist-item'} : null;
            };

            const returned_download = await downloader_api.createDownload(playlist_url, 'video', {ui_uid: uuid()});
            await downloader_api.collectInfo(returned_download['uid']);
            const updated_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});

            assert.strictEqual(updated_download.finished, false);
            assert.strictEqual(updated_download.duplicate_skip_only, false);
            assert.strictEqual(updated_download.duplicate_skip_count, 1);
            assert(Array.isArray(updated_download.playlist_item_progress));
            assert.strictEqual(updated_download.playlist_item_progress[0].status, 'duplicate');
            assert.strictEqual(updated_download.playlist_item_progress[0].existing_file_uid, 'existing-playlist-item');
            assert.strictEqual(updated_download.playlist_item_progress[1].progress_path_index, 0);
            assert(Array.isArray(updated_download.files_to_check_for_progress));
            assert.strictEqual(updated_download.files_to_check_for_progress.length, 1);
            assert(updated_download.args.includes('--playlist-items'));
            assert.strictEqual(updated_download.args[updated_download.args.indexOf('--playlist-items') + 1], '2');
        } finally {
            downloader_api.getVideoInfoByURL = original_get_video_info;
            files_api.findExistingDuplicateByInfo = original_find_existing_duplicate;
            config_api.setConfigItem('ytdl_warn_on_duplicate', original_warn_on_duplicate);
        }
    });

    it('Tag file', async function() {
        // Generated somewhere disposable rather than over the tracked fixture: ffmpeg's
        // output is not byte-stable, so regenerating it in place left the repository
        // dirty after every test run.
        const audio_path = path.join(os.tmpdir(), `ytdl-sample-${uuid()}.mp3`);
        const success = await generateEmptyAudioFile(audio_path);
        const sample_json = fs.readJSONSync('./test/sample_mp3.info.json');
        const tags = {
            title: sample_json['title'],
            artist: sample_json['artist'] ? sample_json['artist'] : sample_json['uploader'],
            TRCK: '27'
        }
        NodeID3.write(tags, audio_path);
        const written_tags = NodeID3.read(audio_path);
        await fs.remove(audio_path);
        assert(success && written_tags['raw']['TRCK'] === '27');
    });

    it('Queue file', async function() {
        this.timeout(300000); 
        const returned_download = await downloader_api.createDownload(url, 'video', options, null, null, null, null, true);
        assert(returned_download);
    });

    it('Build playlist chunk ranges', function() {
        const ranges = downloader_api.buildPlaylistChunkRanges(205, 100, 20);
        assert.deepStrictEqual(ranges.map(range => range.label), ['1-100', '101-200', '201-205']);

        const capped_ranges = downloader_api.buildPlaylistChunkRanges(5000, 100, 20);
        assert.strictEqual(capped_ranges.length, 20);
        assert.strictEqual(capped_ranges[0].label, '1-250');
        assert.strictEqual(capped_ranges[19].label, '4751-5000');
    });

    it('Auto-chunks large playlist requests into multiple downloads', async function() {
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        let runYoutubeDL_calls = 0;
        youtubedl_api.runYoutubeDL = async () => {
            runYoutubeDL_calls += 1;
            return {
                callback: Promise.resolve({
                    parsed_output: [{
                        title: 'Fixture Playlist',
                        entries: Array.from({length: 205}, (_, i) => ({id: `id-${i}`}))
                    }],
                    err: null
                })
            };
        };

        try {
            const created_downloads = await downloader_api.createDownloads(playlist_url, 'video', {...options, ui_uid: uuid()});
            assert.strictEqual(runYoutubeDL_calls, 1);
            assert.strictEqual(created_downloads.length, 3);

            const queue_downloads = await db_api.getRecords('download_queue');
            queue_downloads.sort((a, b) => a.timestamp_start - b.timestamp_start);

            const ranges = queue_downloads.map(download => {
                const split_args = (download.options.additionalArgs || '').split(',,');
                const playlist_items_index = split_args.indexOf('--playlist-items');
                return playlist_items_index === -1 ? null : split_args[playlist_items_index + 1];
            });
            assert.deepStrictEqual(ranges, ['1-100', '101-200', '201-205']);
            assert(queue_downloads[0].title.includes('Fixture Playlist'));
            assert(queue_downloads[0].title.includes('Chunk 1/3'));
            assert(queue_downloads[1].title.includes('Chunk 2/3'));
            assert(queue_downloads[2].title.includes('Chunk 3/3'));
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
        }
    });

    it('Does not auto-chunk channel search requests without the dedicated playlist flag', async function() {
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        let runYoutubeDL_called = false;
        youtubedl_api.runYoutubeDL = async () => {
            runYoutubeDL_called = true;
            return {
                callback: Promise.resolve({
                    parsed_output: [{
                        title: 'SimonizeShow - Search - TBC',
                        entries: Array.from({length: 205}, (_, i) => ({id: `id-${i}`}))
                    }],
                    err: null
                })
            };
        };

        try {
            const created_downloads = await downloader_api.createDownloads(channel_search_url, 'video', {...options, ui_uid: uuid()});
            assert.strictEqual(created_downloads.length, 1);
            assert.strictEqual(runYoutubeDL_called, false);
            assert.strictEqual(created_downloads[0].options.playlistExclusive, undefined);
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
        }
    });

    it('Auto-chunks channel search playlist requests when explicitly enabled', async function() {
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        let runYoutubeDL_calls = 0;
        youtubedl_api.runYoutubeDL = async () => {
            runYoutubeDL_calls += 1;
            return {
                callback: Promise.resolve({
                    parsed_output: [{
                        title: 'SimonizeShow - Search - TBC',
                        entries: Array.from({length: 205}, (_, i) => ({id: `id-${i}`}))
                    }],
                    err: null
                })
            };
        };

        try {
            const created_downloads = await downloader_api.createDownloads(channel_search_url, 'video', {
                ...options,
                ui_uid: uuid(),
                channelSearchPlaylist: true
            });
            assert.strictEqual(runYoutubeDL_calls, 1);
            assert.strictEqual(created_downloads.length, 3);

            const queue_downloads = await db_api.getRecords('download_queue');
            queue_downloads.sort((a, b) => a.timestamp_start - b.timestamp_start);

            assert.strictEqual(queue_downloads[0].options.channelSearchPlaylist, true);
            assert.strictEqual(queue_downloads[0].options.playlistExclusive, true);
            assert.strictEqual(queue_downloads[0].options.playlistChunkTitle, 'SimonizeShow: TBC');
            assert(queue_downloads[0].title.includes('SimonizeShow: TBC'));
            assert(queue_downloads[0].title.includes('Chunk 1/3'));
            assert(queue_downloads[1].title.includes('Chunk 2/3'));
            assert(queue_downloads[2].title.includes('Chunk 3/3'));
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
        }
    });

    it('Auto-chunks YouTube channel requests', async function() {
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        let runYoutubeDL_calls = 0;
        youtubedl_api.runYoutubeDL = async () => {
            runYoutubeDL_calls += 1;
            return {
                callback: Promise.resolve({
                    parsed_output: [{
                        title: 'SimonizeShow - Videos',
                        entries: Array.from({length: 205}, (_, i) => ({id: `id-${i}`}))
                    }],
                    err: null
                })
            };
        };

        try {
            const created_downloads = await downloader_api.createDownloads(channel_url, 'video', {
                ...options,
                ui_uid: uuid()
            });
            assert.strictEqual(runYoutubeDL_calls, 1);
            assert.strictEqual(created_downloads.length, 3);

            const queue_downloads = await db_api.getRecords('download_queue');
            queue_downloads.sort((a, b) => a.timestamp_start - b.timestamp_start);

            assert.strictEqual(queue_downloads[0].options.playlistExclusive, true);
            assert.strictEqual(queue_downloads[0].url, channel_url);
            assert(queue_downloads[0].title.includes('SimonizeShow - Videos'));
            assert(queue_downloads[0].title.includes('Chunk 1/3'));
            assert(queue_downloads[1].title.includes('Chunk 2/3'));
            assert(queue_downloads[2].title.includes('Chunk 3/3'));
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
        }
    });

    it('Skips auto-chunking when playlist range args are already provided', async function() {
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        let runYoutubeDL_called = false;
        youtubedl_api.runYoutubeDL = async () => {
            runYoutubeDL_called = true;
            return {
                callback: Promise.resolve({
                    parsed_output: [{
                        title: 'Fixture Playlist',
                        entries: Array.from({length: 205}, (_, i) => ({id: `id-${i}`}))
                    }],
                    err: null
                })
            };
        };

        try {
            const created_downloads = await downloader_api.createDownloads(playlist_url, 'video', {
                ...options,
                ui_uid: uuid(),
                additionalArgs: '--playlist-items,,1-25'
            });
            assert.strictEqual(created_downloads.length, 1);
            assert.strictEqual(runYoutubeDL_called, false);
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
        }
    });

    it('Collect info renames channel search playlist titles when the dedicated mode is enabled', async function() {
        const original_get_video_info = downloader_api.getVideoInfoByURL;
        downloader_api.getVideoInfoByURL = async () => {
            return fixture_playlist.map(info_obj => ({
                ...info_obj,
                playlist: 'SimonizeShow - Search - TBC',
                playlist_title: 'SimonizeShow - Search - TBC',
                playlist_channel: 'SimonizeShow',
                playlist_uploader: 'SimonizeShow'
            }));
        };

        try {
            const returned_download = await downloader_api.createDownload(channel_search_url, 'video', {
                ...options,
                channelSearchPlaylist: true
            });
            await downloader_api.collectInfo(returned_download['uid']);
            const updated_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});
            assert.strictEqual(updated_download.title, 'SimonizeShow: TBC');
        } finally {
            downloader_api.getVideoInfoByURL = original_get_video_info;
        }
    });

    it('Auto-chunking does not undercount playlists with unavailable entries', async function() {
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        youtubedl_api.runYoutubeDL = async () => {
            return {
                callback: Promise.resolve({
                    parsed_output: [{
                        title: 'Fixture Playlist',
                        playlist_count: 200,
                        entries: Array.from({length: 200}, (_, i) => (i % 10 === 0 ? null : {id: `id-${i}`}))
                    }],
                    err: null
                })
            };
        };

        try {
            const created_downloads = await downloader_api.createDownloads(playlist_url, 'video', {...options, ui_uid: uuid()});
            assert.strictEqual(created_downloads.length, 2);

            const queue_downloads = await db_api.getRecords('download_queue');
            queue_downloads.sort((a, b) => a.timestamp_start - b.timestamp_start);

            const ranges = queue_downloads.map(download => {
                const split_args = (download.options.additionalArgs || '').split(',,');
                const playlist_items_index = split_args.indexOf('--playlist-items');
                return playlist_items_index === -1 ? null : split_args[playlist_items_index + 1];
            });
            assert.deepStrictEqual(ranges, ['1-100', '101-200']);
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
        }
    });

    it('Auto-chunks small exclusive playlists to fill concurrency cap workers', async function() {
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        const original_max_concurrent_downloads = config_api.getConfigItem('ytdl_max_concurrent_downloads');
        const original_playlist_chunk_size = config_api.getConfigItem('ytdl_playlist_chunk_size');

        youtubedl_api.runYoutubeDL = async () => {
            return {
                callback: Promise.resolve({
                    parsed_output: [{
                        title: 'Fixture Playlist',
                        entries: Array.from({length: 10}, (_, i) => ({id: `id-${i}`}))
                    }],
                    err: null
                })
            };
        };

        try {
            config_api.setConfigItem('ytdl_max_concurrent_downloads', -1);
            config_api.setConfigItem('ytdl_playlist_chunk_size', 20);

            const created_downloads = await downloader_api.createDownloads(playlist_url, 'video', {...options, ui_uid: uuid()});
            assert.strictEqual(created_downloads.length, 5);

            const queue_downloads = await db_api.getRecords('download_queue');
            queue_downloads.sort((a, b) => a.timestamp_start - b.timestamp_start);

            const ranges = queue_downloads.map(download => {
                const split_args = (download.options.additionalArgs || '').split(',,');
                const playlist_items_index = split_args.indexOf('--playlist-items');
                return playlist_items_index === -1 ? null : split_args[playlist_items_index + 1];
            });
            assert.deepStrictEqual(ranges, ['1-2', '3-4', '5-6', '7-8', '9-10']);
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
            config_api.setConfigItem('ytdl_max_concurrent_downloads', original_max_concurrent_downloads);
            config_api.setConfigItem('ytdl_playlist_chunk_size', original_playlist_chunk_size);
        }
    });

    it('Respect max concurrent downloads sentinel -1', function() {
        assert.strictEqual(downloader_api.hasReachedConcurrentDownloadLimit(-1, 0), false);
        assert.strictEqual(downloader_api.hasReachedConcurrentDownloadLimit('-1', 5), false);
        assert.strictEqual(downloader_api.hasReachedConcurrentDownloadLimit(0, 0), true);
        assert.strictEqual(downloader_api.hasReachedConcurrentDownloadLimit(1, 0), false);
        assert.strictEqual(downloader_api.hasReachedConcurrentDownloadLimit(1, 1), true);
    });

    it('Playlist/chunk downloads honor lower explicit global cap and block other queue starts', async function() {
        const original_max_concurrent_downloads = config_api.getConfigItem('ytdl_max_concurrent_downloads');
        const original_collect_info = downloader_api.collectInfo;
        const original_download_queued_file = downloader_api.downloadQueuedFile;

        const started_download_uids = [];
        downloader_api.collectInfo = async (download_uid) => {
            started_download_uids.push(download_uid);
            await db_api.updateRecord('download_queue', {uid: download_uid}, {step_index: 1, finished_step: false, running: true});
        };
        downloader_api.downloadQueuedFile = async (download_uid) => {
            started_download_uids.push(download_uid);
            await db_api.updateRecord('download_queue', {uid: download_uid}, {step_index: 2, finished_step: false, running: true});
        };

        try {
            config_api.setConfigItem('ytdl_max_concurrent_downloads', 1);

            const normal_running_download = await downloader_api.createDownload(`${url}&normal_running=1`, 'video', {ui_uid: uuid()});
            const normal_waiting_download = await downloader_api.createDownload(`${url}&normal_waiting=1`, 'video', {ui_uid: uuid()});
            const playlist_chunk_download_1 = await downloader_api.createDownload(playlist_url, 'video', {
                ui_uid: uuid(),
                playlistExclusive: true,
                playlistBatchId: 'playlist-batch-test',
                playlistChunkRange: '1-10'
            });
            const playlist_chunk_download_2 = await downloader_api.createDownload(playlist_url, 'video', {
                ui_uid: uuid(),
                playlistExclusive: true,
                playlistBatchId: 'playlist-batch-test',
                playlistChunkRange: '11-20'
            });

            await db_api.updateRecord('download_queue', {uid: normal_running_download['uid']}, {step_index: 1, finished_step: false, running: true});

            // Exclusive playlist work should wait while another download is running.
            await downloader_api.checkDownloads();
            assert.deepStrictEqual(started_download_uids, []);

            // With explicit max=1, only one chunk should start at a time.
            await db_api.updateRecord('download_queue', {uid: normal_running_download['uid']}, {finished: true, running: false, finished_step: true, step_index: 3});
            await downloader_api.checkDownloads();
            assert.deepStrictEqual(started_download_uids, [playlist_chunk_download_1['uid']]);

            // Completing chunk #1 should schedule chunk #2 before normal queue items.
            await db_api.updateRecord('download_queue', {uid: playlist_chunk_download_1['uid']}, {finished: true, running: false, finished_step: true, step_index: 3});
            await downloader_api.checkDownloads();
            assert.deepStrictEqual(started_download_uids, [playlist_chunk_download_1['uid'], playlist_chunk_download_2['uid']]);

            // Only after all chunks finish should regular downloads resume.
            await db_api.updateRecord('download_queue', {uid: playlist_chunk_download_2['uid']}, {finished: true, running: false, finished_step: true, step_index: 3});
            await downloader_api.checkDownloads();
            assert.deepStrictEqual(started_download_uids, [playlist_chunk_download_1['uid'], playlist_chunk_download_2['uid'], normal_waiting_download['uid']]);
        } finally {
            downloader_api.collectInfo = original_collect_info;
            downloader_api.downloadQueuedFile = original_download_queued_file;
            config_api.setConfigItem('ytdl_max_concurrent_downloads', original_max_concurrent_downloads);
        }
    });

    it('Exclusive playlist mode starts up to 5 chunks when global cap is unbounded', async function() {
        const original_max_concurrent_downloads = config_api.getConfigItem('ytdl_max_concurrent_downloads');
        const original_collect_info = downloader_api.collectInfo;
        const original_download_queued_file = downloader_api.downloadQueuedFile;

        const started_download_uids = [];
        downloader_api.collectInfo = async (download_uid) => {
            started_download_uids.push(download_uid);
            await db_api.updateRecord('download_queue', {uid: download_uid}, {step_index: 1, finished_step: false, running: true});
        };
        downloader_api.downloadQueuedFile = async (download_uid) => {
            started_download_uids.push(download_uid);
            await db_api.updateRecord('download_queue', {uid: download_uid}, {step_index: 2, finished_step: false, running: true});
        };

        try {
            config_api.setConfigItem('ytdl_max_concurrent_downloads', -1);
            const playlist_batch_id = `playlist-batch-cap-${uuid()}`;

            const normal_running_download = await downloader_api.createDownload(`${url}&cap_normal_running=1`, 'video', {ui_uid: uuid()});
            const normal_waiting_download = await downloader_api.createDownload(`${url}&cap_normal_waiting=1`, 'video', {ui_uid: uuid()});
            await db_api.updateRecord('download_queue', {uid: normal_running_download['uid']}, {step_index: 1, finished_step: false, running: true});

            const chunk_downloads = [];
            for (let i = 0; i < 6; i++) {
                const chunk_download = await downloader_api.createDownload(playlist_url, 'video', {
                    ui_uid: uuid(),
                    playlistExclusive: true,
                    playlistBatchId: playlist_batch_id,
                    playlistChunkRange: `${i * 10 + 1}-${(i + 1) * 10}`
                });
                chunk_downloads.push(chunk_download);
            }

            // Wait while non-playlist download is running.
            await downloader_api.checkDownloads();
            assert.deepStrictEqual(started_download_uids, []);

            // Start up to the playlist cap (5) when global cap is unbounded (-1).
            await db_api.updateRecord('download_queue', {uid: normal_running_download['uid']}, {finished: true, running: false, finished_step: true, step_index: 3});
            await downloader_api.checkDownloads();
            assert.deepStrictEqual(started_download_uids, chunk_downloads.slice(0, 5).map(download => download.uid));
            assert(!started_download_uids.includes(chunk_downloads[5].uid));
            assert(!started_download_uids.includes(normal_waiting_download.uid));

            // Free one slot; 6th chunk should start before normal queue items.
            await db_api.updateRecord('download_queue', {uid: chunk_downloads[0].uid}, {finished: true, running: false, finished_step: true, step_index: 3});
            await downloader_api.checkDownloads();
            assert(started_download_uids.includes(chunk_downloads[5].uid));
            assert(!started_download_uids.includes(normal_waiting_download.uid));

            // Once all chunks are finished, regular queue can resume.
            for (const chunk_download of chunk_downloads) {
                await db_api.updateRecord('download_queue', {uid: chunk_download.uid}, {finished: true, running: false, finished_step: true, step_index: 3});
            }
            await downloader_api.checkDownloads();
            assert(started_download_uids.includes(normal_waiting_download.uid));
        } finally {
            downloader_api.collectInfo = original_collect_info;
            downloader_api.downloadQueuedFile = original_download_queued_file;
            config_api.setConfigItem('ytdl_max_concurrent_downloads', original_max_concurrent_downloads);
        }
    });

    it('Exclusive playlist cap helper uses lower explicit limits and clamps at 5 otherwise', function() {
        const original_max_concurrent_downloads = config_api.getConfigItem('ytdl_max_concurrent_downloads');
        try {
            config_api.setConfigItem('ytdl_max_concurrent_downloads', 3);
            assert.strictEqual(downloader_api.getExclusivePlaylistConcurrencyLimit(), 3);
            assert.strictEqual(downloader_api.getEffectivePlaylistChunkSize(10, 20, true), 4);

            config_api.setConfigItem('ytdl_max_concurrent_downloads', 5);
            assert.strictEqual(downloader_api.getExclusivePlaylistConcurrencyLimit(), 5);
            assert.strictEqual(downloader_api.getEffectivePlaylistChunkSize(10, 20, true), 2);

            config_api.setConfigItem('ytdl_max_concurrent_downloads', 99);
            assert.strictEqual(downloader_api.getExclusivePlaylistConcurrencyLimit(), 5);
            assert.strictEqual(downloader_api.getEffectivePlaylistChunkSize(10, 20, true), 2);

            config_api.setConfigItem('ytdl_max_concurrent_downloads', -1);
            assert.strictEqual(downloader_api.getExclusivePlaylistConcurrencyLimit(), 5);
            assert.strictEqual(downloader_api.getEffectivePlaylistChunkSize(10, 20, true), 2);

            config_api.setConfigItem('ytdl_max_concurrent_downloads', 0);
            assert.strictEqual(downloader_api.getExclusivePlaylistConcurrencyLimit(), 0);
            assert.strictEqual(downloader_api.getEffectivePlaylistChunkSize(10, 20, true), 20);

            config_api.setConfigItem('ytdl_max_concurrent_downloads', 1);
            assert.strictEqual(downloader_api.getEffectivePlaylistChunkSize(10, 20, true), 10);

            config_api.setConfigItem('ytdl_max_concurrent_downloads', -1);
            assert.strictEqual(downloader_api.getEffectivePlaylistChunkSize(10, 1, true), 1);
            assert.strictEqual(downloader_api.getEffectivePlaylistChunkSize(10, 20, false), 20);
        } finally {
            config_api.setConfigItem('ytdl_max_concurrent_downloads', original_max_concurrent_downloads);
        }
    });

    it('Capped queue groups limit subscription-style bursts when the global cap is unbounded', async function() {
        const original_max_concurrent_downloads = config_api.getConfigItem('ytdl_max_concurrent_downloads');
        const original_collect_info = downloader_api.collectInfo;

        const started_download_uids = [];
        downloader_api.collectInfo = async (download_uid) => {
            started_download_uids.push(download_uid);
            await db_api.updateRecord('download_queue', {uid: download_uid}, {step_index: 1, finished_step: false, running: true});
        };

        try {
            config_api.setConfigItem('ytdl_max_concurrent_downloads', -1);

            const grouped_downloads = [];
            for (let i = 0; i < 6; i++) {
                grouped_downloads.push(await downloader_api.createDownload(`${url}&subscription_group=${i}`, 'video', {
                    ui_uid: uuid(),
                    concurrentQueueGroupKey: 'subscription-downloads',
                    concurrentQueueGroupLimit: 5
                }));
            }

            await downloader_api.checkDownloads();
            assert.deepStrictEqual(started_download_uids, grouped_downloads.slice(0, 5).map(download => download.uid));
            assert(!started_download_uids.includes(grouped_downloads[5].uid));

            await db_api.updateRecord('download_queue', {uid: grouped_downloads[0].uid}, {
                finished: true,
                running: false,
                finished_step: true,
                step_index: 3
            });

            await downloader_api.checkDownloads();
            assert(started_download_uids.includes(grouped_downloads[5].uid));
        } finally {
            downloader_api.collectInfo = original_collect_info;
            config_api.setConfigItem('ytdl_max_concurrent_downloads', original_max_concurrent_downloads);
        }
    });

    it('Minimum sleep between downloads throttles queued step starts', async function() {
        const original_max_concurrent_downloads = config_api.getConfigItem('ytdl_max_concurrent_downloads');
        const original_min_sleep_between_downloads = config_api.getConfigItem('ytdl_min_sleep_between_downloads');
        const original_collect_info = downloader_api.collectInfo;
        const original_download_queued_file = downloader_api.downloadQueuedFile;
        const original_date_now = Date.now;

        let now = 100000;
        const started_steps = [];

        downloader_api.collectInfo = async (download_uid) => {
            started_steps.push(`info:${download_uid}`);
            await db_api.updateRecord('download_queue', {uid: download_uid}, {
                step_index: 1,
                finished_step: true,
                running: false
            });
        };
        downloader_api.downloadQueuedFile = async (download_uid) => {
            started_steps.push(`download:${download_uid}`);
            await db_api.updateRecord('download_queue', {uid: download_uid}, {
                step_index: 2,
                finished_step: false,
                running: true
            });
        };
        Date.now = () => now;

        try {
            config_api.setConfigItem('ytdl_max_concurrent_downloads', -1);
            config_api.setConfigItem('ytdl_min_sleep_between_downloads', 5);
            downloader_api.resetDownloadQueueStartThrottle();

            const first_download = await downloader_api.createDownload(`${url}&sleep_queue=1`, 'video', {ui_uid: uuid()});
            await downloader_api.createDownload(`${url}&sleep_queue=2`, 'video', {ui_uid: uuid()});

            await downloader_api.checkDownloads();
            await utils.wait(10);
            assert.deepStrictEqual(started_steps, [`info:${first_download.uid}`]);

            now += 4999;
            await downloader_api.checkDownloads();
            assert.deepStrictEqual(started_steps, [`info:${first_download.uid}`]);

            now += 1;
            await downloader_api.checkDownloads();
            assert.deepStrictEqual(started_steps, [`info:${first_download.uid}`, `download:${first_download.uid}`]);
        } finally {
            Date.now = original_date_now;
            downloader_api.collectInfo = original_collect_info;
            downloader_api.downloadQueuedFile = original_download_queued_file;
            downloader_api.resetDownloadQueueStartThrottle();
            config_api.setConfigItem('ytdl_max_concurrent_downloads', original_max_concurrent_downloads);
            config_api.setConfigItem('ytdl_min_sleep_between_downloads', original_min_sleep_between_downloads);
        }
    });

    it('Uses faster progress polling for smaller single-file downloads', function() {
        assert.strictEqual(downloader_api.getProgressCheckIntervalMs(null), 1000);

        assert.strictEqual(downloader_api.getProgressCheckIntervalMs({
            expected_file_size: 50 * 1024 * 1024
        }), 250);

        assert.strictEqual(downloader_api.getProgressCheckIntervalMs({
            expected_file_size: 100 * 1024 * 1024
        }), 250);

        assert.strictEqual(downloader_api.getProgressCheckIntervalMs({
            expected_file_size: 100 * 1024 * 1024 + 1
        }), 1000);

        assert.strictEqual(downloader_api.getProgressCheckIntervalMs({
            expected_file_size: 10 * 1024 * 1024,
            playlist_item_progress: [{index: 1}, {index: 2}]
        }), 1000);
    });

    it('Appends realtime progress arg for yt-dlp downloads', function() {
        const original_default_downloader = config_api.getConfigItem('ytdl_default_downloader');
        try {
            config_api.setConfigItem('ytdl_default_downloader', 'yt-dlp');
            assert.deepStrictEqual(
                downloader_api.appendRealtimeProgressArgs(['-f', 'bestvideo+bestaudio']),
                ['-f', 'bestvideo+bestaudio', '--newline']
            );
            assert.deepStrictEqual(
                downloader_api.appendRealtimeProgressArgs(['-f', 'bestvideo+bestaudio', '--newline']),
                ['-f', 'bestvideo+bestaudio', '--newline']
            );
            assert.deepStrictEqual(
                downloader_api.appendRealtimeProgressArgs(['--quiet']),
                ['--quiet']
            );
        } finally {
            config_api.setConfigItem('ytdl_default_downloader', original_default_downloader);
        }
    });

    it('Parses yt-dlp process output progress and playlist state lines', function() {
        assert.strictEqual(
            downloader_api.parseYoutubeDLProgressPercent('\u001b[0;32m[download] 45.3% of 10.00MiB at 2.00MiB/s ETA 00:03\u001b[0m'),
            45.3
        );
        assert.deepStrictEqual(
            downloader_api.parseYoutubeDLPlaylistProgressState('[download] Downloading item 2 of 5'),
            {current_item_index: 2, total_items: 5}
        );
    });

    it('Updates single-download percent from process output listeners', async function() {
        const test_download = await downloader_api.createDownload(url, 'video', {ui_uid: uuid()});
        await db_api.updateRecord('download_queue', {uid: test_download.uid}, {
            finished: false,
            running: true,
            step_index: 2,
            percent_complete: null
        });

        const fake_child_process = {
            stdout: new PassThrough(),
            stderr: new PassThrough()
        };
        const detach = downloader_api.attachDownloadProgressOutputListeners(test_download.uid, fake_child_process, test_download);
        try {
            fake_child_process.stderr.write('[download] 12.50% of 10.00MiB at 2.00MiB/s ETA 00:04\n');
            await utils.wait(100);

            const updated_download = await db_api.getRecord('download_queue', {uid: test_download.uid});
            assert(updated_download);
            assert.strictEqual(Number(updated_download.percent_complete).toFixed(2), '12.50');
        } finally {
            detach();
            fake_child_process.stdout.end();
            fake_child_process.stderr.end();
            await db_api.removeRecord('download_queue', {uid: test_download.uid});
        }
    });

    it('Updates playlist percent from process output listeners', async function() {
        const test_download = await downloader_api.createDownload(playlist_url, 'video', {ui_uid: uuid()});
        await db_api.updateRecord('download_queue', {uid: test_download.uid}, {
            finished: false,
            running: true,
            step_index: 2,
            percent_complete: null,
            playlist_item_progress: [
                {index: 1, title: 'Item 1', expected_file_size: 100, downloaded_size: 0, percent_complete: 0, status: 'pending', progress_path_index: 0},
                {index: 2, title: 'Item 2', expected_file_size: 100, downloaded_size: 0, percent_complete: 0, status: 'pending', progress_path_index: 1},
                {index: 3, title: 'Item 3', expected_file_size: 100, downloaded_size: 0, percent_complete: 0, status: 'pending', progress_path_index: 2}
            ]
        });

        const latest_download = await db_api.getRecord('download_queue', {uid: test_download.uid});
        const fake_child_process = {
            stdout: new PassThrough(),
            stderr: new PassThrough()
        };
        const detach = downloader_api.attachDownloadProgressOutputListeners(test_download.uid, fake_child_process, latest_download);
        try {
            fake_child_process.stderr.write('[download] Downloading item 2 of 3\n');
            fake_child_process.stderr.write('[download] 50.0% of 10.00MiB at 2.00MiB/s ETA 00:04\n');
            await utils.wait(150);

            const updated_download = await db_api.getRecord('download_queue', {uid: test_download.uid});
            assert(updated_download);
            // ((item 2 - 1) + 0.5) / 3 * 100 = 50.00
            assert.strictEqual(Number(updated_download.percent_complete).toFixed(2), '50.00');
            assert(Array.isArray(updated_download.playlist_item_progress));
            assert.strictEqual(updated_download.playlist_item_progress[0].percent_complete, 100);
            assert(updated_download.playlist_item_progress[1].percent_complete >= 50);
            assert.strictEqual(updated_download.playlist_item_progress[1].status, 'downloading');
        } finally {
            detach();
            fake_child_process.stdout.end();
            fake_child_process.stderr.end();
            await db_api.removeRecord('download_queue', {uid: test_download.uid});
        }
    });

    it('Merges completed chunk playlists into a single playlist container', async function() {
        const batch_id = `playlist-batch-merge-${uuid()}`;
        const playlist_name = `Batch Merge ${uuid().slice(0, 8)}`;
        const created_download_uids = [];
        const created_playlist_ids = [];
        const created_file_uids = [];

        try {
            const now = Date.now();
            const file_uids = [uuid(), uuid(), uuid(), uuid()];
            for (let i = 0; i < file_uids.length; i++) {
                const file_uid = file_uids[i];
                created_file_uids.push(file_uid);
                await db_api.insertRecordIntoTable('files', {
                    uid: file_uid,
                    id: `batch-merge-file-${i + 1}`,
                    title: `Batch Merge File ${i + 1}`,
                    thumbnailURL: `https://example.com/thumb-${i + 1}.jpg`,
                    isAudio: false,
                    duration: 60,
                    url: `https://example.com/video-${i + 1}`,
                    uploader: 'Batch Merge',
                    size: 1024,
                    path: `/tmp/batch-merge-${file_uid}.mp4`,
                    upload_date: '2026-03-10',
                    description: null,
                    view_count: 0,
                    registered: now + i
                });
            }

            const chunk_playlist_1 = await files_api.createPlaylist(`${playlist_name} [Chunk 1/2: 1-2]`, [file_uids[0], file_uids[1]]);
            const chunk_playlist_2 = await files_api.createPlaylist(`${playlist_name} [Chunk 2/2: 3-4]`, [file_uids[2], file_uids[3]]);
            created_playlist_ids.push(chunk_playlist_1.id, chunk_playlist_2.id);

            const chunk_download_1 = await downloader_api.createDownload(playlist_url, 'video', {
                ui_uid: uuid(),
                playlistExclusive: true,
                playlistBatchId: batch_id,
                playlistChunkRange: '1-2',
                playlistChunkIndex: 1,
                playlistChunkCount: 2,
                playlistChunkTitle: playlist_name
            });
            const chunk_download_2 = await downloader_api.createDownload(playlist_url, 'video', {
                ui_uid: uuid(),
                playlistExclusive: true,
                playlistBatchId: batch_id,
                playlistChunkRange: '3-4',
                playlistChunkIndex: 2,
                playlistChunkCount: 2,
                playlistChunkTitle: playlist_name
            });
            created_download_uids.push(chunk_download_1.uid, chunk_download_2.uid);

            await db_api.updateRecord('download_queue', {uid: chunk_download_1.uid}, {
                finished: true,
                finished_step: true,
                running: false,
                step_index: 3,
                file_uids: [file_uids[0], file_uids[1]],
                container: chunk_playlist_1
            });
            await db_api.updateRecord('download_queue', {uid: chunk_download_2.uid}, {
                finished: true,
                finished_step: true,
                running: false,
                step_index: 3,
                file_uids: [file_uids[2], file_uids[3]],
                container: chunk_playlist_2
            });

            const merged_container = await downloader_api.finalizePlaylistBatchContainer(chunk_download_2.uid);
            assert(merged_container);
            assert(merged_container.id);
            created_playlist_ids.push(merged_container.id);
            assert.strictEqual(merged_container.name, playlist_name);
            assert.deepStrictEqual(merged_container.uids, file_uids);

            const playlists = await db_api.getRecords('playlists');
            const playlist_ids = playlists.map(playlist => playlist.id);
            assert(playlist_ids.includes(merged_container.id));
            assert(!playlist_ids.includes(chunk_playlist_1.id));
            assert(!playlist_ids.includes(chunk_playlist_2.id));

            const updated_download_1 = await db_api.getRecord('download_queue', {uid: chunk_download_1.uid});
            const updated_download_2 = await db_api.getRecord('download_queue', {uid: chunk_download_2.uid});
            assert.strictEqual(updated_download_1.playlist_batch_finalized, true);
            assert.strictEqual(updated_download_2.playlist_batch_finalized, true);
            assert.strictEqual(updated_download_1.playlist_batch_container_id, merged_container.id);
            assert.strictEqual(updated_download_2.playlist_batch_container_id, merged_container.id);
            assert(updated_download_1.container && updated_download_1.container.id === merged_container.id);
            assert(updated_download_2.container && updated_download_2.container.id === merged_container.id);
        } finally {
            for (const download_uid of created_download_uids) {
                await db_api.removeRecord('download_queue', {uid: download_uid});
            }
            for (const playlist_id of created_playlist_ids) {
                await db_api.removeRecord('playlists', {id: playlist_id});
            }
            for (const file_uid of created_file_uids) {
                await db_api.removeRecord('files', {uid: file_uid});
            }
        }
    });

    describe('A chunk of a batch started again after it failed', function() {
        const created = {downloads: [], playlists: [], files: []};

        async function addFiles(count) {
            const uids = [];
            for (let i = 0; i < count; i++) {
                const uid = uuid();
                uids.push(uid);
                created.files.push(uid);
                await db_api.insertRecordIntoTable('files', {uid, id: `retried-chunk-${uid}`, title: `Retried Chunk File ${uid.slice(0, 4)}`,
                    isAudio: false, duration: 60, url: `https://example.com/${uid}`, path: `/tmp/retried-chunk-${uid}.mp4`, registered: Date.now()});
            }
            return uids;
        }

        async function chunk(batch_id, index, finished_with = null) {
            const download = await downloader_api.createDownload('https://example.com/playlist?list=retry', 'video', {
                ui_uid: uuid(), playlistExclusive: true, playlistBatchId: batch_id, playlistChunkRange: `${index * 2 - 1}-${index * 2}`,
                playlistChunkIndex: index, playlistChunkCount: 3, playlistChunkTitle: 'Retried batch'
            });
            created.downloads.push(download.uid);
            const update = finished_with
                ? {finished: true, finished_step: true, running: false, step_index: 3, file_uids: finished_with}
                : {finished: true, finished_step: true, running: false, error: 'HTTP Error 403: Forbidden'};
            await db_api.updateRecord('download_queue', {uid: download.uid}, update);
            return download;
        }

        // As Restart does: the failed chunk's record goes, and a new download with its options takes its place.
        async function restart(failed, batch_id, index, finished_with) {
            await db_api.removeRecord('download_queue', {uid: failed.uid});
            return await chunk(batch_id, index, finished_with);
        }

        afterEach(async function() {
            for (const uid of created.downloads.splice(0)) await db_api.removeRecord('download_queue', {uid});
            for (const id of created.playlists.splice(0)) await db_api.removeRecord('playlists', {id});
            for (const uid of created.files.splice(0)) await db_api.removeRecord('files', {uid});
        });

        it('joins the batch playlist where its chunk belongs', async function() {
            const batch_id = `playlist-batch-retry-${uuid()}`;
            const [a, b, c, d, e, f] = await addFiles(6);
            await chunk(batch_id, 1, [a, b]);
            const failed = await chunk(batch_id, 2);
            const last = await chunk(batch_id, 3, [e, f]);

            const playlist = await downloader_api.finalizePlaylistBatchContainer(last.uid);
            created.playlists.push(playlist.id);
            assert.deepStrictEqual(playlist.uids, [a, b, e, f]);

            const retried = await restart(failed, batch_id, 2, [c, d]);
            const after = await downloader_api.finalizePlaylistBatchContainer(retried.uid);

            assert.strictEqual(after.id, playlist.id);
            assert.deepStrictEqual((await db_api.getRecord('playlists', {id: playlist.id})).uids, [a, b, c, d, e, f]);
            assert.strictEqual((await db_api.getRecord('download_queue', {uid: retried.uid})).container.id, playlist.id);
            assert.strictEqual((await db_api.getRecords('playlists', {name: 'Retried batch'})).length, 1);
        });

        it('leaves the batch playlist as it was when it cannot be added to', async function() {
            const batch_id = `playlist-batch-retry-${uuid()}`;
            const [a, b, c, d, e, f] = await addFiles(6);
            await chunk(batch_id, 1, [a, b]);
            const failed = await chunk(batch_id, 2);
            const last = await chunk(batch_id, 3, [e, f]);
            const playlist = await downloader_api.finalizePlaylistBatchContainer(last.uid);
            created.playlists.push(playlist.id);
            const retried = await restart(failed, batch_id, 2, [c, d]);

            const original_update_playlist = files_api.updatePlaylist;
            files_api.updatePlaylist = async () => false;
            let after;
            try {
                after = await downloader_api.finalizePlaylistBatchContainer(retried.uid);
            } finally {
                files_api.updatePlaylist = original_update_playlist;
            }

            assert.strictEqual(after.id, playlist.id);
            assert.deepStrictEqual((await db_api.getRecord('playlists', {id: playlist.id})).uids, [a, b, e, f]);
        });

        it('goes at the end of a playlist reordered by hand, and leaves out nothing taken out on purpose', async function() {
            const batch_id = `playlist-batch-retry-${uuid()}`;
            const [a, b, c, d, e, f] = await addFiles(6);
            await chunk(batch_id, 1, [a, b]);
            const failed = await chunk(batch_id, 2);
            const last = await chunk(batch_id, 3, [e, f]);
            const playlist = await downloader_api.finalizePlaylistBatchContainer(last.uid);
            created.playlists.push(playlist.id);

            // Reordered, and b taken out.
            await db_api.updateRecord('playlists', {id: playlist.id}, {uids: [f, e, a]});
            const retried = await restart(failed, batch_id, 2, [c, d]);
            await downloader_api.finalizePlaylistBatchContainer(retried.uid);

            assert.deepStrictEqual((await db_api.getRecord('playlists', {id: playlist.id})).uids, [f, e, a, c, d]);
        });
    });

    it('Concurrent batch finalization only creates one merged playlist container', async function() {
        const batch_id = `playlist-batch-concurrent-merge-${uuid()}`;
        const playlist_name = `Concurrent Batch Merge ${uuid().slice(0, 8)}`;
        const created_download_uids = [];
        const created_file_uids = [];
        const original_create_playlist = files_api.createPlaylist;
        let create_playlist_calls = 0;

        files_api.createPlaylist = async (...args) => {
            create_playlist_calls += 1;
            return await original_create_playlist(...args);
        };

        try {
            const now = Date.now();
            const file_uids = [uuid(), uuid(), uuid(), uuid()];
            for (let i = 0; i < file_uids.length; i++) {
                const file_uid = file_uids[i];
                created_file_uids.push(file_uid);
                await db_api.insertRecordIntoTable('files', {
                    uid: file_uid,
                    id: `batch-concurrent-merge-file-${i + 1}`,
                    title: `Batch Concurrent Merge File ${i + 1}`,
                    thumbnailURL: `https://example.com/concurrent-thumb-${i + 1}.jpg`,
                    isAudio: false,
                    duration: 60,
                    url: `https://example.com/concurrent-video-${i + 1}`,
                    uploader: 'Batch Concurrent Merge',
                    size: 1024,
                    path: `/tmp/batch-concurrent-merge-${file_uid}.mp4`,
                    upload_date: '2026-03-10',
                    description: null,
                    view_count: 0,
                    registered: now + i
                });
            }

            const chunk_download_1 = await downloader_api.createDownload(playlist_url, 'video', {
                ui_uid: uuid(),
                playlistExclusive: true,
                playlistBatchId: batch_id,
                playlistChunkRange: '1-2',
                playlistChunkIndex: 1,
                playlistChunkCount: 2,
                playlistChunkTitle: playlist_name
            });
            const chunk_download_2 = await downloader_api.createDownload(playlist_url, 'video', {
                ui_uid: uuid(),
                playlistExclusive: true,
                playlistBatchId: batch_id,
                playlistChunkRange: '3-4',
                playlistChunkIndex: 2,
                playlistChunkCount: 2,
                playlistChunkTitle: playlist_name
            });
            created_download_uids.push(chunk_download_1.uid, chunk_download_2.uid);

            await db_api.updateRecord('download_queue', {uid: chunk_download_1.uid}, {
                finished: true,
                finished_step: true,
                running: false,
                step_index: 3,
                file_uids: [file_uids[0], file_uids[1]],
                container: null
            });
            await db_api.updateRecord('download_queue', {uid: chunk_download_2.uid}, {
                finished: true,
                finished_step: true,
                running: false,
                step_index: 3,
                file_uids: [file_uids[2], file_uids[3]],
                container: null
            });

            const [merged_container_1, merged_container_2] = await Promise.all([
                downloader_api.finalizePlaylistBatchContainer(chunk_download_1.uid),
                downloader_api.finalizePlaylistBatchContainer(chunk_download_2.uid)
            ]);

            assert(merged_container_1);
            assert(merged_container_2);
            assert.strictEqual(merged_container_1.id, merged_container_2.id);
            assert.strictEqual(create_playlist_calls, 1);

            const matching_playlists = await db_api.getRecords('playlists', {name: playlist_name});
            assert.strictEqual(matching_playlists.length, 1);
            assert.deepStrictEqual(matching_playlists[0].uids, file_uids);
        } finally {
            files_api.createPlaylist = original_create_playlist;
            for (const download_uid of created_download_uids) {
                await db_api.removeRecord('download_queue', {uid: download_uid});
            }
            const playlists_to_remove = await db_api.getRecords('playlists', {name: playlist_name});
            for (const playlist of playlists_to_remove) {
                await db_api.removeRecord('playlists', {id: playlist.id});
            }
            for (const file_uid of created_file_uids) {
                await db_api.removeRecord('files', {uid: file_uid});
            }
        }
    });

    it('Pause file', async function() {
        const returned_download = await downloader_api.createDownload(url, 'video', options);
        await downloader_api.pauseDownload(returned_download['uid']);
        const updated_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});
        assert(updated_download['paused'] && !updated_download['running']);
    });

    it('Pausing an active queue step makes it resumable from the previous step', async function() {
        const returned_download = await downloader_api.createDownload(`${url}&pause_mid_step=1`, 'video', options);
        await db_api.updateRecord('download_queue', {uid: returned_download['uid']}, {
            step_index: 2,
            finished_step: false,
            running: true
        });

        await downloader_api.pauseDownload(returned_download['uid']);

        const updated_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});
        assert.strictEqual(updated_download['paused'], true);
        assert.strictEqual(updated_download['running'], false);
        assert.strictEqual(updated_download['finished_step'], true);
        assert.strictEqual(updated_download['step_index'], 1);
    });

    it('Resume repairs legacy paused downloads interrupted mid-step', async function() {
        const returned_download = await downloader_api.createDownload(`${url}&legacy_paused_mid_step=1`, 'video', options);
        await db_api.updateRecord('download_queue', {uid: returned_download['uid']}, {
            paused: true,
            step_index: 2,
            finished_step: false,
            running: false
        });

        await downloader_api.resumeDownload(returned_download['uid']);

        const updated_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});
        assert.strictEqual(updated_download['paused'], false);
        assert.strictEqual(updated_download['running'], false);
        assert.strictEqual(updated_download['finished_step'], true);
        assert.strictEqual(updated_download['step_index'], 1);
    });

    it('Resume refuses a download that was cancelled while paused', async function() {
        const returned_download = await downloader_api.createDownload(`${url}&cancelled_while_paused=1`, 'video', options);
        await downloader_api.pauseDownload(returned_download['uid']);
        await downloader_api.cancelDownload(returned_download['uid']);

        assert.strictEqual(await downloader_api.resumeDownload(returned_download['uid']), false);

        const updated_download = await db_api.getRecord('download_queue', {uid: returned_download['uid']});
        assert.strictEqual(updated_download['cancelled'], true);
        assert.strictEqual(updated_download['paused'], true);
    });

    it('Generate args', async function() {
        const args = await downloader_api.generateArgs(url, 'video', options);
        assert(args.length > 0);
    });

    it('Generate args includes SponsorBlock removal when enabled', async function() {
        const original_use_sponsorblock = config_api.getConfigItem('ytdl_use_sponsorblock_api');
        const original_downloader = config_api.getConfigItem('ytdl_default_downloader');
        try {
            config_api.setConfigItem('ytdl_use_sponsorblock_api', true);
            config_api.setConfigItem('ytdl_default_downloader', 'yt-dlp');
            const args = await downloader_api.generateArgs(url, 'video', options);
            const sponsorblock_index = args.indexOf('--sponsorblock-remove');
            assert(sponsorblock_index !== -1);
            assert(args[sponsorblock_index + 1] === 'sponsor');
        } finally {
            config_api.setConfigItem('ytdl_use_sponsorblock_api', original_use_sponsorblock);
            config_api.setConfigItem('ytdl_default_downloader', original_downloader);
        }
    });

    it('Generate args can disable SponsorBlock per download', async function() {
        const original_use_sponsorblock = config_api.getConfigItem('ytdl_use_sponsorblock_api');
        const original_downloader = config_api.getConfigItem('ytdl_default_downloader');
        try {
            config_api.setConfigItem('ytdl_use_sponsorblock_api', true);
            config_api.setConfigItem('ytdl_default_downloader', 'yt-dlp');
            const args = await downloader_api.generateArgs(url, 'video', {...options, disableSponsorBlock: true});
            assert(args.indexOf('--sponsorblock-remove') === -1);
            assert(args.indexOf('--sponsorblock-mark') === -1);
        } finally {
            config_api.setConfigItem('ytdl_use_sponsorblock_api', original_use_sponsorblock);
            config_api.setConfigItem('ytdl_default_downloader', original_downloader);
        }
    });

    it('Generate args prefers the requested audio language for video downloads', async function() {
        const original_downloader = config_api.getConfigItem('ytdl_default_downloader');
        try {
            config_api.setConfigItem('ytdl_default_downloader', 'yt-dlp');
            const args = await downloader_api.generateArgs(url, 'video', {...options, selectedAudioLanguage: 'es'});
            const format_index = args.indexOf('-f');
            const sort_index = args.indexOf('-S');
            assert(format_index !== -1);
            assert(sort_index !== -1);
            assert.strictEqual(args[format_index + 1], 'best[language=es]/bestvideo+bestaudio[language=es]/bestvideo+bestaudio/best');
            assert.strictEqual(args[sort_index + 1], 'lang:es');
        } finally {
            config_api.setConfigItem('ytdl_default_downloader', original_downloader);
        }
    });

    it('Generate args switches legacy downloader configs to yt-dlp when audio language is requested', async function() {
        const original_downloader = config_api.getConfigItem('ytdl_default_downloader');
        try {
            config_api.setConfigItem('ytdl_default_downloader', 'youtube-dl');
            const args = await downloader_api.generateArgs(url, 'video', {...options, selectedAudioLanguage: 'es'}, null, true);
            const sort_index = args.indexOf('-S');
            assert(sort_index !== -1);
            assert.strictEqual(args[sort_index + 1], 'lang:es');
            assert(args.includes('--no-clean-info-json'));
            assert(args.includes('--no-simulate'));
        } finally {
            config_api.setConfigItem('ytdl_default_downloader', original_downloader);
        }
    });

    it('Generate args switches legacy downloader configs to yt-dlp for exact dubbed format ids', async function() {
        const original_downloader = config_api.getConfigItem('ytdl_default_downloader');
        try {
            config_api.setConfigItem('ytdl_default_downloader', 'youtube-dl');
            const args = await downloader_api.generateArgs(url, 'video', {...options, customQualityConfiguration: '96-10'}, null, true);
            const format_index = args.indexOf('-f');
            assert(format_index !== -1);
            assert.strictEqual(args[format_index + 1], '96-10');
            assert(args.includes('--no-clean-info-json'));
            assert(args.includes('--no-simulate'));
        } finally {
            config_api.setConfigItem('ytdl_default_downloader', original_downloader);
        }
    });

    it('Generate args keeps requested audio language when limiting yt-dlp video height', async function() {
        const original_downloader = config_api.getConfigItem('ytdl_default_downloader');
        try {
            config_api.setConfigItem('ytdl_default_downloader', 'yt-dlp');
            const args = await downloader_api.generateArgs(url, 'video', {...options, selectedAudioLanguage: 'es', maxHeight: '720'});
            const format_index = args.indexOf('-f');
            const sort_index = args.indexOf('-S');
            assert(format_index !== -1);
            assert(sort_index !== -1);
            assert.strictEqual(args[format_index + 1], 'best[height<=720][language=es]/bestvideo[height<=720]+bestaudio[language=es]/bestvideo[height<=720]+bestaudio/best[height<=720]');
            assert.strictEqual(args[sort_index + 1], 'lang:es,res:720');
        } finally {
            config_api.setConfigItem('ytdl_default_downloader', original_downloader);
        }
    });

    describe('with a preferred codec', function() {
        let originals;

        beforeEach(function() {
            originals = {
                downloader: config_api.getConfigItem('ytdl_default_downloader'),
                preferred_codec: config_api.getConfigItem('ytdl_preferred_codec'),
                custom_args: config_api.getConfigItem('ytdl_custom_args')
            };
            config_api.setConfigItem('ytdl_default_downloader', 'yt-dlp');
            config_api.setConfigItem('ytdl_preferred_codec', 'hevc');
        });

        afterEach(function() {
            config_api.setConfigItem('ytdl_default_downloader', originals.downloader);
            config_api.setConfigItem('ytdl_preferred_codec', originals.preferred_codec === undefined ? '' : originals.preferred_codec);
            config_api.setConfigItem('ytdl_custom_args', originals.custom_args);
        });

        function sortValues(args) {
            return args.flatMap((arg, index) => arg === '-S' ? [args[index + 1]] : []);
        }

        it('sorts by resolution first and the codec second', async function() {
            const args = await downloader_api.generateArgs(url, 'video', options);
            assert.deepStrictEqual(sortValues(args), ['res,vcodec:h265']);
            assert.strictEqual(args[args.indexOf('-f') + 1], 'bestvideo+bestaudio');
        });

        it('adds the codec after an audio language and a height limit', async function() {
            const args = await downloader_api.generateArgs(url, 'video', {...options, selectedAudioLanguage: 'es', maxHeight: '720'});
            assert.deepStrictEqual(sortValues(args), ['lang:es,res:720,vcodec:h265']);
        });

        it('leaves audio downloads, exact format ids and custom sorts alone', async function() {
            assert.deepStrictEqual(sortValues(await downloader_api.generateArgs(url, 'audio', options)), []);
            assert.deepStrictEqual(sortValues(await downloader_api.generateArgs(url, 'video', {...options, customQualityConfiguration: '137+140'})), []);

            config_api.setConfigItem('ytdl_custom_args', '-S,,res:360');
            assert.deepStrictEqual(sortValues(await downloader_api.generateArgs(url, 'video', options)), ['res:360']);
        });

        it('changes nothing once the preference is cleared', async function() {
            config_api.setConfigItem('ytdl_preferred_codec', '');
            assert.deepStrictEqual(sortValues(await downloader_api.generateArgs(url, 'video', options)), []);
        });
    });

    it('Generate args prefers the requested audio language for audio-only downloads', async function() {
        const args = await downloader_api.generateArgs(url, 'audio', {...options, selectedAudioLanguage: 'es'});
        const format_index = args.indexOf('-f');
        const sort_index = args.indexOf('-S');
        assert(format_index !== -1);
        assert(sort_index !== -1);
        assert.strictEqual(args[format_index + 1], 'best[language=es]/bestaudio[language=es]/bestaudio/best');
        assert.strictEqual(args[sort_index + 1], 'lang:es');
        assert(args.includes('--audio-quality'));
    });

    it('Generate args embeds manually selected subtitles for video downloads', async function() {
        const args = await downloader_api.generateArgs(url, 'video', {...options, selectedSubtitleLanguage: 'fr', selectedSubtitleType: 'manual'});
        const sub_langs_index = args.indexOf('--sub-langs');
        const sub_format_index = args.indexOf('--sub-format');
        assert(args.includes('--write-subs'));
        assert(!args.includes('--write-auto-subs'));
        assert(args.includes('--embed-subs'));
        assert(sub_langs_index !== -1);
        assert(sub_format_index !== -1);
        assert.strictEqual(args[sub_langs_index + 1], 'fr');
        assert.strictEqual(args[sub_format_index + 1], 'srt/vtt/best');
    });

    it('Generate args embeds auto-generated subtitles when a subtitle language only has auto captions', async function() {
        const args = await downloader_api.generateArgs(url, 'video', {...options, selectedSubtitleLanguage: 'es', selectedSubtitleType: 'automatic'});
        const sub_langs_index = args.indexOf('--sub-langs');
        assert(!args.includes('--write-subs'));
        assert(args.includes('--write-auto-subs'));
        assert(args.includes('--embed-subs'));
        assert(sub_langs_index !== -1);
        assert.strictEqual(args[sub_langs_index + 1], 'es');
    });

    it('Generate args switches legacy downloader configs to yt-dlp when subtitles are requested', async function() {
        const original_downloader = config_api.getConfigItem('ytdl_default_downloader');
        try {
            config_api.setConfigItem('ytdl_default_downloader', 'youtube-dl');
            const args = await downloader_api.generateArgs(url, 'video', {...options, selectedSubtitleLanguage: 'fr', selectedSubtitleType: 'manual'}, null, true);
            assert(args.includes('--write-subs'));
            assert(args.includes('--embed-subs'));
            assert(args.includes('--no-clean-info-json'));
            assert(args.includes('--no-simulate'));
        } finally {
            config_api.setConfigItem('ytdl_default_downloader', original_downloader);
        }
    });

    it('Generate args keeps selected dubbed formats ahead of global format overrides', async function() {
        const original_downloader = config_api.getConfigItem('ytdl_default_downloader');
        const original_custom_args = config_api.getConfigItem('ytdl_custom_args');
        try {
            config_api.setConfigItem('ytdl_default_downloader', 'yt-dlp');
            config_api.setConfigItem('ytdl_custom_args', '-f,,bestvideo+bestaudio,,-S,,res:360');
            const args = await downloader_api.generateArgs(url, 'video', {...options, customQualityConfiguration: '96-10', selectedAudioLanguage: 'es'});
            const format_indexes = args.reduce((indexes, arg, index) => {
                if (arg === '-f') indexes.push(index);
                return indexes;
            }, []);
            const sort_indexes = args.reduce((indexes, arg, index) => {
                if (arg === '-S') indexes.push(index);
                return indexes;
            }, []);

            assert.deepStrictEqual(format_indexes.length, 1);
            assert.deepStrictEqual(sort_indexes.length, 0);
            assert.strictEqual(args[format_indexes[0] + 1], '96-10');
            assert(!args.includes('bestvideo+bestaudio'));
        } finally {
            config_api.setConfigItem('ytdl_default_downloader', original_downloader);
            config_api.setConfigItem('ytdl_custom_args', original_custom_args);
        }
    });

    it('Generate args keeps selected subtitle args ahead of global subtitle overrides', async function() {
        const original_downloader = config_api.getConfigItem('ytdl_default_downloader');
        const original_custom_args = config_api.getConfigItem('ytdl_custom_args');
        try {
            config_api.setConfigItem('ytdl_default_downloader', 'yt-dlp');
            config_api.setConfigItem('ytdl_custom_args', '--write-auto-subs,,--sub-langs,,en,,--sub-format,,json3,,--no-embed-subs');
            const args = await downloader_api.generateArgs(url, 'video', {...options, selectedSubtitleLanguage: 'fr', selectedSubtitleType: 'manual'});
            const sub_langs_indexes = args.reduce((indexes, arg, index) => {
                if (arg === '--sub-langs') indexes.push(index);
                return indexes;
            }, []);

            assert.strictEqual(sub_langs_indexes.length, 1);
            assert.strictEqual(args[sub_langs_indexes[0] + 1], 'fr');
            assert(args.includes('--write-subs'));
            assert(!args.includes('--write-auto-subs'));
            assert(args.includes('--embed-subs'));
            assert(!args.includes('--no-embed-subs'));
        } finally {
            config_api.setConfigItem('ytdl_default_downloader', original_downloader);
            config_api.setConfigItem('ytdl_custom_args', original_custom_args);
        }
    });

    it('Download queued file uses yt-dlp and newline progress when an audio language is requested', async function() {
        const original_runYoutubeDL = youtubedl_api.runYoutubeDL;
        const original_downloader = config_api.getConfigItem('ytdl_default_downloader');
        let captured_fork = null;
        let captured_args = null;

        try {
            config_api.setConfigItem('ytdl_default_downloader', 'youtube-dl');
            const returned_download = await downloader_api.createDownload(url, 'video', {...options, selectedAudioLanguage: 'fr'});
            await db_api.updateRecord('download_queue', {uid: returned_download['uid']}, {
                args: ['-o', fixture_single[0]._filename, '-f', 'bestvideo+bestaudio[language=fr]/bestvideo+bestaudio/best'],
                finished_step: true,
                step_index: 1
            });

            youtubedl_api.runYoutubeDL = async (requestedUrl, run_args, custom_handler, selected_fork) => {
                captured_fork = selected_fork;
                captured_args = run_args;
                return {
                    child_process: null,
                    callback: Promise.resolve({parsed_output: null, err: new Error('intentional test stop')})
                };
            };

            const success = await downloader_api.downloadQueuedFile(returned_download['uid']);
            assert.strictEqual(success, false);
        } finally {
            youtubedl_api.runYoutubeDL = original_runYoutubeDL;
            config_api.setConfigItem('ytdl_default_downloader', original_downloader);
        }

        assert.strictEqual(captured_fork, 'yt-dlp');
        assert(Array.isArray(captured_args));
        assert(captured_args.includes('--newline'));
    });

    it.skip('Generate args - subscription', async function() {
        const sub = await subscriptions_api.getSubscription(sub_id);
        const sub_options = subscriptions_api.generateOptionsForSubscriptionDownload(sub, 'admin');
        const args_normal = await downloader_api.generateArgs(url, 'video', options);
        const args_sub = await downloader_api.generateArgs(url, 'video', sub_options, 'admin');
        console.log(JSON.stringify(args_normal) !== JSON.stringify(args_sub));
    });

    it('Generate kodi NFO file', async function() {
        const nfo_file_path = './test/sample.nfo';
        if (fs.existsSync(nfo_file_path)) {
            fs.unlinkSync(nfo_file_path);
        }
        const sample_json = fs.readJSONSync('./test/sample_mp4.info.json');
        downloader_api.generateNFOFile(sample_json, nfo_file_path);
        assert(fs.existsSync(nfo_file_path), true);
        fs.unlinkSync(nfo_file_path);
    });

    it('Inject args', async function() {
        const original_args1 = ['--no-resize-buffer', '-o', '%(title)s', '--no-mtime'];
        const new_args1 = ['--age-limit', '25', '--yes-playlist', '--abort-on-error', '-o', '%(id)s'];
        const updated_args1 = utils.injectArgs(original_args1, new_args1);
        const expected_args1 = ['--no-resize-buffer', '--no-mtime', '--age-limit', '25', '--yes-playlist', '--abort-on-error', '-o', '%(id)s'];
        assert(JSON.stringify(updated_args1) === JSON.stringify(expected_args1));

        const original_args2 = ['-o', '%(title)s.%(ext)s', '--write-info-json', '--print-json', '--audio-quality', '0', '-x', '--audio-format', 'mp3'];
        const new_args2 =  ['--add-metadata', '--embed-thumbnail', '--convert-thumbnails', 'jpg'];
        const updated_args2 = utils.injectArgs(original_args2, new_args2);
        const expected_args2 =  ['-o', '%(title)s.%(ext)s', '--write-info-json', '--print-json', '--audio-quality', '0', '-x', '--audio-format', 'mp3', '--add-metadata', '--embed-thumbnail', '--convert-thumbnails', 'jpg'];
        assert(JSON.stringify(updated_args2) === JSON.stringify(expected_args2));

        const original_args3 = ['-o', '%(title)s.%(ext)s'];
        const new_args3 =  ['--min-filesize','1'];
        const updated_args3 = utils.injectArgs(original_args3, new_args3);
        const expected_args3 =  ['-o', '%(title)s.%(ext)s', '--min-filesize', '1'];
        assert(JSON.stringify(updated_args3) === JSON.stringify(expected_args3));
    });

    it('Inject args keeps the original args when one of the new ones is not text', function() {
        const original_args = ['-o', '%(title)s.%(ext)s'];
        assert.deepStrictEqual(utils.injectArgs(original_args, [null, '--no-mtime']), original_args);
    });
    describe('Twitch', function () {
        const twitch_api = require('../twitch');
        const example_vod = '1790315420';
        // This is an integration test... it requires a working Twitch VOD id
        // and TwitchDownloaderCLI on PATH. It's disabled by default to keep CI
        // deterministic.
        const itTwitch = process.env.RUN_TWITCH_INTEGRATION === '1' ? it : it.skip;
        itTwitch('Download VOD chat', async function() {
            this.timeout(300000);
            if (!fs.existsSync('TwitchDownloaderCLI')) {
                try {
                    await exec('sh ../docker-utils/fetch-twitchdownloader.sh');
                    fs.copyFileSync('../docker-utils/TwitchDownloaderCLI', 'TwitchDownloaderCLI');
                } catch {
                    logger.info('TwitchDownloaderCLI fetch failed, file may exist regardless.');
                }
            }
            const sample_path = path.join('test', 'sample.twitch_chat.json');
            if (fs.existsSync(sample_path)) fs.unlinkSync(sample_path);
            await twitch_api.downloadTwitchChatByVODID(example_vod, 'sample', null, null, null, './test');
            assert(fs.existsSync(sample_path));

            // cleanup
            if (fs.existsSync(sample_path)) fs.unlinkSync(sample_path);
        });
    });
});
