# Tasks and schedules

Open **Tasks** for maintenance and recurring work. Each task shows its current state, last result, and schedule. Access requires the `tasks_manager` permission in multi-user mode; database administration operations also have administrator restrictions.

## Available tasks

Tasks are grouped under **Subscriptions and playlists**, **Library**, **Clean up** and **Maintenance**, and listed alphabetically in each. A task keeps its place whatever it is doing: running one, or a run that finishes or leaves something to review, changes the card but does not move it. **Schedule & options** opens a panel under the task's row, and the cards around it stay where they are.

| Task | What it does |
| --- | --- |
| Backup DB | Writes a snapshot of the active database to `appdata/db_backup` |
| Missing files check | Finds database records whose files are absent from disk; review before removing records |
| Import missing DB records | Registers supported media found in managed directories |
| Find duplicate files in DB | Finds duplicate entries for review and removal; with **Rename clips** on, also renames clips that took their video's name. See [rename clips](#rename-clips) |
| Update yt-dlp | Checks the selected downloader for an update and offers to apply it; the title names the downloader chosen in **Settings → Advanced** |
| Delete old files | Finds files older than the configured retention threshold, in the whole library or only from subscriptions; confirmation deletes them |
| Import legacy archives | Imports older archive and blacklist text files into the database |
| Rebuild database | Backs up the database and rebuilds file records from stored media and metadata |
| Apply categories to existing files | Re-evaluates category membership using current rules |
| Check subscriptions | Checks active subscriptions and queues eligible missing items |
| Delete old playback transcodes | Deletes copies made for transcoding playback links once they are over six hours old and no unexpired link, queued or running transcode uses them |
| Delete expired shared links | Deletes [shared links](library.md#share-media) whose date has passed, which stopped working on that date by themselves. Also gives links with no date, or a later one, the limit set by **Forced expiry** |
| Codec discovery | Records the video and audio codec of files that have none; with a preferred codec set, converts other videos to it. See [codec discovery](#codec-discovery) |
| Auto-transcribe | Has a Whisper server or the local AI model write up library audio and video in the style set in its options, with what is on screen when Vision is on, and saves it in metadata sidecars. Visible when AI integration is enabled; see [local AI transcription](#local-ai-transcription) |
| Retrieve comments | Saves the top comments of library video and audio beside each file. Visible when comments are enabled; see [retrieve comments](#retrieve-comments) |
| Trickplay | Makes the small pictures of each video that the player shows over its progress bar. Visible when Trickplay is on; see [Trickplay](#trickplay) |
| Fix audio sync after SponsorBlock cuts | Puts the audio back in sync in videos where it runs late after a SponsorBlock cut, without re-encoding. New downloads are fixed as they finish; this fixes older ones. Only MP4, M4V, MOV and WebM files are rewritten |
| Spotify: *playlist name* | One for each [synced Spotify playlist](downloads.md#sync-a-spotify-playlist): downloads the tracks that joined it and deletes what it downloaded for tracks that left. See [Spotify playlists](#spotify-playlists) |
| YouTube: *playlist name* | One for each [synced YouTube playlist](downloads.md#sync-a-youtube-playlist): downloads the videos that joined it and deletes what it downloaded for videos that left. See [YouTube playlists](#youtube-playlists) |

## Run and review

Choose **Run** to execute a task. Some tasks finish immediately; others leave findings that need a second action, such as removing missing records, deleting old files, or installing a downloader update. Review the count and result before selecting that action.

The **Auto confirm** option applies a task's findings without manual review. Leave it disabled until you have run the task and verified its selection, especially for retention and duplicate removal. A disconnected media mount can make many existing files appear missing.

## Schedule a task

Open the task's schedule dialog and select a one-time or recurring schedule. The UI saves the browser's timezone; recurring tasks use that timezone when calculating their next run. Old schedules without a timezone use server time. If a timezone is invalid, the server logs a warning and falls back to its local timezone; resave the schedule to correct it.

The default **Check subscriptions**, **Delete old playback transcodes** and **Delete expired shared links** schedules run daily at midnight in server time. An unset recurring field means every value of that field: leaving the minute unspecified can run a task every minute during the selected hour. Select both hour and minute for a once-daily schedule.

A task that is already running or waiting for confirmation is skipped at its next scheduled invocation. Complete or dismiss pending work if the schedule appears to stop running.

## Spotify playlists

Pasting a Spotify playlist on **Home** and choosing audio or video adds a task for it, titled **Spotify:** and the playlist's name, with the playlist's link under **Open in Spotify**. It is scheduled daily at 03:00 in server time plus a few minutes, a different minute for each playlist so they do not all search YouTube at once. Change or turn off the schedule as for any task. **Reset tasks** puts the task back with that schedule; it does not stop the sync.

After a run the card counts the tracks Spotify listed that are in the library, and those that were new, removed, not found on YouTube or failed to download. A track not found or failed is tried again on the next run. A track whose video cannot be downloaded at all, such as one not available in the server's country, gets the next search result instead, in the same run. A failed download started again with **Restart** or **Retry failed** on the Downloads page joins the playlist as soon as it finishes. When Spotify listed only part of the playlist, the card says that nothing was removed.

Its only option, **Download as**, switches the sync between audio and video. **Stop syncing** removes the sync and its task; the tracks and the library playlist stay as they are.

## YouTube playlists

Downloading a YouTube playlist on **Home** and choosing audio or video adds a task for it, titled **YouTube:** and the playlist's name, with the playlist's link under **Open on YouTube**. Its schedule is a Spotify playlist's: daily at 03:00 in server time plus a few minutes, a different minute for each playlist. Change or turn off the schedule as for any task. **Reset tasks** puts the task back with that schedule; it does not stop the sync.

After a run the card counts the videos YouTube listed that are in the library, and those that were new, removed, private or deleted with no file in the library, or failed to download. A failed video is tried again on the next run, or at once with **Restart** or **Retry failed** on the Downloads page; it joins the playlist as soon as it finishes. When YouTube listed only part of the playlist, the card says that nothing was removed.

Its only option, **Download as**, switches the sync between audio and video. **Stop syncing** removes the sync and its task; the videos and the library playlist stay as they are.

## Codec discovery

Every run probes library files whose records have no codec yet and stores it. New downloads record their codec as they finish, so this mostly catches up files from before the feature existed. The codec shows as a badge in the file's **Info** dialog, including from the player.

With a **Preferred codec** set in **Settings → Downloader** (`ytdl_preferred_codec`: `h264`, `hevc`, `av1` or `vp9`), the run then converts every other video, one at a time:

1. If the file has a source URL and the source offers the codec at the file's resolution or better, it is downloaded again in that format, with the same audio format as before when that is still offered.
2. Otherwise it is transcoded, on the GPU when [hardware acceleration](../deployment/hardware.md) is set up and its encoder for that codec passes a flight test, on the CPU otherwise.

A file is never downloaded again if it runs shorter than its source, since it was trimmed, snipped or had SponsorBlock segments cut after download; it is transcoded instead. HDR video is left as it is, because converting it without tone mapping would flatten it to SDR. A container that cannot hold the codec is replaced with MP4, for example a VP9 `.webm` converted to HEVC becomes `.mp4`. Every converted file is checked for codec, length and audio before it replaces the original. Transcoding from H.264 loses less than transcoding from AV1 or VP9, which also tend to come out larger.

New downloads also prefer the codec when the source offers it at the best available resolution, so they rarely need converting later.

Task options:

- **Convert to the preferred codec**: turn off to only record codecs, even with a preferred codec set.
- **Conversions per run**: stops after this many files, counting downloads and transcodes. `0`, the default, means no limit. The rest wait for the next run. Files that failed before go last, so they cannot use up a limited run.

A run can take hours on a large library. It keeps going after the Tasks page is closed, and a second run started meanwhile does not start another conversion. A file that fails keeps its original, and the reason is in the log. Converted files replace the originals, so take a [backup](../deployment/backups.md) of media you cannot download again before the first run.

If the container stops during a conversion, the next start discards the unfinished copy and keeps the original, or finishes deleting the original if the new file had already been saved. The task is left idle; nothing resumes on its own. Work files live beside each original as `*.codec-part` and under `appdata/codec-work`, which lite server backups skip.

## Rename clips

A clip downloaded with **Crop file** used to keep its video's id, title and file name. It then sat where the video would go: a later download of the video was named with `[duplicate-…]`, the Duplicates page grouped the two together, and with download archiving on the archive refused the video outright. New clips are named for their range instead, as in `Title [clip 00.10-00.25].mp4`; see [crop a new download](player.md#crop-a-new-download).

**Rename clips**, off by default in the options of **Find duplicate files in DB**, finds the clips downloaded before that and renames them. A file counts as such a clip when its record runs clearly shorter than the video its `.info.json` describes, and the media itself is that short too. Only **Crop file** ever shortened a record that way: files with SponsorBlock segments cut keep their video's length in the record, and snips already have names of their own. A file without an `.info.json` cannot be told apart, so it is left alone.

Confirming renames the media and its sidecars (`.info.json`, cover art, `.nfo`, player subtitles) to `Title [clip 00.10-00.25]` when the download that made the clip is still listed under **Downloads**, and to `Title [clip 00.15 long]`, by its length, once it is not. A name already taken gets ` (2)` and so on; nothing is overwritten. The record and the `.info.json` become a clip's, with a title and duplicate key of their own, so the clip no longer stands in for the video anywhere. If the clip had put its video in the archive, the entry is removed, but only when nothing else in that library is a copy of the video and the entry dates from the clip's download; one written later, such as by deleting the video with blacklisting, stays. The video itself, if it was downloaded later as `[duplicate-…]`, keeps that name.

Confirming twice renames nothing twice. A clip that cannot be renamed, such as one whose file another record also uses, is left as it was and named in the log, and the task reports how many failed.

## Local AI transcription

AI integration is off by default. Enable it in **Settings → Advanced → Local AI** and enter the **Server URL** of any OpenAI-compatible server, such as llama.cpp, llama-swap, Ollama or LM Studio. The URL works with or without `/v1`. Add the **API key** if the server needs one; it is saved on the app server and hidden from other accounts. **Connect** saves the URL and key, and only those, then lists the server's models to choose one under **Model**; the app only ever contacts the saved server. When the server cannot be asked, the page says why, such as a refused key, nothing listening at that address or the server's own error, and the server log has the same line. A saved server's models are listed again whenever the page opens. With only a [Whisper server](#whisper), the Server URL can stay empty.

Use a URL reachable from the app server, such as `http://ollama:11434` on a shared Docker network or `http://192.168.1.20:8080` on another machine. `localhost` inside the app container refers to that container. Loopback, private IPv4, private IPv6, and Tailscale addresses are accepted, including hostnames that resolve only to them; public addresses, HTTP redirects, and environment HTTP proxies are not used. Ollama's cloud models are left out of the list. Only self-hosted services are supported. The operator is responsible for keeping those services local; the app cannot inspect what a reverse proxy forwards to.

Then turn on what the chosen model can do:

- **Audio**: it can hear sound. Auto-transcribe needs this to write up speech, unless a Whisper server does that.
- **Vision**: it can see images. Auto-transcribe needs this for visual cues.

The app does not test what a model can do, and goes by these switches. A model sent sound or images it cannot take fails the task, with the server's reason in the log.

### Whisper

A **Whisper server** can write down what is said instead of the model: Home Assistant's Whisper add-on, or any other speech-to-text server that speaks the Wyoming protocol. Enter its address under **Whisper server** in the same section, such as `tcp://192.168.1.20:10300`, and save. The page then shows what it runs, such as `faster-whisper small-int8`, or why it could not be asked. `tcp://` can be left out, and a host without a port gets 10300. As with the AI server, only loopback, private and Tailscale addresses are accepted. On Home Assistant OS, the add-on is only reachable from other machines once its `10300/tcp` port is set under **Network** in its configuration.

With a Whisper server set:

- **Exact** keeps Whisper's words as they are. It needs nothing else: no AI server or model.
- **Brief**, **Detailed** and **Novel** have the model write from Whisper's words. It does not need Audio, and is not sent the sound.
- **Descriptive** also describes sounds that are not words, which Whisper does not write down. The model needs Audio, and hears the sound as well as getting Whisper's words.
- **Visual cues** have the model add what the frames show to Whisper's words.

Whisper writes in the language its server is set to. The app does not choose one, because Home Assistant's add-on downloads another model for a language it was not set up for. The add-on is set to English unless changed; set it to `auto` to have the language of each stretch detected. A stretch with nothing louder than -50 dBFS is not sent, as Whisper tends to make up words for silence. The server works on one stretch at a time, and Home Assistant's voice commands wait behind it, so schedule large runs for a quiet hour.

After saving, open **Tasks → Auto-transcribe** to choose how it writes, then run it or set a schedule. Enabling AI does not start work or create a schedule. Its options:

- **Speech**: how the model writes up what is said. **Exact** is word for word, **Brief** a sentence or two for each half minute, **Detailed** notes on every point, **Descriptive** word for word with music, laughter and other sounds described in brackets, and **Novel** retells it as a story, with dialogue.
- **Visual cues**: offered when Vision is on. **Off**, or the same five styles for what the frames show: on-screen text and what is visible, stated plainly (**Exact**), only what matters most (**Brief**), what helps follow along (**Detailed**), people, places and mood (**Descriptive**), or woven in as scenery (**Novel**). A video with no sound is described from its frames alone.
- **Files per run**: 1–1000, 10 by default. Failed attempts count toward the limit and are retried after files that have not failed.

The task goes through each file 30 seconds at a time. For each stretch it uses ffmpeg to take the first audio track as mono 16 kHz audio, which goes to the Whisper server when one is set, and, with visual cues, three frames at most 768 pixels on a side. What the model is to write from goes to it in one chat request, with the end of the text so far so the model carries on from it. It works on one file at a time, with a ten-minute timeout per stretch, long enough for a server that loads the model first. Temporary audio and frames are removed when the attempt finishes. Nothing downloads a model or falls back to a hosted service.

What the model writes is merged into `ytdl_material.transcript` in the existing `.info.json` sidecar, including older extension-bearing filenames. If no sidecar exists, one is created. The record includes the text, each stretch's offsets in seconds, the model (none when Whisper's words are kept as they are), what the Whisper server ran, the speech and visual cue styles, the creation time, and the media's size and modification time. Offsets are not word or subtitle timestamps. Other metadata is retained, malformed sidecars are left untouched, and a failed or incomplete write-up never replaces a saved one. A file is done again on a later run when its size or modification time changes, or when the model, the Whisper server's model or a style changes. Files with nothing to hear or see are skipped: no sound, or neither a Whisper server nor Audio, and no picture or visual cues off. The card reports completed, skipped, and failed counts; failures include the reason in the server log. Existing task permissions govern access to this library-wide task.

Open a file's **Info** dialog to read what was written, titled by style: Transcript, Summary, Notes, Story or Description, and with what wrote it: the model, the Whisper server's model, or both. It is served through the existing file access checks. AI output can contain mistakes. Disabling AI stops active work, hides the task, and prevents scheduled runs from contacting the server; saved write-ups remain readable, and the schedule is kept for when AI is enabled again. Completed files are kept if a run is interrupted; an unfinished file starts again on the next run. Include media sidecars in backups to retain them.

To do one file now, use **Transcribe** in its **Info** dialog, or **Re-transcribe** once it has a write-up. It is offered while AI is enabled, on your own files, and needs the `tasks_manager` permission, as running the task does. It works like the task, with the task's options, but writes the file up again even when nothing has changed, and a file with nothing to hear or see fails with the reason instead of being skipped. The button shows how far it has got, including while the task is on that file. A file is never done twice at once, and at most three are done this way at a time.

## Retrieve comments

Available once **Enable comments** is on under **Settings → Extra → Interface**. It goes through the library one file at a time, and keeps running after the Tasks page is closed. Its options:

- **Update existing comments**, off by default: refreshes files that already have comments, with the source's current text, likes, ranking and replies, each comment once. The refreshed list replaces the saved one, so a comment that has been removed at the source, or has dropped out of the top set, goes too. Off, files that already have comments are left alone.
- **Max comments per video**, 100 by default, from 1 to 10,000: replies count toward it, with at most 10 kept under each comment.
- **Include threads**, on by default: saves replies along with the comments.
- **Exclude Spotify playlists**, off by default: leaves out the tracks of [synced Spotify playlists](downloads.md#sync-a-spotify-playlist), both in the task's runs, where they count as skipped, and for new downloads. The player's **Get comments** button still works on them. With it on, a synced playlist whose files are all audio [plays as music](player.md#music-playlists).
- **Exclude YouTube Music playlists**, off by default: the same for the videos of [synced YouTube Music playlists](downloads.md#sync-a-youtube-playlist), those synced from a `music.youtube.com` link and YouTube Music's own playlists and albums. Other synced YouTube playlists keep their comments.
- **Delete all comments**, off by default: the next run deletes every saved comment, for every user, and retrieves nothing. **Run now** asks first. The option switches itself off as the run starts, so a schedule does not delete again.

The same limit and thread options apply to comments retrieved for new downloads and with the player's **Get comments** button.

Comments can be read from YouTube, SoundCloud, Bilibili, Instagram, Patreon, Rokfin, Game Jolt, Mixch, Niconico Channel Plus, PIA LIVE and banned.video, as far as yt-dlp supports each; other sources, Twitch included, are skipped. YouTube is asked for its **Top comments**, since yt-dlp would otherwise return the newest first. Some sites ignore the limit, so yt-dlp reads every comment and the app keeps up to the limit. Comments are always fetched with yt-dlp, whichever downloader is selected, using the uploaded cookies when cookies are enabled, and the proxy, source address, IP version and request spacing from the global custom args. Other custom args are not applied.

They are saved in `ytdl_material.comments` in the file's `.info.json` sidecar, beside any transcript. If no sidecar exists, one is created. A retrieval that returns nothing, such as for a video that has since been removed or had comments turned off, leaves the saved comments as they are. Include media sidecars in backups to retain them. Turning comments off hides them and stops new retrievals; the saved ones stay.

The card reports how many files were retrieved, updated, found without comments, skipped and failed. Removed and private videos are expected to fail; the task reports an error only when nothing could be retrieved at all.

## Trickplay

Available once **Trickplay** is on under **Settings → Extra → Interface**. It makes the [previews over the progress bar](player.md#previews-over-the-progress-bar) for every video in the library, the newest first, and keeps running after the Tasks page is closed. New downloads do not get theirs as they finish, so give the task a schedule to have it catch up with them. It has none until you do.

Videos that already have their images are skipped, unless the video file has changed since. A picture is taken every 2 to 10 seconds, further apart the longer the video. Only the video's keyframes are decoded, so even a long video takes seconds, and a GPU does the decoding when [one is set up](../deployment/hardware.md#trickplay-images). Audio files get none.

**Trickplay image quality**, beside the switch in Settings, goes from 1 to 10 and is 7 by default. Higher is sharper and takes more space. It applies to the images made from then on; those already made stay as they are until they are redone.

Both of the task's options are for one run, and switch themselves off as it starts:

- **Redo all images**: makes the images of every video again, such as after changing the quality. If that run is cut short, by a restart for example, the next one goes on from where it got to.
- **Delete all images**: deletes every trickplay image, for every user, and makes none. With **Redo all images** on too, it deletes them first and then makes them again.

The images are in `appdata/trickplay`, outside the media folders, and go when their video is deleted. Turning Trickplay off hides them and the task but leaves them on disk, so run the task with **Delete all images** first to get the space back. A backup can leave the folder out: the task makes the images again.

The card reports how many videos had their images made, were skipped, and failed.

## Retention

Set the age threshold for **Delete old files** in its options. Age is measured from when a file was **registered in the library**, not its source upload date.

Without **Subscription files only**, the task deletes every file in the library past that age, however it was downloaded. With it on, the task deletes only files a subscription downloaded and keeps each in its subscription's archive, so the next check does not download it again. **Blacklist what it deletes** archives everything the task deletes; for files from outside subscriptions that only matters with download archiving on.

Database snapshots do not include media files. Follow [backups and restore](../deployment/backups.md) before using rebuild, retention, or bulk cleanup.
