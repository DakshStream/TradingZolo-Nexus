export interface SymbolInfo { symbol: string; name: string; kind: 'index' | 'stock'; }

export interface SearchHit { symbol: string; name: string; exchange: string; kind: 'index' | 'stock'; }

export interface Quote {
  symbol: string;
  price: number;
  change: number;
  changePct: number;
  open: number;
  high: number;
  low: number;
  prevClose: number;
  volume: number;
  marketState: string;
  delayMin: number;
  high52?: number;
  low52?: number;
  time: number;
}

export interface Candle { time: number; open: number; high: number; low: number; close: number; volume: number; }

export const RANGES = ['1D', '5D', '1M', '6M', '1Y', '5Y'] as const;
export type Range = (typeof RANGES)[number];

export interface CandleResponse {
  symbol: string;
  range: Range;
  interval: string;
  source: 'live' | 'cache';
  candles: Candle[];
}

export interface Alert {
  id: number;
  symbol: string;
  direction: 'above' | 'below';
  price: number;
  triggered_at: string | null;
  created_at: string;
}

export interface Holding { id: number; symbol: string; name: string; qty: number; buyPrice: number; }

export interface NewsItem { title: string; publisher: string; link: string; time: number; thumb: string | null; }

export type ChartType = 'candle' | 'line';
export interface Indicators { vol: boolean; sma: boolean; ema: boolean; rsi: boolean; }
export type Theme = 'dark' | 'light';

export type WsMessage = { type: 'quote'; data: Quote };
