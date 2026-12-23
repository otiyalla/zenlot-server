import { IngestionBudget } from './ingestion/ingestion-budget';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import axios from 'axios';
import { Prisma, PrismaClient } from '../../prisma/generated/prisma/client';
import { BACKGROUND_PRISMA } from '../prisma/background-prisma';
import {
  Candle,
  CANDLE_PROVIDERS,
  CandleProvider,
  CandleSource,
  Timeframe,
} from './interface/candle.interface';
import { normalizePair } from './util/symbol.util';
import { timeframeSpec } from './util/timeframe.util';
import {
  detectGaps,
  isRegularlyClosed,
  isTradingSlot,
} from './util/gap-detection.util';
import {
  dropOverlappingBars,
  isOffGrid,
  mayBeOffGrid,
  needsNeighbours,
} from './util/bar-grid.util';
import { ProviderBudget } from './util/provider-budget';
import {
  ACTIVE_TTL_MS,
  ActiveSeries,
  RefreshState,
} from './ingestion/active-series';
import { isBackgroundIngestionEnabled } from './ingestion/ingestion.config';
import { BAR_CLOSE_GRACE_MS } from './ingestion/schedule';

export interface CandleDto {
  /** UNIX timestamp in seconds (UTC) — the shape lightweight-charts expects. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

export interface CandleSeries {
  symbol: string;
  timeframe: Timeframe;
  /** Decimal places this pair quotes to (5 default, 3 for JPY/XAG, 2 for XAU). */
  precision: number;
  candles: CandleDto[];
  source?: CandleSource;
  stale?: boolean;
}

export interface LiveCandleUpdate {
  /** Legacy clients can still read the latest bar. */
  bar: CandleDto;
  /** Ordered recent bars, including corrections to already displayed bars. */
  bars: CandleDto[];
  source?: CandleSource;
  stale?: boolean;
}

interface FetchResult {
  candles: Candle[];
  source: CandleSource;
}

/**
 * Outcome of a background refresh. `deferred` means the call allowance ran out
 * before any provider was asked, so it is not a failed attempt.
 */
export type RefreshResult = 'refreshed' | 'failed' | 'deferred';

interface GapFill {
  /** Set when bars were fetched and stored. */
  source?: CandleSource;
  /** True when no provider could be asked successfully. */
  failed: boolean;
}

/** Default bars to return when the caller doesn't bound the window. */
const DEFAULT_BAR_COUNT = 300;
/** Newest bars sent with each live update. */
const LIVE_BAR_COUNT = 3;
/** Maximum number of bars accepted in a single request. */
const MAX_BAR_COUNT = 300;
const LIVE_WINDOW_TOLERANCE_MS = 30_000;
const NEW_BAR_GRACE_MS = 5 * 60_000;
const MIN_HISTORY_COVERAGE = 0.75;
/** With background ingestion, older data than this is reported as delayed. */
const MAX_INGEST_AGE_MS = 10 * 60_000;

const RECOVERY_PROBE_MS = 15 * 60_000;
const RECOVERY_CACHE_SIZE = 2_000;
const RECOVERY_CONFIRMATIONS = 2;

const INTERIOR_RETRY_MS = 60 * 60 * 1000;
/** Wait after a grid repair got no answer, past a rate limit's cooldown. */
const FAILED_GRID_RETRY_MS = 2 * 60_000;
const MAX_INTERIOR_FILLS = 3;
const MAX_INTERIOR_RETRY_KEYS = 2_000;

const PRICE_PRECISION: Record<string, number> = { JPY: 3, XAG: 3, XAU: 2 };

type StoredCandle = Prisma.candleCreateManyInput & {
  ts: Date;
  volume: number | null;
};

function isSameBar(
  a: Omit<StoredCandle, 'pair' | 'timeframe'>,
  b: StoredCandle,
): boolean {
  return (
    a.open === b.open &&
    a.high === b.high &&
    a.low === b.low &&
    a.close === b.close &&
    a.volume === b.volume &&
    a.source === b.source
  );
}

function hasValidPrices({ open, high, low, close }: Candle): boolean {
  return (
    [open, high, low, close].every(Number.isFinite) &&
    low > 0 &&
    low <= Math.min(open, close) &&
    high >= Math.max(open, close)
  );
}

@Injectable()
export class CandleService {
  private readonly logger = new Logger(CandleService.name);
  private readonly gapFillInflight = new Map<string, Promise<GapFill>>();
  private readonly seriesQueue = new Map<string, Promise<unknown>>();
  private readonly seriesInflight = new Map<string, Promise<CandleSeries>>();
  /** Separate from seriesInflight, which a read in here may wait on. */
  private readonly ingestedInflight = new Map<string, Promise<CandleSeries>>();
  private readonly liveInflight = new Map<
    string,
    Promise<LiveCandleUpdate | null>
  >();
  private readonly interiorRetry = new Map<string, number>();
  private readonly recovery = new Map<
    string,
    { nextAt: number; successes: number }
  >();

  /** Allowance outcomes of the refresh in progress; the job runs one at a time. */
  private allowance = { granted: 0, denied: 0 };

  constructor(
    // Charts read and write hundreds of bars at a time, so they skip Accelerate
    // whenever BACKGROUND_DATABASE_URL is set.
    @Inject(BACKGROUND_PRISMA) private readonly prisma: PrismaClient,
    @Inject(CANDLE_PROVIDERS)
    private readonly providers: CandleProvider[],
    private readonly budget: ProviderBudget = new ProviderBudget(),
    @Optional() private readonly series?: ActiveSeries,
    @Optional() private readonly ingestionBudget?: IngestionBudget,
  ) {}

