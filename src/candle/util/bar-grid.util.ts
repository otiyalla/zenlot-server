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
 * Leave out off-grid bars that overlap another bar: one on the grid always
 * wins, then the newer one. An off-grid bar nothing overlaps is kept, since it
 * is the only data for its time. `bars` must be ascending by `ts`.
 */
export function dropOverlappingBars(bars: Candle[], barMs: number): Candle[] {
  const onGrid = new Set(
    bars.filter((bar) => !isOffGrid(bar.ts, barMs)).map((bar) => bar.ts),
  );
  if (onGrid.size === bars.length) return bars;

  const kept: Candle[] = [];
  let next = Infinity;
  for (const bar of [...bars].reverse()) {
    if (isOffGrid(bar.ts, barMs)) {
      const slot = Math.floor(bar.ts / barMs) * barMs;
      if (onGrid.has(slot) || onGrid.has(slot + barMs)) continue;
      if (bar.ts + barMs > next) continue;
    }
    kept.push(bar);
    next = bar.ts;
  }
  return kept.reverse();
}
