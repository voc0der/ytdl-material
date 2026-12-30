# The server

Everything of ytdl-material but the web interface, in Rust: accounts and every way to sign in, the
library, streaming and playback copies, sharing, downloads, subscriptions, synced playlists,
Discover, search and remote streams, transcription and AI, notifications and Telegram, every task,
the updater, the local database, PostgreSQL and MongoDB with the move between them, and Redis for
the rate limits. yt-dlp, ffmpeg, Deno and TwitchDownloaderCLI are programs of their own.

## Building and running

It needs a stable Rust toolchain, a C compiler, and `ffmpeg` on the path. Build the frontend first
(see [DEVELOPMENT.md](../DEVELOPMENT.md)), then:

```bash
cd server
cargo run --release
```

Relative paths in the config start at the folder it is run from. The settings are the ones in
`appdata/default.json` and the
[`ytdl_*` variables](https://voc0der.github.io/ytdl-material/reference/environment/). Three more
variables are for whatever starts it:

| Variable | Meaning |
| --- | --- |
| `YTDL_APP_DIR` | The folder with `public/`, when it is not the one it is run from |
| `YTDL_PORT_FILE` | A file to write the port to, for tests that ask for port 0 |
| `YTDL_RESTART_IN_PLACE` | `true` to have a restart from the settings start the server again in the same process. Without it the server ends with code 1, for a process manager to start again |

### The Docker image

The [Dockerfile](../Dockerfile) builds the image:

```bash
docker buildx build --load -t ytdl-material:local .
docker run -p 17442:17442 -v ./appdata-copy:/app/appdata ytdl-material:local
```

It is built for amd64 and arm64. The server is compiled on the machine that builds the image in
both cases, not on an emulated one. Every pull request builds the image, and one labelled
`pr-release` publishes it as `pr-<number>`.

### The release ZIP

The ZIP of a release has the same program for both kinds of machine, as
`bin/ytdl-material-linux-x86_64` and `bin/ytdl-material-linux-aarch64`. They come from the
Dockerfile's `program` target. [install-and-build.md](../install-and-build.md) says how to run one.

## Testing

```bash
cd server
cargo test
cargo clippy --all-targets -- -D warnings
cargo fmt --check
```

The [Rust server workflow](../.github/workflows/server.yml) runs these on amd64 and arm64, for
every pull request that changes this folder.

| Where | What |
| --- | --- |
| `src/` | Tests of one module, beside what they test |
| `src/properties/` | What has to hold for whatever a request or a stored record says, on generated inputs ([more](../CONTRIBUTING.md#fuzz-tests)) |
| `tests/app/` | The running server: each test starts it in a folder of its own and sends it requests |
| `tests/image.rs` | The image's `entrypoint.sh` and the Dockerfile |

Tests stay off the network: the server they start is given a proxy that is not there, so it finds
no newer yt-dlp. Requests the server makes follow `HTTPS_PROXY` and `NO_PROXY`.

Three things are only tested where there is something to test them with:

- **PostgreSQL and MongoDB**, on the databases in `YTDL_TEST_DATABASES`. Each has to be empty, and is
  emptied again:

  ```bash
  YTDL_TEST_DATABASES="mongodb://127.0.0.1:27017/ytdl postgres://user:password@127.0.0.1/ytdl" cargo test
  ```

- **LDAP**, once [dev/ldap/ldap-server.sh](../DEVELOPMENT.md#a-local-ldap-server) has started one.
- **Archives over 4 GiB**, with
  [a folder that has room](../DEVELOPMENT.md#zips-over-4-gib).

The files in `data/` are built into the program: settings and their defaults, database tables, and
lists such as the languages of the interface. After changing a setting there, run
`node dev/docs/config-reference.mjs` to update its documentation.

## Where it differs from 1.4.5 and earlier

The API, the config file and the databases are the same. These things are different.

- It stops when PostgreSQL or MongoDB cannot be reached, or when the local database file is
  damaged. 1.4.5 went on with the local database, or an empty one.
- An id sent as an object, such as `{"$ne": null}`, matches nothing. In 1.4.5 the local database and
  MongoDB read some of these as a query.
- With MongoDB, answers leave out its internal `_id`. Files that are equal in what they are sorted
  by keep their order, so that no page repeats or skips any.
- MongoDB messages are only compressed with zlib. Other compressors in the connection string are
  passed over. The certificate of a private authority is named with `tlsCAFile` there, as its driver
  does not read `ytdl_ca_cert`.
- Redis has a second to answer. After that, requests are counted in memory until it is back. 1.4.5
  waited without end when Redis hung, and stopped when Redis refused its script.
- `updateCategories` and `createPlaylist` refuse a list that is not one, and `deleteCategory`
  without a uid removes nothing.
- Session tokens count only when signed with HS256, which is what the server signs with.
- A damaged `.info.json` is logged and passed over.

Signing in:

- An identity provider that does not name its sign-in or token address stops the server from
  starting. In 1.4.5 every sign-in failed.
- A claim whose own name has dots in it can be named in the settings.
- LDAP with StartTLS works with options for TLS, such as the certificate of an authority. In 1.4.5
  every sign-in then failed.
- Of LDAP's `tlsOptions`, `ca`, `cert`, `key`, `servername` and `rejectUnauthorized` are read. Any
  other is refused at the sign-in, because it could be asking for a stricter check.
- `searchAttributes` is not needed. The directory is only asked for what a sign-in uses.
- A directory has 10 seconds to accept a connection and 30 for each answer, unless
  `connectTimeout` and `timeout` say otherwise. 1.4.5 waited without end.
- No variable turns certificate checks off. The file with the certificate of a private authority is
  named in `ytdl_ca_cert`. The image does not start with the variables that did these things before
  1.5.0, and says what to change. That check goes away in 1.6.0.

Downloading:

- Pausing or cancelling also stops a lookup, and clearing or restarting a download that runs stops
  it. 1.4.5 left yt-dlp running. Once files are being added to the library it is too late, and both
  buttons say so.
- The queue acts when something changes, rather than once a second. How far a download is is kept
  in memory, and only written when a step ends, unless the database is PostgreSQL.
- When the last part of a playlist to end fails, the playlist is still made of the others.
- A playlist of which there is one file leads to that file. 1.4.5 stored the file's name as the id
  of a playlist.
- A download that ends without a file in the library stays failed.
- Crop settings that leave nothing out do not encode the file again, and a file yt-dlp lists twice
  is cropped once.
- An NFO file leaves out what is not known, instead of saying "undefined".
- A limit on downloads at once that is left blank is no limit. 1.4.5 then started none.
- The task that updates yt-dlp says when it failed.

Subscriptions:

- What a check is doing is kept in memory, and written when it starts and when it ends.
- Stopping the server stops the checks. 1.4.5 left their yt-dlp running.
- Changing the name of a subscription, or whether it has a folder of its own, moves its thumbnails'
  paths and its saved chats along. If one file cannot be moved, all of them stay where they were.
- An availability filter written `availability==public` finds the videos that are public. In
  1.4.5 it found none.
- A download of an archived video is taken out of the queue when the archive is read in, rather
  than when somebody looks at the subscription.
- The scheduled check passes over the subscriptions of accounts that were deleted.
- A link that is changed has to be a web address, as when subscribing.
- The import from before 4.3 changes nothing unless all of it worked.

Files of the library:

- A zip is sent as it is made. 1.4.5 first wrote all of it to `appdata`. Of two files with the same
  name the second gets " (2)", and a file that is listed twice is in it once.
- Cover art that cannot be made leaves the art there was in place.
- The chat of a subscription's recording is kept beside it, and is deleted along with it.
- A clip that is cut short because the server stops leaves nothing behind.
- A file outside its owner's media folder is not clipped, and a clip needs a start.
- Deleting orphans keeps every file that is in the database. With accounts on, 1.4.5 deleted
  those in the shared folders that were of another account, or of none.
- Deleting an account deletes its media when the users folder is a relative path, such as the
  default `users/`. 1.4.5 left the files on disk. With a full path they still stay, and the log says
  where.
- TwitchDownloaderCLI may write warnings, and as much as it likes, as long as it succeeds.

Synced playlists:

- Everything a sync knows is in its record. A run keeps no copy of it while it waits, so a download
  that ends meanwhile has nothing to be merged into.
- The videos whose link is known are queued in one go. A playlist of 5,000 is queued in seconds.
- A playlist that was renamed where it is from, and is pasted again, is renamed in the library too.
  In 1.4.5 only a scheduled run did that.
- A track that leaves while its file is being added to the library goes with the next run. 1.4.5
  left its file behind.
- Stopping a sync that is running ends the run without an error.

Discover, search and remote streams:

- A source whose link is not http(s) is not looked up.

Playback, conversion and tasks:

- A crop or clip that is encoded on a graphics card has the same quality settings as a conversion.
  1.4.5 left NVENC at 2 Mbit/s.
- A transcript stays valid when its file is converted. 1.4.5 wrote it again.
- Stopping the server ends its ffmpeg, and leaves no unfinished files.
- `rebuild_database` gives an account it makes again a random password, with a warning that it has
  to be set. In 1.4.5 it was "password". It makes no account for an empty folder, and says so
  when the `admin` account is missing instead of making one. Subscriptions are restored without
  the state of the check they were backed up in.

Transcription, notifications and updates:

- Saving a transcript keeps the permissions of the metadata file.
- Titles are escaped for Telegram, and links with any ending are taken from it.
- A webhook address with a user name and password works.
- An update is taken from the release's `ytdl-material-v<version>.zip`, which has to hold a program
  for the machine: `ytdl-material/bin/ytdl-material-<os>-<arch>` beside `ytdl-material/public/`.
  Releases before 1.5.0 hold none, so an update to one is refused and changes nothing.