  /**
   * Read-through cache entry point. Returns the requested window from Postgres,
   * fetching+persisting any missing/stale sub-ranges from upstream first. If the
   * refresh fails, whatever is already cached is still returned (degraded, not
   * an error) so a provider or write failure doesn't break the chart.
   */
  async getCandles(params: {
    symbol: string;
    timeframe: Timeframe;
    from?: number;
    to?: number;
  }): Promise<CandleSeries> {
    const pair = normalizePair(params.symbol);
    const spec = timeframeSpec(params.timeframe);
    const now = Date.now();

    // Bound the window. Default to the last DEFAULT_BAR_COUNT bars; never allow
    // a `to` beyond the current forming bar or an upstream fetch spanning more
    // than MAX_BAR_COUNT bars.
    const to = Math.min(params.to ?? now, now + spec.durationMs);
    const from = params.from ?? to - DEFAULT_BAR_COUNT * spec.durationMs;
    if (from >= to) {
      throw new BadRequestException(
        'Candle window start must be earlier than its end',
      );
    }
    if (to - from > MAX_BAR_COUNT * spec.durationMs) {
      throw new BadRequestException(
        `Candle window cannot exceed ${MAX_BAR_COUNT} ${params.timeframe} bars`,
      );
    }

    // Key on what the caller asked for, not the resolved window: default
    // windows move every millisecond but must share one in-flight refresh.
    const rangeKey = `${pair}:${params.timeframe}:${params.from ?? 'default'}:${params.to ?? 'default'}`;
    const load = (key: string) =>
      this.enqueue(pair, params.timeframe, key, from, to, now);
    if (!this.ingestionSeries()) return load(rangeKey);
    // Looked up per request, so one made after a provider switch never joins
    // work begun for the previous provider.
    const source = await this.selectSource(pair, params.timeframe);
    const sourceKey = `${rangeKey}:${source ?? 'none'}`;
    const inflight = this.ingestedInflight.get(sourceKey);
    if (inflight) return inflight;
    const request = this.readIngested(
      pair,
      params.timeframe,
      from,
      to,
      now,
      source,
      () => load(sourceKey),
    ).finally(() => {
      this.ingestedInflight.delete(sourceKey);
    });
    this.ingestedInflight.set(sourceKey, request);
    return request;
  }

  /**
   * Fetch and store the newest bars of a series; used by the ingestion job.
   */
  async refreshSeries(
    symbol: string,
    timeframe: Timeframe,
  ): Promise<RefreshResult> {
    this.allowance = { granted: 0, denied: 0 };
    if (await this.fetchNewest(symbol, timeframe)) return 'refreshed';
    return this.allowanceSpent() ? 'deferred' : 'failed';
  }

  /** Whether this refresh was stopped by our own limit, not by a provider. */
  private allowanceSpent(): boolean {
    return this.allowance.denied > 0 && this.allowance.granted === 0;
  }

  /** Returns false when the data could not be brought up to date. */
  private async fetchNewest(
    symbol: string,
    timeframe: Timeframe,
  ): Promise<boolean> {
    const pair = normalizePair(symbol);
    const barMs = timeframeSpec(timeframe).durationMs;
    const now = Date.now();
    const oldest = now - DEFAULT_BAR_COUNT * barMs;
    try {
      // Fetch from the last stored bar, or the whole window for a new series.
      const source = await this.selectSource(pair, timeframe);
      const last = (
        await this.readRange(pair, timeframe, oldest, now, source, 1)
      ).at(-1);
      const from = last
        ? Math.max(oldest, Math.min(last.ts - barMs, now - 3 * barMs))
        : oldest;
      if (
        this.ingestionBudget &&
        (process.env.CANDLE_FAILOVER_ENABLED !== 'true' ||
          isRegularlyClosed(pair, now))
      ) {
        // Background refresh must actually ask for the most recent bars.
        // Normal chart gap detection can find nothing to fetch in a warm or
        // closed window, but that doesn't settle the previous forming bar.
        const result = await this.fetchFromProviders(
          pair,
          timeframe,
          from,
          now,
          source,
        );
        if (!result) return false;
        await this.saveCandles(pair, timeframe, result.candles, result.source);
        // An answer without the latest closed bar still needs a retry. The
        // weekend close ends a session's last bar early, however long it is.
        const newest = result.candles[result.candles.length - 1];
        const settled = now - BAR_CLOSE_GRACE_MS;
        return !this.hasTradingSlot(
          pair,
          newest.ts + barMs,
          isRegularlyClosed(pair, settled) ? settled : settled - barMs,
          barMs,
          settled,
        );
      }
      const series = await this.enqueue(
        pair,
        timeframe,
        `${pair}:${timeframe}:refresh`,
        from,
        now,
        now,
      );
      return series.stale !== true;
    } catch (error) {
      this.logger.error(
        `Candle ingestion failed for ${pair} ${timeframe}: ${(error as Error).message}`,
      );
      Sentry.captureException(error, {
        extra: { context: 'CandleService.refreshSeries', pair, timeframe },
      });
      return false;
    }
  }

