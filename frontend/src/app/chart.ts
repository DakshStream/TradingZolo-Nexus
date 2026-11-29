import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, effect, inject, input, signal, untracked, viewChild,
} from '@angular/core';
import { DecimalPipe } from '@angular/common';
import {
  CandlestickSeries, HistogramSeries, LineSeries, createChart, ColorType, CrosshairMode, LineStyle,
  type IChartApi, type IPriceLine, type ISeriesApi, type MouseEventParams, type SeriesType, type UTCTimestamp,
} from 'lightweight-charts';
import { MarketService, errMsg } from './api';
import { ema, rsi, sma } from './indicators';
import { Candle, ChartType, Indicators, Range, Theme } from './models';

const IST = 19800; // chart axis renders UTC; shift intraday bars so the axis shows IST
const STEP: Record<string, number> = { '5m': 300, '15m': 900, '1d': 86400, '1wk': 604800 };
const UP = '#26a69a';
const DOWN = '#ef5350';
const SMA_N = 20;
const EMA_N = 50;

const PALETTE = {
  dark: { bg: '#0f1420', text: '#9aa4b2', grid: '#1a2132', border: '#232c40' },
  light: { bg: '#ffffff', text: '#4a5568', grid: '#eef1f6', border: '#d5dbe6' },
} as const;

interface Hover { t: number; o: number; h: number; l: number; c: number; v: number; }

