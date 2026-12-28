//! A site to download from: a program in the place of yt-dlp that writes the samples.

use crate::harness::{Folder, HERE};
use serde_json::{Value, json};
use std::fs;

/// What the program finds is in `site.json`, which is read at each call: `videos` by their id, and
/// `playlists` by theirs, as lists of ids. A video can have `info` of its own, a `file` to be
/// downloaded in place of the sample, `comments`, which can be `withheld` for a while, a
/// `lookup_error` or a `download_error`, and be
/// `listed` in another way than it is found. `listings` are whole answers for one address, of which
/// a list is one of videos by themselves. A video or a listing that is `held` is not finished until
/// it no longer is, or until the process is killed.
///
/// Things can go wrong with one as well: fields can be other when it is `found` or `fetched`, and it
/// can be `silent`, `lost`, so that no file is written, or have another `ending` or `sidecar`.
const YT_DLP: &str = r#"#!/usr/bin/env python3
import json, os, re, shutil, sys, time
from urllib.parse import parse_qs, urlparse

here = os.path.dirname(os.path.abspath(__file__))
args = sys.argv[1:]
if '--' not in args:
    print('2026.12.20')
    sys.exit()
with open(os.path.join(here, 'calls.jsonl'), 'a') as calls:
    calls.write(json.dumps(args) + '\n')

def site(kind, name):
    with open(os.path.join(here, 'site.json')) as file:
        return json.load(file).get(kind, {}).get(name)

def option(name):
    # The last one is the one yt-dlp takes.
    return args[len(args) - args[::-1].index(name)] if name in args else None

def say(text):
    print(text, file=sys.stderr, flush=True)

def info_of(id):
    video = site('videos', id) or {}
    info = {'id': id, 'title': 'Video ' + id, 'extractor': 'generic', 'extractor_key': 'Generic',
        'webpage_url': url, 'uploader': 'Somebody', 'duration': 1, 'upload_date': '20260102'}
    info.update(video.get('info', {}))
    info['fulltitle'] = info['title']
    return video, info

url = args[args.index('--') + 1]
if '--flat-playlist' in args and (whole := site('listings', url)):
    while 'held' in whole:
        time.sleep(0.02)
        whole = site('listings', url)
    if ':' in (option('--playlist-items') or ''):
        first, last = option('--playlist-items').split(':')
        whole['entries'] = whole['entries'][int(first) - 1:int(last)]
    for item in whole if isinstance(whole, list) else [whole]:
        print(json.dumps(item))
    sys.exit()
query = parse_qs(urlparse(url).query)
is_playlist = 'list' in query or '/playlist/' in url
name = (query.get('list') or query.get('v') or [url.rsplit('/', 1)[1]])[0]
if '--write-comments' in args:
    while (site('videos', name) or {}).get('withheld'):
        time.sleep(0.02)
    print(json.dumps({'id': name, 'comments': (site('videos', name) or {}).get('comments', [])}))
    sys.exit()
listing = site('playlists', name) if is_playlist else None
if is_playlist and listing is None:
    say('ERROR: ' + name + ': The playlist does not exist.')
    sys.exit(1)
if isinstance(listing, list):
    listing = {'title': name, 'ids': listing}

if '--flat-playlist' in args and '--dump-json' in args:
    # One line each, as a subscription has them.
    for id in listing['ids']:
        url = 'https://example.com/watch/' + id
        print(json.dumps(info_of(id)[1]), flush=True)
    sys.exit()

if '--flat-playlist' in args:
    entries = []
    for id in listing['ids']:
        video, info = info_of(id)
        entries.append(video.get('listed') or {name: info[name] for name in ['id', 'title', 'uploader', 'duration']})
    count = listing.get('count', len(entries))
    print(json.dumps({'_type': 'playlist', 'title': listing['title'], 'playlist_count': count, 'entries': entries}))
    sys.exit()

ids = list(enumerate(listing['ids'] if listing else [name], 1))
if option('--playlist-items'):
    picked = set()
    for part in option('--playlist-items').split(','):
        first, _, last = part.partition('-')
        picked.update(range(int(first), int(last or first) + 1))
    ids = [(at, id) for at, id in ids if at in picked]
downloads = '--dump-json' not in args
audio = '-x' in args
failed = False
for count, (at, id) in enumerate(ids, 1):
    video, info = info_of(id)
    problem = video.get('download_error' if downloads else 'lookup_error')
    if problem:
        say('ERROR: [generic] ' + id + ': ' + problem)
        failed = True
        continue
    kind = 'mp3' if audio else 'mp4'
    source = video.get('file') or os.path.join(SAMPLES, f'sample_{kind}.{kind}')
    info['ext'] = 'webm' if audio else source.rsplit('.', 1)[1]
    if listing:
        info.update({'webpage_url': 'https://example.com/watch/' + id, 'playlist_index': at,
            'playlist_title': listing['title']})
    file = re.sub(r'%\((\w+)\)s', lambda field: str(info[field[1]]), option('-o') or '%(title)s').replace('%%', '%')
    info['_filename'] = file
    info.update(video.get('fetched' if downloads else 'found', {}))
    if downloads and video.get('silent'):
        continue
    if not downloads or '-j' in args:
        print(json.dumps(info), flush=True)
    if not downloads:
        continue
    say(f'[download] Downloading item {count} of {len(ids)}')
    say('[download]  40.0% of 1.00MiB at 1.00MiB/s')
    while (site('videos', id) or {}).get('held'):
        time.sleep(0.02)
    base = os.path.splitext(file)[0]
    os.makedirs(os.path.dirname(file), exist_ok=True)
    if not video.get('lost'):
        shutil.copyfile(source, (base + '.mp3' if audio else file) + video.get('ending', ''))
    if '--write-info-json' in args:
        with open(base + '.info.json', 'w') as sidecar:
            sidecar.write(video.get('sidecar', json.dumps(info)))
sys.exit(1 if failed else 0)
"#;

const BIN: &str = "appdata/bin";

/// Puts the program where the server has yt-dlp. What it finds is every video there is asked for,
/// and no playlist.
pub fn install(root: &Folder) {
    let samples = json!(format!("{HERE}/tests/samples")).to_string();
    root.write_program(&format!("{BIN}/yt-dlp"), &YT_DLP.replace("SAMPLES", &samples));
    root.write(&format!("{BIN}/calls.jsonl"), "");
    set(root, json!({}), json!({}));
}

/// Changes what the program finds. It is put in place whole, as it can be read at any time.
pub fn write(root: &Folder, site: Value) {
    let new = root.write_json(&format!("{BIN}/site.new"), &site);
    fs::rename(new, root.at(&format!("{BIN}/site.json"))).unwrap();
}

pub fn set(root: &Folder, videos: Value, playlists: Value) {
    write(root, json!({"videos": videos, "playlists": playlists}));
}

/// Has the program answer a listing of these addresses with these.
pub fn set_listings(root: &Folder, listings: Value) {
    write(root, json!({"listings": listings}));
}

/// The arguments of each call so far.
pub fn calls(root: &Folder) -> Vec<Vec<String>> {
    root.read(&format!("{BIN}/calls.jsonl")).lines().map(|line| serde_json::from_str(line).unwrap()).collect()
}

pub fn watch(id: &str) -> String {
    format!("https://example.com/watch/{id}")
}

pub fn playlist(name: &str) -> String {
    format!("https://example.com/playlist/{name}")
}
