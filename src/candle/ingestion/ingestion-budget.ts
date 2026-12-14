import { randomUUID } from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { CandleSource } from '../interface/candle.interface';
import { CANDLE_INGEST_QUEUE, ingestCallsPerMinute } from './ingestion.config';

const WINDOW_MS = 60_000;
const REDIS_TIMEOUT_MS = 500;

// One Redis clock and one atomic operation across worker replicas. Reservations
// count attempts (even an empty/error response), expire automatically, and must
// not be refunded after an ambiguous failure.
const RESERVE = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local window = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call('ZADD', KEYS[1], now, ARGV[3])
redis.call('PEXPIRE', KEYS[1], window)
return 1
`;

@Injectable()
export class IngestionBudget {
  private readonly logger = new Logger(IngestionBudget.name);

  constructor(
    @InjectQueue(CANDLE_INGEST_QUEUE) private readonly queue: Queue,
  ) {}

  async reserve(source: CandleSource): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const account = source === 'oanda-bid' ? 'oanda' : source;
    try {
      return await Promise.race([
        (async () => {
          const redis = await this.queue.client;
          const result = await redis.eval(
            RESERVE,
            1,
            `${this.queue.qualifiedName}:allowance:${account}`,
            WINDOW_MS,
            ingestCallsPerMinute(),
            randomUUID(),
          );
          return result === 1;
        })(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error('Redis allowance timed out')),
            REDIS_TIMEOUT_MS,
          );
        }),
      ]);
    } catch {
      this.logger.warn('Candle ingestion allowance unavailable; skipping call');
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
