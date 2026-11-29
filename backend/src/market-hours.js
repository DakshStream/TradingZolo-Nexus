const IST_MS = 5.5 * 3600 * 1000;

/** Poll fast on weekdays 09:00-15:45 IST (pre-open + delayed feed tail). Exchange holidays are not modelled. */
export function isPollWindow(now = Date.now()) {
  const d = new Date(now + IST_MS);
  const dow = d.getUTCDay();
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  return dow >= 1 && dow <= 5 && mins >= 9 * 60 && mins <= 15 * 60 + 45;
}
