import { Candle, CandleSource, Timeframe } from '../interface/candle.interface';
import { timeframeSpec } from './timeframe.util';

/**
 * Whether stored bars of this series may start off the bar grid. Massive's
 * intraday bars used to start wherever the request did. Its daily bars, and
 * other providers' bars, keep the provider's own boundaries.
 */
export function mayBeOffGrid(
  source: CandleSource | undefined,
  timeframe: Timeframe,
): boolean {
  return (
    source === 'massive' && timeframeSpec(timeframe).massive.timespan !== 'day'
  );
}

export function isOffGrid(ts: number, barMs: number): boolean {
  return ts % barMs !== 0;
}

/**
 * Leave out off-grid bars that overlap another bar. Each slot of the grid keeps
 * its bar on the grid, or else its newest one, and an off-grid bar gives way to
 * the one kept in the next slot. One that nothing overlaps stays, since it is
 * the only data for its time. A bar's fate depends only on its own slot and the
 * next, so every window that holds both gives the same answer. `bars` must be
 * ascending by `ts`.
 */
export function dropOverlappingBars(bars: Candle[], barMs: number): Candle[] {
  if (!bars.some((bar) => isOffGrid(bar.ts, barMs))) return bars;

  const slots = new Map<number, Candle>();
  for (const bar of bars) {
    const slot = Math.floor(bar.ts / barMs) * barMs;
    const current = slots.get(slot);
    if (!current || isOffGrid(current.ts, barMs)) slots.set(slot, bar);
  }
  return [...slots]
    .filter(([slot, bar]) => {
      const next = slots.get(slot + barMs);
      return !next || next.ts >= bar.ts + barMs;
    })
    .map(([, bar]) => bar);
}

/** Whether bars outside [from, to] could change which of `bars` are kept. */
export function needsNeighbours(
  bars: Candle[],
  from: number,
  to: number,
  barMs: number,
): boolean {
  const starts = new Set(bars.map((bar) => bar.ts));
  return bars.some((bar) => {
    if (!isOffGrid(bar.ts, barMs)) return false;
    const slot = Math.floor(bar.ts / barMs) * barMs;
    // A bar on the grid settles it, whatever else is stored.
    if (starts.has(slot) || starts.has(slot + barMs)) return false;
    return slot < from || slot + 2 * barMs > to;
  });
}
