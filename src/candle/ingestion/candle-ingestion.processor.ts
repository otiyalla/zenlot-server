import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger, OnModuleInit } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { Queue } from 'bullmq';
import { CandleLiveService } from '../candle-live.service';
import { CandleService } from '../candle.service';
import { ActiveSeries, Series, seriesMember } from './active-series';
import {
  CANDLE_INGEST_QUEUE,
  CANDLE_INGESTOR,
  isBackgroundIngestionEnabled,
} from './ingestion.config';
import { isDue } from './schedule';

const SCHEDULER_ID = 'candle-sweep';
const SWEEP_EVERY_MS = 60_000;
/** Subscribed series outside the active set to look up in one sweep. */
export const MAX_NEW_WATCHED = 50;

/**
 * Keeps active candle series warm so chart reads don't call providers. One
 * sweep job (concurrency 1) refreshes due series in turn, watched ones first,
 * and reserves the shared per-provider allowance before every upstream call.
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
    const all = new Map<string, Series>(
      (await this.series.list(now)).map((s) => [seriesMember(s), s] as const),
    );
    const subscribed = new Map(
      [...(await this.series.watched(now)), ...this.live.watched()].map(
        (s) => [seriesMember(s), s] as const,
      ),
    );
    // Anyone can subscribe to any six letters: admit a new series only if it
    // has bars, and look up a bounded number of them.
    const watched = new Map<string, Series>();
    let lookups = 0;
    for (const [member, s] of subscribed) {
      const known =
        all.has(member) ||
        (lookups++ < MAX_NEW_WATCHED &&
          (await this.ingestor.hasStoredBars(s.pair, s.timeframe)));
      if (known) watched.set(member, s);
    }
    // Subscribers can outlast the last request: keep their series active.
    await Promise.all(
      [...watched.values()].map((s) => this.series.touch(s, now)),
    );
    for (const [member, s] of watched) all.set(member, s);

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
      const result = await this.ingestor.refreshSeries(pair, timeframe);
      // No provider was asked: keep the old state so the next sweep retries.
      if (result === 'deferred') continue;
      await this.series.markRefreshed(item.series, result === 'refreshed');
      if (item.watched) this.live.publish(pair, timeframe);
    }
  }
}
