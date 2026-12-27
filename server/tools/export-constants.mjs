/*************************************************
 * Writes server/data from the Node backend, which
 * stays the source of these values for as long as
 * both servers exist.
 *
 *   node server/tools/export-constants.mjs          writes the files
 *   node server/tools/export-constants.mjs --check  fails when one is out of date
 ************************************************/
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const backend = path.resolve(here, '../../backend');
const data = path.resolve(here, '../data');
const require = createRequire(path.join(backend, 'package.json'));

// config.js keeps its defaults to itself, but writes them out when there is no config file.
// The logger writes to appdata/logs, so all of it happens in a throwaway folder.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdl-constants-'));
process.chdir(scratch);
process.env.YTDL_CONFIG_PATH = path.join(scratch, 'default.json');
for (const key of Object.keys(process.env)) if (/^ytdl_enable/i.test(key)) delete process.env[key];
process.env.ytdl_log_level = 'error';

const config = require('./config.js');
const consts = require('./consts.js');
const utils = require('./utils.js');
const mime = require('mime-types');
const compressible = require('compressible');
config.initialize();
const defaults = JSON.parse(fs.readFileSync(process.env.YTDL_CONFIG_PATH, 'utf8'));

const source = name => fs.readFileSync(path.join(backend, name), 'utf8');

// Two values their modules keep to themselves, read out of the source.
function evaluate(name, from, to, result) {
    const text = source(name);
    const start = text.indexOf(from);
    const end = text.indexOf(to, start);
    if (start < 0 || end < 0) throw new Error(`Could not find ${result} in backend/${name}.`);
    return vm.runInNewContext(`${text.slice(start, end)}; ${result}`);
}
const tables = evaluate('db.js', 'const tables = {', 'const tables_list', 'tables');
const categories = evaluate('categories.js', 'const DEFAULT_CATEGORY_TEMPLATES', '\nasync function', 'DEFAULT_CATEGORY_TEMPLATES');

// The API reference's page, as the package Node takes it from makes it.
let docsPage;
require('@scalar/express-api-reference').apiReference({url: '/openapi.yaml', pageTitle: 'ytdl-material API Reference'})(
    {}, {type() { return this; }, send(page) { docsPage = page; }}
);

// Every route of the Node server, so that this one can tell a route it does not have yet
// from one that does not exist.
const routes = [...source('app.js').matchAll(/^\s*app\.(get|post|put|delete)\('(\/(?:api|s)\/[^']*)'/gm)]
    .map(([, method, route]) => [method.toUpperCase(), route]);

// Text is written as it is, and anything else as JSON.
const files = {
    'docs.html': docsPage,
    'burn-page.css': evaluate('burn-pages.js', 'const STYLE = `', '\nexports.', 'STYLE'),
    'tables.json': tables,
    'default-categories.json': categories,
    'routes.json': routes,
    'compressible-types.json': [...new Set(Object.values(mime.types))].filter(type => compressible(type)).sort(),
    'config-items.json': Object.fromEntries(Object.values(config.CONFIG_ITEMS).map(item => [item.key, item.path])),
    'default-config.json': defaults,
    'constants.json': {
        version: consts.CURRENT_VERSION,
        available_permissions: consts.AVAILABLE_PERMISSIONS,
        interface_languages: consts.INTERFACE_LANGUAGES,
        sensitive_config_paths: config.SENSITIVE_CONFIG_PATHS,
        authenticated_only_config_paths: config.AUTHENTICATED_ONLY_CONFIG_PATHS,
        allowed_download_args: utils.ALLOWED_DOWNLOAD_ARGS,
        args_with_values: [...consts.YTDL_ARGS_WITH_VALUES]
    },
    // extension -> [type, type with its charset]
    'mime-types.json': Object.fromEntries(Object.keys(mime.types).sort().map(ext => [ext, [mime.lookup(ext), mime.contentType(ext)]]))
};

let stale = false;
for (const [name, value] of Object.entries(files)) {
    const target = path.join(data, name);
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 1) + '\n';
    if (process.argv.includes('--check')) {
        if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== text) {
            console.error(`server/data/${name} is out of date. Run: node server/tools/export-constants.mjs`);
            stale = true;
        }
    } else fs.writeFileSync(target, text);
}
process.chdir(os.tmpdir());
fs.rmSync(scratch, {recursive: true, force: true});
process.exit(stale ? 1 : 0);
