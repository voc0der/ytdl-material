const assert = require('assert');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const {execFileSync} = require('child_process');
const {startApp, addSampleMedia} = require('./helpers/app-process');

const ffmpeg_binary = process.env.FFMPEG_PATH || 'ffmpeg';

/*************************************************
 * ffmpeg with an Nvidia GPU, as far as the server
 * can tell. It writes down what it is asked, passes
 * the checks of the GPU's encoder and decoder, and
 * decodes without the GPU what it is told to decode
 * on it, other than one file, which that GPU cannot.
 * Another gives it no pictures from its keyframes,
 * which with the real one depends on its version.
 ************************************************/
const FFMPEG_WITH_GPU = `#!/bin/sh
echo "$*" >> "$FAKE_FFMPEG_LOG"
case "$*" in
    *h264_nvenc*) exit 0;;
    *"-hwaccel cuda"*bob-clip*) echo 'No decoder surfaces left' >&2; exit 1;;
    *"-skip_frame nokey"*alice-other*) exit 0;;
esac
for argument; do
    shift
    case "$argument" in -hwaccel|cuda) ;; *) set -- "$@" "$argument";; esac
done
exec "$REAL_FFMPEG" "$@"
`;

describe('Trickplay on a running server', function() {
    this.timeout(60000);
    let app, tools, log_path;
    const tokens = {};
    const files = {};
    const as = (uid, route) => app.api.post(route).query({jwt: tokens[uid]});
    const sheet = (query, uid = null) => app.api.get('/api/trickplay').query({...(uid && {jwt: tokens[uid]}), ...query});
    const folders = async () => (await fs.pathExists(path.join(app.root, 'appdata', 'trickplay')))
        ? (await fs.readdir(path.join(app.root, 'appdata', 'trickplay'))).sort() : [];
    // What ffmpeg was asked to make images with since the last time.
    const runs = async () => {
        const lines = (await fs.readFile(log_path, 'utf8')).split('\n').filter(line => line.includes('tile='));
        await fs.writeFile(log_path, '');
        return lines;
    };

    const task = async () => (await as('admin', '/api/getTasks').expect(200)).body.tasks.find(({key}) => key === 'generate_trickplay');
    async function run(options = null) {
        if (options) {
            await as('admin', '/api/updateTaskOptions').send({task_key: 'generate_trickplay', new_options: {...(await task()).options, ...options}}).expect(200);
        }
        assert.deepStrictEqual((await as('admin', '/api/runTask').send({task_key: 'generate_trickplay'}).expect(200)).body, {success: true});
        for (let i = 0; i < 600; i++) {
            const now = await task();
            if (!now.running) return now;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw new Error('the task did not finish');
    }

    async function refresh() {
        for (const uid of ['alice', 'bob']) {
            for (const kind of ['mp4s', 'mp3s']) {
                const route = kind === 'mp4s' ? '/api/getMp4s' : '/api/getMp3s';
                for (const file of (await app.api.get(route).query({jwt: tokens[uid]}).expect(200)).body[kind]) files[file.title] = file;
            }
        }
    }

    async function setExtra(values) {
        const config_file = (await app.api.get('/api/config').query({jwt: tokens.admin}).expect(200)).body.config_file;
        Object.assign(config_file.YtdlMaterial.Extra, values);
        await as('admin', '/api/setConfig').send({new_config_file: config_file}).expect(200);
    }

    before(async function() {
        tools = await fs.mkdtemp(path.join(os.tmpdir(), 'ytdl-trickplay-test-'));
        log_path = path.join(tools, 'ffmpeg.log');
        await fs.writeFile(log_path, '');
        await fs.writeFile(path.join(tools, 'ffmpeg'), FFMPEG_WITH_GPU, {mode: 0o755});
        app = await startApp({env: {
            ytdl_multi_user_mode: 'true', ytdl_max_concurrent_downloads: '0', ytdl_enable_trickplay: 'true', ytdl_trickplay_quality: '4',
            ytdl_transcoding: 'nvenc', FFMPEG_PATH: path.join(tools, 'ffmpeg'), REAL_FFMPEG: ffmpeg_binary, FAKE_FFMPEG_LOG: log_path
        }});
        for (const uid of ['admin', 'alice', 'bob']) {
            await app.api.post('/api/auth/register').send({userid: uid, username: uid, password: `${uid}-password`}).expect(200);
            tokens[uid] = (await app.api.post('/api/auth/login').send({username: uid, password: `${uid}-password`}).expect(200)).body.token;
        }
        // Nine seconds, upright, with a keyframe every two.
        const clip = await addSampleMedia(path.join(app.media.users, 'alice', 'video'), {name: 'alice-clip', info: {id: 'alice-clip', title: 'clip'}});
        execFileSync(ffmpeg_binary, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=10:duration=9',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '20', clip], {stdio: 'pipe'});
        await addSampleMedia(path.join(app.media.users, 'alice', 'video'), {name: 'alice-other', info: {id: 'alice-other', title: 'other'}});
        await addSampleMedia(path.join(app.media.users, 'alice', 'audio'), {type: 'audio', name: 'alice-song', info: {id: 'alice-song', title: 'song'}});
        await fs.copy(clip, await addSampleMedia(path.join(app.media.users, 'bob', 'video'), {name: 'bob-clip', info: {id: 'bob-clip', title: 'bob'}}));
        await as('admin', '/api/runTask').send({task_key: 'missing_db_records'}).expect(200);
        await refresh();
        assert.deepStrictEqual(Object.keys(files).sort(), ['bob', 'clip', 'other', 'song']);
        // The check of the GPU goes on after the server has started.
        for (let i = 0; i < 200 && !/Decoding will use the GPU/.test(app.output()); i++) await new Promise(resolve => setTimeout(resolve, 50));
    });
    after(async function() {
        if (app) await app.stop();
        await fs.remove(tools);
    });

    it('has none until the task runs, which by default is only when asked to', async function() {
        const {title, schedule, options, result} = await task();
        assert.deepStrictEqual({title, schedule, options, result}, {title: 'Trickplay', schedule: null,
            options: {auto_confirm: false, redo_all: false, delete_all: false}, result});
        assert(!files.clip.trickplay);
        await sheet({uid: files.clip.uid, sheet: 0}, 'alice').expect(404);
    });

    it('makes the images of every video, on the GPU where that can decode it', async function() {
        await runs();
        const {result, error} = await run();

        assert.deepStrictEqual({result, error}, {result: {generated: 3, skipped: 0, failed: 0}, error: null});
        await refresh();
        const {made_at, source_size, source_modified, ...shown} = files.clip.trickplay;
        assert.deepStrictEqual(shown, {interval: 2, count: 5, columns: 5, rows: 1, width: 180, height: 320});
        assert(made_at > Date.now() - 60000 && source_size > 0 && source_modified > 0);
        assert.deepStrictEqual([files.other.trickplay.count, files.other.trickplay.width, files.other.trickplay.height], [1, 320, 240]);
        assert(!files.song.trickplay);

        const asked = await runs();
        const of = name => asked.filter(line => line.includes(name));
        assert.strictEqual(of('alice-clip').length, 1);
        assert(/-hwaccel cuda -skip_frame nokey -i \S*alice-clip\.mp4 /.test(of('alice-clip')[0]), of('alice-clip')[0]);
        assert(of('alice-clip')[0].includes('-q:v 20 '), 'quality 4 of 10');
        // The GPU turned bob's down, and the CPU decoded it instead.
        assert.deepStrictEqual(of('bob-clip').map(line => line.includes('-hwaccel')), [true, false]);
        // Its keyframes gave no picture, so in the end every frame was looked at.
        assert.deepStrictEqual(of('alice-other').map(line => line.includes('-skip_frame')), [true, true, false]);
        assert(/3 video\(s\), 1 of them on the GPU/.test(app.output()));
        assert.strictEqual((await folders()).length, 3);
    });

    it('serves a sheet to whoever may watch the video', async function() {
        const wanted = {uid: files.clip.uid, sheet: 0};
        const {body, headers} = await sheet(wanted, 'alice').expect(200);
        assert.strictEqual(headers['content-type'], 'image/jpeg');
        assert.deepStrictEqual([...body.subarray(0, 2)], [0xff, 0xd8]);

        await sheet(wanted, 'bob').expect(404);
        await sheet(wanted).expect(401);
        await as('alice', '/api/setLibrarySharing').send({enabled: true}).expect(200);
        await sheet({...wanted, library: 'alice'}, 'bob').expect(200);
        await as('alice', '/api/setLibrarySharing').send({enabled: false}).expect(200);
        await sheet({...wanted, library: 'alice'}, 'bob').expect(403);

        await as('admin', '/api/updateUser').send({change_object: {uid: 'bob', shadow: {target_uid: 'alice', access: 'read_only'}}}).expect(200);
        await sheet(wanted, 'bob').expect(200);
        await as('admin', '/api/updateUser').send({change_object: {uid: 'bob', shadow: null}}).expect(200);
    });

    it('opens on a share link, for what was shared alone', async function() {
        await sheet({uuid: 'alice', uid: files.clip.uid, sheet: 0}).expect(401);
        await as('alice', '/api/enableSharing').send({uid: files.clip.uid, is_playlist: false}).expect(200);
        const {new_playlist} = (await as('alice', '/api/createPlaylist').send({playlistName: 'list', uids: [files.other.uid]}).expect(200)).body;
        await as('alice', '/api/enableSharing').send({uid: new_playlist.id, is_playlist: true}).expect(200);

        await sheet({uuid: 'alice', uid: files.clip.uid, sheet: 0}).expect(200);
        await sheet({uuid: 'alice', uid: files.other.uid, sheet: 0}).expect(401);
        await sheet({uuid: 'alice', uid: files.other.uid, playlist_id: new_playlist.id, sheet: 0}).expect(200);
        await sheet({uuid: 'bob', uid: files.bob.uid, sheet: 0}).expect(401);
        // On a playlist's link that names no file.
        await sheet({uuid: 'alice', playlist_id: new_playlist.id, sheet: 0}).expect(404);
    });

    it('has nothing by another number, or for what is not a file', async function() {
        for (const number of [1, 99, -1, '0.5', '../0', 'x', '', '00000000']) await sheet({uid: files.clip.uid, sheet: number}, 'alice').expect(404);
        await sheet({uid: files.clip.uid}, 'alice').expect(404);
        for (const uid of ['no-such-file', '', files.song.uid]) await sheet({uid, sheet: 0}, 'alice').expect(404);
        await app.api.get(`/api/trickplay?uid[$ne]=x&sheet=0&jwt=${tokens.alice}`).expect(404);
    });

    it('leaves alone what is done, and does again what changed', async function() {
        await runs();
        assert.deepStrictEqual((await run()).result, {generated: 0, skipped: 3, failed: 0});
        assert.deepStrictEqual(await runs(), []);

        const before = files.other.trickplay;
        await fs.utimes(files.other.path, new Date(1600000000000), new Date(1600000000000));
        assert.deepStrictEqual((await run()).result, {generated: 1, skipped: 2, failed: 0});
        await refresh();
        assert.strictEqual(files.other.trickplay.source_modified, 1600000000);
        assert(files.other.trickplay.made_at > before.made_at);
    });

    it('does all of them again once when asked to', async function() {
        const before = files.clip.trickplay.made_at;
        const {result, options} = await run({redo_all: true});

        assert.deepStrictEqual(result, {generated: 3, skipped: 0, failed: 0});
        assert.strictEqual(options.redo_all, false);
        await refresh();
        assert(files.clip.trickplay.made_at > before);
        assert.deepStrictEqual((await run()).result, {generated: 0, skipped: 3, failed: 0});
    });

    it('deletes all of them once when asked to, and makes none', async function() {
        const {result, options} = await run({delete_all: true});

        assert.deepStrictEqual(result, {deleted: 3});
        assert.strictEqual(options.delete_all, false);
        assert.deepStrictEqual(await folders(), []);
        await refresh();
        assert(!files.clip.trickplay);
        await sheet({uid: files.clip.uid, sheet: 0}, 'alice').expect(404);
        assert.deepStrictEqual((await run()).result, {generated: 3, skipped: 0, failed: 0});
    });

    it('with both on, deletes them and then makes them again', async function() {
        const {result, options} = await run({delete_all: true, redo_all: true});

        assert.deepStrictEqual(result, {deleted: 3, generated: 3, skipped: 0, failed: 0});
        assert.deepStrictEqual([options.delete_all, options.redo_all], [false, false]);
        assert.strictEqual((await folders()).length, 3);
    });

    it('deletes a video\'s images with it, and clears away what else is left over', async function() {
        await as('bob', '/api/deleteFile').send({uid: files.bob.uid}).expect(200);
        const left = await folders();
        assert.strictEqual(left.length, 2);

        const folder = path.join(app.root, 'appdata', 'trickplay');
        await fs.outputFile(path.join(folder, 'cut-short.new', '0.jpg'), 'x');
        await fs.outputFile(path.join(folder, 'stray.jpg'), 'x');
        assert.deepStrictEqual((await run()).result, {generated: 0, skipped: 2, failed: 0});
        assert.deepStrictEqual(await folders(), left);
    });

    it('says how many it could not make, and fails only when it could make none', async function() {
        await fs.writeFile(files.other.path, 'not a video');
        const some = await run();
        assert.deepStrictEqual([some.result, some.error], [{generated: 0, skipped: 1, failed: 1}, null]);

        await fs.writeFile(files.clip.path, 'nor is this');
        const none = await run();
        assert.deepStrictEqual(none.result, {generated: 0, skipped: 0, failed: 2});
        assert.match(none.error, /could not be made for any of 2 video/);
    });

    it('is neither listed, run nor served while it is off', async function() {
        await sheet({uid: files.clip.uid, sheet: 0}, 'alice').expect(200);
        await setExtra({enable_trickplay: false});
        assert.strictEqual(await task(), undefined);
        assert.strictEqual((await as('admin', '/api/runTask').send({task_key: 'generate_trickplay'}).expect(200)).body.success, false);
        await sheet({uid: files.clip.uid, sheet: 0}, 'alice').expect(404);
    });
});