  /** Whether any bar was ever stored, which a made-up pair never has. */
  async hasStoredBars(symbol: string, timeframe: Timeframe): Promise<boolean> {
    try {
      const source = await this.selectSource(normalizePair(symbol), timeframe);
      return source !== undefined;
    } catch (error) {
      this.logger.warn(
        `Could not check stored bars for ${symbol} ${timeframe}: ${(error as Error).message}`,
      );
      return false;
    }
  }

  /** The registry, when chart reads are served by background ingestion. */
  private ingestionSeries(): ActiveSeries | undefined {
    return isBackgroundIngestionEnabled() ? this.series : undefined;
  }

  /**
   * Read path with background ingestion: serve stored bars and leave the newest
   * ones to the job. `fetch` still runs for history that was never stored.
   */
  private async readIngested(
    pair: string,
    timeframe: Timeframe,
    from: number,
    to: number,
    now: number,
    source: CandleSource | undefined,
    fetch: () => Promise<CandleSeries>,
  ): Promise<CandleSeries> {
    const registry = this.series as ActiveSeries;
    const key = { pair, timeframe };
    const barMs = timeframeSpec(timeframe).durationMs;
    const live = to >= now - barMs;
    const state = live ? await registry.state(key) : undefined;
    const existing = await this.readRange(pair, timeframe, from, to, source);
    const missingHistory =
      !existing.length ||
      // A series the job isn't refreshing yet has no recent bars to rely on.
      (live && (!state || now - state.at > ACTIVE_TTL_MS)) ||
      detectGaps(existing, from, to, barMs, now).some(
        (gap) =>
          (gap.reason === 'head' &&
            this.hasTradingSlot(pair, gap.from, gap.to, barMs)) ||
          (!live && gap.reason === 'tail'),
      );
    if (missingHistory) {
      const fetched = await fetch();
      // A pair no provider has bars for must not become a background series.
      if (live && fetched.candles.length) {
        // Register only once fetched, or a sweep would see a never-refreshed
        // series and download the same window alongside this request.
        // With bars already stored, the request may only have added history, so
        // whether the newest ones are due stays the job's call.
        if (!existing.length) {
          await registry.markRefreshed(key, fetched.stale !== true, now);
        }
        await registry.touch(key, now);
      }
      return fetched;
    }
    if (live) void registry.touch(key, now);

    let bars = existing;
    let repairFailed = false;
    if (source) {
      try {
        bars = await this.repairInteriorGaps(
          pair,
          timeframe,
          from,
          to,
          now,
          source,
          existing,
        );
      } catch (error) {
        // The stored bars are still good to show.
        repairFailed = true;
        this.logger.error(
          `Candle gap repair failed for ${pair} ${timeframe}: ${(error as Error).message}`,
        );
        Sentry.captureException(error, {
          extra: { context: 'CandleService.readIngested', pair, timeframe },
        });
      }
    }
    return this.toSeries(
      pair,
      timeframe,
      bars,
      source,
      repairFailed ||
        (live ? this.isDelayed(pair, timeframe, bars, state, now) : undefined),
    );
  }

  /** Stored bars for a live push; never calls a provider. */
  private async readLive(
    pair: string,
    timeframe: Timeframe,
  ): Promise<CandleSeries> {
    const barMs = timeframeSpec(timeframe).durationMs;
    const now = Date.now();
    const source = await this.selectSource(pair, timeframe);
    let bars = await this.readRange(
      pair,
      timeframe,
      now - DEFAULT_BAR_COUNT * barMs,
      now,
      source,
      LIVE_BAR_COUNT,
    );
    if (!bars.length && source) {
      // Subscribers still need the last known bar to be told it is delayed.
      const last = await this.lastStoredBar(pair, timeframe, source, now);
      if (last) bars = [last];
    }
    const state = await this.series?.state({ pair, timeframe });
    return this.toSeries(
      pair,
      timeframe,
      bars,
      source,
      this.isDelayed(pair, timeframe, bars, state, now),
    );
  }

  private isDelayed(
    pair: string,
    timeframe: Timeframe,
    bars: Candle[],
    state: RefreshState | undefined,
    now: number,
  ): boolean {
    const last = bars.at(-1);
    if (!last || !state?.ok) return true;
    if (this.isOutdated(pair, timeframe, last, now)) return true;
    const closed =
      isRegularlyClosed(pair, now) && isRegularlyClosed(pair, state.at);
    return !closed && now - state.at > MAX_INGEST_AGE_MS;
  }

  /** Whether the market has traded long enough since `last` for a newer bar. */
  private isOutdated(
    pair: string,
    timeframe: Timeframe,
    last: Candle,
    now: number,
  ): boolean {
    const barMs = timeframeSpec(timeframe).durationMs;
    const expected = now - NEW_BAR_GRACE_MS;
    return this.hasTradingSlot(
      pair,
      last.ts + barMs,
      expected,
      barMs,
      expected,
    );
  }

  /**
   * Whether any bar starting in [from, to) falls in trading hours. `until`
   * leaves out trading after it, such as a Sunday reopening still to come.
   */
  private hasTradingSlot(
    pair: string,
    from: number,
    to: number,
    barMs: number,
    until = Infinity,
  ): boolean {
    for (let start = from; start < to; start += barMs) {
      if (isTradingSlot(pair, start, Math.min(barMs, until - start))) {
        return true;
      }
    }
    return false;
  }

