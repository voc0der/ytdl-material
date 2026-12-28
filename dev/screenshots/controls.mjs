// Drives the player's own controls in Chromium and Firefox: clicking and holding the picture,
// the scrubber and its chapters, the menus, keyboard shortcuts, full screen and theater mode,
// and theater mode coming on by itself.
//
// Firefox keeps every press on its native video controls to itself, which is why the player
// draws its own, so every check runs in both browsers. The library is two minute-long clips,
// the first cut into chapters, a playlist of both, and a short audio file. The browsers are
// started allowing playback without a click, as they would be after the click that opened the
// player.
//
// Nothing is mocked: the frontend is built from the working tree and the server runs from a
// throwaway copy (see stage.mjs). It downloads nothing. Screenshots at a desktop and a phone
// width are left in the shots folder it prints.
//
// Usage: node controls.mjs [--skip-build] [--keep]
//   --keep leaves the server running with the library in place.

import { chromium, firefox } from 'playwright';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
    CACHE, HERE, buildFrontend, stageServer, hasFrontendBuild, isListening, releaseServer, say,
    startServer, writeMigrationFlags
} from './stage.mjs';

const FIXTURES = join(HERE, 'fixtures');
const RUN_DIR = join(CACHE, 'controls');
const SHOTS_DIR = join(RUN_DIR, 'shots');
// Past the other harnesses' 17449 to 17460.
const PORT = 17461;
const BASE = `http://localhost:${PORT}`;
const CLIP_SECONDS = 60;
const CHAPTERS = [
    { title: 'Intro', start_time: 0, end_time: 8 },
    { title: 'Getting set up', start_time: 8, end_time: 25 },
    { title: 'The long middle part, which has a title too long to fit', start_time: 25, end_time: 50 },
    { title: 'Wrap-up', start_time: 50, end_time: 60 }
];

const results = [];
function check(name, ok, detail = '') {
    results.push({ name, ok: !!ok });
    const mark = ok ? '\x1b[0;32m✓\x1b[0m' : '\x1b[0;31m✗\x1b[0m';
    console.log(`    ${mark} ${name}${detail ? ` (${detail})` : ''}`);
}

