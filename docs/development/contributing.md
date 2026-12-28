# Local setup and contributing

The frontend uses Angular, and the server is written in Rust. Node.js builds and tests the frontend: the supported range is **`>=24 <27`**, with npm **10 or later**. Node 26 is the baseline for these instructions.

## Build from source

Install Node, Python 3, ffmpeg and a C compiler using your platform's package manager, and a stable [Rust](https://rustup.rs/) toolchain, then:

```bash
git clone https://github.com/voc0der/ytdl-material.git
cd ytdl-material
npm ci
npm run build
cargo build --release --manifest-path server/Cargo.toml
```

The production build writes the frontend to `server/public`. Retain the repository's `.npmrc`: it temporarily permits dependencies with older declared peer ranges.

To run the built app directly:

```bash
cd server
target/release/ytdl-material
```

Run from the server directory because configuration and media paths are relative to it. The server serves the built frontend on port 17442 by default.

Optional tools include AtomicParsley for thumbnail embedding and TwitchDownloaderCLI for recording chat. The Docker image includes its own dependency preparation; a source install must supply the tools needed by the features you use.

## Frontend development

Run `npm start` at the repository root for the Angular development server. In another terminal, run:

```bash
cd server
YTDL_MODE=debug cargo run
```

Debug mode uses `src/assets/default.json` and the local frontend URL. The server creates missing configuration defaults. Rebuild with `npm run build` whenever you want the production frontend it serves to reflect your changes.

## Verify a change

Run checks appropriate to the affected code:

```bash
npm run lint
npm run test:headless
npm run build
cargo test --manifest-path server/Cargo.toml
cargo clippy --manifest-path server/Cargo.toml --all-targets -- -D warnings
```

Frontend tests use Vitest. The server's tests start it in a temporary folder, so they do not touch the running app's saved configuration. Some of them need external services; review the repository's [development guide](https://github.com/voc0der/ytdl-material/blob/main/DEVELOPMENT.md) and [contributor guide](https://github.com/voc0der/ytdl-material/blob/main/CONTRIBUTING.md) for their setup and coverage workflow.

Useful focused tools include:

| Tool | Purpose |
| --- | --- |
| `node dev/deps/check-declared.mjs` | Finds imports missing from dependency declarations |
| `node dev/deps/check-cycles.mjs` | Finds runtime frontend import cycles |
| `node dev/i18n/catalog.mjs` | Exports untranslated strings and imports validated translations |
| `dev/ldap/ldap-server.sh start` | Starts the local LDAP test directory |
| `docker-utils/container-repro.sh` | Reproduces downloader behavior inside the published container |
| `dev/screenshots/*.sh` | Stages local UI scenarios and captures screenshots |

## API models and translations

Update `Public API v1.yaml` when changing the documented API, then run `npm run generate` to regenerate TypeScript models under `src/api-types`. Commit both. The folder is replaced whole on every run, so a field the frontend needs has to be in the API file: anything added to the models by hand is lost. Keep authentication and ownership behavior consistent with the route guards.

For UI translation work, preserve Angular i18n markers and `$localize` messages. `npm run i18n-source` extracts the English XLIFF source under `src/assets/i18n` and merges new and removed strings into every language catalog; the build's preprocessing creates the runtime JSON files. Do not treat generated JSON translations as the primary source. The [development guide](https://github.com/voc0der/ytdl-material/blob/main/DEVELOPMENT.md#translating-the-interface) covers filling the catalogs.

Documentation development has its own [small build workflow](documentation.md) and does not require installing Angular or starting the app.
