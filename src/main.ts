import { enableProdMode } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';

import { environment } from './environments/environment';

import { loadTranslations } from '@angular/localize';

import { legacyDownloadLink } from './app/utils/legacy-download-link';

if (environment.production) {
  enableProdMode();
}

// Before the router reads the address, so the download also survives a trip through sign-in.
const download_link = legacyDownloadLink(window.location.href);
if (download_link) {
  history.replaceState(history.state, '', download_link);
}

// The app is imported only after translations load, so any $localize evaluated while its
// modules initialize already sees the selected locale.
function bootstrap() {
  Promise.all([import('./app/app.component'), import('./app/app.config')])
    .then(([{ AppComponent }, { appConfig }]) => bootstrapApplication(AppComponent, appConfig))
    .catch(err => console.error(err));
}

const locale = localStorage.getItem('locale');
if (!locale) {
  localStorage.setItem('locale', 'en');
}
if (locale && locale !== 'en') {
  fetch(`./assets/i18n/messages.${locale}.json`)
    .then(res => res.json())
    .then(data => loadTranslations(data as any))
    .catch(() => undefined)
    .then(() => bootstrap());
} else {
  bootstrap();
}
