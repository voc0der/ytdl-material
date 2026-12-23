const assert = require('assert');
const fs = require('fs-extra');
const path = require('path');

const { startApp } = require('./helpers/app-process');

// Stands in for yt-dlp. A listing stays open until a file named after its channel appears.
const FAKE_YT_DLP = `#!${process.execPath}
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
const url = args.find(arg => arg.startsWith('http')) || '';
if (args.includes('--dump-single-json')) { console.log(JSON.stringify({entries: []})); process.exit(0); }
if (!url) { console.log('2026.12.20'); process.exit(0); }
const name = url.split('/').pop();
fs.appendFileSync(path.join(__dirname, 'started.txt'), name + '\\n');
setInterval(() => { if (fs.existsSync(path.join(__dirname, 'end-' + name))) process.exit(0); }, 20);
`;

/*************************************************
 * The check the server runs as it starts, with
 * more subscriptions than it may check at once.
 ************************************************/
describe('Subscription checks as the server starts', function() {
    this.timeout(30000);

    let app;
    let bin;
    const NAMES = ['alpha', 'bravo', 'charlie', 'delta', 'echo'];
    // By name: of two started together, either may be the first to get as far as saying so.
    const started = async () => (await fs.readFile(path.join(bin, 'started.txt'), 'utf8')).split('\n').filter(Boolean).sort();
    const end = name => fs.writeFile(path.join(bin, `end-${name}`), '');
    const checks = async () => (await app.api.post('/api/getSubscriptionChecks').send({}).expect(200)).body.subscriptions;
    const phases = async () => (await checks()).map(sub => `${sub.name}:${sub.refresh_status.phase}`);
    const waitForStarted = async count => {
        const start = Date.now();
        while (Date.now() - start < 10000) {
            if ((await started()).length >= count) return;
            await new Promise(resolve => setTimeout(resolve, 30));
        }
        assert.fail(`only ${await started()} started\n--- server output ---\n${app.output()}`);
    };

    before(async function() {
        app = await startApp({
            env: {ytdl_max_concurrent_downloads: '0'},
            prepare: async ({root}) => {
                bin = path.join(root, 'appdata', 'bin');
                await fs.ensureDir(bin);
                await fs.writeFile(path.join(bin, 'yt-dlp'), FAKE_YT_DLP, {mode: 0o755});
                await fs.writeFile(path.join(bin, 'started.txt'), '');
                await fs.writeJSON(path.join(root, 'appdata', 'db.json'), {subscriptions: NAMES.map(name => ({
                    id: `id-${name}`, name, url: `https://example.com/c/${name}`, type: 'video', isPlaylist: false, paused: false,
                    source_info_checked_at: Date.now()
                }))});
                // As an older version left it, without the setting.
                const config_path = path.join(root, 'appdata', 'default.json');
                const config = await fs.readJSON(config_path);
                delete config.YtdlMaterial.Downloader.max_concurrent_subscription_checks;
                await fs.writeJSON(config_path, config);
            }
        });
    });

    after(async function() {
        for (const name of NAMES) await end(name);
        if (app) await app.stop();
    });

    it('starts two and lists the rest as waiting, already answering while they do', async function() {
        await waitForStarted(2);

        assert.deepStrictEqual(await phases(), ['alpha:collecting', 'bravo:collecting', 'charlie:waiting', 'delta:waiting', 'echo:waiting']);
        assert.deepStrictEqual(await started(), ['alpha', 'bravo']);
        const {body} = await app.api.post('/api/getSubscription').send({id: 'id-echo'}).expect(200);
        assert.strictEqual(body.subscription.refresh_status.phase, 'waiting');
    });

    it('starts the next once one ends', async function() {
        await end('bravo');
        await waitForStarted(3);
        assert.deepStrictEqual(await phases(), ['alpha:collecting', 'charlie:collecting', 'delta:waiting', 'echo:waiting']);
    });

    it('shows the limit in the settings, and starts more as soon as a higher one is saved', async function() {
        const {body} = await app.api.get('/api/config').expect(200);
        const config = body.config_file;
        assert.strictEqual(config.YtdlMaterial.Downloader.max_concurrent_subscription_checks, 2);

        config.YtdlMaterial.Downloader.max_concurrent_subscription_checks = 3;
        await app.api.post('/api/setConfig').send({new_config_file: config}).expect(200);

        await waitForStarted(4);
        assert.deepStrictEqual(await phases(), ['alpha:collecting', 'charlie:collecting', 'delta:collecting', 'echo:waiting']);
    });

    it('takes one out of line when asked to stop it', async function() {
        const {body} = await app.api.post('/api/cancelCheckSubscription').send({sub_id: 'id-echo'}).expect(200);
        assert.strictEqual(body.success, true);
        assert.deepStrictEqual(await phases(), ['alpha:collecting', 'charlie:collecting', 'delta:collecting']);

        for (const name of ['alpha', 'charlie', 'delta']) await end(name);
        const start = Date.now();
        while ((await checks()).length > 0 && Date.now() - start < 10000) await new Promise(resolve => setTimeout(resolve, 30));
        assert.deepStrictEqual(await checks(), []);
        assert.deepStrictEqual(await started(), ['alpha', 'bravo', 'charlie', 'delta']);
    });
});
