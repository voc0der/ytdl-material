# Docker Environment Variables

The documentation site has the [current environment reference](https://voc0der.github.io/ytdl-material/reference/environment/) and a [complete table generated from the server's defaults](https://voc0der.github.io/ytdl-material/reference/configuration/).

The default [docker-compose.yml](./docker-compose.yml) now ships with PostgreSQL as the default remote database.

For a fully commented example with PostgreSQL, optional MongoDB support, OIDC, reverse proxy, and other advanced options, see [docker-compose-extended.yml](./docker-compose-extended.yml).

Docker examples here use lowercase environment variable names consistently.

## Common Variables

These apply to many Docker setups regardless of which database or login method you choose:

* Current startup writes recognized environment settings into `appdata/default.json` on every boot. The historical `write_ytdl_config` flag is no longer required.
* `ytdl_uid` / `ytdl_gid`: app user/group IDs used inside the container
* `ytdl_admin_api_key` supplies the optional [server admin key](docs/integrations/api.md#server-admin-key) and takes precedence over a key generated in Settings.
* `ytdl_log_level`: backend log level (`error`, `warn`, `info`, `verbose`, `debug`), default `info`
* `ytdl_umask`: set the process umask before startup (for example `'022'`)
* `ytdl_default_theme`: the theme a browser starts with, `'default'` (light) or `'dark'`. Set `ytdl_allow_theme_change: 'false'` to apply it to everyone and remove the Dark switch
* `ytdl_default_language`: the language of the interface in every browser where nobody has picked one, such as `'de'` or `'pt-BR'`, default `'en'`. Every translation the app has can be used; see [the language codes](docs/reference/environment.md#languages). Anyone can still pick their own in their profile
* `ytdl_default_auto_theater`: set to `'true'` to start the player's Auto theater switch on in every browser that has not set it
* `ytdl_default_library_page_size`: items per library page in every browser that has not picked a size: `'5'`, `'10'` (the default), `'25'`, `'100'`, `'250'` or `'auto'`
* `ytdl_date_format`: how dates are written throughout the app. One of `'mm/dd/yyyy'`, `'dd/mm/yyyy'` or `'yyyy-mm-dd'`. Leave unset (the default) to follow each user's chosen language, which already gives `dd/mm/yyyy` for British English and `mm/dd/yyyy` for American English. Also selectable in Settings under the Extra tab
* `ytdl_allow_burn_links`: set to `'true'` to offer [links that work once](docs/usage/library.md#links-that-work-once) wherever a share link is made
* `ytdl_share_expiry_days`: the most days a shared link can last, including links that are already shared. Default `'0'`, no limit
* `ytdl_enable_ytdlp_impersonation_dependencies`: set to `'true'` to install an up-to-date `curl_cffi` into `appdata`, show the Downloader impersonation option, and enable it for new configs. This is only needed to force impersonation on every download, or to get a newer `curl_cffi` than the image ships; extractors that ask for impersonation themselves already get it out of the box

You can use Docker's `user: "<uid>:<gid>"` directly in your compose file together with `ytdl_uid` and `ytdl_gid` for clearer container isolation and ownership behavior.

Subscription refresh scheduling is managed from the in-app Tasks page. It is not configured with a Docker environment variable.

## Database Variables

If you use the provided default compose files, PostgreSQL is already wired up for you. If you want to stay on the local JSON database, you can skip most of this section.

### Core Variables

* `ytdl_use_local_db`: set to `'false'` to use a remote database instead of the local JSON DB
* `ytdl_remote_db_type`: optional explicit remote DB engine (`postgres` or `mongo`). When omitted, PostgreSQL is preferred when `ytdl_postgresdb_connection_string` is set, otherwise MongoDB is used.

### PostgreSQL

* `ytdl_postgresdb_connection_string`: PostgreSQL connection string (the default compose file points to `postgresql://PlaceholderUser:PlaceholderPassword@ytdl-postgres-db:5432/PlaceholderDB`). For TLS, add libpq's `sslmode`, `sslrootcert`, `sslcert` and `sslkey` parameters, for example `?sslmode=verify-ca&sslrootcert=/certs/ca.crt&sslcert=/certs/client.crt&sslkey=/certs/client.key`

Example:

```yaml
environment:
  ytdl_use_local_db: 'false'
  ytdl_remote_db_type: 'postgres'
  ytdl_postgresdb_connection_string: 'postgresql://PlaceholderUser:PlaceholderPassword@ytdl-postgres-db:5432/PlaceholderDB'
  write_ytdl_config: 'true'
```

### MongoDB

* `ytdl_mongodb_connection_string`: MongoDB connection string for optional MongoDB support

Example:

```yaml
environment:
  ytdl_use_local_db: 'false'
  ytdl_remote_db_type: 'mongo'
  ytdl_mongodb_connection_string: 'mongodb://ytdl-mongo-db:27017'
  write_ytdl_config: 'true'
```

### Database Migration

* `ytdl_db_migrate`: optional one-time DB-to-DB migration mode (`postgres` to move MongoDB to PostgreSQL, `mongo` to move PostgreSQL to MongoDB). Requires both remote connection strings plus `ytdl_use_local_db='false'`.

For local JSON to PostgreSQL, set `ytdl_use_local_db='false'` and provide `ytdl_postgresdb_connection_string`. For local JSON to MongoDB, set `ytdl_use_local_db='false'` and provide `ytdl_mongodb_connection_string`.

On startup, if the configured remote database is empty and the local DB contains records, ytdl-material will copy the local DB into that remote database automatically.

A successful DB-to-DB migration clears the config setting automatically, but you should still remove `ytdl_db_migrate` from your environment so it is not reapplied on the next boot.

## Redis Variables

Redis is optional. It is only used for shared Express rate-limiter state.

* `ytdl_redis_connection_string`: optional Redis connection string (`redis://` or `rediss://`). With `rediss://`, the same `sslrootcert`, `sslcert` and `sslkey` parameters as PostgreSQL name the CA, client certificate and key files

If `ytdl_redis_connection_string` is configured, ytdl-material will attempt to use Redis during startup. If Redis is unreachable or the connection string is invalid, the backend logs a warning, continues with the default in-memory limiter store, and keeps retrying the Redis connection in the background until Redis becomes available.

When using env-managed Docker setups with `write_ytdl_config='true'`, you can clear a previously written Redis connection string by setting `ytdl_redis_connection_string=''` for one startup, then removing the line entirely afterward.

## API Documentation Variable

* `ytdl_enable_documentation_api`: set to `'true'` to serve API documentation at `/docs` after restart

## HTTPS and Reverse Proxy Variables

* `ytdl_ssl_cert_path` and `ytdl_ssl_key_path`: enable HTTPS by pointing to mounted cert/key files
* `ytdl_reverse_proxy_whitelist`: comma-separated CIDR ranges allowed to connect (reverse proxy IPs, not client IPs)
* `ytdl_trust_proxy`: the proxies to take a visitor's address from (for example `true`, `false`, `1`, or a comma-separated list)
* `ytdl_ca_cert`: a PEM file with the certificate of a private authority to trust besides the public ones, for example the one behind your identity provider

## Download and Playlist Variables

* `ytdl_playlist_chunk_size`: playlist batch size for automatic playlist chunking (default `20`, min `1`)
* `ytdl_min_sleep_between_downloads`: minimum seconds to wait before starting the next queued download step (default `0`, disabled)
* `ytdl_warn_on_duplicate`: set to `'true'` to warn on duplicate downloads and reuse existing files in playlists instead of downloading them again (default `'false'`)
* `ytdl_max_playlist_chunks`: cap automatic playlist chunk creation (default `20`, min `1`)

`ytdl_use_extractor_client_fallback` has been removed. It always applied a fixed yt-dlp client list (`--extractor-args youtube:player_client=tv,web`), which no longer works and eventually caused the HTTP 403 download errors it was meant to prevent. yt-dlp now picks its own clients. If you need to pin one, set it yourself in **Settings → Downloader → Global custom args** (args are delimited by `,,`):

```
--extractor-args,,youtube:player_client=default
```

Anything you set there takes precedence and is never overwritten. See [HTTP 403 while downloading](https://voc0der.github.io/ytdl-material/reference/troubleshooting/#http-403-while-downloading) before pinning a client.
* `ytdl_js_runtimes`: pin the JavaScript runtime yt-dlp uses to solve YouTube's JS challenge, passed through as `--js-runtimes` (for example `deno`, the one in the image). Leave empty to let yt-dlp auto-detect an installed runtime, which is the default and is recommended. Pinning a runtime that is not installed causes downloads to fail with `unable to download video data: HTTP Error 403: Forbidden`; run `yt-dlp -v` and check the `JS Challenge Providers` line to see which runtimes are actually available (default empty)
* `ytdl_ytdlp_update_channel`: which yt-dlp release channel to download and auto-update from. One of `'stable'` (default), `'nightly'`, or `'master'`. Also selectable in Settings under the Advanced tab. Only affects the `yt-dlp` downloader. This is separate from the ytdl-material image tag: `voc0der/ytdl-material:latest` still downloads stable yt-dlp unless this is set. An unrecognized value is rejected and the update is skipped, leaving the existing binary in place. Restart the container after changing it.

## Hardware Acceleration (Transcoding)

* `ytdl_transcoding`: hardware acceleration mode used for ffmpeg video processing such as cropping, transcoded playback links and codec conversions. One of `'false'` (default, software only), `'amf'` (AMD AMF), `'nvenc'` (Nvidia NVENC), `'qsv'` (Intel Quicksync), or `'vaapi'` (Video Acceleration API). Also configurable in Settings under the Downloader tab.
* `ytdl_preferred_codec`: the video codec the library should be in. One of `'h264'`, `'hevc'`, `'av1'` or `'vp9'`; empty (default) for no preference. New downloads prefer it when the source offers it, and the Codec discovery task converts the rest of the library to it, replacing the files. Also configurable in Settings under the Downloader tab.

On startup the backend runs two non-blocking flight tests:

1. **Encode** — encodes a tiny generated clip with the configured hardware encoder. If this fails (missing GPU passthrough, missing drivers, unsupported hardware), video processing falls back entirely to software and a warning with the ffmpeg error is shown in the Settings Downloader tab.
2. **Decode** — encodes a small real clip in software, then decodes it back through the hardware pipeline (`-hwaccel`). Decoding is a separate GPU capability from encoding, so it is never assumed. If this fails, encoding still uses the GPU and only decoding falls back to the CPU.

Decoding is usually the expensive half for 4K or AV1 sources, so enabling it is where most of the speedup comes from. AMF is encode-only and does not attempt hardware decoding.

At runtime, a crop degrades one step at a time: hardware decode + hardware encode, then software decode + hardware encode, then fully software. A GPU too old to decode a given codec is therefore no slower than before.

To confirm what is actually being used:

```bash
docker logs <container> 2>&1 | grep -E 'flight test|Cropping|software encoding'
```

Each crop logs the encoder and whether decoding is on the GPU. At `debug` log level the resolved ffmpeg command line is logged too, which is the definitive record of which encoder ran.

Notes:

* For `'vaapi'` and `'qsv'`, the entrypoint installs `libva-drm2` and the userspace GPU drivers on first start (requires the container to start as root, the default, and network access). These packages are not installed when hardware transcoding is disabled. NVENC and AMF runtimes are provided by the host instead.
* After selecting VAAPI or QSV in the UI for the first time, restart the container once so the root entrypoint can install the required userspace packages before the next flight test.
* Hardware encoding is applied to video files in h264-compatible containers (mp4, mkv, mov, ts). Other formats keep using software encoding.

### VAAPI / QSV (Intel and AMD GPUs)

Pass the render device(s) into the container and add the `render`/`video` group IDs (find yours with `cat /etc/group | grep -E 'render|video' | cut -d: -f3`):

```yaml
environment:
  ytdl_transcoding: 'vaapi' # or 'qsv' on Intel
group_add:
  - 44
  - 106
devices:
  - /dev/dri/renderD128:/dev/dri/renderD128
  - /dev/dri/card0:/dev/dri/card0
```

### NVENC (Nvidia GPUs)

Requires the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html) on the host:

```yaml
environment:
  ytdl_transcoding: 'nvenc'
  NVIDIA_DRIVER_CAPABILITIES: 'compute,video,utility'
deploy:
  resources:
    reservations:
      devices:
        - driver: nvidia
          count: all
          capabilities: [gpu]
```

### AMF (AMD GPUs)

AMF on Linux requires the AMD proprietary Vulkan/AMF runtime (`libamfrt64.so.1` from amdgpu-pro) to be available inside the container in addition to `/dev/dri` passthrough. Most AMD users on Linux should prefer `'vaapi'` instead.

## OIDC

Only use this section if you want users to sign in through an external identity provider such as Authelia, Authentik, Keycloak, or another SSO provider. If you are happy with ytdl-material's built-in login, you do not need any OIDC settings.

### Required Variables

* `ytdl_multi_user_mode`: set to `'true'`
* `ytdl_oidc_enabled`: set to `'true'`
* `ytdl_oidc_issuer_url`: issuer URL for your provider
* `ytdl_oidc_client_id`: OIDC client ID
* `ytdl_oidc_client_secret`: OIDC client secret
* `ytdl_oidc_redirect_uri`: callback URL (must end with `/api/auth/oidc/callback`)

When `ytdl_oidc_enabled` is `'true'`, `ytdl_multi_user_mode` must also be `'true'` or backend startup will fail.

### Optional Variables

* `ytdl_oidc_scope`: scopes to request from the provider (default `openid profile email`)
* `ytdl_oidc_allowed_groups`: comma-separated allow-list
* `ytdl_oidc_group_claim`: claim containing group membership (default `groups`)
* `ytdl_oidc_admin_claim`: claim used to detect admin users (default `groups`)
* `ytdl_oidc_admin_value`: value inside the admin claim that grants admin access (default `admin`)
* `ytdl_oidc_auto_register`: set to `'false'` to require users to already exist locally before OIDC login (default `'true'`)
* `ytdl_oidc_username_claim`: claim used for the local username/uid (default `preferred_username`)
* `ytdl_oidc_display_name_claim`: claim used for the local display name (default `preferred_username`)
* `ytdl_oidc_migrate_videos`: optional one-time startup migration target (uid or username) for unassigned media ownership

### Example: ytdl-material Env Block for Authelia

This is a realistic example of the ytdl-material side when Authelia is your identity provider:

```yaml
environment:
  ytdl_multi_user_mode: 'true'
  ytdl_oidc_enabled: 'true'
  ytdl_oidc_issuer_url: 'https://auth.mydomain.com'
  ytdl_oidc_client_id: 'r7k2p9v4m8q1x6t3n5w2z0fjchangeme'
  ytdl_oidc_client_secret: 'replace-with-the-plain-client-secret'
  ytdl_oidc_redirect_uri: 'https://ytdl.mydomain.com/api/auth/oidc/callback'
  ytdl_oidc_scope: 'openid profile email groups'
  ytdl_oidc_allowed_groups: 'media,admins'
  ytdl_oidc_group_claim: 'groups'
  ytdl_oidc_admin_claim: 'groups'
  ytdl_oidc_admin_value: 'admin'
  ytdl_oidc_username_claim: 'preferred_username'
  ytdl_oidc_display_name_claim: 'preferred_username'
```

### Matching Authelia `configuration.yml` Client Example

ytdl-material already uses authorization code flow with PKCE S256 and `client_secret_post`, so the following Authelia client definition lines up with the env block above:

```yaml
identity_providers:
  oidc:
    clients:
      - client_id: 'r7k2p9v4m8q1x6t3n5w2z0fjchangeme'
        client_name: 'ytdl-material'
        client_secret: '$pbkdf2-sha512$310000$J8m2Qx7nP4vK9sT1cW6yRg$A5mL9xQv2fT8pJ4nR7wK1zYc6uB3dE0hN5sV2qX8tM4yP7rL1kC9wF6gH3jD8uS2'
        public: false
        authorization_policy: two_factor
        require_pkce: true
        pkce_challenge_method: S256
        consent_mode: implicit
        pre_configured_consent_duration: 1M
        redirect_uris:
          - 'https://ytdl.mydomain.com/api/auth/oidc/callback'
        scopes:
          - openid
          - profile
          - email
          - groups
        response_types:
          - code
        grant_types:
          - authorization_code
        access_token_signed_response_alg: none
        userinfo_signed_response_alg: none
        token_endpoint_auth_method: client_secret_post
```

If your Authelia client stores a hashed secret in `configuration.yml`, set `ytdl_oidc_client_secret` in ytdl-material to the original plain client secret value for that client, not the stored hash.
