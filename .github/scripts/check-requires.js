// Exits 1 when a relative require() in a .js file under the given directory does not
// resolve to a file inside that directory.
//
// build.yml runs it on the staged release tree. That tree is copied from a list of backend
// folders, and a folder missing from the list made every release ZIP from v1.0.0 to v1.4.3
// fail at startup with "Cannot find module './lowdb-compat'" (#808). It resolves paths
// only: none of the code it checks is run.
const fs = require('fs');
const path = require('path');

// public holds the browser bundle and node_modules installed packages: neither is backend
// code whose local paths need checking.
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'public']);
const RELATIVE_REQUIRE = /require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;

if (!process.argv[2]) {
  console.error('usage: node check-requires.js <directory>');
  process.exit(2);
}

const root = path.resolve(process.argv[2]);
const unresolved = [];
let checked = 0;

function resolvesInsideRoot(target) {
  try {
    const resolved = require.resolve(target);
    return resolved.startsWith(root + path.sep);
  } catch {
    return false;
  }
}

function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) walk(entryPath);
      continue;
    }
    if (!entry.name.endsWith('.js')) continue;

    const source = fs.readFileSync(entryPath, 'utf8');
    for (const match of source.matchAll(RELATIVE_REQUIRE)) {
      checked++;
      if (!resolvesInsideRoot(path.resolve(directory, match[1]))) {
        unresolved.push(`${path.relative(root, entryPath)}: require('${match[1]}')`);
      }
    }
  }
}

walk(root);

// A wrong directory would otherwise pass with nothing checked.
if (checked === 0) {
  console.error(`No relative requires found under ${root}.`);
  process.exit(1);
}
if (unresolved.length > 0) {
  console.error(`${unresolved.length} of ${checked} relative requires under ${root} do not resolve inside it:`);
  for (const line of unresolved) console.error(`  ${line}`);
  process.exit(1);
}
console.log(`All ${checked} relative requires under ${root} resolve.`);
