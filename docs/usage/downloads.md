# Downloads

## Save a link

Paste a media URL on **Home**, choose video or audio, set the quality, and select **Download**. When available, choose an audio language and subtitles. These choices depend on the formats and tracks offered by the source.

Open the Download button menu for advanced options. They are available to accounts with the `advanced_download` permission; the old server-wide advanced-download toggle has been removed.

The app can also search upstream when the administrator has enabled the search integration and configured its API key. A direct URL does not need that search key.

## Stream without downloading

To watch something without keeping it, play it in place instead of downloading it:

- With a link in the box, open the **⋯** menu once its quality choices appear and select **Stream**. Pick a quality first to stream at that height; **Best** streams at up to 1080p. With **Only Audio** on, only the audio plays.
- In search results, select **Play here** (the play button) beside a result.

The player opens over the page, so search results and anything else on it are still there when you close it. Select **Download** in the player to queue the same link at the default settings; it keeps playing, and the button shows when the download has been queued. **Original page** opens the link at its source. [Theater mode and Auto theater](player.md#playback-controls) work here as they do for your own videos: theater mode fills the window with the stream, and **Escape** goes back to the page's player before it closes it.

The server fetches the media from the source as you watch, so it plays from anywhere the server can reach, and nothing is written to disk. One file the browser can play, such as YouTube's 360p, seeks like a file in your library. Anything else (separate video and audio, which is how YouTube serves every higher quality, or a live stream) is copied into an MP4 by ffmpeg as it plays. Seeking into a part that has not arrived yet starts that copy again from the new position, so it takes a moment; the picture can start up to a few seconds early. Safari needs byte ranges for video, which such a stream cannot provide, so in Safari pick 360p or lower, or download it.

A YouTube video that has ads before it takes a few seconds longer to start. YouTube sends nothing until the ads would have finished, or could have been skipped, so the player waits that long, as a download does. If YouTube asks for a wait of over a minute, the stream is refused: download the video instead.

A stream lasts four hours, about as long as YouTube's media links do. Open it again after that. API clients start one with `POST /api/createStream` and play it from `GET /api/streamRemote/{id}`.

## Paste a list of links

Paste more than one link and the box shows the first with a count of the rest, such as **+499**. A list downloads as it stands: every link at the default settings, as audio when **Only Audio** is on, and nothing is looked up before it is queued, so there are no quality, language or advanced choices. Select **Download** to queue the whole list, or the **×** to clear it. Pasting into the box again adds to the list.

Duplicates are skipped without asking: a link the list repeats, one already waiting in the queue, and one already in your library. The same video linked two different ways counts once. A duplicate that only shows once a link is looked up is skipped at that point, whether or not **Warn on duplicate** is on. Pasting the same list again, or after an attempt that failed, queues only what is missing.

The links can be one per line or copied out of other text: anything starting with `http://`, `https://` or `www.` counts, as does a watch link written without either. A link pasted with a line of something else, such as its title, is a list of one. API clients can queue a list with `POST /api/downloadFiles`.

## Sync a Spotify playlist

Paste a link to a public Spotify playlist, such as `https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M`, and select **Download**. yt-dlp cannot download from Spotify, so instead of queuing the link, a dialog shows the playlist and asks whether to sync its tracks as **Audio** or **Video**:

- **Audio** looks each track up as a song on YouTube Music, searching for its first artist and its title, and takes the first song found. The MP3 is tagged with the title and artists Spotify gives.
- **Video** searches YouTube for "Artist - Title" and takes the first result, which is usually the music video. A result whose length could not be the song's, under half of it or over twice it plus a minute, such as an hour-long loop, is passed over.

Each track is then queued as an ordinary download, so it shows under **Downloads** and follows the queue's limits. A video your library already has is used rather than downloaded again. As tracks arrive, a library playlist named after the Spotify playlist fills up in Spotify's order.

Some results cannot be downloaded at all, such as a song that is not available in the server's country, even though they open in a browser elsewhere. When a track's video fails for that reason, the sync takes the next result for the track instead, in the same run, and never picks that video for the track again. If no result can be downloaded, the track counts as not found.

The sync gets a task of its own, **Spotify: *playlist name***, on the [Tasks](tasks.md#spotify-playlists) page, which runs it again every day. Each run:

- downloads the tracks that joined the playlist, and any track whose file has gone from the library;
- deletes the file of each track that left the playlist, if the sync downloaded it. A file the library had before, or one that another synced playlist or any other library playlist holds, is only taken out of this playlist;
- leaves everything as it was when Spotify cannot be read, and the task shows why.

Spotify shows only the first 100 tracks of a playlist without an account, so a longer playlist syncs its first 100, and its runs remove nothing: a track that seems gone may only have moved past the 100th place. The dialog warns about this, and so does the task after each run. A run that finds no tracks at all removes nothing either. A private playlist cannot be read.

With **Exclude Spotify playlists** on in the [Retrieve comments task](tasks.md#retrieve-comments), comments are not retrieved for a sync's tracks, and a sync of audio [plays as music](player.md#music-playlists).

Pasting a playlist you sync already starts a run straight away, and choosing the other type switches the sync to it, as **Download as** in the task's options does. Switching downloads every track again as the new type; files already downloaded stay in the library. **Stop syncing** on the task ends the sync and keeps its tracks and playlist.

In multi-user mode each account syncs into its own library, and anyone who may download may sync. The Tasks page shows whose library each sync fills. API clients read a playlist with `POST /api/getSpotifyPlaylist`, start a sync with `POST /api/syncSpotifyPlaylist` and an `audio` or `video` type, and stop one with `POST /api/removeSpotifySync`. `POST /api/downloadFile` turns a Spotify playlist down with a 400 that says so.


## Sync a YouTube playlist

Select **Download** with a link to a YouTube or YouTube Music playlist in the box, such as `https://www.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI`, and a dialog shows the playlist and asks whether to sync its videos as **Audio** or **Video**. A link to a video in a playlist, such as `watch?v=…&list=…`, downloads that video; **Download Playlist** in the **⋯** menu syncs its playlist instead.

Each video is queued as an ordinary download, so it shows under **Downloads** and follows the queue's limits. A video your library already has is used rather than downloaded again. As videos arrive, a library playlist named after the YouTube playlist fills up in its order.

The sync gets a task of its own, **YouTube: *playlist name***, on the [Tasks](tasks.md#youtube-playlists) page, which runs it again every day. Each run:

- downloads the videos that joined the playlist, and any video whose file has gone from the library;
- deletes the file of each video that left the playlist, if the sync downloaded it. A file the library had before, or one that another synced playlist or any other library playlist holds, is only taken out of this playlist;
- keeps a video that was made private or deleted. YouTube still lists it, as *[Private video]* or *[Deleted video]*, so it has not left the playlist: its file stays, and nothing is downloaded for it;
- leaves everything as it was when the playlist cannot be read, and the task shows why.

A run removes nothing when YouTube lists fewer videos than the playlist says it has, or does not say how many it has. The dialog says so before you sync, and so does the task after each run.

A Mix, whose link has a `list=` starting with `RD`, is made for whoever opens it and changes every time, so it cannot be synced: it is downloaded once, as before. YouTube Music's own playlists, which start with `RDCLAK`, can be synced. **Watch later** and **Liked videos** can be read only with a [cookies file](#cookies-and-browser-impersonation) for the account they belong to, and a sync of one shows that account's list to whoever made the sync.

A [subscription](subscriptions.md) to a playlist is the other way to follow one: it downloads new videos into the subscription's own folder, and never deletes any. A sync fills a library playlist instead, and follows the videos that leave.

Pasting a playlist you sync already starts a run straight away, and choosing the other type switches the sync to it, as **Download as** in the task's options does. Switching downloads every video again as the new type; files already downloaded stay in the library. **Stop syncing** on the task ends the sync and keeps its videos and playlist.

A sync is of a YouTube Music playlist when its link was to `music.youtube.com`, or when the playlist is one only YouTube Music makes, an album or one of its own playlists, whose `list=` starts with `OLAK5uy_` or `RDCLAK`. Pasting the playlist again decides that afresh from the new link. With **Exclude YouTube Music playlists** on in the [Retrieve comments task](tasks.md#retrieve-comments), comments are not retrieved for a YouTube Music sync's videos, and a sync of audio [plays as music](player.md#music-playlists). Other synced YouTube playlists keep their comments.

In multi-user mode each account syncs into its own library, and anyone who may download may sync. API clients read a playlist with `POST /api/getYouTubePlaylist`, start a sync with `POST /api/syncYouTubePlaylist` and an `audio` or `video` type, and stop one with `POST /api/removeYouTubeSync`. `POST /api/downloadFile` still downloads a playlist once, without a sync.

## Follow progress

While anything downloads, a ring in the toolbar fills with how far your downloads have got together, with the percentage in the middle. It is the average of every download under way, so 50% and 60% show as 55%, and a small count beside the ring says how many there are. A download still getting its info counts as 0%, and the ring spins until one of them has a percentage. Nothing opens by itself: select the ring to see each download's progress, pause or cancel it, or open the **Downloads** page.

Once everything has finished, the ring turns into a green check for a moment and goes. A failed download turns it red with an exclamation mark, or adds a red dot while others carry on, and it stays that way until you open it: the failure is listed there with its error and a **Restart** button. A download you cancel counts as neither.

The **Downloads** page shows queued, running, completed, and failed work. Inspect a failed download's error before retrying it.

Some failures pass on their own, so the download is not failed for them. When yt-dlp's JavaScript runtime, such as Deno, is killed while solving the site's challenges (`Error running deno process (returncode: -9)`), the download shows **Waiting to retry** with that message. It goes back to the step it had reached after 1 minute, then 5, then 15. Only when all three tries fail does it fail, and only then is its failure reported. Cancellation stops the associated downloader processes; removing an entry from history is separate from managing the saved media in your library.

Playlist URLs may create several batches. The defaults are **20 items per chunk** and a maximum of **20 automatically created chunks**. That cap can leave a large playlist only partially queued; increase `ytdl_max_playlist_chunks` when you intentionally want more, or use a subscription for recurring collection. When the batches have finished, their files make one library playlist. A batch that failed and is started again with **Restart** or **Retry failed** adds its files to that playlist, in their place, when it finishes; if the playlist has been reordered since, they go at the end.

## Control load

In **Settings → Downloader**, adjust:

| Setting | Effect |
| --- | --- |
| Max concurrent downloads | Limits simultaneous downloads; default 5 |
| Minimum sleep between downloads | Adds seconds before the next queued step; default 0 |
| Download rate limit | Passes a bandwidth limit to the downloader |
| Playlist chunk size | Controls automatic playlist batch size |
| Include metadata / thumbnail | Saves information and artwork alongside the media |

If the source reports HTTP 429, reduce concurrency and check frequency, then allow time before retrying. Repeated immediate retries can extend the problem. See [troubleshooting](../reference/troubleshooting.md#http-429-or-too-many-requests).

## Custom arguments

**Global custom args** applies to downloads across the app. Subscriptions can also carry their own arguments. Separate arguments and values with **two commas**, not shell quoting:

```text
--sleep-interval,,5,,--max-sleep-interval,,10
```

This supplies four arguments to yt-dlp. Use the [yt-dlp options reference](https://github.com/yt-dlp/yt-dlp#usage-and-options) to check the syntax and effect of an option. Prefer the app's quality, filename, and subtitle controls when they already express what you need.

Per-download and subscription argument strings are checked at the downloader boundary. Restricted process and file-control options can cause the custom string to be discarded, with a log entry explaining why. A stored subscription does not bypass that check.

## Filenames and metadata

Set **Default file output** under **Downloader → Paths and filenames**. Use yt-dlp placeholders relative to the configured audio or video path, and **omit the extension**, which the app adds:

```text
%(uploader)s/%(title)s [%(id)s]
```

Including the source ID helps distinguish uploads with the same title. Category and subscription templates provide more specific output choices; custom outputs must stay inside their download folder.

Enable **Replace invalid filename characters** when files need to work across filesystems. Configure the characters to replace and their replacement text; `_` is the default replacement. With yt-dlp, this rewrites the metadata fields used to form filenames. Explicit filename-related custom arguments take precedence over this automatic handling.

Keep metadata and thumbnails alongside the media for library details and later import. **Generate NFO files** under Extra creates additional metadata for compatible library tools. Moving a media file without its sidecars can lose artwork, subtitles, and source information during recovery.

## Cookies and browser impersonation

For sources requiring a signed-in session, upload a Netscape-format `cookies.txt` in **Settings → Advanced**, enable cookies, and use the cookie test with the failing URL. One way to export a `cookies.txt` is the [Get cookies.txt LOCALLY](https://github.com/kairi003/Get-cookies.txt-LOCALLY) browser extension. Cookies grant access as the account they came from; replace expired cookies when testing reports a login failure.

Browser impersonation requires startup dependencies. Set `ytdl_enable_ytdlp_impersonation_dependencies: 'true'`, recreate the container, then check the option under **Downloader**. Existing configurations may still need **Use browser impersonation** enabled. This is separate from cookies and does not guarantee access to every source.

Completed items appear in the [library](library.md). If an item was skipped as already downloaded, inspect its [archive entry](archive.md).
