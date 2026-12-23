import { IngestionBudget } from './ingestion/ingestion-budget';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { Queue } from 'bullmq';
import { PrismaClient } from '../../prisma/generated/prisma/client';
import { BACKGROUND_PRISMA } from '../prisma/background-prisma';
import { PrismaService } from '../prisma/prisma.service';
import { ActiveSeries } from './ingestion/active-series';
import { CandleIngestionProcessor } from './ingestion/candle-ingestion.processor';
import {
  CANDLE_INGEST_QUEUE,
  CANDLE_INGESTOR,
  isBackgroundIngestionEnabled,
} from './ingestion/ingestion.config';
import { ProviderBudget } from './util/provider-budget';
import { CandleController } from './candle.controller';
import { CandleService } from './candle.service';
import { PrismaModule } from '../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { TwelveDataCandleProvider } from './provider/twelvedata-candle.provider';
import { OandaCandleProvider } from './provider/oanda-candle.provider';
import { MassiveCandleProvider } from './provider/massive-candle.provider';
import { CANDLE_PROVIDERS, CandleProvider } from './interface/candle.interface';
import { CandleLiveService } from './candle-live.service';
import { CandleGateway } from './candle.gateway';
import { ProviderBudgetModule } from './util/provider-budget.module';
import { SocketSessionModule } from '../auth/socket-session.module';

@Module({
  imports: [
    PrismaModule,
    AuthModule,
    ProviderBudgetModule,
    SocketSessionModule,
    BullModule.registerQueue({ name: CANDLE_INGEST_QUEUE }),
  ],
  controllers: [CandleController],
  providers: [
    TwelveDataCandleProvider,
    OandaCandleProvider,
    MassiveCandleProvider,
    {
      // Prefer a like-for-like bid backup when explicitly enabled.
      provide: CANDLE_PROVIDERS,
      inject: [
        TwelveDataCandleProvider,
        OandaCandleProvider,
        MassiveCandleProvider,
      ],
      useFactory: (
        twelveData: TwelveDataCandleProvider,
        oanda: OandaCandleProvider,
        massive: MassiveCandleProvider,
      ): CandleProvider[] =>
        process.env.CANDLE_FAILOVER_ENABLED === 'true' &&
        oanda.source === 'oanda-bid'
          ? [massive, oanda, twelveData]
          : [massive, twelveData, oanda],
    },
    CandleService,
    {
      // The job's own instance, writing through the background connection and
      // without a registry, so it always takes the read-through path. The call
      // allowance is built here, not registered: Nest would otherwise inject it
      // into the CandleService above and limit chart requests too.
      provide: CANDLE_INGESTOR,
      inject: [
        BACKGROUND_PRISMA,
        CANDLE_PROVIDERS,
        ProviderBudget,
        getQueueToken(CANDLE_INGEST_QUEUE),
      ],
      useFactory: (
        prisma: PrismaClient,
        providers: CandleProvider[],
        budget: ProviderBudget,
        queue: Queue,
      ) =>
        new CandleService(
          prisma as PrismaService,
          providers,
          budget,
          undefined,
          new IngestionBudget(queue),
        ),
    },
    ActiveSeries,
    {
      // Nest starts a worker, with its own blocking Redis connection, for every
      // processor instance, so there is none while the flag is off. Checked in
      // a factory because .env files are not loaded yet at import time.
      provide: CandleIngestionProcessor,
      inject: [
        getQueueToken(CANDLE_INGEST_QUEUE),
        CANDLE_INGESTOR,
        ActiveSeries,
        CandleLiveService,
      ],
      useFactory: (
        ...deps: ConstructorParameters<typeof CandleIngestionProcessor>
      ) =>
        isBackgroundIngestionEnabled()
          ? new CandleIngestionProcessor(...deps)
          : null,
    },
    CandleLiveService,
    CandleGateway,
  ],
  exports: [CandleService],
})
export class CandleModule {}
