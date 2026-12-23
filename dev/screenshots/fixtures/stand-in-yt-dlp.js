#!/usr/bin/env node
// Stands in for yt-dlp in checks.mjs, which copies it over the real one: a listing goes on
// until the harness lets it finish, so what is being checked at any moment is up to the run
// and not to a network or a timer.
//
// Beside it, `started` gets a line for each listing begun, and a listing ends once `finish/`
// has a file named after the last part of its URL. Only the channel named in `uploads` has
// anything new to list.

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const url = args.find(arg => arg.startsWith('http')) ?? '';
const channel = url.split('/').pop();
const beside = name => path.join(__dirname, name);

if (args.includes('--version')) {
    console.log('2026.01.01');
} else if (args.includes('--dump-single-json')) {
    console.log(JSON.stringify({ _type: 'playlist', channel, title: channel, entries: [] }));
} else {
    fs.appendFileSync(beside('started'), `${channel}\n`);
    if (channel === fs.readFileSync(beside('uploads'), 'utf8')) {
        for (const number of [3, 2, 1]) {
            const upload = `https://example.com/watch/${channel}-${number}`;
            console.log(JSON.stringify({
                _type: 'url', extractor: 'generic', id: `${channel}-${number}`, title: `Field recording ${number}`, url: upload, webpage_url: upload
            }));
        }
    }
    setInterval(() => {
        if (fs.existsSync(path.join(beside('finish'), channel))) process.exit(0);
    }, 100);
}
