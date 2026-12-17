import { currentLanguage, pickLanguage, resolveLanguage } from './language';

describe('the language the interface starts in', () => {
  const answer = (body: unknown) => {
    const fetched = vi.fn().mockResolvedValue({ json: async () => body });
    vi.stubGlobal('fetch', fetched);
    return fetched;
  };
  const server = (default_language?: unknown) => answer({ config_file: { YtdlMaterial: { Themes: { default_language } } } });

  beforeEach(() => localStorage.removeItem('locale'));

  afterEach(() => {
    localStorage.removeItem('locale');
    vi.unstubAllGlobals();
  });

  it('follows the server, without saving its language as a choice made in the browser', async () => {
    const fetched = server('de');

    expect(await resolveLanguage('./api/config')).toBe('de');
    expect(fetched).toHaveBeenCalledWith('./api/config');
    expect(currentLanguage()).toBe('de');
    expect(localStorage.getItem('locale')).toBeNull();

    server('fr');
    expect(await resolveLanguage('./api/config')).toBe('fr');
  });

  it('keeps the language picked in the browser, English included, and does not ask the server', async () => {
    for (const language of ['en', 'nl']) {
      const fetched = server('de');
      pickLanguage(language);

      expect(await resolveLanguage('./api/config')).toBe(language);
      expect(currentLanguage()).toBe(language);
      expect(fetched).not.toHaveBeenCalled();
    }
  });

  it('reads the development config, which is not wrapped', async () => {
    answer({ YtdlMaterial: { Themes: { default_language: 'es' } } });

    expect(await resolveLanguage('./assets/default.json')).toBe('es');
  });

  it('is English when the server names no language or cannot be reached', async () => {
    for (const language of [undefined, null, '', 7]) {
      server(language);
      expect(await resolveLanguage('./api/config')).toBe('en');
    }
    for (const body of [null, {}, { config_file: null, success: false }]) {
      answer(body);
      expect(await resolveLanguage('./api/config')).toBe('en');
    }
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    expect(await resolveLanguage('./api/config')).toBe('en');
  });
});
