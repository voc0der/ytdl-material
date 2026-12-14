import { configuredAutoTheater, configuredLibraryPageSize, parseLibraryPageSize } from './ux-defaults';

describe('the appearance defaults an administrator sets', () => {
  it('reads a library page size given as a number or as the text an environment variable saves', () => {
    expect(parseLibraryPageSize(25)).toBe(25);
    expect(parseLibraryPageSize('25')).toBe(25);
    expect(parseLibraryPageSize(' 250 ')).toBe(250);
    expect(parseLibraryPageSize('auto')).toBe('auto');
    expect(parseLibraryPageSize('Auto')).toBe('auto');
  });

  it('refuses a page size the library does not offer', () => {
    for (const value of [7, '7', '', '  ', '10abc', 'infinite', null, undefined, true, {}, [10]]) {
      expect(parseLibraryPageSize(value)).toBeNull();
    }
  });

  it('falls back to ten a page without a usable setting', () => {
    expect(configuredLibraryPageSize(null)).toBe(10);
    expect(configuredLibraryPageSize({})).toBe(10);
    expect(configuredLibraryPageSize({ Themes: { default_library_page_size: 'lots' } })).toBe(10);
    expect(configuredLibraryPageSize({ Themes: { default_library_page_size: '100' } })).toBe(100);
  });

  it('turns auto theater on only when the setting is on', () => {
    expect(configuredAutoTheater({ Themes: { default_auto_theater: true } })).toBe(true);
    expect(configuredAutoTheater({ Themes: { default_auto_theater: false } })).toBe(false);
    expect(configuredAutoTheater({ Themes: {} })).toBe(false);
    expect(configuredAutoTheater(null)).toBe(false);
  });
});
