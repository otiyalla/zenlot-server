import { CandleService } from './candle.service';
import { CandleProvider } from './interface/candle.interface';

jest.mock('@sentry/nestjs', () => ({ captureException: jest.fn() }));
jest.mock('axios', () => ({
  __esModule: true,
  default: {
    isAxiosError: jest.fn(
      (error: unknown) =>
        typeof error === 'object' &&
        error !== null &&
        (error as { isAxiosError?: boolean }).isAxiosError === true,
    ),
  },
}));

const HOUR = 60 * 60 * 1000;

type Row = {
  ts: Date;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
};

function row(tsMs: number, close = 1.1): Row {
  return {
    ts: new Date(tsMs),
    open: 1,
    high: 2,
    low: 0.5,
    close,
    volume: null,
  };
}

function makePrisma(findManyImpl: jest.Mock) {
  return {
    candle: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: findManyImpl,
      createMany: jest.fn().mockResolvedValue(undefined),
    },
    $executeRaw: jest.fn().mockResolvedValue(0),
  };
}

function makeProvider(
  source: CandleProvider['source'],
  impl: Partial<CandleProvider> = {},
): jest.Mocked<CandleProvider> {
  return {
    source,
    isConfigured: jest.fn().mockReturnValue(true),
    fetchCandles: jest.fn().mockResolvedValue([]),
    ...impl,
  } as jest.Mocked<CandleProvider>;
}

