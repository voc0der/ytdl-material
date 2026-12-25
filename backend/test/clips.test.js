const { assert, fs, path, exec, db_api, files_api, archive_api, useTemporaryMediaRoots } = require('./test-shared');
const logger = require('../logger');

// A clip is part of a video: downloaded with Crop file, or snipped from a file in the library. It
// is never the video, so it must not stop the video being downloaded, nor be removed as a copy of it.
describe('Clips', function() {
    const VIDEO = 'abcdefghijk';
    const LINK = `https://www.youtube.com/watch?v=${VIDEO}`;
    const video_key = files_api.buildDuplicateKey('Youtube', VIDEO);
    const info = { id: VIDEO, extractor: 'youtube', extractor_key: 'Youtube', webpage_url: LINK, duration: 212, title: 'Video' };
    const clipKey = suffix => files_api.buildDuplicateKey('Youtube', `${VIDEO}${suffix}`);

    let media;
    let originals;
    let uids;
    const stub = (object, name, value) => { originals.push([object, name, object[name]]); object[name] = value; };
    const addFile = async (uid, fields = {}) => {
        uids.push(uid);
        await db_api.insertRecordIntoTable('files', { uid, isAudio: false, url: LINK, source_id: VIDEO, source_extractor: 'Youtube',
            duplicate_key: video_key, source_metadata_checked: true, duration: 212, registered: uids.length, user_uid: null, ...fields });
    };
    // Downloaded with Crop file before clips were marked: the video's key, the clip's length.
    const addOldClip = (uid, fields = {}) => addFile(uid, { duration: 15, ...fields });
    const addClip = (uid, start, end) => addFile(uid, { source_id: `${VIDEO}-clip-${start}-${end}`, duplicate_key: clipKey(`-clip-${start}-${end}`),
        duration: end - start, clip: { start, end } });

    beforeEach(function() { media = useTemporaryMediaRoots(); originals = []; uids = []; });
    afterEach(async function() {
        for (const [object, name, value] of originals.reverse()) object[name] = value;
        for (const uid of uids) await db_api.removeAllRecords('files', { uid });
        await db_api.removeAllRecords('archives', { id: VIDEO });
        media.restore();
    });

    describe('looking for a video in the library', function() {
        it('does not take a clip of it for the video, by key or by link', async function() {
            await addClip('clip', 10, 25);
            // A snip from before snips kept their range.
            await addFile('snip', { source_id: `${VIDEO}-snip-1-3`, duplicate_key: clipKey('-snip-1-3'), duration: 2 });
            assert.deepStrictEqual([...await files_api.findLinksAlreadyInLibrary([LINK], 'video')], []);

            // Only the info of the video, with its length, tells an unmarked clip from the video.
            await addOldClip('old-clip');
            assert.strictEqual(await files_api.findExistingDuplicateByInfo(info, 'video'), null);

            await addFile('whole');
            assert.strictEqual((await files_api.findExistingDuplicateByInfo(info, 'video')).uid, 'whole');
            assert.deepStrictEqual([...await files_api.findLinksAlreadyInLibrary([LINK], 'video')], [LINK]);
        });

        it('takes only the same clip for a clip, and never the video', async function() {
            await addFile('whole');
            const clip_info = range => files_api.buildClipInfo(info, 'clip', range);
            assert.strictEqual(await files_api.findExistingDuplicateByInfo(clip_info({ start: 10, end: 25 }), 'video'), null);

            await addClip('clip', 10, 25);
            assert.strictEqual((await files_api.findExistingDuplicateByInfo(clip_info({ start: 10, end: 25 }), 'video')).uid, 'clip');
            assert.strictEqual(await files_api.findExistingDuplicateByInfo(clip_info({ start: 30, end: 45 }), 'video'), null);
        });
    });

    it('gives a clip with no end the rest of its video, when it is known how long that is', function() {
        const open = files_api.buildClipInfo(info, 'clip', { start: 200, end: null });
        assert.deepStrictEqual([open.id, open.duration, open.ytdl_material.clip], [`${VIDEO}-clip-200`, 12, { start: 200, end: null }]);
        const unknown = files_api.buildClipInfo({ ...info, duration: undefined }, 'clip', { start: 200, end: null });
        assert.strictEqual(unknown.duration, undefined);
    });

    it('takes the length it was cropped to when nothing marks the file as a clip', async function() {
        const register = async (name, crop) => {
            const file_path = path.join(media.video, `${name}.mp4`);
            fs.writeFileSync(file_path, 'media');
            fs.writeJSONSync(path.join(media.video, `${name}.info.json`), { ...info, id: name });
            const file = await files_api.registerFileDB(file_path, 'video', null, null, null, crop);
            uids.push(file.uid);
            return file.duration;
        };
        assert.strictEqual(await register('cropped', { cropFileStart: 10, cropFileEnd: 25 }), 15);
        assert.strictEqual(await register('cropped-to-end', { cropFileStart: 200, cropFileEnd: 0 }), 12);
    });

    describe('duplicate groups', function() {
        beforeEach(function() {
            stub(archive_api, 'existsInArchive', async () => true);
        });

        it('leave out a clip that shares its video\'s key, so removing duplicates never takes it', async function() {
            const deleted = [];
            stub(files_api, 'deleteFile', async uid => { deleted.push(uid); return true; });
            const groupOfVideo = async () => (await files_api.getDuplicateGroups()).filter(group => group.duplicate_key === video_key);
            const { duplicate_group_count: groups_before } = await files_api.getDuplicateSummary();

            await addFile('whole');
            await addOldClip('old-clip');
            assert.deepStrictEqual(await groupOfVideo(), []);
            assert.strictEqual((await files_api.getDuplicateSummary()).duplicate_group_count, groups_before);
            assert.deepStrictEqual(await files_api.removeDuplicates(video_key, 'oldest'), { success: true, removed_uids: [] });

            await addFile('another-whole');
            const [group] = await groupOfVideo();
            assert.deepStrictEqual(group.duplicate_files.map(file => file.uid), ['whole', 'another-whole']);
            assert.strictEqual((await files_api.getDuplicateSummary()).duplicate_group_count, groups_before + 1);
            await files_api.removeDuplicates(video_key, 'newest');
            assert.deepStrictEqual(deleted, ['another-whole']);
        });

        it('still group two copies of the same clip', async function() {
            await addClip('clip', 10, 25);
            await addClip('same-clip', 10, 25);
            const groups = (await files_api.getDuplicateGroups()).filter(group => group.duplicate_key === clipKey('-clip-10-25'));
            assert.deepStrictEqual(groups.map(group => group.duplicate_files.map(file => file.uid)), [['clip', 'same-clip']]);
        });
    });

    describe('Rename clips', function() {
        const tasks_api = require('../tasks');
        let clip_path;

        const makeVideo = (file_path, seconds) =>
            exec(`ffmpeg -y -v error -f lavfi -i testsrc=duration=${seconds}:size=64x48:rate=5 -pix_fmt yuv420p "${file_path}"`);
        const sidecar = (base, extension) => path.join(media.video, `${base}${extension}`);
        const setRenameClips = value => db_api.updateRecord('tasks', { key: 'duplicate_files_check' }, { 'options.rename_clips': value }, true);
        const run = async () => {
            await tasks_api.executeRun('duplicate_files_check');
            return (await db_api.getRecord('tasks', { key: 'duplicate_files_check' }))['data'];
        };

        before(async function() {
            await tasks_api.setupTasks();
        });

        beforeEach(async function() {
            this.timeout(60000);
            clip_path = path.join(media.video, 'Video.mp4');
            await makeVideo(clip_path, 2);
            fs.writeJSONSync(sidecar('Video', '.info.json'), { ...info, chapters: [{ title: 'Intro', start_time: 0, end_time: 30 }],
                ytdl_material: { transcript: { text: 'what the clip says' } } });
            fs.writeFileSync(sidecar('Video', '.jpg'), 'cover');
            fs.writeFileSync(sidecar('Video', '.nfo'), 'nfo');
            await addOldClip('old-clip', { path: clip_path, title: 'Video', duration: 2, thumbnailPath: sidecar('Video', '.jpg'), registered: Date.now() });
            await archive_api.addToArchive('youtube', VIDEO, 'video', 'Video');
        });

        afterEach(async function() {
            await setRenameClips(false);
            await db_api.removeAllRecords('download_queue', { uid: 'clip-download' });
        });

        it('finds clips under their video\'s name only when it is on, and only clips', async function() {
            this.timeout(60000);
            // Shorter than its video because SponsorBlock cut it, but its record says the video's length.
            const cut_path = path.join(media.video, 'Cut.mp4');
            await makeVideo(cut_path, 2);
            fs.writeJSONSync(sidecar('Cut', '.info.json'), { ...info, id: 'cutcutcutcu' });
            await addFile('cut', { path: cut_path, source_id: 'cutcutcutcu', duplicate_key: clipKey('cut') });
            // A record that is only wrong: the media runs as long as the video.
            const wrong_path = path.join(media.video, 'Wrong.mp4');
            await makeVideo(wrong_path, 10);
            fs.writeJSONSync(sidecar('Wrong', '.info.json'), { ...info, id: 'wrongwrongw', duration: 10 });
            await addFile('wrong', { path: wrong_path, duration: 1, source_id: 'wrongwrongw', duplicate_key: clipKey('wrong') });

            assert.strictEqual((await run())['clips'], undefined);

            await setRenameClips(true);
            const data = await run();
            assert(data['clips'].includes('old-clip'));
            assert(!data['clips'].includes('cut') && !data['clips'].includes('wrong'));
        });

        it('gives a clip a clip\'s name beside its sidecars, and makes its record and info JSON a clip\'s', async function() {
            this.timeout(60000);
            await setRenameClips(true);
            await run();
            await tasks_api.executeConfirm('duplicate_files_check');

            const base = 'Video [clip 00.02 long]';
            assert(!fs.existsSync(clip_path));
            for (const extension of ['.mp4', '.info.json', '.jpg', '.nfo']) {
                assert(fs.existsSync(sidecar(base, extension)), `${base}${extension} is missing`);
                assert(!fs.existsSync(sidecar('Video', extension)), `Video${extension} was left behind`);
            }

            const clip_info = fs.readJSONSync(sidecar(base, '.info.json'));
            assert.deepStrictEqual([clip_info.id, clip_info.title, clip_info.duration, clip_info.chapters, clip_info.ytdl_material],
                [`${VIDEO}-clip-2s`, `Video [${'clip 00.02 long'}]`, 2, undefined,
                    { transcript: { text: 'what the clip says' }, clip: { start: null, end: null } }]);

            const record = await db_api.getRecord('files', { uid: 'old-clip' });
            assert.deepStrictEqual([record.path, record.id, record.title, record.duplicate_key, record.clip, record.thumbnailPath],
                [sidecar(base, '.mp4'), base, `Video [clip 00.02 long]`, clipKey('-clip-2s'), { start: null, end: null }, sidecar(base, '.jpg')]);

            // It put its video in the archive as it was downloaded, and nothing else has the video.
            assert.strictEqual(await archive_api.existsInArchive('youtube', VIDEO, 'video', null, null), false);
            assert.strictEqual(await files_api.findExistingDuplicateByInfo(info, 'video'), null);
            assert.strictEqual(await files_api.renameMisnamedClip('old-clip'), null, 'a renamed clip is left alone');
        });

        it('names it for its range while its download is listed, and leaves the archive to a copy of the video', async function() {
            this.timeout(60000);
            await db_api.insertRecordIntoTable('download_queue', { uid: 'clip-download', file_uids: ['old-clip'], finished: true,
                options: { cropFileSettings: { cropFileStart: 10, cropFileEnd: 12 } } });
            await addFile('whole', { path: path.join(media.video, 'Video [duplicate-1234abcd].mp4') });

            assert.strictEqual(await files_api.renameMisnamedClip('old-clip'), true);

            const base = 'Video [clip 00.10-00.12]';
            assert(fs.existsSync(sidecar(base, '.mp4')));
            assert.strictEqual(fs.readJSONSync(sidecar(base, '.info.json')).id, `${VIDEO}-clip-10-12`);
            assert.deepStrictEqual((await db_api.getRecord('files', { uid: 'old-clip' })).clip, { start: 10, end: 12 });
            assert.strictEqual(await archive_api.existsInArchive('youtube', VIDEO, 'video', null, null), true);
        });

        it('takes a free name rather than overwriting one', async function() {
            this.timeout(60000);
            fs.writeFileSync(sidecar('Video [clip 00.02 long]', '.jpg'), 'someone else\'s cover');

            assert.strictEqual(await files_api.renameMisnamedClip('old-clip'), true);

            assert.strictEqual(fs.readFileSync(sidecar('Video [clip 00.02 long]', '.jpg'), 'utf8'), 'someone else\'s cover');
            assert(fs.existsSync(sidecar('Video [clip 00.02 long] (2)', '.mp4')));
            assert.strictEqual((await db_api.getRecord('files', { uid: 'old-clip' })).path, sidecar('Video [clip 00.02 long] (2)', '.mp4'));
        });

        describe('when it cannot', function() {
            const EXTENSIONS = ['.mp4', '.info.json', '.jpg', '.nfo'];
            let warnings;

            beforeEach(function() {
                warnings = [];
                stub(logger, 'warn', message => warnings.push(message));
            });

            const assertLeftAlone = async () => {
                assert.deepStrictEqual(fs.readdirSync(media.video).sort(), EXTENSIONS.map(extension => `Video${extension}`).sort());
                const record = await db_api.getRecord('files', { uid: 'old-clip' });
                assert.deepStrictEqual([record.path, record.title, record.clip], [clip_path, 'Video', undefined]);
            };

            it('passes over one whose info JSON cannot be read', async function() {
                fs.writeFileSync(sidecar('Video', '.info.json'), 'not JSON');
                assert.strictEqual(await files_api.renameMisnamedClip('old-clip'), null);
                await assertLeftAlone();
            });

            it('leaves one another record uses', async function() {
                await addOldClip('same-file', { path: clip_path, title: 'Video', duration: 2 });
                assert.strictEqual(await files_api.renameMisnamedClip('old-clip'), false);
                await assertLeftAlone();
                assert.deepStrictEqual(warnings, [`Left the clip 'old-clip' as it is: another record uses '${clip_path}'.`]);
            });

            it('leaves one every other name for is taken', async function() {
                const { pathExists } = fs;
                stub(fs, 'pathExists', async file => String(file).includes('[clip') ? true : await pathExists(file));
                assert.strictEqual(await files_api.renameMisnamedClip('old-clip'), false);
                await assertLeftAlone();
                assert.deepStrictEqual(warnings, [`Left the clip 'old-clip' as it is: no free name for it beside '${clip_path}'.`]);
            });

            it('puts back what it moved when a sidecar will not move', async function() {
                const { move } = fs;
                stub(fs, 'move', async (from, to, options) => {
                    if (from === sidecar('Video', '.jpg')) throw new Error('permission denied');
                    return await move(from, to, options);
                });
                assert.strictEqual(await files_api.renameMisnamedClip('old-clip'), false);
                await assertLeftAlone();
                assert.deepStrictEqual(warnings, [`Could not move '${sidecar('Video', '.jpg')}' to '${sidecar('Video [clip 00.02 long]', '.jpg')}': permission denied`]);
            });

            it('puts everything back when its record cannot be updated', async function() {
                const { updateRecord } = db_api;
                stub(db_api, 'updateRecord', async (table, ...args) => table === 'files' ? false : await updateRecord(table, ...args));
                assert.strictEqual(await files_api.renameMisnamedClip('old-clip'), false);
                await assertLeftAlone();
                assert.deepStrictEqual(warnings, ['Left the clip \'old-clip\' as it is: its record could not be updated.']);
            });

            it('keeps the new name when only the info JSON or the archive could not follow', async function() {
                stub(fs, 'writeJSON', async () => { throw new Error('disk full'); });
                stub(archive_api, 'getArchiveItem', async () => { throw new Error('database gone'); });
                assert.strictEqual(await files_api.renameMisnamedClip('old-clip'), true);
                assert.strictEqual((await db_api.getRecord('files', { uid: 'old-clip' })).path, sidecar('Video [clip 00.02 long]', '.mp4'));
                assert.deepStrictEqual(warnings, ['Renamed the clip \'old-clip\', but could not mark it as one in its info JSON: disk full',
                    'Renamed the clip \'old-clip\', but could not check the archive for its video: database gone']);
            });
        });
    });
});
