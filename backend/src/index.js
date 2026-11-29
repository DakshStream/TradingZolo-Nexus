import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import { WebSocketServer } from 'ws';
import { config, RANGES, SYMBOL_RE, MAX_SYMBOLS } from './config.js';
import { getCandles, searchSymbols, resolveSymbol, getNews } from './market.js';
import { startPoller, subscribe, unsubscribe, quotesFor } from './poller.js';
import { initUsers, checkLogin, signToken, verifyToken, requireAuth, rateLimiter } from './auth.js';

const app = express();
app.set('trust proxy', 1); // Render terminates TLS in front of us
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});
app.use(cors({ origin: config.corsOrigin.split(',') }));
app.use(express.json({ limit: '10kb' }));

const wrap = (fn) => (req, res, next) => fn(req, res).catch(next);
const bad = (res, msg) => res.status(400).json({ error: msg });
const isSymbol = (s) => typeof s === 'string' && SYMBOL_RE.test(s);
const cleanSymbols = (v) => [...new Set((Array.isArray(v) ? v : []).filter(isSymbol))].slice(0, MAX_SYMBOLS);

// ---------- public ----------
app.get('/api/health', (_req, res) => res.json({ ok: true }));

app.post('/api/login', rateLimiter(10, 60_000), wrap(async (req, res) => {
  const username = await checkLogin(req.body?.username, req.body?.password);
  if (!username) return res.status(401).json({ error: 'wrong username or password' });
  res.json({ token: signToken(username), username });
}));

// ---------- authenticated (stateless: no per-user data lives on the server) ----------
const api = express.Router();
api.use(requireAuth);
const limited = rateLimiter(120, 60_000);
api.use(limited);

api.get('/me', (req, res) => res.json({ username: req.user.username }));

api.get('/search', wrap(async (req, res) => {
  const q = String(req.query.q ?? '').trim().slice(0, 60);
  if (q.length < 2) return res.json([]);
  try {
    res.json(await searchSymbols(q));
  } catch (e) {
    console.error('[search]', e.message);
    res.status(502).json({ error: 'search unavailable, try again' });
  }
}));

/** Verify a symbol exists upstream; returns trusted name/kind + a first quote. Used by "add to watchlist". */
api.get('/resolve/:symbol', wrap(async (req, res) => {
  if (!isSymbol(req.params.symbol)) return bad(res, 'invalid symbol');
  let info;
  try {
    info = await resolveSymbol(req.params.symbol);
  } catch (e) {
    console.error('[resolve]', e.message);
    return res.status(502).json({ error: 'could not verify symbol, try again' });
  }
  if (!info) return res.status(404).json({ error: 'symbol not found' });
  res.json({ symbol: info.symbol, name: info.name, kind: info.kind, quote: info.quote });
}));

/** Snapshot quotes for the symbols the client watches (live updates then come over the WebSocket). */
api.get('/quotes', wrap(async (req, res) => {
  const symbols = cleanSymbols(String(req.query.symbols ?? '').split(','));
  if (!symbols.length) return res.json([]);
  try {
    res.json(await quotesFor(symbols));
  } catch (e) {
    console.error('[quotes]', e.message);
    res.status(502).json({ error: 'quotes unavailable, try again' });
  }
}));

api.get('/candles/:symbol', wrap(async (req, res) => {
  const { symbol } = req.params;
  const range = String(req.query.range ?? '1D').toUpperCase();
  if (!isSymbol(symbol)) return bad(res, 'invalid symbol');
  if (!RANGES[range]) return bad(res, 'bad range');
  res.json({ symbol, range, ...(await getCandles(symbol, range)) });
}));

api.get('/news/:symbol', wrap(async (req, res) => {
  const { symbol } = req.params;
  if (!isSymbol(symbol)) return bad(res, 'invalid symbol');
  const name = String(req.query.name ?? symbol).slice(0, 80);
  try {
    res.json(await getNews(symbol, name));
  } catch (e) {
    console.error('[news]', e.message);
    res.json([]);
  }
}));

app.use('/api', api);
app.use('/api', (_req, res) => res.status(404).json({ error: 'not found' }));

// ---------- static UI (production: one free web service serves everything) ----------
const indexHtml = path.join(config.staticDir, 'index.html');
if (fs.existsSync(indexHtml)) {
  app.use(express.static(config.staticDir, { maxAge: '1h', index: false }));
  app.get('/{*splat}', (_req, res) => res.sendFile(indexHtml));
  console.log(`[ui] serving ${config.staticDir}`);
} else if (config.prod) {
  console.warn(`[ui] ${config.staticDir} not found; API only`);
}

app.use((err, _req, res, _next) => {
  console.error('[api]', err.message);
  res.status(err.status ?? 500).json({ error: err.status ? err.message : 'server error' });
});

// ---------- websocket ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  const user = url.pathname === '/ws' ? verifyToken(url.searchParams.get('token')) : null;
  if (!user) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.user = user;
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => {});
    ws.on('close', () => unsubscribe(ws));
    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg?.type !== 'subscribe') return;
      const symbols = cleanSymbols(msg.symbols);
      subscribe(ws, symbols);
      try {
        for (const q of await quotesFor(symbols)) sendQuote(ws, q);
      } catch (e) {
        console.error('[ws subscribe]', e.message);
      }
    });
  });
});

function sendQuote(ws, q) {
  if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'quote', data: q }));
}

// drop dead connections (also keeps Render's proxy from idling the socket out)
const heartbeat = setInterval(() => {
  for (const c of wss.clients) {
    if (!c.isAlive) { c.terminate(); continue; }
    c.isAlive = false;
    c.ping();
  }
}, 30_000);

await initUsers();
const poller = startPoller(sendQuote);
server.listen(config.port, () => console.log(`[api] http://localhost:${config.port}  ws:/ws`));

const shutdown = () => {
  clearInterval(heartbeat);
  poller.stop();
  for (const c of wss.clients) c.terminate();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
