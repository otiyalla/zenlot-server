import axios from 'axios';
import { ConfigService } from '@nestjs/config';
import { CandleProvider } from '../interface/candle.interface';
import { MassiveCandleProvider } from './massive-candle.provider';
import { OandaCandleProvider } from './oanda-candle.provider';
import { TwelveDataCandleProvider } from './twelvedata-candle.provider';

jest.mock('axios');

const from = Date.UTC(2026, 11, 1, 12);
const to = from + 2 * 60 * 60 * 1000;
const numeric = { open: 1.08, high: 1.09, low: 1.07, close: 1.085 };
const massive = { o: 1.08, h: 1.09, l: 1.07, c: 1.085, v: 42 };
const twelveData = {
  open: '1.08',
  high: '1.09',
  low: '1.07',
  close: '1.085',
  volume: '42',
};
const mid = { o: '1.08', h: '1.09', l: '1.07', c: '1.085' };

const providers: {
  name: string;
  variable: string;
  Provider: new (config: ConfigService) => CandleProvider;
  data: unknown;
  expectedRequest: object;
}[] = [
  {
    name: 'Massive',
    variable: 'MASSIVE_API_KEY',
    Provider: MassiveCandleProvider,
    data: {
      results: [
        { ...massive, t: to },
        { ...massive, t: from },
      ],
    },
    expectedRequest: {
      url: `/v2/aggs/ticker/C:EURUSD/range/1/hour/${from}/${to}`,
      params: {
        adjusted: true,
        sort: 'asc',
        limit: 50_000,
        apiKey: 'fixture-key',
      },
    },
  },
  {
    name: 'Twelve Data',
    variable: 'TWELVEDATA_API_KEY',
    Provider: TwelveDataCandleProvider,
    data: {
      values: [
        { ...twelveData, datetime: '2026-12-01 14:00:00' },
        { ...twelveData, datetime: '2026-12-01 12:00:00' },
      ],
    },
    expectedRequest: {
      url: '/time_series',
      params: {
        symbol: 'EUR/USD',
        interval: '1h',
        timezone: 'UTC',
        format: 'JSON',
        start_date: '2026-12-01 12:00:00',
        end_date: '2026-12-01 14:00:00',
        outputsize: 5_000,
        apikey: 'fixture-key',
      },
    },
  },
  {
    name: 'OANDA',
    variable: 'OANDA_API_KEY',
    Provider: OandaCandleProvider,
    data: {
      candles: [
        { time: new Date(to).toISOString(), mid, volume: 42 },
        { time: new Date(from).toISOString(), mid, volume: 42 },
      ],
    },
    expectedRequest: {
      url: '/v3/instruments/EUR_USD/candles',
      headers: { Authorization: 'Bearer fixture-key' },
      params: {
        price: 'M',
        granularity: 'H1',
        dailyAlignment: 0,
        alignmentTimezone: 'UTC',
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
      },
    },
  },
];

function config(entries: Record<string, string> = {}): ConfigService {
  return {
    get: (key: string) => entries[key],
  } as unknown as ConfigService;
}

describe.each(providers)(
  '$name candle adapter',
  ({ Provider, variable, data, expectedRequest }) => {
    afterEach(() => jest.restoreAllMocks());

    it('skips the network when no provider key is configured', async () => {
      const request = jest.fn();
      jest.spyOn(axios, 'create').mockReturnValue(request as never);
      const provider = new Provider(config());
      expect(provider.isConfigured()).toBe(false);
      await expect(
        provider.fetchCandles('EURUSD', 'H1', from, to),
      ).rejects.toThrow('is not configured');
      expect(request).not.toHaveBeenCalled();
    });

    it('requests the provider format and normalizes real-shaped fixtures to ascending numeric UTC OHLC', async () => {
      const request = jest.fn().mockResolvedValue({ data });
      jest.spyOn(axios, 'create').mockReturnValue(request as never);
      jest.spyOn(Date, 'now').mockReturnValue(to + 1);
      const provider = new Provider(config({ [variable]: 'fixture-key' }));
      expect(provider.isConfigured()).toBe(true);
      await expect(
        provider.fetchCandles('EURUSD', 'H1', from, to),
      ).resolves.toEqual([
        { ...numeric, ts: from, volume: 42 },
        { ...numeric, ts: to, volume: 42 },
      ]);
      expect(request).toHaveBeenCalledWith(expectedRequest);
    });
  },
);

it('requests padded exchange-date labels for Twelve Data daily bars and clips to the requested UTC window', async () => {
  const request = jest.fn().mockResolvedValue({
    data: {
      values: ['2026-12-05', '2026-12-04', '2026-12-01', '2026-11-30'].map(
        (datetime) => ({ ...twelveData, datetime }),
      ),
    },
  });
  jest.spyOn(axios, 'create').mockReturnValue(request as never);
  const provider = new TwelveDataCandleProvider(
    config({ TWELVEDATA_API_KEY: 'fixture-key' }),
  );
  await expect(
    provider.fetchCandles(
      'EURUSD',
      'D1',
      Date.UTC(2026, 11, 1),
      Date.UTC(2026, 11, 5) - 1,
    ),
  ).resolves.toEqual([
    { ...numeric, ts: Date.UTC(2026, 11, 1), volume: 42 },
    { ...numeric, ts: Date.UTC(2026, 11, 4), volume: 42 },
  ]);
  expect(request).toHaveBeenCalledWith({
    url: '/time_series',
    params: {
      symbol: 'EUR/USD',
      interval: '1day',
      start_date: '2026-11-30',
      end_date: '2026-12-05',
      outputsize: 302,
      format: 'JSON',
      apikey: 'fixture-key',
    },
  });
});

describe('Massive bar start times', () => {
  const at = (hour: number, minute: number, second = 0) =>
    Date.UTC(2026, 11, 1, hour, minute, second);

  it.each([
    ['M15', '15/minute', at(12, 7, 34), at(12, 0)],
    ['M15', '15/minute', at(12, 15), at(12, 15)],
    ['H1', '1/hour', at(12, 7, 34), at(12, 0)],
    ['H4', '4/hour', at(14, 7, 34), at(12, 0)],
    ['D1', '1/day', at(14, 7, 34), at(14, 7, 34)],
  ] as const)(
    'requests %s bars (%s) on the bar grid',
    async (timeframe, range, requested, start) => {
      const request = jest.fn().mockResolvedValue({ data: { results: [] } });
      jest.spyOn(axios, 'create').mockReturnValue(request as never);
      const provider = new MassiveCandleProvider(
        config({ MASSIVE_API_KEY: 'fixture-key' }),
      );

      await provider.fetchCandles('EURUSD', timeframe, requested, at(20, 3));

      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({
          url: `/v2/aggs/ticker/C:EURUSD/range/${range}/${start}/${at(20, 3)}`,
        }),
      );
    },
  );
});
