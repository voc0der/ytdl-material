// Follows subscription checks as they take turns, end to end.
//
// A restart is when every subscription is due a check at the same moment, and only a few may
// run at once. That is hard to look at on a real server, where a check is over in seconds or
// takes a minute as the source pleases. So this boots the app with eight subscriptions and a
// stand-in for yt-dlp that keeps listing until it is told to finish, then works through the
// line: the next one starts when one finishes or is stopped, one asked for goes ahead, and
// raising the limit in Settings starts more. Each time it compares what the toolbar's ring,
// its menu and the Subscriptions page say with what is really running.
//
// The frontend is built from the working tree and the backend runs from a throwaway copy (see
// stage.mjs). It uses no network. Screenshots at a desktop and a phone width, light and dark,
// are left in the shots folder it prints.
//
// Usage: node checks.mjs [--skip-build] [--keep]
//   --keep leaves the backend running with everything in place.

import { chromium } from 'playwright';
import { chmod, cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
    CACHE, HERE, buildFrontend, copyBackend, hasFrontendBuild, isListening, releaseBackend, say, sleep,
    startBackend, writeMigrationFlags
} from './stage.mjs';

const FIXTURES = join(HERE, 'fixtures');
const RUN_DIR = join(CACHE, 'checks');
const SHOTS_DIR = join(RUN_DIR, 'shots');
const BIN_DIR = join(RUN_DIR, 'appdata', 'bin');
// The other harnesses and dev/mcp/check.mjs hold 17449 to 17461.
const PORT = 17462;
const BASE = `http://localhost:${PORT}`;

// What the app allows at once unless it is told otherwise.
const DEFAULT_LIMIT = 2;

const NAMES = ['Aurora Field Notes', 'Basalt and Beam', 'Cedar Workshop', 'Deep Field Weekly', 'Ember Kitchen', 'Foothill Rail',
    'Glasshouse Garden', 'Harbour Lights'];
const slug = name => name.toLowerCase().replaceAll(' ', '-');

const DEVICES = {
    desktop: { viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false },
    phone: { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true }
};

const results = [];
function check(name, ok, detail = '') {
    results.push({ name, ok: !!ok });
    const mark = ok ? '\x1b[0;32m✓\x1b[0m' : '\x1b[0;31m✗\x1b[0m';
    console.log(`    ${mark} ${name}${detail ? ` (${detail})` : ''}`);
}

async function waitFor(description, predicate, timeout_ms = 15_000) {
    const deadline = Date.now() + timeout_ms;
    while (Date.now() < deadline) {
        const value = await predicate();
        if (value) return value;
        await sleep(100);
    }
    throw new Error(`timed out after ${timeout_ms / 1000}s waiting for ${description} (backend log: ${join(RUN_DIR, 'backend.log')})`);
}

// Who the backend says is being checked and who is waiting, in the order they will be.
async function line() {
    const response = await fetch(`${BASE}/api/getSubscriptionChecks`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
    });
    if (!response.ok) throw new Error(`/api/getSubscriptionChecks answered ${response.status}`);
    const { subscriptions } = await response.json();
    const named = waiting => subscriptions.filter(sub => (sub.refresh_status.phase === 'waiting') === waiting).map(sub => sub.name);
    return { running: named(false), waiting: named(true) };
}

const same = (a, b) => a.length === b.length && a.every((name, index) => name === b[index]);