function stableUid(id) {
    const hex = createHash('sha1').update(`ytdl-material-controls:${id}`).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function ffmpeg(args) {
    await promisify(execFile)('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
}

async function seed() {
    const library = JSON.parse(await readFile(join(FIXTURES, 'library.json'), 'utf8'));
    const downloaded = Date.parse(library.downloaded);
    for (const dir of ['video', 'audio', 'appdata']) await mkdir(join(RUN_DIR, dir), { recursive: true });
    const clip = join(RUN_DIR, 'clip.mp4');
    await ffmpeg([
        '-f', 'lavfi', '-i', `testsrc2=size=640x360:rate=15:duration=${CLIP_SECONDS}`,
        '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', clip
    ]);
    const tone = join(RUN_DIR, 'tone.mp3');
    await ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=5', '-c:a', 'libmp3lame', '-q:a', '6', tone]);

    const [first, second, third] = library.videos;
    const entry = (video, index, { audio = false } = {}) => {
        const uid = stableUid(video.id);
        const folder = audio ? 'audio' : 'video';
        return {
            id: video.id, title: video.title, thumbnailURL: `/api/thumbnail/${uid}`, isAudio: audio,
            duration: audio ? 5 : CLIP_SECONDS, url: '', uploader: video.uploader, size: 0,
            path: `${folder}/${video.id}.${audio ? 'mp3' : 'mp4'}`,
            upload_date: `${video.upload_date.slice(0, 4)}-${video.upload_date.slice(4, 6)}-${video.upload_date.slice(6, 8)}`,
            description: video.description, view_count: video.view_count, height: audio ? null : 360, abr: null,
            favorite: false, source_metadata_checked: true, thumbnailPath: `${folder}/${video.id}.jpg`, uid,
            registered: downloaded - index * 60_000
        };
    };
    const files = [entry(first, 0), entry(second, 1), entry(third, 2, { audio: true })];
    for (const [index, video] of [first, second, third].entries()) {
        const file = files[index];
        await cp(file.isAudio ? tone : clip, join(RUN_DIR, file.path));
        await cp(join(FIXTURES, 'thumbnails', `${video.id}.jpg`), join(RUN_DIR, file.thumbnailPath));
    }
    // The player reads a file's chapters from the .info.json beside it, as the downloader left it.
    await writeFile(join(RUN_DIR, 'video', `${first.id}.info.json`), JSON.stringify({ chapters: CHAPTERS }));
    const playlist = {
        name: 'Controls', uids: [files[0].uid, files[1].uid], id: stableUid('playlist:controls'),
        thumbnailURL: files[0].thumbnailURL, registered: downloaded, randomize_order: false,
        duration: CLIP_SECONDS * 2
    };

    await writeFile(join(RUN_DIR, 'appdata', 'local_db.json'), JSON.stringify({ files, playlists: [playlist] }, null, 2));
    await writeMigrationFlags(RUN_DIR);
    return { chaptered: files[0], plain: files[1], audio: files[2], playlist };
}

async function newPage(browser, name, errors, viewport = { width: 1280, height: 900 }, { loop = false } = {}) {
    const context = await browser.newContext({
        viewport, deviceScaleFactor: 1, locale: 'en-US', timezoneId: 'UTC', colorScheme: 'dark',
        isMobile: name.includes('phone') && name.startsWith('chromium'), hasTouch: name.includes('phone')
    });
    await context.addInitScript(loop => {
        localStorage.setItem('theme', 'dark');
        localStorage.setItem('player_autoplay_enabled', 'false');
        localStorage.setItem('player_repeat_enabled', String(loop));
        // What the page last copied, which neither browser lets a headless run read back from
        // the clipboard itself. The player copies through a selected, hidden text field.
        document.addEventListener('copy', () => {
            const field = document.activeElement;
            window.__copied = field && 'value' in field ? field.value.slice(field.selectionStart, field.selectionEnd) : String(getSelection());
        }, true);
        // Whether the page kept the browser's own menu shut on the last right-click.
        window.addEventListener('contextmenu', event => {
            window.__context_menu_prevented = event.defaultPrevented;
        });
    }, loop);
    const page = await context.newPage();
    page.on('console', message => {
        if (message.type() === 'error') errors.push(`${name}: ${message.text()}`);
    });
    page.on('pageerror', error => errors.push(`${name}: ${error.message}`));
    return page;
}

async function shoot(page, name) {
    await page.evaluate(() => document.fonts.ready);
    await page.locator('.media-player').screenshot({ path: join(SHOTS_DIR, `${name}.png`), caret: 'hide' });
}

const media = page => page.evaluate(() => {
    const video = document.querySelector('video');
    return {
        paused: video.paused, rate: video.playbackRate, time: video.currentTime, muted: video.muted,
        src: video.currentSrc, controls: video.controls
    };
});
const controlsShown = page => page.locator('app-media-controls .chrome').evaluate(el => getComputedStyle(el).visibility === 'visible');
const clock = seconds => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
const badge = page => page.locator('app-media-controls .speed-hold-badge').count();

// Asks the page until `predicate` gives something truthy, and returns that. Not
// waitForFunction: on the app's pages Firefox hands back zone.js's promise at once, as if the
// wait were over.
async function waitFor(page, predicate, arg = null, timeout = 30_000) {
    const deadline = Date.now() + timeout;
    for (;;) {
        const value = await page.evaluate(predicate, arg);
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`gave up after ${timeout} ms waiting for ${predicate}`);
        await page.waitForTimeout(25);
    }
}

async function openPlaying(page, route) {
    await page.goto(`${BASE}/${route}`, { waitUntil: 'domcontentloaded' });
    await page.locator('app-media-controls').waitFor({ timeout: 30_000 });
    await waitFor(page, () => {
        const video = document.querySelector('video');
        return video && !video.paused && video.currentTime > 0.3;
    });
}

async function centre(page) {
    const box = await page.locator('.media-player').boundingBox();
    return { x: box.x + box.width / 2, y: box.y + box.height / 3 };
}

async function onDesktop(browser, name, seeded, errors) {
    say(`${name}: the picture, the scrubber, the menus and the keyboard`);
    const page = await newPage(browser, name, errors);
    const probe_requests = [];
    page.on('request', request => {
        if (request.url().includes('/assets/cast-probe.mp4')) probe_requests.push(request.url());
    });
    await openPlaying(page, `?uid=${seeded.chaptered.uid}`);
    const { x, y } = await centre(page);

    check('the video has no native controls', !(await media(page)).controls);
    check('the scrubber has a segment per chapter', await page.locator('app-media-controls .segment').count() === CHAPTERS.length);

    // No cast device answers here, so the button itself cannot be seen. What can be: Chrome's own
    // is kept off the picture, and only a browser with the Remote Playback API looks for devices.
    check('Chrome\'s own cast button is kept off the picture',
        await page.locator('video').getAttribute('controlslist') === 'noremoteplayback');
    check('no cast button shows without a cast device', await page.locator('app-media-controls .cast-button').count() === 0);
    if (name === 'chromium') {
        check('Chromium fetches the clip it finds cast devices with', probe_requests.length > 0);
    } else {
        check('Firefox, which has no Remote Playback API, fetches nothing for casting', probe_requests.length === 0);
    }

    // Parked off the player, so only the time since it started counts.
    await page.mouse.move(5, 5);
    await page.waitForTimeout(3200);
    check('the controls hide while it plays untouched', !(await controlsShown(page)));
    await page.mouse.move(x, y);
    await page.mouse.move(x + 10, y + 10);
    await page.waitForTimeout(200);
    check('and come back when the pointer moves over it', await controlsShown(page));

    await page.mouse.click(x, y);
    await page.waitForTimeout(150);
    check('a click on the picture pauses', (await media(page)).paused);
    // Past the double-click interval, or the pair would go full screen.
    await page.waitForTimeout(600);
    await page.mouse.click(x, y);
    await page.waitForTimeout(150);
    check('and another plays again', !(await media(page)).paused);
    await page.waitForTimeout(600);

    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.waitForTimeout(700);
    const held = await media(page);
    const held_badge = await badge(page);
    await shoot(page, `${name}-holding`);
    await page.mouse.up();
    await page.waitForTimeout(250);
    const released = await media(page);
    check('holding the picture plays at 2x', held.rate === 2 && !held.paused, `rate ${held.rate}`);
    check('with the 2x badge showing', held_badge === 1);
    check('and letting go goes back to 1x, still playing', released.rate === 1 && !released.paused && await badge(page) === 0,
        `rate ${released.rate}, paused ${released.paused}`);

    await page.keyboard.press('k');
    await page.waitForTimeout(100);
    check('k pauses', (await media(page)).paused);
    await page.waitForTimeout(600);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.waitForTimeout(700);
    const held_paused = await media(page);
    await page.mouse.up();
    await page.waitForTimeout(250);
    check('holding a paused video plays it at 2x, and it pauses again on release',
        !held_paused.paused && held_paused.rate === 2 && (await media(page)).paused);

    const before = (await media(page)).time;
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(200);
    check('the right arrow skips 5 seconds', Math.abs((await media(page)).time - before - 5) < 0.6);
    await page.keyboard.press('m');
    check('m mutes', (await media(page)).muted);
    await page.keyboard.press('m');
    await page.keyboard.press('>');
    check('> speeds up a step', (await media(page)).rate === 1.25);
    await page.keyboard.press('<');
    check('< slows down again', (await media(page)).rate === 1);

    // The scrubber: a quarter of the way into the third chapter, which starts at 25 s.
    const segment = await page.locator('app-media-controls .segment').nth(2).boundingBox();
    const target = { x: segment.x + segment.width / 4, y: segment.y + segment.height / 2 };
    await page.mouse.move(target.x, target.y - 30);
    await page.mouse.move(target.x, target.y, { steps: 3 });
    await page.waitForTimeout(250);
    const tooltip = await page.locator('app-media-controls .scrub-tooltip').innerText();
    check('hovering the scrubber names the chapter under it', tooltip.includes('The long middle part'), tooltip.replace(/\n/g, ' '));
    await shoot(page, `${name}-scrubber-hover`);
    const thumb_at = await page.locator('app-media-controls .scrub-thumb').evaluate(el => {
        const box = el.getBoundingClientRect();
        return box.left + box.width / 2;
    });
    const played_to = await page.locator('app-media-controls .segment-played').evaluateAll(fills =>
        Math.max(...fills.map(fill => fill.getBoundingClientRect()).filter(box => box.width > 0).map(box => box.right)));
    check('the marker sits at the end of the played part while hovered', Math.abs(thumb_at - played_to) < 3,
        `marker ${Math.round(thumb_at)}, played to ${Math.round(played_to)}`);
    await page.mouse.click(target.x, target.y);
    await page.waitForTimeout(300);
    const scrubbed = (await media(page)).time;
    check('clicking it seeks there', scrubbed > 29 && scrubbed < 34, `${scrubbed.toFixed(1)} s`);
    check('and the bar names the chapter playing', (await page.locator('app-media-controls .chapter-title').innerText()).startsWith('The long middle'));

    await page.getByRole('button', { name: 'Playback speed' }).click();
    await page.waitForTimeout(200);
    await shoot(page, `${name}-speed-menu`);
    const menu_box = await page.locator('app-media-controls .controls-menu').boundingBox();
    const scrubber_box = await page.locator('app-media-controls .scrubber').boundingBox();
    check('the menu opens above the scrubber, clear of it', menu_box.y + menu_box.height <= scrubber_box.y,
        `menu ends at ${Math.round(menu_box.y + menu_box.height)}, scrubber starts at ${Math.round(scrubber_box.y)}`);
    await page.getByRole('menuitemradio', { name: '1.5x' }).click();
    check('the speed menu sets the rate', (await media(page)).rate === 1.5);
    check('and the button says so', (await page.locator('app-media-controls .rate-badge').innerText()) === '1.5x');
    // Normal sits about halfway up the right of the picture, where Firefox puts its own
    // picture-in-picture button, above the page.
    await page.getByRole('button', { name: 'Playback speed' }).click();
    await page.getByRole('menuitemradio', { name: 'Normal' }).click();
    check('an option over the middle of the picture takes its own click', (await media(page)).rate === 1);

    await page.getByRole('button', { name: 'Chapters' }).click();
    await page.waitForTimeout(200);
    await shoot(page, `${name}-chapters-menu`);
    await page.getByRole('menuitemradio', { name: /Wrap-up/ }).click();
    await page.waitForTimeout(200);
    check('the chapters menu jumps to a chapter', Math.abs((await media(page)).time - 50) < 0.6);

    await rightClickMenu(page, name, seeded, { x, y }, errors, browser);
    await partLink(page, name, seeded, errors, browser);

    await page.mouse.move(x, y);
    await page.mouse.dblclick(x, y);
    await page.waitForTimeout(500);
    const fullscreen = await page.evaluate(() => document.fullscreenElement?.className ?? null);
    check('a double-click takes the whole player full screen', fullscreen === 'media-player', `${fullscreen}`);
    if (fullscreen) {
        await shoot(page, `${name}-fullscreen`);
        await page.mouse.click(x, y, { button: 'right' });
        await page.waitForTimeout(250);
        check('the right-click menu shows in full screen too', await page.evaluate(() => !!document.fullscreenElement?.querySelector('.context-menu')));
        await shoot(page, `${name}-fullscreen-right-click`);
        await page.mouse.click(x, y);
        await page.keyboard.press('f');
        await page.waitForTimeout(500);
        check('and f leaves it', await page.evaluate(() => !document.fullscreenElement));
    }
    await page.waitForTimeout(600);

    await page.mouse.move(x, y);
    await page.getByRole('button', { name: 'Theater mode' }).click();
    check('the bar\'s theater button hides the list', await page.locator('.player-playlist-section').isHidden());
    await page.keyboard.press('t');
    check('and t brings it back', await page.locator('.player-playlist-section').isVisible());

    await page.context().close();

    const listed = await newPage(browser, name, errors);
    await openPlaying(listed, `?playlist_id=${seeded.playlist.id}`);
    const first_src = (await media(listed)).src;
    await listed.mouse.move(...Object.values(await centre(listed)));
    await listed.getByRole('button', { name: 'Next', exact: true }).click();
    await waitFor(listed, src => {
        const video = document.querySelector('video');
        return video.currentSrc !== src && !video.paused;
    }, first_src, 15_000).catch(() => {});
    check('in a playlist, Next plays the next file', (await media(listed)).src !== first_src);
    await listed.context().close();

    const audio = await newPage(browser, name, errors);
    await audio.goto(`${BASE}/?uid=${seeded.audio.uid}`, { waitUntil: 'domcontentloaded' });
    await audio.locator('video').waitFor({ timeout: 30_000 });
    check('an audio file keeps the browser\'s own bar', (await media(audio)).controls && await audio.locator('app-media-controls').count() === 0);
    await audio.context().close();
}

// The player's right-click menu: Loop, and the file's short link, plain or at a time.
async function rightClickMenu(page, name, seeded, { x, y }, errors, browser) {
    const menu = page.locator('app-media-controls .context-menu');
    const labels = () => menu.locator('.menu-label').allInnerTexts();
    const prevented = () => page.evaluate(() => window.__context_menu_prevented);
    const looping = () => page.evaluate(() => localStorage.getItem('player_repeat_enabled') === 'true');
    const openAt = async (at_x, at_y) => {
        await page.mouse.click(at_x, at_y, { button: 'right' });
        await page.waitForTimeout(250);
    };

    // Paused, so the time it offers holds still.
    const was_paused = (await media(page)).paused;
    await page.evaluate(() => document.querySelector('video').pause());
    await page.waitForTimeout(150);
    const paused_at = (await media(page)).time;
    await openAt(x, y);
    const offered = await labels();
    await shoot(page, `${name}-right-click`);
    check('a right-click on the picture opens the player\'s menu instead of the browser\'s', await prevented() && offered.length === 3,
        offered.join(' | '));
    check('which offers Loop and the link, plain and at the time the video is at',
        offered[0] === 'Loop' && offered[1] === 'Copy video URL' && offered[2] === `Copy video URL at ${clock(paused_at)}`);
    const box = await menu.boundingBox();
    check('it opens at the pointer', Math.abs(box.x - x) < 2 && Math.abs(box.y - y) < 2,
        `at ${Math.round(box.x)},${Math.round(box.y)} for a click at ${Math.round(x)},${Math.round(y)}`);

    await page.getByRole('menuitem', { name: /^Copy video URL at / }).click();
    const flash = await page.locator('app-media-controls .flash-label').innerText().catch(() => '');
    const timed_link = await page.evaluate(() => window.__copied);
    check('Copy video URL at copies the short link with the time', /\/s\/[A-Za-z0-9]{11}\?t=\d+$/.test(timed_link ?? ''), timed_link);
    check('and says so on the picture', flash === 'Link copied', flash);
    check('the menu closes, and the video stays paused', await menu.count() === 0 && (await media(page)).paused);

    await openAt(x, y);
    await page.getByRole('menuitem', { name: 'Copy video URL', exact: true }).click();
    const plain_link = await page.evaluate(() => window.__copied);
    check('Copy video URL copies it without one', plain_link === timed_link.replace(/\?t=\d+$/, ''), plain_link);

    const opened = await newPage(browser, name, errors);
    await opened.goto(timed_link, { waitUntil: 'domcontentloaded' });
    await opened.locator('app-media-controls').waitFor({ timeout: 30_000 });
    await waitFor(opened, () => {
        const video = document.querySelector('video');
        return video && video.readyState >= 1 && video.currentTime > 0;
    });
    const landed = opened.url();
    const landed_params = new URL(landed).searchParams;
    const started = (await media(opened)).time;
    check('the short link opens the file in the player, at its time',
        landed_params.get('v') === new URL(plain_link).pathname.split('/').pop()
        && landed_params.get('timestamp') === String(Math.floor(paused_at)) && Math.abs(started - Math.floor(paused_at)) < 2,
        `${landed.replace(BASE, '')} at ${started.toFixed(1)} s`);
    await opened.context().close();

    // The scrubber: on its knob, the time the video is at; anywhere else, the time under it.
    await page.mouse.move(x, y);
    const knob = await page.locator('app-media-controls .scrub-thumb').boundingBox();
    const knob_x = knob.x + knob.width / 2;
    const knob_y = knob.y + knob.height / 2;
    await page.mouse.move(knob_x, knob_y - 30);
    await page.mouse.move(knob_x, knob_y, { steps: 3 });
    await openAt(knob_x, knob_y);
    const on_knob = (await labels())[2];
    await shoot(page, `${name}-right-click-knob`);
    check('a right-click on the scrubber\'s knob offers the time the video is at', on_knob === `Copy video URL at ${clock(paused_at)}`, on_knob);
    await page.keyboard.press('Escape');
    check('Escape closes the menu', await menu.count() === 0);

    // 4.5 s into the first chapter, which runs from 0 to 8 s.
    const intro = await page.locator('app-media-controls .segment').first().boundingBox();
    const intro_x = intro.x + intro.width * 4.5 / 8;
    const intro_y = intro.y + intro.height / 2;
    await page.mouse.move(intro_x, intro_y, { steps: 3 });
    await openAt(intro_x, intro_y);
    const off_knob = (await labels())[2];
    check('and anywhere else along it, the time under the pointer', off_knob === 'Copy video URL at 0:04', off_knob);

    // A second one gets the browser's own menu, for Inspect and the like.
    await openAt(intro_x, intro_y);
    check('a second right-click is left to the browser', !(await prevented()) && await menu.count() === 0);

    await openAt(x, y);
    await page.getByRole('menuitemcheckbox', { name: 'Loop' }).click();
    check('Loop turns looping on', await looping());
    await openAt(x, y);
    check('and the menu marks it', await page.getByRole('menuitemcheckbox', { name: 'Loop' }).getAttribute('aria-checked') === 'true');
    await page.getByRole('menuitemcheckbox', { name: 'Loop' }).click();
    check('a second time turns it off', !(await looping()));

    // Left of the pointer, since the menu opens to its right.
    await openAt(x, y);
    await page.mouse.click(x - 150, y + 40);
    await page.waitForTimeout(200);
    check('a click away closes it without playing the video', await menu.count() === 0 && (await media(page)).paused);
    check('or changing anything in it', !(await looping()));

    if (!was_paused) await page.evaluate(() => document.querySelector('video').play());
    await page.waitForTimeout(600);
}

// Where `seconds` falls on the scrubber, in the segment of the chapter it is in.
async function scrubberAt(page, seconds) {
    const index = CHAPTERS.findIndex(chapter => seconds >= chapter.start_time && seconds < chapter.end_time);
    const chapter = CHAPTERS[index];
    const box = await page.locator('app-media-controls .segment').nth(index).boundingBox();
    const along = (seconds - chapter.start_time) / (chapter.end_time - chapter.start_time);
    return { x: box.x + box.width * along, y: box.y + box.height / 2 };
}

// Right-clicked ahead of the video, the scrubber also copies a link to the part from where the
// video is to there. The link plays that part and stops.
async function partLink(page, name, seeded, errors, browser) {
    const menu = page.locator('app-media-controls .context-menu');
    const labels = () => menu.locator('.menu-label').allInnerTexts();
    const openAt = async ({ x, y }) => {
        await page.mouse.move(x, y, { steps: 3 });
        await page.mouse.click(x, y, { button: 'right' });
        await page.waitForTimeout(250);
    };
    const seconds = clock_text => clock_text.split(':').reduce((total, part) => total * 60 + Number(part), 0);
    const seekTo = async time => {
        await page.evaluate(time => {
            const video = document.querySelector('video');
            video.pause();
            video.currentTime = time;
        }, time);
        await waitFor(page, time => {
            const video = document.querySelector('video');
            return !video.seeking && Math.abs(video.currentTime - time) < 0.05;
        }, time, 10_000);
    };

    // Paused at 0:30, so the part holds still.
    await seekTo(30);
    await openAt(await scrubberAt(page, 33.5));
    const ahead = await labels();
    await shoot(page, `${name}-right-click-part`);
    check('a right-click on the scrubber ahead of the video also offers the part between the two',
        ahead.length === 4 && ahead[3] === 'Copy video URL at 0:30–0:33', ahead.join(' | '));
    await page.keyboard.press('Escape');

    await openAt(await scrubberAt(page, 20.5));
    const behind = await labels();
    check('and none behind it', behind.length === 3 && !behind.some(label => label.includes('–')), behind.join(' | '));
    await page.keyboard.press('Escape');

    await openAt(await scrubberAt(page, 33.5));
    await page.getByRole('menuitem', { name: 'Copy video URL at 0:30–0:33', exact: true }).click();
    const part_link = await page.evaluate(() => window.__copied);
    check('it copies the short link with the start and the end', /\/s\/[A-Za-z0-9]{11}\?t=30&end=33$/.test(part_link ?? ''), part_link);

    // Someone who leaves the menu open and comes back after the part has played.
    await seekTo(30);
    await page.evaluate(() => {
        document.querySelector('video').play();
    });
    await waitFor(page, () => !document.querySelector('video').paused, null, 10_000);
    await openAt(await scrubberAt(page, 32.5));
    const shown = (await labels())[3] ?? '';
    await waitFor(page, () => document.querySelector('video').currentTime > 33, null, 10_000);
    const clicked_at = (await media(page)).time;
    await page.getByRole('menuitem', { name: shown, exact: true }).click();
    const late_link = await page.evaluate(() => window.__copied);
    const [, from, to] = shown.match(/ at (\d+:\d\d)–(\d+:\d\d)$/) ?? [];
    check('clicked after the video has played past the part, it still copies the part the menu showed',
        !!from && late_link?.endsWith(`?t=${seconds(from)}&end=${seconds(to)}`), `${shown}, clicked at ${clicked_at.toFixed(1)} s: ${late_link}`);

    const opened = await newPage(browser, name, errors);
    await opened.goto(part_link, { waitUntil: 'domcontentloaded' });
    await opened.locator('app-media-controls').waitFor({ timeout: 30_000 });
    const stopped_at = await waitFor(opened, () => {
        const video = document.querySelector('video');
        return video && video.paused && video.currentTime > 31 ? video.currentTime : null;
    }).catch(() => null);
    const landed_params = new URL(opened.url()).searchParams;
    check('the link opens the file in the player at the start of the part',
        landed_params.get('v') === new URL(part_link).pathname.split('/').pop()
        && landed_params.get('timestamp') === '30' && landed_params.get('end') === '33', opened.url().replace(BASE, ''));
    check('and plays it, stopping at its end', stopped_at !== null && Math.abs(stopped_at - 33) < 0.3, `stopped at ${stopped_at?.toFixed(2)} s`);
    await opened.waitForTimeout(1500);
    const later = await media(opened);
    check('where it stays', later.paused && later.time === stopped_at);
    await opened.keyboard.press('k');
    await opened.waitForTimeout(1000);
    const resumed = await media(opened);
    check('until play goes on into the rest of the file', !resumed.paused && resumed.time > 33.5, `${resumed.time.toFixed(1)} s`);
    await opened.context().close();

    const looped = await newPage(browser, name, errors, undefined, { loop: true });
    await looped.goto(part_link, { waitUntil: 'domcontentloaded' });
    const furthest = await waitFor(looped, () => {
        const video = document.querySelector('video');
        if (!video) return null;
        window.__furthest = Math.max(window.__furthest ?? 0, video.currentTime);
        return window.__furthest > 32.5 && video.currentTime < 31 && !video.paused ? window.__furthest : null;
    }).catch(() => null);
    check('with Loop on, it plays the part again from its start, not past its end', furthest !== null && furthest < 33.3,
        `furthest ${furthest?.toFixed(2)} s`);
    await looped.context().close();
}

// Auto theater, switched on from the toolbar's menu: theater mode comes on by itself once the
// mouse has been left alone over a playing video, fading in where the browser can, and goes as
// soon as the mouse moves.
async function autoTheater(browser, name, seeded, errors) {
    say(`${name}: auto theater`);
    // Short enough for the page to scroll.
    const page = await newPage(browser, name, errors, { width: 1280, height: 640 });
    // Counts the fades, which are over too soon to catch on the page.
    await page.addInitScript(() => {
        const start = document.startViewTransition;
        if (typeof start !== 'function') return;
        window.__fades = 0;
        document.startViewTransition = function (...args) {
            window.__fades += 1;
            return start.apply(this, args);
        };
    });
    const theater = () => page.evaluate(() => document.body.classList.contains('player-theater-mode-active'));
    // Seconds from now until theater mode is on.
    const comesOn = async () => {
        const from = Date.now();
        await waitFor(page, () => document.body.classList.contains('player-theater-mode-active'), null, 15_000);
        return (Date.now() - from) / 1000;
    };
    const toggle = page.getByRole('menuitemcheckbox', { name: 'Auto theater' });
    const scrolled = () => page.evaluate(() => document.querySelector('.example-container > .mat-drawer-content').scrollTop);

    await openPlaying(page, `?uid=${seeded.plain.uid}`);
    await page.getByRole('button', { name: 'More options' }).click();
    const labels = (await page.locator('.mat-mdc-menu-panel [mat-menu-item]').allTextContents()).map(label => label.trim());
    const index = labels.findIndex(label => label.includes('Auto theater'));
    check('the toolbar menu offers Auto theater right above Dark', index >= 0 && labels[index + 1]?.includes('Dark'), labels.join(' | '));
    await toggle.click();
    check('and switches it on without closing', await toggle.getAttribute('aria-checked') === 'true');
    await page.keyboard.press('Escape');
    // The menu's backdrop takes a moment to go, and takes the wheel until it has.
    await waitFor(page, () => !document.querySelector('.cdk-overlay-backdrop'));

    let { x, y } = await centre(page);
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, 150);
    await page.waitForTimeout(300);
    const scroll = await scrolled();
    ({ x, y } = await centre(page));
    await page.mouse.move(x, y);
    const rested = await comesOn();
    check('theater mode comes on once the mouse has rested on the video for 5 seconds', rested > 4.5 && rested < 6.5, `${rested.toFixed(1)} s`);
    await page.waitForTimeout(1500);
    check('and stays on while the mouse stays still, though the page changed under it', await theater());
    if (await page.evaluate(() => typeof document.startViewTransition === 'function')) {
        check('it faded in, and the fade is over', await page.evaluate(() => window.__fades === 1 && !document.documentElement.classList.contains('auto-theater-fade')));
    }
    await shoot(page, `${name}-auto-theater`);

    await page.mouse.move(x + 30, y + 10);
    await page.waitForTimeout(100);
    check('moving the mouse turns it off at once', !(await theater()) && await page.locator('.player-playlist-section').isVisible());
    const back = await scrolled();
    check('and the page is still scrolled where it was', scroll > 0 && Math.abs(back - scroll) <= 1, `${scroll} then ${back}`);

    await page.mouse.move(x, -20);
    const away = await comesOn();
    check('with the mouse off the window it comes on after 3 seconds', away > 2.5 && away < 4.5, `${away.toFixed(1)} s`);
    await page.mouse.move(x, y);
    await page.waitForTimeout(100);
    check('and goes once the mouse is back', !(await theater()));

    const bar = await page.locator('app-media-controls .bar').boundingBox();
    await page.mouse.move(bar.x + bar.width / 2, bar.y + bar.height / 2);
    const over_bar = await comesOn();
    check('left on the player\'s bar it comes on just the same', over_bar > 4.5 && over_bar < 6.5, `${over_bar.toFixed(1)} s`);
    await page.waitForTimeout(1500);
    check('and the bar goes and stays away', await theater() && await page.locator('app-media-controls.controls-visible').count() === 0);
    await page.mouse.move(x, y);
    await page.waitForTimeout(100);

    await page.keyboard.press('k');
    await page.waitForTimeout(7000);
    check('it waits while the video is paused', !(await theater()) && (await media(page)).paused);
    await page.keyboard.press('k');
    const replayed = await comesOn();
    check('and comes on 5 seconds after it plays again', replayed > 4.5 && replayed < 6.5, `${replayed.toFixed(1)} s`);

    await openPlaying(page, `?uid=${seeded.plain.uid}`);
    await page.getByRole('button', { name: 'More options' }).click();
    check('the switch is still on after a reload', await toggle.getAttribute('aria-checked') === 'true');
    await page.context().close();
}

