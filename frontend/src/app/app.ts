import {
  ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, viewChild,
} from '@angular/core';
import { DecimalPipe, DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MarketService, errMsg } from './api';
import { ChartView } from './chart';
import { Login } from './login';
import { SymbolSearch } from './search';
import { marketStatus } from './market-status';
import { ChartType, Indicators, NewsItem, RANGES, Range, Theme } from './models';

const LS = {
  view: 'tz.view', theme: 'tz.theme', type: 'tz.chartType', ind: 'tz.ind', sel: 'tz.selected', range: 'tz.range',
};
interface RangeSummary {
  firstTime: number; lastTime: number;
  open: number; close: number; high: number; low: number;
  avgHigh: number; avgLow: number; unit: 'day' | 'week';
  volume: number; changePct: number; candles: number;
}

const IST_SEC = 19800;

function summarize(candles: { time: number; open: number; high: number; low: number; close: number; volume: number }[], interval: string): RangeSummary | null {
  if (!candles.length) return null;
  const first = candles[0];
  const last = candles[candles.length - 1];
  // average high/low per trading day (intraday candles are grouped by IST date); daily/weekly candles are used as they are
  const intraday = interval.endsWith('m');
  const groups = new Map<number, { h: number; l: number }>();
  candles.forEach((c, i) => {
    const key = intraday ? Math.floor((c.time + IST_SEC) / 86400) : i;
    const g = groups.get(key);
    if (g) { g.h = Math.max(g.h, c.high); g.l = Math.min(g.l, c.low); } else groups.set(key, { h: c.high, l: c.low });
  });
  const gs = [...groups.values()];
  return {
    firstTime: first.time, lastTime: last.time,
    open: first.open, close: last.close,
    high: Math.max(...candles.map((c) => c.high)),
    low: Math.min(...candles.map((c) => c.low)),
    avgHigh: gs.reduce((a, g) => a + g.h, 0) / gs.length,
    avgLow: gs.reduce((a, g) => a + g.l, 0) / gs.length,
    unit: interval === '1wk' ? 'week' : 'day',
    volume: candles.reduce((a, c) => a + (c.volume || 0), 0),
    changePct: first.open ? ((last.close - first.open) / first.open) * 100 : 0,
    candles: candles.length,
  };
}

const read = <T,>(k: string, fallback: T): T => {
  try { const v = localStorage.getItem(k); return v ? (JSON.parse(v) as T) : fallback; } catch { return fallback; }
};
const write = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } };

