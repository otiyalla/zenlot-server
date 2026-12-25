import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger, OnModuleInit } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { Queue } from 'bullmq';
import { CandleLiveService } from '../candle-live.service';
import { CandleService } from '../candle.service';
import { ActiveSeries, Series, seriesMember } from './active-series';
import { CANDLE_INGEST_QUEUE, CANDLE_INGESTOR } from './ingestion.config';
import { isDue } from './schedule';

const SCHEDULER_ID = 'candle-sweep';
const SWEEP_EVERY_MS = 60_000;

/**
 * Keeps active candle series warm so chart reads don't call providers. One
 * sweep job (concurrency 1) refreshes due series in turn, watched ones first,
 * and reserves the shared per-provider allowance before every upstream call.
 *
 * Only created when background ingestion is enabled (see CandleModule). Nothing
 * removes the schedule when it is switched off, because other replicas may
 * still use it. Without a worker it is one waiting job that never runs.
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
  ) {
    super();
  }

  async onModuleInit(): Promise<void> {
    try {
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

    for (const item of due) {
      const { pair, timeframe } = item.series;
      // A bar can settle while the refresh runs; its answer may not include it.
      const startedAt = Date.now();
      const result = await this.ingestor.refreshSeries(pair, timeframe);
      // No provider was asked: keep the old state so the next sweep retries.
      if (result === 'deferred') continue;
      await this.series.markRefreshed(
        item.series,
        result === 'refreshed',
        startedAt,
      );
      if (item.watched) this.live.publish(pair, timeframe);
    }
  }
}
