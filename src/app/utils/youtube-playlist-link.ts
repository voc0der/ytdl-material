const YOUTUBE_HOSTS = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'];

/**
 * The playlist id in a YouTube or YouTube Music link with a list= parameter, whether it opens the
 * playlist or a video in it, or null for anything else. The same links the server reads.
 */
export function youtubePlaylistId(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!YOUTUBE_HOSTS.includes(url.hostname.toLowerCase())) return null;
  const id = url.searchParams.get('list');
  return id && /^[A-Za-z0-9_-]{2,64}$/.test(id) ? id : null;
}

/**
 * A Mix is made for whoever opens it and changes every time, so it cannot be synced and is
 * downloaded once instead. YouTube Music's curated playlists start with RDCLAK and stay put.
 */
export function isYouTubeMix(playlist_id: string | null | undefined): boolean {
  return typeof playlist_id === 'string' && playlist_id.startsWith('RD') && !playlist_id.startsWith('RDCLAK');
}

/** A YouTube playlist that can be synced: any link with one in it, except a Mix. */
export function isSyncableYouTubePlaylist(raw: string): boolean {
  const id = youtubePlaylistId(raw);
  return id !== null && !isYouTubeMix(id);
}
