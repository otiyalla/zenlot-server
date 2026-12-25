import { IngestionBudget } from './ingestion/ingestion-budget';
import { CandleLiveService, CANDLE_REFRESH_MS } from './candle-live.service';
import { CandleService } from './candle.service';
import { ActiveSeries, RefreshState } from './ingestion/active-series';
import {
  Candle,
  CandleProvider,
  CandleSource,
} from './interface/candle.interface';

jest.mock('@sentry/nestjs', () => ({ captureException: jest.fn() }));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Wednesday 12:30 UTC. */
const now = Date.UTC(2026, 11, 9, 12, 30);
const thisBar = Date.UTC(2026, 11, 9, 12);
const query = { symbol: 'USDCAD', timeframe: 'H1' as const };

function bars(last: number, count = 300) {
  return Array.from({ length: count }, (_, i) => ({
    ts: new Date(last - (count - 1 - i) * HOUR),
    open: 1,
    high: 2,
    low: 0.5,
    close: 1.1,
    volume: null,
    source: 'massive',
  }));
}

interface FindMany {
  where: { ts: { gte: Date; lte: Date } };
  orderBy?: { ts: 'asc' | 'desc' };
  take?: number;
}

/** What Postgres would return for the query, from rows sorted by time. */
function select(
  rows: ReturnType<typeof bars>,
  { where, orderBy, take }: FindMany,
) {
  const found = rows.filter(
    (r) => r.ts >= where.ts.gte && r.ts <= where.ts.lte,
  );
  if (orderBy?.ts === 'desc') found.reverse();
  return found.slice(0, take);
}

function fixture(
  stored: ReturnType<typeof bars>,
  state: RefreshState | undefined,
) {
  const rows = [...stored];
  const db = {
    candle: {
      findFirst: jest.fn(() => Promise.resolve(rows.at(-1) ?? null)),
      findMany: jest.fn((args: FindMany) =>
        Promise.resolve(select(rows, args)),
      ),
      createMany: jest.fn(({ data }: { data: typeof rows }) => {
        rows.push(...data);
        rows.sort((a, b) => +a.ts - +b.ts);
        return Promise.resolve();
      }),
    },
    $executeRaw: jest.fn().mockResolvedValue(0),
  };
  const fetchCandles = jest.fn(
    (_pair: string, _tf: string, from: number, to: number) => {
      const fetched: Candle[] = [];
      for (let ts = Math.ceil(from / HOUR) * HOUR; ts <= to; ts += HOUR) {
        fetched.push({ ts, open: 1, high: 2, low: 0.5, close: 1.2 });
      }
      return Promise.resolve(fetched);
    },
  );
  const provider: CandleProvider = {
    source: 'massive',
    isConfigured: () => true,
    fetchCandles,
  };
  const series = {
    state: jest.fn().mockResolvedValue(state),
    touch: jest.fn().mockResolvedValue(undefined),
    touchWatched: jest.fn().mockResolvedValue(undefined),
    markRefreshed: jest.fn().mockResolvedValue(undefined),
    requestSweep: jest.fn().mockResolvedValue(undefined),
  };
  const service = new CandleService(
    db as never,
    [provider],
    undefined,
    series as unknown as ActiveSeries,
  );
  const makeIngestor = (
    reserve: IngestionBudget['reserve'],
    providers: CandleProvider[],
  ) =>
    new CandleService(db as never, providers, undefined, undefined, {
      reserve,
    } as IngestionBudget);
  return { service, series, db, fetchCandles, provider, makeIngestor };
}