// The checks the stand-in was really started for, in order.
async function started() {
    const lines = (await readFile(join(BIN_DIR, 'started'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
    return lines.map(line => NAMES.find(name => slug(name) === line));
}

const finish = name => writeFile(join(BIN_DIR, 'finish', slug(name)), '');

// Eight channels that are all due, each with an avatar.
async function seed() {
    await mkdir(join(BIN_DIR, 'finish'), { recursive: true });
    await cp(join(FIXTURES, 'stand-in-yt-dlp.js'), join(BIN_DIR, 'yt-dlp'));
    await chmod(join(BIN_DIR, 'yt-dlp'), 0o755);
    await writeFile(join(BIN_DIR, 'uploads'), slug(NAMES[0]));

    const artwork_dir = join(RUN_DIR, 'appdata', 'subscription_artwork');
    await mkdir(artwork_dir, { recursive: true });
    const thumbnails = (await readdir(join(FIXTURES, 'thumbnails'))).sort();

    const yesterday = Date.now() - 86_400_000;
    const subscriptions = [];
    for (const [index, name] of NAMES.entries()) {
        const id = `sub-${index + 1}`;
        await cp(join(FIXTURES, 'thumbnails', thumbnails[index % thumbnails.length]), join(artwork_dir, `${id}.jpg`));
        subscriptions.push({
            id, name, url: `https://example.com/c/${slug(name)}`, type: 'video', isPlaylist: false, paused: false, user_uid: null, videos: [],
            artwork_file: `${id}.jpg`, artwork_updated_at: yesterday, artwork_source_url: 'seeded', source_info_checked_at: Date.now(),
            refresh_status: { active: false, phase: 'complete', completed_at: yesterday }
        });
    }
    await writeFile(join(RUN_DIR, 'appdata', 'local_db.json'), JSON.stringify({ subscriptions }, null, 2));
    await writeMigrationFlags(RUN_DIR);

    // Startup would otherwise fetch the real yt-dlp over the stand-in.
    await writeFile(join(RUN_DIR, 'checks-app.js'),
        `require('./youtube-dl').checkForYoutubeDLUpdate = async () => {};\nrequire('./app.js');\n`);
}

async function newPage(browser, device, errors, theme = 'dark') {
    const context = await browser.newContext({
        ...DEVICES[device],
        deviceScaleFactor: 2,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: theme === 'dark' ? 'dark' : 'light'
    });
    await context.addInitScript(stored_theme => localStorage.setItem('theme', stored_theme), theme);
    const page = await context.newPage();
    page.on('console', message => {
        if (message.type() === 'error') errors.push(`${device}/${theme}: ${message.text()}`);
    });
    page.on('pageerror', error => errors.push(`${device}/${theme}: ${error.message}`));
    return page;
}

async function open(page, route) {
    await page.goto(`${BASE}/${route}`, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle').catch(() => {});
}

async function shoot(page, name) {
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(SHOTS_DIR, `${name}.png`), caret: 'hide' });
}

const ring = page => page.locator('.downloads-ring-button');
const ringState = page => ring(page).locator('app-download-progress-ring').getAttribute('data-state');
const menu = page => page.locator('.checks-panel');

async function openMenu(page) {
    if (await menu(page).isVisible()) return;
    await ring(page).click();
    await menu(page).waitFor();
}

async function closeMenu(page) {
    // Off the button it was left on, whose tooltip would take the first Escape.
    await page.mouse.move(10, 400);
    await page.locator('.mat-mdc-tooltip').waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await menu(page).waitFor({ state: 'detached', timeout: 5000 });
}

// The names in the menu, once they have caught up with the backend.
async function menuShows(page, { running, waiting }) {
    await openMenu(page);
    return waitFor('the menu to catch up', async () => {
        const rows = await menu(page).locator('.is-check:not(.is-waiting) .download-title').allInnerTexts();
        const next = waiting.length === 0 ? '' : await menu(page).locator('.is-waiting .download-detail').innerText({ timeout: 1000 }).catch(() => null);
        return same(rows.map(row => row.trim()), running) && next === waiting.join(', ');
    }, 5000).catch(() => false);
}

async function afterBoot(page) {
    say('Checking what a boot with eight subscriptions due starts');
    const { running, waiting } = await waitFor('the first checks', async () => {
        const checks = await line();
        return checks.running.length > 0 && (await started()).length === checks.running.length ? checks : null;
    });
    check(`${DEFAULT_LIMIT} are checked at once`, same(running, NAMES.slice(0, DEFAULT_LIMIT)), running.join(', '));
    check('the rest wait in line', same(waiting, NAMES.slice(DEFAULT_LIMIT)), `${waiting.length} waiting`);

    await open(page, 'subscriptions');
    await waitFor('the ring to appear', async () => await ring(page).count() > 0);
    check('the ring in the toolbar is about the checks', await ringState(page) === 'checking');
    check('and counts the ones left', (await ring(page).locator('.ring-count').innerText()).trim() === `${NAMES.length}`);
    check('and says so where it cannot be seen', await ring(page).getAttribute('aria-label') === `Checking subscriptions: ${NAMES.length}`);

    const statuses = await page.locator('main, mat-sidenav-content').first().innerText();
    check('the Subscriptions page tells the ones waiting from the ones being checked',
        statuses.split('Waiting to check').length - 1 === waiting.length, `${statuses.split('Waiting to check').length - 1} waiting`);
    await shoot(page, 'subscriptions-desktop');

    check('the menu names both', await menuShows(page, { running, waiting }));
    check('with no progress bar, since nobody knows how far along a check is', await menu(page).locator('mat-progress-bar, .download-bar, progress').count() === 0);
    check('and nothing about downloads while there are none', await page.locator('.downloads-panel-title').count() === 1);
    check('the one with uploads says how many so far', (await menu(page).innerText()).includes('3 found so far'));
    await shoot(page, 'menu-desktop');
}

async function takingTurns(page) {
    say('Finishing one check and stopping another');
    const before = await line();
    await finish(before.running[1]);
    const after = await waitFor('the next one to start', async () => {
        const checks = await line();
        return checks.waiting.length === before.waiting.length - 1 ? checks : null;
    });
    check('one that finishes makes room for the next in line', same(after.running, [before.running[0], before.waiting[0]]), after.running.join(', '));
    check('the menu follows', await menuShows(page, after));

    await menu(page).locator('.is-check', { hasText: after.running[1] }).getByRole('button', { name: 'Stop checking' }).click();
    const stopped = await waitFor('the one after it to start', async () => {
        const checks = await line();
        return !checks.running.includes(after.running[1]) && checks.running.length === DEFAULT_LIMIT ? checks : null;
    });
    check('so does one stopped from the menu', same(stopped.running, [after.running[0], after.waiting[0]]), stopped.running.join(', '));
    check('never more than the limit were started', (await started()).length === DEFAULT_LIMIT + 2, `${(await started()).length} started`);
}

async function waitingItsTurn(page) {
    say('Opening a subscription that is waiting');
    const { waiting } = await line();
    const last = waiting.at(-1);
    await closeMenu(page);
    await open(page, `subscription;id=sub-${NAMES.indexOf(last) + 1}`);
    await page.locator('.sub-status', { hasText: 'Waiting to check' }).waitFor();
    check('its page says it is waiting', true);
    await page.getByRole('button', { name: 'Details' }).click();
    const details = page.locator('#refresh-details');
    check('and why, under Details', (await details.innerText()).includes('This one starts as soon as it is its turn.'));
    check('with no progress bar there either', await details.locator('mat-progress-bar').count() === 0);
    await shoot(page, 'waiting-desktop');

    await page.getByRole('button', { name: 'Stop checking' }).first().click();
    await waitFor('it to leave the line', async () => !(await line()).waiting.includes(last));
    check('it can be taken out of the line', !(await started()).includes(last));

    await page.getByRole('button', { name: 'Check now' }).first().click();
    const checks = await waitFor('it to join the line', async () => {
        const now = await line();
        return now.waiting.includes(last) ? now : null;
    });
    check('and asked for again, it goes ahead of the scheduled ones', checks.waiting[0] === last, checks.waiting.join(', '));
}

async function raisingTheLimit(page) {
    say('Allowing more at once from Settings');
    await open(page, 'settings;tab=downloader');
    const field = page.getByRole('spinbutton', { name: 'Max concurrent subscription checks' });
    await field.waitFor();
    check('Settings has the limit', await field.inputValue() === `${DEFAULT_LIMIT}`, await field.inputValue());
    await field.scrollIntoViewIfNeeded();
    await field.fill('4');
    await shoot(page, 'settings-desktop');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    const { running } = await waitFor('more checks to start', async () => {
        const checks = await line();
        return checks.running.length === 4 ? checks : null;
    });
    check('raising it starts more at once', running.length === 4, running.join(', '));
}

async function withDownloads(browser, page, errors) {
    say('Letting the one with new uploads finish');
    await finish(NAMES[0]);
    await open(page, 'subscriptions');
    await waitFor('its uploads to reach the queue', async () => await ringState(page) === 'active', 20_000);
    check('downloads take the ring over', true);
    await openMenu(page);
    const label = await ring(page).getAttribute('aria-label');
    check('which still tells of the checks', /Downloads in progress: 3.*Checking subscriptions: \d/.test(label), label);
    check('and the menu has both', await page.locator('.downloads-panel-title').count() === 2);
    await shoot(page, 'menu-both-desktop');

    const phone = await newPage(browser, 'phone', errors, 'default');
    await open(phone, 'subscriptions');
    await openMenu(phone);
    const overflow = await menu(phone).evaluate(element => element.scrollWidth - element.clientWidth);
    check('the menu fits a phone', overflow <= 0, `${overflow}px over`);
    await shoot(phone, 'menu-both-phone-light');
    await phone.context().close();

    for (const name of NAMES) await finish(name);
    await waitFor('every check to finish', async () => {
        const { running, waiting } = await line();
        return running.length + waiting.length === 0;
    });
    await menu(page).waitFor({ state: 'detached', timeout: 10_000 });
    check('the checks leave the menu once they are done', await page.locator('.downloads-panel-title').count() === 1);
    const checked = new Set(await started());
    check('and every subscription was checked', NAMES.every(name => checked.has(name)), `${checked.size} of ${NAMES.length}`);
}

async function main() {
    const keep = process.argv.includes('--keep');
    const skipBuild = process.argv.includes('--skip-build');

    if (await isListening(BASE)) {
        throw new Error(`something is already listening on ${BASE}. If it is a --keep run, stop it with: kill -- -$(cat ${join(RUN_DIR, 'backend.pid')})`);
    }

    if (!skipBuild || !hasFrontendBuild()) {
        await buildFrontend();
    }

    say(`Staging the backend in ${RUN_DIR}`);
    await rm(RUN_DIR, { recursive: true, force: true });
    await mkdir(SHOTS_DIR, { recursive: true });
    await copyBackend(RUN_DIR);
    await seed();

    say(`Booting the backend on ${BASE}...`);
    // Nothing is downloaded: what a check finds stays queued, which is all this run needs of it.
    const backend = await startBackend(RUN_DIR, PORT, { ytdl_max_concurrent_downloads: '0' }, 'checks-app.js');

    const browser = await chromium.launch();
    const errors = [];
    try {
        const page = await newPage(browser, 'desktop', errors);
        await afterBoot(page);
        await takingTurns(page);
        await waitingItsTurn(page);
        await raisingTheLimit(page);
        await withDownloads(browser, page, errors);

        for (const error of errors) console.log(`    page console error: ${error.slice(0, 200)}`);
        check('no page errors', errors.length === 0);
        console.log(`    screenshots: ${SHOTS_DIR}`);
    } finally {
        await browser.close();
        await releaseBackend(backend, keep, BASE);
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
