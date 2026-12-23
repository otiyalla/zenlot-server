import { CandleService } from './candle.service';
import { Candle, CandleProvider } from './interface/candle.interface';

jest.mock('@sentry/nestjs', () => ({ captureException: jest.fn() }));

const HOUR = 60 * 60_000;
const H4 = 4 * HOUR;
/** Wednesday, aligned to the H4 grid. */
const now = Date.UTC(2026, 11, 9, 12);

type Row = Omit<Candle, 'ts' | 'volume'> & {
  pair: string;
  timeframe: string;
  ts: Date;
  volume: number | null;
  source: string;
};

function bar(ts: number, close = 1.1): Candle {
  return { ts, open: 1, high: 2, low: 0.5, close };
}

function row(ts: number, close = 1.1): Row {
  return {
    ...bar(ts, close),
    pair: 'USDCAD',
    timeframe: 'H4',
    ts: new Date(ts),
    volume: null,
    source: 'massive',
  };
}

function fixture(seed: Row[] = []) {
  const rows = [...seed];
  const db = {
    candle: {
      findFirst: jest.fn(() => Promise.resolve(rows.at(-1) ?? null)),
      findMany: jest.fn(({ where }: { where: { ts: Record<string, Date> } }) =>
        Promise.resolve(
          rows
            .filter((r) => r.ts >= where.ts.gte && r.ts <= where.ts.lte)
            .sort((a, b) => +a.ts - +b.ts),
        ),
      ),
      createMany: jest.fn(({ data }: { data: Row[] }) => {
        rows.push(...data);
        return Promise.resolve({ count: data.length });
      }),
    },
    $executeRaw: jest.fn().mockResolvedValue(0),
    $transaction: jest.fn(),
  };
  const fetchCandles = jest.fn(
    (_pair: string, _tf: string, from: number, to: number) => {
      const bars: Candle[] = [];
      for (let ts = Math.ceil(from / H4) * H4; ts <= to; ts += H4) {
        bars.push(bar(ts));
      }
      return Promise.resolve(bars);
    },
  );
  const provider: CandleProvider = {
    source: 'massive',
    isConfigured: () => true,
    fetchCandles,
  };
  const service = new CandleService(db as never, [provider]);
  return { service, db, rows, fetchCandles };
}

const query = { symbol: 'USDCAD', timeframe: 'H4' as const };

