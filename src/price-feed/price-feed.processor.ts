import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, OnModuleDestroy } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import axios from 'axios';
import { Job } from 'bullmq';

const FMP_QUOTE_URL = 'https://financialmodelingprep.com/stable/quote';
const FMP_QUOTE_TIMEOUT_MS = 10_000;
type ForexQuote = { symbol: string; price: number } & Record<string, unknown>;

function isQuoteFor(value: unknown, symbol: string): value is ForexQuote {
  if (!value || typeof value !== 'object') return false;
  const quote = value as Record<string, unknown>;
  return (
    quote.symbol === symbol &&
    typeof quote.price === 'number' &&
    Number.isFinite(quote.price) &&
    quote.price > 0
  );
}

@Processor('price-feed')
export class PriceFeedProcessor extends WorkerHost implements OnModuleDestroy {
  private readonly logger = new Logger(PriceFeedProcessor.name);
  private publisher: Redis;

  constructor(private readonly configService: ConfigService) {
    super();
    const host = this.configService.get<string>('REDIS_HOST');
    const port = Number(this.configService.get<string>('REDIS_PORT') ?? 6379);
    const username = this.configService.get<string>('REDIS_USERNAME');
    const password = this.configService.get<string>('REDIS_PASSWORD');
    const tlsEnabled = ['1', 'true', 'yes'].includes(
      (this.configService.get<string>('REDIS_TLS') ?? '').toLowerCase(),
    );
    const rejectUnauthorized =
      (
        this.configService.get<string>('REDIS_TLS_REJECT_UNAUTHORIZED') ??
        'true'
      ).toLowerCase() !== 'false';

    this.publisher = new Redis({
      host,
      port,
      username,
      password,
      ...(tlsEnabled ? { tls: { servername: host, rejectUnauthorized } } : {}),
      keepAlive: 1000,
      lazyConnect: true,
      commandTimeout: 10000,
    });

    this.publisher.on('error', (error) => {
      this.logger.error('Redis publisher error', error);
      Sentry.captureException(error, {
        extra: { context: 'PriceFeedProcessor.publisher' },
      });
    });
  }

  async process(job: Job<{ symbol: string }>): Promise<unknown> {
    if (job.name !== 'price-feed') return null;

    const symbol = job.data.symbol?.trim().toUpperCase();
    if (!symbol || !/^[A-Z]{6}$/.test(symbol)) {
      throw new Error('Invalid price-feed currency pair');
    }

    const apiKey = this.configService.get<string>('FMP_API_KEY')?.trim();
    if (!apiKey) throw new Error('Price feed requires FMP_API_KEY');

    let response: unknown;
    try {
      ({ data: response } = await axios.get<unknown>(FMP_QUOTE_URL, {
        params: { symbol, apikey: apiKey },
        timeout: FMP_QUOTE_TIMEOUT_MS,
        maxRedirects: 0,
      }));
    } catch (error) {
      // Axios errors can include the API key in their request configuration.
      const status = axios.isAxiosError(error) && error.response?.status;
      const failure = new Error(
        typeof status === 'number'
          ? `FMP quote request failed (HTTP ${status})`
          : 'FMP quote request failed',
      );
      this.logger.error(`${failure.message} for ${symbol}`);
      Sentry.captureException(failure, {
        extra: { symbol, context: 'PriceFeedProcessor' },
      });
      throw failure;
    }

    const quotes = Array.isArray(response)
      ? response.filter((item: unknown): item is ForexQuote =>
          isQuoteFor(item, symbol),
        )
      : [];
    if (quotes.length === 0) {
      throw new Error(`FMP returned no valid quote for ${symbol}`);
    }

    // Keep the existing array payload and Redis channel used by the gateway.
    await this.publisher.publish('price-feed', JSON.stringify(quotes));
    return quotes;
  }

  onModuleDestroy() {
    this.publisher.disconnect();
    this.logger.log('Redis publisher disconnected');
  }
}
