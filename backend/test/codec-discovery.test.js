const { assert, fs, os, path, db_api, config_api, downloader_api, youtubedl_api, useTemporaryMediaRoots } = require('./test-shared');
const { execFileSync } = require('child_process');
const codec_discovery = require('../codec-discovery');
const logger = require('../logger');
const transcoding = require('../transcoding');

const SAMPLE = path.join(__dirname, 'sample_mp4.mp4');

function probe(file_path) {
    return JSON.parse(execFileSync('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_streams', file_path]));
}

function videoCodec(file_path) {
    return probe(file_path).streams.find(stream => stream.codec_type === 'video').codec_name;
}

function ffmpeg(args) {
    execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', ...args]);
}

describe('Codec discovery', function() {
    this.timeout(120000);

    let media = null;
    let work_dir = null;
    let fixtures = null;
    let file_count = 0;
    const stubbed = {};

    before(function() {
        fixtures = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdl-codec-fixtures-'));
        const color = ['-f', 'lavfi', '-i', 'color=black:size=64x64:rate=10:duration=1'];
        ffmpeg([...color, '-c:v', 'libx265', '-x265-params', 'log-level=error', '-tag:v', 'hvc1', path.join(fixtures, 'hevc.mp4')]);
        ffmpeg(['-i', path.join(fixtures, 'hevc.mp4'), '-c', 'copy', path.join(fixtures, 'hevc.mkv')]);
        ffmpeg([...color, '-c:v', 'libvpx-vp9', path.join(fixtures, 'vp9.webm')]);
        ffmpeg([...color, '-vf', 'setparams=color_trc=smpte2084:color_primaries=bt2020:colorspace=bt2020nc', '-c:v', 'libx264', path.join(fixtures, 'hdr.mp4')]);
    });

    after(function() {
        fs.removeSync(fixtures);
    });

    beforeEach(async function() {
        media = useTemporaryMediaRoots({ytdl_preferred_codec: '', ytdl_default_downloader: 'yt-dlp', ytdl_min_sleep_between_downloads: 0});
        work_dir = path.join(media.base, 'codec-work');
        codec_discovery.setWorkDir(work_dir);
        await db_api.removeAllRecords('files');
        await db_api.removeAllRecords('tasks', {key: codec_discovery.TASK_KEY});
        await setOptions({convert_to_preferred: true, max_conversions: 0});
        stubbed.getVideoInfoByURL = downloader_api.getVideoInfoByURL;
        stubbed.runYoutubeDL = youtubedl_api.runYoutubeDL;
        stubbed.runFfmpeg = transcoding.runFfmpeg;
    });

    afterEach(async function() {
        downloader_api.getVideoInfoByURL = stubbed.getVideoInfoByURL;
        youtubedl_api.runYoutubeDL = stubbed.runYoutubeDL;
        transcoding.runFfmpeg = stubbed.runFfmpeg;
        await db_api.removeAllRecords('files');
        await db_api.removeAllRecords('tasks', {key: codec_discovery.TASK_KEY});
        media.restore();
    });

    async function setOptions(options) {
        await db_api.removeAllRecords('tasks', {key: codec_discovery.TASK_KEY});
        await db_api.insertRecordIntoTable('tasks', {key: codec_discovery.TASK_KEY, title: 'Codec discovery', options, error: null});
    }

    async function addFile(source = SAMPLE, fields = {}) {
        file_count++;
        const file_path = path.join(media.video, `file-${file_count}${path.extname(source)}`);
        fs.copyFileSync(source, file_path);
        const record = {
            uid: `codec-file-${file_count}`,
            id: `file-${file_count}`,
            title: `File ${file_count}`,
            isAudio: false,
            path: file_path,
            url: '',
            registered: file_count,
            ...fields
        };
        // A copy, because the local database keeps the object it is handed and later
        // updates would otherwise rewrite this one under the test.
        await db_api.insertRecordIntoTable('files', {...record});
        return record;
    }

    async function record(uid) {
        return await db_api.getRecord('files', {uid});
    }

    function leftovers(dir) {
        return fs.readdirSync(dir).filter(name => name.endsWith(codec_discovery.PART_SUFFIX));
    }

    it('records the codecs of files that have none, and converts nothing without a preference', async function() {
        const unprobed = await addFile();
        const known = await addFile(SAMPLE, {vcodec: 'av1', acodec: 'opus'});
        const missing = await addFile();
        fs.removeSync(missing.path);

        const summary = await codec_discovery.run();

        assert.strictEqual(summary.discovered, 1);
        assert.strictEqual(summary.unreadable, 1);
        assert.strictEqual(summary.converted, 0);
        const probed = await record(unprobed.uid);
        assert.strictEqual(probed.vcodec, 'h264');
        assert.strictEqual(probed.acodec, null);
        assert.strictEqual((await record(known.uid)).vcodec, 'av1', 'a record that already has codecs is not probed again');
        assert.strictEqual(videoCodec(unprobed.path), 'h264');
    });

    it('transcodes to the preferred codec when there is no source to download it from', async function() {
        config_api.setConfigItem('ytdl_preferred_codec', 'hevc');
        const file = await addFile();

        const summary = await codec_discovery.run();

        assert.strictEqual(summary.transcoded, 1);
        const converted = await record(file.uid);
        assert.strictEqual(converted.vcodec, 'hevc');
        assert.strictEqual(converted.path, file.path);
        assert.strictEqual(converted.size, fs.statSync(file.path).size);
        assert.strictEqual(converted.codec_conversion_error, null);

        const stream = probe(file.path).streams[0];
        assert.strictEqual(stream.codec_name, 'hevc');
        assert.strictEqual(stream.codec_tag_string, 'hvc1', 'HEVC in MP4 is tagged so Apple players take it');
        assert.deepStrictEqual(leftovers(media.video), []);
        assert(!fs.existsSync(path.join(work_dir, 'job.json')), 'the journal is gone once the file is settled');

        const again = await codec_discovery.run();
        assert.strictEqual(again.converted, 0, 'a converted file is not converted again');
    });

    it('records codecs but converts nothing when conversions are turned off', async function() {
        config_api.setConfigItem('ytdl_preferred_codec', 'hevc');
        await setOptions({convert_to_preferred: false, max_conversions: 0});
        const file = await addFile();

        const summary = await codec_discovery.run();

        assert.strictEqual(summary.discovered, 1);
        assert.strictEqual(summary.converted, 0);
        assert.strictEqual((await record(file.uid)).vcodec, 'h264');
        assert.strictEqual(videoCodec(file.path), 'h264');
    });

    it('stops at the per-run limit and leaves the rest for the next run', async function() {
        config_api.setConfigItem('ytdl_preferred_codec', 'hevc');
        await setOptions({convert_to_preferred: true, max_conversions: 1});
        const first = await addFile();
        const second = await addFile();

        const summary = await codec_discovery.run();

        assert.strictEqual(summary.converted, 1);
        assert.strictEqual(summary.remaining, 1);
        assert.strictEqual((await record(first.uid)).vcodec, 'hevc', 'the oldest file goes first');
        assert.strictEqual((await record(second.uid)).vcodec, 'h264');

        const next = await codec_discovery.run();
        assert.strictEqual(next.converted, 1);
        assert.strictEqual((await record(second.uid)).vcodec, 'hevc');
    });

    it('downloads the file again when the source offers the codec at its resolution', async function() {
        config_api.setConfigItem('ytdl_preferred_codec', 'hevc');
        const file = await addFile(SAMPLE, {url: 'https://example.com/watch?v=1'});

        downloader_api.getVideoInfoByURL = async (url, args) => {
            assert.strictEqual(url, file.url);
            assert(!args.includes('-o'), 'looking the source up downloads nothing');
            return [{duration: 1, formats: [
                {format_id: 'h264-480', vcodec: 'avc1.64001e', acodec: 'none', height: 480},
                {format_id: 'hevc-360', vcodec: 'hvc1.1.6.L90.90', acodec: 'none', height: 360},
                {format_id: 'hevc-480', vcodec: 'hvc1.1.6.L93.90', acodec: 'none', height: 480}
            ]}];
        };
        let download_args = null;
        youtubedl_api.runYoutubeDL = async (url, args) => {
            download_args = args;
            const output_template = args[args.indexOf('-o') + 1];
            fs.copyFileSync(path.join(fixtures, 'hevc.mp4'), output_template.replace('%(ext)s', 'mp4'));
            return {callback: Promise.resolve({parsed_output: [], err: ''})};
        };

        const summary = await codec_discovery.run();

        assert.strictEqual(summary.reacquired, 1);
        assert.strictEqual(download_args[download_args.indexOf('-f') + 1], 'hevc-480', 'the sample has no audio, so none is asked for');
        assert.strictEqual(download_args[download_args.indexOf('--merge-output-format') + 1], 'mp4');
        assert(!download_args.includes('--sponsorblock-remove'), 'a new copy must match the file it replaces');
        assert.strictEqual((await record(file.uid)).vcodec, 'hevc');
        assert.strictEqual(videoCodec(file.path), 'hevc');
        assert.deepStrictEqual(fs.readdirSync(work_dir), [], 'the download directory is cleaned up');
    });

    it('transcodes instead of downloading a source that runs longer than the file', async function() {
        config_api.setConfigItem('ytdl_preferred_codec', 'hevc');
        const file = await addFile(SAMPLE, {url: 'https://example.com/watch?v=2'});

        downloader_api.getVideoInfoByURL = async () => [{duration: 600, formats: [
            {format_id: 'hevc-480', vcodec: 'hvc1.1.6.L93.90', acodec: 'none', height: 480}
        ]}];
        youtubedl_api.runYoutubeDL = async () => {
            throw new Error('a trimmed file must not be downloaded again');
        };

        const summary = await codec_discovery.run();

        assert.strictEqual(summary.transcoded, 1);
        assert.strictEqual((await record(file.uid)).vcodec, 'hevc');
    });

    it('moves a file whose container cannot hold the codec into MP4', async function() {
        config_api.setConfigItem('ytdl_preferred_codec', 'hevc');
        const file = await addFile(path.join(fixtures, 'vp9.webm'));

        const summary = await codec_discovery.run();

        assert.strictEqual(summary.transcoded, 1);
        const converted = await record(file.uid);
        const new_path = file.path.replace(/\.webm$/, '.mp4');
        assert.strictEqual(converted.path, new_path);
        assert.strictEqual(converted.vcodec, 'hevc');
        assert(!fs.existsSync(file.path), 'the original is deleted once the record points at the new file');
        assert.strictEqual(videoCodec(new_path), 'hevc');
    });

    it('leaves HDR video alone rather than flattening it', async function() {
        config_api.setConfigItem('ytdl_preferred_codec', 'hevc');
        const file = await addFile(path.join(fixtures, 'hdr.mp4'));

        const summary = await codec_discovery.run();

        assert.strictEqual(summary.skipped, 1);
        assert.strictEqual(summary.converted, 0);
        assert.strictEqual(videoCodec(file.path), 'h264');
        assert.match((await record(file.uid)).codec_conversion_error.reason, /HDR/);
    });

    it('keeps the original and says so when a conversion fails', async function() {
        config_api.setConfigItem('ytdl_preferred_codec', 'hevc');
        const file = await addFile();
        const original = fs.readFileSync(file.path);
        transcoding.runFfmpeg = async (args) => {
            fs.writeFileSync(args[args.length - 1], 'half a file');
            return {success: false, error: 'Conversion failed!'};
        };

        const summary = await codec_discovery.run();

        assert.strictEqual(summary.failed, 1);
        assert.deepStrictEqual(fs.readFileSync(file.path), original);
        assert.deepStrictEqual(leftovers(media.video), []);
        const failed = await record(file.uid);
        assert.strictEqual(failed.vcodec, 'h264');
        assert.match(failed.codec_conversion_error.reason, /Conversion failed!/);
        const task = await db_api.getRecord('tasks', {key: codec_discovery.TASK_KEY});
        assert.match(task.error, /1 file could not be converted/);
    });

    it('skips missing and unreadable candidates without leaving conversion artifacts', async function() {
        config_api.setConfigItem('ytdl_preferred_codec', 'hevc');
        const missing = await addFile(SAMPLE, {vcodec: 'h264'});
        const unreadable = await addFile(SAMPLE, {vcodec: 'h264'});
        fs.removeSync(missing.path);
        fs.writeFileSync(unreadable.path, 'not a media file');

        const summary = await codec_discovery.run();

        assert.strictEqual(summary.skipped, 2);
        assert.strictEqual(summary.converted, 0);
        assert.strictEqual(fs.readFileSync(unreadable.path, 'utf8'), 'not a media file');
        assert.match((await record(unreadable.uid)).codec_conversion_error.reason, /no video stream/);
        assert(!fs.existsSync(path.join(work_dir, 'job.json')));
        assert.deepStrictEqual(leftovers(media.video), []);
    });

    it('corrects a stale codec record and clears its error without converting the file', async function() {
        config_api.setConfigItem('ytdl_preferred_codec', 'hevc');
        const file = await addFile(path.join(fixtures, 'hevc.mp4'), {
            vcodec: 'h264', codec_conversion_error: {codec: 'hevc', reason: 'old failure', at: 1}
        });
        const original = fs.readFileSync(file.path);

        const summary = await codec_discovery.run();

        assert.strictEqual(summary.already, 1);
        assert.strictEqual(summary.converted, 0);
        assert.strictEqual((await record(file.uid)).vcodec, 'hevc');
        assert.strictEqual((await record(file.uid)).codec_conversion_error, null);
        assert.deepStrictEqual(fs.readFileSync(file.path), original);
    });

    it('refuses to overwrite an existing destination when changing containers', async function() {
        config_api.setConfigItem('ytdl_preferred_codec', 'hevc');
        const file = await addFile(path.join(fixtures, 'vp9.webm'));
        const original = fs.readFileSync(file.path);
        const destination = file.path.replace(/\.webm$/, '.mp4');
        fs.writeFileSync(destination, 'another file');

        const summary = await codec_discovery.run();

        assert.strictEqual(summary.skipped, 1);
        assert.strictEqual(summary.converted, 0);
        assert.deepStrictEqual(fs.readFileSync(file.path), original);
        assert.strictEqual(fs.readFileSync(destination, 'utf8'), 'another file');
        assert.strictEqual((await record(file.uid)).path, file.path);
        assert.match((await record(file.uid)).codec_conversion_error.reason, /already exists/);
        assert.deepStrictEqual(leftovers(media.video), []);
    });

    for (const changes_container of [false, true]) {
        it(`recovers from a rejected database update ${changes_container ? 'with' : 'without'} a container change`, async function() {
            config_api.setConfigItem('ytdl_preferred_codec', 'hevc');
            const file = await addFile(changes_container ? path.join(fixtures, 'vp9.webm') : SAMPLE,
                {vcodec: changes_container ? 'vp9' : 'h264'});
            const original = fs.readFileSync(file.path);
            const original_update = db_api.updateRecord;
            db_api.updateRecord = async (table, filter, update) => {
                if (table === 'files' && filter.uid === file.uid && update.vcodec === 'hevc') return false;
                return await original_update(table, filter, update);
            };
            let summary;
            try {
                summary = await codec_discovery.run();
            } finally {
                db_api.updateRecord = original_update;
            }

            assert.strictEqual((await record(file.uid)).path, file.path);
            assert.deepStrictEqual(leftovers(media.video), []);
            assert.deepStrictEqual(fs.readdirSync(work_dir), []);
            if (changes_container) {
                assert.strictEqual(summary.failed, 1);
                assert.strictEqual(summary.converted, 0);
                assert.deepStrictEqual(fs.readFileSync(file.path), original);
                assert(!fs.existsSync(file.path.replace(/\.webm$/, '.mp4')));
                assert.match((await record(file.uid)).codec_conversion_error.reason, /original was kept/);
            } else {
                assert.strictEqual(summary.converted, 1);
                assert.strictEqual(videoCodec(file.path), 'hevc');
                assert.strictEqual((await record(file.uid)).vcodec, 'h264');
                const repaired = await codec_discovery.run();
                assert.strictEqual(repaired.already, 1);
                assert.strictEqual(repaired.converted, 0);
                assert.strictEqual((await record(file.uid)).vcodec, 'hevc');
            }
        });
    }

    for (const remux_fails of [false, true]) {
        it(`${remux_fails ? 'falls back to transcoding when it cannot remux' : 'remuxes'} a download in a different container`, async function() {
            config_api.setConfigItem('ytdl_preferred_codec', 'hevc');
            const file = await addFile(SAMPLE, {url: 'https://example.com/media'});
            downloader_api.getVideoInfoByURL = async () => [{duration: 1, formats: [
                {format_id: 'hevc-480', vcodec: 'hevc', acodec: 'none', height: 480}
            ]}];
            youtubedl_api.runYoutubeDL = async (url, args) => {
                const output = args[args.indexOf('-o') + 1].replace('%(ext)s', 'mkv');
                fs.copyFileSync(path.join(fixtures, 'hevc.mkv'), output);
                return {callback: Promise.resolve({err: ''})};
            };
            let remuxes = 0;
            transcoding.runFfmpeg = async (args, options) => {
                if (args.includes('-c') && args[args.indexOf('-c') + 1] === 'copy') {
                    remuxes++;
                    if (remux_fails) {
                        fs.writeFileSync(args[args.length - 1], 'partial remux');
                        return {success: false, error: 'remux failed'};
                    }
                }
                return await stubbed.runFfmpeg(args, options);
            };

            const summary = await codec_discovery.run();

            assert.strictEqual(remuxes, 1);
            assert.strictEqual(summary.converted, 1);
            assert.strictEqual(summary.reacquired, remux_fails ? 0 : 1);
            assert.strictEqual(summary.transcoded, remux_fails ? 1 : 0);
            assert.strictEqual(videoCodec(file.path), 'hevc');
            assert.strictEqual((await record(file.uid)).path, file.path);
            assert.strictEqual((await record(file.uid)).vcodec, 'hevc');
            assert.deepStrictEqual(leftovers(media.video), []);
            assert.deepStrictEqual(fs.readdirSync(work_dir), []);
        });
    }

    it('discards a conversion that was cut off before it was saved', async function() {
        const file = await addFile(path.join(fixtures, 'vp9.webm'), {vcodec: 'vp9'});
        const final_path = file.path.replace(/\.webm$/, '.mp4');
        fs.ensureDirSync(work_dir);
        fs.writeJSONSync(path.join(work_dir, 'job.json'), {
            uid: file.uid, codec: 'hevc', source_path: file.path, final_path,
            part_path: `${final_path}${codec_discovery.PART_SUFFIX}`, started_at: Date.now() - 5000
        });
        fs.writeFileSync(`${final_path}${codec_discovery.PART_SUFFIX}`, 'unfinished');
        fs.writeFileSync(final_path, 'renamed into place, record never updated');
        fs.ensureDirSync(path.join(work_dir, 'download'));
        fs.writeFileSync(path.join(work_dir, 'download', 'media.mp4.part'), 'partial download');

        await codec_discovery.recoverInterruptedWork();

        assert(fs.existsSync(file.path), 'the original stands');
        assert(!fs.existsSync(final_path));
        assert.deepStrictEqual(leftovers(media.video), []);
        assert(!fs.existsSync(path.join(work_dir, 'job.json')));
        assert(!fs.existsSync(path.join(work_dir, 'download')));
        const kept = await record(file.uid);
        assert.strictEqual(kept.path, file.path);
        assert.strictEqual(kept.vcodec, 'vp9');
    });

    it('finishes a conversion that was cut off after it was saved', async function() {
        const file = await addFile(path.join(fixtures, 'vp9.webm'), {vcodec: 'vp9'});
        const final_path = file.path.replace(/\.webm$/, '.mp4');
        fs.copyFileSync(path.join(fixtures, 'hevc.mp4'), final_path);
        await db_api.updateRecord('files', {uid: file.uid}, {path: final_path});
        fs.ensureDirSync(work_dir);
        fs.writeJSONSync(path.join(work_dir, 'job.json'), {
            uid: file.uid, codec: 'hevc', source_path: file.path, final_path,
            part_path: `${final_path}${codec_discovery.PART_SUFFIX}`, started_at: Date.now() - 5000
        });

        await codec_discovery.recoverInterruptedWork();

        assert(!fs.existsSync(file.path), 'the replaced original is deleted');
        assert(fs.existsSync(final_path));
        assert.strictEqual((await record(file.uid)).vcodec, 'hevc', 'the record is read again from the file');
    });

    it('never deletes a file that was already there when the conversion started', async function() {
        const file = await addFile(path.join(fixtures, 'vp9.webm'), {vcodec: 'vp9'});
        const final_path = file.path.replace(/\.webm$/, '.mp4');
        fs.writeFileSync(final_path, 'somebody else\'s file');
        const long_ago = new Date(Date.now() - 60 * 60 * 1000);
        fs.utimesSync(final_path, long_ago, long_ago);
        fs.ensureDirSync(work_dir);
        fs.writeJSONSync(path.join(work_dir, 'job.json'), {
            uid: file.uid, codec: 'hevc', source_path: file.path, final_path,
            part_path: `${final_path}${codec_discovery.PART_SUFFIX}`, started_at: Date.now() - 5000
        });

        await codec_discovery.recoverInterruptedWork();

        assert(fs.existsSync(final_path));
        assert(fs.existsSync(file.path));
    });

    it('settles a conversion whose file has gone since, leaving the record for the missing files check', async function() {
        const file = await addFile(path.join(fixtures, 'vp9.webm'), {vcodec: 'vp9', size: 1234});
        fs.removeSync(file.path);
        const final_path = file.path.replace(/\.webm$/, '.mp4');
        fs.ensureDirSync(work_dir);
        fs.writeJSONSync(path.join(work_dir, 'job.json'), {
            uid: file.uid, codec: 'hevc', source_path: file.path, final_path,
            part_path: `${final_path}${codec_discovery.PART_SUFFIX}`, started_at: Date.now() - 5000
        });

        await codec_discovery.recoverInterruptedWork();

        assert(!fs.existsSync(path.join(work_dir, 'job.json')));
        const kept = await record(file.uid);
        assert.deepStrictEqual([kept.path, kept.vcodec, kept.size], [file.path, 'vp9', 1234]);
    });

    describe('converting, step by step', function() {
        // The sample as a video with sound, which is what most files are.
        const spoken = () => path.join(fixtures, 'spoken.mp4');
        const hevc_only = {format_id: 'hevc-480', vcodec: 'hvc1.1.6.L93.90', acodec: 'none', height: 480};
        let original_attempts, original_stat;

        before(function() {
            ffmpeg(['-f', 'lavfi', '-i', 'color=black:size=64x64:rate=10:duration=1', '-f', 'lavfi', '-i', 'sine=duration=1',
                '-c:v', 'libx264', '-c:a', 'aac', spoken()]);
        });

        beforeEach(function() {
            config_api.setConfigItem('ytdl_preferred_codec', 'hevc');
            original_attempts = transcoding.getCodecEncodeAttempts;
            original_stat = fs.stat;
        });

        afterEach(function() {
            transcoding.getCodecEncodeAttempts = original_attempts;
            fs.stat = original_stat;
        });

        const reason = async file => (await record(file.uid)).codec_conversion_error?.reason;

        it('stops the whole run when the disk has no room for a copy', async function() {
            const first = await addFile();
            const second = await addFile();
            fs.stat = async file_path => file_path === first.path ? {size: Number.MAX_SAFE_INTEGER} : await original_stat(file_path);

            const summary = await codec_discovery.run();

            assert.match(summary.stopped, new RegExp(`^Codec discovery stopped converting: only \\d+ MiB are free beside '${first.path}', which needs about \\d+ MiB\\.$`));
            assert.deepStrictEqual([summary.converted, summary.failed, summary.remaining], [0, 0, 2]);
            for (const file of [first, second]) assert.strictEqual(videoCodec(file.path), 'h264');
            assert.strictEqual((await db_api.getRecord('tasks', {key: codec_discovery.TASK_KEY})).error, summary.stopped);
        });

        it('converts all the same when it cannot tell how much room there is', async function() {
            const file = await addFile();
            let asked = 0;
            fs.stat = async file_path => {
                if (file_path === file.path && asked++ === 0) throw new Error('EIO');
                return await original_stat(file_path);
            };

            assert.strictEqual((await codec_discovery.run()).transcoded, 1);
            assert.strictEqual(videoCodec(file.path), 'hevc');
        });

        it('asks for the audio the file was made with, and any other when that is not known', async function() {
            const known = await addFile(spoken(), {url: 'https://example.com/watch?v=known'});
            fs.writeJSONSync(known.path.replace(/\.mp4$/, '.info.json'), {id: 'known', requested_formats: [
                {format_id: 'h264-480', vcodec: 'avc1.64001e', acodec: 'none'},
                {format_id: 'original-audio', vcodec: 'none', acodec: 'mp4a.40.2'}
            ]});
            await addFile(spoken(), {url: 'https://example.com/watch?v=unknown'});
            downloader_api.getVideoInfoByURL = async () => [{duration: 1, formats: [hevc_only]}];
            const asked = [];
            youtubedl_api.runYoutubeDL = async (url, args) => {
                asked.push(args[args.indexOf('-f') + 1]);
                return {callback: Promise.resolve({parsed_output: null, err: new Error('no such format')})};
            };

            const summary = await codec_discovery.run();

            assert.deepStrictEqual(asked, ['hevc-480+original-audio/hevc-480+bestaudio', 'hevc-480+bestaudio']);
            assert.strictEqual(summary.transcoded, 2, 'a download that fails is transcoded instead');
        });

        it('logs why a file was not downloaded again, in the words yt-dlp used for it', async function() {
            const logged = [];
            const original_verbose = logger.verbose;
            logger.verbose = message => logged.push(message);
            try {
                downloader_api.getVideoInfoByURL = async () => [{duration: 1, formats: [hevc_only]}];
                const answers = [
                    async () => { throw new Error('spawn yt-dlp ENOENT'); },
                    async () => ({callback: Promise.resolve({err: Object.assign(new Error('exit code 1'), {stderr: 'WARNING: slow\nERROR: This video is private \n'})})}),
                    async () => ({callback: Promise.resolve({err: new Error('killed')})})
                ];
                for (const respond of answers) {
                    youtubedl_api.runYoutubeDL = respond;
                    await addFile(SAMPLE, {url: 'https://example.com/watch?v=3'});
                    await codec_discovery.run();
                }
            } finally {
                logger.verbose = original_verbose;
            }
            assert.deepStrictEqual(logged.filter(message => message.startsWith('Transcoding')).map(message => message.split('again: ')[1]), [
                'yt-dlp could not be started (spawn yt-dlp ENOENT).',
                'the download failed: ERROR: This video is private.',
                'the download failed: killed.'
            ]);
        });

        it('turns down a copy that came out shorter than the original', async function() {
            const file = await addFile(path.join(fixtures, 'hevc.mp4'), {vcodec: 'h264'});
            const long = path.join(media.base, 'long.mp4');
            ffmpeg(['-f', 'lavfi', '-i', 'color=black:size=64x64:rate=1:duration=30', '-c:v', 'libx264', long]);
            fs.copyFileSync(long, file.path);
            transcoding.runFfmpeg = async args => {
                fs.copyFileSync(path.join(fixtures, 'hevc.mp4'), args.at(-1));
                return {success: true, error: null};
            };

            assert.strictEqual((await codec_discovery.run()).failed, 1);

            assert.strictEqual(await reason(file), 'the transcoded copy runs 1s where the original runs 30s');
            assert.strictEqual(videoCodec(file.path), 'h264');
        });

        it('says how far a long transcode has got, once a minute', async function() {
            await addFile(spoken());
            const logged = [];
            const original_info = logger.info;
            const original_now = Date.now;
            const run_ffmpeg = transcoding.runFfmpeg;
            transcoding.runFfmpeg = async (args, {on_progress_seconds}) => {
                const started = original_now();
                on_progress_seconds(0.1);
                Date.now = () => started + 61000;
                on_progress_seconds(0.5);
                on_progress_seconds(0.6);
                Date.now = () => started + 122000;
                on_progress_seconds(600);
                Date.now = original_now;
                return await run_ffmpeg(args);
            };
            logger.info = message => logged.push(message);
            try {
                assert.strictEqual((await codec_discovery.run()).transcoded, 1);
            } finally {
                logger.info = original_info;
                Date.now = original_now;
            }
            const progress = logged.map(message => /: (\d+)%$/.exec(message)?.[1]).filter(Boolean).map(Number);
            assert.strictEqual(progress.length, 2);
            assert(progress[0] >= 45 && progress[0] <= 50, `${progress[0]}% of the way through`);
            assert.strictEqual(progress[1], 99, 'never all of it while ffmpeg is still going');
        });

        it('falls back from a hardware encoder that fails to the next one', async function() {
            const file = await addFile();
            const warned = [];
            const original_warn = logger.warn;
            const run_ffmpeg = transcoding.runFfmpeg;
            transcoding.getCodecEncodeAttempts = async () => [
                {mode: 'vaapi', label: 'VA-API', input_options: [], video_encoder: 'hevc_vaapi', video_filters: [], quality_options: [], hardware_decode: false}, null
            ];
            transcoding.runFfmpeg = async (args, options) => args.includes('hevc_vaapi')
                ? {success: false, error: 'No device'} : await run_ffmpeg(args, options);
            logger.warn = message => warned.push(message);
            try {
                assert.strictEqual((await codec_discovery.run()).transcoded, 1);
            } finally {
                logger.warn = original_warn;
            }
            assert.strictEqual(videoCodec(file.path), 'hevc');
            assert.strictEqual(warned.length, 1);
            assert.match(warned[0], /failed: No device\. Retrying with software encoding \(libx265\)/);
        });
    });

    it('builds conversion arguments that keep everything but the video codec', function() {
        const hevc = codec_discovery.buildConversionArgs('in.mp4', 'out.part', {
            codec: 'hevc', output_ext: '.mp4', same_container: true, audio_codecs: ['aac']
        });
        assert.strictEqual(hevc[hevc.indexOf('-c:v') + 1], 'libx265');
        assert.strictEqual(hevc[hevc.indexOf('-tag:v') + 1], 'hvc1');
        assert.strictEqual(hevc[hevc.indexOf('-c:a') + 1], 'copy');
        assert.strictEqual(hevc[hevc.indexOf('-c:s') + 1], 'copy');
        assert(hevc.includes('0:V:0'), 'cover art must not be picked as the video stream');
        assert(!hevc.includes('-vf'), 'HEVC keeps the source bit depth');
        assert.deepStrictEqual(hevc.slice(-5), ['-movflags', '+faststart+use_metadata_tags', '-f', 'mp4', 'out.part']);

        const from_webm = codec_discovery.buildConversionArgs('in.webm', 'out.part', {
            codec: 'h264', output_ext: '.mp4', same_container: false, audio_codecs: ['vorbis']
        });
        assert.strictEqual(from_webm[from_webm.indexOf('-vf') + 1], 'format=nv12', 'H.264 is forced to 8-bit');
        assert.strictEqual(from_webm[from_webm.indexOf('-c:a') + 1], 'aac', 'MP4 cannot hold Vorbis');
        assert(!from_webm.includes('0:s?'), 'subtitles only come along when the container stays');

        const vaapi = transcoding.TRANSCODING_MODES.vaapi;
        const hardware = codec_discovery.buildConversionArgs('in.mkv', 'out.part', {
            codec: 'av1', output_ext: '.mkv', same_container: true, audio_codecs: ['opus'],
            hardware_settings: {...vaapi, video_encoder: vaapi.encoders.av1}
        });
        assert.deepStrictEqual(hardware.slice(1, hardware.indexOf('-i')), vaapi.input_options);
        assert.strictEqual(hardware[hardware.indexOf('-c:v') + 1], 'av1_vaapi');
        assert.strictEqual(hardware[hardware.indexOf('-vf') + 1], 'format=nv12,hwupload');
        assert(!hardware.includes('-movflags'));
        assert.deepStrictEqual(hardware.slice(-2), ['matroska', 'out.part']);
    });
});
