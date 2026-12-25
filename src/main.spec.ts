// The entry point starts the app as soon as it is loaded, so each start is a load of its own,
// with Angular's side of it stood in for.
describe('Starting the app', () => {
  const angular = {bootstrapApplication: vi.fn(), loadTranslations: vi.fn(), enableProdMode: vi.fn()};
  const CATALOG = {locale: 'de', translations: {}};
  const config = {YtdlMaterial: {Themes: {default_language: 'de'}}};
  let fetch_mock: ReturnType<typeof vi.fn>;

  async function start(production = false) {
    vi.resetModules();
    const { environment } = await import('./environments/environment');
    environment.production = production;
    await import('./main');
    // The app itself is imported only then, all of it.
    await vi.waitFor(() => expect(angular.bootstrapApplication).toHaveBeenCalledOnce(), 20000);
  }

  beforeEach(() => {
    localStorage.clear();
    vi.doMock('@angular/core', async original => ({...await original<object>(), enableProdMode: angular.enableProdMode}));
    vi.doMock('@angular/localize', async original => ({...await original<object>(), loadTranslations: angular.loadTranslations}));
    vi.doMock('@angular/platform-browser', async original => ({...await original<object>(), bootstrapApplication: angular.bootstrapApplication}));
    angular.bootstrapApplication.mockReset().mockResolvedValue(undefined);
    angular.loadTranslations.mockReset();
    angular.enableProdMode.mockReset();
    fetch_mock = vi.fn(async (url: string) => ({json: async () => url.includes('i18n') ? CATALOG : config}));
    vi.stubGlobal('fetch', fetch_mock);
  });

  afterEach(() => {
    vi.doUnmock('@angular/core');
    vi.doUnmock('@angular/localize');
    vi.doUnmock('@angular/platform-browser');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('loads the server\'s language before the app, so the app starts already translated', async () => {
    angular.loadTranslations.mockImplementation(() => expect(angular.bootstrapApplication).not.toHaveBeenCalled());
    await start();
    expect(fetch_mock.mock.calls.map(([url]) => url)).toEqual(['./assets/default.json', './assets/i18n/messages.de.json']);
    expect(angular.loadTranslations).toHaveBeenCalledExactlyOnceWith(CATALOG);
    expect(angular.enableProdMode).not.toHaveBeenCalled();
    const [component, options] = angular.bootstrapApplication.mock.lastCall;
    expect(component.name).toMatch(/^_?AppComponent\d*$/);
    expect(options.providers.length).toBeGreaterThan(0);
  });

  it('asks the server itself for its language in production, and has nothing to load for English', async () => {
    fetch_mock.mockResolvedValue({json: async () => ({config_file: {YtdlMaterial: {Themes: {default_language: 'en'}}}, success: true})});
    await start(true);
    expect(angular.enableProdMode).toHaveBeenCalledOnce();
    expect(fetch_mock.mock.calls).toEqual([['./api/config']]);
    expect(angular.loadTranslations).not.toHaveBeenCalled();
  });

  it('starts in English when the translations cannot be loaded, and logs why the app could not start', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetch_mock.mockImplementation(async (url: string) => {
      if (url.includes('i18n')) throw new TypeError('Failed to fetch');
      return {json: async () => config};
    });
    const failure = new Error('No <app-root> on the page');
    angular.bootstrapApplication.mockRejectedValue(failure);
    await start();
    expect(angular.loadTranslations).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(failure));
  });
});
