import { inject, Injectable, signal, computed, DestroyRef } from '@angular/core';
import { HttpClient, HttpInterceptorFn } from '@angular/common/http';
import { catchError, map, of, tap, throwError } from 'rxjs';
import {
  Alert, CandleResponse, Holding, NewsItem, Quote, Range, SearchHit, SymbolInfo, WsMessage,
} from './models';

// dev: Angular on :4200 talks to the API on :3000. Deployed: same origin (API serves the UI).
const DEV = location.port === '4200';
const ORIGIN = DEV ? `${location.protocol}//${location.hostname}:3000` : location.origin;
const API = `${ORIGIN}/api`;
const WS = `${ORIGIN.replace(/^http/, 'ws')}/ws`;

const TOKEN_KEY = 'tz.token';
const USER_KEY = 'tz.user';
const MAX_WATCHLIST = 40;
const MAX_ALERTS = 100;
const MAX_HOLDINGS = 50;

/** Starter watchlist for a user who has none yet. */
const DEFAULT_SYMBOLS: SymbolInfo[] = [
  { symbol: '^NSEI', name: 'Nifty 50', kind: 'index' },
  { symbol: '^NSEBANK', name: 'Bank Nifty', kind: 'index' },
  { symbol: '^BSESN', name: 'Sensex', kind: 'index' },
  { symbol: '^CNXIT', name: 'Nifty IT', kind: 'index' },
  { symbol: '^INDIAVIX', name: 'India VIX', kind: 'index' },
  { symbol: 'RELIANCE.NS', name: 'Reliance Industries', kind: 'stock' },
  { symbol: 'TCS.NS', name: 'TCS', kind: 'stock' },
  { symbol: 'HDFCBANK.NS', name: 'HDFC Bank', kind: 'stock' },
  { symbol: 'INFY.NS', name: 'Infosys', kind: 'stock' },
  { symbol: 'ICICIBANK.NS', name: 'ICICI Bank', kind: 'stock' },
];

/** Adds the bearer token to API calls; a 401 anywhere logs the user out. */
export const authInterceptor: HttpInterceptorFn = (req, next) => {
  const svc = inject(MarketService);
  const token = svc.token();
  const authed = token && req.url.startsWith(API) ? req.clone({ setHeaders: { Authorization: `Bearer ${token}` } }) : req;
  return next(authed).pipe(
    catchError((e) => {
      if (e.status === 401 && !req.url.endsWith('/login')) svc.logout('Session expired, please sign in again.');
      return throwError(() => e);
    }),
  );
};

export const errMsg = (e: any, fallback = 'Something went wrong') =>
  e?.error?.error ?? (e?.status === 0 ? 'Cannot reach server' : fallback);

/** Browser-side persistence, namespaced per user so 3 people on one device never mix data. */
class Store<T> {
  constructor(private readonly key: (user: string) => string) {}
  load(user: string, fallback: T): T {
    try {
      const raw = localStorage.getItem(this.key(user));
      return raw ? (JSON.parse(raw) as T) : fallback;
    } catch {
      return fallback;
    }
  }
  save(user: string, value: T) {
    try { localStorage.setItem(this.key(user), JSON.stringify(value)); } catch { /* storage full / private mode */ }
  }
}
const wlStore = new Store<SymbolInfo[]>((u) => `tz.${u}.watchlist`);
const alertStore = new Store<Alert[]>((u) => `tz.${u}.alerts`);
const holdStore = new Store<Holding[]>((u) => `tz.${u}.holdings`);

const nextId = (list: { id: number }[]) => list.reduce((m, x) => Math.max(m, x.id), 0) + 1;

@Injectable({ providedIn: 'root' })
export class MarketService {
  private readonly http = inject(HttpClient);

  readonly token = signal<string | null>(localStorage.getItem(TOKEN_KEY));
  readonly username = signal<string | null>(localStorage.getItem(USER_KEY));
  readonly authNotice = signal('');

  readonly symbols = signal<SymbolInfo[]>([]);
  readonly quotes = signal<Record<string, Quote>>({});
  readonly alerts = signal<Alert[]>([]);
  readonly holdings = signal<Holding[]>([]);
  readonly connected = signal(false);
  readonly loaded = signal(false);
  readonly toasts = signal<{ id: number; text: string; kind: 'alert' | 'error' | 'info' }[]>([]);
  /** Latest tick; chart uses it to update the live candle. */
  readonly lastTick = signal<Quote | null>(null);

  readonly tickerList = computed(() => {
    const q = this.quotes();
    return this.symbols().map((s) => ({ info: s, quote: q[s.symbol] }));
  });

