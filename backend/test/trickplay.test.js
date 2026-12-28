const {assert, fs, path, db_api, config_api, useTemporaryMediaRoots} = require('./test-shared');
const trickplay_api = require('../trickplay');
const transcoding_api = require('../transcoding');
const tasks_api = require('../tasks');

const KEY = 'generate_trickplay';

describe('Trickplay', function() {
    let media, original, asked, respond;
    const settings = (overrides = {}) => {
        media?.restore();
        media = useTemporaryMediaRoots({ytdl_enable_trickplay: true, ytdl_trickplay_quality: 7, ytdl_multi_user_mode: false, ...overrides});
        trickplay_api.folder = path.join(media.base, 'trickplay');
    };
    const setTask = async (fields = {}) => {
        await db_api.removeAllRecords('tasks', {key: KEY});
        await db_api.insertRecordIntoTable('tasks', {key: KEY, options: {...trickplay_api.DEFAULT_OPTIONS}, ...fields});
    };
    const getFile = uid => db_api.getRecord('files', {uid});

    async function addFile(uid, overrides = {}) {
        const file = {uid, title: uid, isAudio: false, path: path.join(media.video, `${uid}.mp4`), ...overrides};
        await fs.writeFile(file.path, 'media');
        await db_api.insertRecordIntoTable('files', {...file});
        return file;
    }

    beforeEach(async function() {
        original = {folder: trickplay_api.folder, runFfmpeg: transcoding_api.runFfmpeg, probeMedia: transcoding_api.probeMedia,
            getKeyframeDecodeOptions: transcoding_api.getKeyframeDecodeOptions};
        settings();
        asked = [];
        // ffmpeg, which writes a sheet unless told otherwise, and an ffprobe that knows its size.
        respond = () => ({success: true});
        transcoding_api.getKeyframeDecodeOptions = () => null;
        transcoding_api.runFfmpeg = async args => {
            asked.push(args);
            const result = await respond(args);
            if (result.success && !result.empty) await fs.writeFile(args.at(-1).replace('%d', '0'), 'sheet');
            return result;
        };
        transcoding_api.probeMedia = async file_path => {
            if (!file_path.endsWith('.jpg')) return {streams: [], format: {duration: '9.0'}};
            return await fs.pathExists(file_path) ? {streams: [{width: 1600, height: 180}], format: {}} : null;
        };
        await db_api.removeAllRecords('files');
        await setTask();
    });

    afterEach(async function() {
        trickplay_api.folder = original.folder;
        for (const name of ['runFfmpeg', 'probeMedia', 'getKeyframeDecodeOptions']) transcoding_api[name] = original[name];
        await db_api.removeAllRecords('files');
        await db_api.removeAllRecords('tasks', {key: KEY});
        media?.restore();
        media = null;
    });

    it('is off, at quality 7, and has a task that runs in the background', function() {
        media.restore();
        media = null;
        assert.strictEqual(config_api.getConfigItem('ytdl_enable_trickplay'), false);
        assert.strictEqual(config_api.getConfigItem('ytdl_trickplay_quality'), 7);
        const {title, runInBackground, notifyOnFinish, defaultSchedule} = tasks_api.TASKS[KEY];
        assert.deepStrictEqual({title, runInBackground, notifyOnFinish, defaultSchedule},
            {title: 'Trickplay', runInBackground: true, notifyOnFinish: false, defaultSchedule: undefined});
    });

    it('plans about a hundred pictures, a sheet of them at a time', function() {
        for (const [seconds, interval, count, columns, rows] of [
            [0.4, 2, 1, 1, 1], [9, 2, 5, 5, 1], [95.5, 2, 48, 10, 5], [300, 3, 100, 10, 10],
            [300.5, 4, 76, 10, 8], [1000, 10, 100, 10, 10], [36000, 10, 3600, 10, 10]
        ]) assert.deepStrictEqual(trickplay_api.planFor(seconds), {interval, count, columns, rows}, `${seconds} s`);
    });

    it('reads a quality from 1 to 10, whatever was typed', function() {
        for (const [setting, expected] of [[1, 1], [10, 10], ['4', 4], [6.6, 7], [0, 1], [-3, 1], [99, 10], ['', 7], [null, 7], ['best', 7]]) {
            config_api.setConfigItem('ytdl_trickplay_quality', setting);
            assert.strictEqual(trickplay_api.readQuality(), expected, String(setting));
        }
    });

    it('asks for better images with a higher quality', function() {
        const scale = quality => {
            const args = trickplay_api.buildArgs('in.mp4', 'out', trickplay_api.planFor(60), quality);
            return Number(args[args.indexOf('-q:v') + 1]);
        };
        assert.deepStrictEqual([1, 5, 10].map(scale), [29, 17, 2]);
    });

    it('goes from the GPU to the CPU to every frame until one of them works', async function() {
        transcoding_api.getKeyframeDecodeOptions = () => ['-hwaccel', 'cuda'];
        const file = await addFile('clip');
        const ways = () => asked.splice(0).map(args => [args.includes('-hwaccel'), args.includes('-skip_frame')]);

        assert.strictEqual(await trickplay_api.generateForFile(file), true);
        assert.deepStrictEqual(ways(), [[true, true]]);

        respond = args => args.includes('-hwaccel') ? {success: false, error: 'No device'} : {success: true};
        assert.strictEqual(await trickplay_api.generateForFile(file), false);
        assert.deepStrictEqual(ways(), [[true, true], [false, true]]);

        // It ends well, and has written nothing.
        respond = args => ({success: true, empty: args.includes('-skip_frame')});
        await trickplay_api.generateForFile(file);
        assert.deepStrictEqual(ways(), [[true, true], [false, true], [false, false]]);

        respond = () => ({success: true, empty: true});
        await assert.rejects(trickplay_api.generateForFile(file), /found no pictures/);
        respond = () => ({success: false, error: 'Broken pipe'});
        await assert.rejects(trickplay_api.generateForFile(file), /Broken pipe/);
        // What it had before is still there, and nothing of the attempts.
        assert.strictEqual((await getFile('clip')).trickplay.width, 320);
        assert.strictEqual((await fs.readdir(trickplay_api.folder)).length, 1);
    });

    it('does not hand ffmpeg a path from outside the media folders, nor one of no length', async function() {
        const outside = path.join(media.base, 'elsewhere.mp4');
        await assert.rejects(trickplay_api.generateForFile(await addFile('outside', {path: outside})), /not a regular file inside/);
        transcoding_api.probeMedia = async () => null;
        await assert.rejects(trickplay_api.generateForFile(await addFile('unknown')), /length could not be read/);
        assert.deepStrictEqual(asked, []);
    });

    it('keeps nothing for a file that was moved or deleted meanwhile', async function() {
        const file = await addFile('clip');
        respond = async () => {
            await db_api.updateRecord('files', {uid: 'clip'}, {path: path.join(media.video, 'renamed.mp4')});
            return {success: true};
        };
        await assert.rejects(trickplay_api.generateForFile(file), /changed while/);
        const gone = await addFile('gone');
        respond = async () => {
            await db_api.removeRecord('files', {uid: 'gone'});
            return {success: true};
        };
        await assert.rejects(trickplay_api.generateForFile(gone), /changed while/);
        assert.deepStrictEqual(await fs.readdir(trickplay_api.folder), []);
    });

    it('starts with the newest, and stops when it is switched off', async function() {
        await addFile('old', {registered: 1});
        await addFile('new', {registered: 3});
        await addFile('middle', {registered: 2});
        respond = () => {
            if (asked.length === 2) config_api.setConfigItem('ytdl_enable_trickplay', false);
            return {success: true};
        };
        assert.deepStrictEqual(await trickplay_api.run(), {generated: 2, skipped: 0, failed: 0});
        assert.deepStrictEqual(asked.map(args => path.basename(args[args.indexOf('-i') + 1])), ['new.mp4', 'middle.mp4']);
        assert.strictEqual(await trickplay_api.run(), null, 'nothing is done while it is off');
    });

    it('goes on with a redo that was cut short', async function() {
        for (const uid of ['a', 'b']) await addFile(uid);
        await trickplay_api.run();
        // As a server that stopped half way through leaves it: asked for and switched off, with
        // one of the two done since.
        const cut_at = Date.now() + 1000;
        await setTask({redo_before: cut_at});
        await db_api.updateRecord('files', {uid: 'a'}, {trickplay: {...(await getFile('a')).trickplay, made_at: cut_at + 1}});
        asked = [];
        assert.deepStrictEqual(await trickplay_api.run(), {generated: 1, skipped: 1, failed: 0});
        assert(asked[0].includes(path.join(media.video, 'b.mp4')));
    });

    it('makes them again when the sheets are gone, and counts a file that is gone as failed', async function() {
        const file = await addFile('clip');
        await addFile('here');
        await trickplay_api.run();
        await fs.remove(trickplay_api.folder);
        assert.deepStrictEqual(await trickplay_api.run(), {generated: 2, skipped: 0, failed: 0});
        await fs.remove(file.path);
        assert.deepStrictEqual(await trickplay_api.run(), {generated: 0, skipped: 1, failed: 1});
    });

    it('is one run, however many ask for it at once, and does without a stored task', async function() {
        await addFile('clip');
        await db_api.removeAllRecords('tasks', {key: KEY});
        const [first, second] = await Promise.all([trickplay_api.run(), trickplay_api.run()]);
        assert.strictEqual(first, second);
        assert.strictEqual(asked.length, 1);
    });
});

