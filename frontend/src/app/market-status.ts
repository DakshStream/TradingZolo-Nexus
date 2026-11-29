export interface MarketStatus {
  open: boolean;
  /** e.g. "Market open" / "Market closed" */
  label: string;
  /** e.g. "closes in 1h 12m" / "opens in 2h 5m" / "opens Mon 9:15" */
  countdown: string;
}

const IST_MS = 5.5 * 3600 * 1000;
const OPEN = 9 * 60 + 15;
const CLOSE = 15 * 60 + 30;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const fmt = (mins: number) => {
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d) return `${d}d ${h}h`;
  return h ? `${h}h ${m}m` : `${Math.max(m, 1)}m`;
};

/**
 * NSE regular session: Mon-Fri 09:15-15:30 IST.
 * `feedClosed` = the data feed itself says CLOSED during session hours, i.e. an exchange holiday.
 */
export function marketStatus(now = Date.now(), feedClosed = false): MarketStatus {
  const ist = new Date(now + IST_MS);
  const dow = ist.getUTCDay();
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const weekday = dow >= 1 && dow <= 5;
  const inSession = weekday && mins >= OPEN && mins < CLOSE;

  if (inSession && !feedClosed) {
    return { open: true, label: 'Market open', countdown: `closes in ${fmt(CLOSE - mins)}` };
  }
  if (inSession && feedClosed) {
    return { open: false, label: 'Market closed', countdown: 'exchange holiday?' };
  }
  if (weekday && mins < OPEN) {
    return { open: false, label: 'Market closed', countdown: `opens in ${fmt(OPEN - mins)}` };
  }
  // after close or weekend: find next weekday
  let add = 1;
  while (![1, 2, 3, 4, 5].includes((dow + add) % 7)) add++;
  const minsToMidnight = 1440 - mins;
  const total = minsToMidnight + (add - 1) * 1440 + OPEN;
  const next = DAYS[(dow + add) % 7];
  return {
    open: false,
    label: 'Market closed',
    countdown: add === 1 && total < 24 * 60 ? `opens in ${fmt(total)}` : `opens ${next} 9:15`,
  };
}
