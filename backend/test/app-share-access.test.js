const assert = require('assert');
const path = require('path');
const {startApp, addSampleMedia} = require('./helpers/app-process');

/*************************************************
 * A share link opens one file, or one playlist, to
 * somebody who is not signed in. optionalJwt checks
 * the share and the route's handler then acts on
 * the request, so the two have to be reading the
 * same values. Through the real server, since that
 * agreement is a property of every route a share
 * reaches.
 ************************************************/
describe('What a share link opens on a running server', function() {
    this.timeout(30000);
    let app, file_share, playlist_share;
    const tokens = {};
    const files = {};
    const playlists = {};
    const anonymous = (route, method = 'post') => app.api[method](route).timeout(5000);

    before(async function() {
        app = await startApp({env: {ytdl_multi_user_mode: 'true', ytdl_max_concurrent_downloads: '0'}});
        for (const uid of ['admin', 'alice', 'bob']) {
            await app.api.post('/api/auth/register').send({userid: uid, username: uid, password: `${uid}-password`}).expect(200);
            tokens[uid] = (await app.api.post('/api/auth/login').send({username: uid, password: `${uid}-password`}).expect(200)).body.token;
        }
        for (const uid of ['alice', 'bob']) {
            for (const name of ['one', 'two']) {
                await addSampleMedia(path.join(app.media.users, uid, 'video'), {name, info: {id: `${uid}-${name}`, title: `${uid}-${name}`}});
            }
        }
        await app.api.post('/api/runTask').query({jwt: tokens.admin}).send({task_key: 'missing_db_records'}).expect(200);
        for (const uid of ['alice', 'bob']) {
            const mp4s = (await app.api.get('/api/getMp4s').query({jwt: tokens[uid]}).expect(200)).body.mp4s;
            files[uid] = mp4s.sort((a, b) => a.id.localeCompare(b.id));
            assert.strictEqual(files[uid].length, 2);
            playlists[uid] = (await app.api.post('/api/createPlaylist').query({jwt: tokens[uid]})
                .send({playlistName: `${uid}-list`, uids: [files[uid][0].uid]}).expect(200)).body.new_playlist;
        }
        // alice shares her first file, and a playlist holding it. bob shares nothing.
        await app.api.post('/api/enableSharing').query({jwt: tokens.alice}).send({uid: files.alice[0].uid, is_playlist: false}).expect(200);
        await app.api.post('/api/enableSharing').query({jwt: tokens.alice}).send({uid: playlists.alice.id, is_playlist: true}).expect(200);
        file_share = {uuid: 'alice', uid: files.alice[0].uid};
        playlist_share = {uuid: 'alice', playlist_id: playlists.alice.id};
    });
    after(async function() { if (app) await app.stop(); });

    it('opens what was shared', async function() {
        const file = (await anonymous('/api/getFile').send(file_share).expect(200)).body.file;
        assert.strictEqual(file.title, 'alice-one');
        await anonymous('/api/downloadFileFromServer').send(file_share).expect(200);
        await anonymous('/api/stream', 'get').query(file_share).set('Range', 'bytes=0-0').expect(206);
        await anonymous('/api/stream', 'head').query(file_share).expect(200);

        const listed = (await anonymous('/api/getPlaylist').send({...playlist_share, include_file_metadata: true}).expect(200)).body;
        assert.strictEqual(listed.playlist.name, 'alice-list');
        assert.deepStrictEqual(listed.file_objs.map(file => file.title), ['alice-one']);
        await anonymous('/api/stream', 'get').query({...playlist_share, uid: files.alice[0].uid}).set('Range', 'bytes=0-0').expect(206);
    });

    it('does not check a share in the query and then act on the body', async function() {
        for (const query of [file_share, playlist_share]) {
            for (const uid of [files.bob[0].uid, files.alice[1].uid]) {
                await anonymous('/api/getFile').query(query).send({uid}).expect(401);
                await anonymous('/api/downloadFileFromServer').query(query).send({uid}).expect(401);
            }
            await anonymous('/api/getPlaylist').query(query).send({playlist_id: playlists.bob.id}).expect(401);
            await anonymous('/api/downloadFileFromServer').query(query).send({playlist_id: playlists.bob.id}).expect(401);
        }
    });

    it('does not check a share in the body of a GET and then act on the query', async function() {
        for (const body of [file_share, {...playlist_share, uid: files.alice[0].uid}]) {
            for (const uid of [files.bob[0].uid, files.alice[1].uid]) {
                for (const route of ['/api/stream', '/api/streamSubtitle']) {
                    await anonymous(route, 'get').query({uid}).send(body).expect(401);
                }
            }
        }
    });

    // The database reads an object such as {"$ne": null} as an operator, which matches
    // records whose ids the caller does not know.
    it('takes ids only, not database operators', async function() {
        const operators = [{$ne: 'nothing'}, {$ne: null}, {$regex: '.'}, ['alice']];
        for (const operator of operators) {
            for (const body of [
                {...file_share, uuid: operator},
                {...file_share, uid: operator},
                {...playlist_share, uuid: operator},
                {...playlist_share, playlist_id: operator},
                {...file_share, sub_id: operator}
            ]) {
                for (const route of ['/api/getFile', '/api/getPlaylist', '/api/downloadFileFromServer']) {
                    await anonymous(route).send(body).expect(401);
                }
            }
        }
        await anonymous('/api/stream', 'get').query(`uuid=alice&uid=${file_share.uid}&uid=${files.bob[0].uid}`).expect(401);
    });

    it('needs a file or a playlist to be named', async function() {
        for (const route of ['/api/getFile', '/api/getPlaylist', '/api/downloadFileFromServer']) {
            await anonymous(route).send({uuid: 'alice'}).expect(401);
            await anonymous(route).send({uuid: 'alice', sub_id: 'any'}).expect(401);
        }
    });

    it('keeps a playlist share to the files in it', async function() {
        await anonymous('/api/downloadFileFromServer').send({...playlist_share, uid: files.alice[1].uid}).expect(401);
        await anonymous('/api/stream', 'get').query({...playlist_share, uid: files.alice[1].uid}).expect(401);
    });
});
