# Player and editing

Open a downloaded file or playlist from the library. The browser plays the saved media; codec support depends on your browser and the format you downloaded.

Home is the site's root address. Video and audio links use `/?v=<short-id>`, and playlists use `/?list=<short-id>`.
In multi-user mode they require a login and access to that library. Copying the address does not enable sharing.
Pages such as `/downloads`, `/subscriptions`, and `/settings` use ordinary paths. Old hash routes and `/video?id=…` links are no longer supported; update saved bookmarks.

The queue's sorting, search, and filters stay with the browser history entry, so refreshing or using Back and Forward preserves them.
Opening a file in a new tab from the library carries those preferences over too. A copied link opened independently uses the default queue settings.
Public share links and temporary API playback links retain their existing access rules.

## Playback controls

- **Chapters:** use the chapter selector or timeline segments when chapter metadata is available.
- **Subtitles:** toggle saved subtitle tracks when the file has them.
- **Theater mode:** expands the viewing area and darkens the surrounding interface. Move over the toolbar area to reveal its controls. The player for [streams](downloads.md#stream-without-downloading), live ones included, has it too.
- **Video blackout:** hides the picture while keeping playback available for listening.
- **Autoplay:** continues through the queue below the player. In a playlist it follows that collection; for an individual file it can load more from your library.
- **Loop:** plays the video again when it ends; enabling Autoplay and Loop changes the other mode so they do not compete. With a mouse, it is in the right-click menu. On a phone or tablet, which has no right-click, it is the button beside Autoplay in the queue below the player.
- **Right-click menu:** right-click the video for **Loop** and **Copy video URL**, plain or at the current time. On the timeline, the time is the one under the pointer, or the current time on the playhead. With [links that work once](library.md#links-that-work-once) turned on, it asks which kind of link to make instead of copying one. A second right-click opens the browser's own menu.
- **Share a part:** right-click the timeline ahead of the playhead and the menu also offers the part from the current time to the time under the pointer, such as **Copy video URL at 13:35–14:55**. It copies the part it shows, even once the video has played past it. The link plays that part and stops, or plays it again with **Loop** on. Press play at its end, or seek out of it, to watch the rest.

**Auto theater**, in the **⋮** menu on a computer, puts a playing video or stream into theater mode by itself once the mouse has been left alone for a few seconds; moving the mouse turns theater mode off again. Your browser remembers the switch. Until you use it, it follows the default an administrator set under **Settings > Main > Appearance**.

Autoplay preference is remembered in your browser. The separate **Force autoplay** setting applies to the Home download flow's autoplay choice. Browsers may still require a user gesture before playing with sound.

### Previews over the progress bar

With **Trickplay** on under **Settings → Extra → Interface**, pointing at the progress bar shows a small picture of the video at that time, over the time itself. On a touch screen it shows while you drag along the bar. The [Trickplay task](tasks.md#trickplay) makes the pictures, so a video has none until the task has run.

They are loaded when you first point at the bar, not with the video. Whoever may watch a video sees them, through a share link or a shared library too. Pages of [links that work once](library.md#links-that-work-once) have none, and neither does a video on Android, as both use the browser's own controls.

## Cast to a TV

On Android, videos use the browser's own playback controls. Tap the video to show them: **Cast** is in their **⋮** menu, listed once the browser has found a cast device on your network for the file.

To cast, select the cast button at the start of the row below the video. When the file needs a playback link or a compatible copy it gets one first, then the player says whether your browser has found a device for it.

On desktop, the custom player's bar uses the browser's Remote Playback API to offer casting when available. Safari uses AirPlay; support varies between browsers.

- Desktop Chrome and Edge stream the video from the browser. Everywhere else, including Chrome on Android, the device fetches the file from the server itself. It has to reach the address you open ytdl-material at, so `localhost` will not work, and a login page in front of the app, such as a reverse proxy's, stops it.
- In multi-user mode the device gets a six-hour [playback link](../deployment/hardware.md#playback-copies) for that one file, never your login. Casting then needs the sharing permission and works only for files in your own library.
- Chrome on Android cannot cast AV1, which is often what yt-dlp picks. When the browser will not cast the file as it is, the server makes an H.264 copy first, and the player says when it is ready. Other codecs, HEVC included, go as they are, so the device itself has to be able to play them.
- A cast carries on through Autoplay when the next file can be cast straight away, and stops otherwise. Leaving the player ends it.

The information dialog shows the file's metadata and available actions. Expand the description for longer source notes.

## Comments

Comments are off by default. Turn on **Enable comments** under **Settings → Extra → Interface**. That reveals two more settings:

- **Allow interactive comment scroll**, off by default: auto-paginates comments past your cache.
- **Retrieve comments for new downloads**, on by default: fetches them in the background once each download finishes, one file at a time. The download does not wait for it.

A file with saved comments shows them under the player. On a wide screen, a playlist, subscription or Autoplay queue moves into a column to their right, with comments taking about 65% of the width, and both scroll with the page. A single file gets them at full width, and a narrow screen stacks them under the queue. Theater mode hides them. A file with no saved comments looks as it did before.

A file without them has a **Get comments** button beside the download, share and details buttons. It is offered on your own files, not through a share link or another account's shared library, and not to a read-only shadow session. Those viewers can still read comments already saved.

Comments are listed in the source's order; for YouTube that is **Top comments**. Replies are collapsed under the comment they answer. Authors are shown with a letter rather than their picture, so your browser does not contact the source to display them. Ages such as "2 years ago" are estimates, because the source only gives wording like that.

With interactive scrolling on, reaching the end of the list reads further at the source. yt-dlp cannot start part way down, so each page reads from the top again: it first refreshes the saved comments, then adds the next batch below them. The batch is as large as the saved set, and at least 20. Only the saved set is kept; the batches past it are not written anywhere. Each page takes longer than the one before, so a few hundred comments takes tens of seconds and thousands take minutes. Reading stops at 10,000.

How many comments to keep, and whether to include replies, come from the [Retrieve comments task](tasks.md#retrieve-comments).

## Music playlists

With **Exclude Spotify playlists** on in the [Retrieve comments task](tasks.md#retrieve-comments), a [synced Spotify playlist](downloads.md#sync-a-spotify-playlist) whose files are all audio opens as music rather than under a video player, and so does a [synced YouTube Music playlist](downloads.md#sync-a-youtube-playlist) with **Exclude YouTube Music playlists** on:

- The tracks are in the middle of the page, under the playlist's art, name, track count and length, with its download, share and details buttons beside a play button. Select a track to play it, or the one playing to pause it.
- A bar along the bottom of the screen shows what plays, with previous, play and next, a seek bar, Loop and the volume. The page scrolls under it. On a phone it keeps the track and its buttons, and the seek bar runs along its top edge.
- A pane to the right, **More music**, lists your other playlists whose files are all audio, Spotify or not; each opens in the player. On a narrow screen it follows the tracks. It is not shown for someone else's playlist reached by a share link.
- The playlist plays through to its end, whatever **Autoplay** is set to, and no comments are shown. Space plays and pauses, and the track shows on the system's media controls and lock screen, whose next and previous buttons work.

Whether a playlist's files are all audio is kept with the playlist and set whenever its files change, so listing them is instant.

## Save a snip

A snip saves part of an existing file as a **new library item**, leaving the source intact.

1. Open the file's information dialog and choose **Snip**.
2. Set the beginning and end of the selection using the range controls.
3. Choose **Preview** to check the selection.
4. Select **Create snip** and wait for processing to finish.

Snipping requires a registered file, a known duration, and file-management permission. The result stays within the source's user or subscription storage area.

## Crop a new download

On **Home**, open the advanced download options and enable **Crop file**. Set **Crop from (seconds)** and **Crop to (seconds)** before downloading. The backend downloads and trims the result before registering it in the library; it does not keep a separate full-length library item for you.

The result is a clip, named for its range the way a snip is, as in `Title [clip 00.10-00.25].mp4`. With **Crop to** left empty the range runs to the end of the video, and the name says `end` where the length is not known in advance, as for a playlist. Its `.info.json` gets a title and id of its own and leaves out the video's chapters and SponsorBlock ranges. A clip is never a duplicate of its video, nor the video of a clip: the video can still be downloaded whole, with **Warn on duplicate** or download archiving on, and a clip of it can be downloaded beside a full copy. Only the same clip of the same video counts as a duplicate. Clips are not written to the archive.

Clips downloaded before this kept the video's name. **Tasks → Find duplicate files in DB** can rename them; see [rename clips](tasks.md#rename-clips).

Use **Snip** from the player when you already have a file and want to keep both the full recording and a shorter selection.

Video processing uses ffmpeg on the server. Administrators can enable [hardware acceleration](../deployment/hardware.md); the app checks the encoder and decoder and falls back to software when necessary.

## Other media tools

The player exposes downloading and sharing when permitted. SponsorBlock integration can provide a skip action when segment information is available and the integration is enabled. Twitch recordings can include a chat panel when chat was downloaded; enable automatic chat download in **Settings → Extra** if you want it for future recordings.

If playback fails while downloading the file to your computer works, check browser codec support before redownloading. A source's highest-quality format is not necessarily the most compatible browser format.
