import axios from 'axios';
import { ConfigService } from '@nestjs/config';
import { OandaCandleProvider } from './oanda-candle.provider';

jest.mock('axios');

describe('OandaCandleProvider', () => {
  it('uses bid, not midpoint, and gives bid history its own source', async () => {
    const ohlc = (value: string) => ({
      o: value,
      h: value,
      l: value,
      c: value,
    });
    const request = jest
      .fn<Promise<unknown>, [{ params: Record<string, unknown> }]>()
      .mockResolvedValue({
        data: {
          candles: [
            {
              time: '2026-12-08T19:45:00Z',
              bid: ohlc('1.08'),
              mid: ohlc('1.09'),
            },
            {
              time: '2026-12-08T20:00:00Z',
              mid: ohlc('1.11'),
            },
          ],
        },
      });
    jest.spyOn(axios, 'create').mockReturnValue(request as never);
    const config = {
      get: jest.fn((key: string) =>
        key === 'OANDA_API_KEY'
          ? 'test-token'
          : key === 'OANDA_CANDLE_PRICE'
            ? 'B'
            : undefined,
      ),
    } as unknown as ConfigService;
    const provider = new OandaCandleProvider(config);
    const bars = await provider.fetchCandles(
      'EURUSD',
      'M15',
      0,
      Date.UTC(2026, 11, 8, 21),
    );
    expect(provider.source).toBe('oanda-bid');
    expect(bars.map((bar) => bar.close)).toEqual([1.08]);
    expect(request.mock.calls[0]?.[0].params.price).toBe('B');
  });

  it.each(['H4', 'D1'] as const)(
    'requests UTC-aligned %s candles',
    async (timeframe) => {
      const request = jest
        .fn<Promise<unknown>, [{ params: Record<string, unknown> }]>()
        .mockResolvedValue({ data: { candles: [] } });
      jest.spyOn(axios, 'create').mockReturnValue(request as never);
      const configService = {
        get: jest.fn((key: string) =>
          key === 'OANDA_API_KEY' ? 'test-token' : undefined,
        ),
      } as unknown as ConfigService;
      const provider = new OandaCandleProvider(configService);

      await provider.fetchCandles('EURUSD', timeframe, 0, 1_000);

      expect(request.mock.calls[0]?.[0].params).toMatchObject({
        dailyAlignment: 0,
        alignmentTimezone: 'UTC',
        price: 'M',
      });
    },
  );
});
