const { assert, path, db_api, config_api, downloader_api, youtubedl_api, categories_api, useTemporaryMediaRoots } = require('./test-shared');
const notifications = require('../notifications');

// What yt-dlp prints when the runtime that solves the site's JavaScript challenges is killed, as
// it was with Deno killed by signal 9: the challenges go unsolved, the formats they were for are
// missing, and the step fails with whatever the site said next.
const KILLED_LINE = '[youtube] [jsc] Error solving 2 challenge requests using "deno" provider: Error running deno process (returncode: -9).';
const KILLED = [
    `WARNING: ${KILLED_LINE}`,
    '         requests = [JsChallengeRequest(type=<JsChallengeType.N: \'n\'>, ...)]',
    'WARNING: [youtube] clip0000001: n challenge solving failed: Some (or all) formats may be missing.',
    'ERROR: [youtube] clip0000001: Sign in to confirm you\'re not a bot.'
].join('\n');

describe('A download whose challenge-solving runtime was killed', function() {
    let media;
    let originals;
    let notified;
    const stub = (object, name, value) => { originals.push([object, name, object[name]]); object[name] = value; };
    const stored = uid => db_api.getRecord('download_queue', {uid});
    const waitFor = async (predicate, timeout_ms = 2000) => {
        const start = Date.now();
        while (Date.now() - start < timeout_ms) {
            if (await predicate()) return true;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        return false;
    };
    const failWith = stderr => stub(youtubedl_api, 'runYoutubeDL', async () => ({
        child_process: null, callback: Promise.resolve({parsed_output: null, err: {stderr}})
    }));
    const queue = async (fields = {}) => {
        const download = await downloader_api.createDownload('https://example.test/clip', 'video', {}, null);
        await db_api.updateRecord('download_queue', {uid: download.uid}, fields);
        return download;
    };

    beforeEach(async function() {
        originals = [];
        notified = [];
        // Nothing starts on its own while these run: the queue check runs every second.
        media = useTemporaryMediaRoots({ytdl_default_downloader: 'yt-dlp', ytdl_max_concurrent_downloads: 0,
            ytdl_min_sleep_between_downloads: 0, ytdl_use_youtubedl_archive: false, ytdl_warn_on_duplicate: false,
            ytdl_allow_playlist_categorization: false});
        await db_api.removeAllRecords('download_queue');
        stub(notifications, 'sendDownloadErrorNotification', async (download, user_uid, message, error_type) => { notified.push(error_type); });
        stub(categories_api, 'categorize', async () => null);
        downloader_api.resetDownloadQueueStartThrottle();
    });
    afterEach(async function() {
        for (const [object, name, value] of originals.reverse()) object[name] = value;
        await db_api.removeAllRecords('download_queue');
        media.restore();
    });

    it('finds the line that says so, and nothing in any other failure', function() {
        assert.strictEqual(downloader_api.getKilledJsRuntimeLine(KILLED), KILLED_LINE);
        // One request, as in the report.
        assert.strictEqual(downloader_api.getKilledJsRuntimeLine(
            'WARNING: [youtube] [jsc] Error solving n challenge request using "deno" provider: Error running deno process (returncode: -9).'),
        '[youtube] [jsc] Error solving n challenge request using "deno" provider: Error running deno process (returncode: -9).');
        // A runtime that ran and failed by itself fails the same way next time.
        assert.strictEqual(downloader_api.getKilledJsRuntimeLine(
            'WARNING: [youtube] [jsc] Error solving n challenge request using "deno" provider: Error running deno process (returncode: 1): error: Uncaught SyntaxError'), null);
        assert.strictEqual(downloader_api.getKilledJsRuntimeLine('ERROR: [youtube] clip0000001: Video unavailable'), null);
        assert.strictEqual(downloader_api.getKilledJsRuntimeLine(null), null);
    });

    it('goes back to the queue to look its info up again later, without failing or telling anyone', async function() {
        const download = await queue();
        failWith(KILLED);
        const before = Date.now();

        await downloader_api.collectInfo(download.uid);

        const record = await stored(download.uid);
        assert.deepStrictEqual(
            [record.finished, record.error, record.error_type, record.running, record.finished_step, record.step_index, record.retry_count],
            [false, null, undefined, false, true, 0, 1]);
        assert(record.retry_at >= before + 60 * 1000 && record.retry_at <= Date.now() + 60 * 1000);
        assert.strictEqual(record.retry_reason, KILLED_LINE);
        assert.deepStrictEqual(notified, []);
    });

    it('goes back to the download step, not to the info, when the download itself was cut short', async function() {
        const download = await queue({step_index: 1, args: [], finished_step: true});
        failWith(KILLED);

        assert.strictEqual(await downloader_api.downloadQueuedFile(download.uid), false);

        const record = await stored(download.uid);
        assert.deepStrictEqual([record.finished, record.error, record.running, record.finished_step, record.step_index, record.retry_count],
            [false, null, false, true, 1, 1]);
        assert.deepStrictEqual(notified, []);
    });

    it('waits in the queue until its time, and is then started again', async function() {
        config_api.setConfigItem('ytdl_max_concurrent_downloads', 1);
        const started = [];
        stub(downloader_api, 'collectInfo', async uid => { started.push(uid); });
        const download = await queue({retry_at: Date.now() + 60 * 1000, retry_count: 1});

        await downloader_api.checkDownloads();
        assert.deepStrictEqual(started, []);

        await db_api.updateRecord('download_queue', {uid: download.uid}, {retry_at: Date.now() - 1});
        await downloader_api.checkDownloads();
        assert(await waitFor(() => started.length > 0));
        assert.deepStrictEqual(started, [download.uid]);
    });

    it('waits longer each time, and fails as usual once its tries run out', async function() {
        const download = await queue();
        failWith(KILLED);
        const waits = [];
        for (let i = 0; i < 3; i++) {
            const before = Date.now();
            await downloader_api.collectInfo(download.uid);
            const record = await stored(download.uid);
            assert.strictEqual(record.error, null);
            waits.push(Math.round((record.retry_at - before) / 60000));
        }
        assert.deepStrictEqual(waits, [1, 5, 15]);

        await downloader_api.collectInfo(download.uid);
        const record = await stored(download.uid);
        assert.deepStrictEqual([record.finished, record.error_type, record.retry_count], [true, 'info_retrieve_failed', 3]);
        assert.match(record.error, /Error running deno process \(returncode: -9\)/);
        assert.deepStrictEqual(notified, ['info_retrieve_failed']);
    });

    it('fails at once for anything else', async function() {
        const download = await queue();
        failWith('ERROR: [youtube] clip0000001: Video unavailable. This video is not available');

        await downloader_api.collectInfo(download.uid);

        const record = await stored(download.uid);
        assert.deepStrictEqual([record.finished, record.error_type, record.retry_at], [true, 'info_retrieve_failed', undefined]);
        assert.deepStrictEqual(notified, ['info_retrieve_failed']);
    });

    it('stops quietly when the second lookup, for a category\'s file name, is set to be tried again', async function() {
        const download = await queue();
        const item = {_filename: path.join(media.video, 'Clip.mp4'), title: 'Clip', id: 'clip0000001', extractor: 'generic', ext: 'mp4'};
        const lookups = [];
        stub(categories_api, 'categorize', async () => ({name: 'Clips', custom_output: '%(title)s'}));
        stub(downloader_api, 'getVideoInfoByURL', async () => {
            lookups.push(lookups.length);
            return lookups.length === 1 ? [item] : null;
        });

        await downloader_api.collectInfo(download.uid);

        assert.strictEqual(lookups.length, 2);
        const record = await stored(download.uid);
        assert.deepStrictEqual([record.finished, record.error], [false, null]);
    });
});