@Component({
  selector: 'tz-chart',
  imports: [DecimalPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div #host class="host"></div>
    @if (legend(); as l) {
      <div class="legend">
        <span class="when">{{ when(l.t) }}</span>
        @if (type() === 'candle') {
          <span>{{ longLabels() ? 'Open' : 'O' }} <b>{{ l.o | number: '1.2-2' }}</b></span>
          <span>{{ longLabels() ? 'High' : 'H' }} <b>{{ l.h | number: '1.2-2' }}</b></span>
          <span>{{ longLabels() ? 'Low' : 'L' }} <b>{{ l.l | number: '1.2-2' }}</b></span>
        }
        <span>{{ longLabels() ? 'Close' : 'C' }} <b [class.up]="l.c >= l.o" [class.down]="l.c < l.o">{{ l.c | number: '1.2-2' }}</b></span>
        @if (l.v) { <span>{{ longLabels() ? 'Volume' : 'Vol' }} <b>{{ l.v | number: '1.0-0' }}</b></span> }
      </div>
    }
    @if (loading()) { <div class="overlay"><span class="spin"></span> Loading…</div> }
    @if (error()) {
      <div class="overlay err">
        <div>{{ error() }}<br /><button type="button" (click)="reload()">Retry</button></div>
      </div>
    }
  `,
  styles: `
    :host { position: relative; display: block; height: 100%; }
    .host { position: absolute; inset: 0; }
    .legend { position: absolute; top: 8px; left: 10px; z-index: 2; display: flex; gap: 12px; font-size: 12px;
      color: var(--muted); pointer-events: none; font-variant-numeric: tabular-nums; flex-wrap: wrap;
      b { color: var(--text); font-weight: 600; } b.up { color: #26a69a; } b.down { color: #ef5350; } .when { opacity: .8; } }
    .overlay { position: absolute; inset: 0; display: grid; place-items: center; color: var(--muted); text-align: center;
      background: color-mix(in srgb, var(--panel) 55%, transparent); z-index: 3; }
    .overlay:not(.err) { pointer-events: none; }
    .err { color: #ef5350; background: var(--panel); }
    .err button { margin-top: 10px; padding: 6px 16px; border-radius: 6px; border: 1px solid var(--border);
      background: var(--chip); color: var(--text); cursor: pointer; }
    .spin { display: inline-block; width: 14px; height: 14px; margin-right: 8px; vertical-align: -2px;
      border: 2px solid var(--border); border-top-color: #26a69a; border-radius: 50%; animation: s .7s linear infinite; }
    @keyframes s { to { transform: rotate(360deg); } }
  `,
})
export class ChartView {
  readonly symbol = input.required<string>();
  readonly range = input.required<Range>();
  readonly type = input<ChartType>('candle');
  readonly ind = input<Indicators>({ vol: true, sma: false, ema: false, rsi: false });
  readonly theme = input<Theme>('dark');
  readonly longLabels = input(false);

  protected readonly loading = signal(false);
  protected readonly error = signal('');
  protected readonly hover = signal<Hover | null>(null);
  protected readonly legend = signal<Hover | null>(null);

  private readonly svc = inject(MarketService);
  private readonly host = viewChild.required<ElementRef<HTMLElement>>('host');

  private chart?: IChartApi;
  private main?: ISeriesApi<SeriesType>;
  private mainType?: ChartType;
  private priceLine?: IPriceLine;
  private volume?: ISeriesApi<'Histogram'>;
  private smaS?: ISeriesApi<'Line'>;
  private emaS?: ISeriesApi<'Line'>;
  private rsiS?: ISeriesApi<'Line'>;

  private data: Candle[] = [];
  private step = 300;
  private intraday = true;
  private reqId = 0;
  private sub?: { unsubscribe(): void };

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.sub?.unsubscribe();
      this.chart?.remove();
      this.chart = undefined;
    });

    // symbol / range change -> fetch
    effect(() => {
      const symbol = this.symbol();
      const range = this.range();
      untracked(() => this.load(symbol, range));
    });

    // style / type / indicators change -> re-render from cached data (no refetch)
    effect(() => {
      this.type(); this.ind(); this.theme();
      untracked(() => { if (this.data.length) this.render(); else this.applyTheme(); });
    });

    // live tick -> update last candle (only for the symbol on screen)
    effect(() => {
      const q = this.svc.lastTick();
      if (!q) return;
      untracked(() => this.onTick(q.symbol, q.price, q.time, q.marketState));
    });
  }

  /** Which bar the legend describes (the last bar is often a single closing tick, so say so). */
  protected when(t: number) {
    const d = new Date(t * 1000);
    const tz = 'Asia/Kolkata';
    return this.intraday
      ? `${d.toLocaleTimeString('en-IN', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true }).toUpperCase()} bar`
      : d.toLocaleDateString('en-IN', { timeZone: tz, day: 'numeric', month: 'short', year: '2-digit' });
  }

  protected reload() {
    this.load(this.symbol(), this.range());
  }

  // ---------- chart setup ----------
  private ensureChart() {
    if (this.chart) return this.chart;
    const p = PALETTE[this.theme()];
    const chart = createChart(this.host().nativeElement, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: p.bg }, textColor: p.text, panes: { separatorColor: p.border } },
      grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: p.border },
      timeScale: { borderColor: p.border, timeVisible: true, secondsVisible: false, rightOffset: 4 },
    });
    chart.subscribeCrosshairMove((e) => this.onCrosshair(e));
    this.chart = chart;
    return chart;
  }

  private applyTheme() {
    const p = PALETTE[this.theme()];
    this.chart?.applyOptions({
      layout: { background: { type: ColorType.Solid, color: p.bg }, textColor: p.text, panes: { separatorColor: p.border } },
      grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } },
      rightPriceScale: { borderColor: p.border },
      timeScale: { borderColor: p.border },
    });
  }

  private onCrosshair(e: MouseEventParams) {
    if (!this.main || !e.time) return this.hover.set(null), this.updateLegend();
    const d = e.seriesData.get(this.main) as any;
    const t = (e.time as number) - (this.intraday ? IST : 0);
    const c = this.data.find((x) => x.time === t);
    if (!d || !c) return this.hover.set(null), this.updateLegend();
    this.hover.set({ t: c.time, o: c.open, h: c.high, l: c.low, c: c.close, v: c.volume });
    this.updateLegend();
  }

  private updateLegend() {
    const h = this.hover();
    const l = this.data.at(-1);
    this.legend.set(h ?? (l ? { t: l.time, o: l.open, h: l.high, l: l.low, c: l.close, v: l.volume } : null));
  }

  // ---------- rendering ----------
  private ts(c: Candle) {
    return (c.time + (this.intraday ? IST : 0)) as UTCTimestamp;
  }

  private ensureMain() {
    const chart = this.ensureChart();
    const t = this.type();
    if (this.main && this.mainType === t) return;
    if (this.main) chart.removeSeries(this.main); // price line goes with it
    this.main = t === 'candle'
      ? chart.addSeries(CandlestickSeries, { upColor: UP, downColor: DOWN, borderVisible: false, wickUpColor: UP, wickDownColor: DOWN })
      : chart.addSeries(LineSeries, { color: '#2962ff', lineWidth: 2 });
    this.mainType = t;
    // Fixed live-price line. The built-in last-value label follows the last *visible* bar, so it changed
    // while zooming/scrolling. This one is pinned to the live price.
    this.main.applyOptions({ lastValueVisible: false, priceLineVisible: false });
    this.priceLine = this.main.createPriceLine({
      price: this.data.at(-1)?.close ?? 0, color: UP, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: '',
    });
  }

  private line(existing: ISeriesApi<'Line'> | undefined, on: boolean, color: string, pane = 0, title = '') {
    const chart = this.chart!;
    if (!on) {
      if (existing) chart.removeSeries(existing);
      return undefined;
    }
    return existing ?? chart.addSeries(LineSeries, {
      color, lineWidth: 1, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false, title,
      ...(pane ? { autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 100 } }) } : {}),
    }, pane);
  }

  private series(values: (number | null)[]) {
    const out: { time: UTCTimestamp; value: number }[] = [];
    values.forEach((v, i) => { if (v != null) out.push({ time: this.ts(this.data[i]), value: v }); });
    return out;
  }

  private render() {
    if (!this.data.length) return;
    const chart = this.ensureChart();
    this.applyTheme();
    this.ensureMain();
    const ind = this.ind();
    const closes = this.data.map((c) => c.close);

    if (this.mainType === 'candle') {
      this.main!.setData(this.data.map((c) => ({ time: this.ts(c), open: c.open, high: c.high, low: c.low, close: c.close })));
    } else {
      this.main!.setData(this.data.map((c) => ({ time: this.ts(c), value: c.close })));
    }

    if (ind.vol && !this.volume) {
      this.volume = chart.addSeries(HistogramSeries, {
        priceFormat: { type: 'volume' }, priceScaleId: 'vol', lastValueVisible: false, priceLineVisible: false,
      });
      chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    } else if (!ind.vol && this.volume) {
      chart.removeSeries(this.volume);
      this.volume = undefined;
    }
    this.volume?.setData(
      this.data.map((c) => ({ time: this.ts(c), value: c.volume, color: c.close >= c.open ? '#26a69a55' : '#ef535055' })),
    );

    this.smaS = this.line(this.smaS, ind.sma, '#f5a623', 0, `SMA ${SMA_N}`);
    this.emaS = this.line(this.emaS, ind.ema, '#ab47bc', 0, `EMA ${EMA_N}`);
    this.smaS?.setData(this.series(sma(closes, SMA_N)));
    this.emaS?.setData(this.series(ema(closes, EMA_N)));

    const hadRsi = !!this.rsiS;
    this.rsiS = this.line(this.rsiS, ind.rsi, '#42a5f5', 1, 'RSI 14');
    if (this.rsiS) {
      this.rsiS.setData(this.series(rsi(closes, 14)));
      if (!hadRsi) {
        this.rsiS.createPriceLine({ price: 70, color: '#ef535088', lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: '' });
        this.rsiS.createPriceLine({ price: 30, color: '#26a69a88', lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: '' });
        chart.panes()[1]?.setStretchFactor(0.35);
      }
    }
    this.updatePriceLine();
    this.updateLegend();
  }

  private updatePriceLine() {
    const l = this.data.at(-1);
    if (l) this.priceLine?.applyOptions({ price: l.close, color: l.close >= l.open ? UP : DOWN });
  }

  // ---------- data ----------
  private load(symbol: string, range: Range) {
    const id = ++this.reqId;
    this.sub?.unsubscribe();
    this.loading.set(true);
    this.error.set('');
    this.sub = this.svc.candles(symbol, range).subscribe({
      next: (res) => {
        if (id !== this.reqId) return;
        this.intraday = res.interval.endsWith('m');
        this.step = STEP[res.interval] ?? 300;
        let prev = 0;
        this.data = res.candles.filter((c) => c.time > prev && (prev = c.time, true)); // strictly ascending
        this.hover.set(null);
        this.render();
        this.chart?.timeScale().fitContent();
        this.loading.set(false);
      },
      error: (e) => {
        if (id !== this.reqId) return;
        this.loading.set(false);
        this.data = [];
        this.error.set(errMsg(e, 'Failed to load chart'));
      },
    });
  }

  private onTick(symbol: string, price: number, timeMs: number, marketState: string) {
    const last = this.data.at(-1);
    if (symbol !== this.symbol() || !last || !this.main || this.loading()) return;
    const t = Math.floor(timeMs / 1000);
    const bucket = this.intraday ? Math.floor(t / this.step) * this.step : last.time;
    if (bucket < last.time) return;
    let c: Candle;
    if (bucket === last.time) {
      c = { ...last, high: Math.max(last.high, price), low: Math.min(last.low, price), close: price };
      this.data[this.data.length - 1] = c;
    } else {
      // never open a new bar outside the regular session (post-close quotes would create a phantom candle)
      if (marketState !== 'REGULAR') return;
      c = { time: bucket, open: price, high: price, low: price, close: price, volume: 0 };
      this.data.push(c);
    }
    if (this.mainType === 'candle') {
      this.main.update({ time: this.ts(c), open: c.open, high: c.high, low: c.low, close: c.close });
    } else {
      this.main.update({ time: this.ts(c), value: c.close });
    }
    this.volume?.update({ time: this.ts(c), value: c.volume, color: c.close >= c.open ? '#26a69a55' : '#ef535055' });
    const ind = this.ind();
    if (ind.sma || ind.ema || ind.rsi) {
      const closes = this.data.map((x) => x.close);
      const tail = (s: ISeriesApi<'Line'> | undefined, vals: (number | null)[]) => {
        const v = vals.at(-1);
        if (s && v != null) s.update({ time: this.ts(c), value: v });
      };
      tail(this.smaS, sma(closes, SMA_N));
      tail(this.emaS, ema(closes, EMA_N));
      tail(this.rsiS, rsi(closes, 14));
    }
    this.updatePriceLine();
    if (!this.hover()) this.updateLegend();
  }
}
