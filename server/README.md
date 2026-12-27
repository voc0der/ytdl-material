# The Rust server

A replacement for the Node server in `backend/`. It answers the same API, reads the same config
file and databases, and serves the same frontend build. The `nightly` Docker image runs it. The
Node server is still the one in the releases and the `latest` image, so a change to one has to be
made to the other as well.

**Never run both on the same `appdata` at once.** Each keeps the local database in memory and
writes all of it, so one would undo what the other did. Stop one, then start the other. Back up
`appdata` before trying this on a library you care about.

Everything the Node server does is here: accounts and every way to sign in, the library, streaming
and playback copies, sharing, downloads, subscriptions, synced playlists, Discover, search and
remote streams, transcription and AI, notifications and Telegram, every task, the updater, the
local database, PostgreSQL and MongoDB with the move between them, and Redis for the rate limits.
yt-dlp, ffmpeg, Deno and TwitchDownloaderCLI are still programs of their own.

What it was not tried with is listed at the end.

## Building and running

It needs a stable Rust toolchain, a C compiler, and `ffmpeg` on the path. Build the frontend first
(see [DEVELOPMENT.md](../DEVELOPMENT.md)), then:

```bash
cd server && cargo build --release
cd ../backend && ../server/target/release/ytdl-material
```

Relative paths in the config start at the folder it is run from, as they do with `node app.js`.
The settings are the ones in `appdata/default.json` and the same `ytdl_*` variables. Three more
variables are only for this server:

| Variable | Meaning |
| --- | --- |
| `YTDL_APP_DIR` | The folder with `public/`, when it is not the one it is run from |
| `YTDL_PORT_FILE` | A file to write the port to, for tests that ask for port 0 |
| `YTDL_RESTART_IN_PLACE` | `true` to have a restart from the settings start the server again in the same process. Without it the server ends with code 1, for a process manager to start again |

### The Docker image

The `rust` target of the [Dockerfile](../Dockerfile) is the image with this server instead of the
Node one, and what `nightly` is built from. It has no Node, npm or pm2, and takes the same volumes
and variables:

```bash
docker buildx build --load --target rust -t ytdl-material:rust .
docker run -p 17442:17442 -v ./appdata-copy:/app/appdata ytdl-material:rust
```

It is built for amd64 and arm64. The server is compiled on the machine that builds the image in
both cases, not on an emulated one. A pull request that changes this folder builds the image too,
and one labelled `pr-release` publishes it as `pr-<number>-rust`.

## Testing

```bash
cd server
cargo test
cargo clippy --all-targets
cargo fmt --check
node tools/export-constants.mjs --check
```

`data/` is written from the Node backend by `tools/export-constants.mjs`. Run it without `--check`
after changing a config item, a permission, a table or a route there.

The Node backend's HTTP tests run against this server too. Any suite that starts the app through
`startApp()` can be pointed at it:

```bash
cd backend
YTDL_TEST_SERVER=../server/target/debug/ytdl-material npx mocha --exit test/app-library.test.js
```

Tests that load a module into the Node process first (`preload`) are skipped: they are wrapped in
`needsAppJs()`. The [Rust server workflow](../.github/workflows/server.yml) runs all of this on
amd64 and arm64, for every pull request that changes this folder or `backend/`.

`cargo test` tries the databases on a server only when it is told of some. Each has to be empty,
and is emptied again:

```bash
YTDL_TEST_DATABASES="mongodb://127.0.0.1:27017 postgresql://user:password@127.0.0.1/empty" cargo test db::
```

The server looks for a newer yt-dlp as it starts. `startApp()` gives it a proxy that is not there,
so that tests stay off the network. Requests the server makes follow `HTTPS_PROXY` and `NO_PROXY`.

## Where it differs on purpose

- It stops when PostgreSQL or MongoDB cannot be reached, or when the local database file is
  damaged. The Node server goes on with the local database, or an empty one.
- An id sent as an object, such as `{"$ne": null}`, matches nothing. The Node server's local
  database and MongoDB read some of these as a query.
- With MongoDB, answers leave out its internal `_id`. Files that are equal in what they are sorted
  by keep their order, so that no page repeats or skips any.
- MongoDB messages are only compressed with zlib. Other compressors in the connection string are
  passed over. The certificate of a private authority is named with `tlsCAFile` there, as its driver
  does not read `NODE_EXTRA_CA_CERTS`.
- Redis has a second to answer. After that, requests are counted in memory until it is back. The
  Node server waits without end when Redis hangs, and stops when Redis refuses its script.
- `updateCategories` and `createPlaylist` refuse a list that is not one, and `deleteCategory`
  without a uid removes nothing.
- Session tokens count only when signed with HS256, which is what both servers sign with.
- A damaged `.info.json` is logged and passed over.

Signing in:

- An identity provider that does not name its sign-in or token address stops the server from
  starting. On the Node server every sign-in fails.
