import YahooFinance from 'yahoo-finance2';
import { RANGES, SYMBOL_RE } from './config.js';

const yf = new YahooFinance({ suppressNotices: ['yahooSurvey'] });

export function toQuote(q) {
  return {
    symbol: q.symbol,
    price: q.regularMarketPrice,
    change: q.regularMarketChange,
    changePct: q.regularMarketChangePercent,
    open: q.regularMarketOpen,
    high: q.regularMarketDayHigh,
    low: q.regularMarketDayLow,
    prevClose: q.regularMarketPreviousClose,
    volume: q.regularMarketVolume,
    marketState: q.marketState,
    delayMin: q.exchangeDataDelayedBy ?? 0,
    high52: q.fiftyTwoWeekHigh,
    low52: q.fiftyTwoWeekLow,
    time: q.regularMarketTime ? new Date(q.regularMarketTime).getTime() : Date.now(),
  };
}

/**
 * Quotes. Yahoo's `quote` endpoint needs a cookie+crumb that Yahoo refuses (HTTP 429) for most cloud IPs such as
 * Render's, while `chart` keeps working. So: use `quote` only while it works, and when it fails back off from it
 * for a while and build every quote from `chart` data instead (price, day range, volume, 52-week range from meta;
 * previous close and open from the last two daily candles).
 */
let quoteBlockedUntil = 0;
const QUOTE_BACKOFF_MS = 10 * 60_000;

export async function fetchQuotes(symbols) {
  if (Date.now() >= quoteBlockedUntil) {
    try {
      const res = await yf.quote(symbols, {}, { validateResult: false });
      if (res.length) return res.map(toQuote);
    } catch (e) {
      quoteBlockedUntil = Date.now() + QUOTE_BACKOFF_MS;
      console.error(`[quotes] yahoo quote() failed (${e.message}); using chart data for ${QUOTE_BACKOFF_MS / 60000} min`);
    }
  }
  const out = await Promise.allSettled(symbols.map(quoteFromChart));
  const ok = out.filter((r) => r.status === 'fulfilled' && r.value).map((r) => r.value);
  if (!ok.length) {
    const why = out.find((r) => r.status === 'rejected')?.reason?.message ?? 'no data';
    throw new Error(`quotes unavailable (${why})`);
  }
  return ok;
}

const chartQuoteCache = new Map(); // symbol -> { q, at }
const CHART_QUOTE_TTL_MS = 12_000; // keeps Yahoo traffic low (<1 req/s for 10 symbols)
const CHART_QUOTE_STALE_MS = 10 * 60_000; // if Yahoo hiccups, serve the last good value this long

async function quoteFromChart(symbol) {
  const hit = chartQuoteCache.get(symbol);
  if (hit && Date.now() - hit.at < CHART_QUOTE_TTL_MS) return hit.q;
  try {
    const q = await buildChartQuote(symbol);
    if (q) chartQuoteCache.set(symbol, { q, at: Date.now() });
    return q;
  } catch (e) {
    if (hit && Date.now() - hit.at < CHART_QUOTE_STALE_MS) return hit.q;
    throw e;
  }
}

async function buildChartQuote(symbol) {
  const c = await yf.chart(symbol, { period1: new Date(Date.now() - 12 * 864e5), interval: '1d' }, { validateResult: false });
  const m = c.meta ?? {};
  const days = (c.quotes ?? []).filter((x) => x.close != null);
  const last = days.at(-1);
  const price = m.regularMarketPrice ?? last?.close;
  if (price == null) return null;
  // Is the last daily candle the session of the latest trade? (Before the first trade of a new day it is still yesterday's.)
  const tradeSec = m.regularMarketTime ? new Date(m.regularMarketTime).getTime() / 1000 : null;
  const lastIsLatestSession = !last || tradeSec == null || istDay(new Date(last.date).getTime() / 1000) === istDay(tradeSec);
  const prev = lastIsLatestSession ? (days.length > 1 ? days.at(-2) : null) : last;
  const prevClose = prev?.close ?? m.chartPreviousClose ?? price;
  const change = price - prevClose;
  const reg = m.currentTradingPeriod?.regular;
  const t = m.regularMarketTime ? new Date(m.regularMarketTime).getTime() : Date.now();
  const open = reg && Date.now() >= new Date(reg.start).getTime() && Date.now() <= new Date(reg.end).getTime();
  return {
    symbol: m.symbol ?? symbol,
    price,
    change,
    changePct: prevClose ? (change / prevClose) * 100 : 0,
    open: lastIsLatestSession ? (last?.open ?? price) : price,
    high: m.regularMarketDayHigh ?? (lastIsLatestSession ? last?.high : null) ?? price,
    low: m.regularMarketDayLow ?? (lastIsLatestSession ? last?.low : null) ?? price,
    prevClose,
    volume: m.regularMarketVolume ?? (lastIsLatestSession ? last?.volume : 0) ?? 0,
    marketState: open ? 'REGULAR' : 'CLOSED',
    delayMin: 0,
    high52: m.fiftyTwoWeekHigh,
    low52: m.fiftyTwoWeekLow,
    time: t,
  };
}

const IST_MS = 19_800_000;
const istDay = (sec) => Math.floor((sec * 1000 + IST_MS) / 864e5);

