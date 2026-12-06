import { legacyDownloadLink } from './legacy-download-link';

describe('legacyDownloadLink', () => {
  // As the extension's popup built it from 0.4 until 1.3.3.
  const oldExtensionLink = (frontend_url: string, url: string, audio_only: boolean) =>
    frontend_url + '/#/home;url=' + encodeURIComponent(url) + ';audioOnly=' + audio_only;

  it('turns an old extension link into the download form at the same address', () => {
    const video = 'https://www.youtube.com/watch?v=tcPHuM2u1iQ&list=PL0;x=1';
    const link = new URL(legacyDownloadLink(oldExtensionLink('https://media.example/app', video, true)));
    expect(link.origin + link.pathname).toBe('https://media.example/app/');
    expect(link.hash).toBe('');
    expect(link.searchParams.get('url')).toBe(video);
    expect(link.searchParams.get('audioOnly')).toBe('true');
  });

  it('reads the link as the address bar shows it, not encoded', () => {
    const link = new URL(legacyDownloadLink('https://media.example/#/home;url=https://www.youtube.com/watch?v=tcPHuM2u1iQ;audioOnly=false'));
    expect(link.pathname).toBe('/');
    expect(link.searchParams.get('url')).toBe('https://www.youtube.com/watch?v=tcPHuM2u1iQ');
    expect(link.searchParams.get('audioOnly')).toBe('false');
  });

  it.each([
    'https://media.example/',
    'https://media.example/?url=https%3A%2F%2Fyoutu.be%2Fx&audioOnly=false',
    'https://media.example/#/home',
    'https://media.example/#/home;audioOnly=true',
    'https://media.example/#/player;uid=file-1',
    'https://media.example/login#oidc_token=abc&redirect=%2F',
    'https://media.example/#/home;url=%E0%A4%A;audioOnly=false'
  ])('leaves %s alone', href => {
    expect(legacyDownloadLink(href)).toBeNull();
  });
});