  /**
   * Read-through load, serialized per market within a server process so source
   * selection and backfill don't race; other markets still run concurrently.
   */
  private async enqueue(
    pair: string,
    timeframe: Timeframe,
    rangeKey: string,
    from: number,
    to: number,
    now: number,
  ): Promise<CandleSeries> {
    const key = `${pair}:${timeframe}`;
    const inflight = this.seriesInflight.get(rangeKey);
    if (inflight) return inflight;
    const previous = this.seriesQueue.get(key);
    const request = (async () => {
      await previous?.catch(() => undefined);
      try {
        return await this.loadSeries(pair, timeframe, from, to, now);
      } catch (error) {
        return this.loadStoredSeries(pair, timeframe, from, to, error);
      }
    })();
    this.seriesQueue.set(key, request);
    this.seriesInflight.set(rangeKey, request);
    try {
      return await request;
    } finally {
      this.seriesInflight.delete(rangeKey);
      if (this.seriesQueue.get(key) === request) this.seriesQueue.delete(key);
    }
  }

  private async loadSeries(
    pair: string,
    timeframe: Timeframe,
    from: number,
    to: number,
    now: number,
  ): Promise<CandleSeries> {
    const enabled = process.env.CANDLE_FAILOVER_ENABLED === 'true';
    let source = await this.selectSource(pair, timeframe);
    if (
      enabled &&
      to >= now - LIVE_WINDOW_TOLERANCE_MS &&
      !isRegularlyClosed(pair, now)
    ) {
      return this.loadResilientSeries(pair, timeframe, from, to, now, source);
    }
    let existing = await this.readRange(pair, timeframe, from, to, source);
    const barMs = timeframeSpec(timeframe).durationMs;

    // Recheck after edge fills: a nonempty provider response can still have
    // an interior hole, even on the first request for a window.
    const edges = detectGaps(existing, from, to, barMs, now).filter(
      (gap) => gap.reason !== 'interior',
    );
    let refreshFailed = false;
    for (const gap of edges) {
      const fill = await this.fillGap(
        pair,
        timeframe,
        gap.from,
        gap.to,
        source,
      );
      source ??= fill.source;
      // A missed backfill of old history doesn't make the newest bars stale.
      if (gap.reason !== 'head') refreshFailed ||= fill.failed;
    }
    if (edges.length)
      existing = await this.readRange(pair, timeframe, from, to, source);

    if (source) {
      existing = await this.repairInteriorGaps(
        pair,
        timeframe,
        from,
        to,
        now,
        source,
        existing,
      );
    }
    // Live windows always say so explicitly: clients keep a delayed badge
    // until they are told `stale: false`.
    let stale =
      refreshFailed ||
      (to >= now - LIVE_WINDOW_TOLERANCE_MS ? false : undefined);
    if (stale === false) {
      // A provider can answer without an error and still have only old bars.
      const last =
        existing.at(-1) ??
        (source && (await this.lastStoredBar(pair, timeframe, source, to)));
      // With no bar at all, only a closed market explains an empty chart.
      stale = last
        ? this.isOutdated(pair, timeframe, last, now)
        : !isRegularlyClosed(pair, now);
    }
    return this.toSeries(pair, timeframe, existing, source, stale);
  }

  private async selectSource(
    pair: string,
    timeframe: Timeframe,
  ): Promise<CandleSource | undefined> {
    // Select from the whole cache, not from the requested page. Otherwise
    // scrolling back can pick a different provider than the live update.
    const enabled = process.env.CANDLE_FAILOVER_ENABLED === 'true';
    const active = enabled
      ? await this.prisma.candleFeed.findUnique({
          where: { pair_timeframe: { pair, timeframe } },
          select: { source: true },
        })
      : undefined;
    const head =
      active ??
      (await this.prisma.candle.findFirst({
        where: { pair, timeframe },
        orderBy: [{ ts: 'desc' }, { updatedAt: 'desc' }],
        select: { source: true },
      })) ??
      // Historical and closed-market fills do not activate a live feed.
      // Recover their source without promoting it or merging multiple feeds.
      (enabled
        ? await this.prisma.candleProviderBar.findFirst({
            where: { pair, timeframe },
            orderBy: [{ ts: 'desc' }, { updatedAt: 'desc' }, { source: 'asc' }],
            select: { source: true },
          })
        : undefined);
    return this.providers.find((p) => p.source === head?.source)?.source;
  }

  /**
   * Fallback when a refresh throws: serve what is stored, marked stale. With
   * nothing stored (or the read failing too) the original error is rethrown.
   */
  private async loadStoredSeries(
    pair: string,
    timeframe: Timeframe,
    from: number,
    to: number,
    error: unknown,
  ): Promise<CandleSeries> {
    this.logger.error(
      `Candle refresh failed for ${pair} ${timeframe}: ${(error as Error).message}`,
    );
    Sentry.captureException(error, {
      extra: { context: 'CandleService.refresh', pair, timeframe },
    });
    let source: CandleSource | undefined;
    let stored: Candle[];
    try {
      source = await this.selectSource(pair, timeframe);
      stored = await this.readRange(pair, timeframe, from, to, source);
    } catch {
      throw error;
    }
    if (!stored.length) throw error;
    return this.toSeries(pair, timeframe, stored, source, true);
  }

