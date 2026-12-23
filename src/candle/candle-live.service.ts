import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { CandleService, LiveCandleUpdate } from './candle.service';
import { ActiveSeries } from './ingestion/active-series';
import { isBackgroundIngestionEnabled } from './ingestion/ingestion.config';
import { Timeframe } from './interface/candle.interface';

/** Socket.io room name for a pair/timeframe subscription. */
export function candleRoomKey(pair: string, timeframe: Timeframe): string {
  return `${pair}:${timeframe}`;
}

/** Server-side refresh cadence: poll upstream once every 5 minutes per room. */
export const CANDLE_REFRESH_MS = 5 * 60 * 1000;

interface RoomState {
  /** Number of connected subscribers for this room. */
  count: number;
  pair: string;
  timeframe: Timeframe;
  /** Background ingestion only: bars exist, so this is a real pair. */
  hasBars?: boolean;
  /** Unset with background ingestion, where the job drives the ticks. */
  timer?: NodeJS.Timeout;
}

type TickHandler = (pair: string, timeframe: Timeframe) => void;

/**
 * Tracks the live candle rooms and drives their ticks, so connected clients
 * never multiply upstream API calls. With background ingestion each room
 * polls the shared cache so updates reach sockets on any API replica.
 */
@Injectable()
export class CandleLiveService implements OnModuleDestroy {
  private readonly logger = new Logger(CandleLiveService.name);
  private readonly rooms = new Map<string, RoomState>();
  private onTick?: TickHandler;

  constructor(
    private readonly candleService: CandleService,
    @Optional() private readonly series?: ActiveSeries,
  ) {}

  /** Wire the broadcast callback (provided by the gateway). */
  registerTickHandler(handler: TickHandler): void {
    this.onTick = handler;
  }

  /** Register a subscriber; starts the room's refresh timer if it's the first. */
  subscribe(pair: string, timeframe: Timeframe): void {
    const key = candleRoomKey(pair, timeframe);
    const existing = this.rooms.get(key);
    if (existing) {
      existing.count += 1;
      return;
    }
    const registry = isBackgroundIngestionEnabled() ? this.series : undefined;
    const timer = setInterval(
      () => {
        if (registry) void this.keepWatched(pair, timeframe);
        this.onTick?.(pair, timeframe);
      },
      registry ? 60_000 : CANDLE_REFRESH_MS,
    );
    timer.unref?.();
    this.rooms.set(key, { count: 1, pair, timeframe, timer });
    if (registry) void this.sweepIfIngested(pair, timeframe);
    this.logger.log(`Live room opened: ${key}`);
  }

  /** Deregister a subscriber; stops the timer when the room empties. */
  unsubscribe(pair: string, timeframe: Timeframe): void {
    const key = candleRoomKey(pair, timeframe);
    const existing = this.rooms.get(key);
    if (!existing) return;
    existing.count -= 1;
    if (existing.count <= 0) {
      clearInterval(existing.timer);
      this.rooms.delete(key);
      this.logger.log(`Live room closed: ${key}`);
    }
  }

  /** Recent bars for an immediate push or a scheduled tick. */
  getLiveUpdate(
    pair: string,
    timeframe: Timeframe,
  ): Promise<LiveCandleUpdate | null> {
    return this.candleService.getLiveUpdate(pair, timeframe);
  }

  /**
   * Refresh a newly watched series without waiting for the next sweep. A series
   * never fetched is left alone: the chart's own request is fetching it now.
   */
  private async sweepIfIngested(
    pair: string,
    timeframe: Timeframe,
  ): Promise<void> {
    if (await this.series?.state({ pair, timeframe })) {
      const room = this.rooms.get(candleRoomKey(pair, timeframe));
      if (room) room.hasBars = true;
      await this.series?.touchWatched({ pair, timeframe });
      await this.series?.requestSweep();
    }
  }

  /**
   * Report a room as watched, once its pair has bars. Anyone can subscribe to
   * any six letters, and made-up pairs must not crowd out real ones.
   */
  private async keepWatched(pair: string, timeframe: Timeframe): Promise<void> {
    const room = this.rooms.get(candleRoomKey(pair, timeframe));
    if (!room) return;
    room.hasBars ||= await this.candleService.hasStoredBars(pair, timeframe);
    if (room.hasBars) await this.series?.touchWatched({ pair, timeframe });
  }

  /** Series with at least one subscriber and stored bars. */
  watched(): { pair: string; timeframe: Timeframe }[] {
    return [...this.rooms.values()]
      .filter((room) => room.hasBars)
      .map(({ pair, timeframe }) => ({ pair, timeframe }));
  }

  /** Push the latest stored bars to a room's subscribers. */
  publish(pair: string, timeframe: Timeframe): void {
    if (this.rooms.has(candleRoomKey(pair, timeframe))) {
      this.onTick?.(pair, timeframe);
    }
  }

  activeRoomCount(): number {
    return this.rooms.size;
  }

  onModuleDestroy(): void {
    for (const { timer } of this.rooms.values()) {
      clearInterval(timer);
    }
    this.rooms.clear();
  }
}