@Component({
  selector: 'app-root',
  imports: [ChartView, Login, SymbolSearch, DecimalPipe, DatePipe, FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './app.html',
  styleUrl: './app.scss',
  host: { '(window:keydown)': 'onKey($event)' },
})
export class App {
  protected readonly svc = inject(MarketService);
  protected readonly ranges = RANGES;

  protected readonly view = signal<'simple' | 'detailed'>(read(LS.view, 'detailed'));
  protected readonly simpleInd: Indicators = { vol: true, sma: false, ema: false, rsi: false };
  // ---- Simple view: summary for the selected range (computed from candles)
  protected readonly showSummary = signal(false);
  protected readonly summaryState = signal<'idle' | 'loading' | 'error'>('idle');
  protected readonly summary = signal<RangeSummary | null>(null);

  private readonly dp = new DatePipe('en-US');

  /** "Session: Fri 27 Nov, 9:15 AM → 3:30 PM IST" (one day) or "Session: Fri 27 Nov, 9:15 AM → Fri 10 Dec, 3:30 PM IST". */
  protected sessionLabel(s: RangeSummary): string {
    const day = (ms: number) => this.dp.transform(ms, 'EEE d MMM', '+0530') ?? '';
    const start = s.firstTime * 1000;
    // weekly candles are stamped with the week's first day, so use the latest trade time for the end
    const q = this.current();
    const end = s.unit === 'week' && q ? Math.max(q.time, s.lastTime * 1000) : s.lastTime * 1000;
    return day(start) === day(end)
      ? `Session: ${day(start)}, 9:15 AM → 3:30 PM IST`
      : `Session: ${day(start)}, 9:15 AM → ${day(end)}, 3:30 PM IST`;
  }

  /** Plain-language meaning of each range button (Simple view only). */
  protected readonly rangeInfo: Record<Range, { tip: string; candle: string }> = {
    '1D': { tip: 'Today', candle: '5 minutes' },
    '5D': { tip: 'Last 5 days', candle: '15 minutes' },
    '1M': { tip: 'Last 1 month', candle: '1 day' },
    '6M': { tip: 'Last 6 months', candle: '1 day' },
    '1Y': { tip: 'Last 1 year', candle: '1 day' },
    '5Y': { tip: 'Last 5 years', candle: '1 week' },
  };
  protected readonly theme = signal<Theme>(read(LS.theme, 'dark'));
  protected readonly chartType = signal<ChartType>(read(LS.type, 'candle'));
  protected readonly ind = signal<Indicators>(read(LS.ind, { vol: true, sma: false, ema: false, rsi: false }));
  protected readonly selected = signal<string>(read(LS.sel, '^NSEI'));
  protected readonly range = signal<Range>(read(LS.range, '1D'));
  protected readonly tab = signal<'alerts' | 'portfolio' | 'news'>('alerts');
  protected readonly sidebarOpen = signal(false);
  protected readonly editing = signal(false);
  protected readonly dragFrom = signal<number | null>(null);
  protected readonly dragOver = signal<number | null>(null);
  protected readonly now = signal(Date.now());
  protected readonly helpOpen = signal(false);

  private readonly search = viewChild(SymbolSearch);

  // ---- derived
  protected readonly current = computed(() => this.svc.quotes()[this.selected()]);
  protected readonly currentName = computed(
    () => this.svc.symbols().find((s) => s.symbol === this.selected())?.name ?? this.selected(),
  );
  protected readonly groups = computed(() => {
    const list = this.svc.tickerList();
    return [
      { name: 'Indices', items: list.filter((t) => t.info.kind === 'index') },
      { name: 'Stocks', items: list.filter((t) => t.info.kind === 'stock') },
    ].filter((g) => g.items.length);
  });

  protected readonly movers = computed(() => {
    const rows = this.svc.tickerList()
      .filter((t) => t.info.kind === 'stock' && t.quote && Number.isFinite(t.quote.changePct))
      .map((t) => ({ symbol: t.info.symbol, name: t.info.name, pct: t.quote!.changePct, price: t.quote!.price }));
    if (rows.length < 2) return { gainers: [], losers: [] };
    const sorted = [...rows].sort((a, b) => b.pct - a.pct);
    return {
      gainers: sorted.filter((r) => r.pct > 0).slice(0, 3),
      losers: sorted.filter((r) => r.pct < 0).reverse().slice(0, 3),
    };
  });

  protected readonly status = computed(() => {
    const q = this.svc.quotes()['^NSEI'];
    return marketStatus(this.now(), q?.marketState === 'CLOSED');
  });

  /** One header indicator: green pulsing dot only when the market is open AND the feed is connected. */
  protected readonly live = computed(() => {
    const st = this.status();
    if (!this.svc.connected()) return { cls: 'off', text: 'Reconnecting…', sub: '' };
    if (st.open) return { cls: 'on', text: 'Live', sub: st.countdown };
    return { cls: 'closed', text: 'Market closed', sub: st.countdown };
  });

  /** Small hint shown next to the price, never a banner. */
  protected readonly dataNote = computed(() => {
    const q = this.current();
    if (!q) return '';
    if (this.status().open && this.now() - q.time > 20 * 60_000) return 'may be stale';
    return q.delayMin > 0 ? `delayed ~${q.delayMin} min` : '';
  });

  protected readonly portfolio = computed(() => {
    const quotes = this.svc.quotes();
    const rows = this.svc.holdings().map((h) => {
      const px = quotes[h.symbol]?.price;
      const invested = h.qty * h.buyPrice;
      const value = px != null ? h.qty * px : null;
      return { ...h, px, invested, value, pnl: value != null ? value - invested : null, pct: value != null ? ((value - invested) / invested) * 100 : null };
    });
    const priced = rows.filter((r) => r.value != null);
    const invested = priced.reduce((a, r) => a + r.invested, 0);
    const value = priced.reduce((a, r) => a + (r.value ?? 0), 0);
    return { rows, invested, value, pnl: value - invested, pct: invested ? ((value - invested) / invested) * 100 : 0, partial: priced.length < rows.length };
  });

  protected readonly myAlerts = computed(() => {
    const sel = this.selected();
    const all = this.svc.alerts();
    return [...all.filter((a) => a.symbol === sel), ...all.filter((a) => a.symbol !== sel)];
  });

  // ---- forms
  protected alertDir: 'above' | 'below' = 'above';
  protected alertPrice: number | null = null;
  protected readonly alertBusy = signal(false);
  protected holdSymbol = '';
  protected holdQty: number | null = null;
  protected holdPrice: number | null = null;
  protected readonly holdBusy = signal(false);

  // ---- news
  protected readonly news = signal<NewsItem[]>([]);
  protected readonly newsState = signal<'idle' | 'loading' | 'error'>('idle');
  private newsSym = '';
  private newsSub?: { unsubscribe(): void };

  constructor() {
    const destroy = inject(DestroyRef);
    const timer = setInterval(() => this.now.set(Date.now()), 15_000);
    destroy.onDestroy(() => { clearInterval(timer); this.newsSub?.unsubscribe(); });

    // start once logged in (also after re-login)
    effect(() => { if (this.svc.token()) this.svc.start(); });    effect(() => {
      document.documentElement.dataset['theme'] = this.theme();
      write(LS.theme, this.theme());
    });
    // range summary: load only while the panel is open (Simple view)
    effect((onCleanup) => {
      if (this.view() !== 'simple' || !this.showSummary() || !this.svc.token()) return;
      const sym = this.selected();
      const rng = this.range();
      this.summaryState.set('loading');
      const sub = this.svc.candles(sym, rng).subscribe({
        next: (res) => {
          this.summary.set(summarize(res.candles, res.interval));
          this.summaryState.set('idle');
        },
        error: () => { this.summary.set(null); this.summaryState.set('error'); },
      });
      onCleanup(() => sub.unsubscribe());
    });

    effect(() => write(LS.view, this.view()));
    effect(() => write(LS.type, this.chartType()));
    effect(() => write(LS.ind, this.ind()));
    effect(() => write(LS.range, this.range()));
    effect(() => write(LS.sel, this.selected()));

    // selected symbol might have been removed (or never existed for this user) -> fall back to the first
    effect(() => {
      const list = this.svc.symbols();
      if (this.svc.loaded() && list.length && !list.some((s) => s.symbol === this.selected())) this.selected.set(list[0].symbol);
    });

    // browser tab title + favicon show the live price
    effect(() => {
      const q = this.current();
      const name = this.currentName();
      document.title = q ? `${q.price.toLocaleString('en-IN', { maximumFractionDigits: 2 })} ${q.change >= 0 ? '▲' : '▼'} ${name} · TradingZolo` : 'TradingZolo';
      this.setFavicon(q ? q.change >= 0 : null);
    });

    // news: only fetch when the news tab is visible
    effect(() => {
      const sym = this.selected();
      if (this.tab() === 'news' && this.svc.token()) this.loadNews(sym);
    });

    // default holding symbol follows the selection
    effect(() => { this.holdSymbol = this.selected(); });
  }

  // ---------- actions ----------
  protected select(symbol: string) {
    this.selected.set(symbol);
    this.sidebarOpen.set(false);
  }

  protected onAdded(symbol: string) {
    this.select(symbol);
  }

  protected remove(symbol: string, ev: Event) {
    ev.stopPropagation();
    const hasThings = this.svc.holdings().some((h) => h.symbol === symbol) || this.svc.alerts().some((a) => a.symbol === symbol && !a.triggered_at);
    if (hasThings && !confirm('This stock has alerts or holdings. Remove it from the watchlist anyway?\n(They stay, and keep updating.)')) return;
    this.svc.removeFromWatchlist(symbol);
  }

  protected toggleInd(k: keyof Indicators) {
    this.ind.update((i) => ({ ...i, [k]: !i[k] }));
  }

  protected addAlert() {
    const price = Number(this.alertPrice);
    if (!Number.isFinite(price) || price <= 0) return this.svc.toast('Enter a valid price', 'error');
    const cur = this.current()?.price;
    if (cur != null && ((this.alertDir === 'above' && price <= cur) || (this.alertDir === 'below' && price >= cur))) {
      this.svc.toast(`That would trigger immediately (price is ${cur.toFixed(2)}).`, 'info');
    }
    this.alertBusy.set(true);
    this.svc.requestNotifications();
    this.svc.addAlert(this.selected(), this.alertDir, price).subscribe({
      next: () => { this.alertBusy.set(false); this.alertPrice = null; },
      error: (e) => { this.alertBusy.set(false); this.svc.toast(errMsg(e, 'Could not add alert'), 'error'); },
    });
  }

  protected useCurrentPrice() {
    const p = this.current()?.price;
    if (p != null) this.alertPrice = Math.round(p * 100) / 100;
  }

  protected addHolding() {
    const qty = Number(this.holdQty);
    const price = Number(this.holdPrice);
    if (!this.holdSymbol || !(qty > 0) || !(price > 0)) return this.svc.toast('Enter quantity and buy price', 'error');
    this.holdBusy.set(true);
    this.svc.addHolding(this.holdSymbol, qty, price).subscribe({
      next: () => { this.holdBusy.set(false); this.holdQty = null; this.holdPrice = null; },
      error: (e) => { this.holdBusy.set(false); this.svc.toast(errMsg(e, 'Could not add holding'), 'error'); },
    });
  }

  protected alertName(symbol: string) {
    return this.svc.nameOf(symbol);
  }

  // ---------- drag & drop reorder ----------
  protected dragStart(i: number, e: DragEvent) {
    this.dragFrom.set(i);
    e.dataTransfer?.setData('text/plain', String(i));
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  }

  protected dragEnter(i: number, e: DragEvent) {
    e.preventDefault();
    this.dragOver.set(i);
  }

  protected drop(i: number, e: DragEvent) {
    e.preventDefault();
    const from = this.dragFrom();
    this.dragFrom.set(null);
    this.dragOver.set(null);
    if (from == null || from === i) return;
    const order = this.svc.symbols().map((s) => s.symbol);
    const [m] = order.splice(from, 1);
    order.splice(i, 0, m);
    this.svc.reorder(order);
  }

  protected move(i: number, dir: -1 | 1, e: Event) {
    e.stopPropagation();
    const order = this.svc.symbols().map((s) => s.symbol);
    const j = i + dir;
    if (j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    this.svc.reorder(order);
  }

  /** position of a symbol in the full (unfiltered) list, for drag/move */
  protected idxOf(symbol: string) {
    return this.svc.symbols().findIndex((s) => s.symbol === symbol);
  }

  // ---------- keyboard ----------
  protected onKey(e: KeyboardEvent) {
    const t = e.target as HTMLElement | null;
    const typing = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
    if (e.key === 'Escape') { this.helpOpen.set(false); this.sidebarOpen.set(false); return; }
    if (typing || e.ctrlKey || e.metaKey || e.altKey || !this.svc.token() || this.view() !== 'detailed') return;
    const k = e.key;
    if (k === '/') { e.preventDefault(); this.sidebarOpen.set(true); setTimeout(() => this.search()?.focus()); }
    else if (k === '?') this.helpOpen.update((v) => !v);
    else if (/^[1-6]$/.test(k)) this.range.set(RANGES[Number(k) - 1]);
    else if (k === 't' || k === 'T') this.theme.update((v) => (v === 'dark' ? 'light' : 'dark'));
    else if (k === 'c' || k === 'C') this.chartType.update((v) => (v === 'candle' ? 'line' : 'candle'));
    else if (k === 'j' || k === 'ArrowDown') this.step(1, e);
    else if (k === 'k' || k === 'ArrowUp') this.step(-1, e);
  }

  private step(d: 1 | -1, e: KeyboardEvent) {
    const list = this.svc.symbols();
    if (!list.length) return;
    e.preventDefault();
    const i = list.findIndex((s) => s.symbol === this.selected());
    this.selected.set(list[(i + d + list.length) % list.length].symbol);
  }

  // ---------- news ----------
  protected loadNews(sym: string, force = false) {
    if (!force && sym === this.newsSym && this.newsState() !== 'error') return;
    this.newsSym = sym;
    this.newsSub?.unsubscribe();
    this.news.set([]);
    this.newsState.set('loading');
    this.newsSub = this.svc.news(sym).subscribe({
      next: (n) => { if (sym === this.newsSym) { this.news.set(n); this.newsState.set('idle'); } },
      error: () => { if (sym === this.newsSym) this.newsState.set('error'); },
    });
  }

  /** Last trade time in IST; includes the date when it isn't today (e.g. weekend / holiday). */
  protected asOf(ms: number) {
    const tz = 'Asia/Kolkata';
    const day = (t: number) => new Date(t).toLocaleDateString('en-CA', { timeZone: tz });
    const time = new Date(ms).toLocaleTimeString('en-IN', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true }).toUpperCase();
    if (day(ms) === day(this.now())) return `${time} IST`;
    const date = new Date(ms).toLocaleDateString('en-IN', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' });
    return `${date}, ${time} IST`;
  }

  protected ago(ms: number) {
    const m = Math.round((this.now() - ms) / 60_000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m}m ago`;
    if (m < 1440) return `${Math.round(m / 60)}h ago`;
    return `${Math.round(m / 1440)}d ago`;
  }

  // ---------- favicon ----------
  private lastFav: boolean | null | undefined;
  private setFavicon(up: boolean | null) {
    if (up === this.lastFav) return;
    this.lastFav = up;
    const color = up == null ? '#6b7690' : up ? '#26a69a' : '#ef5350';
    const path = up === false ? 'M6 9l6 8 6-8z' : 'M6 15l6-8 6 8z';
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="5" fill="${color}"/><path d="${path}" fill="#fff"/></svg>`;
    let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!link) { link = document.createElement('link'); link.rel = 'icon'; document.head.appendChild(link); }
    link.type = 'image/svg+xml';
    link.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }
}
