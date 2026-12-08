import { CandleService } from './candle.service';
import {
  Candle,
  CandleProvider,
  CandleSource,
} from './interface/candle.interface';

const step = 15 * 60_000;
const start = Date.UTC(2026, 11, 8, 19, 45);
const now = start + 1_000;

function fixture() {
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
  const candle = {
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
    upsert: jest.fn(({ create }: { create: Row }) => {
      const index = rows.findIndex(
        (r) => r.source === create.source && +r.ts === +create.ts,
      );
      if (index < 0) rows.push(create);
      else rows[index] = create;
      return Promise.resolve();
    }),
  };
  const db = {
    candle,
    candleProviderBar: candle,
    candleFeed: {
      findUnique: jest.fn(() =>
        Promise.resolve(active ? { source: active } : null),
      ),
      upsert: jest.fn(({ create }: { create: { source: CandleSource } }) => {
        active = create.source;
        return Promise.resolve();
      }),
    },
    $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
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