describe('Which GPU options decode keyframes', function() {
    this.timeout(30000);
    let original_mode, original_ffmpeg, dir;
    beforeEach(async function() {
        original_mode = config_api.getConfigItem('ytdl_transcoding');
        original_ffmpeg = process.env.FFMPEG_PATH;
        dir = await fs.mkdtemp(path.join(require('os').tmpdir(), 'ytdl-gpu-test-'));
    });
    afterEach(async function() {
        if (original_ffmpeg === undefined) delete process.env.FFMPEG_PATH;
        else process.env.FFMPEG_PATH = original_ffmpeg;
        config_api.setConfigItem('ytdl_transcoding', original_mode ?? false);
        await transcoding_api.runFlightTest();
        await fs.remove(dir);
    });
    // Whether ffmpeg passes the checks of the GPU: all of them, or all but the decoder's.
    const useFfmpeg = async (script) => {
        process.env.FFMPEG_PATH = path.join(dir, 'ffmpeg');
        await fs.writeFile(process.env.FFMPEG_PATH, `#!/bin/sh\n${script}\n`, {mode: 0o755});
    };

    it('are those of a GPU that was found to decode, and VAAPI\'s for Quick Sync', async function() {
        await useFfmpeg('exit 0');
        const vaapi = ['-vaapi_device', '/dev/dri/renderD128', '-hwaccel', 'vaapi'];
        for (const [mode, expected] of [['nvenc', ['-hwaccel', 'cuda']], ['vaapi', vaapi], ['qsv', vaapi], ['amf', null], [false, null]]) {
            config_api.setConfigItem('ytdl_transcoding', mode);
            await transcoding_api.runFlightTest();
            assert.deepStrictEqual(transcoding_api.getKeyframeDecodeOptions(), expected, String(mode));
        }
    });

    it('are none for a GPU that only encodes, or before it was tried', async function() {
        await useFfmpeg('case "$*" in *-hwaccel*) exit 1;; esac');
        config_api.setConfigItem('ytdl_transcoding', 'nvenc');
        await transcoding_api.runFlightTest();
        assert.strictEqual(transcoding_api.getStatus().available, true);
        assert.strictEqual(transcoding_api.getKeyframeDecodeOptions(), null);

        await useFfmpeg('exit 0');
        await transcoding_api.runFlightTest();
        config_api.setConfigItem('ytdl_transcoding', 'vaapi');
        assert.strictEqual(transcoding_api.getStatus().mode, 'nvenc');
        assert.strictEqual(transcoding_api.getKeyframeDecodeOptions(), null);
    });
});
