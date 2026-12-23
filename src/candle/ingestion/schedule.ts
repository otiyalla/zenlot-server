import { isRegularlyClosed } from '../util/gap-detection.util';
import { timeframeSpec } from '../util/timeframe.util';
import { RefreshState, Series } from './active-series';

/** How often a series with live subscribers is refreshed. */
export const WATCHED_REFRESH_MS = 5 * 60_000;
/** Retry delay after a failed refresh. */
export const RETRY_MS = 5 * 60_000;
/** Give the provider this long to settle a bar after it closes. */
export const BAR_CLOSE_GRACE_MS = 60_000;

export function isDue(
  series: Series,
  state: RefreshState | undefined,
  watched: boolean,
  now: number,
): boolean {
  if (!state) return true;
  if (!state.ok) return now - state.at >= RETRY_MS;
  // A successful refresh after the market closes settles the last bar.
  if (
    isRegularlyClosed(series.pair, now) &&
    isRegularlyClosed(series.pair, state.at)
  ) {
    return false;
  }
  if (watched && now - state.at >= WATCHED_REFRESH_MS) return true;
  const barMs = timeframeSpec(series.timeframe).durationMs;
  const lastClose =
    Math.floor((now - BAR_CLOSE_GRACE_MS) / barMs) * barMs + BAR_CLOSE_GRACE_MS;
  return state.at < lastClose;
}
