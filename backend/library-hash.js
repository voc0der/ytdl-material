const crypto = require('node:crypto');
const db_api = require('./db');

/*************************************************
 * One value that changes whenever anything a
 * library mirror shows changes, and only then.
 *
 * A client that keeps its own copy of the library,
 * such as a media server plugin, asks for this on a
 * schedule and reads the whole catalog only when it
 * moved. Without it, every check costs a full read
 * of every account's files.
 *
 * It covers every account's files, playlists and
 * subscriptions, and each account's name and
 * whether it shares its library: adding, removing
 * or editing any of them, reordering a playlist, and
 * changing who may see whose files all move it.
 *
 * It is built from a fixed list of fields per table
 * rather than whole records, so what changes all
 * the time without changing the library leaves it
 * alone: view counts and favorites on files, and a
 * subscription's refresh progress, which moves
 * every time it is checked. Chapters and subtitles
 * live beside the media rather than in the
 * database; they are written with the download, so
 * a new or replaced file moves the hash anyway.
 *
 * Computed on request, from projections, so there
 * is no counter to keep in step with every write
 * path. Records are sorted by id first, so the
 * order a database returns them in does not matter.
 ************************************************/
const SOURCES = [
    {
        table: 'files',
        key: 'uid',
        fields: ['uid', 'user_uid', 'title', 'description', 'uploader', 'url', 'isAudio', 'duration',
            'upload_date', 'registered', 'sub_id', 'path', 'size', 'height', 'abr', 'vcodec', 'acodec',
            'category', 'thumbnailURL', 'thumbnail_updated_at', 'source_id', 'source_extractor']
    },
    {
        table: 'playlists',
        key: 'id',
        fields: ['id', 'user_uid', 'name', 'uids', 'thumbnailURL']
    },
    {
        table: 'subscriptions',
        key: 'id',
        fields: ['id', 'user_uid', 'name', 'isPlaylist', 'url', 'type']
    },
    {
        table: 'users',
        key: 'uid',
        fields: ['uid', 'name', 'library_shared']
    }
];

exports.SOURCES = SOURCES;

// Nested objects, such as a file's category, are written with sorted keys: databases do
// not all hand keys back in the order they were stored.
function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
    }
    return value === undefined ? null : value;
}

exports.canonical = canonical;

exports.compute = async () => {
    const hash = crypto.createHash('sha256');
    for (const {table, key, fields} of SOURCES) {
        const records = await db_api.getRecords(table, null, false, null, null, fields);
        const key_index = fields.indexOf(key);
        const rows = (Array.isArray(records) ? records : [])
            .map(record => fields.map(field => canonical(record[field])))
            .sort((a, b) => {
                const left = String(a[key_index]);
                const right = String(b[key_index]);
                return left < right ? -1 : left > right ? 1 : 0;
            });
        hash.update(table + '\n' + JSON.stringify(rows) + '\n');
    }
    return hash.digest('hex');
}
