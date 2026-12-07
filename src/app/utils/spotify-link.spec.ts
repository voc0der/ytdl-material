import { isSpotifyPlaylistLink, spotifyPlaylistId } from './spotify-link';

describe('spotifyPlaylistId', () => {
  const id = '37i9dQZF1DXcBWIGoYBM5M';

  it('reads every form of link to a playlist that the server does', () => {
    for (const link of [
      `https://open.spotify.com/playlist/${id}`,
      `https://open.spotify.com/playlist/${id}?si=abc123`,
      `https://open.spotify.com/intl-de/playlist/${id}`,
      `https://open.spotify.com/embed/playlist/${id}`,
      `https://open.spotify.com/user/someone/playlist/${id}`,
      `open.spotify.com/playlist/${id}`,
      ` spotify:playlist:${id} `,
      `spotify:user:someone:playlist:${id}`
    ]) {
      expect(spotifyPlaylistId(link), link).toBe(id);
    }
  });

  it('turns down anything else', () => {
    for (const link of [
      `https://open.spotify.com/album/${id}`,
      `https://open.spotify.com/track/${id}`,
      `https://example.com/playlist/${id}`,
      `https://open.spotify.com.example.com/playlist/${id}`,
      'https://open.spotify.com/playlist/short',
      'https://www.youtube.com/playlist?list=PL123',
      '',
      null
    ]) {
      expect(isSpotifyPlaylistLink(link), String(link)).toBe(false);
    }
  });
});
