import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { MarketFxClient } from './market-fx.provider';
import { ProviderBudget } from '../../candle/util/provider-budget';

const mockRequest = jest.fn();

jest.mock('axios', () => ({
  __esModule: true,
  default: {
    create: jest.fn(() => mockRequest),
    isAxiosError: jest.fn(
      (error: unknown) =>
        typeof error === 'object' &&
        error !== null &&
        (error as { isAxiosError?: boolean }).isAxiosError === true,
    ),
  },
}));

describe('MarketFxClient', () => {
  let client: MarketFxClient;
  const providerBudget = {
    canUse: jest.fn().mockReturnValue(true),
    recordSuccess: jest.fn(),
    recordFailure: jest.fn(),
  };

  const createModule = (apiKey?: string) =>
    Test.createTestingModule({
      providers: [
        MarketFxClient,
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) =>
              key === 'TWELVEDATA_API_KEY' ? apiKey : undefined,
            ),
          },
        },
        { provide: ProviderBudget, useValue: providerBudget },
      ],
    }).compile();

  beforeEach(async () => {
    jest.clearAllMocks();
    providerBudget.canUse.mockReturnValue(true);
    const module: TestingModule = await createModule('test-api-key');
    client = module.get(MarketFxClient);
  });

  describe('fxRate', () => {
    it('requests /price with BASE/QUOTE symbol and parses price', async () => {
      mockRequest.mockResolvedValue({ data: { price: '1.23456' } });

      const result = await client.fxRate({ base: 'EUR', quote: 'USD' });

      expect(mockRequest).toHaveBeenCalledWith({
        url: '/price',
        params: { symbol: 'EUR/USD', apikey: 'test-api-key' },
      });
      expect(result).toEqual({ price: 1.23456 });
      expect(providerBudget.recordSuccess).toHaveBeenCalledWith('twelvedata');
    });

    it('records rate limiting and throws a safe error without Axios metadata', async () => {
      const upstream = Object.assign(new Error('upstream failure'), {
        isAxiosError: true,
        response: { status: 429 },
        config: { params: { apikey: 'fake-sentinel-provider-api-key' } },
      });
      mockRequest.mockRejectedValueOnce(upstream);

      const failure = client
        .fxRate({ base: 'GBP', quote: 'USD' })
        .catch((error: unknown) => error);
      await expect(failure).resolves.toHaveProperty(
        'message',
        'Twelve Data FX rate request failed (HTTP 429)',
      );
      await expect(failure).resolves.not.toHaveProperty('config');
      expect(providerBudget.recordFailure).toHaveBeenCalledWith(
        'twelvedata',
        true,
      );
    });

    it('throws when API returns error payload', async () => {
      mockRequest.mockResolvedValue({
        data: {
          status: 'error',
          code: 401,
          message: 'Invalid fake-sentinel-provider-api-key',
        },
      });

      await expect(
        client.fxRate({ base: 'GBP', quote: 'USD' }),
      ).rejects.toThrow('Twelve Data rejected the request (provider code 401)');
      expect(providerBudget.recordFailure).toHaveBeenCalledWith(
        'twelvedata',
        false,
      );
    });
  });

  it.each(['0', '-1.2', 'n/a'])('rejects a price of %s', async (price) => {
    mockRequest.mockResolvedValue({ data: { price } });

    await expect(client.fxRate({ base: 'EUR', quote: 'USD' })).rejects.toThrow(
      'Twelve Data FX rate request failed',
    );
    expect(providerBudget.recordSuccess).not.toHaveBeenCalled();
    expect(providerBudget.recordFailure).toHaveBeenCalled();
  });

  describe('calculated rates', () => {
    const now = Date.UTC(2026, 11, 9, 12);
    const SECOND = 1000;

    beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(now));
    afterEach(() => jest.restoreAllMocks());

    /** Rates by symbol, each with its age in seconds (default: current). */
    const answer = (rates: Record<string, [rate: number, age?: number]>) =>
      mockRequest.mockImplementation(
        ({ params }: { params: { symbol: string } }) => {
          const [rate, age = 0] = rates[params.symbol] ?? [];
          return Promise.resolve({
            data:
              rate === undefined
                ? { status: 'error', code: 404 }
                : { rate, timestamp: now / SECOND - age },
          });
        },
      );
    const requested = () =>
      (
        mockRequest.mock.calls as Array<
          [{ url: string; params: { symbol: string } }]
        >
      ).map(([{ url, params }]) => `${url} ${params.symbol}`);
    const gold = { base: 'XAU', quote: 'JPY' };

    it('prices XAU/JPY from XAU/USD and USD/JPY, as old as its oldest price', async () => {
      answer({ 'XAU/USD': [3588.98898, 60], 'USD/JPY': [161.65817] });

      const rate = await client.fxRate({ base: 'xau', quote: 'jpy' });

      expect(rate.price).toBeCloseTo(580189.39, 1);
      expect(rate.observedAt).toBe(now - 60 * SECOND);
      expect(requested()).toEqual([
        '/exchange_rate XAU/USD',
        '/exchange_rate USD/JPY',
      ]);
      expect(providerBudget.recordSuccess).toHaveBeenCalledTimes(2);
    });

    it('prices CNH/USD by inverting USD/CNH', async () => {
      answer({ 'USD/CNH': [6.71225] });

      const { price } = await client.fxRate({ base: 'CNH', quote: 'USD' });

      expect(price).toBeCloseTo(0.14898, 5);
      expect(requested()).toEqual(['/exchange_rate USD/CNH']);
    });

    it.each<[string, Record<string, [number, number?]>]>([
      ['missing', { 'USD/JPY': [161.65817] }],
      ['zero', { 'XAU/USD': [0], 'USD/JPY': [161.65817] }],
      ['negative', { 'XAU/USD': [-3588.9], 'USD/JPY': [-161.65817] }],
      ['old', { 'XAU/USD': [3588.9, 301], 'USD/JPY': [161.65817] }],
    ])(
      'fails without asking for the second price when the first is %s',
      async (_name, rates) => {
        answer(rates);

        await expect(client.fxRate(gold)).rejects.toThrow();
        expect(requested()).toEqual(['/exchange_rate XAU/USD']);
      },
    );

    it('rejects a price with no time', async () => {
      mockRequest.mockResolvedValue({ data: { rate: 6.71225 } });

      await expect(
        client.fxRate({ base: 'CNH', quote: 'USD' }),
      ).rejects.toThrow('No recent USD/CNH price');
    });

    it('rejects prices taken too far apart', async () => {
      answer({ 'XAU/USD': [3588.9, 180], 'USD/JPY': [161.65817] });

      await expect(client.fxRate(gold)).rejects.toThrow('too far apart');
    });

    it.each<
      [string, { base: string; quote: string }, Record<string, [number]>]
    >([
      ['too large', gold, { 'XAU/USD': [1e308], 'USD/JPY': [1e308] }],
      ['zero', gold, { 'XAU/USD': [1e-300], 'USD/JPY': [1e-300] }],
      [
        'too large when inverted',
        { base: 'CNH', quote: 'USD' },
        { 'USD/CNH': [1e-310] },
      ],
    ])('rejects a calculated price that is %s', async (_name, pair, rates) => {
      answer(rates);

      await expect(client.fxRate(pair)).rejects.toThrow('Could not calculate');
    });

    it('allows a few seconds of clock difference, but no later time', async () => {
      answer({ 'USD/CNH': [6.71225, -5] });
      await expect(
        client.fxRate({ base: 'CNH', quote: 'USD' }),
      ).resolves.toBeDefined();

      for (const age of [-6, -240]) {
        answer({ 'USD/CNH': [6.71225, age] });
        await expect(
          client.fxRate({ base: 'CNH', quote: 'USD' }),
        ).rejects.toThrow('No recent USD/CNH price');
      }
    });

    it('rejects a first price that grows old while the second is fetched', async () => {
      let clock = now;
      jest.spyOn(Date, 'now').mockImplementation(() => clock);
      mockRequest.mockImplementation(
        ({ params }: { params: { symbol: string } }) => {
          const first = params.symbol === 'XAU/USD';
          if (!first) clock += 10 * SECOND;
          return Promise.resolve({
            data: first
              ? { rate: 3588.9, timestamp: now / SECOND - 295 }
              : { rate: 161.65817, timestamp: now / SECOND - 200 },
          });
        },
      );

      await expect(client.fxRate(gold)).rejects.toThrow('no longer recent');
      expect(requested()).toHaveLength(2);
    });

    it('does not block the provider for answering with an old price', async () => {
      answer({ 'USD/CNH': [6.71225, 3600] });

      await expect(
        client.fxRate({ base: 'CNH', quote: 'USD' }),
      ).rejects.toThrow('No recent USD/CNH price');
      expect(providerBudget.recordFailure).not.toHaveBeenCalled();
    });
  });

  describe('getMarketQuote', () => {
    it('requests /quote and maps snapshot fields', async () => {
      mockRequest.mockResolvedValue({
        data: {
          symbol: 'GBP/USD',
          name: 'British Pound / US Dollar',
          open: '1.25000',
          high: '1.26000',
          low: '1.24000',
          close: '1.25500',
          percent_change: '0.40',
          is_market_open: true,
        },
      });

      const result = await client.getMarketQuote({ base: 'GBP', quote: 'USD' });

      expect(mockRequest).toHaveBeenCalledWith({
        url: '/quote',
        params: { symbol: 'GBP/USD', apikey: 'test-api-key' },
      });
      expect(result).toMatchObject({
        symbol: 'GBP/USD',
        name: 'British Pound / US Dollar',
        open: 1.25,
        high: 1.26,
        low: 1.24,
        close: 1.255,
        price: 1.255,
        percentChange: 0.4,
        isMarketOpen: true,
      });
      expect(providerBudget.recordSuccess).toHaveBeenCalledWith('twelvedata');
    });

    it('does not call TwelveData when the shared budget is unavailable', async () => {
      providerBudget.canUse.mockReturnValue(false);

      await expect(
        client.getMarketQuote({ base: 'EUR', quote: 'USD' }),
      ).rejects.toThrow('TwelveData request budget is temporarily unavailable');
      expect(mockRequest).not.toHaveBeenCalled();
    });
  });

  describe('missing api key', () => {
    beforeEach(async () => {
      const module = await createModule(undefined);
      client = module.get(MarketFxClient);
    });

    it('throws when fxRate is called without configured key', async () => {
      await expect(
        client.fxRate({ base: 'EUR', quote: 'USD' }),
      ).rejects.toThrow('market fx client is not initialized');
    });

    it('throws when getMarketQuote is called without configured key', async () => {
      await expect(
        client.getMarketQuote({ base: 'EUR', quote: 'USD' }),
      ).rejects.toThrow('market fx client is not initialized');
    });
  });
});
