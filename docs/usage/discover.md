# Discover

Discover finds YouTube videos to watch or keep. It sits beside **Videos** and **Playlists** on the home page. Every video in it plays as a stream, without downloading, and any of them can be downloaded with one press.

## Turn it on

Discover is off until an administrator turns it on in **Settings → Main → Discover**, or with `ytdl_discover_enabled=true`. Once it is on, everyone who can download can use it. It is not offered while you browse another account's library, on a subscription's page, or in a read-only shadow session.

Two other settings change what it shows:

| Setting | Effect |
| --- | --- |
| **Extra → API → YouTube API key** | **Popular** shows the YouTube Data API's chart of the most popular videos. Without a key, Popular is YouTube's chart of the most played music videos worldwide, the only ranking still readable without one since YouTube removed its Trending page. |
| **Popular region** (`ytdl_discover_region`) | A two-letter country code, such as `GB`, for the API's chart. Leave it blank for the US. |
| A cookies file (**Advanced → Cookies**) | **Recommended** appears. It is the home feed of the YouTube account the cookies belong to, so everyone on the server sees that account's recommendations. |

## Pills and search

The pills under the switch pick where the videos come from. **Popular** and **Not in Library** are on when Discover opens.

- **Popular**, **Recommended** and a search or a channel are feeds, and one is picked at a time.
- **Not in Library** hides videos that are already in your library, and a line under the pills says how many it has hidden. Turn it off to see them, marked **In library**.

Searching makes the search its own pill and picks it, so a search for `nvidia` from Popular leaves Popular unselected and shows an **nvidia** pill instead. Channels that match come first, such as **Linus Tech Tips** for `linus`, then the videos, in the same grid. Select a channel to browse its uploads; that adds a pill of its own. Popular stays a click away, and the **×** beside a search or channel pill removes it.

Pages of 24 load as you ask with **Load more**. If **Items per page** under **Videos** is set to **Auto**, the next page loads as you scroll near the end instead, as Videos does. When Not in Library hides most of a page, the next one or two are loaded straight away. Once a feed has no more, *That's the end of this feed.* takes the place of the next page. Popular without an API key is a chart of 100 videos, and a search or a channel stops after 504 (21 pages).

## Play and download

Select a video to stream it in a player over the page; closing it leaves Discover as it was. **Download** in the player, or the download button where a library card has its **⋯** menu, queues the video at the default settings. Neither opens anything or reloads the page, so you can queue one video after another as fast as you can press. A button shows a check once its download is queued, and a video already queued from Discover is not queued again. Downloads appear on the **Downloads** page and then in your library, as any other download does. See [streaming](downloads.md#stream-without-downloading) for how a stream plays.

## Live

**Live** is a page of its own, listing what is streaming on YouTube now with the most watched first. It is off until an administrator turns it on in **Settings → Main → Discover → Live**, or with `ytdl_discover_live=true`. It does not need Discover to be on. Once it is on, **Live** is in the side menu under **Subscriptions** for everyone who can use Discover.

Select a stream to play it in the same player as Discover's videos, with [theater mode and Auto theater](player.md#playback-controls). Nothing is downloaded. The cards have no download button, because downloading a live stream records it until it ends; **Download** in the player still queues it if that is what you want.

More streams load as you scroll, up to about a hundred. The list is YouTube's own search with its Live filter, sorted by viewers, so which streams are in it can depend on where the server is. It is kept for two minutes; leave the page and come back for a newer one.

## How it is read

Discover is read through yt-dlp, except Popular with an API key. Each page is kept on the server for ten minutes (two for Live), so switching between pills does not ask YouTube again. Whether a video is in your library is worked out every time. API clients can use `POST /api/discover` and `POST /api/getDiscoverOptions`.
