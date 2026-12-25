import { CandleService } from './candle.service';
import { IngestionBudget } from './ingestion/ingestion-budget';
import {
  Candle,
  CandleProvider,
  CandleSource,
} from './interface/candle.interface';

const step = 15 * 60_000;
const start = Date.UTC(2026, 11, 8, 19, 45);
const now = start + 1_000;

function fixture(separateStores = false) {
  type Row = Omit<Candle, 'ts'> & { ts: Date; source: CandleSource };
  const rows: Row[] = [
    {
      ts: new Date(start - step),
      open: 1,
      high: 1,
      low: 1,
      close: 1,
      source: 'massive',
    },
  ];
  let active: CandleSource | undefined;
  const put = (rows: Row[], row: Row) => {
    const index = rows.findIndex(
      (r) => r.source === row.source && +r.ts === +row.ts,
    );
    if (index < 0) rows.push(row);
    else rows[index] = row;
  };
  const cache = (rows: Row[]) => ({
    findFirst: jest.fn(() => Promise.resolve(rows.at(-1))),
    findMany: jest.fn(
      ({
        where,
      }: {
        where: { source?: CandleSource; ts: { gte: Date; lte: Date } };
      }) =>
        Promise.resolve(
          rows
            .filter(
              (r) =>
                (!where.source || r.source === where.source) &&
                r.ts >= where.ts.gte &&
                r.ts <= where.ts.lte,
            )
            .sort((a, b) => +a.ts - +b.ts),
        ),
    ),
    createMany: jest.fn(({ data }: { data: Row[] }) => {
      for (const row of data) put(rows, row);
      return Promise.resolve();
    }),
  });
  const candle = cache(rows);
  const providerRows: Row[] = separateStores ? [] : rows;
  const db = {
    candle,
    candleProviderBar: cache(providerRows),
    candleFeed: {
      findUnique: jest.fn(() =>
        Promise.resolve(active ? { source: active } : null),
      ),
      upsert: jest.fn(({ create }: { create: { source: CandleSource } }) => {
        active = create.source;
        return Promise.resolve();
      }),
    },
    // Apply the bulk update: ten bound values per row.
    $executeRaw: jest.fn(
      ({ sql, values }: { sql: string; values: unknown[] }) => {
        const target = sql.includes('"candleProviderBar"')
          ? providerRows
          : rows;
        for (let i = 0; i < values.length; i += 10) {
          const [, , ts, open, high, low, close, , source] = values.slice(
            i,
            i + 10,
          ) as [
            string,
            string,
            Date,
            number,
            number,
            number,
            number,
            null,
            CandleSource,
          ];
          put(target, { ts, open, high, low, close, source });
        }
        return Promise.resolve(0);
      },
    ),
  };
  const candles = (from: number, to: number) => {
    const bars: Candle[] = [];
    for (let ts = Math.ceil(from / step) * step; ts <= to; ts += step) {
      bars.push({ ts, open: 2, high: 2, low: 2, close: 2 });
    }
    return bars;
  };
  const provider = (source: CandleSource) =>
    ({
      source,
      isConfigured: jest.fn(() => true),
      fetchCandles: jest.fn(
        (_pair: string, _tf: string, from: number, to: number) =>
          Promise.resolve(candles(from, to)),
      ),
    }) satisfies CandleProvider;
  const primary = provider('massive');
  const backup = provider('oanda');
  const service = new CandleService(db as never, [primary, backup]);
  return { primary, backup, service, db, rows, candles };
}
describe('Automatic candle failover', () => {
  beforeEach(() => {
    process.env.CANDLE_FAILOVER_ENABLED = 'true';
    jest.spyOn(Date, 'now').mockReturnValue(now);
  });
  afterEach(() => {
    delete process.env.CANDLE_FAILOVER_ENABLED;
    jest.restoreAllMocks();
  });
  it.each(['historical page', 'weekend chart'] as const)(
    'returns provider-specific history after a restart for a %s',
    async (request) => {
      const { primary, backup, service, db, rows } = fixture(true);
      rows.length = 0;
      const fridayLastBar = Date.UTC(2026, 11, 11, 21, 45);
      const weekend = Date.UTC(2026, 11, 12, 12);
      const to = request === 'weekend chart' ? weekend : start - 6 * step;
      const from =
        request === 'weekend chart' ? fridayLastBar - 3 * step : to - 4 * step;
      if (request === 'weekend chart') {
        jest.spyOn(Date, 'now').mockReturnValue(weekend);
        const fetch = primary.fetchCandles.getMockImplementation();
        if (!fetch) throw new Error('Missing fixture provider');
        primary.fetchCandles.mockImplementation((pair, timeframe, from, to) =>
          fetch(pair, timeframe, from, Math.min(to, fridayLastBar)),
        );
      }
      const query = { symbol: 'EURUSD', timeframe: 'M15' as const, from, to };
      const initial = await service.getCandles(query);
      expect(initial.source).toBe('massive');
      expect(initial.candles.length).toBeGreaterThan(0);
      expect(db.candleFeed.upsert).not.toHaveBeenCalled();
      expect(db.candle.createMany).not.toHaveBeenCalled();
      primary.fetchCandles.mockClear().mockResolvedValue([]);
      backup.fetchCandles.mockClear().mockResolvedValue([]);
      const restarted = new CandleService(db as never, [primary, backup]);
      await expect(restarted.getCandles(query)).resolves.toEqual(initial);
      expect(backup.fetchCandles).not.toHaveBeenCalled();
      if (request === 'historical page') {
        expect(primary.fetchCandles).not.toHaveBeenCalled();
      }
    },
  );

  it('repairs an older weekday hole using only the active provider', async () => {
    const { primary, backup, service, db, rows, candles } = fixture();
    const from = start - 12 * step;
    const missing = from + 3 * step;
    rows.splice(
      0,
      rows.length,
      ...candles(from, start)
        .filter((bar) => bar.ts !== missing)
        .map((bar) => ({
          ...bar,
          ts: new Date(bar.ts),
          source: 'massive' as const,
        })),
    );
    await db.candleFeed.upsert({ create: { source: 'massive' } });
    const chart = await service.getCandles({
      symbol: 'EURUSD',
      timeframe: 'M15',
      from,
      to: now,
    });
    expect(chart.source).toBe('massive');
    expect(chart.candles.map((bar) => bar.time)).toContain(missing / 1000);
    expect(primary.fetchCandles).toHaveBeenCalledWith(
      'EURUSD',
      'M15',
      missing,
      missing + step - 1,
    );
    expect(backup.fetchCandles).not.toHaveBeenCalled();
  });

  it.each([403, 429, 504])(
    'switches safely on primary HTTP %s',
    async (status) => {
      const { primary, backup, service, rows, db } = fixture();
      primary.fetchCandles.mockRejectedValue(
        Object.assign(new Error('upstream'), {
          isAxiosError: true,
          response: { status },
        }),
      );
      const tick = await service.getLiveUpdate('EURUSD', 'M15');
      expect(tick).toMatchObject({
        source: 'oanda',
        stale: false,
        bar: { close: 2 },
      });
      expect(backup.fetchCandles).toHaveBeenCalledTimes(1);
      expect(rows.some((r) => r.source === 'massive' && r.close === 1)).toBe(
        true,
      );
      expect(db.candleFeed.upsert).toHaveBeenCalledTimes(1);
      const chart = await service.getCandles({
        symbol: 'EURUSD',
        timeframe: 'M15',
      });
      expect(chart.source).toBe('oanda');
      expect(chart.candles.length).toBeGreaterThan(100);
      expect(chart.candles.every((c) => c.close === 2)).toBe(true);
    },
  );
  describe('with the background call allowance', () => {
    function ingestor(reserve: jest.Mock) {
      const f = fixture();
      const service = new CandleService(
        f.db as never,
        [f.primary, f.backup],
        undefined,
        undefined,
        { reserve } as unknown as IngestionBudget,
      );
      return { ...f, service };
    }

    it.each(['massive', undefined] as const)(
      'keeps the feed when it is spent (active feed: %s)',
      async (source) => {
        const reserve = jest.fn((s: CandleSource) =>
          Promise.resolve(s !== 'massive'),
        );
        const { primary, backup, service, db, rows } = ingestor(reserve);
        if (source) await db.candleFeed.upsert({ create: { source } });
        else rows.length = 0;
        db.candleFeed.upsert.mockClear();

        await expect(service.refreshSeries('EURUSD', 'M15')).resolves.toBe(
          'deferred',
        );

        expect(primary.fetchCandles).not.toHaveBeenCalled();
        expect(backup.fetchCandles).not.toHaveBeenCalled();
        expect(db.candleFeed.upsert).not.toHaveBeenCalled();
      },
    );

    it('does not pick a backup for a new series with failover off', async () => {
      delete process.env.CANDLE_FAILOVER_ENABLED;
      const reserve = jest.fn((s: CandleSource) =>
        Promise.resolve(s !== 'massive'),
      );
      const { backup, service, rows } = ingestor(reserve);
      rows.length = 0;

      await expect(service.refreshSeries('EURUSD', 'M15')).resolves.toBe(
        'deferred',
      );
      expect(backup.fetchCandles).not.toHaveBeenCalled();
    });

    it('still fails over when the provider itself answers 429', async () => {
      const { primary, backup, service, db } = ingestor(
        jest.fn().mockResolvedValue(true),
      );
      await db.candleFeed.upsert({ create: { source: 'massive' } });
      primary.fetchCandles.mockRejectedValue(
        Object.assign(new Error('upstream'), {
          isAxiosError: true,
          response: { status: 429 },
        }),
      );

      await expect(service.refreshSeries('EURUSD', 'M15')).resolves.toBe(
        'refreshed',
      );
      expect(backup.fetchCandles).toHaveBeenCalledTimes(1);
      expect(db.candleFeed.upsert).toHaveBeenLastCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ source: 'oanda' }),
        }),
      );
    });

    it('does not count a denied recovery probe as a failed one', async () => {
      const allowed = { massive: true };
      const reserve = jest.fn((s: CandleSource) =>
        Promise.resolve(s !== 'massive' || allowed.massive),
      );
      const { service, db, primary } = ingestor(reserve);
      await db.candleFeed.upsert({ create: { source: 'oanda' } });
      const refreshAt = async (minutes: number) => {
        jest.spyOn(Date, 'now').mockReturnValue(now + minutes * 60_000);
        await service.refreshSeries('EURUSD', 'M15');
      };
      const active = async () => (await db.candleFeed.findUnique())?.source;

      let minutes = 0;
      while ((await active()) === 'oanda' && minutes < 600) {
        // Every probe is first denied, then allowed on the next sweep.
        allowed.massive = false;
        await refreshAt(minutes);
        allowed.massive = true;
        await refreshAt(minutes + 1);
        minutes += 15;
      }

      expect(await active()).toBe('massive');
      expect(primary.fetchCandles).toHaveBeenCalled();
    });
  });

  it('refuses an incomplete backup and marks cached data stale', async () => {
    const { primary, backup, service, db, candles } = fixture();
    primary.fetchCandles.mockResolvedValue([]);
    backup.fetchCandles.mockResolvedValue(candles(start, start));
    await expect(service.getLiveUpdate('EURUSD', 'M15')).resolves.toMatchObject(
      {
        source: 'massive',
        stale: true,
        bar: { close: 1 },
      },
    );
    expect(db.candleFeed.upsert).not.toHaveBeenCalled();
  });
  it('keeps updating from the third provider when the first two are down', async () => {
    const { primary, backup, db, rows, candles } = fixture();
    const fetchThird = jest.fn(
      (_pair: string, _timeframe: string, from: number, to: number) =>
        Promise.resolve(
          candles(from, to).map((bar) => ({
            ...bar,
            open: 3,
            high: 3,
            low: 3,
            close: 3,
          })),
        ),
    );
    const third: CandleProvider = {
      source: 'twelvedata',
      isConfigured: () => true,
      fetchCandles: fetchThird,
    };
    const service = new CandleService(db as never, [primary, backup, third]);
    primary.fetchCandles.mockRejectedValue(new Error('primary offline'));
    await expect(service.getLiveUpdate('EURUSD', 'M15')).resolves.toMatchObject(
      {
        source: 'oanda',
        stale: false,
        bar: { close: 2 },
      },
    );

    backup.fetchCandles.mockRejectedValue(new Error('backup offline'));
    jest.spyOn(Date, 'now').mockReturnValue(now + step);
    await expect(service.getLiveUpdate('EURUSD', 'M15')).resolves.toMatchObject(
      {
        source: 'twelvedata',
        stale: false,
        bar: { close: 3 },
      },
    );
    expect(fetchThird).toHaveBeenCalledTimes(1);
    const chart = await service.getCandles({
      symbol: 'EURUSD',
      timeframe: 'M15',
    });
    expect(chart.source).toBe('twelvedata');
    expect(chart.candles.length).toBeGreaterThan(100);
    expect(chart.candles.every((bar) => bar.close === 3)).toBe(true);
    expect(
      rows.some((bar) => bar.source === 'massive' && bar.close === 1),
    ).toBe(true);
    expect(rows.some((bar) => bar.source === 'oanda' && bar.close === 2)).toBe(
      true,
    );
  });

  it('accepts full backup history when the window starts during the weekend', async () => {
    const { primary, backup, service, candles } = fixture();
    const reopen = Date.UTC(2026, 11, 6, 22); // Sunday, 5 p.m. New York
    primary.fetchCandles.mockRejectedValue(new Error('recent data denied'));
    backup.fetchCandles.mockImplementation((_pair, _timeframe, from, to) =>
      Promise.resolve(candles(Math.max(from, reopen), to)),
    );
    await expect(service.getLiveUpdate('EURUSD', 'M15')).resolves.toMatchObject(
      {
        source: 'oanda',
        stale: false,
      },
    );
  });

  it('switches when primary responds successfully but returns stale candles', async () => {
    const { primary, service, candles } = fixture();
    primary.fetchCandles.mockResolvedValue(
      candles(start - 3 * step, start - 2 * step),
    );
    await expect(service.getLiveUpdate('EURUSD', 'M15')).resolves.toMatchObject(
      {
        source: 'oanda',
        stale: false,
      },
    );
  });

  it('returns a delayed update even after the cached bar ages out of the live window', async () => {
    const { primary, backup, service, rows } = fixture();
    rows[0].ts = new Date(start - 7 * step);
    primary.fetchCandles.mockResolvedValue([]);
    backup.fetchCandles.mockResolvedValue([]);
    await expect(service.getLiveUpdate('EURUSD', 'M15')).resolves.toMatchObject(
      {
        source: 'massive',
        stale: true,
        bar: { close: 1 },
      },
    );
  });

  it('keeps the backup during recovery and fails back only after two healthy probes', async () => {
    const { primary, backup, service, rows, db, candles } = fixture();
    primary.fetchCandles.mockRejectedValueOnce(new Error('outage'));
    await expect(service.getLiveUpdate('EURUSD', 'M15')).resolves.toMatchObject(
      { source: 'oanda' },
    );
    const restarted = new CandleService(db as never, [primary, backup]);
    primary.fetchCandles.mockImplementation((_pair, _timeframe, from, to) =>
      Promise.resolve(
        candles(from, to).map((row) => ({
          ...row,
          open: 1,
          high: 1,
          low: 1,
          close: 1,
        })),
      ),
    );
    jest.spyOn(Date, 'now').mockReturnValue(now + 15 * 60_000);
    await expect(
      restarted.getLiveUpdate('EURUSD', 'M15'),
    ).resolves.toMatchObject({
      source: 'oanda',
      bar: { close: 2 },
    });
    jest.spyOn(Date, 'now').mockReturnValue(now + 16 * 60_000);
    await expect(
      restarted.getLiveUpdate('EURUSD', 'M15'),
    ).resolves.toMatchObject({ source: 'oanda' });
    jest.spyOn(Date, 'now').mockReturnValue(now + 30 * 60_000);
    await expect(
      restarted.getLiveUpdate('EURUSD', 'M15'),
    ).resolves.toMatchObject({
      source: 'massive',
      bar: { close: 1 },
    });
    expect(rows.some((row) => row.source === 'oanda' && row.close === 2)).toBe(
      true,
    );
  });

  it('does not fail over when forex is closed for the weekend', async () => {
    const { primary, backup, service, db } = fixture();
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 12, 18));
    await service.getLiveUpdate('EURUSD', 'M15');
    expect(backup.fetchCandles).not.toHaveBeenCalled();
    expect(db.candleFeed.upsert).not.toHaveBeenCalled();
    expect(primary.fetchCandles).not.toHaveBeenCalled();
  });
});
