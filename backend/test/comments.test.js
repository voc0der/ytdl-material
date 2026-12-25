const {assert, fs, path, db_api, config_api, youtubedl_api, downloader_api, useTemporaryMediaRoots} = require('./test-shared');
const comments_api = require('../comments');
const logger = require('../logger');
const media_sidecar = require('../media-sidecar');
const tasks_api = require('../tasks');

const raw = (id, overrides = {}) => ({id, parent: 'root', text: `Comment ${id}`, author: `@${id}`, like_count: 1, ...overrides});
const many = (count, prefix = 'c') => Array.from({length: count}, (_, i) => raw(`${prefix}${i}`));

describe('Comments', function() {
    let media, calls, respond, original_run;
    // What yt-dlp prints for a video, answered in the shape runYoutubeDL resolves with.
    const info = comments => ({parsed_output: [comments === undefined ? {id: 'video'} : {id: 'video', comments}], err: ''});
    const settings = (overrides = {}) => {
        media?.restore();
        media = useTemporaryMediaRoots({ytdl_enable_comments: true, ytdl_allow_interactive_comment_scroll: true,
            ytdl_auto_retrieve_comments: true, ytdl_use_cookies: false, ytdl_custom_args: '', ytdl_multi_user_mode: false, ...overrides});
    };
    const setOptions = async (options = {}) => {
        await db_api.removeAllRecords('tasks', {key: 'retrieve_comments'});
        await db_api.insertRecordIntoTable('tasks', {key: 'retrieve_comments', options: {...comments_api.DEFAULT_OPTIONS, ...options}});
    };
    const sidecar = file => `${file.path.slice(0, -4)}.info.json`;
    const saved = async file => (await fs.readJSON(sidecar(file))).ytdl_material?.comments;
    const ids = cache => cache.items.map(comment => comment.id);
    const limitOf = call => Number(/max_comments=(\d+)/.exec(call.args.join(' '))[1]);

    async function addFile(name = 'clip', overrides = {}) {
        const file = {uid: name, id: name, title: 'A clip', isAudio: false, url: `https://www.youtube.com/watch?v=${name}`,
            path: path.join(media.video, `${name}.mp4`), ...overrides};
        await fs.writeFile(file.path, 'media');
        await db_api.insertRecordIntoTable('files', {...file});
        return file;
    }

    async function retrieve(file, page = 1) {
        const {finished} = await comments_api.retrieve(file, page);
        await finished;
        return comments_api.getStatus(file.uid, page);
    }

    beforeEach(async function() {
        settings();
        calls = [];
        respond = () => info(many(3));
        original_run = youtubedl_api.runYoutubeDL;
        youtubedl_api.runYoutubeDL = async (url, args, handler, fork) => {
            const call = {url, args, fork};
            calls.push(call);
            return {child_process: null, callback: Promise.resolve(respond(call))};
        };
        await db_api.removeAllRecords('files');
        await setOptions();
    });

    afterEach(async function() {
        youtubedl_api.runYoutubeDL = original_run;
        await db_api.removeAllRecords('files');
        await db_api.removeAllRecords('tasks', {key: 'retrieve_comments'});
        media?.restore();
        media = null;
    });

    describe('asking yt-dlp', function() {
        it('asks for Top comments, which yt-dlp does not do on its own', async function() {
            const args = await comments_api.buildArgs({limit: 100, include_threads: true});

            assert.strictEqual(args[args.indexOf('--extractor-args') + 1], 'youtube:comment_sort=top;max_comments=100,all,all,10');
            for (const flag of ['--skip-download', '--write-comments', '--dump-single-json', '--no-playlist']) assert(args.includes(flag), flag);
        });

        it('leaves replies out when threads are not wanted', async function() {
            const args = await comments_api.buildArgs({limit: 25, include_threads: false});

            assert.strictEqual(args[args.indexOf('--extractor-args') + 1], 'youtube:comment_sort=top;max_comments=25,all,0,0,1');
        });

        it('takes only the global custom args that decide how the source is reached', async function() {
            settings({ytdl_custom_args: '--proxy,,socks5://127.0.0.1:9050,,-4,,--embed-subs,,--exec,,rm,,--socket-timeout=5'});

            const args = await comments_api.buildArgs({limit: 10, include_threads: true});

            assert.deepStrictEqual(args.slice(args.indexOf('--proxy')), ['--proxy', 'socks5://127.0.0.1:9050', '-4', '--socket-timeout=5']);
            assert(!args.includes('--exec') && !args.includes('--embed-subs') && !args.includes('rm'));
        });

        it('signs in with the cookies file when cookies are on and there is one', async function() {
            const path_exists = fs.pathExists;
            let there = true;
            fs.pathExists = async file => path.basename(file) === 'cookies.txt' ? there : await path_exists(file);
            try {
                const cookies = async () => {
                    const args = await comments_api.buildArgs({limit: 10, include_threads: true});
                    return args.includes('--cookies') ? args[args.indexOf('--cookies') + 1] : null;
                };
                assert.strictEqual(await cookies(), null);
                settings({ytdl_use_cookies: true});
                assert.strictEqual(await cookies(), path.join('appdata', 'cookies.txt'));
                there = false;
                assert.strictEqual(await cookies(), null);
            } finally {
                fs.pathExists = path_exists;
            }
        });

        it('stops yt-dlp when it takes too long, and says that is why', async function() {
            const file = await addFile();
            const kill = youtubedl_api.killYoutubeDLProcess;
            const set_timeout = global.setTimeout;
            const child_process = {pid: 1234};
            const killed = [];
            const callback = new Promise(resolve => {
                youtubedl_api.killYoutubeDLProcess = child => {
                    killed.push(child);
                    resolve({parsed_output: null, err: new Error('killed')});
                };
            });
            youtubedl_api.runYoutubeDL = async () => ({child_process, callback});
            // Ten minutes, over at once.
            global.setTimeout = (run, ms, ...args) => set_timeout(run, ms === 10 * 60 * 1000 ? 0 : ms, ...args);
            try {
                const status = await retrieve(file);
                assert.deepStrictEqual([status.status, status.error], ['failed', 'The comments took too long to retrieve.']);
                assert.deepStrictEqual(killed, [child_process]);
            } finally {
                global.setTimeout = set_timeout;
                youtubedl_api.killYoutubeDLProcess = kill;
            }
        });

        it('asks for only a few files at once for the player', async function() {
            let release;
            const held = new Promise(resolve => { release = resolve; });
            respond = () => held.then(() => info(many(1)));
            const files = [];
            for (const name of ['one', 'two', 'three', 'four']) files.push(await addFile(name));

            const under_way = [];
            for (const file of files.slice(0, 3)) under_way.push((await comments_api.retrieve(file)).finished);
            await assert.rejects(comments_api.retrieve(files[3]), /Too many comments are being retrieved at once/);
            under_way.push((await comments_api.retrieve(files[0])).finished);
            release();
            await Promise.all(under_way);

            assert.strictEqual(calls.length, 3, 'asking for a file already under way joins it');
            assert.strictEqual((await retrieve(files[3])).status, 'complete');
        });

        it('uses yt-dlp whichever downloader is the default', async function() {
            const file = await addFile();

            await retrieve(file);

            assert.strictEqual(calls[0].fork, 'yt-dlp');
            assert.strictEqual(calls[0].url, file.url);
        });

        it('knows which sources have comments to give', function() {
            for (const url of ['https://www.youtube.com/watch?v=x', 'https://youtu.be/x', 'https://music.youtube.com/watch?v=x',
                'https://soundcloud.com/a/b', 'https://www.bilibili.com/video/BV1']) {
                assert(comments_api.supportsSource(url), url);
            }
            for (const url of ['https://www.twitch.tv/videos/1', 'https://example.com/youtube.com', 'https://notyoutube.com/watch',
                'file:///etc/passwd', '', null, 'not a url']) {
                assert(!comments_api.supportsSource(url), String(url));
            }
        });
    });

    describe('saving them', function() {
        it('keeps the source\'s ranking and each comment once, beside the rest of the metadata', async function() {
            const file = await addFile();
            await fs.writeJSON(sidecar(file), {id: 'source-id', chapters: [{title: 'Original'}], ytdl_material: {transcript: {text: 'kept'}}});
            respond = () => info([
                raw('top', {is_pinned: true, like_count: 3, _time_text: '1 year ago (edited)', timestamp: 100}),
                raw('top.reply', {parent: 'top', author_is_uploader: true, is_favorited: true}),
                raw('second', {like_count: 900}),
                raw('top', {text: 'listed again'}),
                {text: 'no id'}
            ]);

            const status = await retrieve(file);

            assert.strictEqual(status.status, 'complete');
            const metadata = await fs.readJSON(sidecar(file));
            assert.deepStrictEqual(metadata.chapters, [{title: 'Original'}]);
            assert.deepStrictEqual(metadata.ytdl_material.transcript, {text: 'kept'});
            const cache = metadata.ytdl_material.comments;
            assert.deepStrictEqual([cache.version, cache.sort, cache.max_comments, cache.include_threads], [1, 'top', 100, true]);
            assert.deepStrictEqual(ids(cache), ['top', 'top.reply', 'second']);
            assert.deepStrictEqual(cache.items[0], {id: 'top', parent: null, text: 'Comment top', author: '@top', author_is_uploader: false,
                author_is_verified: false, is_pinned: true, is_favorited: false, like_count: 3, timestamp: 100, edited: true});
            assert.strictEqual(cache.items[1].parent, 'top');
        });

        it('creates a sidecar for a download that kept none', async function() {
            const file = await addFile();

            await retrieve(file);

            const metadata = await fs.readJSON(sidecar(file));
            assert.strictEqual(metadata.webpage_url, file.url);
            assert.strictEqual(metadata.ytdl_material.comments.items.length, 3);
        });

        it('keeps to the limit for a source that ignores it', async function() {
            const file = await addFile('song', {url: 'https://soundcloud.com/a/b'});
            await setOptions({max_comments: 2});
            respond = () => info(many(5));

            await retrieve(file);

            assert.deepStrictEqual(ids(await saved(file)), ['c0', 'c1']);
        });

        it('keeps what is saved when nothing comes back', async function() {
            const file = await addFile();
            await retrieve(file);
            for (const nothing of [[], undefined]) {
                respond = () => info(nothing);

                const status = await retrieve(file);

                assert.strictEqual(status.available, nothing !== undefined);
                assert.deepStrictEqual(status.comments, []);
                assert.deepStrictEqual(ids(await saved(file)), ['c0', 'c1', 'c2']);
            }
        });

        it('says why yt-dlp could not get them, and writes nothing', async function() {
            const file = await addFile();
            respond = () => ({parsed_output: [], err: {stderr: 'WARNING: x\nERROR: [youtube] clip: Private video'}});

            const status = await retrieve(file);

            assert.deepStrictEqual(status, {status: 'failed', error: '[youtube] clip: Private video'});
            assert(!await fs.pathExists(sidecar(file)));
        });

        it('does not show a password from a proxy address in what it says went wrong', async function() {
            const file = await addFile();
            respond = () => ({parsed_output: [], err: {stderr: 'ERROR: Unable to connect to socks5://user:hunter2@10.0.0.1:9050/'}});

            const status = await retrieve(file);

            assert.strictEqual(status.error, 'Unable to connect to socks5://***@10.0.0.1:9050/');
        });

        it('keeps the permissions a sidecar had', async function() {
            const file = await addFile();
            await fs.writeJSON(sidecar(file), {id: 'x'});
            await fs.chmod(sidecar(file), 0o664);

            await retrieve(file);

            assert.strictEqual((await fs.stat(sidecar(file))).mode & 0o777, 0o664);
        });

        it('refuses a sidecar that is not laid out as one, leaving it as it was', async function() {
            const file = await addFile();
            for (const contents of ['[]', 'null', '"text"', '{"ytdl_material":[]}', '{"ytdl_material":null}', '{"ytdl_material":"text"}']) {
                await fs.writeFile(sidecar(file), contents);
                await assert.rejects(media_sidecar.readMetadata(file), /invalid structure; it was left unchanged/, contents);
                assert.strictEqual(await fs.readFile(sidecar(file), 'utf8'), contents);
            }
        });

        it('does not lose one write to another made at the same time', async function() {
            const file = await addFile();
            const add = (key, delay) => media_sidecar.updateMetadata(file, async metadata => {
                await new Promise(resolve => setTimeout(resolve, delay));
                metadata.ytdl_material = {...metadata.ytdl_material, [key]: true};
            });

            await Promise.all([add('first', 30), add('second', 0)]);

            assert.deepStrictEqual((await fs.readJSON(sidecar(file))).ytdl_material, {first: true, second: true});
        });
    });

    it('shows the player no comments, rather than an error, for metadata it cannot read', async function() {
        const file = await addFile();
        await fs.writeFile(sidecar(file), 'not JSON');
        assert.deepStrictEqual(await comments_api.describeFile(file), {comments: [], fetched_at: null, supported: true, retrieving: false});
    });

    describe('paging past what is saved', function() {
        it('reads from the top again, saving a fresh top and handing back the rest', async function() {
            const file = await addFile();
            await setOptions({max_comments: 30});
            respond = () => info(many(30, 'old'));
            await retrieve(file);
            // The task options have changed since; what is saved keeps its own shape.
            await setOptions({max_comments: 500, include_threads: false});
            respond = call => info(many(limitOf(call), 'new'));

            const status = await retrieve(file, 2);

            assert.strictEqual(limitOf(calls[1]), 60);
            assert(calls[1].args.join(' ').includes('max_comments=60,all,all,10'));
            assert.strictEqual(status.comments.length, 60);
            assert.strictEqual(status.has_more, true);
            const cache = await saved(file);
            assert.strictEqual(cache.items.length, 30);
            assert.strictEqual(cache.items[0].id, 'new0');
            assert.strictEqual(cache.max_comments, 30);
        });

        it('says when the source has no more', async function() {
            const file = await addFile();
            await setOptions({max_comments: 30});
            respond = () => info(many(30));
            await retrieve(file);
            respond = () => info(many(41));

            const status = await retrieve(file, 3);

            assert.strictEqual(limitOf(calls[1]), 90);
            assert.strictEqual(status.has_more, false);
        });

        it('adds at least a screenful past a small cache', async function() {
            const file = await addFile();
            await setOptions({max_comments: 5});
            respond = call => info(many(limitOf(call)));
            await retrieve(file);

            await retrieve(file, 2);

            assert.strictEqual(limitOf(calls[1]), 25);
            assert.strictEqual((await saved(file)).items.length, 5);
        });

        it('is refused unless interactive scrolling is on', async function() {
            const file = await addFile();
            settings({ytdl_allow_interactive_comment_scroll: false});

            await assert.rejects(comments_api.retrieve(file, 2), /Interactive comment scrolling is disabled/);
            for (const page of [0, 1.5, 'two']) await assert.rejects(comments_api.retrieve(file, page), /Invalid comment page/);
            assert.strictEqual(calls.length, 0);
        });
    });

    describe('the Retrieve comments task', function() {
        it('starts with the options asked for and is offered beside the other tasks', function() {
            assert.strictEqual(tasks_api.TASKS.retrieve_comments.title, 'Retrieve comments');
            assert.strictEqual(tasks_api.TASKS.retrieve_comments.runInBackground, true);
            assert.deepStrictEqual(comments_api.DEFAULT_OPTIONS,
                {update_existing: false, max_comments: 100, include_threads: true, delete_all: false, exclude_spotify: false,
                    exclude_youtube_music: false});
        });

        it('leaves out the tracks of synced Spotify playlists only when told to', async function() {
            const song = await addFile('song');
            const clip = await addFile('clip');
            await db_api.insertRecordIntoTable('spotify_playlists', {uid: 'sync-1', tracks: [{id: 't1', file_uid: song.uid}, {id: 't2', status: 'not_found'}]});
            try {
                await setOptions({exclude_spotify: true});
                assert.strictEqual(await comments_api.excludesPlaylist({id: 'p1', source_spotify_uid: 'sync-1'}), true);
                const left_out = await comments_api.run();
                assert.deepStrictEqual(calls.map(call => call.url), [clip.url]);
                assert.deepStrictEqual([left_out.retrieved, left_out.skipped], [1, 1]);
                assert(!await fs.pathExists(sidecar(song)));

                await setOptions();
                assert.strictEqual(await comments_api.excludesPlaylist({id: 'p1', source_spotify_uid: 'sync-1'}), false);
                calls = [];
                const included = await comments_api.run();
                assert.deepStrictEqual(calls.map(call => call.url), [song.url]);
                assert.strictEqual(included.retrieved, 1);
            } finally {
                await db_api.removeAllRecords('spotify_playlists', {uid: 'sync-1'});
            }
        });

        it('leaves out the videos of synced YouTube Music playlists only when told to, and of no other YouTube playlist', async function() {
            const song = await addFile('song');
            const lecture = await addFile('lecture');
            const clip = await addFile('clip');
            await db_api.insertRecordIntoTable('youtube_playlists', {uid: 'yt-music', youtube_music: true, tracks: [{id: 'song', file_uid: song.uid}]});
            await db_api.insertRecordIntoTable('youtube_playlists', {uid: 'yt-plain', youtube_music: false, tracks: [{id: 'lecture', file_uid: lecture.uid}]});
            const music_playlist = {id: 'p1', source_youtube_uid: 'yt-music'};
            const plain_playlist = {id: 'p2', source_youtube_uid: 'yt-plain'};
            try {
                // The other option leaves out only its own playlists.
                await setOptions({exclude_spotify: true});
                assert.strictEqual(await comments_api.excludesPlaylist(music_playlist), false);
                await comments_api.run();
                assert.deepStrictEqual(calls.map(call => call.url).sort(), [clip.url, lecture.url, song.url]);

                for (const file of [song, lecture, clip]) await fs.remove(sidecar(file));
                calls = [];
                await setOptions({exclude_youtube_music: true});
                assert.strictEqual(await comments_api.excludesPlaylist(music_playlist), true);
                assert.strictEqual(await comments_api.excludesPlaylist(plain_playlist), false);
                assert.strictEqual(await comments_api.excludesPlaylist({id: 'p3', source_spotify_uid: 'sync-1'}), false);
                const left_out = await comments_api.run();
                assert.deepStrictEqual(calls.map(call => call.url).sort(), [clip.url, lecture.url]);
                assert.deepStrictEqual([left_out.retrieved, left_out.skipped], [2, 1]);
                assert(!await fs.pathExists(sidecar(song)));

                // A sync that is gone leaves nothing out.
                await db_api.removeAllRecords('youtube_playlists', {uid: 'yt-music'});
                assert.strictEqual(await comments_api.excludesPlaylist(music_playlist), false);
            } finally {
                await db_api.removeAllRecords('youtube_playlists', {uid: 'yt-music'});
                await db_api.removeAllRecords('youtube_playlists', {uid: 'yt-plain'});
            }
        });

        it('says which playlists are left out even with a limit the task would refuse', async function() {
            await db_api.insertRecordIntoTable('youtube_playlists', {uid: 'yt-music', youtube_music: true, tracks: []});
            try {
                await setOptions({exclude_spotify: true, exclude_youtube_music: true, max_comments: 0});
                assert.strictEqual(await comments_api.excludesPlaylist({id: 'p1', source_spotify_uid: 'sync-1'}), true);
                assert.strictEqual(await comments_api.excludesPlaylist({id: 'p2', source_youtube_uid: 'yt-music'}), true);
                assert.strictEqual(await comments_api.excludesPlaylist({id: 'p3'}), false);
                assert.strictEqual(await comments_api.excludesPlaylist(null), false);
                await db_api.removeAllRecords('tasks', {key: 'retrieve_comments'});
                assert.strictEqual(await comments_api.excludesPlaylist({id: 'p1', source_spotify_uid: 'sync-1'}), false);
                assert.strictEqual(await comments_api.excludesPlaylist({id: 'p2', source_youtube_uid: 'yt-music'}), false);
            } finally {
                await db_api.removeAllRecords('youtube_playlists', {uid: 'yt-music'});
            }
        });

        it('retrieves for files without comments and skips the rest', async function() {
            const fresh = await addFile('fresh');
            const done = await addFile('done');
            await retrieve(done);
            const twitch = await addFile('stream', {url: 'https://www.twitch.tv/videos/1'});
            await db_api.insertRecordIntoTable('files', {uid: 'missing', url: 'https://youtu.be/x', path: path.join(media.video, 'missing.mp4')});
            calls = [];

            const result = await comments_api.run();

            assert.deepStrictEqual(calls.map(call => call.url), [fresh.url]);
            assert.deepStrictEqual([result.retrieved, result.updated, result.failed], [1, 0, 0]);
            assert.strictEqual(result.skipped, 3);
            assert(!await fs.pathExists(sidecar(twitch)));
            assert.deepStrictEqual((await db_api.getRecord('tasks', {key: 'retrieve_comments'})).result, result);
            // Nothing is kept in memory for files nobody is looking at.
            assert.strictEqual(comments_api.getStatus(fresh.uid, 1), null);
        });

        it('refreshes saved comments when asked to, in the new ranking', async function() {
            const file = await addFile();
            respond = () => info([raw('a', {like_count: 5}), raw('b')]);
            await comments_api.run();
            await setOptions({update_existing: true});
            respond = () => info([raw('b', {text: 'edited'}), raw('a', {like_count: 50}), raw('a.1', {parent: 'a'}), raw('b')]);

            const result = await comments_api.run();

            assert.strictEqual(result.updated, 1);
            const cache = await saved(file);
            assert.deepStrictEqual(ids(cache), ['b', 'a', 'a.1']);
            assert.strictEqual(cache.items[0].text, 'edited');
            assert.strictEqual(cache.items[1].like_count, 50);
        });

        it('deletes every saved comment and then switches that off', async function() {
            const file = await addFile();
            await fs.writeJSON(sidecar(file), {id: 'x', ytdl_material: {transcript: {text: 'kept'}}});
            const other = await addFile('other');
            await comments_api.run();
            await setOptions({delete_all: true, max_comments: 7});
            calls = [];

            const result = await comments_api.run();

            assert.deepStrictEqual(result, {deleted: 2, failed: 0});
            assert.strictEqual(calls.length, 0, 'a deleting run retrieves nothing');
            assert.deepStrictEqual((await fs.readJSON(sidecar(file))).ytdl_material, {transcript: {text: 'kept'}});
            assert.strictEqual((await fs.readJSON(sidecar(other))).ytdl_material, undefined);
            const {options} = await db_api.getRecord('tasks', {key: 'retrieve_comments'});
            assert.strictEqual(options.delete_all, false);
            assert.strictEqual(options.max_comments, 7);
        });

        it('deletes the rest when one file\'s cannot be, then says how many are left', async function() {
            const unreadable = await addFile('unreadable');
            await fs.writeFile(sidecar(unreadable), 'not JSON');
            const file = await addFile('readable');
            await retrieve(file);
            await setOptions({delete_all: true});

            await assert.rejects(comments_api.run(), /The comments of 1 file\(s\) could not be deleted/);

            assert.strictEqual((await fs.readJSON(sidecar(file))).ytdl_material, undefined);
            assert.strictEqual(await fs.readFile(sidecar(unreadable), 'utf8'), 'not JSON');
            assert.deepStrictEqual((await db_api.getRecord('tasks', {key: 'retrieve_comments'})).result, {deleted: 1, failed: 1});
        });

        it('lets nothing waiting put comments back after deleting them', async function() {
            const first = await addFile('first');
            const second = await addFile('second');
            let release;
            const held = new Promise(resolve => { release = resolve; });
            respond = () => held.then(() => info(many(1)));
            await setOptions({delete_all: true});
            comments_api.queueForDownload(first);
            const queue = comments_api.queueForDownload(second);
            while (calls.length === 0) await new Promise(resolve => setImmediate(resolve));

            const deleting = comments_api.run();
            while (comments_api.isRetrieving(second.uid)) await new Promise(resolve => setImmediate(resolve));
            release();
            await queue;

            assert.deepStrictEqual(await deleting, {deleted: 1, failed: 0});
            assert.deepStrictEqual(calls.map(call => call.url), [first.url], 'the one waiting is never asked for');
            assert.strictEqual((await fs.readJSON(sidecar(first))).ytdl_material, undefined);
        });

        it('fails only when nothing at all could be retrieved', async function() {
            await addFile('one');
            await addFile('two');
            respond = call => call.url.endsWith('one') ? info(many(1)) : {parsed_output: [], err: {stderr: 'ERROR: gone'}};
            assert.deepStrictEqual([(await comments_api.run()).failed], [1]);

            await setOptions({update_existing: true});
            respond = () => ({parsed_output: [], err: {stderr: 'ERROR: no network'}});
            await assert.rejects(comments_api.run(), /any of 2 file/);
        });

        it('refuses a limit it cannot use', async function() {
            for (const max_comments of [0, -1, 1.5, 10001, 'lots']) {
                await setOptions({max_comments});
                await assert.rejects(comments_api.run(), /between 1 and 10000/, String(max_comments));
            }
        });

        it('does nothing while comments are off', async function() {
            const file = await addFile();
            settings({ytdl_enable_comments: false});

            assert.strictEqual(await comments_api.run(), null);
            await assert.rejects(comments_api.retrieve(file), /Comments are disabled/);
            assert.strictEqual(calls.length, 0);
        });
    });

    describe('for new downloads', function() {
        it('retrieves them one at a time, without holding up the caller', async function() {
            const first = await addFile('first');
            const second = await addFile('second');
            let running = 0, most = 0;
            youtubedl_api.runYoutubeDL = async () => ({child_process: null, callback: (async () => {
                most = Math.max(most, ++running);
                await new Promise(resolve => setTimeout(resolve, 10));
                running--;
                return info(many(2));
            })()});

            comments_api.queueForDownload(first);
            const queue = comments_api.queueForDownload(second);
            assert(comments_api.isRetrieving(second.uid), 'the player can see it is coming');
            await queue;

            assert.strictEqual(most, 1);
            for (const file of [first, second]) assert.strictEqual((await saved(file)).items.length, 2);
            assert(!comments_api.isRetrieving(second.uid));
        });

        it('is asked for by the download that registers a file, saying which synced playlist made it', async function() {
            const queue_for_download = comments_api.queueForDownload;
            const queued = [];
            comments_api.queueForDownload = (file, extra) => queued.push({file, extra});
            // The real launcher, which hands a download to the handler given here.
            youtubedl_api.runYoutubeDL = original_run;
            try {
                const downloads = [
                    ['new', {}],
                    ['track', {spotifySyncUid: 'sync-1', playlistSync: {source: 'spotify', sync_uid: 'sync-1', track_id: 't1'}}],
                    ['video', {playlistSync: {source: 'youtube', sync_uid: 'yt-1', track_id: 'video'}}]
                ];
                for (const [name, extra_options] of downloads) {
                    const file_path = path.join(media.video, `${name}.mp4`);
                    const info = {id: name, title: name, extractor: 'youtube', webpage_url: `https://www.youtube.com/watch?v=${name}`,
                        duration: 1, _filename: file_path};
                    await db_api.insertRecordIntoTable('download_queue', {uid: `comment-download-${name}`, url: info.webpage_url, type: 'video',
                        title: name, args: [], options: {customFileFolderPath: media.video + path.sep, ...extra_options}, user_uid: null,
                        finished: false, paused: false});

                    const uids = await downloader_api.downloadQueuedFile(`comment-download-${name}`, async (url, args, options, callback) => {
                        await fs.writeFile(file_path, 'media');
                        await fs.writeJSON(path.join(media.video, `${name}.info.json`), info);
                        return await callback(null, [JSON.stringify(info)]);
                    });
                    assert.deepStrictEqual(queued.at(-1).file.uid, uids[0]);
                }

                assert.deepStrictEqual(queued.map(({file, extra}) => [file.url, extra]), [
                    ['https://www.youtube.com/watch?v=new', {spotify: false, youtube_sync_uid: null}],
                    ['https://www.youtube.com/watch?v=track', {spotify: true, youtube_sync_uid: null}],
                    ['https://www.youtube.com/watch?v=video', {spotify: false, youtube_sync_uid: 'yt-1'}]
                ]);
            } finally {
                comments_api.queueForDownload = queue_for_download;
                for (const name of ['new', 'track', 'video']) await db_api.removeAllRecords('download_queue', {uid: `comment-download-${name}`});
            }
        });

        it('drops a track from a Spotify playlist when its turn comes, if they are left out', async function() {
            const song = await addFile('song');
            const clip = await addFile('clip');
            await setOptions({exclude_spotify: true});
            comments_api.queueForDownload(song, {spotify: true});
            await comments_api.queueForDownload(clip, {spotify: false});

            assert.deepStrictEqual(calls.map(call => call.url), [clip.url]);
            assert.strictEqual(comments_api.isRetrieving(song.uid), false);
            assert.strictEqual(comments_api.getStatus(song.uid, 1), null);

            await setOptions();
            await comments_api.queueForDownload(song, {spotify: true});
            assert.deepStrictEqual(calls.map(call => call.url), [clip.url, song.url]);
        });

        it('drops a video from a YouTube Music playlist when its turn comes, if they are left out', async function() {
            const song = await addFile('song');
            const lecture = await addFile('lecture');
            await db_api.insertRecordIntoTable('youtube_playlists', {uid: 'yt-music', youtube_music: true, tracks: []});
            await db_api.insertRecordIntoTable('youtube_playlists', {uid: 'yt-plain', youtube_music: false, tracks: []});
            try {
                await setOptions({exclude_youtube_music: true});
                comments_api.queueForDownload(song, {youtube_sync_uid: 'yt-music'});
                await comments_api.queueForDownload(lecture, {youtube_sync_uid: 'yt-plain'});
                assert.deepStrictEqual(calls.map(call => call.url), [lecture.url]);
                assert.strictEqual(comments_api.getStatus(song.uid, 1), null);

                // Leaving out Spotify playlists does not leave out this one.
                await setOptions({exclude_spotify: true});
                await comments_api.queueForDownload(song, {youtube_sync_uid: 'yt-music'});
                assert.deepStrictEqual(calls.map(call => call.url), [lecture.url, song.url]);
            } finally {
                await db_api.removeAllRecords('youtube_playlists', {uid: 'yt-music'});
                await db_api.removeAllRecords('youtube_playlists', {uid: 'yt-plain'});
            }
        });

        it('drops what is waiting when comments are turned off in the meantime', async function() {
            const first = await addFile('first');
            const second = await addFile('second');
            let release;
            const held = new Promise(resolve => { release = resolve; });
            respond = () => held.then(() => info(many(1)));
            comments_api.queueForDownload(first);
            const queue = comments_api.queueForDownload(second);
            while (calls.length === 0) await new Promise(resolve => setImmediate(resolve));

            config_api.setConfigItem('ytdl_enable_comments', false);
            release();
            await queue;

            assert.deepStrictEqual(calls.map(call => call.url), [first.url]);
            assert.strictEqual(comments_api.getStatus(second.uid, 1), null);
        });

        it('says why when the task\'s options cannot be used, and carries on', async function() {
            const file = await addFile();
            await setOptions({max_comments: 0});
            const warnings = [];
            const warn = logger.warn;
            logger.warn = message => warnings.push(message);
            try {
                await comments_api.queueForDownload(file);
            } finally {
                logger.warn = warn;
            }
            assert.strictEqual(warnings.length, 1);
            assert.match(warnings[0], /^Could not retrieve the comments of file clip: .*between 1 and 10000/);
            assert.strictEqual(comments_api.isRetrieving(file.uid), false);

            await setOptions();
            await comments_api.queueForDownload(file);
            assert.strictEqual((await saved(file)).items.length, 3);
        });

        it('lets the player jump the queue', async function() {
            const first = await addFile('first');
            const second = await addFile('second');
            let release;
            const held = new Promise(resolve => release = resolve);
            youtubedl_api.runYoutubeDL = async url => {
                calls.push({url});
                return {child_process: null, callback: url === first.url ? held.then(() => info(many(1))) : Promise.resolve(info(many(1)))};
            };
            comments_api.queueForDownload(first);
            const queue = comments_api.queueForDownload(second);

            const status = await retrieve(second);
            release();
            await queue;

            assert.strictEqual(status.status, 'complete');
            assert.strictEqual(calls.filter(call => call.url === second.url).length, 1);
        });

        it('queues nothing unless both settings are on and the source has comments', async function() {
            const file = await addFile();
            for (const off of [{ytdl_enable_comments: false}, {ytdl_auto_retrieve_comments: false}]) {
                settings(off);
                assert.strictEqual(comments_api.queueForDownload(file), null);
            }
            settings();
            assert.strictEqual(comments_api.queueForDownload({uid: 'x', url: 'https://example.com/v'}), null);
            assert.strictEqual(calls.length, 0);
        });
    });
});