- A claim whose own name has dots in it can be named in the settings.
- LDAP with StartTLS works with options for TLS, such as the certificate of an authority. On the
  Node server every sign-in then fails.
- Of LDAP's `tlsOptions`, `ca`, `cert`, `key`, `servername` and `rejectUnauthorized` are read. Any
  other is refused at the sign-in, because it could be asking for a stricter check.
- `searchAttributes` is not needed. The directory is only asked for what a sign-in uses.
- A directory has 10 seconds to accept a connection and 30 for each answer, unless
  `connectTimeout` and `timeout` say otherwise. The Node server waits without end.
- `NODE_TLS_REJECT_UNAUTHORIZED` has no effect. Name the authority in `NODE_EXTRA_CA_CERTS`.

Downloading:

- Pausing or cancelling also stops a lookup, and clearing or restarting a download that runs stops
  it. The Node server leaves yt-dlp running. Once files are being added to the library it is too
  late, and both buttons say so.
- The queue acts when something changes, rather than once a second. How far a download is is kept
  in memory, and only written when a step ends, unless the database is PostgreSQL.
- When the last part of a playlist to end fails, the playlist is still made of the others.
- A playlist of which there is one file leads to that file. Node stores the file's name as the id
  of a playlist.
- A download that ends without a file in the library stays failed.
- Crop settings that leave nothing out do not encode the file again, and a file yt-dlp lists twice
  is cropped once.
- An NFO file leaves out what is not known, instead of saying "undefined".
- A limit on downloads at once that is left blank is no limit. The Node server then starts none.
- The task that updates yt-dlp says when it failed.

Subscriptions:

- What a check is doing is kept in memory, and written when it starts and when it ends.
- Stopping the server stops the checks. The Node server leaves their yt-dlp running.
- Changing the name of a subscription, or whether it has a folder of its own, moves its thumbnails'
  paths and its saved chats along. If one file cannot be moved, all of them stay where they were.
- An availability filter written `availability==public` finds the videos that are public. On the
  Node server it finds none.
- A download of an archived video is taken out of the queue when the archive is read in, rather
  than when somebody looks at the subscription.
- The scheduled check passes over the subscriptions of accounts that were deleted.
- A link that is changed has to be a web address, as when subscribing.
- The import from before 4.3 changes nothing unless all of it worked.

Files of the library:

- A zip is sent as it is made. The Node server first writes all of it to `appdata`. Of two files
  with the same name the second gets " (2)", and a file that is listed twice is in it once.
- Cover art that cannot be made leaves the art there was in place.
- The chat of a subscription's recording is kept beside it, and is deleted along with it.
- A clip that is cut short because the server stops leaves nothing behind.
- A file outside its owner's media folder is not clipped, and a clip needs a start.
- TwitchDownloaderCLI may write warnings, and as much as it likes, as long as it succeeds.

Synced playlists:

- Everything a sync knows is in its record. A run keeps no copy of it while it waits, so a download
  that ends meanwhile has nothing to be merged into.
- The videos whose link is known are queued in one go. A playlist of 5,000 is queued in seconds.
- A playlist that was renamed where it is from, and is pasted again, is renamed in the library too.
  On the Node server only a scheduled run does that.
- A track that leaves while its file is being added to the library goes with the next run. The Node
  server leaves its file behind.
- Stopping a sync that is running ends the run without an error.

Discover, search and remote streams:

- A source whose link is not http(s) is not looked up.

Playback, conversion and tasks:

- A crop or clip that is encoded on a graphics card has the same quality settings as a conversion.
  The Node server leaves NVENC at 2 Mbit/s.
- A transcript stays valid when its file is converted. The Node server writes it again.
- Stopping the server ends its ffmpeg, and leaves no unfinished files.
- `rebuild_database` gives an account it makes again a random password, with a warning that it has
  to be set. The Node server's is "password". It makes no account for an empty folder, and says so
  when the `admin` account is missing instead of making one. Subscriptions are restored without
  the state of the check they were backed up in.

Transcription, notifications and updates:

- Saving a transcript keeps the permissions of the metadata file.
- Titles are escaped for Telegram, and links with any ending are taken from it.
- A webhook address with a user name and password works.
- An update is taken from the release's `ytdl-material-v<version>.zip`, which has to hold a program
  for the machine: `ytdl-material/bin/ytdl-material-<os>-<arch>` beside `ytdl-material/public/`.
  The releases of today hold none, so an update to one is refused and changes nothing.

## What it was not tried with

- An ARM machine outside of CI, where the tests run on one
- A library in use for years, and videos larger than small samples, HDR ones included
- Real sites beyond short downloads, a stream, comments, search, Discover and two small
  subscriptions. The rest was done with local pages and stand-ins
- A real graphics card, whose place a stand-in for ffmpeg took
- Real identity providers, Active Directory, AI and Whisper servers, Telegram and the other
  notification services, all of which were stand-ins too