/** Intraday ranges show the last N trading sessions (works on weekends/holidays), not "last N x 24h". */
function lastSessions(rows, n) {
  const keep = new Set([...new Set(rows.map((r) => istDay(r.time)))].sort((a, b) => a - b).slice(-n));
  return rows.filter((r) => keep.has(istDay(r.time)));
}

export function getCandles(symbol, range) {
  return memo(`c:${symbol}:${range}`, range === '1D' || range === '5D' ? 30_000 : 5 * 60_000, () => fetchCandles(symbol, range));
}

async function fetchCandles(symbol, range) {
  const cfg = RANGES[range];
  if (!cfg) throw Object.assign(new Error('bad range'), { status: 400 });
  const lookbackDays = cfg.sessions ? cfg.sessions * 2 + 5 : cfg.days;
  const since = new Date(Date.now() - lookbackDays * 864e5);
  const finish = (rows, source) => {
    const out = cfg.sessions ? lastSessions(rows, cfg.sessions) : rows;
    if (!out.length) throw Object.assign(new Error('no data for this symbol/range'), { status: 502 });
    return { interval: cfg.interval, candles: out, source };
  };
  try {
    const c = await yf.chart(symbol, { period1: since, interval: cfg.interval }, { validateResult: false });
    const rows = c.quotes
      .filter((q) => q.open != null && q.close != null)
      .map((q) => ({
        time: Math.floor(new Date(q.date).getTime() / 1000),
        open: q.open, high: q.high, low: q.low, close: q.close, volume: q.volume ?? 0,
      }));
    return finish(rows, 'live');
  } catch (e) {
    if (e.status) throw e;
    console.error('[yahoo] chart failed:', e.message);
    throw Object.assign(new Error('chart data unavailable, try again'), { status: 502 });
  }
}

const cache = new Map();
async function memo(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return hit.v;
  const v = await fn();
  cache.set(key, { v, exp: Date.now() + ttlMs });
  if (cache.size > 500) for (const [k, e] of cache) if (e.exp < Date.now()) cache.delete(k);
  return v;
}

const kindOf = (q) => (q.quoteType === 'INDEX' ? 'index' : 'stock');

/** Indian listings only (NSE / BSE equities + indices). */
export function searchSymbols(query) {
  return memo(`s:${query.toLowerCase()}`, 60_000, async () => {
    const r = await yf.search(query, { quotesCount: 15, newsCount: 0 }, { validateResult: false });
    return (r.quotes ?? [])
      .filter((q) => q.symbol && SYMBOL_RE.test(q.symbol) && ['EQUITY', 'INDEX', 'ETF'].includes(q.quoteType))
      .slice(0, 10)
      .map((q) => ({
        symbol: q.symbol,
        name: q.shortname ?? q.longname ?? q.symbol,
        exchange: q.exchDisp ?? (q.symbol.endsWith('.BO') ? 'BSE' : 'NSE'),
        kind: kindOf(q),
      }));
  });
}

/** Verify a symbol really exists upstream and return trusted name/kind (never trust the client). */
export async function resolveSymbol(symbol) {
  if (!SYMBOL_RE.test(symbol)) return null;
  try {
    const [q] = await yf.quote([symbol], {}, { validateResult: false });
    if (q && q.regularMarketPrice != null) {
      return { symbol: q.symbol, name: q.shortName ?? q.longName ?? q.symbol, kind: kindOf(q), quote: toQuote(q) };
    }
  } catch { /* quote() is blocked on some cloud IPs; fall through to chart data */ }
  const quote = await quoteFromChart(symbol).catch(() => null);
  if (!quote) return null;
  const c = await yf.chart(symbol, { period1: new Date(Date.now() - 5 * 864e5), interval: '1d' }, { validateResult: false });
  const m = c.meta ?? {};
  return { symbol: quote.symbol, name: m.shortName ?? m.longName ?? symbol, kind: m.instrumentType === 'INDEX' ? 'index' : 'stock', quote };
}

const decodeXml = (t) =>
  t.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
const tag = (xml, name) =>
  decodeXml(xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`))?.[1] ?? '').trim();

/** Company news from Google News RSS (Yahoo's own news is empty for NSE/BSE tickers). */
export function getNews(symbol, name) {
  return memo(`n:${symbol}`, 10 * 60_000, async () => {
    const clean = name.replace(/\b(ltd|limited|inc|corp)\.?$/i, '').trim();
    const q = encodeURIComponent(symbol.startsWith('^') ? `${clean} India market` : `${clean} share price`);
    const res = await fetch(`https://news.google.com/rss/search?q=${q}&hl=en-IN&gl=IN&ceid=IN:en`, {
      headers: { 'user-agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`news ${res.status}`);
    const xml = await res.text();
    const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)]
      .map((m) => {
        const it = m[1];
        const publisher = tag(it, 'source');
        let title = tag(it, 'title');
        if (publisher && title.endsWith(` - ${publisher}`)) title = title.slice(0, -publisher.length - 3);
        return { title, publisher, link: tag(it, 'link'), time: Date.parse(tag(it, 'pubDate')) || 0, thumb: null };
      })
      .filter((n) => n.title && /^https:\/\//.test(n.link))
      .sort((a, b) => b.time - a.time);
    // keep headlines that actually mention the company; fall back to everything if too few match
    const word = clean.split(/\s+/)[0].toLowerCase();
    const onTopic = items.filter((n) => n.title.toLowerCase().includes(word));
    return (onTopic.length >= 3 ? onTopic : items).slice(0, 12);
  });
}
