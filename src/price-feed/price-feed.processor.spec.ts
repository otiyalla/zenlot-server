import { ConfigService } from '@nestjs/config';
import * as Sentry from '@sentry/nestjs';
import axios from 'axios';
import { Job } from 'bullmq';
import Redis from 'ioredis';
import { PriceFeedProcessor } from './price-feed.processor';

jest.mock('axios');
jest.mock('@sentry/nestjs', () => ({ captureException: jest.fn() }));
jest.mock('ioredis', () => ({ __esModule: true, default: jest.fn() }));

describe('PriceFeedProcessor', () => {
  const fakeKey = 'example-test-key';
  const quote = { symbol: 'EURUSD', price: 1.15284, open: 1.14666 };
  const publish = jest.fn().mockResolvedValue(1);
  const get = jest.spyOn(axios, 'get');
  const isAxiosError = jest.mocked(axios.isAxiosError);
  const capture = jest.mocked(Sentry.captureException);

  const job = (symbol: string, name = 'price-feed') =>
    ({ name, data: { symbol } }) as Job<{ symbol: string }>;

  function processor(key: string | undefined = fakeKey) {
    return new PriceFeedProcessor(new ConfigService({ FMP_API_KEY: key }));
  }

  beforeEach(() => {
    jest.clearAllMocks();
    isAxiosError.mockReturnValue(false);
    jest.mocked(Redis).mockImplementation(
      () =>
        ({
          on: jest.fn(),
          publish,
          disconnect: jest.fn(),
        }) as unknown as Redis,
    );
  });

  it('requests the current FMP endpoint and publishes an array to the existing channel', async () => {
    get.mockResolvedValueOnce({ data: [quote] });

    await expect(processor().process(job('eurusd'))).resolves.toEqual([quote]);

    expect(get).toHaveBeenCalledWith(
      'https://financialmodelingprep.com/stable/quote',
      {
        params: { symbol: 'EURUSD', apikey: fakeKey },
        timeout: 10_000,
        maxRedirects: 0,
      },
    );
    expect(publish).toHaveBeenCalledWith('price-feed', JSON.stringify([quote]));
  });

  it('never publishes an empty, invalid, or wrong-pair result', async () => {
    get.mockResolvedValueOnce({
      data: [
        null,
        { symbol: 'GBPUSD', price: 1.22 },
        { symbol: 'EURUSD', price: -1 },
      ],
    });

    await expect(processor().process(job('EURUSD'))).rejects.toThrow(
      'FMP returned no valid quote for EURUSD',
    );
    expect(publish).not.toHaveBeenCalled();
  });

  it('reports an upstream rejection without retaining the request or key', async () => {
    const raw = Object.assign(new Error(fakeKey), {
      config: { params: { apikey: fakeKey } },
      response: { status: 403 },
    });
    get.mockRejectedValueOnce(raw);
    isAxiosError.mockReturnValueOnce(true);

    await expect(processor().process(job('EURUSD'))).rejects.toThrow(
      'FMP quote request failed (HTTP 403)',
    );
    const reported = capture.mock.calls[0]?.[0];
    expect(reported).toBeInstanceOf(Error);
    expect(reported).not.toBe(raw);
    expect(reported).not.toHaveProperty('config');
    expect(String(reported)).not.toContain(fakeKey);
    expect(publish).not.toHaveBeenCalled();
  });

  it('does not call the provider without a key or with an invalid pair', async () => {
    await expect(processor(' ').process(job('EURUSD'))).rejects.toThrow(
      'Price feed requires FMP_API_KEY',
    );
    await expect(processor().process(job('EUR/USD'))).rejects.toThrow(
      'Invalid price-feed currency pair',
    );
    await expect(
      processor().process(job('EURUSD', 'other')),
    ).resolves.toBeNull();
    expect(get).not.toHaveBeenCalled();
  });
});
