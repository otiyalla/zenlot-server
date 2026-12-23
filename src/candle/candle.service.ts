import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import axios from 'axios';
import { PrismaService } from '../prisma/prisma.service';
import {
  Candle,
  CANDLE_PROVIDERS,
  CandleProvider,
  CandleSource,
  Timeframe,
} from './interface/candle.interface';
import { normalizePair } from './util/symbol.util';
import { timeframeSpec } from './util/timeframe.util';
import { detectGaps, isForexWeekend } from './util/gap-detection.util';
import { ProviderBudget } from './util/provider-budget';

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

/** Default bars to return when the caller doesn't bound the window. */
const DEFAULT_BAR_COUNT = 300;
/** Maximum number of bars accepted in a single request. */
const MAX_BAR_COUNT = 300;
/** Upsert chunk size to keep transactions bounded. */
const UPSERT_CHUNK = 200;
const LIVE_WINDOW_TOLERANCE_MS = 30_000;
const NEW_BAR_GRACE_MS = 5 * 60_000;
const MIN_HISTORY_COVERAGE = 0.75;
const METALS = /^(XAU|XAG)/;
const NEW_YORK_CLOCK = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hour: 'numeric',
  hourCycle: 'h23',
});

function isRegularlyClosed(pair: string, time: number): boolean {
  return (
    isForexWeekend(time) ||
    (METALS.test(pair) && NEW_YORK_CLOCK.format(time) === '17')
  );
}

const RECOVERY_PROBE_MS = 15 * 60_000;
const RECOVERY_CACHE_SIZE = 2_000;
const RECOVERY_CONFIRMATIONS = 2;

const INTERIOR_RETRY_MS = 60 * 60 * 1000;
const MAX_INTERIOR_FILLS = 3;
const MAX_INTERIOR_RETRY_KEYS = 2_000;