  private async repairInteriorGaps(
    pair: string,
    timeframe: Timeframe,
    from: number,
    to: number,
    now: number,
    source: CandleSource,
    existing: Candle[],
  ): Promise<Candle[]> {
    const barMs = timeframeSpec(timeframe).durationMs;
    existing = await this.replaceOffGridBars(
      pair,
      timeframe,
      from,
      to,
      now,
      source,
      existing,
    );
    let repairs = 0;
    for (const gap of detectGaps(existing, from, to, barMs, now)) {
      if (gap.reason !== 'interior') continue;
      if (repairs >= MAX_INTERIOR_FILLS) break;
      const key = `${pair}:${timeframe}:${source}:${gap.from}:${gap.to}`;
      if (!this.claimRepair(key, now)) continue;
      repairs++;
      await this.fillGap(
        pair,
        timeframe,
        gap.from,
        gap.to + barMs - 1,
        source,
        // Replacing off-grid bars can open a gap where another provider's bar
        // is stored; that bar stays.
        mayBeOffGrid(source, timeframe),
      );
    }
    return repairs
      ? this.readRange(pair, timeframe, from, to, source)
      : existing;
  }

  /** False when this repair was already tried within the retry interval. */
  private claimRepair(key: string, now: number): boolean {
    if ((this.interiorRetry.get(key) ?? 0) > now) return false;
    this.interiorRetry.delete(key);
    this.interiorRetry.set(key, now + INTERIOR_RETRY_MS);
    if (this.interiorRetry.size > MAX_INTERIOR_RETRY_KEYS) {
      for (const oldest of this.interiorRetry.keys()) {
        this.interiorRetry.delete(oldest);
        break;
      }
    }
    return true;
  }

  /**
   * Fetch bars on the grid for the times only off-grid bars cover, in one
   * request. The off-grid rows stay stored, and reads leave them out once the
   * replacements exist, so a failed request loses nothing.
   */
  private async replaceOffGridBars(
    pair: string,
    timeframe: Timeframe,
    from: number,
    to: number,
    now: number,
    source: CandleSource,
    existing: Candle[],
  ): Promise<Candle[]> {
    const barMs = timeframeSpec(timeframe).durationMs;
    // Live polls only need the newest bars; full charts do the repair.
    if (!mayBeOffGrid(source, timeframe) || to - from <= 3 * barMs) {
      return existing;
    }
    const offGrid = existing.filter((bar) => isOffGrid(bar.ts, barMs));
    const last = offGrid.at(-1);
    // Keyed on the last one: the first changes as a live window moves on.
    if (!last) return existing;
    const key = `${pair}:${timeframe}:${source}:grid:${last.ts}`;
    if (!this.claimRepair(key, now)) return existing;
    const fill = await this.fillGap(
      pair,
      timeframe,
      Math.floor(offGrid[0].ts / barMs) * barMs,
      Math.min(last.ts + barMs - 1, now),
      source,
      true,
    );
    if (fill.failed) {
      this.interiorRetry.set(key, now + FAILED_GRID_RETRY_MS);
      return existing;
    }
    return this.readRange(pair, timeframe, from, to, source);
  }

  private async loadResilientSeries(
    pair: string,
    timeframe: Timeframe,
    from: number,
    to: number,
    now: number,
    source?: CandleSource,
  ): Promise<CandleSeries> {
    const duration = timeframeSpec(timeframe).durationMs;
    const freshFrom = now - 3 * duration;
    const historyFrom = now - DEFAULT_BAR_COUNT * duration;
    const cached = source
      ? await this.readRange(pair, timeframe, from, to, source)
      : [];
    const requiresHistory =
      to - from > 3 * duration &&
      (!cached.length || cached[0].ts - from >= duration);
    // Live subscribers only need three bars; a full REST window still needs
    // history even when the provider already has those three bars cached.
    const refreshFrom = requiresHistory ? Math.min(from, freshFrom) : freshFrom;
    const isFresh = (bars: Candle[]) =>
      bars.some(
        (bar) => bar.ts >= now - duration - NEW_BAR_GRACE_MS && bar.ts <= now,
      );
    const tradesDuring = (start: number) =>
      isTradingSlot(pair, start, duration);
    const complete = (bars: Candle[]) => {
      if (!isFresh(bars)) return false;
      const scheduled: number[] = [];
      for (let start = historyFrom; start <= now; start += duration) {
        if (tradesDuring(start)) scheduled.push(start);
      }
      const openBars = bars.filter((bar) => tradesDuring(bar.ts));
      const count = new Set(openBars.map((bar) => bar.ts)).size;
      const minCount = Math.max(
        2,
        Math.ceil(scheduled.length * MIN_HISTORY_COVERAGE),
      );
      // Use trading slots for both coverage checks: a window starting Saturday
      // can be complete even when its first bar is on Sunday evening.
      const leadingAllowance = Math.floor(
        scheduled.length * (1 - MIN_HISTORY_COVERAGE),
      );
      const earliestCoveredBy = scheduled[leadingAllowance] ?? historyFrom;
      return (
        count >= minCount && openBars[0].ts <= earliestCoveredBy + duration
      );
    };
    const readFreshSeries = async (selected: CandleSource) => {
      const bars = await this.readRange(pair, timeframe, from, to, selected);
      const history =
        to - from > 3 * duration
          ? await this.repairInteriorGaps(
              pair,
              timeframe,
              from,
              to,
              now,
              selected,
              bars,
            )
          : bars;
      return this.toSeries(pair, timeframe, history, selected, false);
    };
    const candidates = this.providers.filter((provider) =>
      provider.isConfigured(),
    );
    const active = candidates.find((provider) => provider.source === source);
    const result = active
      ? await this.fetchFromProviders(
          pair,
          timeframe,
          refreshFrom,
          now,
          active.source,
        )
      : null;
    if (result && isFresh(result.candles)) {
      await this.saveCandles(pair, timeframe, result.candles, result.source);
      const recovered = await this.tryRecovery(
        pair,
        timeframe,
        historyFrom,
        now,
        candidates[0]?.source,
        result.source,
        complete,
      );
      return readFreshSeries(recovered ?? result.source);
    }
    for (const provider of candidates) {
      // Our own limit says nothing about the provider's health: keep the feed
      // and let the next sweep ask again.
      if (this.allowanceSpent()) break;
      if (provider.source === active?.source) continue;
      const backup = await this.fetchFromProviders(
        pair,
        timeframe,
        historyFrom,
        now,
        provider.source,
      );
      if (!backup || !complete(backup.candles)) continue;
      await this.activateFeed(pair, timeframe, backup);
      return readFreshSeries(backup.source);
    }
    // A partial or delayed response is not a substitute for fresh data.
    // A live socket still needs to tell an open chart that data is delayed even
    // after its most recent cached bar ages out of the short poll window.
    if (!cached.length && source && to - from <= 3 * duration) {
      const last = await this.lastStoredBar(pair, timeframe, source, to);
      if (last) cached.push(last);
    }
    return this.toSeries(pair, timeframe, cached, source, true);
  }

