<h1>Development</h1>

For the documentation site, see [Maintaining the docs](./docs/development/documentation.md). The site builds independently of the application and deploys through GitHub Pages.

- [Setup](#setup)
- [Running locally](#running-locally)
- [Visual Studio Code](#visual-studio-code)
- [Deploy changes](#deploy-changes)

# Setup
Checkout the repository and navigate to the `ytdl-material` directory.
```bash
vim ./src/assets/default.json # Local dev config used when YTDL_MODE=debug
npm ci
npm ci --prefix backend
npm run build # Build frontend assets once if you want the backend to serve the UI on :17442
```
This step only needs to be repeated when dependencies change.

# Running locally
Frontend dev server:
```bash
npm start
```

Backend in debug/local-config mode:
```bash
cd backend
npm run debug
```

If you prefer to use the backend-served UI instead of `ng serve`, rebuild the frontend from the repo root with `npm run build`.

# Visual Studio Code
Open the `ytdl-material` directory in Visual Studio Code.

- Use the `Dev: Debug Backend` launch configuration to start the backend with `YTDL_MODE=debug`.
- Use the `Dev: start frontend` task to run `ng serve`.
- Use the `Dev: build frontend for backend` task when you need fresh compiled assets in `backend/public`.

# Deploy changes

Navigate to the `ytdl-material` directory and run `npm run build`. Restart the backend.

Simply restart the backend.

# Reproducing a user's container

Most bug reports are "downloads fail in Docker", and the useful first move is to stand up
the reporter's environment rather than reason about it. `docker-utils/container-repro.sh` does that:

```bash
docker-utils/container-repro.sh --channel stable --download          # does a real download 403?
docker-utils/container-repro.sh --channel nightly --download         # does a newer yt-dlp fix it?
docker-utils/container-repro.sh --local --channel nightly            # test uncommitted backend changes
docker-utils/container-repro.sh --uid 1026 --gid 100 --keep          # NAS-style ids, leave it running
```

It boots a throwaway container, waits for the yt-dlp update check, then asserts the app
runs as the configured UID/GID, that the channel was applied, and that the installed yt-dlp
matches that channel's latest upstream tag. `--download` additionally attempts a real
download and distinguishes an HTTP 403 from other failures.

The image is `nightly`, which runs the Rust server in [server/](server/README.md). `--tag latest`
tests the Node server that is released.

`--local` mounts the working tree's `backend/*.js` over `/app` in the published `latest` image, so
backend changes can be exercised without rebuilding. The entrypoint logs `chown: ...
Read-only file system` warnings for those mounts; that is expected.

This is intentionally not part of CI. The download check depends on YouTube's current
behavior, so it would fail for reasons unrelated to any given change.

## Things worth knowing before debugging a 403

- **The image tag does not control yt-dlp.** `voc0der/ytdl-material:latest` versions the
  app; yt-dlp is downloaded separately, and defaults to the latest *stable* release. Use
  `ytdl_ytdlp_update_channel` to move it. See `docker-environment.md`.
- **403s are format-dependent.** Stable `2026.07.04` returns 403 for higher-resolution
  formats (e.g. `400+251`) while lower-resolution ones (e.g. `395+251`) still succeed, so
  "it works for me" does not disprove a report. Always reproduce with the reporter's URL.
- **The backend test suite no longer touches `backend/appdata/default.json`.** It runs
  against a throwaway copy (`YTDL_CONFIG_PATH`), because every config write rewrites the
  whole file and a run used to leave whatever a test set last in the tracked one.

# A local LDAP server

`ytdl_auth_method: ldap` was the one auth path with no way to exercise it, which is why it
went so long without anyone confirming what it actually does — and why replacing the LDAP
client underneath it had to wait. `dev/ldap/ldap-server.sh` builds a throwaway OpenLDAP and
seeds it:

```bash
dev/ldap/ldap-server.sh start     # builds on first run (~2 min), then listens on :3389
cd backend && npm test            # backend/test/ldap.test.js now has a directory to talk to
dev/ldap/ldap-server.sh stop
```

`start` reseeds from `dev/ldap/fixtures/seed.ldif` every time, so the directory is the same
on every run and tests never have to clean up after each other. `status` shows the seeded
uids, `search` runs `ldapsearch` as the admin account, and `clean --all` removes everything
including the build.

Nothing lands in the repo or in system directories: the tarball, the compiled OpenLDAP and
the directory data all live under `~/.cache/ytdl-material/openldap`. It is built from
source rather than installed because it needs no root that way, and pinned by SHA3-512 so a
substituted tarball fails the build.

`backend/test/ldap.test.js` skips itself when nothing is listening on the configured URL,
so CI and anyone who has not started the server are unaffected. Point it elsewhere — a real
directory, or a second instance — with the `YTDL_TEST_LDAP_*` variables that
`dev/ldap/ldap-server.sh env` prints.

# Zips over 4 GiB

`backend/zip.js` writes the playlist and subscription downloads and the pre-update backup
itself, with ZIP64 for any size or offset past 4 GiB. `backend/test/zip.test.js` forces the
ZIP64 records on small files; one test does it for real, with a 4.25 GiB file and another
after it, and skips itself unless `YTDL_TEST_ZIP64_DIR` names a folder with 5 GB free:

```bash
cd backend
YTDL_TEST_ZIP64_DIR=~/.cache npx mocha test/zip.test.js -g "over 4 GiB"   # seconds on an SSD
```

The source file is sparse, but the archive is written out in full, so pick a folder on a
disk rather than a `/tmp` held in memory. The test deletes both when it is done.

# Checking dependency declarations

`package.json` is a shopping list, not a record of what the code uses, and nothing ever
checks the list back against the code. A module can therefore be required successfully for
months while being declared nowhere — it arrives hoisted in as somebody else's transitive
dependency, and keeps working right up until that somebody drops or bumps it. The failure
then surfaces in a release that touched something unrelated. `@discordjs/rest` sat like
that in `backend/notifications.js`, supplied only by `@discordjs/core`.

```bash
node dev/deps/check-declared.mjs            # both trees
node dev/deps/check-declared.mjs backend    # one of them
```

It resolves every bare import specifier back to a package name and exits non-zero on any
that `package.json` does not declare, naming the files that import it. Worth a run when
dependencies change, or when a package starts arriving from somewhere new.

It is not part of CI: it reads an installed `node_modules`, so its answer depends on
install state, and the case it catches is rare enough that an occasional manual run is the
better trade.

There is deliberately no check for the opposite case — declared but unused. That cannot be
told apart from legitimate use without a lot of special-casing (`@angular/compiler` is
needed by the build without any file naming it, `ng-openapi-gen` is run by its path in
`node_modules`, `@types/*` are ambient), and a version that tried flagged eleven
frontend packages of which most were load-bearing. Finding genuinely dead dependencies is
`git log -S "require('name')"` work, done by hand.

# Checking for import cycles

Two frontend modules that import each other work everywhere except a production build. The dev
server and the unit tests evaluate modules in an order where both are defined by the time either
needs the other; the production bundle can put one first, and a standalone component's `imports`
then holds `undefined` where the other component should be. Angular reports that as NG0919
("Cannot read @Component metadata") the first time the component renders. The playlist editor
embedded the media library that opens it, and New playlist opened an empty dialog in releases
only.

```bash
node dev/deps/check-cycles.mjs
```

It walks every runtime import under `src/app` -- type-only imports are erased and cannot form a
cycle -- and exits non-zero naming each group of files that can reach itself. Worth a run after
moving a component into another's template, or whenever a production build shows an NG0919 that
`ng serve` does not. Like `check-declared.mjs`, it is not part of CI.

# Translating the interface

The catalogs in `src/assets/i18n` are XLIFF 1.2: `messages.en.xlf` is extracted from the code,
and each `messages.<lang>.xlf` holds the same strings with a `<target>` for every one that is
translated. No translation service tracks this fork, so they are filled from here.

```bash
npm run i18n-source                                      # sync every catalog with the code
node dev/i18n/catalog.mjs status                         # translated / total per catalog
node dev/i18n/catalog.mjs export /tmp/i18n               # numbered strings, and what each lacks
node dev/i18n/catalog.mjs import de /tmp/i18n de-1.json  # {"12": "..."} into <target>s
node dev/i18n/catalog.mjs check                          # re-validate every catalog
```

`npm run i18n-source` runs ng-extract-i18n-merge. It adds new strings to every catalog without a
`<target>`, so they show in English until translated, and deletes the strings the code no longer
uses. Run it after changing interface text, then translate what `export` lists as missing. A
string's ID is a hash of its English text, so rewording a string turns it into a new, untranslated
one in every catalog.

`export` writes `source.tsv`: one line per string with its number, its text (placeholders written
`{$NAME}`), and its description, what its placeholders stand for and where it appears. `import`
reads JSON objects mapping those numbers to translations. It leaves existing translations alone
and rejects any whose placeholders differ from the source's, whose tag placeholders are not
nested, or whose plural cases differ. Angular drops a translation with the wrong placeholders and
shows the English instead. Plural cases have to match because the app runs on Angular's default
`en-US` locale whatever language is picked, so a `few` or `many` case would never be chosen.

The build converts the catalogs into the JSON the app loads (`src/postbuild.mjs`), and the
language picker offers every language with at least one translated string. To add a language,
list `messages.<lang>.xlf` under `targetFiles` in `angular.json` and run `npm run i18n-source`,
which creates it, then give it a name in `src/app/dialogs/user-profile-dialog/locales_list.ts` if
it has none. Add its code to `INTERFACE_LANGUAGES` in `backend/consts.js` and to the table in
`docs/reference/environment.md` as well, so `ytdl_default_language` accepts it; a backend test
fails until both match the catalogs.

None of this runs in CI.

# Exercising subscriptions

Subscriptions are the hardest part of the app to test by hand: a real one has to be created,
its videos downloaded, checked again for duplicates, edited and removed, and each step takes
minutes of clicking. `dev/screenshots/subscriptions.sh` does the whole round trip against a
throwaway backend, driving the pages the way a person would:

```bash
dev/screenshots/subscriptions.sh               # build, boot, run, stop
dev/screenshots/subscriptions.sh --skip-build  # reuse the last frontend build
dev/screenshots/subscriptions.sh --keep        # stop before unsubscribing, leave it running
dev/screenshots/subscriptions.sh --url URL     # subscribe to another playlist
```

It subscribes from the Subscriptions page with a quality and the automatic playlist chosen
on the page, waits for the downloads, and checks what the backend recorded: that the
subscription was named after the playlist, that the choices made on the page were saved,
that the files landed in its folder with thumbnails, that they were added to a playlist, and
that a second check downloads nothing twice. It then saves a setting from the subscription's
own page, asserts the panel closes and the other settings survive, and unsubscribes, which
must take the files and the folder with it. Screenshots of every page, desktop and phone,
light and dark, are left in the `shots` folder it prints. `--keep` stops before
unsubscribing and leaves the backend up on :17450 to poke at.

It is not part of CI, for the same reason the container repro is not: it downloads from the
site, so it fails for reasons unrelated to any change.

## The playlist it uses

"Space Stars Shine for NASA Spinoffs": four NASA videos, about five minutes in all, roughly
10 MB at the 360p the run picks. NASA material is free to use, which is why the screenshot
fixtures are NASA's too. Any other playlist works with `--url`, but the checks that depend
on knowing the title and the video count are skipped.

## Things worth knowing

- **`max_concurrent_downloads: 0` means no downloads at all**, not "no limit" -- that is
  `-1`. A subscription checked under it queues its videos and they sit there forever. The
  config in `backend/appdata` carried 0 from January until a test run stopped writing to
  it; a backend started from a checkout reads that file, so this is worth a look whenever
  downloads queue and never start.
- **A subscription's videos are downloaded through the download queue**, so they appear on
  the subscription page one at a time, well after the check that queued them reports itself
  finished. The refresh card is what explains the gap.

## Timing a check with a date range

```bash
node dev/subscriptions/date-range-check.mjs                     # a channel with Shorts, last week
node dev/subscriptions/date-range-check.mjs --url URL --range now-1month
node dev/subscriptions/date-range-check.mjs --keep              # leave it running, subscribed
```

Boots a throwaway backend with downloads held at zero, subscribes with a date range, and
prints how long subscribing and the check took, where the check stopped (or, for a playlist,
how many uploads the dated listing let it skip), what it queued, and whether the artwork was
stored and served. No frontend build is needed. A healthy run checks in about ten seconds on
a channel of a few hundred uploads, and about fifteen on one of several thousand; most of
that is fetching the uploads inside the range.

Worth knowing when a check with a date range is slow:

- **yt-dlp applies `--dateafter` only once it has an upload's full metadata**, and a listing
  carries no dates, so without help it fetches every upload the channel has, one request
  each, to reject all but a few. Under `--dump-json` those rejections print nothing, which is
  why the refresh card used to sit on "1 / 386" for as long as that took.
- **`--extractor-args youtubetab:approximate_date` dates a flat listing** from its relative
  "3 weeks ago" text: rounded down by the site, then to the nearest day by yt-dlp, so it is
  only good for ruling out uploads well before the cutoff. The check leaves a margin of three
  days or a tenth of the range, whichever is larger, for the exact check to settle.
- **A channel's Shorts tab has no dates at all; its uploads playlist does.** That playlist is
  the channel id with `UC` swapped for `UU`, and lists every upload newest first, 100 to a page.
- **Entries in `--download-archive` are skipped from the listing without being fetched**,
  which is what the dated listing feeds: the uploads it rules out go into the check's own
  temporary archive, never the user's.
- **Without `--lazy-playlist`, yt-dlp reads a whole list before it filters any of it**, so
  skipping uploads still paged through the entire channel, twice: once for the dated listing
  and once for the check. On a channel, or its Videos or Live tab, both now stop at the first
  upload dated clearly before the range: `--lazy-playlist` with `--break-match-filters
  "timestamp>=?<cutoff>"`, after which yt-dlp exits with 101. The channel itself is checked
  as its uploads playlist, because yt-dlp goes through its tabs one after another and a stop
  in the first would end the rest.
- **An archived upload is skipped before any filter is looked at**, so it never triggers the
  stop. The check's archive is cut down to the uploads the listing found inside the range,
  or the check would page on through every older upload it had already downloaded.
- **A Shorts tab is stopped by count instead.** Its Shorts are a newest-first part of the
  uploads playlist, so those inside the range are among its first N, N being the uploads the
  dated listing found inside it. The first N + 10 Shorts are listed, those the listing did
  not find inside the range go into the check's archive, and `--playlist-items 1:N+10` keeps
  the check to them. The dated listing leaves out the user's match filters, since an upload
  it misses would be taken for an older one. The Shorts-only uploads playlist (`UUSH` for
  `UC`) matches the tab entry for entry, but is no more dated than the tab.

# Exercising downloads and tasks

The Downloads and Tasks pages are the other two that are tedious to check by hand: a real
download has to be started, paused, failed, retried and cleared, and a task has to find
something before its confirmation step exists at all.
`dev/screenshots/downloads.sh` does both against a throwaway backend, driving the pages the
way a person would:

```bash
dev/screenshots/downloads.sh               # build, boot, run, stop
dev/screenshots/downloads.sh --skip-build  # reuse the last frontend build
dev/screenshots/downloads.sh --keep        # leave the backend running on :17451 afterwards
dev/screenshots/downloads.sh --url URL     # download another playlist
```

It queues the same small NASA playlist the subscriptions harness uses, plus twelve downloads
of a page that is not media at all, which yt-dlp refuses at once. That mixture is what makes
every state on the page reachable without waiting: the playlist gives a running row with
progress and a finished one with per-item progress behind it, the refusals give failed rows,
and because the run holds the queue to one download at a time, the rest are reliably still
queued to be paused. It then works the page -- pause all, resume one row, resume all, open a
failure in full, retry the failures, page back and forth at ten per page, and clear only the
failures -- checking the backend after each one.

For tasks it checks that every task has a card that says what it is for, under one of the
four headings and in alphabetical order there. It deletes a downloaded file from disk and runs
Missing files check from its card, which must then offer to remove exactly what it found, stop
offering once that is done, and leave every card in its place. Finally it gives a task a weekly
schedule from the panel under its card, asserts that opening the panel moves no card sideways,
that it closes on save, that the backend has the schedule, that the card says when it runs
next, that reopening reads it back, and that turning it off removes it again. Screenshots of
both pages, desktop and phone, light and dark, are left in the `shots` folder it prints.

Like the subscriptions harness it is not part of CI, because it downloads from the site.

## Things worth knowing

- **It holds `max_concurrent_downloads` at 1**, which is what keeps the rest of the batch
  queued long enough to pause. The shipped config allows 5, which would work through the
  batch before the page could be asked to pause any of it.
- **Twelve failures is not an arbitrary number.** It is what puts more than one page of
  rows on the page at ten per page, so the pager has something to page through.
- **A download that cannot start still gets a row.** Failures are rows with a one-line
  summary, not silence; the full error is behind the summary.

# Exercising the subscription checks

Only a few subscriptions are checked at once, and the moment that shows, a restart with more of
them due than that, is over in seconds on a real server. `dev/screenshots/checks.sh` holds it
still: it boots the app with eight subscriptions and a stand-in for yt-dlp that goes on listing
a channel until the run tells it to finish.

```bash
dev/screenshots/checks.sh               # build, boot, run, stop
dev/screenshots/checks.sh --skip-build  # reuse the last frontend build
dev/screenshots/checks.sh --keep        # leave the backend running on :17462 afterwards
```

It checks that a boot starts two and queues six, and that the toolbar's ring, its menu and the
Subscriptions page all say so. Then it works through the line: one that finishes, or is stopped
from the menu, lets the next in; one taken out of the line and asked for again goes ahead of the
scheduled ones; and raising the limit in Settings starts more at once. Last it lets the one
channel with new uploads finish, and checks that the downloads take the ring over while the menu
shows both. Screenshots are left in the `shots` folder it prints. After the build a run takes
under half a minute, and it uses no network.

## Things worth knowing

- **The stand-in is `fixtures/stand-in-yt-dlp.js`, copied over the downloader.** Startup would
  fetch the real one over it, so the run boots a small file of its own that turns that off and
  then starts `app.js`.
- **Nothing is downloaded.** `max_concurrent_downloads` is held at 0, so what a check finds
  stays in the queue for the menu to show.
- **The limit counts checks, not processes.** A check that also lists a channel's playlists
  starts more than one listing after another within its one place.

# Exercising the settings page

Settings is the page where a broken control is invisible until someone's server stops doing
what they told it to: every row writes into one config object, and one Save writes that object
to disk. `dev/screenshots/settings.sh` works it against a throwaway backend:

```bash
dev/screenshots/settings.sh               # build, boot, run, stop
dev/screenshots/settings.sh --skip-build  # reuse the last frontend build
dev/screenshots/settings.sh --keep        # leave the backend running on :17453 afterwards
```

It opens every tab from the rail and checks each one rendered, that the open tab is in the URL
and that a link to one opens on it. It then changes a setting of each kind the page has -- a
toggle, a text field, a picker -- across two tabs, checks the change survives switching between
them, saves once, and reads the config back off the backend to see that each value was stored.
It checks Cancel puts the page back, that the kinds of notification can only be picked when
there is a choice to make, and that the Users tab says why it is unavailable without multi-user
mode. Then the categories list: adding the default set, naming a new one, giving it a rule, and
removing it through its confirmation. Finally the dialogs the page opens -- args, cookies, RSS
and the webhook template -- including that an arg built in the args dialog lands in the field it
was opened from. It checks the Logs tab opens scrolled to the newest line rather than the
oldest one it fetched, that Main > Server lists no environment setting that was not set, and
that Extra > Permissions reports the user, group and umask the backend runs as, with nothing to
change. Finally it stops the backend and boots it again in multi-user mode for
the single sign-on panel, which only exists with accounts: that it reports whether the provider
could be reached, says each secret is set without printing any of them, fills in the values the
backend falls back to, offers nothing to type into, and is gone entirely when OIDC is off. On
Main, the single sign-on row shows it switched on but locked, its link opens the Users tab, and
the row is gone with OIDC off too. That boot also sets `ytdl_trust_proxy`, which Main > Server
shows.
Screenshots of every tab, desktop and phone, light and dark, are left in the `shots` folder it
prints.

Like the dialogs harness it downloads nothing, and like all of them it is not part of CI.

## Things worth knowing

- **`--skip-build` reuses the build in the cache dir**, not `backend/public`. Running
  `npm run build` does not update it, so after changing frontend code, run without that flag
  or the harness tests the previous build. Both of the runs that "pass a change that was never
  built" and the ones that "fail a fix that is already in" come from this.
- **Enabling multi-user mode from the page opens the create-admin dialog on save**, because
  that is what the app does when the first admin does not exist yet. The harness therefore
  changes other settings instead; anything driving that toggle has to expect the dialog.
- **OIDC cannot be enabled when the backend boots.** Startup runs discovery against the issuer
  and calls `process.exit(1)` when it fails, so a fake provider takes the server down with it.
  The harness boots with it off and turns it on through `/api/setConfig` afterwards, which is
  also the state the panel has to describe: configured, and not connected.
- **The page holds the config it was handed at startup.** Moving between routes never asks for
  it again, so a config change made behind the page's back needs a reload, not a navigation, to
  show up.

# Exercising the dialogs

The archive is the one screen that is only reachable as a dialog, and what it does is spread
over three endpoints: it lists what has already been downloaded, removes items from that list,
and takes an archive file in or hands one back out. Nothing but running it shows whether those
still line up. `dev/screenshots/dialogs.sh` does that against a throwaway backend, driving the
dialog the way a person would:

```bash
dev/screenshots/dialogs.sh               # build, boot, run, stop
dev/screenshots/dialogs.sh --skip-build  # reuse the last frontend build
dev/screenshots/dialogs.sh --keep        # leave the backend running on :17452 afterwards
```

It seeds 28 archive items, opens the dialog from the toolbar menu, and checks the list, its
pages, searching by title, id and source, sorting, and the type filter -- which is the
server's, not the list's. It then selects a row and removes it through the confirmation,
cancels that and checks nothing went, selects the whole archive and removes it for real,
checks the database is empty and the dialog says so, imports a three-line archive file and
checks one item was recorded per line, and exports one back out and checks the file that was
saved says what went in. It finishes on the two dialogs the Settings page opens that were
rebuilt with it: naming a category, and the webhook template whose fields a toggle turns on.
Screenshots of each, desktop and phone, light and dark, are left in the `shots` folder it
prints.

Unlike the subscriptions and downloads harnesses it downloads nothing from the site, so it
is repeatable offline. It is still not part of CI: it needs Playwright and a production
frontend build, which is a minute of work for a check that belongs to a UI change.

## Things worth knowing

- **An extractor name never has a space in it.** An archive file is `<extractor> <id>` per
  line and the import takes the space as the separator, so a line with two of them is
  skipped. A fixture that names a source "a site" imports nothing at all.
- **"No subscription" is not "all subscriptions".** The backend keeps one archive per
  subscription and filters on `sub_id` exactly, so the unfiltered list is the items that
  belong to no subscription. The picker says so.

# Exercising the notifications

A notification is the only part of the app that appears without anybody asking for it, and the
panel behind the toolbar's bell is where the actions attached to one live: play what finished,
retry what failed, look at the task that ran. None of that is reachable from a page, so nothing
but running it shows whether it still works. `dev/screenshots/notifications.sh` does that
against a throwaway backend:

```bash
dev/screenshots/notifications.sh               # build, boot, run, stop
dev/screenshots/notifications.sh --skip-build  # reuse the last frontend build
dev/screenshots/notifications.sh --keep        # leave the backend running on :17454 afterwards
```

It seeds a library and one notification of each kind -- finished, failed, task -- and checks the
bell counts what has not been read and says so in its label. It opens the panel and checks every
notification is there, newest first, that the unread ones are marked, and that no row runs wider
than the panel or carries its actions off the edge of it. Then it filters by kind and back,
follows the failed download to the Downloads page and the finished one to the player, removes one
notification and clears the rest, checking the backend after each. It also checks that closing
the panel is what marks what was in it read, and the shape of the library cards on the page
behind it. Screenshots at a desktop and a phone width, light and dark, are left in the `shots`
folder it prints.

Like the dialogs and settings harnesses it downloads nothing, and it is not part of CI.

## Things worth knowing

- **An open menu outlives a navigation.** Routing does not close it, and the CDK backdrop then
  swallows every click on the page behind it -- which reads as the app having frozen. Anything
  driving a menu has to put it away before going anywhere else.
- **Closing the panel marks everything in it read**, so the order of the checks matters: the
  unread markers and the count are only there until the first close.
- **The fixture videos are empty files.** The library never opens one, but the player does, and
  it answers a range request over no bytes with a 416. The harness ignores that one error.

# Exercising the library

To check hover preview transfers in a real browser, run `node dev/screenshots/hover-previews.mjs`
(or add `--skip-build` to reuse the last build). It requires the screenshot harness's
Playwright/Chromium dependencies and ffmpeg. It stages three cards with a generated video,
throttles the connection, and checks both grid and list layouts: leaving a card cancels its
transfer, re-entering plays again, only one file streams at a time even without a mouse-leave
event, and removing the cards cancels the remaining preview. The backend uses a temporary
library and stops when the checks finish.

The playlist editor and the Duplicates page are the library's own tools, and both only show what
they do against a library: the editor picks from every file there is and puts them in order, and
the duplicates page deletes the copies it finds. `dev/screenshots/library.sh` stages one and
works both:

```bash
dev/screenshots/library.sh               # build, boot, run, stop
dev/screenshots/library.sh --skip-build  # reuse the last frontend build
dev/screenshots/library.sh --keep        # leave the backend running on :17455 afterwards
```

It stages the README's library with two of its videos downloaded again, one of them twice. It
opens New playlist from the Playlists tab and checks the editor is there rather than an empty
dialog, that it is dialog-sized, that only its list scrolls, and that searching narrows the list.
Then it picks three files, checks the order and the running time, creates the playlist and reads
it back off the backend. It reopens it with Edit and reorders by dragging and by the arrow keys,
removes a file, reverses the rest and renames it, then checks the backend has exactly that. For
cover art, it stages one playlist whose first file's art does not decode, kept with the `local`
placeholder as its cover, and checks the card shows that file's art rather than the placeholder.
Regenerate cover art in its editor then has to take a frame from the video, record the new art
rather than the broken `.jpg` beside it, and show it in the editor and on the card without a
reload. Another playlist's first file has no art at all: its card shows no image until the
Generate missing cover art task gives the file some, which the playlist then shows. On the
Duplicates page it checks every duplicated file has a row, the summary counts the extra copies,
and a row opens onto its copies. Then it cleans up one file keeping the first download and the
other keeping the latest, checking which records and which files on disk are left each time,
until the page says there is nothing left. Screenshots at a desktop and a phone width, light and
dark, are left in the `shots` folder it prints.

It downloads nothing, and like the others it is not part of CI.

## Things worth knowing

- **It needs ffmpeg** for the two short clips it makes cover art from. The other files are empty,
  as nothing else reads them.
- **Only a production build shows NG0919.** That is why this builds one rather than pointing
  at `ng serve`, and why its last check is that the page logged no errors at all.
- **The duplicate copies are real files, however empty.** Cleaning up deletes them from disk,
  and a copy that is not there to delete counts as a failure.

# Exercising the login page

The login page only exists with accounts, so it is the one page nothing else here reaches.
`dev/screenshots/login.sh` boots the backend in multi-user mode and works the page:

```bash
dev/screenshots/login.sh               # build, boot, run, stop
dev/screenshots/login.sh --skip-build  # reuse the last frontend build
dev/screenshots/login.sh --keep        # leave the backend running on :17456 afterwards
```

It registers an admin through the API first, then follows a page that needs an account to the
login page. It checks that nothing on the page asked for anything that needs an account, that
the card cannot be submitted empty, and that a wrong password is said on the card without losing
where to go afterwards. Then it registers an account, and on the way checks that clicking into a
password field sends nothing and that passwords that differ are caught before anything is sent.
Finally it logs in with the new account. Every request to register is counted, and the run
expects exactly one. Screenshots at a desktop and a phone width, light and dark, are left in
the `shots` folder it prints.

## Things worth knowing

- **Without an admin the create-admin dialog covers the page.** The app opens it whenever
  multi-user mode has no `admin` account, which is why the harness registers one before it
  opens anything.
- **`/api/auth` allows 25 requests in 15 minutes per address.** A run makes about ten, and the
  count lives in the backend process, so each run starts from zero. A `--keep` backend poked at
  by hand does not.
- **A wrong password used to be a 500.** Login tried LDAP after the local account whatever the
  auth method was, and with no directory there the refused connection became the answer. It is
  only asked when `auth_method` is `ldap` now; the check that the card says the password was
  wrong is what would notice it coming back.

# Exercising the player's list

Autoplay only shows what it does when a video ends, so `dev/screenshots/player.sh` stages a
library whose files really play, and works the list under the player:

```bash
dev/screenshots/player.sh               # build, boot, run, stop
dev/screenshots/player.sh --skip-build  # reuse the last frontend build
dev/screenshots/player.sh --keep        # leave the backend running on :17457 afterwards
```

It opens the README's Space Station playlist and checks the list is headed by it and counts its
place, that each row has the file's thumbnail, length and uploader in the playlist's order, and
that the playing row, and only it, is marked and carries Autoplay, but not Loop, which a mouse
finds in the right-click menu. Then it plays another row, turns Autoplay on and waits for the
next file to start on its own, turns Loop on from that menu and waits for the same file to
start again, drags a row to another place, and checks theater mode hides the list. It plays the
library's oldest file on its own, checks the list says what Autoplay would do and that the row
offers Watch together, then turns Autoplay on and checks the library is queued with that file
last. It then downloads the file and checks the spinner that rings the download icon is centred
on it. With Autoplay already on as the page opens, it checks the list has scrolled itself to
the playing row without moving the page. On a phone, which cannot open the right-click menu, it
checks the playing row carries Loop as well, and that tapping it plays the file again when it
ends. Screenshots at a desktop and a phone width, light and dark, are left in the `shots`
folder it prints.

It downloads nothing, and like the others it is not part of CI.

## Things worth knowing

- **It needs ffmpeg.** Every file is the same two-second H.264 clip, made on each run.
- **The browser is started allowing playback without a click.** Otherwise a video that starts
  itself is blocked, and Autoplay has nothing to follow. A person opening the player has clicked
  something already.

# Exercising the player's controls

The player draws its own controls over the video, so `dev/screenshots/controls.sh` works them in
Chromium and Firefox against a library whose files really play:

```bash
dev/screenshots/controls.sh               # build, boot, run, stop
dev/screenshots/controls.sh --skip-build  # reuse the last frontend build
dev/screenshots/controls.sh --keep        # leave the backend running on :17461 afterwards
```

It plays a minute-long clip cut into four chapters and checks the video has no native controls
and the scrubber a segment per chapter. With no cast device to answer, it checks only that
Chrome's own cast button is kept off the picture, that no cast button shows, and that Chromium
fetches the clip it finds devices with while Firefox fetches nothing. It checks that the
controls hide while it plays untouched and come back when the pointer moves, that a click on the
picture pauses and plays, and that holding it
plays at 2x with the badge showing, paused or not, and puts back the rate and the paused state
on release. It tries the keyboard shortcuts, hovers the scrubber for the chapter's name, checks
the marker stays at the end of the played part, and clicks it to seek, sets the speed from its
menu, which has to open clear of the scrubber, and jumps from the chapters menu. It right-clicks
the picture for the player's own menu, copies the file's short link with and without the time,
opens it and checks it lands in the player at that time, right-clicks the scrubber's knob for the
time the video is at and elsewhere along it for the time there, leaves a second right-click to
the browser, and turns Loop on and off from the menu. Ahead of the video the scrubber's menu
also offers the part between the two, and behind it does not. It copies that part, and again
from a menu left open while the video played past the part's end, which still copies the part
it showed. It opens the part's link and checks the video stops at the end and stays there until
play goes on into the rest, and that with Loop on it plays the part again. It goes full screen
with a double-click,
checks the menu shows there too, and leaves with `f`, and turns theater mode on from the bar and
off with `t`. It switches on Auto theater from the toolbar's menu, where it sits right above Dark,
and checks theater mode fades in 5 seconds after the mouse comes to rest on the video, stays on
while it stays still, goes as soon as it moves, leaving the page scrolled where it was, and comes
on 3 seconds after the mouse leaves the window. It does not come on while the video is paused,
does 5 seconds after it plays again, and the switch is still on after a reload. In a playlist it
checks Next plays the next file, and that an audio file keeps the browser's own bar. At a phone width it checks a tap shows the controls without pausing, that the
bar fits, and that the play button in the middle pauses. Screenshots of each, per browser, are
left in the `shots` folder it prints.

It downloads nothing, and like the others it is not part of CI.

## Things worth knowing

- **It needs ffmpeg**, and **it installs Playwright's Firefox** on its first run, which no other
  harness needs.
- **`waitForFunction` does not wait in Firefox on the app's pages.** It hands back zone.js's
  promise at once, as if the condition held. The harness asks the page over and over with
  `page.evaluate` instead, which is what its `waitFor` does.
- **Firefox is why the controls are the player's own.** With native controls it sends the page
  no pointerdown, mouseup or click for a press on the video, so nothing drawn over them can see
  a hold. Every check runs in both browsers for that reason.
- **Firefox puts its own picture-in-picture button over the right of the picture** and takes
  the clicks there, whatever the page has drawn on top, unless what is on top is opaque. That is
  why the menus have a solid background, and it ignores `disablePictureInPicture`. The speed
  menu's Normal sits where the button would be, which is what the check that an option there
  takes its own click is for.

# Exercising library sharing

Sharing is the one feature that needs two accounts at once, and what it must not do -- let one
account change anything in another's library -- cannot be seen from either account's own pages.
`dev/screenshots/sharing.sh` boots the backend in multi-user mode with two libraries and works
it from both sides:

```bash
dev/screenshots/sharing.sh               # build, boot, run, stop
dev/screenshots/sharing.sh --skip-build  # reuse the last frontend build
dev/screenshots/sharing.sh --keep        # leave the backend running on :17459 afterwards
```

It registers an admin, Bob and a viewer through the API, seeding Bob with four of the README's
videos and a playlist and the viewer with one. As Bob it turns on **Share library** in Profile and
checks the backend now lists his library, by uid and name only. As the viewer it checks their
name in Profile has become a switch offering both libraries, picks Bob's, and checks the home
page shows his files with their thumbnails, the toolbar names whose library it is, a file's menu
offers only Media info, that dialog changes nothing, and his playlist has no menu. It plays one of
his videos and checks the stream is served, the player offers no download or share, and his view
count has not moved. The toolbar button must take the viewer back to their own library in one
press, and a reload must start there too. Then it asks the API directly for everything the page
does not offer -- editing, favoriting, deleting, new cover art, adding to his playlist, and a
download -- and checks each is refused and his records are unchanged, as is asking for a library
nobody shared. Finally Bob stops sharing while the viewer is browsing it, and the viewer must be
told and put back on their own library. Screenshots at a desktop and a phone width, light and
dark, are left in the `shots` folder it prints.

It downloads nothing, and like the others it is not part of CI.

## Things worth knowing

- **Each account's files live under `users/<uid>/`.** The stream and thumbnail routes check a
  record's path against its owner's folder, so a file seeded into the shared `video/` folder with
  a `user_uid` is refused rather than served, and the run then reads as a sharing bug.
- **`/api/auth` allows 25 requests in 15 minutes per address.** Every page load signs in again
  from the stored token, and a run makes about fifteen requests in all. A `--keep` backend poked
  at by hand shares the same budget.
- **Only the read routes look at `library`.** A write that is handed the parameter ignores it and
  acts on the caller's own records, which is why the refusals are checked against Bob's records
  and not only against the answer.

# Exercising the MCP server

`mcp-server/ytdl_material_mcp.py` is a client of the API, so an API change can break it without
touching it. `dev/mcp/check.mjs` runs it the way an MCP client does, over stdio through `uv`,
against a throwaway backend in multi-user mode:

```bash
node dev/mcp/check.mjs          # boot, run, stop
node dev/mcp/check.mjs --keep   # leave the backend running on :17460 afterwards
```

It seeds an admin with five files, a playlist, and a download in each state, and another account
with a file and a download of its own, then gives each an API token. With the admin's token it
checks the six tools and their read-only and destructive markings; that search, the audio and
favourites filters, and the limit find the right files, newest first, with player links on
`YTDL_PUBLIC_URL`; that the download list reads each state as the Downloads page does, links
finished downloads to the file or playlist they made, and pages; that pause, resume and cancel
succeed where they should and are refused on the wrong state or on the other account's download;
and that a download it starts is queued and then shows up failed with its reason. Then it checks
what the other account, a bad token, no token, an unreachable instance and a malformed `YTDL_URL`
are each told.

It needs `uv`, and the backend's dependencies installed. The one download it starts is of a
closed local port, so it downloads nothing; like the others it is not part of CI.

## Things worth knowing

- **The default `user` role cannot list or control downloads.** `/api/downloads` and the pause,
  resume and cancel routes need `downloads_manager`, which only the admin role has out of the box.
  That is why the other account is told about the permission rather than shown an empty list.
- **Download uids and file uids are different things.** A finished download's player link comes
  from its `container` -- a file's `uid` or a playlist's `id` -- never from the download's own uid.

# Regenerating the README screenshot

`docs/images/readme-home.png` is generated, not taken by hand. `dev/screenshots/capture.sh`
builds the frontend from the working tree, boots the backend against a staged library, and
captures the home page in headless Chromium:

```bash
dev/screenshots/capture.sh               # build, boot, capture, stop
dev/screenshots/capture.sh --skip-build  # reuse the last frontend build
dev/screenshots/capture.sh --keep        # leave the backend running on :17449 afterwards
```

The first run installs Playwright into `dev/screenshots/node_modules` and downloads its
Chromium. After that a run takes about ten seconds. Nothing it does touches
`backend/public` or `backend/appdata`: the build, the backend copy it runs from, and that
copy's data and log all live under `~/.cache/ytdl-material/screenshots`. Every harness here
shares that build and the staging code in `dev/screenshots/stage.mjs`.

The output is byte-identical between runs, so if a re-run changes the PNG, the page changed.
Commit the image in the same PR as the UI change that moved it. Like the coverage badge, it
is not refreshed in CI.

## The library

`dev/screenshots/fixtures/library.json` holds eight NASA videos and three playlists built
from them, with each video's thumbnail beside it in `fixtures/thumbnails/<id>.jpg`. They
are NASA's because NASA material is free to use. To change what the screenshot shows,
edit that file and add a thumbnail about 640px wide for any new video.

The media files themselves are empty placeholders. The home page never opens one, so a
`--keep` session is a browsable library whose videos do not play.

## Things that will bite you if you change the staging

- **The library is written into the local database, not imported.** An import stamps each
  file with the time it ran, and that is the date the card shows. Fixed timestamps are what
  keep the PNG stable.
- **The page clock is held at the library's `downloaded` date.** The screenshot sorts by
  Upload Date, and that sort labels each card with how long ago its video went up, counted
  from now. On the real clock the labels, and the PNG, drift as the months pass.
- **`appdata/db.json` has to carry the migration flags.** Without them the first boot runs
  the pre-4.3 migrations, one of which rebuilds the local database from `db.json` and
  empties the seeded tables.
- **Every file record needs a `thumbnailURL`.** The card renders no image without one,
  even though the image it then shows is loaded from `thumbnailPath` through the API.
- **The shipped `appdata/default.json` is copied in.** The backend cannot create it on a
  first boot: modules read config as they are required, before anything gets the chance.

# Regenerating the gallery

The screenshots on the documentation's [Gallery](./docs/gallery.md) page, in
`docs/images/gallery`, are generated the same way as the README's. `dev/screenshots/gallery.sh`
stages the README library with more on top, boots the backend against it, and captures each
page at a desktop size and a phone size:

```bash
dev/screenshots/gallery.sh               # build, boot, capture, stop
dev/screenshots/gallery.sh --skip-build  # reuse the last frontend build
dev/screenshots/gallery.sh --keep        # leave the backend running on :17458 afterwards
```

It downloads nothing, and it needs ffmpeg. After the build a run takes about half a minute, and
like the README capture its output is byte-identical between runs, so an image that changes is
a page that changed. It replaces every PNG in `docs/images/gallery`, so a shot added to or
dropped from the run has to be added to or dropped from `docs/gallery.md` as well. Commit the
images in the same PR as the UI change that moved them.

## What it stages

`dev/screenshots/fixtures/gallery.json` adds to `library.json`: the library's download dates
spread over a month, three subscriptions that claim some of its videos, a download queue in the
middle of a subscription check, and notifications. Each file is a clip of its own thumbnail as
long as the video it stands for, so the player shows the right frame and the right length.

## Things worth knowing

- **Nothing in the queue ever starts.** `max_concurrent_downloads` is held at 0, and the
  download shown in progress is recorded mid-step, which the queue never picks up on its own.
- **The Tasks page is captured on the real clock.** When a task runs next is the backend's to
  say, counted from its own clock, so those shots cannot use the held one. The harness
  schedules each task a whole number of hours or days from the moment it runs, and counts the
  last runs back from then, so the cards read the same whenever it runs.
- **No task is scheduled when the backend boots.** A scheduled subscription check runs at
  startup and would try to reach the seeded subscriptions. The schedules are set through the
  API once the backend is up, the way the Tasks page sets them.
- **The phone player is not in it.** The player gives the video 75vh whatever the width, so on
  a phone the frame is a band across a tall black box.