const PRICE_PRECISION: Record<string, number> = { JPY: 3, XAG: 3, XAU: 2 };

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
  private readonly gapFillInflight = new Map<
    string,
    Promise<CandleSource | undefined>
  >();
  private readonly seriesQueue = new Map<string, Promise<unknown>>();
  private readonly seriesInflight = new Map<string, Promise<CandleSeries>>();
  private readonly liveInflight = new Map<
    string,
    Promise<LiveCandleUpdate | null>
  >();
  private readonly interiorRetry = new Map<string, number>();
  private readonly recovery = new Map<
    string,
    { nextAt: number; successes: number }
  >();

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CANDLE_PROVIDERS)
    private readonly providers: CandleProvider[],
    private readonly budget: ProviderBudget = new ProviderBudget(),
  ) {}

  /**
   * Read-through cache entry point. Returns the requested window from Postgres,
   * fetching+persisting any missing/stale sub-ranges from upstream first. If all
   * providers fail, whatever is already cached is still returned (degraded, not
   * an error) so a transient upstream outage doesn't break the chart.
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

    // Serialize source selection and backfill for this market within a server
    // process; different pairs/timeframes still run concurrently.
    const key = `${pair}:${params.timeframe}`;
    const rangeKey = `${key}:${from}:${to}`;
    const inflight = this.seriesInflight.get(rangeKey);
    if (inflight) return inflight;
    const previous = this.seriesQueue.get(key);
    const request = (async () => {
      await previous?.catch(() => undefined);
      return this.loadSeries(pair, params.timeframe, from, to, now);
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
    let source = this.providers.find((p) => p.source === head?.source)?.source;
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
    for (const gap of edges) {
      const fetched = await this.fillGap(
        pair,
        timeframe,
        gap.from,
        gap.to,
        source,
      );
      source ??= fetched;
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
    return this.toSeries(
      pair,
      timeframe,
      existing,
      source,
      enabled && to >= now - LIVE_WINDOW_TOLERANCE_MS ? false : undefined,
    );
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
    let repairs = 0;
    for (const gap of detectGaps(existing, from, to, barMs, now)) {
      if (gap.reason !== 'interior') continue;
      if (repairs >= MAX_INTERIOR_FILLS) break;
      const key = `${pair}:${timeframe}:${source}:${gap.from}:${gap.to}`;
      if ((this.interiorRetry.get(key) ?? 0) > now) continue;
      this.interiorRetry.delete(key);
      this.interiorRetry.set(key, now + INTERIOR_RETRY_MS);
      if (this.interiorRetry.size > MAX_INTERIOR_RETRY_KEYS) {
        for (const oldest of this.interiorRetry.keys()) {
          this.interiorRetry.delete(oldest);
          break;
        }
      }
      repairs++;
      await this.fillGap(pair, timeframe, gap.from, gap.to + barMs - 1, source);
    }
    return repairs
      ? this.readRange(pair, timeframe, from, to, source)
      : existing;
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
      !isRegularlyClosed(pair, start) ||
      !isRegularlyClosed(pair, start + duration - 1);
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
      await this.upsertCandles(pair, timeframe, result.candles, result.source);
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
      const args = {
        where: { pair, timeframe, source, ts: { lte: new Date(to) } },
        orderBy: { ts: 'desc' as const },
      };
      const [legacy, isolated] = await Promise.all([
        this.prisma.candle.findFirst(args),
        this.prisma.candleProviderBar.findFirst(args),
      ]);
      const last =
        isolated && (!legacy || isolated.ts >= legacy.ts) ? isolated : legacy;
      if (
        last &&
        hasValidPrices({
          ...last,
          ts: +last.ts,
          volume: last.volume ?? undefined,
        })
      ) {
        cached.push({
          ...last,
          ts: +last.ts,
          volume: last.volume ?? undefined,
        });
      }
    }
    return this.toSeries(pair, timeframe, cached, source, true);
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
    const probe = await this.fetchFromProviders(
      pair,
      timeframe,
      from,
      now,
      primary,
    );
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
    await this.upsertCandles(pair, timeframe, result.candles, result.source);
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
    const request = this.getCandles({
      symbol: pair,
      timeframe,
      from: now - 3 * spec.durationMs,
      to: now,
    })
      .then(({ candles: bars, source, stale }) => {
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
  ): Promise<CandleSource | undefined> {
    const key = `${pair}:${timeframe}:${source ?? 'any'}:${from}:${to}`;
    const inflight = this.gapFillInflight.get(key);
    if (inflight) return inflight;

    const request = (async () => {
      try {
        const result = await this.fetchFromProviders(
          pair,
          timeframe,
          from,
          to,
          source,
        );
        if (result && result.candles.length > 0) {
          await this.upsertCandles(
            pair,
            timeframe,
            result.candles,
            result.source,
          );
          return result.source;
        }
      } finally {
        this.gapFillInflight.delete(key);
      }
    })();

    this.gapFillInflight.set(key, request);
    return request;
  }

  private async readRange(
    pair: string,
    timeframe: Timeframe,
    from: number,
    to: number,
    source?: CandleSource,
  ): Promise<Candle[]> {
    const query = {
      where: {
        pair,
        timeframe,
        ...(source ? { source } : {}),
        ts: { gte: new Date(from), lte: new Date(to) },
      },
      orderBy: { ts: 'asc' as const },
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
    }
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
  ): Promise<FetchResult | null> {
    for (const provider of this.providers) {
      if (source && provider.source !== source) continue;
      if (!provider.isConfigured() || !this.budget.canUse(provider.source)) {
        continue;
      }
      try {
        const candles = (await provider.fetchCandles(pair, timeframe, from, to))
          .filter(
            (bar) => bar.ts >= from && bar.ts <= to && hasValidPrices(bar),
          )
          .sort((a, b) => a.ts - b.ts);
        this.budget.recordSuccess(provider.source);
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
   * Persist fetched bars. Inserts new bars and updates existing ones (so the
   * forming/last bar refreshes). Chunked upserts in a transaction.
   */
  private async upsertCandles(
    pair: string,
    timeframe: Timeframe,
    candles: Candle[],
    source: CandleSource,
  ): Promise<void> {
    for (let i = 0; i < candles.length; i += UPSERT_CHUNK) {
      const chunk = candles.slice(i, i + UPSERT_CHUNK);
      await this.prisma.$transaction(
        chunk.map((c) => {
          const data = {
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
            volume: Number.isFinite(c.volume) ? c.volume : null,
            source,
          };
          const ts = new Date(c.ts);
          const create = { pair, timeframe, ts, ...data };
          if (process.env.CANDLE_FAILOVER_ENABLED === 'true') {
            return this.prisma.candleProviderBar.upsert({
              where: {
                pair_timeframe_source_ts: { pair, timeframe, source, ts },
              },
              create,
              update: data,
            });
          }
          return this.prisma.candle.upsert({
            where: { pair_timeframe_ts: { pair, timeframe, ts } },
            create,
            update: data,
          });
        }),
      );
    }
  }
}
