# Local Install and Build

This guide is for non-Docker installs and source builds.

If you want Docker, use the [Docker section in README.md](./README.md#docker).

## Prerequisites

The release has programs for 64-bit Linux, on x86-64 and ARM64 processors. They run on Debian 12, Ubuntu 22.04 and newer systems. On any other system, use Docker.

Required dependencies:

* ffmpeg
* Python 3

Optional dependencies:

* [Deno](https://deno.com/) (yt-dlp needs a JavaScript runtime for some sites)
* AtomicParsley (for embedding thumbnails, package name `atomicparsley`)
* [Twitch Downloader CLI](https://github.com/lay295/TwitchDownloader) (for downloading Twitch VOD chats)

On Debian and Ubuntu:

```bash
sudo apt-get install -y ffmpeg python3 unzip
```

## Install from release (non-Docker)

1. Download `ytdl-material-<version>.zip` from the [latest release](https://github.com/voc0der/ytdl-material/releases/latest) and unpack it:

    ```bash
    unzip ytdl-material-v*.zip
    cd ytdl-material
    ```

2. Edit `appdata/default.json`.
3. Start the server from this folder:

    ```bash
    YTDL_RESTART_IN_PLACE=true "./bin/ytdl-material-linux-$(uname -m)"
    ```

It serves the web interface on port `17442`, unless you configured another one. With `YTDL_RESTART_IN_PLACE=true`, a restart from the settings starts it again by itself. Leave that out if a service manager such as systemd restarts it.

If you want your instance available outside your network, set up a [reverse proxy](https://voc0der.github.io/ytdl-material/deployment/reverse-proxy/) or port forward the configured port.

### Move an install from 1.4.5 or earlier

The releases since 1.5.0 have a program for your machine in them. To move to one:

1. Stop the server, and make a copy of its folder.
2. Unpack the new release into a new folder.
3. Replace its `appdata`, `audio`, `video`, `subscriptions` and `users` folders with the ones from the old folder.
4. If you set `NODE_EXTRA_CA_CERTS` for it, rename that to `ytdl_ca_cert`.
5. Start the new one as above.

Later releases can be installed from the settings.

## Build from source

Requirements:

* Node.js `>=24 <27` and npm `>=10`, which build the web interface
* A stable [Rust](https://rustup.rs/) toolchain and a C compiler, which build the server

Clone the repo, enter the `ytdl-material` directory, and build both:

```bash
npm ci
npm run build
cargo build --release --manifest-path server/Cargo.toml
```

This writes the web interface to `server/public` and the server to `server/target/release/ytdl-material`. Start it from the `server` folder, which has the default settings:

```bash
cd server
target/release/ytdl-material
```

`npm start` in the repo root starts the Angular dev server (`ng serve`).

### Peer dependency install note

The repo uses Angular 22, but two packages still declare older peer ranges: `ngx-avatars` (Angular 21) and `@angular/build` (Vitest 4, while the tests run on Vitest 5). The repository includes a temporary `.npmrc` with `legacy-peer-deps=true` so the install succeeds anyway.

Keep this file when building locally or in Docker until those peer ranges catch up.
