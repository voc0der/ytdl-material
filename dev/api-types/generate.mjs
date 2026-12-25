// Writes src/api-types: a TypeScript type for everything under components/schemas in
// `Public API v1.yaml`, and an index.ts that exports them all.
//
// ng-openapi-gen always writes an Angular client next to the types. The app sends its own
// requests, from posts.services.ts, so everything is generated into a temporary folder and
// only the types are copied out.
//
// src/api-types is replaced whole, so a type the app needs belongs in the spec: anything
// added there by hand is gone after the next run.
//
// Usage: npm run generate

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const OUTPUT = path.join(ROOT, 'src/api-types');

const work_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-types-'));
try {
    const generated = path.join(work_dir, 'generated');
    const config = path.join(work_dir, 'config.json');
    fs.writeFileSync(config, JSON.stringify({
        input: path.join(ROOT, 'Public API v1.yaml'),
        output: generated,
        silent: true,
        endOfLineStyle: 'lf',
        // The app also uses types that no documented route refers to.
        ignoreUnusedModels: false,
        // Types keep the spec's own names, and enum keys are their values in capitals.
        camelizeModelNames: false,
        enumStyle: 'upper',
        enumArray: false
    }));
    execFileSync(process.execPath, [path.join(ROOT, 'node_modules/ng-openapi-gen/lib/index.js'), '--config', config],
        // Its warnings are about the client; an error still ends the run with all it printed.
        {cwd: ROOT, stdio: ['ignore', 'inherit', 'pipe']});

    // A failed run must not leave the app without its types, so nothing is removed until the
    // new ones exist.
    const types = path.join(generated, 'models');
    const index = path.join(generated, 'models.ts');
    if (!fs.existsSync(types) || !fs.existsSync(index)) throw new Error('No types were generated.');

    fs.rmSync(OUTPUT, {recursive: true, force: true});
    fs.cpSync(types, path.join(OUTPUT, 'models'), {recursive: true});
    fs.copyFileSync(index, path.join(OUTPUT, 'index.ts'));
    console.log(`Wrote ${fs.readdirSync(types).length} types to ${path.relative(ROOT, OUTPUT)}`);
} finally {
    fs.rmSync(work_dir, {recursive: true, force: true});
}