describe('CandleService', () => {
  const now = 1000 * HOUR;
  beforeAll(() => jest.spyOn(Date, 'now').mockReturnValue(now));
  afterAll(() => jest.restoreAllMocks());

  it('cold cache: fetches from the primary provider, persists, and returns', async () => {
    // First read empty (cold), second read returns the freshly stored bar.
    const findMany = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([row(500 * HOUR)]);
    const prisma = makePrisma(findMany);
    const primary = makeProvider('twelvedata', {
      fetchCandles: jest
        .fn()
        .mockResolvedValue([
          { ts: 500 * HOUR, open: 1, high: 2, low: 0.5, close: 1.1 },
        ]),
    });
    const service = new CandleService(prisma as never, [primary]);

    const result = await service.getCandles({
      symbol: 'eur/usd',
      timeframe: 'H1',
      from: 400 * HOUR,
      to: 600 * HOUR,
    });

    expect(primary.fetchCandles).toHaveBeenCalledTimes(1);
    expect(prisma.candle.createMany).toHaveBeenCalledTimes(1);
    expect(result.symbol).toBe('EURUSD');
    expect(result.precision).toBe(5);
    expect(result.candles).toEqual([
      {
        time: (500 * HOUR) / 1000,
        open: 1,
        high: 2,
        low: 0.5,
        close: 1.1,
        volume: undefined,
      },
    ]);
  });

  it('does not query providers for a live window during the weekend closure', async () => {
    const weekend = Date.UTC(2026, 6, 25, 12);
    (Date.now as jest.Mock)
      .mockReturnValueOnce(weekend)
      .mockReturnValueOnce(weekend);
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = makePrisma(findMany);
    const primary = makeProvider('twelvedata');
    const service = new CandleService(prisma as never, [primary]);

    await expect(service.getLiveUpdate('EURUSD', 'M15')).resolves.toBeNull();

    expect(primary.fetchCandles).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent fills of the same cold-cache gap', async () => {
    let resolveFetch!: (
      candles: Awaited<ReturnType<CandleProvider['fetchCandles']>>,
    ) => void;
    const fetchResult = new Promise<
      Awaited<ReturnType<CandleProvider['fetchCandles']>>
    >((resolve) => {
      resolveFetch = resolve;
    });
    const findMany = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValue([row(500 * HOUR)]);
    const prisma = makePrisma(findMany);
    const primary = makeProvider('twelvedata', {
      fetchCandles: jest.fn().mockReturnValue(fetchResult),
    });
    const service = new CandleService(prisma as never, [primary]);
    const params = {
      symbol: 'EURUSD',
      timeframe: 'H1' as const,
      from: 400 * HOUR,
      to: 600 * HOUR,
    };

    const requests = [service.getCandles(params), service.getCandles(params)];
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(primary.fetchCandles).toHaveBeenCalledTimes(1);

    resolveFetch([{ ts: 500 * HOUR, open: 1, high: 2, low: 0.5, close: 1.1 }]);
    await Promise.all(requests);

    expect(primary.fetchCandles).toHaveBeenCalledTimes(1);
    expect(prisma.candle.createMany).toHaveBeenCalledTimes(1);
  });

  it('warm cache fully covering the window does not call any provider', async () => {
    const existing = [row(500 * HOUR), row(501 * HOUR)];
    const findMany = jest.fn().mockResolvedValue(existing);
    const prisma = makePrisma(findMany);
    const primary = makeProvider('twelvedata');
    const service = new CandleService(prisma as never, [primary]);

    await service.getCandles({
      symbol: 'EURUSD',
      timeframe: 'H1',
      from: 500 * HOUR,
      to: 501 * HOUR,
    });

    expect(primary.fetchCandles).not.toHaveBeenCalled();
    expect(prisma.candle.createMany).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('rejects windows larger than 300 bars before reading the cache', async () => {
    const findMany = jest.fn();
    const prisma = makePrisma(findMany);
    const primary = makeProvider('twelvedata');
    const service = new CandleService(prisma as never, [primary]);

    await expect(
      service.getCandles({
        symbol: 'EURUSD',
        timeframe: 'H1',
        from: 0,
        to: 301 * HOUR,
      }),
    ).rejects.toThrow('Candle window cannot exceed 300 H1 bars');

    expect(findMany).not.toHaveBeenCalled();
    expect(primary.fetchCandles).not.toHaveBeenCalled();
  });

  it('rejects a window inverted by the future end-time cap', async () => {
    const findMany = jest.fn();
    const prisma = makePrisma(findMany);
    const primary = makeProvider('twelvedata');
    const service = new CandleService(prisma as never, [primary]);

    await expect(
      service.getCandles({
        symbol: 'EURUSD',
        timeframe: 'H1',
        from: now + 2 * HOUR,
        to: now + 3 * HOUR,
      }),
    ).rejects.toThrow('Candle window start must be earlier than its end');

    expect(findMany).not.toHaveBeenCalled();
    expect(primary.fetchCandles).not.toHaveBeenCalled();
  });

  it('falls back to the next provider when the primary throws', async () => {
    const findMany = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([row(500 * HOUR)]);
    const prisma = makePrisma(findMany);
    const primary = makeProvider('twelvedata', {
      fetchCandles: jest.fn().mockRejectedValue(new Error('429')),
    });
    const backup = makeProvider('oanda', {
      fetchCandles: jest
        .fn()
        .mockResolvedValue([
          { ts: 500 * HOUR, open: 1, high: 2, low: 0.5, close: 1.1 },
        ]),
    });
    const service = new CandleService(prisma as never, [primary, backup]);

    await service.getCandles({
      symbol: 'EURUSD',
      timeframe: 'H1',
      from: 400 * HOUR,
      to: 600 * HOUR,
    });

    expect(primary.fetchCandles).toHaveBeenCalled();
    expect(backup.fetchCandles).toHaveBeenCalled();
  });

  it('falls back to the next provider when the primary returns no candles', async () => {
    const findMany = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([row(500 * HOUR)]);
    const prisma = makePrisma(findMany);
    const primary = makeProvider('twelvedata');
    const backup = makeProvider('oanda', {
      fetchCandles: jest
        .fn()
        .mockResolvedValue([
          { ts: 500 * HOUR, open: 1, high: 2, low: 0.5, close: 1.1 },
        ]),
    });
    const service = new CandleService(prisma as never, [primary, backup]);

    await service.getCandles({
      symbol: 'EURUSD',
      timeframe: 'H1',
      from: 400 * HOUR,
      to: 600 * HOUR,
    });

    expect(primary.fetchCandles).toHaveBeenCalledTimes(1);
    expect(backup.fetchCandles).toHaveBeenCalledTimes(1);
    expect(prisma.candle.createMany).toHaveBeenCalledTimes(1);
  });

  it('uses 3-decimal precision for JPY quote pairs', async () => {
    const findMany = jest.fn().mockResolvedValue([row(500 * HOUR)]);
    const prisma = makePrisma(findMany);
    const service = new CandleService(prisma as never, [
      makeProvider('twelvedata'),
    ]);

    const result = await service.getCandles({
      symbol: 'USDJPY',
      timeframe: 'H1',
      from: 499 * HOUR,
      to: 500 * HOUR,
    });

    expect(result.precision).toBe(3);
  });

  it('repairs an interior weekday hole on the first request, from the same provider', async () => {
    const t = Date.UTC(2026, 11, 1, 12);
    const first = row(t);
    const last = row(t + 2 * HOUR);
    const missing = row(t + HOUR);
    const prisma = makePrisma(
      jest
        .fn()
        .mockResolvedValueOnce([]) // request
        .mockResolvedValueOnce([]) // diff before write
        .mockResolvedValueOnce([first, last])
        .mockResolvedValueOnce([]) // diff before write
        .mockResolvedValueOnce([first, missing, last]),
    );
    const bar = (r: Row) => ({ ...r, ts: +r.ts, volume: undefined });
    const fetchPrimary = jest
      .fn()
      .mockResolvedValueOnce([bar(first), bar(last)])
      .mockResolvedValueOnce([bar(missing)]);
    const fetchBackup = jest.fn().mockResolvedValue([]);
    const primary = makeProvider('massive', { fetchCandles: fetchPrimary });
    const backup = makeProvider('oanda', { fetchCandles: fetchBackup });
    jest.spyOn(Date, 'now').mockReturnValueOnce(t + 12 * HOUR);

    const result = await new CandleService(prisma as never, [
      primary,
      backup,
    ]).getCandles({
      symbol: 'EURUSD',
      timeframe: 'H1',
      from: t,
      to: t + 2 * HOUR,
    });

    expect(result.candles.map((c) => c.time)).toEqual(
      [t, t + HOUR, t + 2 * HOUR].map((x) => x / 1000),
    );
    expect(result.source).toBe('massive');
    expect(fetchPrimary).toHaveBeenLastCalledWith(
      'EURUSD',
      'H1',
      t + HOUR,
      t + 2 * HOUR - 1,
    );
    expect(fetchBackup).not.toHaveBeenCalled();
  });

  it('keeps a warm chart on one source when that provider cannot fill the tail', async () => {
    const t = Date.UTC(2026, 11, 1, 12);
    const prisma = makePrisma(jest.fn().mockResolvedValue([row(t)]));
    prisma.candle.findFirst.mockResolvedValue({ source: 'massive' });
    const primary = makeProvider('massive', {
      fetchCandles: jest.fn().mockRejectedValue(new Error('outage')),
    });
    const fetchBackup = jest.fn().mockResolvedValue([]);
    const backup = makeProvider('oanda', { fetchCandles: fetchBackup });
    jest.spyOn(Date, 'now').mockReturnValueOnce(t + 12 * HOUR);

    const result = await new CandleService(prisma as never, [
      primary,
      backup,
    ]).getCandles({ symbol: 'EURUSD', timeframe: 'H1', from: t, to: t + HOUR });

    expect(result.source).toBe('massive');
    expect(result.candles).toHaveLength(1);
    expect(prisma.candle.findMany.mock.lastCall?.[0]).toMatchObject({
      where: { source: 'massive' },
    });
    expect(fetchBackup).not.toHaveBeenCalled();
  });

  it('fetches the previous close even after the new bar is already cached', async () => {
    const previous = Date.UTC(2026, 11, 1, 12);
    const current = previous + HOUR;
    const wall = current + 5 * 60 * 1000;
    const cached = [row(previous, 1.05), row(current, 1.1)];
    const finalPrevious = {
      ts: previous,
      open: 1,
      high: 2,
      low: 0.5,
      close: 1.2,
    };
    const forming = { ...finalPrevious, ts: current, close: 1.3 };
    const findMany = jest
      .fn()
      .mockImplementation(() => Promise.resolve(cached));
    const prisma = makePrisma(findMany);
    prisma.candle.findFirst.mockResolvedValue({ source: 'massive' });
    // Apply the bulk update: ten bound values per row.
    prisma.$executeRaw.mockImplementation(
      ({ values }: { values: unknown[] }) => {
        for (let i = 0; i < values.length; i += 10) {
          const [ts, open, high, low, close] = values.slice(i + 2, i + 7) as [
            Date,
            number,
            number,
            number,
            number,
          ];
          const index = cached.findIndex((bar) => +bar.ts === +ts);
          cached[index] = { ts, open, high, low, close, volume: null };
        }
        return Promise.resolve(0);
      },
    );
    const fetchCandles = jest.fn((_, __, from: number) =>
      Promise.resolve([finalPrevious, forming].filter((bar) => bar.ts >= from)),
    );
    const provider = makeProvider('massive', { fetchCandles });
    // The live range has no real head gap following the oldest seeded bar.
    cached.unshift(row(previous - HOUR));
    jest.spyOn(Date, 'now').mockReturnValue(wall);

    const update = await new CandleService(prisma as never, [
      provider,
    ]).getLiveUpdate('EURUSD', 'H1');

    expect(fetchCandles).toHaveBeenLastCalledWith(
      'EURUSD',
      'H1',
      previous,
      wall,
    );
    expect(update?.bars.slice(-2).map(({ close }) => close)).toEqual([
      1.2, 1.3,
    ]);
    expect(update?.bar).toBe(update?.bars.at(-1));
    expect(update?.source).toBe('massive');
  });

  it('coalesces overlapping live refreshes by normalized pair and exact timeframe', async () => {
    const service = new CandleService({} as never, []);
    const current = { time: 7200, open: 1, high: 2, low: 0.5, close: 1.2 };
    const series = {
      symbol: 'EURUSD',
      timeframe: 'H1' as const,
      precision: 5,
      candles: [current],
    };
    let complete!: (value: typeof series) => void;
    const pending = new Promise<typeof series>((resolve) => {
      complete = resolve;
    });
    const getCandles = jest
      .spyOn(service, 'getCandles')
      .mockReturnValue(pending);
    (Date.now as jest.Mock)
      .mockReturnValueOnce(now)
      .mockReturnValueOnce(now + 4);
    const first = service.getLiveUpdate('eur/usd', 'H1');
    const duplicate = service.getLiveUpdate('EURUSD', 'H1');
    const otherPair = service.getLiveUpdate('USDJPY', 'H1');
    const otherTimeframe = service.getLiveUpdate('EURUSD', 'M15');
    complete(series);
    const [result, repeated] = await Promise.all([
      first,
      duplicate,
      otherPair,
      otherTimeframe,
    ]);

    expect(result).toEqual({
      bar: current,
      bars: [current],
      source: undefined,
    });
    expect(repeated).toBe(result);
    expect(getCandles).toHaveBeenCalledTimes(3);
    expect(getCandles).toHaveBeenCalledWith(
      expect.objectContaining({ symbol: 'EURUSD', timeframe: 'H1' }),
    );
    expect(getCandles).toHaveBeenCalledWith(
      expect.objectContaining({ symbol: 'USDJPY', timeframe: 'H1' }),
    );
    expect(getCandles).toHaveBeenCalledWith(
      expect.objectContaining({ symbol: 'EURUSD', timeframe: 'M15' }),
    );
    await service.getLiveUpdate('EURUSD', 'H1');
    expect(getCandles).toHaveBeenCalledTimes(4);
  });

  it('releases a failed live refresh so the pair can retry', async () => {
    const service = new CandleService({} as never, []);
    const error = new Error('upstream unavailable');
    const getCandles = jest
      .spyOn(service, 'getCandles')
      .mockRejectedValueOnce(error)
      .mockResolvedValue({
        symbol: 'EURUSD',
        timeframe: 'H1',
        precision: 5,
        candles: [],
      });

    const first = service.getLiveUpdate('EURUSD', 'H1');
    const duplicate = service.getLiveUpdate('EURUSD', 'H1');
    const failed = await Promise.allSettled([first, duplicate]);
    expect(failed).toEqual([
      { status: 'rejected', reason: error },
      { status: 'rejected', reason: error },
    ]);
    expect(getCandles).toHaveBeenCalledTimes(1);

    await expect(service.getLiveUpdate('EURUSD', 'H1')).resolves.toBeNull();
    expect(getCandles).toHaveBeenCalledTimes(2);
  });

  it('ignores impossible OHLC and falls back instead of poisoning a cold cache', async () => {
    const t = Date.UTC(2026, 11, 1, 12);
    const good = { ts: t, open: 1, high: 2, low: 0.5, close: 1.2 };
    const bad = { ...good, high: 0.9 };
    const prisma = makePrisma(
      jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([row(t, good.close)]),
    );
    const primary = makeProvider('massive', {
      fetchCandles: jest.fn().mockResolvedValue([bad]),
    });
    const backup = makeProvider('twelvedata', {
      fetchCandles: jest.fn().mockResolvedValue([good]),
    });
    jest.spyOn(Date, 'now').mockReturnValue(t + 12 * HOUR);

    const result = await new CandleService(prisma as never, [
      primary,
      backup,
    ]).getCandles({ symbol: 'EURUSD', timeframe: 'H1', from: t, to: t + 1 });

    expect(result.source).toBe('twelvedata');
    expect(result.candles[0].close).toBe(good.close);
    expect(prisma.candle.createMany).toHaveBeenCalledTimes(1);
    expect(prisma.candle.createMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({ high: good.high, source: 'twelvedata' }),
        ],
      }),
    );
  });

  it('backs off on unresolved holes instead of fabricating bars or retrying on every request', async () => {
    const t = Date.UTC(2026, 11, 1, 12);
    const prisma = makePrisma(
      jest.fn().mockResolvedValue([row(t), row(t + 2 * HOUR)]),
    );
    prisma.candle.findFirst.mockResolvedValue({ source: 'massive' });
    const fetchCandles = jest.fn().mockResolvedValue([]);
    const provider = makeProvider('massive', { fetchCandles });
    const service = new CandleService(prisma as never, [provider]);
    const params = {
      symbol: 'EURUSD',
      timeframe: 'H1' as const,
      from: t,
      to: t + 2 * HOUR,
    };
    let wall = t + 10 * HOUR;
    jest.spyOn(Date, 'now').mockImplementation(() => wall);

    const first = await service.getCandles(params);
    wall += 1000;
    const repeat = await service.getCandles(params);
    expect(fetchCandles).toHaveBeenCalledTimes(1);
    expect(first.candles).toHaveLength(2);
    expect(repeat.candles).toEqual(first.candles);
    wall += HOUR;
    await service.getCandles(params);
    expect(fetchCandles).toHaveBeenCalledTimes(2);
  });
});
