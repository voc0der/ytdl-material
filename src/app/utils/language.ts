// The language the interface is shown in. One picked in the profile dialog is kept in the
// browser and wins; until then the browser follows the server's, set under Settings >
// Appearance or with ytdl_default_language, including one changed later.

const STORAGE_KEY = 'locale';
const FALLBACK_LANGUAGE = 'en';

let serverLanguage = FALLBACK_LANGUAGE;

export function currentLanguage(): string {
  return localStorage.getItem(STORAGE_KEY) || serverLanguage;
}

export function pickLanguage(language: string): void {
  localStorage.setItem(STORAGE_KEY, language);
}

// Runs before the app is imported, so the config is read here rather than from PostsService.
// A browser with a language of its own has nothing to ask the server.
export async function resolveLanguage(config_url: string): Promise<string> {
  if (!localStorage.getItem(STORAGE_KEY)) serverLanguage = await fetchServerLanguage(config_url);
  return currentLanguage();
}

async function fetchServerLanguage(config_url: string): Promise<string> {
  try {
    const body = await (await fetch(config_url)).json();
    // The server wraps the config; the development asset is the config itself.
    const language = (body?.config_file ?? body)?.YtdlMaterial?.Themes?.default_language;
    return typeof language === 'string' && language ? language : FALLBACK_LANGUAGE;
  } catch {
    return FALLBACK_LANGUAGE;
  }
}
