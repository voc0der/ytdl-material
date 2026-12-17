import { enableProdMode } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';

import { environment } from './environments/environment';

import { loadTranslations } from '@angular/localize';

import { resolveLanguage } from './app/utils/language';

if (environment.production) {
  enableProdMode();
}

// The app is imported only after translations load, so any $localize evaluated while its
// modules initialize already sees the selected locale.
function bootstrap() {
  Promise.all([import('./app/app.component'), import('./app/app.config')])
    .then(([{ AppComponent }, { appConfig }]) => bootstrapApplication(AppComponent, appConfig))
    .catch(err => console.error(err));
}

async function translate() {
  const language = await resolveLanguage(environment.production ? './api/config' : './assets/default.json');
  if (language === 'en') return;
  const catalog = await fetch(`./assets/i18n/messages.${language}.json`);
  loadTranslations(await catalog.json());
}

translate()
  .catch(() => undefined)
  .then(() => bootstrap());
