import { ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { MODULE_METADATA } from '@nestjs/common/constants';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { AuthGuard } from '../auth/auth.guard';
import { AuthModule } from '../auth/auth.module';
import { AuthService } from '../auth/auth.service';
import { CandleController } from './candle.controller';
import { CandleService } from './candle.service';

describe('CandleController authentication', () => {
  let app: NestFastifyApplication;
  let authService: { verify: jest.Mock; verifyToken: jest.Mock };
  let candleService: { getCandles: jest.Mock };

  beforeAll(async () => {
    authService = {
      verify: jest.fn(),
      verifyToken: jest.fn().mockResolvedValue({ id: 'user-id' }),
    };
    candleService = {
      getCandles: jest.fn().mockResolvedValue({
        symbol: 'EURUSD',
        timeframe: 'H1',
        precision: 5,
        source: 'massive',
        candles: [
          {
            time: 1_796_126_400,
            open: 1.08,
            high: 1.09,
            low: 1.07,
            close: 1.085,
          },
        ],
      }),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [CandleController],
      providers: [
        {
          provide: AuthService,
          useValue: authService,
        },
        {
          provide: CandleService,
          useValue: candleService,
        },
        {
          provide: APP_GUARD,
          useClass: AuthGuard,
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('uses AuthGuard as the application-wide guard', () => {
    const providers = Reflect.getMetadata(
      MODULE_METADATA.PROVIDERS,
      AuthModule,
    ) as unknown[];

    expect(providers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provide: APP_GUARD,
          useClass: AuthGuard,
        }),
      ]),
    );
  });

  it('rejects GET /candle without access or refresh tokens', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/candle?symbol=EURUSD&timeframe=H1',
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      message: 'No tokens provided',
      statusCode: 401,
    });
    expect(authService.verifyToken).not.toHaveBeenCalled();
    expect(candleService.getCandles).not.toHaveBeenCalled();
  });

  it('allows GET /candle with a valid access token', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/candle?symbol=EURUSD&timeframe=H1&from=1796126400000&to=1796130000000',
      headers: {
        accesstoken: 'valid-access-token',
      },
    });

    expect(response.statusCode).toBe(200);
    expect(authService.verifyToken).toHaveBeenCalledWith('valid-access-token');
    expect(authService.verify).not.toHaveBeenCalled();
    expect(candleService.getCandles).toHaveBeenCalledWith({
      symbol: 'EURUSD',
      timeframe: 'H1',
      from: 1_796_126_400_000,
      to: 1_796_130_000_000,
    });
    expect(response.json()).toEqual({
      symbol: 'EURUSD',
      timeframe: 'H1',
      precision: 5,
      source: 'massive',
      candles: [
        {
          time: 1_796_126_400,
          open: 1.08,
          high: 1.09,
          low: 1.07,
          close: 1.085,
        },
      ],
    });
  });

  it.each([
    'symbol=EURUSD&timeframe=W1',
    'symbol=EURUSD&timeframe=H1&from=10&to=1',
    'symbol=EURUSD&timeframe=H1&from=nope',
  ])('rejects invalid candle queries: %s', async (query) => {
    candleService.getCandles.mockClear();
    const response = await app.inject({
      method: 'GET',
      url: `/candle?${query}`,
      headers: { accesstoken: 'valid-access-token' },
    });

    expect(response.statusCode).toBe(400);
    expect(candleService.getCandles).not.toHaveBeenCalled();
  });
});
