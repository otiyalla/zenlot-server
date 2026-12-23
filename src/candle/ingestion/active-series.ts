import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { isTimeframe, Timeframe } from '../interface/candle.interface';
import { CANDLE_INGEST_QUEUE } from './ingestion.config';

export interface Series {
  pair: string;
  timeframe: Timeframe;
}

export interface RefreshState {
  /** Epoch ms when the last refresh attempt started. */
  at: number;
  ok: boolean;
}

const ACTIVE_KEY = 'zenlot:candle:active';
const WATCHED_KEY = 'zenlot:candle:watched';
const WATCHED_TTL_MS = 3 * 60_000;
const STATE_KEY = 'zenlot:candle:refreshed';
/** A series nobody asks for this long stops being ingested. */
export const ACTIVE_TTL_MS = 24 * 60 * 60 * 1000;
/** Most series kept warm at once; the least recently used are dropped. */
export const MAX_ACTIVE_SERIES = 200;
/** Candle reads must not wait out a Redis outage. */
const REDIS_TIMEOUT_MS = 500;

export const seriesMember = ({ pair, timeframe }: Series): string =>
  `${pair}:${timeframe}`;

/**
 * Which series to keep warm and when each was last refreshed, kept in Redis so
 * it survives restarts. Every method swallows Redis failures: losing this state
 * only means the next read fetches from the provider itself.
 */
@Injectable()
export class ActiveSeries {
  private readonly logger = new Logger(ActiveSeries.name);

  constructor(
    @InjectQueue(CANDLE_INGEST_QUEUE) private readonly queue: Queue,
  ) {}

  async touch(series: Series, now: number = Date.now()): Promise<void> {
    await this.safely('touch', undefined, async () => {
      const redis = await this.queue.client;
      await redis.zadd(ACTIVE_KEY, now, seriesMember(series));
    });
  }

  async touchWatched(series: Series, now: number = Date.now()): Promise<void> {
    await this.safely('touchWatched', undefined, async () => {
      const redis = await this.queue.client;
      await redis.zadd(WATCHED_KEY, now, seriesMember(series));
    });
  }

  async watched(now: number = Date.now()): Promise<Series[]> {
    return this.safely('watched', [], async () => {
      const redis = await this.queue.client;
      await redis.zremrangebyscore(WATCHED_KEY, '-inf', now - WATCHED_TTL_MS);
      const members = await redis.zrevrange(
        WATCHED_KEY,
        0,
        MAX_ACTIVE_SERIES - 1,
      );
      return members.flatMap((member) => {
        const [pair, timeframe] = member.split(':');
        return isTimeframe(timeframe) ? [{ pair, timeframe }] : [];
      });
    });
  }

  /** Series requested within the TTL, up to the cap; the rest are dropped. */
  async list(now: number = Date.now()): Promise<Series[]> {
    return this.safely('list', [], async () => {
      const redis = await this.queue.client;
      const expired = await redis.zrangebyscore(
        ACTIVE_KEY,
        0,
        now - ACTIVE_TTL_MS,
      );
      const newest = await redis.zrevrange(ACTIVE_KEY, 0, -1);
      const dropped = [
        ...new Set([...expired, ...newest.slice(MAX_ACTIVE_SERIES)]),
      ];
      if (dropped.length) {
        await redis.zrem(ACTIVE_KEY, ...dropped);
        await redis.hdel(STATE_KEY, ...dropped);
      }
      const gone = new Set(dropped);
      const members = newest.filter((member) => !gone.has(member));
      return members.flatMap((member) => {
        const [pair, timeframe] = member.split(':');
        return isTimeframe(timeframe) ? [{ pair, timeframe }] : [];
      });
    });
  }

  async markRefreshed(
    series: Series,
    ok: boolean,
    now: number = Date.now(),
  ): Promise<void> {
    await this.safely('markRefreshed', undefined, async () => {
      const redis = await this.queue.client;
      await redis.hset(STATE_KEY, seriesMember(series), `${now}:${ok ? 1 : 0}`);
    });
  }

  async state(series: Series): Promise<RefreshState | undefined> {
    return this.safely('state', undefined, async () => {
      const redis = await this.queue.client;
      const value = await redis.hget(STATE_KEY, seriesMember(series));
      if (!value) return undefined;
      const [at, ok] = value.split(':');
      return { at: Number(at), ok: ok === '1' };
    });
  }

  /** Run a sweep now rather than at the next tick. */
  async requestSweep(): Promise<void> {
    await this.safely('requestSweep', undefined, async () => {
      // The fixed id collapses a burst of requests into one queued sweep.
      await this.queue.add(
        'sweep',
        {},
        {
          jobId: 'sweep-now',
          attempts: 1,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    });
  }

  private async safely<T>(
    action: string,
    fallback: T,
    operation: () => Promise<T>,
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        operation(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error('Redis timed out')),
            REDIS_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (error) {
      this.logger.warn(
        `Active series ${action} failed: ${(error as Error).message}`,
      );
      return fallback;
    } finally {
      clearTimeout(timer);
    }
  }
}
