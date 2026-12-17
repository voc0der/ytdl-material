# Notifications and webhooks

Open **Settings → Notifications**, enable notifications, and choose all event types or a selected set. In-app notifications are available from the notification bell.

The bell's count is a quiet tint while it only has finished downloads and tasks to tell you about. It turns red, and the bell gets an exclamation mark, only while an unread notification says a download failed; a download you cancelled is not counted as one. The bell checks again as soon as one of your downloads ends, so its notification shows up without reloading the page.

| Event | Included information |
| --- | --- |
| `download_complete` | File title, original URL, app link, and thumbnail when available |
| `download_error` | Source URL and error details |
| `task_finished` | Task title and completion information |

Routine subscription checks suppress task-finished notifications, so a successful scheduled check need not produce an alert.

## Connect a service

| Service | Configure in ytdl-material |
| --- | --- |
| Discord | Incoming webhook URL for a channel |
| Slack | Incoming webhook URL for your workspace/channel |
| Telegram | Bot token and target chat ID |
| Gotify | Server URL and application token |
| ntfy | Full topic URL |
| Custom webhook | URL receiving JSON POST requests |

Save the settings and verify delivery with an actual event of an enabled type. Check backend logs if delivery fails. The service endpoint must be reachable from the **server**, not just from the browser displaying Settings.

Telegram's webhook-proxy option concerns incoming bot requests; basic outgoing notifications use the bot token and chat ID. Incoming requests require the configured webhook secret. Keep these values in server configuration rather than public examples.

## Custom webhook payload

The default JSON shape is:

```json
{
  "body": "A download has completed.",
  "title": "Download complete",
  "type": "download_complete",
  "url": "https://media.example.com/?uid=FILE_ID",
  "thumbnail": null
}
```

Actual message text and optional values depend on the event. Do not assume every event has a thumbnail or file title.

## Customize title and body

Enable the custom webhook template option and open the template editor. Templates replace `{{placeholder}}` expressions with event values. For example:

```text
{{event_name}}: {{video_name}}
```

```text
{{event_body}}
Source: {{video_original_url}}
Open: {{notification_url}}
```

`event_body` is the event's text with a link to this app. Two variants change only the link:

| Value | Link in the text |
| --- | --- |
| `event_body` | This app, at the URL in **Settings → Main → Server**: `https://media.example.com/?uid=FILE_ID` |
| `event_body_with_port` | The same page with the port from the same section added: `https://media.example.com:17442/?uid=FILE_ID` |
| `event_body_original` | Where the media came from, such as its YouTube page |

A finished download links to its player and a failed one to the downloads page. A finished task's text is its title and has no link, so all three are the same. With the custom template off, the body is the same text as `event_body_original`.

Other values include `event_name`, `event_type`, `video_name`, `video_original_url`, `notification_url`, `notification_thumbnail`, `task_name`, `error_message`, `error_type`, `notification_uid`, and `timestamp`. Raw event data is available through dotted paths under `data`. Missing values become empty strings.

Templates replace the payload's title and body; they do not define arbitrary HTTP headers or a completely different JSON schema. For a service requiring another request format, transform the payload in an intermediary webhook service.

`notification_url` and the payload's `url` always include the port. If an alert arrives but its app link is wrong, use `event_body` in a custom webhook template, or inspect the configured URL and [proxy port behavior](../deployment/reverse-proxy.md#public-urls-and-oidc).
