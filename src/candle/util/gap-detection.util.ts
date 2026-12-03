import { Candle } from '../interface/candle.interface';

export type GapReason = 'cold' | 'head' | 'tail' | 'stale' | 'interior';

export interface CandleGap {
  /** Inclusive start (epoch ms). */
  from: number;
  /** Inclusive end (epoch ms). */
  to: number;
  reason: GapReason;
}

const NEW_YORK_TIME = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  hour: 'numeric',
  hourCycle: 'h23',
});

function isForexWeekend(timestamp: number): boolean {
  const parts = NEW_YORK_TIME.formatToParts(timestamp);
  const day = parts.find((part) => part.type === 'weekday')?.value;
  const hour = Number(parts.find((part) => part.type === 'hour')?.value);

  return (
    day === 'Sat' ||
    (day === 'Sun' && hour < 17) ||
    (day === 'Fri' && hour >= 17)
  );
}

function isClosedMarketWindow(
  from: number,
  to: number,
  barMs: number,
): boolean {
  for (let timestamp = from; timestamp <= to; timestamp += barMs) {
    if (!isForexWeekend(timestamp)) return false;
  }

  return isForexWeekend(to);
}

/**
 * A tail is covered when every bar that could follow the cached bar falls in
 * the regular Friday 17:00–Sunday 17:00 New York forex closure. This
 * deliberately stays conservative: holidays and provider-specific closures
 * are still fetched because they cannot be inferred reliably here.
 */
function isClosedMarketTail(dbMax: number, to: number, barMs: number): boolean {
  const nextBar = dbMax + barMs;
  if (nextBar > to) return false;

  return isClosedMarketWindow(nextBar, to, barMs);
}

/**
 * Decide which sub-ranges of [from, to] must be fetched upstream, given the
 * bars already cached. Implements the PDF's cold/head/tail/stale model:
 *
 *  - cold:  nothing cached     -> fetch unless the market is closed throughout.
 *  - head:  requested start is older than the oldest cached bar.
 *  - tail:  requested end is newer than the newest cached bar.
 *  - stale: the newest cached bar is recent enough to still be forming, so it
 *           must be re-fetched even when the window is otherwise covered.
 *
 * Recover missing intraday bars only between timestamps aligned to the
 * same grid. Skip regular weekend closures. Callers bound retries for
 * holidays, quiet periods and instrument-specific sessions.
 *
 * `existing` must be ascending by `ts`.
 */
export function detectGaps(
  existing: Candle[],
  from: number,
  to: number,
  barMs: number,
  now: number = Date.now(),
): CandleGap[] {
  if (existing.length === 0) {
    if (isClosedMarketWindow(from, to, barMs)) return [];
    return [{ from, to, reason: 'cold' }];
  }

  const gaps: CandleGap[] = [];
  const dbMin = existing[0].ts;
  const dbMax = existing[existing.length - 1].ts;

  if (dbMin - from >= barMs) {
    gaps.push({ from, to: dbMin, reason: 'head' });
  }

  if (to - dbMax >= barMs) {
    if (!isClosedMarketTail(dbMax, to, barMs)) {
      gaps.push({ from: dbMax, to, reason: 'tail' });
    }
  } else if (dbMax >= now - 2 * barMs) {
    // Window is covered, but the latest bar is fresh enough that it may still
    // be forming — refresh it (and anything up to now) so the open bar updates.
    gaps.push({ from: dbMax, to: now, reason: 'stale' });
  }

  // For daily bars, let the provider decide which dates traded. Its session
  // date may not match the New York weekday at the opening timestamp.
  {
    for (let i = 1; i < existing.length; i++) {
      const left = existing[i - 1].ts;
      const right = existing[i].ts;
      if ((right - left) % barMs !== 0) continue;
      let start: number | undefined;
      for (let ts = left + barMs; ts < right; ts += barMs) {
        if (barMs >= 24 * 60 * 60 * 1000 || !isForexWeekend(ts)) start ??= ts;
        else if (start !== undefined) {
          gaps.push({ from: start, to: ts - barMs, reason: 'interior' });
          start = undefined;
        }
      }
      if (start !== undefined) {
        gaps.push({ from: start, to: right - barMs, reason: 'interior' });
      }
    }
  }

  return gaps;
}
