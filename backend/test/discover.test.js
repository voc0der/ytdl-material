const http = require('http');

const { assert, fs, path, config_api, youtubedl_api } = require('./test-shared');
const db_api = require('../db');
const discover = require('../discover');
const { createRouteHarness } = require('./helpers/app-routes');

// The harness runs app.js in a context of its own, so what it sends has another Object.
const plain = value => JSON.parse(JSON.stringify(value));

describe('Discover', function() {
    const saved = {};
    const settings = ['ytdl_use_youtube_api', 'ytdl_youtube_api_key', 'ytdl_discover_region', 'ytdl_multi_user_mode'];
    let calls;
    let listings;
    let library;
    let original;

    before(function() {
        for (const key of settings) saved[key] = config_api.getConfigItem(key);
    });
    after(function() {
        for (const key of settings) config_api.setConfigItem(key, saved[key]);
    });

    beforeEach(function() {
        config_api.setConfigItem('ytdl_use_youtube_api', false);
        config_api.setConfigItem('ytdl_youtube_api_key', '');
        config_api.setConfigItem('ytdl_discover_region', '');
        config_api.setConfigItem('ytdl_multi_user_mode', false);
        discover.clearCache();
        calls = [];
        listings = new Map();
        library = [];
        original = {runYtDlp: discover.runYtDlp, fetchJSON: discover.fetchJSON, hasCookies: discover.hasCookies, getRecords: db_api.getRecords};
        discover.runYtDlp = async (url, args) => {
            calls.push({url, args});
            // A Map, so a URL only ever finds a listing a test set, never an Object method.
            const set = listings.get(url);
            const listing = typeof set === 'function' ? set(args) : set;
            return listing ? {parsed_output: [listing], err: null} : {parsed_output: null, err: new Error('ERROR: not found')};
        };
        discover.fetchJSON = async () => { throw new Error('no network in tests'); };
        discover.hasCookies = async () => false;
        db_api.getRecords = async (table, filter, count, sort, range, projection) => {
            calls.push({table, filter, projection});
            return library;
        };
    });
    afterEach(function() {
        Object.assign(discover, {runYtDlp: original.runYtDlp, fetchJSON: original.fetchJSON, hasCookies: original.hasCookies});
        db_api.getRecords = original.getRecords;
    });

    const video = (id, overrides = {}) => ({
        ie_key: 'Youtube', id, url: `https://www.youtube.com/watch?v=${id}`, title: `Video ${id}`, channel: 'Someone',
        channel_id: 'UCXuqSBlHAE6Xw-yeJA0Tunw', duration: 125, view_count: 1000,
        thumbnails: [{url: `https://i.ytimg.com/vi/${id}/hq720.jpg`, width: 360, height: 202}, {url: `https://i.ytimg.com/vi/${id}/big.jpg`, width: 720, height: 404}],
        ...overrides
    });
    const channel = (overrides = {}) => ({
        ie_key: 'YoutubeTab', id: 'UCXuqSBlHAE6Xw-yeJA0Tunw', url: 'https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw',
        title: 'Linus Tech Tips', channel: 'Linus Tech Tips', channel_follower_count: 16900000,
        thumbnails: [{url: '//yt3.ggpht.com/avatar=s88', width: 88, height: 88}, {url: '//yt3.ggpht.com/avatar=s176', width: 176, height: 176}],
        ...overrides
    });
    const ids = (n, start = 0) => Array.from({length: n}, (_, i) => `vid${String(start + i).padStart(8, '0')}`);
    const searchURL = query => `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;

    describe('reading what yt-dlp lists', function() {
        it('makes a video a card, with the smallest picture that fills one', function() {
            assert.deepStrictEqual(discover.toItem(video('abcdefghijk', {upload_date: '20261201'})), {
                kind: 'video', id: 'abcdefghijk', url: 'https://www.youtube.com/watch?v=abcdefghijk', title: 'Video abcdefghijk',
                uploader: 'Someone', channel_url: 'https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw',
                thumbnail: 'https://i.ytimg.com/vi/abcdefghijk/hq720.jpg', follower_count: null, duration: 125, view_count: 1000,
                viewer_count: null, upload_date: '2026-12-01', live: false
            });
        });

        it('makes a channel a card, and its protocol-relative avatar an https one', function() {
            const item = discover.toItem(channel());
            assert.strictEqual(item.kind, 'channel');
            assert.strictEqual(item.url, 'https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw');
            assert.strictEqual(item.thumbnail, 'https://yt3.ggpht.com/avatar=s88');
            assert.strictEqual(item.follower_count, 16900000);
        });

        it('leaves out playlists and anything without a video id', function() {
            assert.strictEqual(discover.toItem({ie_key: 'YoutubeTab', id: 'PL123', url: 'https://www.youtube.com/playlist?list=PL123'}), null);
            assert.strictEqual(discover.toItem({ie_key: 'Youtube', id: 'short'}), null);
            assert.strictEqual(discover.toItem(null), null);
        });

        it('falls back to YouTube\'s own picture when yt-dlp lists none', function() {
            assert.strictEqual(discover.toItem(video('abcdefghijk', {thumbnails: []})).thumbnail, 'https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg');
        });

        it('reads the Data API\'s durations', function() {
            assert.strictEqual(discover.parseISODuration('PT1H2M3S'), 3723);
            assert.strictEqual(discover.parseISODuration('PT45S'), 45);
            assert.strictEqual(discover.parseISODuration('P1DT1M'), 86460);
            assert.strictEqual(discover.parseISODuration('soon'), null);
        });

        it('browses only youtube.com channels, at their uploads', function() {
            assert.strictEqual(discover.normalizeChannelURL('https://www.youtube.com/@LinusTechTips'), 'https://www.youtube.com/@LinusTechTips/videos');
            assert.strictEqual(discover.normalizeChannelURL('https://youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw/featured'),
                'https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw/videos');
            assert.strictEqual(discover.normalizeChannelURL('https://www.youtube.com/@%E3%83%86%E3%82%B9%E3%83%88'), 'https://www.youtube.com/@%E3%83%86%E3%82%B9%E3%83%88/videos');
            for (const url of ['https://evil.example/@someone', 'https://www.youtube.com/watch?v=abc', 'https://www.youtube.com/playlist?list=PL1',
                'javascript:alert(1)', 'file:///etc/passwd', ':ytrec', 'https://www.youtube.com/@a%2Fb', 'https://www.youtube.com/@%E3%83', 42]) {
                assert.strictEqual(discover.normalizeChannelURL(url), null, String(url));
            }
        });
    });

    describe('searching', function() {
        it('puts the channels it finds first, then the videos, a page at a time', async function() {
            listings.set(searchURL('linus'), {entries: [video('aaaaaaaaaaa'), video('bbbbbbbbbbb'), channel(), video('ccccccccccc'),
                {ie_key: 'YoutubeTab', id: 'PLabc', url: 'https://www.youtube.com/playlist?list=PLabc'}]});

            const page = await discover.discover({feed: 'search', query: '  linus  '}, null);

            assert.deepStrictEqual(page.items.map(item => item.id), ['UCXuqSBlHAE6Xw-yeJA0Tunw', 'aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc']);
            assert.strictEqual(page.next_cursor, null, 'fewer than a page means there is no next one');
            const args = calls.find(call => call.url).args;
            assert.deepStrictEqual(args.slice(0, 4), ['--flat-playlist', '--dump-single-json', '--playlist-items', '1:24']);
            assert(!args.includes('--cookies'), 'no cookies file, no --cookies');
        });

        it('asks for the next page from where the last ended, and drops channels found there', async function() {
            listings.set(searchURL('linus'), args => ({entries: args[3] === '1:24'
                ? ids(24).map(id => video(id))
                : [channel(), ...ids(3, 24).map(id => video(id))]}));

            const first = await discover.discover({feed: 'search', query: 'linus'}, null);
            assert.strictEqual(first.next_cursor, '24');
            const second = await discover.discover({feed: 'search', query: 'linus', cursor: first.next_cursor}, null);
            assert.deepStrictEqual(second.items.map(item => item.kind), ['video', 'video', 'video']);
            assert.strictEqual(calls.filter(call => call.url)[1].args[3], '25:48');
        });

        it('turns down empty, overlong and made-up pages before starting yt-dlp', async function() {
            for (const body of [{feed: 'search', query: '   '}, {feed: 'search', query: 'x'.repeat(201)}, {feed: 'search', query: 'a', cursor: '7'},
                {feed: 'search', query: 'a', cursor: '-24'}, {feed: 'search', query: 'a', cursor: '9999'}, {feed: 'trending'}, {}]) {
                await assert.rejects(discover.discover(body, null), error => error instanceof discover.DiscoverError && error.status === 400, JSON.stringify(body));
            }
            assert.strictEqual(calls.filter(call => call.url).length, 0);
        });

        it('says YouTube did not answer when yt-dlp fails', async function() {
            await assert.rejects(discover.discover({feed: 'search', query: 'nothing'}, null), error => error.status === 502);
        });

        it('keeps a page for a while, and lets two people asking at once share one yt-dlp', async function() {
            listings.set(searchURL('nvidia'), {entries: [video('aaaaaaaaaaa')]});
            await Promise.all([discover.discover({feed: 'search', query: 'nvidia'}, null), discover.discover({feed: 'search', query: 'NVIDIA'}, null)]);
            await discover.discover({feed: 'search', query: 'nvidia'}, null);
            assert.strictEqual(calls.filter(call => call.url).length, 1);
        });
    });

    describe('the library', function() {
        it('marks what the library already has, by source id or by link', async function() {
            listings.set(searchURL('x'), {entries: [video('aaaaaaaaaaa'), video('bbbbbbbbbbb'), video('ccccccccccc'), channel()]});
            library = [{source_extractor: 'youtube', source_id: 'aaaaaaaaaaa'}, {url: 'https://youtu.be/bbbbbbbbbbb'}, {url: 'https://example.com/other.mp4'}];

            const page = await discover.discover({feed: 'search', query: 'x'}, null);

            assert.deepStrictEqual(page.items.map(item => [item.id, item.in_library]),
                [['UCXuqSBlHAE6Xw-yeJA0Tunw', false], ['aaaaaaaaaaa', true], ['bbbbbbbbbbb', true], ['ccccccccccc', false]]);
            assert.deepStrictEqual(calls.find(call => call.table).projection, ['source_id', 'source_extractor', 'url', 'clip']);
        });

        it('does not take a clip of a video, or a snip of it, for the video', async function() {
            listings.set(searchURL('x'), {entries: [video('aaaaaaaaaaa'), video('bbbbbbbbbbb')]});
            library = [
                {source_extractor: 'Youtube', source_id: 'aaaaaaaaaaa-clip-10-25', url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', clip: {start: 10, end: 25}},
                {source_extractor: 'Youtube', source_id: 'bbbbbbbbbbb-snip-1-3', url: 'https://youtu.be/bbbbbbbbbbb'}
            ];

            const page = await discover.discover({feed: 'search', query: 'x'}, null);

            assert.deepStrictEqual(page.items.map(item => [item.id, item.in_library]), [['aaaaaaaaaaa', false], ['bbbbbbbbbbb', false]]);
        });

        it('only looks at the asker\'s own files in multi-user mode, and asks again every time', async function() {
            config_api.setConfigItem('ytdl_multi_user_mode', true);
            listings.set(searchURL('x'), {entries: [video('aaaaaaaaaaa')]});
            library = [{source_extractor: 'youtube', source_id: 'aaaaaaaaaaa'}];
            assert.strictEqual((await discover.discover({feed: 'search', query: 'x'}, 'alice')).items[0].in_library, true);

            library = [];
            assert.strictEqual((await discover.discover({feed: 'search', query: 'x'}, 'bob')).items[0].in_library, false);
            assert.deepStrictEqual(calls.filter(call => call.table).map(call => call.filter), [{user_uid: 'alice'}, {user_uid: 'bob'}]);
        });
    });

    describe('asking outside', function() {
        it('waits for what yt-dlp answers, and says so when it does not start', async function() {
            const run = youtubedl_api.runYoutubeDL;
            const asked = [];
            try {
                youtubedl_api.runYoutubeDL = async (...args) => {
                    asked.push(args);
                    return {child_process: null, callback: Promise.resolve({parsed_output: [{entries: []}], err: null})};
                };
                assert.deepStrictEqual(await original.runYtDlp('https://example.com/feed', ['-J']), {parsed_output: [{entries: []}], err: null});
                assert.deepStrictEqual(asked, [['https://example.com/feed', ['-J'], null, 'yt-dlp']]);

                youtubedl_api.runYoutubeDL = async () => null;
                const {parsed_output, err} = await original.runYtDlp('https://example.com/feed', []);
                assert.deepStrictEqual([parsed_output, err.message], [null, 'yt-dlp did not start']);
            } finally {
                youtubedl_api.runYoutubeDL = run;
            }
        });

        it('reads JSON with its status, and no body from an answer that is not JSON', async function() {
            const server = http.createServer((req, res) => {
                res.statusCode = req.url === '/json' ? 200 : 502;
                res.end(req.url === '/json' ? JSON.stringify({accept: req.headers.accept}) : '<html>Bad gateway</html>');
            });
            await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
            try {
                const base = `http://127.0.0.1:${server.address().port}`;
                assert.deepStrictEqual(await original.fetchJSON(`${base}/json`), {status: 200, body: {accept: 'application/json'}});
                assert.deepStrictEqual(await original.fetchJSON(`${base}/html`), {status: 502, body: null});
            } finally {
                server.closeAllConnections();
                await new Promise(resolve => server.close(resolve));
            }
        });

        it('looks for the cookies file the downloads use', async function() {
            const path_exists = fs.pathExists;
            const looked_for = [];
            fs.pathExists = async file => { looked_for.push(file); return true; };
            try {
                assert.strictEqual(await original.hasCookies(), true);
            } finally {
                fs.pathExists = path_exists;
            }
            assert.deepStrictEqual(looked_for, [path.join(__dirname, '..', 'appdata', 'cookies.txt')]);
        });
    });

    describe('popular', function() {
        it('reads the music chart when there is no API key', async function() {
            listings.set(discover.POPULAR_CHART_URL, {entries: ids(24).map(id => video(id))});
            const page = await discover.discover({feed: 'popular'}, null);
            assert.strictEqual(page.source, 'chart');
            assert.strictEqual(page.items.length, 24);
            assert.strictEqual(page.next_cursor, '24');
            assert.deepStrictEqual(await discover.getOptions(), {recommended: false, popular_source: 'chart'});
        });

        it('asks the Data API for its most popular chart, in the region set, when there is a key', async function() {
            config_api.setConfigItem('ytdl_use_youtube_api', true);
            config_api.setConfigItem('ytdl_youtube_api_key', 'test-key');
            config_api.setConfigItem('ytdl_discover_region', 'gb');
            const asked = [];
            discover.fetchJSON = async url => {
                asked.push(new URL(url));
                return {status: 200, body: {nextPageToken: 'CBgQAA', items: [{
                    id: 'abcdefghijk',
                    snippet: {title: 'Top', channelTitle: 'Chan', channelId: 'UCXuqSBlHAE6Xw-yeJA0Tunw', publishedAt: '2026-11-30T10:00:00Z',
                        thumbnails: {medium: {url: 'https://i.ytimg.com/vi/abcdefghijk/mqdefault.jpg'}}, liveBroadcastContent: 'none'},
                    contentDetails: {duration: 'PT4M13S'},
                    statistics: {viewCount: '123456'}
                }]}};
            };

            const page = await discover.discover({feed: 'popular'}, null);

            assert.strictEqual(asked[0].searchParams.get('chart'), 'mostPopular');
            assert.strictEqual(asked[0].searchParams.get('regionCode'), 'GB');
            assert.strictEqual(asked[0].searchParams.get('key'), 'test-key');
            assert.strictEqual(page.source, 'youtube_api');
            assert.strictEqual(page.next_cursor, 'CBgQAA');
            assert.deepStrictEqual(page.items[0], {
                kind: 'video', id: 'abcdefghijk', url: 'https://www.youtube.com/watch?v=abcdefghijk', title: 'Top', uploader: 'Chan',
                channel_url: 'https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw', thumbnail: 'https://i.ytimg.com/vi/abcdefghijk/mqdefault.jpg',
                follower_count: null, duration: 253, view_count: 123456, viewer_count: null, upload_date: '2026-11-30', live: false, in_library: false
            });

            await discover.discover({feed: 'popular', cursor: 'CBgQAA'}, null);
            assert.strictEqual(asked[1].searchParams.get('pageToken'), 'CBgQAA');
            assert.deepStrictEqual(await discover.getOptions(), {recommended: false, popular_source: 'youtube_api'});
        });

        it('falls back to the chart when the API refuses the key', async function() {
            config_api.setConfigItem('ytdl_use_youtube_api', true);
            config_api.setConfigItem('ytdl_youtube_api_key', 'spent');
            discover.fetchJSON = async () => ({status: 403, body: {error: {message: 'quotaExceeded'}}});
            listings.set(discover.POPULAR_CHART_URL, {entries: [video('aaaaaaaaaaa')]});
            const page = await discover.discover({feed: 'popular'}, null);
            assert.strictEqual(page.source, 'chart');
            assert.strictEqual(page.items[0].id, 'aaaaaaaaaaa');

            // Nor does it matter that the API could not be reached at all.
            discover.clearCache();
            discover.fetchJSON = async () => { throw new Error('getaddrinfo ENOTFOUND'); };
            assert.strictEqual((await discover.discover({feed: 'popular'}, null)).source, 'chart');
        });
    });

    describe('recommended', function() {
        it('is refused without a cookies file, and read with the server\'s cookies otherwise', async function() {
            await assert.rejects(discover.discover({feed: 'recommended'}, null), error => error.status === 409);

            discover.hasCookies = async () => true;
            listings.set(':ytrec', {entries: [video('aaaaaaaaaaa')]});
            const page = await discover.discover({feed: 'recommended'}, null);
            assert.strictEqual(page.items[0].id, 'aaaaaaaaaaa');
            const args = calls.find(call => call.url === ':ytrec').args;
            assert.strictEqual(args[args.indexOf('--cookies') + 1], 'appdata/cookies.txt');
            assert.deepStrictEqual(await discover.getOptions(), {recommended: true, popular_source: 'chart'});
        });
    });

    describe('a channel', function() {
        it('lists its uploads under its name, with its avatar rather than its banner', async function() {
            listings.set('https://www.youtube.com/@LinusTechTips/videos', {
                channel: 'Linus Tech Tips', channel_id: 'UCXuqSBlHAE6Xw-yeJA0Tunw', channel_follower_count: 16900000, title: 'Linus Tech Tips - Videos',
                thumbnails: [{id: '0', url: 'https://yt3.example/banner', width: 1060, height: 175}, {id: '7', url: 'https://yt3.example/avatar', width: 900, height: 900},
                    {id: 'avatar_uncropped', url: 'https://yt3.example/avatar-full'}],
                entries: [video('aaaaaaaaaaa', {channel: null, channel_id: null}), channel()]
            });

            const page = await discover.discover({feed: 'channel', channel: 'https://www.youtube.com/@LinusTechTips'}, null);

            assert.deepStrictEqual(page.channel, {title: 'Linus Tech Tips', url: 'https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw',
                follower_count: 16900000, thumbnail: 'https://yt3.example/avatar'});
            assert.deepStrictEqual(page.items.map(item => [item.id, item.uploader]), [['aaaaaaaaaaa', 'Linus Tech Tips']]);
        });

        it('will not browse anything that is not a YouTube channel', async function() {
            await assert.rejects(discover.discover({feed: 'channel', channel: 'https://example.com/@me'}, null), /not a YouTube channel/);
            assert.strictEqual(calls.length, 0);
        });
    });

    describe('live', function() {
        const stream = (id, viewers, overrides = {}) => video(id, {duration: null, view_count: null, live_status: 'is_live', concurrent_view_count: viewers, ...overrides});

        it('lists what is live in the order YouTube sends it, with how many are watching', async function() {
            listings.set(discover.LIVE_URL, {entries: [stream('aaaaaaaaaaa', 35846), stream('bbbbbbbbbbb', 1200), stream('ccccccccccc', null),
                video('ddddddddddd', {live_status: 'was_live', concurrent_view_count: 5}), channel()]});

            const page = await discover.discover({feed: 'live'}, null);

            assert.strictEqual(page.feed, 'live');
            assert.deepStrictEqual(page.items.map(item => [item.id, item.live, item.viewer_count, item.view_count]),
                [['aaaaaaaaaaa', true, 35846, null], ['bbbbbbbbbbb', true, 1200, null], ['ccccccccccc', true, null, null]]);
        });

        it('asks YouTube for live videos of any kind, the most watched first', function() {
            const url = new URL(discover.LIVE_URL);
            assert.strictEqual(url.searchParams.get('search_query').trim(), '');
            // YouTube's filters as it encodes them: field 1 is the order (3, views), and field 2
            // the filters, in which field 8 is Live.
            assert.deepStrictEqual([...Buffer.from(url.searchParams.get('sp'), 'base64')], [0x08, 3, 0x12, 2, 0x40, 1]);
        });

        it('pages as the other feeds do', async function() {
            listings.set(discover.LIVE_URL, args => ({entries: args[3] === '1:24' ? ids(24).map(id => stream(id, 10)) : ids(3, 24).map(id => stream(id, 5))}));
            const first = await discover.discover({feed: 'live'}, null);
            assert.strictEqual(first.next_cursor, '24');
            const second = await discover.discover({feed: 'live', cursor: '24'}, null);
            assert.strictEqual(second.items.length, 3);
            assert.strictEqual(second.next_cursor, null);
        });

        it('asks again sooner than the other feeds do', async function() {
            listings.set(discover.LIVE_URL, {entries: [stream('aaaaaaaaaaa', 10)]});
            listings.set(searchURL('x'), {entries: [video('bbbbbbbbbbb')]});
            const asked = url => calls.filter(call => call.url === url).length;
            const both = async () => {
                await discover.discover({feed: 'live'}, null);
                await discover.discover({feed: 'search', query: 'x'}, null);
            };
            const now = Date.now;
            try {
                await both();
                await both();
                assert.deepStrictEqual([asked(discover.LIVE_URL), asked(searchURL('x'))], [1, 1]);
                Date.now = () => now() + discover.LIVE_CACHE_TTL_MS + 1000;
                await both();
                assert.deepStrictEqual([asked(discover.LIVE_URL), asked(searchURL('x'))], [2, 1]);
            } finally {
                Date.now = now;
            }
        });

        it('is off until it is turned on', function() {
            assert.strictEqual(discover.isLiveEnabled(), false);
        });
    });

    describe('routes', function() {
        let harness;
        afterEach(function() { if (harness) harness.close(); });

        function boot(enabled, live = false) {
            const asked = [];
            harness = createRouteHarness({config: {ytdl_discover_enabled: enabled}, dependencies: {
                './discover': {
                    DiscoverError: discover.DiscoverError,
                    isEnabled: () => enabled,
                    isLiveEnabled: () => live,
                    getOptions: async () => ({recommended: true, popular_source: 'chart'}),
                    discover: async (body, owner) => {
                        asked.push({body, owner});
                        if (body.feed === 'bad') throw new discover.DiscoverError('Unknown feed.');
                        if (body.feed === 'boom') throw new Error('kaboom');
                        return {feed: body.feed, items: []};
                    }
                }
            }});
            return asked;
        }

        it('answers as if Discover did not exist until it is turned on', async function() {
            const asked = boot(false);
            for (const route of ['/api/discover', '/api/getDiscoverOptions']) {
                const {res} = await harness.request('post', route, {body: {feed: 'popular'}, user: {uid: 'alice'}});
                assert.strictEqual(res.statusCode, 404, route);
            }
            assert.strictEqual(asked.length, 0);
        });

        it('answers for Live and for Discover by their own settings', async function() {
            const feeds = async () => {
                const statuses = [];
                for (const feed of ['live', 'popular']) {
                    const {res} = await harness.request('post', '/api/discover', {body: {feed}, user: {uid: 'alice'}});
                    statuses.push(res.statusCode);
                }
                return statuses;
            };
            const live_only = boot(false, true);
            assert.deepStrictEqual(await feeds(), [200, 404]);
            assert.deepStrictEqual(plain(live_only.map(request => request.body)), [{feed: 'live'}]);
            harness.close();

            const discover_only = boot(true, false);
            assert.deepStrictEqual(await feeds(), [404, 200]);
            assert.deepStrictEqual(plain(discover_only.map(request => request.body)), [{feed: 'popular'}]);
        });

        it('passes the asker along, and says why a request was turned down', async function() {
            const asked = boot(true);
            const ok = await harness.request('post', '/api/discover', {body: {feed: 'popular'}, user: {uid: 'alice'}});
            assert.deepStrictEqual(plain(ok.res.body), {feed: 'popular', items: []});
            assert.strictEqual(asked[0].owner, 'alice');

            const bad = await harness.request('post', '/api/discover', {body: {feed: 'bad'}, user: {uid: 'alice'}});
            assert.strictEqual(bad.res.statusCode, 400);
            assert.deepStrictEqual(plain(bad.res.body), {error: 'Unknown feed.'});

            const boom = await harness.request('post', '/api/discover', {body: {feed: 'boom'}});
            assert.strictEqual(boom.res.statusCode, 500);

            const options = await harness.request('post', '/api/getDiscoverOptions', {user: {uid: 'alice'}});
            assert.deepStrictEqual(plain(options.res.body), {recommended: true, popular_source: 'chart'});
        });
    });
});
