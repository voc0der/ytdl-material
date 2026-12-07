/**
 * The playlist id in a link to a Spotify playlist, or null for anything else. The same links the
 * server reads: open.spotify.com with or without a market (/intl-de/), an embed link, the older
 * /user/NAME/playlist/ form, and spotify: URIs.
 */
export function spotifyPlaylistId(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  const uri = value.match(/^spotify:(?:user:[^:\s]+:)?playlist:([A-Za-z0-9]{22})$/);
  if (uri) return uri[1];

  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase();
  if (host !== 'open.spotify.com' && host !== 'play.spotify.com') return null;

  const segments = url.pathname.split('/').filter(Boolean);
  const playlist_index = segments.lastIndexOf('playlist');
  const id = playlist_index === -1 ? null : segments[playlist_index + 1];
  return id && /^[A-Za-z0-9]{22}$/.test(id) ? id : null;
}

export function isSpotifyPlaylistLink(raw: string): boolean {
  return spotifyPlaylistId(raw) !== null;
}
