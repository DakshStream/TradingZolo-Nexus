import { config, MAX_SYMBOLS } from './config.js';
import { fetchQuotes } from './market.js';
import { isPollWindow } from './market-hours.js';

/** symbol -> latest quote, and when we fetched it */
export const latest = new Map();
const fetchedAt = new Map();

/** ws -> Set(symbols it watches). Nothing is polled unless someone is connected. */
const subs = new Map();

const CLOSED_POLL_MS = 60_000;
const FRESH_MS = 20_000;

export function subscribe(ws, symbols) {
  subs.set(ws, new Set(symbols.slice(0, MAX_SYMBOLS)));
}
export function unsubscribe(ws) {
  subs.delete(ws);
}

/** Quotes for `symbols`, using the poller's cache when fresh, fetching only what is missing/stale. */
export async function quotesFor(symbols) {
  const now = Date.now();
  const stale = symbols.filter((s) => !latest.has(s) || now - (fetchedAt.get(s) ?? 0) > FRESH_MS);
  if (stale.length) {
    for (const q of await fetchQuotes(stale)) store(q);
  }
  return symbols.map((s) => latest.get(s)).filter(Boolean);
}

function store(q) {
  if (q.price == null) return false;
  const prev = latest.get(q.symbol);
  latest.set(q.symbol, q);
  fetchedAt.set(q.symbol, Date.now());
  return !prev || prev.price !== q.price || prev.time !== q.time;
}

/** Polls the union of all connected clients' symbols; fast in market hours, 1/min otherwise. */
export function startPoller(sendQuote) {
  let busy = false;
  let timer;

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const wanted = new Set();
      for (const set of subs.values()) for (const s of set) wanted.add(s);
      if (wanted.size) {
        for (const q of await fetchQuotes([...wanted])) {
          if (!store(q)) continue;
          for (const [ws, set] of subs) if (set.has(q.symbol)) sendQuote(ws, q);
        }
      }
    } catch (e) {
      console.error('[poller]', e.message);
    } finally {
      busy = false;
    }
  };

  const loop = async () => {
    await tick();
    timer = setTimeout(loop, isPollWindow() ? config.pollMs : CLOSED_POLL_MS);
  };
  loop();

  return { poke: tick, stop: () => clearTimeout(timer) };
}