describe('reads with background ingestion', () => {
  const fresh = { at: now - MINUTE, ok: true };

  beforeEach(() => {
    process.env.CANDLE_BACKGROUND_INGESTION = 'true';
    jest.spyOn(Date, 'now').mockReturnValue(now);
  });
  afterEach(() => {
    delete process.env.CANDLE_BACKGROUND_INGESTION;
    jest.restoreAllMocks();
  });

  it('serves stored bars without calling a provider', async () => {
    const { service, series, db, fetchCandles } = fixture(bars(thisBar), fresh);

    const result = await service.getCandles(query);

    expect(result.candles).toHaveLength(300);
    expect(result.stale).toBe(false);
    expect(fetchCandles).not.toHaveBeenCalled();
    expect(db.candle.createMany).not.toHaveBeenCalled();
    expect(series.touch).toHaveBeenCalledWith(
      { pair: 'USDCAD', timeframe: 'H1' },
      now,
    );
  });

  it.each([
    ['the job has fallen behind on bars', bars(thisBar - 3 * HOUR), fresh],
    ['the last refresh failed', bars(thisBar), { at: now, ok: false }],
    ['the forming bar is old', bars(thisBar), { at: now - HOUR, ok: true }],
  ])('marks stored bars delayed when %s', async (_name, stored, state) => {
    const { service, fetchCandles } = fixture(stored, state);

    await expect(service.getCandles(query)).resolves.toMatchObject({
      stale: true,
    });
    expect(fetchCandles).not.toHaveBeenCalled();
  });

  it('fetches a series that is not being ingested, then records it', async () => {
    const { service, series, fetchCandles } = fixture([], undefined);

    const result = await service.getCandles(query);

    expect(result.candles.length).toBeGreaterThanOrEqual(300);
    expect(fetchCandles).toHaveBeenCalledTimes(1);
    expect(series.markRefreshed).toHaveBeenCalledWith(
      { pair: 'USDCAD', timeframe: 'H1' },
      true,
      // When the fetch started, not when it finished.
      now,
    );
    // Registering earlier would let a sweep fetch the same window in parallel.
    expect(series.touch.mock.invocationCallOrder[0]).toBeGreaterThan(
      fetchCandles.mock.invocationCallOrder[0],
    );
  });

  it('does not register a pair no provider has bars for', async () => {
    const { service, series, fetchCandles } = fixture([], undefined);
    fetchCandles.mockResolvedValue([]);

    const result = await service.getCandles({ ...query, symbol: 'ZZQQZZ' });

    expect(result.candles).toHaveLength(0);
    expect(series.touch).not.toHaveBeenCalled();
    expect(series.markRefreshed).not.toHaveBeenCalled();
  });

  it('fetches history older than anything stored', async () => {
    const { service, fetchCandles } = fixture(bars(thisBar, 20), fresh);

    await service.getCandles(query);

    expect(fetchCandles).toHaveBeenCalled();
  });

  it.each([
    ['refreshed before the close', Date.UTC(2026, 11, 11, 21, 55)],
    ['never refreshed', undefined],
  ])('leaves the final bar due after a history fill: %s', async (_name, at) => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 11, 22, 2));
    const { service, series, fetchCandles } = fixture(
      bars(Date.UTC(2026, 11, 11, 21), 20),
      at === undefined ? undefined : { at, ok: true },
    );

    await service.getCandles(query);

    expect(fetchCandles).toHaveBeenCalled();
    expect(series.touch).toHaveBeenCalled();
    expect(series.markRefreshed).not.toHaveBeenCalled();
  });

  it('fetches a missing bar at the end of a recent historical window', async () => {
    const to = thisBar - HOUR;
    const stored = bars(thisBar).filter((bar) => +bar.ts !== to);
    const { service, fetchCandles } = fixture(stored, fresh);

    const result = await service.getCandles({
      ...query,
      from: to - 20 * HOUR,
      to,
    });

    expect(fetchCandles).toHaveBeenCalledTimes(1);
    expect(result.candles.at(-1)?.time).toBe(to / 1000);
  });

  it('never calls a provider for a live push', async () => {
    const { service, fetchCandles } = fixture(bars(thisBar - 5 * HOUR), fresh);

    const update = await service.getLiveUpdate('USDCAD', 'H1');

    expect(update?.bars).toHaveLength(3);
    expect(update?.stale).toBe(true);
    expect(fetchCandles).not.toHaveBeenCalled();
  });

  it('reads three bars for a live push and one for a refresh', async () => {
    const { service, db } = fixture(bars(thisBar), fresh);

    const update = await service.getLiveUpdate('USDCAD', 'H1');

    expect(update?.bars.map((bar) => bar.time * 1000)).toEqual([
      thisBar - 2 * HOUR,
      thisBar - HOUR,
      thisBar,
    ]);
    expect(db.candle.findMany.mock.calls.map(([args]) => args.take)).toEqual([
      3,
    ]);

    db.candle.findMany.mockClear();
    await service.refreshSeries('USDCAD', 'H1');
    expect(db.candle.findMany.mock.calls[0][0].take).toBe(1);
  });

  it('merges the newest bars of both tables for a live push', async () => {
    process.env.CANDLE_FAILOVER_ENABLED = 'true';
    try {
      const { service, db } = fixture(bars(thisBar - HOUR), fresh);
      const isolated = bars(thisBar, 2).map((bar) => ({ ...bar, close: 1.5 }));
      Object.assign(db, {
        candleFeed: {
          findUnique: jest.fn().mockResolvedValue({ source: 'massive' }),
        },
        candleProviderBar: {
          findMany: jest.fn((args: FindMany) =>
            Promise.resolve(select(isolated, args)),
          ),
        },
      });

      const update = await service.getLiveUpdate('USDCAD', 'H1');

      expect(update?.bars.map((bar) => [bar.time * 1000, bar.close])).toEqual([
        [thisBar - 2 * HOUR, 1.1],
        // Stored in both tables: the provider's own row wins.
        [thisBar - HOUR, 1.5],
        [thisBar, 1.5],
      ]);
    } finally {
      delete process.env.CANDLE_FAILOVER_ENABLED;
    }
  });

  it('shares one database read between simultaneous chart requests', async () => {
    const { service, db } = fixture(bars(thisBar), fresh);

    const [first, second] = await Promise.all([
      service.getCandles(query),
      service.getCandles({ ...query, symbol: 'usd/cad' }),
    ]);

    expect(second).toEqual(first);
    expect(db.candle.findMany).toHaveBeenCalledTimes(1);
    // Finished reads are not kept.
    await service.getCandles(query);
    expect(db.candle.findMany).toHaveBeenCalledTimes(2);
  });

  it('does not share reads of different windows, or a failed read', async () => {
    const { service, db } = fixture(bars(thisBar), fresh);

    const [all, some] = await Promise.all([
      service.getCandles(query),
      service.getCandles({ ...query, from: thisBar - 10 * HOUR }),
    ]);
    expect(all.candles).toHaveLength(300);
    expect(some.candles).toHaveLength(11);

    db.candle.findMany.mockRejectedValueOnce(new Error('database down'));
    await expect(
      Promise.all([service.getCandles(query), service.getCandles(query)]),
    ).rejects.toThrow('database down');
    await expect(service.getCandles(query)).resolves.toMatchObject({
      stale: false,
    });
  });

  describe('when the provider switches during a read', () => {
    beforeEach(() => {
      process.env.CANDLE_FAILOVER_ENABLED = 'true';
    });
    afterEach(() => {
      delete process.env.CANDLE_FAILOVER_ENABLED;
    });

    /** Two providers, told apart by close price, with massive's work held. */
    function switching(stored: ReturnType<typeof bars>) {
      const closes = { massive: 1.1, twelvedata: 1.5 };
      const { series, db } = fixture([], fresh);
      const feed = { source: 'massive' };
      const rows = (['massive', 'twelvedata'] as const).flatMap((source) =>
        stored.map((bar) => ({ ...bar, source, close: closes[source] })),
      );
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      const provider = (source: 'massive' | 'twelvedata'): CandleProvider => ({
        source,
        isConfigured: () => true,
        fetchCandles: async (_pair, _tf, from, to) => {
          if (source === 'massive') await held;
          return bars(thisBar, 400)
            .filter((bar) => +bar.ts >= from && +bar.ts <= to)
            .map((bar) => ({
              ts: +bar.ts,
              open: 1,
              high: 2,
              low: 0.5,
              close: closes[source],
            }));
        },
      });
      Object.assign(db, {
        candleFeed: { findUnique: jest.fn(() => Promise.resolve(feed)) },
        candleProviderBar: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn(
            async (args: FindMany & { where: { source: CandleSource } }) => {
              const { source } = args.where;
              if (source === 'massive' && stored.length) await held;
              return select(
                rows.filter((row) => row.source === source),
                args,
              );
            },
          ),
          createMany: jest.fn(({ data }: { data: typeof rows }) => {
            rows.push(...data);
            return Promise.resolve();
          }),
        },
      });
      const service = new CandleService(
        db as never,
        [provider('massive'), provider('twelvedata')],
        undefined,
        series as unknown as ActiveSeries,
      );
      return { service, feed, release };
    }

    it.each([
      ['stored bars', bars(thisBar)],
      ['a history fetch', []],
    ])('does not share %s with a later request', async (_name, stored) => {
      const { service, feed, release } = switching(stored);
      const window = {
        ...query,
        from: thisBar - 30 * HOUR,
        to: thisBar - 10 * HOUR,
      };

      const before = service.getCandles(window);
      await new Promise(setImmediate);
      feed.source = 'twelvedata';
      const after = service.getCandles(window);
      await new Promise(setImmediate);
      release();

      expect((await before).candles.at(-1)?.close).toBe(1.1);
      expect((await after).candles.at(-1)?.close).toBe(1.5);
    });
  });

  it('lets the job fetch only from the last stored bar', async () => {
    const { service, fetchCandles, db } = fixture(
      bars(thisBar - 2 * HOUR),
      fresh,
    );

    await expect(service.refreshSeries('USDCAD', 'H1')).resolves.toBe(
      'refreshed',
    );

    expect(fetchCandles).toHaveBeenCalledTimes(1);
    expect(fetchCandles.mock.calls[0][2]).toBeGreaterThanOrEqual(
      thisBar - 3 * HOUR,
    );
    expect(db.candle.createMany).toHaveBeenCalledTimes(1);
  });

  it('reserves primary and fallback attempts independently, including a failed call', async () => {
    const { provider, fetchCandles, makeIngestor } = fixture([], undefined);
    const fallback = jest.fn().mockResolvedValue([]);
    fetchCandles.mockRejectedValueOnce(new Error('provider unavailable'));
    const reserve = jest
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    const service = makeIngestor(reserve, [
      provider,
      { ...provider, source: 'twelvedata', fetchCandles: fallback },
    ]);

    await expect(service.refreshSeries('USDCAD', 'H1')).resolves.toBe('failed');

    expect(reserve).toHaveBeenNthCalledWith(1, 'massive');
    expect(reserve).toHaveBeenNthCalledWith(2, 'twelvedata');
    expect(fetchCandles).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('does not settle a warm closed series when its budget reservation is denied', async () => {
    const fridayClose = Date.UTC(2026, 11, 11, 22, 1);
    jest.spyOn(Date, 'now').mockReturnValue(fridayClose);
    const { provider, fetchCandles, makeIngestor } = fixture(
      bars(fridayClose - 60_000),
      undefined,
    );
    const reserve = jest
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const service = makeIngestor(reserve, [provider]);

    await expect(service.refreshSeries('USDCAD', 'H1')).resolves.toBe(
      'deferred',
    );
    expect(fetchCandles).not.toHaveBeenCalled();

    await expect(service.refreshSeries('USDCAD', 'H1')).resolves.toBe(
      'refreshed',
    );
    expect(fetchCandles).toHaveBeenCalledTimes(1);
  });

  it('defers when failover is on and every reservation is denied', async () => {
    process.env.CANDLE_FAILOVER_ENABLED = 'true';
    try {
      const { db, provider, fetchCandles, makeIngestor } = fixture(
        bars(thisBar),
        undefined,
      );
      Object.assign(db, {
        candleFeed: {
          findUnique: jest.fn().mockResolvedValue({ source: 'massive' }),
        },
        candleProviderBar: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue([]),
        },
      });
      const service = makeIngestor(jest.fn().mockResolvedValue(false), [
        provider,
      ]);

      await expect(service.refreshSeries('USDCAD', 'H1')).resolves.toBe(
        'deferred',
      );
      expect(fetchCandles).not.toHaveBeenCalled();
    } finally {
      delete process.env.CANDLE_FAILOVER_ENABLED;
    }
  });

  it('retries when the provider omits the latest closed bar', async () => {
    const { provider, fetchCandles, makeIngestor } = fixture(
      bars(thisBar - 3 * HOUR),
      fresh,
    );
    const bar = { open: 1, high: 2, low: 0.5, close: 1.2 };
    const ingestor = makeIngestor(jest.fn().mockResolvedValue(true), [
      provider,
    ]);

    fetchCandles.mockResolvedValueOnce([{ ts: thisBar - 2 * HOUR, ...bar }]);
    await expect(ingestor.refreshSeries('USDCAD', 'H1')).resolves.toBe(
      'failed',
    );
    // The forming bar may be missing; only closed bars are required.
    fetchCandles.mockResolvedValueOnce([{ ts: thisBar - HOUR, ...bar }]);
    await expect(ingestor.refreshSeries('USDCAD', 'H1')).resolves.toBe(
      'refreshed',
    );
  });

  it('requires the bar cut short by the weekend close', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 11, 22, 2));
    const { provider, fetchCandles, makeIngestor } = fixture([], undefined);
    const ingestor = makeIngestor(jest.fn().mockResolvedValue(true), [
      provider,
    ]);
    const bar = { open: 1, high: 2, low: 0.5, close: 1.2 };
    const at = (hour: number) => ({ ts: Date.UTC(2026, 11, 11, hour), ...bar });

    fetchCandles.mockResolvedValueOnce([at(12), at(16)]);
    await expect(ingestor.refreshSeries('USDCAD', 'H4')).resolves.toBe(
      'failed',
    );
    fetchCandles.mockResolvedValueOnce([at(12), at(16), at(20)]);
    await expect(ingestor.refreshSeries('USDCAD', 'H4')).resolves.toBe(
      'refreshed',
    );
  });

  it('does not expect the Sunday bar before the market reopens', async () => {
    const sunday = Date.UTC(2026, 11, 13, 12);
    const friday = Date.UTC(2026, 11, 11);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(sunday);
    const { service, provider, fetchCandles, makeIngestor } = fixture(
      bars(friday, 1),
      { at: sunday - MINUTE, ok: true },
    );
    const ingestor = makeIngestor(jest.fn().mockResolvedValue(true), [
      provider,
    ]);
    fetchCandles.mockResolvedValue([
      { ts: friday, open: 1, high: 2, low: 0.5, close: 1.2 },
    ]);

    await expect(ingestor.refreshSeries('USDCAD', 'D1')).resolves.toBe(
      'refreshed',
    );
    await expect(service.getLiveUpdate('USDCAD', 'D1')).resolves.toMatchObject({
      stale: false,
    });

    clock.mockReturnValue(Date.UTC(2026, 11, 13, 22, 30));
    await expect(service.getLiveUpdate('USDCAD', 'D1')).resolves.toMatchObject({
      stale: true,
    });
  });

  it('serves stored bars as delayed when a gap repair cannot be saved', async () => {
    const stored = bars(thisBar).filter(
      (bar) => +bar.ts !== thisBar - 5 * HOUR,
    );
    const { service, db } = fixture(stored, fresh);
    db.candle.createMany.mockRejectedValueOnce(new Error('write failed'));

    const result = await service.getCandles(query);

    expect(result.stale).toBe(true);
    expect(result.candles.length).toBeGreaterThan(290);
  });

  it('pushes the last bar as delayed even when it is very old', async () => {
    const old = thisBar - 400 * HOUR;
    const { service, fetchCandles } = fixture(bars(old, 5), fresh);

    const update = await service.getLiveUpdate('USDCAD', 'H1');

    expect(update).toMatchObject({ bar: { time: old / 1000 }, stale: true });
    expect(fetchCandles).not.toHaveBeenCalled();
  });

  it('reports a refresh the provider could not serve', async () => {
    const { service, fetchCandles } = fixture(bars(thisBar - 2 * HOUR), fresh);
    fetchCandles.mockRejectedValue(new Error('429'));

    await expect(service.refreshSeries('USDCAD', 'H1')).resolves.toBe('failed');
  });

  it('does not force a sweep for a series still being fetched', async () => {
    const { service, series } = fixture([], undefined);
    const live = new CandleLiveService(
      service,
      series as unknown as ActiveSeries,
    );

    live.subscribe('USDCAD', 'H1');
    await new Promise((resolve) => setImmediate(resolve));

    expect(series.requestSweep).not.toHaveBeenCalled();
    live.onModuleDestroy();
  });

  it('reports a room as watched only once its pair has bars', async () => {
    jest.useFakeTimers({ now });
    const { service, series } = fixture([], undefined);
    const hasBars = jest
      .spyOn(service, 'hasStoredBars')
      .mockImplementation((pair) => Promise.resolve(pair === 'USDCAD'));
    const live = new CandleLiveService(
      service,
      series as unknown as ActiveSeries,
    );

    live.subscribe('ZZQQZZ', 'H1');
    live.subscribe('USDCAD', 'H1');
    expect(live.watched()).toEqual([]);
    await jest.advanceTimersByTimeAsync(2 * MINUTE);

    const real = { pair: 'USDCAD', timeframe: 'H1' };
    expect(live.watched()).toEqual([real]);
    expect(series.touchWatched.mock.calls).toEqual([[real], [real]]);
    // Two checks for the made-up pair, one for the real one.
    expect(hasBars).toHaveBeenCalledTimes(3);
    live.onModuleDestroy();
    jest.useRealTimers();
  });

  it('checks for bars in the database', async () => {
    await expect(
      fixture([], undefined).service.hasStoredBars('ZZQQZZ', 'H1'),
    ).resolves.toBe(false);
    await expect(
      fixture(bars(thisBar, 1), undefined).service.hasStoredBars(
        'USDCAD',
        'H1',
      ),
    ).resolves.toBe(true);
  });

  it('polls the shared cache and asks for a sweep', async () => {
    jest.useFakeTimers({ now });
    const { service, series } = fixture([], fresh);
    const live = new CandleLiveService(
      service,
      series as unknown as ActiveSeries,
    );
    const tick = jest.fn();
    live.registerTickHandler(tick);

    live.subscribe('USDCAD', 'H1');
    await jest.advanceTimersByTimeAsync(CANDLE_REFRESH_MS);

    expect(tick).toHaveBeenCalledTimes(CANDLE_REFRESH_MS / 60_000);
    expect(series.requestSweep).toHaveBeenCalledTimes(1);
    expect(live.watched()).toEqual([{ pair: 'USDCAD', timeframe: 'H1' }]);
    live.publish('USDCAD', 'H1');
    live.publish('EURUSD', 'H1');
    expect(tick).toHaveBeenCalledTimes(CANDLE_REFRESH_MS / 60_000 + 1);
    live.onModuleDestroy();
    jest.useRealTimers();
  });
});
