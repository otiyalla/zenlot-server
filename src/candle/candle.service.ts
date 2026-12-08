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
import { detectGaps } from './util/gap-detection.util';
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
}

export interface LiveCandleUpdate {
  /** Legacy clients can still read the latest bar. */
  bar: CandleDto;
  /** Ordered recent bars, including corrections to already displayed bars. */
  bars: CandleDto[];
  source?: CandleSource;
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
    const head = await this.prisma.candle.findFirst({
      where: { pair, timeframe },
      orderBy: { ts: 'desc' },
      select: { source: true },
    });
    let source = this.providers.find((p) => p.source === head?.source)?.source;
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

    let repairs = 0;
    for (const gap of detectGaps(existing, from, to, barMs, now)) {
      if (gap.reason !== 'interior' || !source) continue;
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
    if (repairs)
      existing = await this.readRange(pair, timeframe, from, to, source);
    return {
      symbol: pair,
      timeframe,
      precision: this.precisionFor(pair),
      source,
      candles: existing.map((c) => ({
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
      .then(({ candles: bars, source }) => {
        const bar = bars[bars.length - 1];
        return bar ? { bar, bars, source } : null;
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
    const rows = await this.prisma.candle.findMany({
      where: {
        pair,
        timeframe,
        ...(source ? { source } : {}),
        ts: { gte: new Date(from), lte: new Date(to) },
      },
      orderBy: { ts: 'asc' },
    });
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
        const candles = (
          await provider.fetchCandles(pair, timeframe, from, to)
        ).filter(
          (bar) => bar.ts >= from && bar.ts <= to && hasValidPrices(bar),
        );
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
          return this.prisma.candle.upsert({
            where: {
              pair_timeframe_ts: { pair, timeframe, ts: new Date(c.ts) },
            },
            create: { pair, timeframe, ts: new Date(c.ts), ...data },
            update: data,
          });
        }),
      );
    }
  }
}