  private ws?: WebSocket;
  private retry?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private toastId = 0;
  private started = false;
  /** quotes arrive in bursts (one WS message each); batch them into one signal update per frame */
  private pending = new Map<string, Quote>();
  private flushScheduled = false;
  /** names of stocks that only exist because of holdings/alerts (not in the watchlist) */
  private readonly extraNames = new Map<string, string>();

  constructor() {
    inject(DestroyRef).onDestroy(() => this.teardown());
  }

  // ---------- auth ----------
  login(username: string, password: string) {
    return this.http.post<{ token: string; username: string }>(`${API}/login`, { username, password }).pipe(
      tap((r) => {
        localStorage.setItem(TOKEN_KEY, r.token);
        localStorage.setItem(USER_KEY, r.username);
        this.token.set(r.token);
        this.username.set(r.username);
        this.authNotice.set('');
      }),
    );
  }

  logout(notice = '') {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    this.teardown();
    this.token.set(null);
    this.username.set(null);
    this.symbols.set([]);
    this.quotes.set({});
    this.alerts.set([]);
    this.holdings.set([]);
    this.loaded.set(false);
    this.authNotice.set(notice);
  }

  // ---------- lifecycle ----------
  start() {
    const user = this.username();
    if (this.started || !this.token() || !user) return;
    this.started = true;
    const saved = wlStore.load(user, []);
    this.symbols.set(saved.length ? saved : DEFAULT_SYMBOLS);
    this.alerts.set(alertStore.load(user, []));
    this.holdings.set(holdStore.load(user, []));
    this.loaded.set(true);
    this.refreshQuotes();
    this.connect();
  }

