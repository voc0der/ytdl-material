# Features

## Download and automate

- Save video or audio from links supported by yt-dlp.
- Select quality, audio language, and available subtitles before downloading.
- Stream a link or a search result in place without downloading it, then download it from the player if you want to keep it.
- Process playlists in batches and control concurrency, bandwidth, and spacing between queued downloads.
- Use cookies, custom arguments, and optional browser impersonation when a source requires them.
- Subscribe to channels and playlists with a quality limit, date range, custom output, and optional automatic playlist.
- Check subscriptions manually or on a schedule, and pause subscriptions without removing their files.
- [Sync a public Spotify playlist](usage/downloads.md#sync-a-spotify-playlist) into a library playlist, as songs from YouTube Music or music videos from YouTube, kept in step every day.
- [Sync a YouTube playlist](usage/downloads.md#sync-a-youtube-playlist) into a library playlist, as audio or video, kept in step every day; a video made private or deleted keeps its file.

[Start downloading](usage/downloads.md) · [Set up subscriptions](usage/subscriptions.md)

## Browse, play, and organize

- Search and filter your library by media type, favorites, categories, and subscriptions.
- Turn on [Discover](usage/discover.md) to browse popular, recommended and searched YouTube videos and channels beside your library, stream any of them, and download them with one press.
- Turn on [Live](usage/discover.md#live) to browse YouTube's most watched live streams and play them in place.
- Sort by upload date or when an item entered the library.
- Mark files to [watch later](usage/library.md#watch-later) and find them on a page of their own.
- Build playlists and continue playback through the player's Autoplay queue.
- Use available chapters and subtitles, theater mode, and video blackout for listening.
- Turn on [Trickplay](usage/player.md#previews-over-the-progress-bar) to see a picture of the video at the time you point at on the progress bar.
- Save each video's [top comments](usage/player.md#comments) and read them under the player.
- Cast from the player to a Chromecast or AirPlay device, with an H.264 copy made for devices that cannot play AV1.
- Save a selected time range from a library item as a new snip, or crop a new download before it enters the library.
- Share individual files or playlists with a link, or let the other accounts on a server browse your whole library, read only.
- Apply rule-based categories and custom filenames, and manage download history through the Archive.

[Library](usage/library.md) · [Discover](usage/discover.md) · [Player](usage/player.md) · [Categories](usage/categories.md)

## Run it your way

| Area | Available choices |
| --- | --- |
| Installation | Docker on amd64/arm64, or a local source build |
| Database | PostgreSQL, MongoDB, or local JSON |
| Accounts | Single-user mode, internal accounts, LDAP, or OpenID Connect |
| Processing | Software ffmpeg, VAAPI, QSV, NVENC, or AMF when supported by the host |
| Automation | Scheduled tasks, per-user API tokens, RSS feeds, [startup and download hooks](deployment/hooks.md) |
| Notifications | In-app alerts, custom webhooks, Discord, Slack, Telegram, Gotify, ntfy |
| Browser integration | Chromium package, Firefox package, bookmarklet |

Feature availability also depends on the administrator's settings, your account permissions, and what the source provides. Selecting subtitles or a quality level cannot create tracks or formats that are absent upstream.
