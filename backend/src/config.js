import path from 'node:path';
import { fileURLToPath } from 'node:url';

const prod = process.env.NODE_ENV === 'production';
const here = path.dirname(fileURLToPath(import.meta.url));

export const config = {
  prod,
  port: Number(process.env.PORT ?? 3000),
  pollMs: Number(process.env.POLL_MS ?? 5000),
  corsOrigin: process.env.CORS_ORIGIN ?? 'http://localhost:4200',
  // Auth. In production both MUST come from env vars (checked at startup).
  authSecret: process.env.AUTH_SECRET ?? (prod ? '' : 'dev-only-secret-change-me'),
  // "user:password,user2:password2" (max 3 users)
  appUsers: process.env.APP_USERS ?? (prod ? '' : 'dev1:dev-only-pass1,dev2:dev-only-pass2,dev3:dev-only-pass3'),
  // Built Angular app, served by this process in production (single free web service).
  staticDir: process.env.STATIC_DIR ?? path.resolve(here, '../../frontend/dist/frontend/browser'),
};

export const MAX_USERS = 3;
export const MAX_SYMBOLS = 60;

// UI range -> Yahoo params
export const RANGES = {
  '1D': { interval: '5m', sessions: 1 },
  '5D': { interval: '15m', sessions: 5 },
  '1M': { interval: '1d', days: 31 },
  '6M': { interval: '1d', days: 183 },
  '1Y': { interval: '1d', days: 366 },
  '5Y': { interval: '1wk', days: 1830 },
};

// Indian tickers only: ^INDEX, SYMBOL.NS, SYMBOL.BO
export const SYMBOL_RE = /^(\^[A-Z0-9]{2,20}|[A-Z0-9&-]{1,20}\.(NS|BO))$/;
