const { assert, uuid, db_api, config_api, subscriptions_api, youtubedl_api, useTemporaryMediaRoots } = require('./test-shared');
const logger = require('../logger');

/*************************************************
 * Checks take turns: as many run at once as the
 * limit allows, and the rest wait in line. Each
 * listing here stays open until the test ends it,
 * so what is running at any moment is certain.
 ************************************************/
describe('Subscription checks in line', function() {
    const tables = ['subscriptions', 'download_queue', 'files', 'archives', 'playlists'];
    let media;
    let originals;
    let logged;
    // The listings open right now, by the subscription's name, each with what ends it.
    let listings;
    // Every subscription whose listing was started, in order.
    let started;
    const stub = (object, name, value) => { originals.push([object, name, object[name]]); object[name] = value; };

    const waitFor = async (predicate, what, timeout_ms = 4000) => {
        const start = Date.now();
        while (Date.now() - start < timeout_ms) {
            if (await predicate()) return;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.fail(`timed out waiting for ${what}`);
    };
    const settle = () => new Promise(resolve => setTimeout(resolve, 60));

    const add = async (names, fields = {}) => {
        const subs = names.map(name => ({ id: `${name}-${uuid().slice(0, 8)}`, name, url: `https://example.com/c/${name}`, type: 'video', user_uid: null,
            paused: false, maxQuality: null, isPlaylist: false, source_info_checked_at: Date.now(), ...fields }));
        for (const sub of subs) await db_api.insertRecordIntoTable('subscriptions', { ...sub });
        return subs;
    };
    const open = () => [...listings.keys()];
    const end = async (name, err = null) => {
        const finish = listings.get(name);
        assert(finish, `${name} is not being checked`);
        listings.delete(name);
        finish({ err });
    };
    const opened = (...names) => waitFor(() => names.every(name => listings.has(name)), `${names.join(' and ')} to be checked`);
    const endAll = async () => {
        await waitFor(async () => {
            for (const name of open()) await end(name);
            return (await subscriptions_api.getSubscriptionChecks()).length === 0;
        }, 'every check to end');
    };
    const phaseOf = async sub => (await subscriptions_api.getSubscription(sub.id)).refresh_status.phase;
    const listed = async (user_uid = null) => (await subscriptions_api.getSubscriptionChecks(user_uid))
        .map(sub => `${sub.name}:${sub.refresh_status.phase}`);

    beforeEach(async function() {
        originals = [];
        logged = [];
        listings = new Map();
        started = [];
        media = useTemporaryMediaRoots({ ytdl_allow_subscriptions: true, ytdl_custom_args: '', ytdl_multi_user_mode: false, ytdl_use_cookies: false,
            ytdl_download_rate_limit: '', ytdl_max_concurrent_downloads: 0, ytdl_include_thumbnail: false, ytdl_default_downloader: 'yt-dlp',
            ytdl_max_concurrent_subscription_checks: 2 });
        for (const table of tables) await db_api.removeAllRecords(table);
        // Nothing here may reach a real yt-dlp process.
        stub(youtubedl_api, 'runYoutubeDL', async () => ({ child_process: null, callback: Promise.resolve({ parsed_output: [{}], err: null }) }));
        stub(youtubedl_api, 'runYoutubeDLLineStream', async url => {
            const name = url.split('/').pop();
            started.push(name);
            return { child_process: { pid: 4321 }, callback: new Promise(resolve => listings.set(name, resolve)) };
        });
        stub(youtubedl_api, 'killYoutubeDLProcess', async () => true);
        stub(logger, 'error', message => logged.push(`${message}`));
    });

    afterEach(async function() {
        await endAll();
        for (const [object, name, value] of originals.reverse()) object[name] = value;
        for (const table of tables) await db_api.removeAllRecords(table);
        media.restore();
    });

    it('checks two at a time, and starts the next as each one ends', async function() {
        const subs = await add(['one', 'two', 'three', 'four', 'five']);

        const result = await subscriptions_api.checkSubscriptions();

        // All of them are seen to, though most have yet to start, so nothing waits on this.
        assert.deepStrictEqual([result.checked_count, result.skipped_count], [5, 0]);
        await opened('one', 'two');
        await settle();
        assert.deepStrictEqual(started, ['one', 'two']);
        assert.deepStrictEqual(await listed(), ['one:collecting', 'two:collecting', 'three:waiting', 'four:waiting', 'five:waiting']);

        // Whichever ends first gives up its place, and only its place.
        await end('two');
        await opened('three');
        await settle();
        assert.deepStrictEqual(open(), ['one', 'three']);

        await end('one');
        await opened('four');
        await end('three');
        await opened('five');
        assert.deepStrictEqual(open(), ['four', 'five']);
        assert.deepStrictEqual(started, ['one', 'two', 'three', 'four', 'five']);

        await endAll();
        for (const sub of subs) assert.strictEqual(await phaseOf(sub), 'complete');
        assert.deepStrictEqual(await listed(), []);
    });

    it('gives the place of a check that fails to the next one too', async function() {
        const [, , , four] = await add(['one', 'two', 'three', 'four']);
        await subscriptions_api.checkSubscriptions();
        await opened('one', 'two');

        await end('one', new Error('Unable to download'));
        await opened('three');

        // Even one that comes apart where nothing expects it to.
        const real_get_subscription = subscriptions_api.getSubscription;
        let fail_next = true;
        stub(subscriptions_api, 'getSubscription', async (...args) => {
            if (String(args[0]).startsWith('four') && fail_next) {
                fail_next = false;
                throw new Error('database went away');
            }
            return await real_get_subscription(...args);
        });
        await end('two');
        await waitFor(() => logged.some(message => message.includes('database went away')), 'the failure to be logged');
        await settle();
        assert.deepStrictEqual(await listed(), ['three:collecting']);
        // The place it held is free again.
        assert.strictEqual(await subscriptions_api.getVideosForSub(four.id), true);
        await opened('four');
    });

    it('lets a check somebody asked for go ahead of the scheduled ones, in the order they were asked for', async function() {
        const [, , , four, five] = await add(['one', 'two', 'three', 'four', 'five']);
        await subscriptions_api.checkSubscriptions();
        await opened('one', 'two');

        // Already in line, so it moves up rather than being put there twice.
        assert.strictEqual(await subscriptions_api.getVideosForSub(five.id), true);
        assert.strictEqual(await subscriptions_api.getVideosForSub(four.id), true);
        assert.strictEqual(await subscriptions_api.getVideosForSub(five.id), true);
        const [six] = await add(['six']);
        assert.strictEqual(await subscriptions_api.getVideosForSub(six.id), true);

        assert.deepStrictEqual((await listed()).slice(2), ['five:waiting', 'four:waiting', 'six:waiting', 'three:waiting']);

        // A scheduled check of one that is waiting, or already running, has nothing to add.
        const again = await subscriptions_api.checkSubscriptions();
        assert.deepStrictEqual([again.checked_count, again.skipped_count], [0, 6]);
    });

    it('says a check is waiting without forgetting when the last one was, and leaves no trace of one that is stopped', async function() {
        const last_check = { active: false, phase: 'complete', discovered_count: 7, completed_at: 1000 };
        const [, , three] = await add(['one', 'two', 'three'], { refresh_status: last_check });
        await subscriptions_api.checkSubscriptions();
        await opened('one', 'two');

        for (const sub of [await subscriptions_api.getSubscription(three.id), (await subscriptions_api.getSubscriptionSummaries()).find(sub => sub.id === three.id)]) {
            const { active, phase, discovered_count, completed_at } = sub.refresh_status;
            assert.deepStrictEqual({ active, phase, discovered_count, completed_at }, { active: true, phase: 'waiting', discovered_count: 0, completed_at: 1000 });
            assert.strictEqual(sub.downloading, false);
        }
        // Reported only: a restart must not find a check waiting that nothing will start.
        assert.strictEqual((await db_api.getRecord('subscriptions', { id: three.id })).refresh_status.phase, 'complete');

        assert.strictEqual(await subscriptions_api.cancelCheckSubscription(three.id), true);
        const { active, phase, discovered_count } = (await subscriptions_api.getSubscription(three.id)).refresh_status;
        assert.deepStrictEqual({ active, phase, discovered_count }, { active: false, phase: 'complete', discovered_count: 7 });
        // Nothing is left of it to stop, and it does not start once there is room.
        assert.strictEqual(await subscriptions_api.cancelCheckSubscription(three.id), false);
        await endAll();
        assert.deepStrictEqual(started, ['one', 'two']);
    });

    it('starts the next when a running check is stopped', async function() {
        const [one] = await add(['one', 'two', 'three']);
        await subscriptions_api.checkSubscriptions();
        await opened('one', 'two');
        stub(youtubedl_api, 'killYoutubeDLProcess', async () => end('one'));

        assert.strictEqual(await subscriptions_api.cancelCheckSubscription(one.id), true);

        await opened('three');
        assert.strictEqual(await phaseOf(one), 'cancelled');
    });

    it('passes over one that was removed or paused while it waited, but not one whose downloads started', async function() {
        const [, , removed, paused, busy] = await add(['one', 'two', 'removed', 'paused', 'busy']);
        await subscriptions_api.checkSubscriptions();
        await opened('one', 'two');

        await subscriptions_api.unsubscribe(removed.id, false);
        await subscriptions_api.updateSubscription({ id: paused.id, paused: true });
        assert.deepStrictEqual((await listed()).slice(2), ['busy:waiting']);
        await db_api.insertRecordIntoTable('download_queue', { uid: 'left-over', sub_id: busy.id, running: true, finished: false, error: null });

        await end('one');
        await opened('busy');
        assert.deepStrictEqual(started, ['one', 'two', 'busy']);
    });

    it('checks a paused subscription when asked to, even if that has to wait', async function() {
        await add(['one', 'two']);
        const [paused] = await add(['paused'], { paused: true });
        await subscriptions_api.checkSubscriptions();
        await opened('one', 'two');

        assert.strictEqual(await subscriptions_api.getVideosForSub(paused.id), true);
        await end('one');
        await opened('paused');
    });

    it('starts one check for two requests close together, however little room there is', async function() {
        const [, , three] = await add(['one', 'two', 'three']);
        await subscriptions_api.checkSubscriptions();
        await opened('one', 'two');

        // Asked for again in the moment between leaving the line and starting.
        const real_get_subscription = subscriptions_api.getSubscription;
        stub(subscriptions_api, 'getSubscription', async (...args) => {
            const sub = await real_get_subscription(...args);
            if (args[0] === three.id) await settle();
            return sub;
        });
        await end('one');
        const again = [subscriptions_api.getVideosForSub(three.id), subscriptions_api.getVideosForSub(three.id)];
        await opened('three');
        await Promise.all(again);
        await settle();
        assert.deepStrictEqual(started, ['one', 'two', 'three']);
    });

    describe('the limit', function() {
        const limits = [
            [3, 3], ['3', 3], [1, 1], [2.9, 2],
            // No limit, as for downloads.
            [-1, 5],
            // None at a time would leave every check waiting for good.
            [0, 1],
            // Left empty, or not a number at all.
            ['', 2], [null, 2], ['many', 2]
        ];
        for (const [limit, expected] of limits) {
            it(`${JSON.stringify(limit)} checks ${expected} of five at once`, async function() {
                config_api.setConfigItem('ytdl_max_concurrent_subscription_checks', limit);
                await add(['one', 'two', 'three', 'four', 'five']);
                await subscriptions_api.checkSubscriptions();
                await waitFor(() => listings.size === expected, `${expected} checks`);
                await settle();
                assert.strictEqual(listings.size, expected);
            });
        }

        it('takes effect as soon as it is raised', async function() {
            await add(['one', 'two', 'three', 'four', 'five']);
            await subscriptions_api.checkSubscriptions();
            await opened('one', 'two');

            const setLimit = limit => {
                config_api.setConfigItem('ytdl_max_concurrent_subscription_checks', limit);
                // Said by the real one, which the temporary settings here stand in for.
                config_api.config_updated.next({ key: 'ytdl_max_concurrent_subscription_checks', new_value: limit });
            };
            setLimit(4);
            await opened('three', 'four');
            await settle();
            assert.strictEqual(listings.size, 4);

            // Lowered, it lets what is running finish and starts nothing until there is room.
            setLimit(1);
            await end('one');
            await end('two');
            await settle();
            assert.deepStrictEqual(open(), ['three', 'four']);
        });
    });

    it('lists each user their own checks', async function() {
        config_api.setConfigItem('ytdl_multi_user_mode', true);
        await add(['one', 'three'], { user_uid: 'alice' });
        await add(['two', 'four'], { user_uid: 'bob' });
        await subscriptions_api.checkSubscriptions();
        await opened('one', 'three');

        assert.deepStrictEqual(await listed('alice'), ['one:collecting', 'three:collecting']);
        assert.deepStrictEqual(await listed('bob'), ['two:waiting', 'four:waiting']);
        assert.deepStrictEqual(await listed('carol'), []);
        // Only what a row needs, however much the subscription holds.
        const [check] = await subscriptions_api.getSubscriptionChecks('alice');
        assert.deepStrictEqual(Object.keys(check).filter(key => check[key] !== undefined).sort(), ['id', 'isPlaylist', 'name', 'refresh_status', 'url']);
    });
});
