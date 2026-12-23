import { isDue, RETRY_MS, WATCHED_REFRESH_MS } from './schedule';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Wednesday 12:30 UTC. */
const now = Date.UTC(2026, 11, 9, 12, 30);
const series = { pair: 'USDCAD', timeframe: 'H1' as const };
const ok = (at: number) => ({ at, ok: true });

describe('isDue', () => {
  it('is due for a series never refreshed', () => {
    expect(isDue(series, undefined, false, now)).toBe(true);
  });

  it('refreshes an unwatched series once per closed bar', () => {
    // The 12:00 bar closed (plus grace) after 11:50 but not after 12:05.
    expect(isDue(series, ok(now - 40 * MINUTE), false, now)).toBe(true);
    expect(isDue(series, ok(now - 25 * MINUTE), false, now)).toBe(false);
  });

  it('waits out the grace period after a bar closes', () => {
    const justClosed = Date.UTC(2026, 11, 9, 13, 0, 30);
    expect(isDue(series, ok(now), false, justClosed)).toBe(false);
    expect(isDue(series, ok(now), false, justClosed + MINUTE)).toBe(true);
  });

  it('refreshes a watched series every five minutes', () => {
    expect(isDue(series, ok(now - WATCHED_REFRESH_MS), true, now)).toBe(true);
    expect(isDue(series, ok(now - MINUTE), true, now)).toBe(false);
  });

  it('retries a failed refresh after a delay, not every sweep', () => {
    const failed = (at: number) => ({ at, ok: false });
    expect(isDue(series, failed(now - MINUTE), true, now)).toBe(false);
    expect(isDue(series, failed(now - RETRY_MS), false, now)).toBe(true);
  });

  it('retries a failed closing refresh during the weekend', () => {
    const fridayClose = Date.UTC(2026, 11, 11, 22, 1);
    const failed = { at: fridayClose, ok: false };
    expect(isDue(series, failed, true, fridayClose + MINUTE)).toBe(false);
    expect(isDue(series, failed, true, fridayClose + RETRY_MS)).toBe(true);
  });

  it('refreshes again when the last refresh came right at the weekend close', () => {
    const close = Date.UTC(2026, 11, 11, 22);
    const early = ok(close + 10_000);
    expect(isDue(series, early, false, close + 2 * MINUTE)).toBe(true);
    expect(isDue(series, early, true, close + 6 * MINUTE)).toBe(true);
    const settled = ok(close + 2 * MINUTE);
    expect(isDue(series, settled, true, close + 10 * MINUTE)).toBe(false);
  });

  it('refreshes long bars at the weekend close, not their full length', () => {
    const h4 = { pair: 'USDCAD', timeframe: 'H4' as const };
    const last = ok(Date.UTC(2026, 11, 11, 20, 2));
    const close = Date.UTC(2026, 11, 11, 22);
    expect(isDue(h4, last, false, close + 30_000)).toBe(false);
    expect(isDue(h4, last, false, close + 2 * MINUTE)).toBe(true);
    const settled = ok(close + 2 * MINUTE);
    expect(isDue(h4, settled, false, close + 3 * HOUR)).toBe(false);
  });

  it('refreshes once after the weekend close, then waits for reopening', () => {
    const fridayOpen = Date.UTC(2026, 11, 11, 21, 30);
    const saturday = Date.UTC(2026, 11, 12, 12);
    expect(isDue(series, ok(fridayOpen), true, saturday)).toBe(true);
    expect(isDue(series, ok(saturday - HOUR), true, saturday)).toBe(false);
  });

  it('does not let an earlier closure settle the current one', () => {
    const saturday = Date.UTC(2026, 11, 12, 12);
    const lastWeekend = ok(saturday - 7 * 24 * HOUR);
    expect(isDue(series, lastWeekend, true, saturday)).toBe(true);
    // Gold also closes from 22:00 to 23:00 UTC every weekday.
    const gold = { pair: 'XAUUSD', timeframe: 'H1' as const };
    const dailyBreak = Date.UTC(2026, 11, 9, 22, 30);
    const yesterday = ok(dailyBreak - 24 * HOUR);
    expect(isDue(gold, yesterday, false, dailyBreak)).toBe(true);
    const settled = ok(dailyBreak - 20 * MINUTE);
    expect(isDue(gold, settled, true, dailyBreak)).toBe(false);
  });
});
