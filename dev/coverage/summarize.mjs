// Reads the lcov report of the frontend's tests and prints its line coverage.
//
// Line coverage, not statements or branches: it is the number people expect a coverage
// badge to mean.
//
// Exits non-zero unless every line is covered and no file is missing from the report.

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const REPORT = 'coverage/ytdl-material/lcov.info';

// Everything under src that is not a test, a type declaration, or generated.
const expected = fs.readdirSync(path.join(ROOT, 'src'), {recursive: true})
    .map(file => path.join('src', file))
    .filter(file => file.endsWith('.ts')
        && !file.endsWith('.spec.ts')
        && !file.endsWith('.d.ts')
        && !file.includes('/api-types/')
        && !file.includes('/testing/')
        && !file.endsWith('/test-setup.ts'));

if (!fs.existsSync(path.join(ROOT, REPORT))) {
    console.error(`No report at ${REPORT} -- run dev/coverage/coverage.sh`);
    process.exit(1);
}

// LF is the number of instrumented lines in a file, LH the number that were hit.
let found = 0;
let hit = 0;
const reported = new Set();
const uncovered = [];
for (const record of fs.readFileSync(path.join(ROOT, REPORT), 'utf8').split('end_of_record')) {
    const source = record.match(/^SF:(.+)$/m);
    if (!source) continue;
    const file = path.relative(ROOT, path.resolve(ROOT, source[1]));
    reported.add(file);
    found += Number(record.match(/^LF:(\d+)$/m)?.[1] ?? 0);
    hit += Number(record.match(/^LH:(\d+)$/m)?.[1] ?? 0);
    const lines = [...record.matchAll(/^DA:(\d+),0\b/gm)].map(match => match[1]);
    if (lines.length) uncovered.push(`${file}: ${lines.join(', ')}`);
}

const percent = found === 0 ? 0 : (hit / found) * 100;
const rounded = percent.toFixed(1);
// shields.io's own thresholds for coverage badges.
const color = percent >= 80 ? 'brightgreen' : percent >= 60 ? 'yellow' : percent >= 40 ? 'orange' : 'red';
console.log(`\n  ${rounded}%  (${hit}/${found} lines, ${reported.size} files)\n`);
console.log(`  README badge:\n  https://img.shields.io/badge/frontend%20coverage-${rounded}%25-${color}\n`);

// A file that is on disk but absent from the report is not counted as uncovered -- it is not
// counted at all, which quietly inflates the result.
const missing = expected.filter(file => !reported.has(file));
if (missing.length) {
    console.error(`  Missing from the report, and from the percentage above:\n    ${missing.join('\n    ')}\n`);
}
if (uncovered.length) {
    console.error(`  100% line coverage is required. Not covered:\n    ${uncovered.join('\n    ')}\n`);
}
// Compare the counts: the percentage is rounded, so it can say 100.0% with a line missed.
if (hit !== found || found === 0 || missing.length) process.exitCode = 1;