async function onAPhone(browser, name, seeded, errors) {
    say(`${name}: a phone`);
    const page = await newPage(browser, `${name}-phone`, errors, { width: 412, height: 915 });
    await openPlaying(page, `?uid=${seeded.chaptered.uid}`);
    await page.waitForTimeout(3200);
    const { x, y } = await centre(page);
    await page.touchscreen.tap(x, y);
    await page.waitForTimeout(300);
    check('a tap shows the controls without pausing', await controlsShown(page) && !(await media(page)).paused);
    await shoot(page, `${name}-phone`);
    const bar = await page.locator('app-media-controls .bar').boundingBox();
    const player = await page.locator('.media-player').boundingBox();
    check('the bar fits the phone\'s width', bar.x >= player.x - 0.5 && bar.x + bar.width <= player.x + player.width + 0.5);
    await page.locator('app-media-controls .center-play').tap();
    await page.waitForTimeout(200);
    check('and its play button in the middle pauses', (await media(page)).paused);
    await page.context().close();
}

async function main() {
    const keep = process.argv.includes('--keep');
    const skipBuild = process.argv.includes('--skip-build');

    if (await isListening(BASE)) {
        throw new Error(`something is already listening on ${BASE}. If it is a --keep run, stop it with: kill -- -$(cat ${join(RUN_DIR, 'server.pid')})`);
    }

    if (!skipBuild || !hasFrontendBuild()) {
        await buildFrontend();
    }

    say(`Staging the server and the library in ${RUN_DIR}`);
    await rm(RUN_DIR, { recursive: true, force: true });
    await mkdir(SHOTS_DIR, { recursive: true });
    await stageServer(RUN_DIR);
    const seeded = await seed();

    say(`Booting the server on ${BASE}...`);
    const server = await startServer(RUN_DIR, PORT);

    const errors = [];
    try {
        for (const [name, type, options] of [
            ['chromium', chromium, { args: ['--autoplay-policy=no-user-gesture-required'] }],
            ['firefox', firefox, { firefoxUserPrefs: { 'media.autoplay.default': 0, 'media.autoplay.blocking_policy': 0 } }]
        ]) {
            const browser = await type.launch(options);
            try {
                await onDesktop(browser, name, seeded, errors);
                await autoTheater(browser, name, seeded, errors);
                await onAPhone(browser, name, seeded, errors);
            } finally {
                await browser.close();
            }
        }
        for (const error of errors) console.log(`    page console error: ${error.slice(0, 200)}`);
        check('no page errors', errors.length === 0);
        console.log(`    screenshots: ${SHOTS_DIR}`);
    } finally {
        await releaseServer(server, keep, BASE);
    }

    const failed = results.filter(result => !result.ok);
    if (failed.length) {
        throw new Error(`${failed.length} of ${results.length} checks failed`);
    }
    say(`All ${results.length} checks passed.`);
}

try {
    await main();
} catch (error) {
    console.error(`\x1b[0;31m==>\x1b[0m ${error.message}`);
    process.exitCode = 1;
}