  /** The newest stored bar up to `to`, however old. */
  private async lastStoredBar(
    pair: string,
    timeframe: Timeframe,
    source: CandleSource,
    to: number,
  ): Promise<Candle | undefined> {
    const args = {
      where: { pair, timeframe, source, ts: { lte: new Date(to) } },
      orderBy: { ts: 'desc' as const },
    };
    const [legacy, isolated] = await Promise.all([
      this.prisma.candle.findFirst(args),
      process.env.CANDLE_FAILOVER_ENABLED === 'true'
        ? this.prisma.candleProviderBar.findFirst(args)
        : null,
    ]);
    const row =
      isolated && (!legacy || isolated.ts >= legacy.ts) ? isolated : legacy;
    if (!row) return undefined;
    const bar = { ...row, ts: +row.ts, volume: row.volume ?? undefined };
    if (!hasValidPrices(bar)) return undefined;
    const barMs = timeframeSpec(timeframe).durationMs;
    if (!mayBeOffGrid(source, timeframe) || !isOffGrid(bar.ts, barMs)) {
      return bar;
    }
    // A bar on the grid that overlaps this one replaces it.
    const from = bar.ts - barMs;
    const bars = await this.readRange(pair, timeframe, from, to, source, 1);
    return bars.at(-1) ?? bar;
  }

  private async tryRecovery(
    pair: string,
    timeframe: Timeframe,
    from: number,
    now: number,
    primary: CandleSource | undefined,
    active: CandleSource,
    complete: (bars: Candle[]) => boolean,
  ): Promise<CandleSource | undefined> {
    if (!primary || primary === active) return;
    const key = `${pair}:${timeframe}`;
    const state = this.recovery.get(key);
    if (state && state.nextAt > now) return;
    if (this.recovery.size >= RECOVERY_CACHE_SIZE && !state) {
      const oldest = this.recovery.keys().next();
      if (!oldest.done) this.recovery.delete(oldest.value);
    }
    const denied = this.allowance.denied;
    const probe = await this.fetchFromProviders(
      pair,
      timeframe,
      from,
      now,
      primary,
    );
    // Never asked, so it neither passed nor failed the probe.
    if (this.allowance.denied > denied) return;
    const successes =
      probe && complete(probe.candles) ? (state?.successes ?? 0) + 1 : 0;
    this.recovery.set(key, { nextAt: now + RECOVERY_PROBE_MS, successes });
    if (probe && successes >= RECOVERY_CONFIRMATIONS) {
      await this.activateFeed(pair, timeframe, probe);
      return primary;
    }
  }

  private async activateFeed(
    pair: string,
    timeframe: Timeframe,
    result: FetchResult,
  ): Promise<void> {
    // Stage the new feed's data before publishing its source. Both providers'
    // history remains separate, so a failed write can't poison the old source.
    await this.saveCandles(pair, timeframe, result.candles, result.source);
    await this.prisma.candleFeed.upsert({
      where: { pair_timeframe: { pair, timeframe } },
      create: { pair, timeframe, source: result.source },
      update: { source: result.source },
    });
    this.recovery.set(`${pair}:${timeframe}`, {
      nextAt: Date.now() + RECOVERY_PROBE_MS,
      successes: 0,
    });
    this.logger.log(
      `Chart feed for ${pair} ${timeframe} is now ${result.source}`,
    );
  }

  private toSeries(
    pair: string,
    timeframe: Timeframe,
    bars: Candle[],
    source?: CandleSource,
    stale?: boolean,
  ): CandleSeries {
    return {
      symbol: pair,
      timeframe,
      precision: this.precisionFor(pair),
      source,
      ...(stale !== undefined ? { stale } : {}),
      candles: bars.map((c) => ({
        time: Math.floor(c.ts / 1000),
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
      })),
    };
  }

