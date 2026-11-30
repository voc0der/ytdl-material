# API and tokens

The backend exposes its API under `/api/`. Profile tokens authenticate scripts as a specific account and inherit its permissions and ownership restrictions.

## Create a token

1. Sign in and open **Your Profile**.
2. Generate an API token with a label identifying the script or app using it.
3. Copy the value immediately; it is shown only once.
4. Send it in **`Authorization: Bearer <token>`** on API requests.

Revoke unused or exposed tokens from your profile. There is a combined limit of **10 API and RSS tokens per account**. Deleting the account invalidates its tokens. Token management requires an interactive login session or the server admin key.

Single-user mode does not require a credential and does not issue these tokens. Network access to a single-user instance grants access to its API.

## Server admin key

The optional admin key grants full API access to the server and every account’s library. It is unset by default. In **Settings → Main → Server**, select **Generate** below **Port**. Copy the key before leaving the page or selecting **Done**. The server stores only its hash and revocation ID. Select **Revoke** to invalidate it immediately.

To supply your own key, set `ytdl_admin_api_key` to a high-entropy value without whitespace and restart the server. Settings shows that the environment manages the key. Read or rotate its value in the deployment environment. While it is set, any previously generated key is inactive. Removing the variable and restarting restores that generated key, if one exists.

Send the admin key in the same `Authorization: Bearer <key>` header as a profile token. In multi-user mode, account-scoped operations default to the `admin` library. Add `?library=<account uid>` to read or write a specific account’s library, including private libraries. For example, a request to `POST /api/getAllFiles?library=alice` with an empty JSON object lists Alice’s files. Single-user mode continues to serve its one library without requiring authentication.

To keep a copy of the library in step, such as a media server's, call `GET /api/getLibraryHash` with the admin key. It returns `{"hash": "..."}`, which changes whenever any account's files, playlists or subscriptions change, or an account's name or library sharing does. View counts, favorites and subscription refresh progress do not change it. Read the catalog again only when the hash differs from the last one you saw.

## Examples

Set `YTDL_API_TOKEN` in your shell to your token. Replace the sample media URL with a real supported URL:

```bash
curl --fail-with-body -X POST 'https://media.example.com/api/tomp4' \
  -H "Authorization: Bearer ${YTDL_API_TOKEN}" \
  -H 'Content-Type: application/json' \
  --data '{"url":"https://example.com/media-page"}'
```

For audio, use `/api/tomp3`. To list the video library:

```bash
curl --fail-with-body -X POST 'https://media.example.com/api/getMp4s' \
  -H "Authorization: Bearer ${YTDL_API_TOKEN}" \
  -H 'Content-Type: application/json' \
  --data '{}'
```

Each endpoint checks the permissions of the account that issued the profile token.

For chat apps and agents, the [MCP server](mcp.md) offers library search and download management with one of these tokens.

## Endpoint reference

Enable API documentation under **Settings → Extra**, or set `ytdl_enable_documentation_api: 'true'`, and **restart**. Your instance serves the interactive reference at `/docs` and its OpenAPI document at `/openapi.yaml`.

The repository's [OpenAPI specification](https://github.com/voc0der/ytdl-material/blob/main/Public%20API%20v1.yaml) describes request bodies and responses, including media streaming and subtitle endpoints. Check the reference matching your running version before building against an endpoint.

## Migrating old clients

The old shared API key and `?apiKey=...` authentication are retired. Remove that query parameter and configure a Bearer token for the intended user. Do not substitute `?token=...` or an RSS token for ordinary API authentication.

| Response | What to check |
| --- | --- |
| `401` | Missing, malformed, revoked, or invalid token; verify the proxy forwards Authorization |
| `403` | Account permission, administrator requirement, or endpoint-specific restriction |
| `404` at `/docs` | API documentation disabled, missing spec, or restart still required |
| `429` | The app's request limiter; reduce request frequency and inspect proxy trust configuration |

Browser share links authorize only the shared file or playlist routes. They are not general API credentials.
