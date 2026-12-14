// What an administrator sets under Settings > Appearance, or with ytdl_default_auto_theater and
// ytdl_default_library_page_size, for a browser that has not chosen for itself yet. A choice
// made in the browser is kept there and wins over these.

export type LibraryPageSize = 5 | 10 | 25 | 100 | 250 | 'auto';

export const LIBRARY_PAGE_SIZES: readonly LibraryPageSize[] = [5, 10, 25, 100, 250, 'auto'];
export const FALLBACK_LIBRARY_PAGE_SIZE: LibraryPageSize = 10;

// A setting from an environment variable is saved as the text it was given, so '25' is 25.
export function parseLibraryPageSize(value: unknown): LibraryPageSize | null {
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'auto') return 'auto';
    if (text === '') return null;
    value = Number(text);
  }
  return LIBRARY_PAGE_SIZES.includes(value as LibraryPageSize) ? value as LibraryPageSize : null;
}

export function configuredLibraryPageSize(config: unknown): LibraryPageSize {
  return parseLibraryPageSize(config?.['Themes']?.['default_library_page_size']) ?? FALLBACK_LIBRARY_PAGE_SIZE;
}

export function configuredAutoTheater(config: unknown): boolean {
  return config?.['Themes']?.['default_auto_theater'] === true;
}
