# Library and playlists

The library contains files registered with ytdl-material. It is separate from **Downloads**, which tracks the jobs that produced them, and from **Archive**, which records source items that should be skipped on future downloads.

## Find a file

Use the search field, media-type filter, favorites, and category filters to narrow the library. Sorting by **Upload Date** follows the source publication date; sorting by the date added to the library follows when the app registered it. Older imports may have less metadata than new downloads.

When an administrator has turned it on, **Discover** sits beside **Videos** and **Playlists** for finding YouTube videos to stream or download. See [Discover](discover.md).

Use the pagination footer to change pages and page size. Your browser remembers the page size; until you pick one, it uses the default an administrator set under **Settings > Main > Appearance**. Open a card to play the item, or use its menu for details, favorites, playlists, downloading, sharing, or removal. Available actions depend on your permissions and whether the entry represents a file or a playlist.

## Watch later

To set a file aside, open its **⋮** menu and select **Watch later**, above **Add to playlist**. While there is at least one such file, **Watch later** is in the side menu under **Home** and lists them all, whichever subscription they came from. You can search, sort and filter that page as you can the library, and **Autoplay** goes on through it when you open a file from there.

A file stays until you select **Remove from Watch later** in the same menu, or delete it; watching it does not remove it. In multi-user mode the list is your own. Marking files needs the file manager permission, as favorites do.

## Create and edit playlists

1. Choose **New playlist** from the library controls.
2. Name the playlist and select the files you want to include.
3. Save it, then open it from the library to play the collection.

Use **Add to playlist** on a file to add it to an existing collection. Editing a playlist changes its membership; removing a file from that playlist does not itself delete the media from disk.

Subscriptions can maintain their own playlists automatically. Enable **Create playlist automatically** in that subscription's settings. The playlist is created when there are downloaded files to include, and later downloads are added to it. See [subscriptions](subscriptions.md).

## Download a collection to your computer

Playlist and subscription download actions prepare an archive for your browser. Confirm the operation and follow the progress dialog; you can cancel while it is being prepared. Large collections need processing time and temporary disk space on the server.

## Share media

Use **Share** on a file or playlist to enable sharing and copy its link. In multi-user mode, a share authorizes access to the selected media; it does not grant access to the owner's whole library or administrative actions. Disable sharing to withdraw access.

Links are short, such as `https://media.example.com/s/AbCdEf12345`, and open the player. **Start at a time** adds `?t=` and the second to start at. The player's right-click menu copies the same link for the video playing, and one for a part of it, which adds `end=` and the second to stop at: `?t=815&end=895` plays 13:35 to 14:55.

**Last day it works** ends sharing after the day you pick; left empty, sharing lasts until you turn it off. Nobody can use the share after that date, and the [Delete expired shared links](tasks.md) task later clears it from the library.

Recipients still need a reachable server address. Test the link outside your signed-in session, and use a [reverse proxy](../deployment/reverse-proxy.md) when sharing beyond your local network.

Single-user mode has no accounts, so anyone who can reach the server can already open everything in it. Turning sharing off, or a date passing, does not keep them out there. A link that works once does stop working in either mode.

### Links that work once

An administrator can turn on **Burn after view** under **Settings → Extra → Shared links**. **Share** then asks whether to make a **Regular link** or one to **Burn after view**, and so do the **Copy video URL** items of the player's right-click menu.

A link that works once looks like `https://media.example.com/s/burn/` and 22 letters and digits. It opens a plain page with a **Play** button. The first person to press it can watch, and from then on the link opens nothing for anybody else. Opening the page, or a chat app fetching the link for its preview, does not use it up. A link that was used, has expired or never existed gives no page at all, only the browser's own "not found" error.

- The page needs no login. It has the video or audio, its title and your browser's own controls, and nothing else of the app. For a playlist it plays one file at a time, with links to the previous and next.
- Whoever pressed Play can pause, seek and reload in that browser for the length of the media plus six hours. The browser has to accept a cookie for the site.
- Each press of **Create link** makes a new link, so make one for each person. It does not turn on sharing for the file.
- **Start at a time**, a part chosen on the timeline, and **Last day it works** apply to these links too.
- Once somebody is watching, they can save the file. Burning the link stops others from opening it, not that person from keeping a copy.

To let these links through a proxy that asks everybody to sign in, see [links that work once](../deployment/reverse-proxy.md#links-that-work-once).

### See and delete what is shared

**⋮ → Shared** lists the links that work now: files and playlists with sharing on, and links that work once and have not been opened, which have a flame beside them. Copy a link again, or delete it. Deleting a regular link turns sharing off for its file or playlist. In multi-user mode it needs the sharing permission, and administrators can switch to **Everyone's links** to see and delete those of every account.

### Limit how long links last

**Settings → Extra → Shared links → Forced expiry** is the most days a link can last. Every new link gets a date no later than that, and links already shared with no date, or a later one, are given the limit counted from when you save it. `0`, the default, means no limit. Raising the limit or removing it leaves the dates links already have.

## Share your whole library

In multi-user mode, turn on **Share library** under **Profile → Preferences** to let every other account on the server browse and watch your library. They cannot change anything in it: no favorites, edits, cover art, playlists, deletions or downloads to their device, and watching does not add to your view counts. Turn it off to withdraw access at once.

Once someone shares their library, your name at the top of **Profile** becomes a menu. Pick their name to browse their files and playlists on the home page; each file's menu then offers only **Media info**. While you browse someone else's library, a button left of the notification bell takes you back to yours in one press. Pages that only ever show your own things, such as Subscriptions, Downloads, Duplicates and Archive, are put away meanwhile, and opening one from a link or bookmark takes you back to your own library first. Downloads you start meanwhile still go to your own library, and reloading the page or signing in again starts on your own.

## Import existing files

Place files in the configured media directories, keeping their `.info.json` metadata alongside them when available. Run **Tasks → Import missing DB records** to register media the app does not know about. Inspect the results before assuming a copied directory is fully imported.

If files were moved or removed outside the app, **Missing files check** finds records whose paths no longer exist. Review those findings carefully: an unavailable mount can look like deleted files. See [tasks](tasks.md).