  /**
   * Fetch the freshest bar for the live feed: refreshes a small recent window
   * (which re-fetches the forming bar via the stale-gap path) and returns the
   * latest bar, or null if none is available.
   */
  async getLiveUpdate(
    symbol: string,
    timeframe: Timeframe,
  ): Promise<LiveCandleUpdate | null> {
    const pair = normalizePair(symbol);
    const key = `${pair}:${timeframe}`;
    const inflight = this.liveInflight.get(key);
    if (inflight) return inflight;

    // Socket subscriptions milliseconds apart have distinct windows but
    // need the same in-progress snapshot. Never cache settled live results.
    const spec = timeframeSpec(timeframe);
    const now = Date.now();
    const snapshot = this.ingestionSeries()
      ? this.readLive(pair, timeframe)
      : this.getCandles({
          symbol: pair,
          timeframe,
          from: now - 3 * spec.durationMs,
          to: now,
        });
    const request = snapshot
      .then(async ({ candles, source, stale }) => {
        let bars = candles;
        if (!bars.length && stale && source) {
          // Subscribers still need a bar to be told it is delayed.
          const last = await this.lastStoredBar(pair, timeframe, source, now);
          if (last) bars = this.toSeries(pair, timeframe, [last]).candles;
        }
        const bar = bars[bars.length - 1];
        return bar
          ? { bar, bars, source, ...(stale !== undefined ? { stale } : {}) }
          : null;
      })
      .finally(() => {
        this.liveInflight.delete(key);
      });
    this.liveInflight.set(key, request);
    return request;
  }

  private precisionFor(pair: string): number {
    const base = pair.slice(0, 3);
    const quote = pair.slice(3, 6);
    return PRICE_PRECISION[quote] ?? PRICE_PRECISION[base] ?? 5;
  }

  /** Collapse concurrent fills of the same gap into one provider request. */
  private fillGap(
    pair: string,
    timeframe: Timeframe,
    from: number,
    to: number,
    source?: CandleSource,
    keepOtherSources = false,
  ): Promise<GapFill> {
    const key = `${pair}:${timeframe}:${source ?? 'any'}:${from}:${to}:${keepOtherSources}`;
    const inflight = this.gapFillInflight.get(key);
    if (inflight) return inflight;

    const request = (async (): Promise<GapFill> => {
      try {
        let answered = false;
        const result = await this.fetchFromProviders(
          pair,
          timeframe,
          from,
          to,
          source,
          () => (answered = true),
        );
        if (result && result.candles.length > 0) {
          await this.saveCandles(
            pair,
            timeframe,
            result.candles,
            result.source,
            keepOtherSources,
          );
          return { source: result.source, failed: false };
        }
        return { failed: !answered };
      } finally {
        this.gapFillInflight.delete(key);
      }
    })();

    this.gapFillInflight.set(key, request);
    return request;
  }

  /**
   * Stored bars in [from, to] without overlaps, oldest first; only the
   * `newest` few if set.
   */
  private async readRange(
    pair: string,
    timeframe: Timeframe,
    from: number,
    to: number,
    source?: CandleSource,
    newest?: number,
  ): Promise<Candle[]> {
    const stored = await this.readStored(
      pair,
      timeframe,
      from,
      to,
      source,
      newest,
    );
    if (!mayBeOffGrid(source, timeframe)) return stored;

    const barMs = timeframeSpec(timeframe).durationMs;
    // A bar just outside what was read can also replace an off-grid one, and a
    // client may already hold it from another page.
    const widen = newest
      ? stored.some((bar) => isOffGrid(bar.ts, barMs))
      : needsNeighbours(stored, from, to, barMs);
    if (!widen) return dropOverlappingBars(stored, barMs);
    const wider = await this.readStored(
      pair,
      timeframe,
      from - barMs,
      to + 2 * barMs,
      source,
    );
    const inRange = dropOverlappingBars(wider, barMs).filter(
      (bar) => bar.ts >= from && bar.ts <= to,
    );
    return newest ? inRange.slice(-newest) : inRange;
  }

  private async readStored(
    pair: string,
    timeframe: Timeframe,
    from: number,
    to: number,
    source?: CandleSource,
    newest?: number,
  ): Promise<Candle[]> {
    const query = {
      where: {
        pair,
        timeframe,
        ...(source ? { source } : {}),
        ts: { gte: new Date(from), lte: new Date(to) },
      },
      select: {
        ts: true,
        open: true,
        high: true,
        low: true,
        close: true,
        volume: true,
      },
      orderBy: { ts: newest ? ('desc' as const) : ('asc' as const) },
      ...(newest ? { take: newest } : {}),
    };
    const legacy = await this.prisma.candle.findMany(query);
    let rows = legacy;
    if (source && process.env.CANDLE_FAILOVER_ENABLED === 'true') {
      const isolated = await this.prisma.candleProviderBar.findMany(query);
      // Reuse existing history only when it has exactly the same price source.
      const merged = new Map(
        [...legacy, ...isolated].map((row) => [+row.ts, row]),
      );
      rows = [...merged.values()].sort((a, b) => +a.ts - +b.ts);
    } else if (newest) {
      rows = legacy.reverse();
    }
    // Each table returned its newest bars, so the newest overall are in there.
    if (newest) rows = rows.slice(-newest);
    return rows.map((r) => ({
      ts: r.ts.getTime(),
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume ?? undefined,
    }));
  }

