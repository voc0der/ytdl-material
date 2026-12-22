import { serverLink, shareLink, shareLinkAt, shareLinkBetween } from './share-link';

describe('shareLink', () => {
  it('puts the link at the root, beside the API', () => {
    expect(shareLink('https://media.example.com/api/', 'AbCdEf12345')).toBe('https://media.example.com/s/AbCdEf12345');
    // The development server, where the API is on the backend's own port.
    expect(shareLink('http://localhost:17442/api/', 'AbCdEf12345')).toBe('http://localhost:17442/s/AbCdEf12345');
  });

  it('makes an address of a link the server gives as a path', () => {
    expect(serverLink('https://media.example.com/api/', 's/burn/AbC')).toBe('https://media.example.com/s/burn/AbC');
    // Served under a folder by a reverse proxy.
    expect(serverLink('https://example.com/media/api/', 's/burn/AbC')).toBe('https://example.com/media/s/burn/AbC');
  });

  it('opens at a time in whole seconds, and from the start at none', () => {
    const link = 'https://media.example.com/s/AbCdEf12345';
    expect(shareLinkAt(link, 90.7)).toBe(`${link}?t=90`);
    expect(shareLinkAt(link, 0.4)).toBe(link);
  });

  it('plays only a part, from one whole second to another', () => {
    const link = 'https://media.example.com/s/AbCdEf12345';
    expect(shareLinkBetween(link, 815.7, 895.2)).toBe(`${link}?t=815&end=895`);
    // A part from the very start needs no start time.
    expect(shareLinkBetween(link, 0.4, 895.2)).toBe(`${link}?end=895`);
  });
});
