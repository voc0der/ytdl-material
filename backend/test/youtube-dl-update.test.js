const assert = require('assert');
const fs = require('fs');
const fs_extra = require('fs-extra');
const os = require('os');
const path = require('path');
const Module = require('module');
const { createRequire } = require('module');

// Looking for, and fetching, a newer yt-dlp, with the network replaced and nothing written
// over the real binary.
describe('Updating yt-dlp', function() {
    let errors;
    let warnings;
    let answer;
    let api;

    beforeEach(function() {
        errors = [];
        warnings = [];
        answer = async () => { throw new Error('no network in tests'); };
        const filename = path.resolve(__dirname, '../youtube-dl.js');
        const instance = new Module(filename, module);
        instance.filename = filename;
        instance.paths = module.paths;
        const stubs = {
            './logger': {debug() {}, warn: message => warnings.push(message), info() {}, error: message => errors.push(message instanceof Error ? message.message : message)},
            './config.js': {
                isYtDlpImpersonationDependencyEnvEnabled: () => false,
                getConfigItem: key => ({ytdl_default_downloader: 'yt-dlp'})[key]
            }
        };
        const moduleRequire = createRequire(filename);
        instance.require = name => Object.hasOwn(stubs, name) ? stubs[name] : moduleRequire(name);
        // The module keeps the fetch it finds when it loads, so it gets one that asks the test.
        const original_fetch = global.fetch;
        global.fetch = (...args) => answer(...args);
        try {
            instance._compile(fs.readFileSync(filename, 'utf8'), filename);
        } finally {
            global.fetch = original_fetch;
        }
        api = instance.exports;
    });

    it('finds the version the latest release is tagged with', async function() {
        answer = async () => ({json: async () => ({tag_name: '2026.01.01'})});
        assert.strictEqual(await api.getLatestUpdateVersion('yt-dlp'), '2026.01.01');
        assert.deepStrictEqual(errors, []);
    });

    it('finds no newer version when the release lookup has no tag or fails', async function() {
        answer = async () => ({json: async () => ({message: 'API rate limit exceeded'})});
        assert.strictEqual(await api.getLatestUpdateVersion('yt-dlp'), null);

        answer = async () => { throw new Error('offline'); };
        assert.strictEqual(await api.getLatestUpdateVersion('yt-dlp'), null);

        assert.deepStrictEqual(errors, [
            'Failed to check yt-dlp version for an update.',
            'Failed to check yt-dlp version for an update.',
            'offline'
        ]);
    });

    it('keeps the binary it has when the download is refused', async function() {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdl-update-'));
        const output_path = path.join(dir, 'yt-dlp');
        try {
            answer = async () => ({ok: false, status: 404});
            await api.updateYoutubeDL('2026.01.01', output_path, 'yt-dlp');

            assert(!fs.existsSync(output_path));
            assert.deepStrictEqual(errors, ['Failed to download new yt-dlp version: 2026.01.01', 'HTTP 404']);
        } finally {
            fs.rmSync(dir, {recursive: true, force: true});
        }
    });

    // The binary and its details live under appdata/ in the working directory, so these run
    // in a scratch one.
    describe('in a scratch app directory', function() {
        const binary = path.join('appdata', 'bin', 'yt-dlp');
        let dir;
        let original_cwd;
        let original_umask;

        const mode = file => fs.statSync(file).mode & 0o777;

        beforeEach(function() {
            original_cwd = process.cwd();
            original_umask = process.umask(0o022);
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdl-update-'));
            process.chdir(dir);
            fs.mkdirSync(path.join('appdata', 'bin'), {recursive: true});
        });

        afterEach(function() {
            process.chdir(original_cwd);
            process.umask(original_umask);
            fs.rmSync(dir, {recursive: true, force: true});
        });

        it('replaces a world-writable binary with a new file only its owner can write (#797)', async function() {
            fs.writeFileSync(binary, 'old binary');
            fs.chmodSync(binary, 0o777);
            const running = fs.openSync(binary, 'r');
            try {
                process.umask(0o027);
                answer = async () => new Response('new binary');
                await api.updateYoutubeDL('2026.01.01', null, 'yt-dlp');

                assert.deepStrictEqual(errors, []);
                assert.strictEqual(fs.readFileSync(binary, 'utf8'), 'new binary');
                assert.strictEqual(mode(binary), 0o750, 'the mode is 0755 less the umask');
                assert.deepStrictEqual(fs.readdirSync(path.dirname(binary)), ['yt-dlp']);
                const details = JSON.parse(fs.readFileSync(path.join('appdata', 'youtube-dl.json'), 'utf8'));
                assert.strictEqual(details['yt-dlp'].version, '2026.01.01');
                // A yt-dlp already running keeps reading the file it started from.
                assert.strictEqual(fs.readFileSync(running, 'utf8'), 'old binary');
            } finally {
                fs.closeSync(running);
            }
        });

        it('leaves the binary runnable by its owner whatever the umask', async function() {
            process.umask(0o177);
            answer = async () => new Response('new binary');
            await api.updateYoutubeDL('2026.01.01', null, 'yt-dlp');

            assert.deepStrictEqual(errors, []);
            assert.strictEqual(mode(binary), 0o700);
        });

        it('keeps the old binary, and no partial file, when the download breaks off', async function() {
            fs.writeFileSync(binary, 'old binary', {mode: 0o755});
            answer = async () => ({ok: true, body: new ReadableStream({
                pull(controller) {
                    controller.enqueue(new TextEncoder().encode('partial'));
                    controller.error(new Error('connection reset'));
                }
            })});
            await api.updateYoutubeDL('2026.01.01', null, 'yt-dlp');

            assert.deepStrictEqual(errors, ['Failed to download new yt-dlp version: 2026.01.01', 'connection reset']);
            assert.strictEqual(fs.readFileSync(binary, 'utf8'), 'old binary');
            assert.strictEqual(mode(binary), 0o755);
            assert.deepStrictEqual(fs.readdirSync(path.dirname(binary)), ['yt-dlp']);
            assert(!fs.existsSync(path.join('appdata', 'youtube-dl.json')), 'no new version was recorded');
        });

        it('narrows a binary an earlier version left world-writable, and only that', async function() {
            fs.writeFileSync(binary, 'old binary');
            fs.chmodSync(binary, 0o777);
            await api.checkForYoutubeDLUpdate('yt-dlp');
            assert.strictEqual(mode(binary), 0o755);

            fs.chmodSync(binary, 0o775);
            await api.checkForYoutubeDLUpdate('yt-dlp');
            assert.strictEqual(mode(binary), 0o775, 'a mode someone chose is left alone');

            // The release lookup has no network, so neither check replaced the binary.
            assert.strictEqual(fs.readFileSync(binary, 'utf8'), 'old binary');
        });

        it('says so, and carries on, when a world-writable binary is not its own to narrow', async function() {
            fs.writeFileSync(binary, 'old binary');
            fs.chmodSync(binary, 0o777);
            const chmod = fs_extra.chmod;
            fs_extra.chmod = async () => { throw Object.assign(new Error('EPERM: operation not permitted'), {code: 'EPERM'}); };
            try {
                await api.checkForYoutubeDLUpdate('yt-dlp');
            } finally {
                fs_extra.chmod = chmod;
            }
            assert.strictEqual(mode(binary), 0o777);
            assert(warnings.some(message => /Could not narrow the permissions of '.*yt-dlp': EPERM/.test(message)), warnings.join('\n'));
        });
    });
});
