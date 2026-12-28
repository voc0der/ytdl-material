# Architecture

ytdl-material consists of an Angular browser app, a server written in Rust, a database layer, and external media tools. The server serves the production frontend as well as its API.

## Request and download flow

1. The browser sends an API request through `PostsService`.
2. Authentication establishes the caller, and route guards enforce permissions and ownership.
3. The downloader queues work and starts the selected media tool.
4. Media and metadata are saved to the configured filesystem paths.
5. Library and archive records are written through the database layer.
6. The frontend refreshes progress, while notification integrations report enabled events.

## Source map

| Location | Responsibility |
| --- | --- |
| `src/app/posts.services.ts` | Frontend API calls and shared application state |
| `src/app/app.routes.ts` | Frontend routes |
| `src/app/components/` | Shared controls, library, downloads, tasks, and settings panels |
| `src/app/player/` | Playback, queue, chapters, subtitles, and editing controls |
| `server/src/main.rs`, `server/src/app.rs` | Startup, shutdown, and the state every part of the server shares |
| `server/src/routes/` | API routes, each with the guard that decides who may use it |
| `server/src/http/` | HTTP server and client, static files, rate limits, trusted proxies |
| `server/src/auth/` | Password, LDAP, OIDC, and header sign-in; sessions, tokens, and guards |
| `server/src/config.rs`, `server/data/` | Settings, their defaults, and the setting registry |
| `server/src/downloads/` | Download queue, argument construction, metadata registration |
| `server/src/subscriptions/` | Checks, missing-item collection, queueing |
| `server/src/library/` | Library operations, playlists, imports, media editing, archive |
| `server/src/media/` | ffmpeg and encoder settings, metadata, paths |
| `server/src/tasks.rs`, `server/src/schedule.rs` | Task execution, confirmation, recurring and one-time schedules |
| `server/src/db/` | Local, PostgreSQL, and MongoDB storage |
| `server/src/redis.rs` | Optional shared storage for the rate limits |
| `server/src/notifications/` | Event delivery and webhook templates |
| `server/entrypoint.sh`, `Dockerfile` | Container dependencies, permissions, and startup |

## State boundaries

The database holds records about files, downloads, users, playlists, subscriptions, tasks, categories, archives, and tokens. Media bytes and sidecars remain on disk. Backups and migrations must account for both.

General API tokens and RSS tokens identify an account; they are not additional roles. The same route guards apply to browser and script access. Share links are restricted to selected media endpoints. Single-user mode intentionally bypasses account-based authorization.

Schedules are saved with task records. Redis is only used for HTTP rate limiting. It does not coordinate subscription workers or provide a distributed download queue, so enabling Redis does not establish support for multiple independent app replicas sharing one library.

## Release and deployment

The build workflow compiles and packages the app. Docker workflows publish multi-architecture images; the release version is in `package.json`, `server/Cargo.toml` and `server/data/constants.json`. Consult [existing workflows](https://github.com/voc0der/ytdl-material/tree/main/.github/workflows) before changing release behavior.

The documentation is a separate static build. It deploys through its own GitHub Pages workflow and does not load the application database or configuration.
