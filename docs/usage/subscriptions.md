# Subscriptions

A subscription checks a channel or playlist for eligible uploads and adds missing items to the download queue.

## Create a subscription

Open **Subscriptions**, paste the channel or playlist URL, and choose the download settings before subscribing. The app reads the source name and begins collecting eligible items. It also fetches the channel's avatar, or the playlist's cover, to show the subscription with, and refreshes it at most once a day as the subscription is checked.

With a [cookies file](downloads.md#cookies-and-browser-impersonation) on the server, the link field also lists the channels that the cookies' YouTube account is subscribed to and that have no subscription here yet. Click into the field to see them, type to search them by name or handle, and pick one to put it in the field; the choices under it apply as they do to a link. Reading the list takes a few seconds the first time, and it is kept for two minutes. If the cookies have expired the field only takes links, and the reason is in the log. In multi-user mode only administrators see the list, since the cookies file belongs to the whole server.

| Setting | Behavior |
| --- | --- |
| Audio only | Creates an audio subscription; existing subscriptions cannot switch between audio and video |
| Quality | Sets the requested maximum video quality; defaults to Best |
| Time range | Downloads all eligible uploads, a preset recent period, or a custom number of days, weeks, months, or years |
| Use subfolder | Keeps the subscription in its own directory; enabled by default |
| Auto playlist | Maintains a library playlist for the subscription's downloaded files |
| Retrieve channel playlists | For a channel, also downloads the videos in its playlists, whatever the date range, and keeps each one as a library playlist |
| Only titles with / Skip titles with | Downloads only uploads whose title contains the first text, and none whose title contains the second; both are blank by default |
| Custom args / output | Overrides download details for this subscription |

A date range such as `now-2weeks` controls which uploads are eligible when a check runs. It does not delete older files that were already downloaded. Use the **Delete old files** task with **Subscription files only** on for retention.

A check with a date range first lists the source's uploads with their approximate dates, and fetches full details only for uploads near or inside the range, whose exact date decides. On a channel, or its Videos, Shorts or Live tab, uploads are listed newest first, so the check stops where the range ends: a short range on a large channel reads a page or two, not the channel's whole history. A playlist need not be in date order, so it is still listed in full, as is a subscription whose custom args already decide where a check stops (`--playlist-items`, `--playlist-end`, `--max-downloads` or a `--break-...` option).

**Only titles with** and **Skip titles with** narrow a subscription down by title. Each takes one piece of text, matched anywhere in the title, ignoring case and extra spaces: `weekly recap` with `trailer` skipped keeps "The Weekly Recap, part 3" and drops "Weekly Recap: Trailer". Either can be used alone. The filters apply to the channel's playlists too when **Retrieve channel playlists** is on. An upload a filter turns away is not recorded in the Archive, so changing or clearing a filter lets the next check pick it up, if it is still inside the date range. Files and downloads queued before the filter changed are kept.

The global **Skip join-only videos** option skips uploads that the source marks as for channel members only, and records them in the Archive so they are not tried again. It goes by what the source reports about access, not by the description, so a channel's usual "Join this channel" line does not make a public upload join-only. If your access changes later, or an upload was skipped by mistake, remove it from the Archive (**⋮ → Archive**, then pick the subscription) and check the subscription again.

## Check and schedule

Use a subscription's check action for an immediate refresh. For automatic checks, open **Tasks → Check subscriptions → Schedule**. A new installation seeds this task for **midnight each day in the server's timezone**. Schedules saved through the UI carry the browser's timezone.

There is no current subscription-check-interval environment setting. Change the task schedule instead.

Two subscriptions are checked at a time. The rest wait their turn, and each one that finishes makes room for the next, both on the schedule and after a restart, when every subscription due a check would otherwise start at once. A check you ask for goes ahead of the scheduled ones still waiting. Change the number in **Settings → Downloader → Limits → Max concurrent subscription checks**, or with `ytdl_max_concurrent_subscription_checks`; `-1` removes the limit. A new number applies at once: raising it starts more checks, and lowering it lets those under way finish.

While subscriptions are checked, the ring in the toolbar spins around a subscription symbol with the number of checks left. Its menu names the ones being checked, with a button to stop each, and the ones up next. Downloads take the ring over once they start, and the checks stay in the menu.

The subscription page distinguishes checking the source from downloading the queued files. It also shows paused, unfinished, and unavailable states and the last completed check, with the check's counts and any error under **Details**. A successful check may queue nothing because every matching item is already present or archived.

A check that cannot read one upload, such as a live event that has not started, still counts as complete when the source itself was listed. A check that stops early shows the downloader's last error, and the next check starts over.

## Pause, stop, and edit

Pause a subscription to stop recurring collection while retaining its files and settings. Stop an active check when you need to interrupt the current refresh. Use **Downloads** to inspect individual queued or running jobs.

Open the subscription's settings to change quality, date range, folder behavior, playlist creation, title filters, and custom options. Changes affect subsequent work; they do not automatically reorganize every existing file on disk.

When automatic playlist creation is enabled, the app adds downloaded files without duplicating playlist entries. It waits until there are files before creating the playlist. Unsubscribing also cleans up the managed playlist and subscription references.

With **Retrieve channel playlists** on, each check also lists the channel's playlists and queues any of their videos not yet downloaded. Each playlist becomes a library playlist once one of its videos is downloaded, and follows the channel's order as more arrive. Turning the setting on starts a check. A subscription's page lists its videos and its playlists under separate tabs.

## Delete or unsubscribe

Read the removal dialog's choices carefully. Unsubscribing removes the subscription and its library records; retaining files on disk does not retain them as an active subscription in the library. Choosing to delete files also removes their stored media.

When deleting an individual subscription item, keeping it in the **Archive** prevents the next check from downloading it again. Removing its archive entry makes it eligible again if it still matches the subscription range.

[Archive behavior](archive.md) · [Task scheduling](tasks.md) · [Troubleshooting](../reference/troubleshooting.md)
