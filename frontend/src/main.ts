// Benign browser notice (chart auto-resize); not an app error, keep it out of the console error log.
window.addEventListener('error', (e) => {
  if (typeof e.message === 'string' && e.message.startsWith('ResizeObserver loop')) e.stopImmediatePropagation();
});

import { bootstrapApplication } from '@angular/platform-browser';
import { appConfig } from './app/app.config';
import { App } from './app/app';

bootstrapApplication(App, appConfig)
  .catch((err) => console.error(err));
