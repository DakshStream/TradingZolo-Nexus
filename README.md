# TradingZolo

Live Indian market charts (Nifty 50, Bank Nifty, Sensex, Nifty IT, India VIX + stocks) with watchlist, price alerts,
portfolio P&L, news and indicators (volume, SMA, EMA, RSI). **No database, no Docker**: free to host.

- **Frontend**: Angular + TradingView `lightweight-charts`
- **Backend**: Node.js (Express 5, `ws`, `yahoo-finance2`). One process serves the API, the WebSocket and the built UI.
- **Login**: up to 3 users, defined by the `APP_USERS` environment variable.
- **Your data** (watchlist, alerts, holdings) is stored **in your browser**, separately per user. Clearing browser data
  clears it. Alerts are checked while the tab is open.
- **Two views**: *Simple* (watchlist, price, chart, alerts) and *Detailed* (search, indicators, portfolio, news, shortcuts).

## Run locally
```
cd backend  && npm install && npm start      # API :3000, WS /ws
cd frontend && npm install && npm start      # http://localhost:4200
```
Dev logins (local only): `dev1/dev-only-pass1`, `dev2/dev-only-pass2`, `dev3/dev-only-pass3`. Production never uses these; set `APP_USERS` in Render instead.

## Deploy on Render (free, no Docker)
1. Push this folder to a GitHub repo (repo root = the folder containing `render.yaml`).
2. Render dashboard -> **New -> Blueprint** -> pick the repo. It reads `render.yaml`:
   - Build command: `npm run build` (builds the Angular UI, installs backend packages)
   - Start command: `npm start`
3. When asked, set `APP_USERS` to e.g. `alice:StrongPass1,bob:StrongPass2` (max 3 users, passwords 8+ characters).
   `AUTH_SECRET` is generated for you.
4. Open the `https://<name>.onrender.com` URL.

**Without the Blueprint** (New -> Web Service): Runtime `Node`, Build Command `npm run build`, Start Command `npm start`,
plan Free, Health Check Path `/api/health`, and add the environment variables `NODE_ENV=production`, `AUTH_SECRET`
(any random 20+ characters) and `APP_USERS`.

Free tier notes: the service sleeps after ~15 min without traffic (first load then takes ~1 min), with 750 hours/month.
Prices come from unofficial Yahoo Finance and may be delayed ~15 min. Not for trading decisions.

## Environment variables
| Variable | Default | Notes |
|---|---|---|
| `NODE_ENV` | | `production` enforces `AUTH_SECRET` (16+ chars) and `APP_USERS` (passwords 8+ chars) |
| `APP_USERS` | dev demo users | `user:pass,user2:pass2`, max 3 |
| `AUTH_SECRET` | dev value | signs login tokens |
| `PORT` | 3000 | Render sets this |
| `POLL_MS` | 5000 | quote refresh during market hours |
| `CORS_ORIGIN` | `http://localhost:4200` | only needed if the UI is hosted on a different origin |

## Keyboard shortcuts (Detailed view)
`1`-`6` range, `J`/`K` next/prev stock, `/` search, `C` candles/line, `T` theme, `?` help.
