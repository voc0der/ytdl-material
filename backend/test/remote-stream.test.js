const { assert } = require('./test-shared');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { execFileSync } = require('child_process');
const express = require('express');

const downloader_api = require('../downloader');
const logger = require('../logger');
const remote_stream = require('../remote-stream');

const { StreamError } = remote_stream;

function listen(app) {
    return new Promise(resolve => {
        const server = app.listen(0, '127.0.0.1', () => resolve(server));
    });
}

function get(server, route, headers = {}, method = 'GET') {
    const {port} = server.address();
    return new Promise((resolve, reject) => {
        http.get({host: '127.0.0.1', port, path: route, headers, method}, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks)}));
            res.on('error', reject);
        }).on('error', reject);
    });
}

describe('Remote streams', function() {
    let original_lookup;
    let original_delay;
    let original_warn;
    let looked_up;
    let delays;
    let warnings;

    beforeEach(function() {
        original_lookup = downloader_api.getVideoInfoByURL;
        original_delay = remote_stream.delay;
        original_warn = logger.warn;
        looked_up = [];
        delays = [];
        warnings = [];
        remote_stream.delay = async ms => { delays.push(ms); };
        logger.warn = message => { warnings.push(message); };
        remote_stream.stopAll();
    });
    afterEach(function() {
        downloader_api.getVideoInfoByURL = original_lookup;
        remote_stream.delay = original_delay;
        logger.warn = original_warn;
        remote_stream.stopAll();
    });

    function answer(info) {
        downloader_api.getVideoInfoByURL = async (...args) => {
            looked_up.push(args);
            return info;
        };
    }

    const progressive = (overrides = {}) => ({
        id: 'abc', title: 'A clip', uploader: 'Someone', duration: 12, thumbnail: 'https://img.example/abc.jpg',
        webpage_url: 'https://www.youtube.com/watch?v=abc', url: 'https://media.example/abc.mp4', protocol: 'https',
        ext: 'mp4', vcodec: 'avc1.42001E', acodec: 'mp4a.40.2', http_headers: {'User-Agent': 'yt-dlp-agent'},
        ...overrides
    });
    const split = (overrides = {}) => ({
        ...progressive(), url: undefined, protocol: 'https+https',
        requested_formats: [
            {url: 'https://media.example/v.mp4', protocol: 'https', ext: 'mp4', vcodec: 'avc1.64001F', acodec: 'none', http_headers: {'User-Agent': 'v'}},
            {url: 'https://media.example/a.m4a', protocol: 'https', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', http_headers: {'User-Agent': 'a'}}
        ],
        ...overrides
    });

    describe('choosing how to serve a source', function() {
        it('passes one file the browser can play straight through', function() {
            const source = remote_stream.describeSource(progressive());
            assert.strictEqual(source.mode, 'direct');
            assert.strictEqual(source.mime, 'video/mp4');
            assert.strictEqual(source.inputs.length, 1);
        });

        it('serves audio on its own as audio', function() {
            const source = remote_stream.describeSource(progressive({ext: 'm4a', vcodec: 'none'}));
            assert.strictEqual(source.mode, 'direct');
            assert.strictEqual(source.mime, 'audio/mp4');
            assert.strictEqual(source.has_video, false);
        });

        it('remuxes separate video and audio into one MP4', function() {
            const source = remote_stream.describeSource(split());
            assert.strictEqual(source.mode, 'remux');
            assert.strictEqual(source.mime, 'video/mp4');
            assert.deepStrictEqual(source.inputs.map(input => [input.has_video, input.has_audio]), [[true, false], [false, true]]);
        });

        for (const [why, overrides] of [
            ['HLS', {protocol: 'm3u8_native', ext: 'mp4'}],
            ['a container browsers do not play', {ext: 'flv'}],
            ['a live stream', {is_live: true}]
        ]) {
            it(`remuxes ${why}`, function() {
                assert.strictEqual(remote_stream.describeSource(progressive(overrides)).mode, 'remux');
            });
        }

        it('refuses media that is not fetched over HTTP', function() {
            assert.throws(() => remote_stream.describeSource(progressive({url: 'file:///etc/passwd'})), StreamError);
            assert.throws(() => remote_stream.describeSource(split({requested_formats: [{url: 'rtmp://live.example/x'}]})), StreamError);
            assert.throws(() => remote_stream.describeSource(progressive({url: 'https://['})), StreamError);
        });

        it('keeps the headers the source wants, but not cookies or anything that would end a header line', function() {
            const source = remote_stream.describeSource(progressive({http_headers: {
                'User-Agent': 'agent', 'Cookie': 'session=secret', 'X-Injected': 'a\r\nHost: elsewhere', 'Range': 'bytes=0-'
            }}));
            assert.deepStrictEqual(source.inputs[0].headers, {'User-Agent': 'agent'});
        });
    });

    describe('asking yt-dlp', function() {
        it('prefers H.264 and AAC under the height asked for, and never a whole playlist', function() {
            const args = remote_stream.buildResolveArgs({type: 'video', max_height: 720});
            assert.deepStrictEqual(args.slice(0, 5), ['-f', 'bv*+ba/b', '-S', 'res:720,vcodec:h264,acodec:aac', '--no-playlist']);
        });

        it('keeps the height within reason and falls back to 1080p', function() {
            assert.strictEqual(remote_stream.normalizeMaxHeight('99999'), 4320);
            assert.strictEqual(remote_stream.normalizeMaxHeight(10), 144);
            assert.strictEqual(remote_stream.normalizeMaxHeight('best'), 1080);
            assert.strictEqual(remote_stream.normalizeMaxHeight(null), 1080);
        });

        it('asks for the best audio when only audio is wanted', function() {
            assert.deepStrictEqual(remote_stream.buildResolveArgs({type: 'audio'}).slice(0, 4), ['-f', 'ba/b', '-S', 'acodec:aac']);
        });

        it('only takes http and https links', function() {
            assert.strictEqual(remote_stream.normalizeStreamURL(' https://youtu.be/abc '), 'https://youtu.be/abc');
            for (const url of ['ytsearch5:cats', 'file:///etc/passwd', '--exec=rm', '', `https://example.com/${'a'.repeat(3000)}`, 42, null]) {
                assert.strictEqual(remote_stream.normalizeStreamURL(url), null, String(url).slice(0, 40));
            }
        });
    });

    describe('starting a stream', function() {
        it('looks the link up once and returns what the player shows', async function() {
            answer([progressive()]);
            const stream = await remote_stream.create('https://www.youtube.com/watch?v=abc', {max_height: '480'}, 'alice');

            assert.strictEqual(looked_up.length, 1);
            assert.strictEqual(looked_up[0][0], 'https://www.youtube.com/watch?v=abc');
            assert(looked_up[0][1].includes('res:480,vcodec:h264,acodec:aac'));
            assert.deepStrictEqual(looked_up[0][3], {forceYtDlp: true});
            assert.match(stream.id, /^[0-9a-f]{32}$/);
            assert.deepStrictEqual({...stream, id: null}, {
                id: null, title: 'A clip', uploader: 'Someone', thumbnail: 'https://img.example/abc.jpg', duration: 12,
                webpage_url: 'https://www.youtube.com/watch?v=abc', is_live: false, mode: 'direct', type: 'video'
            });
        });

        it('does not start yt-dlp for something that is not a link', async function() {
            answer([progressive()]);
            await assert.rejects(remote_stream.create('ytsearch:cats', {}, 'alice'), error => error.status === 400);
            assert.strictEqual(looked_up.length, 0);
        });

        it('says so when there is nothing to play, or a whole playlist', async function() {
            answer(null);
            await assert.rejects(remote_stream.create('https://example.com/nothing', {}, null), /found nothing to play/);
            answer([progressive(), progressive({id: 'def'})]);
            await assert.rejects(remote_stream.create('https://example.com/list', {}, null), /is a playlist/);
        });

        it('gives a live stream no duration to seek in', async function() {
            answer([progressive({is_live: true})]);
            const stream = await remote_stream.create('https://example.com/live', {}, null);
            assert.strictEqual(stream.duration, null);
            assert.strictEqual(stream.is_live, true);
            assert.strictEqual(stream.mode, 'remux');
        });

        it('waits until the source releases every part, as yt-dlp does before a download', async function() {
            // YouTube refuses the media until the ads before a video would have played.
            const later = Math.ceil(Date.now() / 1000) + 5;
            answer([split({requested_formats: [
                {...split().requested_formats[0], available_at: later},
                {...split().requested_formats[1], available_at: later - 2}
            ]})]);
            const stream = await remote_stream.create('https://www.youtube.com/watch?v=abc', {}, 'alice');

            assert.strictEqual(delays.length, 1);
            assert(delays[0] > 4000 && delays[0] <= 6000, `expected a wait until the later part, got ${delays[0]}ms`);
            assert(remote_stream.getSession(stream.id, 'alice'));
        });

        it('does not wait for media that is already released, or that the source puts no time on', async function() {
            answer([progressive({available_at: Math.floor(Date.now() / 1000) - 1})]);
            await remote_stream.create('https://www.youtube.com/watch?v=abc', {}, 'alice');
            answer([split()]);
            await remote_stream.create('https://www.youtube.com/watch?v=abc', {}, 'alice');
            assert.deepStrictEqual(delays, []);
        });

        it('refuses media held back for longer than a request should be kept waiting', async function() {
            const much_later = Math.ceil((Date.now() + remote_stream.MAX_AVAILABILITY_WAIT_MS) / 1000) + 30;
            answer([progressive({available_at: much_later})]);
            await assert.rejects(remote_stream.create('https://www.youtube.com/watch?v=abc', {}, 'alice'),
                error => error instanceof StreamError && error.status === 503 && /holds this video back/.test(error.message));
            assert.deepStrictEqual(delays, []);
            assert.strictEqual(remote_stream._sessions.size, 0);
        });

        it('keeps a bounded number of streams for each account', async function() {
            answer([progressive()]);
            const first = await remote_stream.create('https://example.com/a', {}, 'alice');
            for (let i = 1; i < remote_stream.MAX_SESSIONS_PER_OWNER; i++) await remote_stream.create('https://example.com/a', {}, 'alice');
            const bobs = await remote_stream.create('https://example.com/a', {}, 'bob');
            assert(remote_stream.getSession(first.id, 'alice'));

            await remote_stream.create('https://example.com/a', {}, 'alice');
            assert.strictEqual(remote_stream.getSession(first.id, 'alice'), null);
            assert(remote_stream.getSession(bobs.id, 'bob'), 'another account\'s streams are not counted');
        });
    });

    describe('remux arguments', function() {
        it('seeks every input, limits ffmpeg to network protocols, and maps each stream once', function() {
            const source = remote_stream.describeSource(split());
            const args = remote_stream.buildRemuxArgs(source, 42.5);
            const inputs = args.reduce((found, arg, index) => arg === '-i' ? [...found, index] : found, []);
            assert.strictEqual(inputs.length, 2);
            for (const index of inputs) {
                const before = args.slice(0, index);
                assert.strictEqual(before[before.lastIndexOf('-protocol_whitelist') + 1], 'http,https,tls,tcp,crypto,httpproxy');
            }
            assert.deepStrictEqual(args.filter((arg, index) => args[index - 1] === '-ss'), ['42.5', '42.5']);
            assert.deepStrictEqual(args.filter((arg, index) => args[index - 1] === '-map'), ['0:v:0?', '1:a:0?']);
            assert.deepStrictEqual(args.filter((arg, index) => args[index - 1] === '-headers'), ['User-Agent: v\r\n', 'User-Agent: a\r\n']);
            assert.deepStrictEqual(args.slice(-9), ['-c', 'copy', '-f', 'mp4', '-use_editlist', '0', '-movflags', 'frag_keyframe+delay_moov+default_base_moof', 'pipe:1']);
            assert(!args.includes('-bsf:a'), 'AAC from an M4A file has no ADTS headers to drop');
        });

        it('drops ADTS headers from AAC that can have them, and asks nothing of other audio', function() {
            const filtered = info => remote_stream.buildRemuxArgs(remote_stream.describeSource(info), 0).includes('aac_adtstoasc');
            const hls_video = {url: 'https://media.example/v.m3u8', protocol: 'm3u8_native', ext: 'mp4', vcodec: 'avc1.640028', acodec: 'none'};
            // How YouTube lists its HLS audio: yt-dlp does not know the codec.
            const hls_audio = {url: 'https://media.example/a.m3u8', protocol: 'm3u8_native', ext: 'mp4', vcodec: 'none'};

            assert(filtered(split({requested_formats: [hls_video, hls_audio]})), 'YouTube\'s HLS');
            assert(filtered(progressive({protocol: 'm3u8_native'})), 'HLS with AAC');
            assert(filtered(progressive({protocol: 'https', ext: 'ts', acodec: undefined})), 'MPEG-TS of an unknown codec');
            assert(filtered(split({requested_formats: [hls_video, {...hls_audio, protocol: 'https', ext: 'aac', acodec: 'aac'}]})), 'an AAC file');

            assert(!filtered(split()), 'AAC in M4A');
            assert(!filtered(progressive({protocol: 'm3u8_native', acodec: 'opus'})), 'HLS with Opus');
            assert(!filtered(progressive({protocol: 'm3u8_native', acodec: 'mp3'})), 'HLS with MP3');
            assert(!filtered(progressive({protocol: 'https', ext: 'mkv', acodec: undefined})), 'an unknown codec where AAC has no headers');
            assert(!filtered(split({requested_formats: [hls_video, {...hls_audio, vcodec: 'none', acodec: 'none'}]})), 'no audio');
            // One filter covers every audio stream, and would refuse the Opus.
            assert(!filtered(split({requested_formats: [{...hls_video, acodec: 'opus'}, hls_audio]})), 'AAC beside Opus');
        });

        it('does not seek from the start, and fragments audio on its own by time', function() {
            const audio = remote_stream.describeSource(progressive({protocol: 'm3u8_native', vcodec: 'none'}));
            const args = remote_stream.buildRemuxArgs(audio, 0);
            assert(!args.includes('-ss'));
            assert.strictEqual(args[args.indexOf('-frag_duration') + 1], '1000000');
            assert.deepStrictEqual(args.filter((arg, index) => args[index - 1] === '-map'), ['0:a:0?']);
        });
    });

    describe('serving', function() {
        this.timeout(30000);
        let dir;
        let source_server;
        let app_server;
        let source_requests;
        let source_status;

        before(function() {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdl-remote-stream-'));
            // Separate video and audio, the way YouTube serves anything above 360p.
            execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=d=4:s=160x90:r=10',
                '-c:v', 'mpeg4', '-g', '10', path.join(dir, 'video.mp4')]);
            execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=d=4',
                '-c:a', 'aac', path.join(dir, 'audio.m4a')]);
            // The audio again as HLS in MPEG-TS segments, which is how YouTube's HLS formats come:
            // AAC there has an ADTS header on every frame.
            execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=d=4',
                '-c:a', 'aac', '-f', 'hls', '-hls_time', '1', '-hls_playlist_type', 'vod',
                '-hls_segment_filename', path.join(dir, 'audio%d.ts'), path.join(dir, 'audio.m3u8')]);
        });
        after(function() {
            fs.rmSync(dir, {recursive: true, force: true});
        });

        beforeEach(async function() {
            source_requests = [];
            source_status = null;
            const source_app = express();
            source_app.use((req, res, next) => {
                source_requests.push({path: req.path, headers: req.headers});
                if (source_status) {
                    res.sendStatus(source_status);
                    return;
                }
                next();
            });
            source_app.use(express.static(dir));
            source_server = await listen(source_app);

            const app = express();
            app.use((req, res, next) => {
                req.user = req.headers['x-user'] ? {uid: req.headers['x-user']} : null;
                next();
            });
            app.get('/api/streamRemote/:id', remote_stream.serve);
            app_server = await listen(app);
        });
        afterEach(async function() {
            await new Promise(resolve => source_server.close(resolve));
            await new Promise(resolve => app_server.close(resolve));
        });

        const sourceURL = file => `http://127.0.0.1:${source_server.address().port}/${file}`;

        async function startDirect(owner = 'alice') {
            answer([progressive({url: sourceURL('video.mp4'), protocol: 'http'})]);
            return remote_stream.create('https://example.com/watch', {}, owner);
        }

        it('passes a Range request through to the source, with the headers yt-dlp gave', async function() {
            const stream = await startDirect();
            const size = fs.statSync(path.join(dir, 'video.mp4')).size;
            const res = await get(app_server, `/api/streamRemote/${stream.id}`, {'x-user': 'alice', Range: 'bytes=0-99'});

            assert.strictEqual(res.status, 206);
            assert.strictEqual(res.headers['content-type'], 'video/mp4');
            assert.strictEqual(res.headers['content-range'], `bytes 0-99/${size}`);
            assert.strictEqual(res.headers['accept-ranges'], 'bytes');
            assert.strictEqual(res.body.length, 100);
            assert.deepStrictEqual(res.body, fs.readFileSync(path.join(dir, 'video.mp4')).subarray(0, 100));
            assert.strictEqual(source_requests[0].headers['user-agent'], 'yt-dlp-agent');
            assert.strictEqual(source_requests[0].headers.range, 'bytes=0-99');
        });

        it('answers another account, and nobody, as if the stream did not exist', async function() {
            const stream = await startDirect('alice');
            assert.strictEqual((await get(app_server, `/api/streamRemote/${stream.id}`, {'x-user': 'mallory'})).status, 404);
            assert.strictEqual((await get(app_server, `/api/streamRemote/${stream.id}`)).status, 404);
            assert.strictEqual((await get(app_server, '/api/streamRemote/nope', {'x-user': 'alice'})).status, 404);
            assert.strictEqual(source_requests.length, 0);
        });

        it('lets a stream go once its links would have expired', async function() {
            const stream = await startDirect();
            remote_stream._sessions.get(stream.id).created -= remote_stream.SESSION_TTL_MS;
            const res = await get(app_server, `/api/streamRemote/${stream.id}`, {'x-user': 'alice'});
            assert.strictEqual(res.status, 410);
            assert.strictEqual(remote_stream.getSession(stream.id, 'alice'), null);
        });

        it('says the source refused rather than passing its error page on', async function() {
            const stream = await startDirect();
            source_status = 403;
            const res = await get(app_server, `/api/streamRemote/${stream.id}`, {'x-user': 'alice'});
            assert.strictEqual(res.status, 502);
            assert.match(res.body.toString(), /refused the stream/);
        });

        it('passes on that a range is past the end, with the size to ask within', async function() {
            const stream = await startDirect();
            const size = fs.statSync(path.join(dir, 'video.mp4')).size;
            const res = await get(app_server, `/api/streamRemote/${stream.id}`, {'x-user': 'alice', Range: `bytes=${size}-`});

            assert.strictEqual(res.status, 416);
            assert.strictEqual(res.headers['content-range'], `bytes */${size}`);
            assert.strictEqual(res.body.length, 0);
        });

        it('answers HEAD with what a GET would send, and no media', async function() {
            const direct = await startDirect();
            const size = fs.statSync(path.join(dir, 'video.mp4')).size;
            const direct_res = await get(app_server, `/api/streamRemote/${direct.id}`, {'x-user': 'alice'}, 'HEAD');
            assert.strictEqual(direct_res.status, 200);
            assert.strictEqual(direct_res.headers['content-length'], String(size));
            assert.strictEqual(direct_res.body.length, 0);

            answer([split()]);
            const remuxed = await remote_stream.create('https://example.com/watch', {}, 'alice');
            const remuxed_res = await get(app_server, `/api/streamRemote/${remuxed.id}`, {'x-user': 'alice'}, 'HEAD');
            assert.strictEqual(remuxed_res.status, 200);
            assert.strictEqual(remuxed_res.headers['content-type'], 'video/mp4');
            assert.strictEqual(remuxed_res.headers['accept-ranges'], 'none');
            assert.strictEqual(remote_stream._remuxes.size, 0, 'ffmpeg is not started to answer HEAD');
        });

        it('says when the source cannot be reached', async function() {
            const closed = await listen(express());
            const {port} = closed.address();
            await new Promise(resolve => closed.close(resolve));
            answer([progressive({url: `http://127.0.0.1:${port}/video.mp4`, protocol: 'http'})]);
            const stream = await remote_stream.create('https://example.com/watch', {}, 'alice');

            const res = await get(app_server, `/api/streamRemote/${stream.id}`, {'x-user': 'alice'});

            assert.strictEqual(res.status, 502);
            assert.strictEqual(res.body.toString(), 'Could not reach the source.');
            assert.strictEqual(warnings.length, 1);
            assert.match(warnings[0], new RegExp(`^Stream ${stream.id}: could not reach the source: `));
        });

        it('cuts the viewer off when the source stops partway, rather than passing off half a video as all of it', async function() {
            const half = await listen(express().use((req, res) => {
                res.writeHead(200, {'Content-Length': 1000});
                res.write(Buffer.alloc(500), () => setTimeout(() => res.destroy(), 20));
            }));
            try {
                answer([progressive({url: `http://127.0.0.1:${half.address().port}/video.mp4`, protocol: 'http'})]);
                const stream = await remote_stream.create('https://example.com/watch', {}, 'alice');

                await assert.rejects(get(app_server, `/api/streamRemote/${stream.id}`, {'x-user': 'alice'}));

                assert.strictEqual(warnings.length, 1);
                assert.match(warnings[0], new RegExp(`^Stream ${stream.id}: the source stopped sending: `));
            } finally {
                await new Promise(resolve => half.close(resolve));
            }
        });

        it('starts nothing more in a response something else has already begun', async function() {
            const ended = [];
            await remote_stream.serve({params: {id: 'nope'}, headers: {}, user: null}, {
                headersSent: true, end: (...args) => ended.push(args), status() { assert.fail('the status has been sent'); }
            });
            assert.deepStrictEqual(ended, [[]]);
        });

        it('remuxes separate video and audio into a fragmented MP4, from where it was asked to start', async function() {
            answer([split({duration: 4, requested_formats: [
                {url: sourceURL('video.mp4'), protocol: 'http', ext: 'mp4', vcodec: 'mp4v', acodec: 'none'},
                {url: sourceURL('audio.m4a'), protocol: 'http', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2'}
            ]})]);
            const stream = await remote_stream.create('https://example.com/watch', {}, 'alice');
            assert.strictEqual(stream.mode, 'remux');

            const res = await get(app_server, `/api/streamRemote/${stream.id}?start=2`, {'x-user': 'alice'});
            assert.strictEqual(res.status, 200);
            assert.strictEqual(res.headers['content-type'], 'video/mp4');
            assert.strictEqual(res.headers['accept-ranges'], 'none');
            assert.strictEqual(res.body.subarray(4, 8).toString(), 'ftyp');
            assert(res.body.includes('moof'), 'expected movie fragments');
            const output = path.join(dir, 'out.mp4');
            fs.writeFileSync(output, res.body);
            const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', output]).toString().trim().split('\n');
            assert.deepStrictEqual(streams.sort(), ['audio', 'video']);
            const duration = parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', output]).toString());
            assert(duration > 1 && duration < 3.5, `expected about the last two seconds, got ${duration}`);
            assert.strictEqual(remote_stream._remuxes.size, 0, 'ffmpeg is forgotten once it is done');
            assert.deepStrictEqual(warnings, []);
        });

        it('remuxes HLS audio with ADTS headers into an MP4 a browser can decode', async function() {
            answer([split({duration: 4, requested_formats: [
                {url: sourceURL('video.mp4'), protocol: 'http', ext: 'mp4', vcodec: 'mp4v', acodec: 'none'},
                // As yt-dlp lists YouTube's HLS audio, without a codec.
                {url: sourceURL('audio.m3u8'), protocol: 'm3u8_native', ext: 'mp4', vcodec: 'none'}
            ]})]);
            const stream = await remote_stream.create('https://example.com/watch', {}, 'alice');

            const res = await get(app_server, `/api/streamRemote/${stream.id}`, {'x-user': 'alice'});
            assert.strictEqual(res.status, 200);
            const output = path.join(dir, 'out-hls.mp4');
            fs.writeFileSync(output, res.body);
            const probe = args => execFileSync('ffprobe', ['-v', 'error', ...args, '-of', 'csv=p=0', output]).toString().trim();
            // The AAC config the index carries for the decoder; without it the profile is unknown.
            assert.strictEqual(probe(['-select_streams', 'a', '-show_entries', 'stream=codec_name,profile']), 'aac,LC');
            const duration = parseFloat(probe(['-show_entries', 'format=duration']));
            assert(duration > 3.5, `expected all four seconds, got ${duration}`);
            assert.deepStrictEqual(warnings, []);
        });

        it('logs why ffmpeg could not remux, without the source\'s links', async function() {
            answer([split({duration: 4, requested_formats: [
                {url: sourceURL('video.mp4'), protocol: 'http', ext: 'mp4', vcodec: 'mp4v', acodec: 'none'},
                {url: sourceURL('audio.m4a'), protocol: 'http', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2'}
            ]})]);
            const stream = await remote_stream.create('https://example.com/watch', {}, 'alice');
            // How YouTube answers before the ads in front of a video would have played.
            source_status = 403;

            const res = await get(app_server, `/api/streamRemote/${stream.id}`, {'x-user': 'alice'});
            assert.strictEqual(res.body.length, 0);
            // ffmpeg ending its output ends the response a moment before ffmpeg itself is done.
            for (let i = 0; i < 100 && warnings.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 20));
            assert.strictEqual(warnings.length, 1);
            assert.match(warnings[0], new RegExp(`^Stream ${stream.id}: ffmpeg stopped: .*403`));
            assert.doesNotMatch(warnings[0], /https?:\/\//);
        });
    });

    describe('remux limits', function() {
        let children;
        let original_spawn;

        beforeEach(function() {
            children = [];
            original_spawn = remote_stream.spawnFfmpeg;
            remote_stream.spawnFfmpeg = args => {
                const child = Object.assign(new EventEmitter(), {
                    args, stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, killed_with: null,
                    kill(signal) {
                        this.killed_with = signal;
                        this.signalCode = signal;
                        this.emit('close', null, signal);
                    }
                });
                children.push(child);
                return child;
            };
        });
        afterEach(function() {
            remote_stream.spawnFfmpeg = original_spawn;
        });

        function response() {
            return Object.assign(new PassThrough(), {
                headersSent: false, destroyed: false,
                writeHead() { this.headersSent = true; },
                set() { return this; }, status() { return this; }, type() { return this; }, send() { return this; }
            });
        }

        it('stops an account\'s oldest stream rather than running more than a few at once', async function() {
            answer([split()]);
            const stream = await remote_stream.create('https://example.com/watch', {}, 'alice');
            for (let i = 0; i <= remote_stream.MAX_REMUXES_PER_OWNER; i++) {
                await remote_stream.serve({params: {id: stream.id}, query: {start: String(i)}, headers: {}, method: 'GET', user: {uid: 'alice'}}, response());
            }
            assert.deepStrictEqual(children.map(child => child.killed_with), ['SIGKILL', null, null, null]);
            assert.strictEqual(remote_stream._remuxes.size, remote_stream.MAX_REMUXES_PER_OWNER);
            assert.deepStrictEqual(warnings, [], 'a stream stopped to make room did not fail');
        });

        it('turns a stream away once the whole server is playing as many as it will', async function() {
            answer([split()]);
            const refusals = [];
            let served = 0;
            for (let i = 0; i < 100 && refusals.length === 0; i++) {
                const owner = `viewer-${i}`;
                const stream = await remote_stream.create('https://example.com/watch', {}, owner);
                const res = Object.assign(response(), {
                    set(name, value) { refusals.push([name, value]); return this; },
                    status(status) { refusals.push(status); return this; }
                });
                await remote_stream.serve({params: {id: stream.id}, query: {}, headers: {}, method: 'GET', user: {uid: owner}}, res);
                if (refusals.length === 0) served++;
            }
            assert.deepStrictEqual(refusals, [['Retry-After', '10'], 503]);
            assert(served > remote_stream.MAX_REMUXES_PER_OWNER);
            assert.strictEqual(children.length, served, 'no ffmpeg is started for the one turned away');
        });

        it('ends the response when ffmpeg cannot be started, or fails to', async function() {
            const original_error = logger.error;
            const errors = [];
            logger.error = message => errors.push(message);
            try {
                answer([split()]);
                const stream = await remote_stream.create('https://example.com/watch', {}, 'alice');
                const play = async () => {
                    const res = response();
                    await remote_stream.serve({params: {id: stream.id}, query: {}, headers: {}, method: 'GET', user: {uid: 'alice'}}, res);
                    return res;
                };

                const failing = await play();
                assert.strictEqual(remote_stream._remuxes.size, 1);
                children[0].emit('error', new Error('spawn ffmpeg ENOENT'));
                assert.strictEqual(failing.writableEnded, true);
                assert.strictEqual(remote_stream._remuxes.size, 0);

                remote_stream.spawnFfmpeg = () => { throw new Error('spawn E2BIG'); };
                assert.strictEqual((await play()).writableEnded, true);
                assert.strictEqual(remote_stream._remuxes.size, 0);

                assert.deepStrictEqual(errors, [
                    `Stream ${stream.id}: ffmpeg failed: spawn ffmpeg ENOENT`,
                    `Stream ${stream.id}: could not start ffmpeg: spawn E2BIG`
                ]);
            } finally {
                logger.error = original_error;
            }
        });

        it('stops ffmpeg when the viewer goes away', async function() {
            answer([split()]);
            const stream = await remote_stream.create('https://example.com/watch', {}, 'alice');
            const res = response();
            await remote_stream.serve({params: {id: stream.id}, query: {}, headers: {}, method: 'GET', user: {uid: 'alice'}}, res);
            res.emit('close');
            assert.strictEqual(children[0].killed_with, 'SIGKILL');
            assert.strictEqual(remote_stream._remuxes.size, 0);
            assert.deepStrictEqual(warnings, [], 'a stream nobody watches any more did not fail');
        });

        it('logs the first thing ffmpeg complained about, not only how it ended', async function() {
            answer([split()]);
            const stream = await remote_stream.create('https://example.com/watch', {}, 'alice');
            await remote_stream.serve({params: {id: stream.id}, query: {}, headers: {}, method: 'GET', user: {uid: 'alice'}}, response());
            children[0].stderr.write('[mp4 @ 0x1] Malformed AAC bitstream detected: use the audio bitstream filter \'aac_adtstoasc\'\n');
            children[0].stderr.write('[out#0/mp4 @ 0x2] Error muxing a packet\n');
            children[0].stderr.write('[out#0/mp4 @ 0x2] Error writing trailer: Operation not permitted\n');
            await new Promise(resolve => setImmediate(resolve));
            children[0].emit('close', 255, null);
            assert.deepStrictEqual(warnings, [`Stream ${stream.id}: ffmpeg stopped: [mp4 @ 0x1] Malformed AAC bitstream detected: use the audio bitstream filter 'aac_adtstoasc' (then: [out#0/mp4 @ 0x2] Error writing trailer: Operation not permitted)`]);
        });

        it('starts no later than a second before the end', async function() {
            answer([split({duration: 30})]);
            const stream = await remote_stream.create('https://example.com/watch', {}, 'alice');
            await remote_stream.serve({params: {id: stream.id}, query: {start: '500'}, headers: {}, method: 'GET', user: {uid: 'alice'}}, response());
            assert.strictEqual(children[0].args[children[0].args.indexOf('-ss') + 1], '29');
        });
    });
});
