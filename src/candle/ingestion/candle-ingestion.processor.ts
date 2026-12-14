import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger, OnModuleInit } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { Queue } from 'bullmq';
import { CandleLiveService } from '../candle-live.service';
import { CandleService } from '../candle.service';
import {
  CANDLE_PROVIDERS,
  CandleProvider,
} from '../interface/candle.interface';
import { ProviderBudget } from '../util/provider-budget';
import { ActiveSeries, Series, seriesMember } from './active-series';
import {
  CANDLE_INGEST_QUEUE,
  CANDLE_INGESTOR,
  ingestCallsPerMinute,
  isBackgroundIngestionEnabled,
} from './ingestion.config';
import { isDue } from './schedule';

const SCHEDULER_ID = 'candle-sweep';
const SWEEP_EVERY_MS = 60_000;

/**
 * Keeps active candle series warm so chart reads don't call providers. One
 * sweep job (concurrency 1) refreshes due series in turn, watched ones first,
 * and stops once the primary provider's per-minute budget is used up.
 */
@Processor(CANDLE_INGEST_QUEUE)
export class CandleIngestionProcessor
  extends WorkerHost
  implements OnModuleInit
{
  private readonly logger = new Logger(CandleIngestionProcessor.name);

  constructor(
    @InjectQueue(CANDLE_INGEST_QUEUE) private readonly queue: Queue,
    @Inject(CANDLE_INGESTOR) private readonly ingestor: CandleService,
    private readonly series: ActiveSeries,
    private readonly live: CandleLiveService,
    private readonly budget: ProviderBudget,
    @Inject(CANDLE_PROVIDERS) private readonly providers: CandleProvider[],
  ) {
    super();
  }

  async onModuleInit(): Promise<void> {
    try {
      if (!isBackgroundIngestionEnabled()) {
        // Clean up after the flag is switched off.
        await this.queue.removeJobScheduler(SCHEDULER_ID);
        return;
      }
      await this.queue.setGlobalConcurrency(1);
      await this.queue.upsertJobScheduler(
        SCHEDULER_ID,
        { every: SWEEP_EVERY_MS },
        {
          name: 'sweep',
          opts: { attempts: 1, removeOnComplete: true, removeOnFail: 100 },
        },
      );
    } catch (error) {
      this.logger.error(
        `Could not schedule candle ingestion: ${(error as Error).message}`,
      );
      Sentry.captureException(error, {
        extra: { context: 'CandleIngestionProcessor.onModuleInit' },
      });
    }
  }

  async process(): Promise<void> {
    if (!isBackgroundIngestionEnabled()) return;
    const now = Date.now();
    const watched = new Map(
      [...(await this.series.watched(now)), ...this.live.watched()].map(
        (s) => [seriesMember(s), s] as const,
      ),
    );
    // Subscribers can outlast the last request: keep their series active.
    await Promise.all(
      [...watched.values()].map((s) => this.series.touch(s, now)),
    );
    const all = new Map<string, Series>(watched);
    for (const s of await this.series.list(now)) all.set(seriesMember(s), s);

    const due: { series: Series; watched: boolean; last: number }[] = [];
    for (const [member, series] of all) {
      const state = await this.series.state(series);
      const isWatched = watched.has(member);
      if (!isDue(series, state, isWatched, now)) continue;
      due.push({ series, watched: isWatched, last: state?.at ?? 0 });
    }
    due.sort(
      (a, b) => Number(b.watched) - Number(a.watched) || a.last - b.last,
    );

    const primary = this.providers.find((p) => p.isConfigured())?.source;
    const limit = ingestCallsPerMinute();
    for (const [index, item] of due.entries()) {
      if (primary && this.budget.callsInLastMinute(primary) >= limit) {
        this.logger.warn(
          `Provider budget reached; ${due.length - index} series wait`,
        );
        break;
      }
      const { pair, timeframe } = item.series;
      const ok = await this.ingestor.refreshSeries(pair, timeframe);
      await this.series.markRefreshed(item.series, ok);
      if (item.watched) this.live.publish(pair, timeframe);
    }
  }
}
