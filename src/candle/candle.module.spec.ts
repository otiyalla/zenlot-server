import { getQueueToken } from '@nestjs/bullmq';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { BACKGROUND_PRISMA } from '../prisma/background-prisma';
import { PrismaService } from '../prisma/prisma.service';
import { CandleGateway } from './candle.gateway';
import { CandleModule } from './candle.module';
import { CandleService } from './candle.service';
import { CandleIngestionProcessor } from './ingestion/candle-ingestion.processor';
import {
  CANDLE_INGEST_QUEUE,
  CANDLE_INGESTOR,
} from './ingestion/ingestion.config';
import { CANDLE_PROVIDERS } from './interface/candle.interface';
import { ProviderBudget } from './util/provider-budget';

jest.mock('@sentry/nestjs', () => ({ captureException: jest.fn() }));

describe('CandleModule', () => {
  afterEach(() => {
    delete process.env.CANDLE_BACKGROUND_INGESTION;
  });

  async function setup() {
    const evalCommand = jest.fn().mockResolvedValue(0);
    const queue = {
      client: Promise.resolve({ eval: evalCommand }),
      qualifiedName: 'bull:candle-ingest',
    };
    const db = {
      candle: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const fetchCandles = jest.fn().mockResolvedValue([]);
    // The module's own registrations, minus the parts needing live services.
    const providers = (
      Reflect.getMetadata(MODULE_METADATA.PROVIDERS, CandleModule) as Provider[]
    ).filter((p) => p !== CandleGateway);
    const module = await Test.createTestingModule({
      providers: [
        ...providers,
        ProviderBudget,
        { provide: ConfigService, useValue: { get: jest.fn() } },
        // Any use of the main (Accelerate) client fails the test.
        { provide: PrismaService, useValue: {} },
        { provide: BACKGROUND_PRISMA, useValue: db },
        { provide: getQueueToken(CANDLE_INGEST_QUEUE), useValue: queue },
      ],
    })
      .overrideProvider(CANDLE_PROVIDERS)
      .useValue([{ source: 'massive', isConfigured: () => true, fetchCandles }])
      .compile();
    return { module, fetchCandles, evalCommand };
  }

  // Nest opens a worker connection for every processor instance it finds.
  it.each([
    [undefined, false],
    ['false', false],
    ['true', true],
  ])('with the flag %s, creates a queue worker: %s', async (flag, created) => {
    if (flag) process.env.CANDLE_BACKGROUND_INGESTION = flag;
    const { module } = await setup();

    const processor = module.get<unknown>(CandleIngestionProcessor);

    expect(processor instanceof CandleIngestionProcessor).toBe(created);
  });

  it('limits background refreshes only, never chart requests', async () => {
    const { module, fetchCandles, evalCommand } = await setup();

    await module
      .get(CandleService)
      .getCandles({ symbol: 'EURUSD', timeframe: 'H1' });
    expect(fetchCandles).toHaveBeenCalled();
    expect(evalCommand).not.toHaveBeenCalled();

    fetchCandles.mockClear();
    await expect(
      module.get<CandleService>(CANDLE_INGESTOR).refreshSeries('EURUSD', 'H1'),
    ).resolves.toBe('deferred');
    expect(evalCommand).toHaveBeenCalled();
    expect(fetchCandles).not.toHaveBeenCalled();
  });
});
