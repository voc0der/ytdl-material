import { isSyncableYouTubePlaylist, isYouTubeMix, youtubePlaylistId } from './youtube-playlist-link';

describe('youtube-playlist-link', () => {
  it('finds the playlist in the links the server reads', () => {
    expect(youtubePlaylistId('https://www.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI')).toBe('PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI');
    expect(youtubePlaylistId('youtube.com/watch?v=abcdefghijk&list=PLx_1-a')).toBe('PLx_1-a');
    expect(youtubePlaylistId('https://music.youtube.com/playlist?list=OLAK5uy_abc')).toBe('OLAK5uy_abc');
    expect(youtubePlaylistId('https://m.youtube.com/playlist?list=PLabc')).toBe('PLabc');
    expect(youtubePlaylistId('https://youtu.be/abcdefghijk?list=WL')).toBe('WL');
  });

  it('turns down anything else', () => {
    for (const link of [
      'https://www.youtube.com/watch?v=abcdefghijk',
      'https://www.youtube.com.example.com/playlist?list=PLabc',
      'javascript:alert(1)//youtube.com/?list=PLabc',
      'ftp://www.youtube.com/playlist?list=PLabc',
      'https://www.youtube.com/playlist?list=PL%20abc',
      'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
      '',
      null
    ]) {
      expect(youtubePlaylistId(link as string)).toBeNull();
    }
  });

  it('tells a Mix, which changes every time, from YouTube Music\'s curated playlists', () => {
    expect(isYouTubeMix('RDfOT0BUpITw8')).toBe(true);
    expect(isYouTubeMix('RDMMfOT0BUpITw8')).toBe(true);
    expect(isYouTubeMix('RDCLAK5uy_kmPRjHDECIcuVwnKsx2Ng7fyNgFKWNJFs')).toBe(false);
    expect(isYouTubeMix('PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI')).toBe(false);
    expect(isSyncableYouTubePlaylist('https://www.youtube.com/watch?v=fOT0BUpITw8&list=RDfOT0BUpITw8')).toBe(false);
    expect(isSyncableYouTubePlaylist('https://www.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI')).toBe(true);
  });
});
