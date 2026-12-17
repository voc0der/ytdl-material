const assert = require('assert');
const fs = require('fs-extra');
const path = require('path');

const { startApp } = require('./helpers/app-process');
const { INTERFACE_LANGUAGES } = require('../consts');

const REPO = path.resolve(__dirname, '..', '..');
const CATALOGS = path.join(REPO, 'src', 'assets', 'i18n');

/*************************************************
 * The language browsers start in, until someone
 * picks their own. The server only hands out one
 * the interface has, so a typo in the environment
 * gives English and a line in the log.
 ************************************************/
describe('The default language', function() {
    this.timeout(30000);

    it('can be any language the interface is translated into', function() {
        const catalogs = fs.readdirSync(CATALOGS)
            .map(file => file.match(/^messages\.(.+)\.xlf$/)?.[1])
            .filter(language => language && language !== 'en')
            .filter(language => /<target[^>]*>[^<]/.test(fs.readFileSync(path.join(CATALOGS, `messages.${language}.xlf`), 'utf8')));

        assert(catalogs.length > 0);
        assert.deepStrictEqual([...INTERFACE_LANGUAGES].sort(), ['en', 'en-GB', ...catalogs].sort());
    });

    it('is documented with every one of them', function() {
        const reference = fs.readFileSync(path.join(REPO, 'docs', 'reference', 'environment.md'), 'utf8');
        const table = reference.split('### Languages')[1].split(/^## /m)[0];
        const documented = [...table.matchAll(/^\| `([^`]+)` \|/gm)].map(match => match[1]);

        assert.deepStrictEqual(documented.sort(), [...INTERFACE_LANGUAGES].sort());
    });

    describe('in a running server', function() {
        let app;

        afterEach(async function() {
            if (app) await app.stop();
            app = null;
        });

        const WARNING = /ytdl_default_language is '.*', which the interface is not translated into/;
        const defaultLanguage = async () => (await app.api.get('/api/config').expect(200)).body.config_file.YtdlMaterial.Themes.default_language;

        it('is English when nothing is set', async function() {
            app = await startApp();

            assert.strictEqual(await defaultLanguage(), 'en');
            assert.doesNotMatch(app.output(), WARNING);
        });

        it('reaches a browser that has not signed in, in multi-user mode', async function() {
            app = await startApp({env: {ytdl_default_language: 'de', ytdl_multi_user_mode: 'true'}});

            assert.strictEqual(await defaultLanguage(), 'de');
            assert.doesNotMatch(app.output(), WARNING);
        });

        for (const [given, language] of [['PT-br', 'pt-BR'], [' zh_hant ', 'zh-Hant'], ['', 'en']]) {
            it(`reads '${given}' as ${language}`, async function() {
                app = await startApp({env: {YTDL_DEFAULT_LANGUAGE: given}});

                assert.strictEqual(await defaultLanguage(), language);
                assert.doesNotMatch(app.output(), WARNING);
            });
        }

        it('is English for a language there is no translation for, and the log says which there are', async function() {
            app = await startApp({env: {ytdl_default_language: '../xx'}});

            assert.strictEqual(await defaultLanguage(), 'en');
            assert.match(app.output(), WARNING);
            assert(app.output().includes(INTERFACE_LANGUAGES.join(', ')));
        });

        it('is checked again when the settings are saved', async function() {
            app = await startApp();
            const {config_file} = (await app.api.get('/api/config').expect(200)).body;

            config_file.YtdlMaterial.Themes.default_language = 'fr';
            await app.api.post('/api/setConfig').send({new_config_file: config_file}).expect(200);
            assert.strictEqual(await defaultLanguage(), 'fr');

            config_file.YtdlMaterial.Themes.default_language = 'klingon';
            await app.api.post('/api/setConfig').send({new_config_file: config_file}).expect(200);
            assert.strictEqual(await defaultLanguage(), 'en');
            assert.match(app.output(), WARNING);
        });
    });
});