describe('candle refresh', () => {
  beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(now));
  afterEach(() => jest.restoreAllMocks());

  it('shares one refresh between concurrent default-window requests', async () => {
    const { service, db, fetchCandles } = fixture();
    let clock = now;
    // Each request resolves its own "now", as it would in production.
    jest.spyOn(Date, 'now').mockImplementation(() => clock++);

    const results = await Promise.all(
      Array.from({ length: 10 }, () => service.getCandles(query)),
    );

    expect(fetchCandles).toHaveBeenCalledTimes(1);
    expect(db.candle.createMany).toHaveBeenCalledTimes(1);
    for (const result of results) expect(result).toBe(results[0]);
  });

  it('starts a new refresh once the shared one has settled', async () => {
    const { service } = fixture();

    const first = await service.getCandles(query);
    const second = await service.getCandles(query);

    expect(second).not.toBe(first);
  });

  it('writes a full window with one bulk insert and no transaction', async () => {
    const { service, db, rows } = fixture();

    const result = await service.getCandles(query);

    expect(rows.length).toBeGreaterThanOrEqual(300);
    expect(result.candles).toHaveLength(rows.length);
    expect(db.candle.createMany).toHaveBeenCalledTimes(1);
    expect(db.candle.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true }),
    );
    expect(db.$executeRaw).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('writes only the new and changed bars of a warm cache', async () => {
    const stored: Row[] = [];
    for (let ts = now - 300 * H4; ts < now; ts += H4) stored.push(row(ts));
    stored[stored.length - 1] = row(now - H4, 1.05); // late correction
    const { service, db } = fixture(stored);

    await service.getCandles(query);

    expect(db.candle.createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({ ts: new Date(now) }),
    ]);
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    const [statement] = db.$executeRaw.mock.calls[0] as [{ values: unknown[] }];
    expect(statement.values).toHaveLength(10);
    expect(statement.values[2]).toEqual(new Date(now - H4));
  });

  it('upserts a bar when another writer inserts it before the bulk insert', async () => {
    const stored: Row[] = [];
    for (let ts = now - 300 * H4; ts < now; ts += H4) stored.push(row(ts));
    const { service, db } = fixture(stored);
    db.candle.createMany.mockResolvedValueOnce({ count: 0 });

    await service.getCandles(query);

    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    const [statement] = db.$executeRaw.mock.calls[0] as [{ values: unknown[] }];
    expect(statement.values[2]).toEqual(new Date(now));
  });

  it.each(['provider', 'write'])(
    'serves stored candles as stale when the %s fails',
    async (failure) => {
      const { service, db, fetchCandles } = fixture([row(now - 2 * H4)]);
      const fail = () => Promise.reject(new Error(`${failure} failed`));
      if (failure === 'provider') fetchCandles.mockImplementation(fail);
      else db.candle.createMany.mockImplementation(fail);

      const result = await service.getCandles(query);

      expect(result.candles.map((c) => c.time)).toContain(
        (now - 2 * H4) / 1000,
      );
      expect(result.stale).toBe(true);
    },
  );

  it('does not mark data stale before a new bar is due', async () => {
    const { service, fetchCandles } = fixture([row(now - H4)]);
    fetchCandles.mockResolvedValue([]);

    await expect(service.getCandles(query)).resolves.toMatchObject({
      stale: false,
    });
  });

  describe('when the provider answers with only old bars', () => {
    const old = now - 5 * H4;

    it('marks the chart stale until a fresh bar arrives', async () => {
      const { service, fetchCandles } = fixture();
      fetchCandles.mockResolvedValueOnce([bar(old - H4), bar(old)]);

      const outdated = await service.getCandles(query);
      expect(outdated.candles.at(-1)?.time).toBe(old / 1000);
      expect(outdated.stale).toBe(true);

      const recovered = await service.getCandles(query);
      expect(recovered.candles.at(-1)?.time).toBe(now / 1000);
      expect(recovered.stale).toBe(false);
    });

    it('tells live subscribers, with the last stored bar', async () => {
      const { service, fetchCandles } = fixture([row(old)]);
      fetchCandles.mockResolvedValueOnce([]);

      await expect(
        service.getLiveUpdate('USDCAD', 'H4'),
      ).resolves.toMatchObject({ bar: { time: old / 1000 }, stale: true });
      await expect(
        service.getLiveUpdate('USDCAD', 'H4'),
      ).resolves.toMatchObject({ bar: { time: now / 1000 }, stale: false });
    });

    it('keeps a short chart request to its window', async () => {
      const { service, fetchCandles } = fixture([row(old)]);
      fetchCandles.mockResolvedValue([]);

      await expect(
        service.getCandles({ ...query, from: now - 3 * H4, to: now }),
      ).resolves.toMatchObject({ candles: [], stale: true });
    });

    it.each([
      ["Friday's last bar", Date.UTC(2026, 11, 11, 20), false],
      ['a bar from before the close', Date.UTC(2026, 11, 11, 8), true],
    ])('over a weekend with %s', async (_name, last, stale) => {
      jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 12, 12));
      const { service, fetchCandles } = fixture([row(last)]);
      fetchCandles.mockResolvedValue([]);

      await expect(service.getCandles(query)).resolves.toMatchObject({ stale });
    });

    it('says nothing about freshness for a historical window', async () => {
      const { service, fetchCandles } = fixture([row(old)]);
      fetchCandles.mockResolvedValue([]);

      const result = await service.getCandles({
        ...query,
        from: old - 2 * H4,
        to: old + H4,
      });

      expect(result).not.toHaveProperty('stale');
    });
  });

  describe('when nothing is stored and the provider has no bars', () => {
    const saturday = Date.UTC(2026, 11, 12, 12);

    it.each([
      ['a full chart', {}],
      ['a short window', { from: now - 3 * H4, to: now }],
    ])(
      'marks %s stale in trading hours until bars arrive',
      async (_name, window) => {
        const { service, fetchCandles } = fixture();
        fetchCandles.mockResolvedValue([]);

        await expect(
          service.getCandles({ ...query, ...window }),
        ).resolves.toMatchObject({ candles: [], stale: true });

        fetchCandles.mockResolvedValue([bar(now - H4), bar(now)]);
        await expect(
          service.getCandles({ ...query, ...window }),
        ).resolves.toMatchObject({ stale: false });
      },
    );

    it('does not mark a chart stale while the market is closed', async () => {
      jest.spyOn(Date, 'now').mockReturnValue(saturday);
      const { service, fetchCandles } = fixture();
      fetchCandles.mockResolvedValue([]);

      await expect(
        service.getCandles({ ...query, from: saturday - H4, to: saturday }),
      ).resolves.toMatchObject({ candles: [], stale: false });
    });

    it('says nothing about freshness for a historical window', async () => {
      const { service, fetchCandles } = fixture();
      fetchCandles.mockResolvedValue([]);

      const result = await service.getCandles({
        ...query,
        from: now - 20 * H4,
        to: now - 10 * H4,
      });

      expect(result.candles).toEqual([]);
      expect(result).not.toHaveProperty('stale');
    });
  });

  it('clears the stale flag once the provider recovers', async () => {
    const { service, fetchCandles } = fixture([row(now - 2 * H4)]);
    fetchCandles.mockRejectedValueOnce(new Error('outage'));
    await expect(service.getLiveUpdate('USDCAD', 'H4')).resolves.toMatchObject({
      stale: true,
    });

    // Past the provider's error backoff.
    jest.spyOn(Date, 'now').mockReturnValue(now + 60_000);

    await expect(service.getLiveUpdate('USDCAD', 'H4')).resolves.toMatchObject({
      stale: false,
    });
  });

  it('logs the refresh error and reports it to Sentry', async () => {
    const { service, db } = fixture([row(now - 2 * H4)]);
    const error = new Error('Transaction API error');
    db.candle.createMany.mockRejectedValue(error);
    const log = jest.spyOn(service['logger'], 'error').mockImplementation();
    const sentry = jest.requireMock<{ captureException: jest.Mock }>(
      '@sentry/nestjs',
    );

    await service.getCandles(query);

    expect(log).toHaveBeenCalledWith(
      'Candle refresh failed for USDCAD H4: Transaction API error',
    );
    expect(sentry.captureException).toHaveBeenCalledWith(error, {
      extra: {
        context: 'CandleService.refresh',
        pair: 'USDCAD',
        timeframe: 'H4',
      },
    });
  });

  it('rethrows when the refresh fails and nothing is stored', async () => {
    const { service, db } = fixture();
    db.candle.createMany.mockRejectedValue(new Error('write failed'));

    await expect(service.getCandles(query)).rejects.toThrow('write failed');
  });
});