  /** Try each provider in priority order until one returns data. */
  private async fetchFromProviders(
    pair: string,
    timeframe: Timeframe,
    from: number,
    to: number,
    source?: CandleSource,
    onAnswer?: () => void,
  ): Promise<FetchResult | null> {
    for (const provider of this.providers) {
      if (source && provider.source !== source) continue;
      if (!provider.isConfigured() || !this.budget.canUse(provider.source)) {
        continue;
      }
      if (this.ingestionBudget) {
        if (!(await this.ingestionBudget.reserve(provider.source))) {
          this.allowance.denied++;
          if (this.allowanceSpent()) return null;
          continue;
        }
        this.allowance.granted++;
      }
      try {
        const candles = (await provider.fetchCandles(pair, timeframe, from, to))
          .filter(
            (bar) => bar.ts >= from && bar.ts <= to && hasValidPrices(bar),
          )
          .sort((a, b) => a.ts - b.ts);
        this.budget.recordSuccess(provider.source);
        onAnswer?.();
        if (candles.length > 0) {
          return { candles, source: provider.source };
        }
      } catch (error) {
        const rateLimited =
          axios.isAxiosError(error) && error.response?.status === 429;
        this.budget.recordFailure(provider.source, rateLimited);
        this.logger.warn(
          `Candle provider ${provider.source} failed for ${pair} ${timeframe} (${rateLimited ? 'rate-limited' : 'error'}): ${(error as Error).message}`,
        );
        Sentry.captureException(error, {
          extra: {
            context: 'fetchFromProviders',
            provider: provider.source,
            pair,
            timeframe,
          },
        });
      }
    }
    this.logger.warn(
      `All candle providers exhausted for ${pair} ${timeframe}; serving cache only`,
    );
    return null;
  }

  /**
   * Persist fetched bars, writing only those that are new or differ from what
   * is stored (typically the forming bar and its predecessor). At most one
   * bulk insert and one bulk upsert, with no transaction: both are safe to
   * repeat, so a partial write is repaired by the next refresh.
   */
  private async saveCandles(
    pair: string,
    timeframe: Timeframe,
    candles: Candle[],
    source: CandleSource,
    keepOtherSources = false,
  ): Promise<void> {
    if (!candles.length) return;
    // One row per timestamp: ON CONFLICT cannot touch the same row twice.
    const rows = [
      ...new Map(
        candles.map((c): [number, StoredCandle] => [
          c.ts,
          {
            pair,
            timeframe,
            ts: new Date(c.ts),
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
            volume: Number.isFinite(c.volume) ? (c.volume as number) : null,
            source,
          },
        ]),
      ).values(),
    ];
    const isolated = process.env.CANDLE_FAILOVER_ENABLED === 'true';
    const times = rows.map((row) => +row.ts);
    const where = {
      pair,
      timeframe,
      ts: {
        gte: new Date(Math.min(...times)),
        lte: new Date(Math.max(...times)),
      },
    };
    const stored = isolated
      ? await this.prisma.candleProviderBar.findMany({
          where: { ...where, source },
        })
      : await this.prisma.candle.findMany({ where });
    const storedByTs = new Map(stored.map((row) => [+row.ts, row]));

    const added: StoredCandle[] = [];
    const changed: StoredCandle[] = [];
    for (const row of rows) {
      const current = storedByTs.get(+row.ts);
      if (!current) added.push(row);
      else if (keepOtherSources && current.source !== source) continue;
      else if (!isSameBar(current, row)) changed.push(row);
    }

    if (added.length) {
      const args = { data: added, skipDuplicates: true };
      const inserted = isolated
        ? await this.prisma.candleProviderBar.createMany(args)
        : await this.prisma.candle.createMany(args);
      // A concurrent insert after the read must not discard this refresh.
      if (inserted && inserted.count < added.length && !keepOtherSources) {
        changed.push(...added);
      }
    }
    if (changed.length) await this.updateCandles(changed, isolated);
  }

  /** Overwrite existing bars in a single statement. */
  private async updateCandles(
    rows: StoredCandle[],
    isolated: boolean,
  ): Promise<void> {
    const table = Prisma.raw(isolated ? '"candleProviderBar"' : '"candle"');
    const key = Prisma.raw(
      isolated
        ? '"pair", "timeframe", "source", "ts"'
        : '"pair", "timeframe", "ts"',
    );
    const now = new Date();
    // Casts are required: Postgres types untyped multi-row VALUES as text.
    const values = rows.map(
      (r) =>
        Prisma.sql`(${r.pair}, ${r.timeframe}, ${r.ts}::timestamp(3), ${r.open}::float8, ${r.high}::float8, ${r.low}::float8, ${r.close}::float8, ${r.volume}::float8, ${r.source}, ${now}::timestamp(3))`,
    );
    await this.prisma.$executeRaw(Prisma.sql`
      INSERT INTO ${table}
        ("pair", "timeframe", "ts", "open", "high", "low", "close", "volume", "source", "updatedAt")
      VALUES ${Prisma.join(values)}
      ON CONFLICT (${key}) DO UPDATE SET
        "open" = EXCLUDED."open",
        "high" = EXCLUDED."high",
        "low" = EXCLUDED."low",
        "close" = EXCLUDED."close",
        "volume" = EXCLUDED."volume",
        "source" = EXCLUDED."source",
        "updatedAt" = EXCLUDED."updatedAt"
    `);
  }
}