  private teardown() {
    this.started = false;
    clearTimeout(this.retry);
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = undefined;
    }
    this.connected.set(false);
  }

  /** Every symbol the user cares about: watchlist + holdings + pending alerts. */
  private trackedSymbols(): string[] {
    const set = new Set(this.symbols().map((s) => s.symbol));
    this.holdings().forEach((h) => set.add(h.symbol));
    this.alerts().forEach((a) => { if (!a.triggered_at) set.add(a.symbol); });
    return [...set];
  }

  private refreshQuotes() {
    const syms = this.trackedSymbols();
    if (!syms.length) return;
    this.http.get<Quote[]>(`${API}/quotes`, { params: { symbols: syms.join(',') } }).subscribe({
      next: (qs) => qs.forEach((q) => this.queueQuote(q)),
      error: () => {},
    });
  }

  /** Tell the server which symbols to stream. Re-sent whenever the tracked set changes. */
  private subscribeWs() {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'subscribe', symbols: this.trackedSymbols() }));
    }
  }

  // ---------- market data ----------
  candles(symbol: string, range: Range) {
    return this.http.get<CandleResponse>(`${API}/candles/${encodeURIComponent(symbol)}`, { params: { range } });
  }

  news(symbol: string) {
    const name = this.nameOf(symbol);
    return this.http.get<NewsItem[]>(`${API}/news/${encodeURIComponent(symbol)}`, { params: { name } });
  }

  search(q: string) {
    return this.http.get<SearchHit[]>(`${API}/search`, { params: { q } });
  }

  nameOf(symbol: string) {
    return this.symbols().find((s) => s.symbol === symbol)?.name ?? this.extraNames.get(symbol) ?? symbol;
  }

  // ---------- watchlist ----------
  addToWatchlist(hit: { symbol: string }) {
    if (this.symbols().length >= MAX_WATCHLIST) {
      return throwError(() => ({ error: { error: `Watchlist full (max ${MAX_WATCHLIST})` } }));
    }
    return this.http
      .get<SymbolInfo & { quote: Quote }>(`${API}/resolve/${encodeURIComponent(hit.symbol)}`)
      .pipe(
        tap((r) => {
          if (!this.symbols().some((s) => s.symbol === r.symbol)) {
            this.persistSymbols([...this.symbols(), { symbol: r.symbol, name: r.name, kind: r.kind }]);
          }
          this.queueQuote(r.quote);
          this.subscribeWs();
        }),
      );
  }

  removeFromWatchlist(symbol: string) {
    const gone = this.symbols().find((s) => s.symbol === symbol);
    if (gone) this.extraNames.set(symbol, gone.name);
    this.persistSymbols(this.symbols().filter((s) => s.symbol !== symbol));
    this.subscribeWs();
  }

  reorder(symbols: string[]) {
    const byKey = new Map(this.symbols().map((s) => [s.symbol, s]));
    this.persistSymbols(symbols.map((s) => byKey.get(s)!).filter(Boolean));
  }

  private persistSymbols(list: SymbolInfo[]) {
    this.symbols.set(list);
    const u = this.username();
    if (u) wlStore.save(u, list);
  }

  // ---------- alerts (stored in the browser, checked as live quotes arrive) ----------
  addAlert(symbol: string, direction: 'above' | 'below', price: number) {
    if (this.alerts().length >= MAX_ALERTS) {
      return throwError(() => ({ error: { error: `Too many alerts (max ${MAX_ALERTS}); delete some` } }));
    }
    const a: Alert = {
      id: nextId(this.alerts()), symbol, direction, price, triggered_at: null, created_at: new Date().toISOString(),
    };
    this.persistAlerts([a, ...this.alerts()]);
    this.subscribeWs();
    // evaluate right away against the latest known price
    const q = this.quotes()[symbol];
    if (q) this.checkAlerts(q);
    return of(a);
  }

  removeAlert(id: number) {
    this.persistAlerts(this.alerts().filter((a) => a.id !== id));
  }

  private persistAlerts(list: Alert[]) {
    this.alerts.set(list);
    const u = this.username();
    if (u) alertStore.save(u, list);
  }

  private checkAlerts(q: Quote) {
    let hit = false;
    const next = this.alerts().map((a) => {
      if (a.triggered_at || a.symbol !== q.symbol) return a;
      const fired = (a.direction === 'above' && q.price >= a.price) || (a.direction === 'below' && q.price <= a.price);
      if (!fired) return a;
      hit = true;
      const text = `${this.nameOf(a.symbol)} crossed ${a.direction} ${a.price} (now ${q.price})`;
      this.toast(text, 'alert');
      this.browserNotify(text);
      return { ...a, triggered_at: new Date().toISOString() };
    });
    if (hit) this.persistAlerts(next);
  }

  // ---------- holdings ----------
  addHolding(symbol: string, qty: number, buyPrice: number) {
    if (this.holdings().length >= MAX_HOLDINGS) {
      return throwError(() => ({ error: { error: `Too many holdings (max ${MAX_HOLDINGS})` } }));
    }
    const h: Holding = { id: nextId(this.holdings()), symbol, name: this.nameOf(symbol), qty, buyPrice };
    this.persistHoldings([...this.holdings(), h]);
    this.subscribeWs();
    return of(h);
  }

  removeHolding(id: number) {
    this.persistHoldings(this.holdings().filter((h) => h.id !== id));
  }

  private persistHoldings(list: Holding[]) {
    this.holdings.set(list);
    const u = this.username();
    if (u) holdStore.save(u, list);
  }

  // ---------- toasts ----------
  toast(text: string, kind: 'alert' | 'error' | 'info' = 'info') {
    const id = ++this.toastId;
    this.toasts.update((t) => [...t.slice(-4), { id, text, kind }]);
    setTimeout(() => this.dismissToast(id), kind === 'alert' ? 15000 : 5000);
  }

  dismissToast(id: number) {
    this.toasts.update((t) => t.filter((x) => x.id !== id));
  }

  // ---------- internals ----------
  private queueQuote(q: Quote) {
    this.pending.set(q.symbol, q);
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    requestAnimationFrame(() => {
      this.flushScheduled = false;
      const batch = [...this.pending.values()];
      this.pending.clear();
      this.quotes.update((m) => {
        const next = { ...m };
        for (const x of batch) next[x.symbol] = x;
        return next;
      });
      for (const x of batch) {
        this.lastTick.set(x);
        this.checkAlerts(x);
      }
    });
  }

  private connect() {
    const token = this.token();
    if (!token) return;
    const ws = new WebSocket(`${WS}?token=${encodeURIComponent(token)}`);
    this.ws = ws;
    ws.onopen = () => {
      this.attempts = 0;
      this.connected.set(true);
      this.subscribeWs();
    };
    ws.onclose = () => {
      this.connected.set(false);
      if (this.ws !== ws || !this.token()) return;
      const delay = Math.min(15000, 1000 * 2 ** this.attempts++);
      this.retry = setTimeout(() => this.connect(), delay);
    };
    ws.onmessage = (ev) => {
      let msg: WsMessage;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'quote') this.queueQuote(msg.data);
    };
  }

  private browserNotify(text: string) {
    try {
      if ('Notification' in window && Notification.permission === 'granted') new Notification('Price alert', { body: text });
    } catch { /* not supported */ }
  }

  requestNotifications() {
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
  }
}
