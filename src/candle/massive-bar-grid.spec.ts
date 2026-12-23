import axios from 'axios';
import { ConfigService } from '@nestjs/config';
import { CandleService } from './candle.service';
import { MassiveCandleProvider } from './provider/massive-candle.provider';
import { timeframeSpec } from './util/timeframe.util';

jest.mock('axios');
jest.mock('@sentry/nestjs', () => ({ captureException: jest.fn() }));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

interface Row {
  ts: Date;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
  source: string;
}

interface FindMany {
  where: { source?: string; ts: { gte: Date; lte: Date } };
}

const row = (ts: number): Row => ({
  ts: new Date(ts),
  open: 1,
  high: 2,
  low: 0.5,
  close: 1.1,
  volume: null,
  source: 'massive',
});

/** Massive as documented: bars step from `from`, rounded to the timespan. */
function massive({ url }: { url: string }) {
  const [multiplier, timespan, from, to] = url.split('/').slice(-4);
  const unit = timespan === 'minute' ? MINUTE : HOUR;
  const results: object[] = [];
  let t = Math.floor(Number(from) / unit) * unit;
  for (; t <= Number(to); t += Number(multiplier) * unit) {
    results.push({ t, o: 1, h: 2, l: 0.5, c: 1.1 });
  }
  return Promise.resolve({ data: { results } });
}

function fixture(rows: Row[] = []) {
  const db = {
    candle: {
      findFirst: jest.fn(() =>
        Promise.resolve(rows.filter((r) => r.source === 'massive').at(-1)),
      ),
      findMany: jest.fn(({ where }: FindMany) =>
        Promise.resolve(
          rows
            .filter(
              (r) =>
                r.ts >= where.ts.gte &&
                r.ts <= where.ts.lte &&
                (!where.source || r.source === where.source),
            )
            .sort((a, b) => +a.ts - +b.ts),
        ),
      ),
      createMany: jest.fn(({ data }: { data: Row[] }) => {
        rows.push(...data);
        rows.sort((a, b) => +a.ts - +b.ts);
        return Promise.resolve({ count: data.length });
      }),
    },
    $executeRaw: jest.fn().mockResolvedValue(0),
  };
  const request = jest.fn(massive);
  jest.spyOn(axios, 'create').mockReturnValue(request as never);
  const config = { get: () => 'fixture-key' } as unknown as ConfigService;
  const service = new CandleService(db as never, [
    new MassiveCandleProvider(config),
  ]);
  return { service, rows, db, request };
}

describe('bars fetched from Massive', () => {
  afterEach(() => jest.restoreAllMocks());

  // A Wednesday, away from any bar boundary.
  const now = Date.UTC(2026, 11, 9, 14, 7, 34);

  it.each(['M15', 'H4'] as const)(
    'start on the %s grid, however the chart is loaded',
    async (timeframe) => {
      const barMs = timeframeSpec(timeframe).durationMs;
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
      const { service, rows } = fixture();
      const load = (bars: number) =>
        service.getCandles({
          symbol: 'EURUSD',
          timeframe,
          from: Date.now() - bars * barMs,
        });

      await load(8);
      clock.mockReturnValue(now + 3 * barMs + 4 * MINUTE);
      await load(20);

      const starts = rows.map((r) => +r.ts);
      expect(starts).toHaveLength(20);
      expect(starts.filter((ts) => ts % barMs !== 0)).toEqual([]);
      expect(new Set(starts).size).toBe(starts.length);
    },
  );
});

describe('charts with stored Massive bars that are off the grid', () => {
  afterEach(() => jest.restoreAllMocks());

  const now = Date.UTC(2026, 11, 9, 14, 7, 34);
  const at = (hour: number, minute = 0) => Date.UTC(2026, 11, 9, hour, minute);

  function noOverlaps(starts: number[], barMs: number) {
    return starts.every((ts, i) => i === 0 || ts - starts[i - 1] >= barMs);
  }

  function setup(rows: Row[]) {
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const made = fixture(rows);
    const load = async (
      from: number,
      to?: number,
      timeframe: 'M15' | 'H4' | 'D1' = 'M15',
    ) =>
      (
        await made.service.getCandles({ symbol: 'EURUSD', timeframe, from, to })
      ).candles.map((c) => c.time * 1000);
    return { ...made, load };
  }

  it.each([
    ['M15', 15 * MINUTE, 7 * MINUTE],
    ['H4', 4 * HOUR, 2 * HOUR],
  ] as const)(
    'replaces them with %s bars on the grid and keeps the old rows',
    async (timeframe, barMs, offset) => {
      const base = Math.floor(now / barMs) * barMs - 12 * barMs;
      const old = Array.from(
        { length: 10 },
        (_, i) => base + offset + i * barMs,
      );
      const { rows, load, request } = setup(old.map(row));

      const starts = await load(base, undefined, timeframe);

      expect(starts).toEqual(
        Array.from({ length: 13 }, (_, i) => base + i * barMs),
      );
      expect(rows.map((r) => +r.ts)).toEqual(expect.arrayContaining(old));

      // Repeated and overlapping requests agree, without fetching history again.
      request.mockClear();
      const again = await load(base + 3 * barMs, undefined, timeframe);
      expect(again).toEqual(starts.slice(3));
      expect(request).toHaveBeenCalledTimes(1); // the forming bar
    },
  );

  it('keeps them when no replacement can be fetched, without asking at once', async () => {
    const old = [at(9, 7), at(9, 22), at(9, 37), at(9, 52)];
    const { load, request } = setup(old.map(row));
    request.mockRejectedValue(new Error('provider down'));

    const window = [at(9), at(10)] as const;
    await expect(load(...window)).resolves.toEqual(old);
    await expect(load(...window)).resolves.toEqual(old);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('tries again a few minutes after a rate limit', async () => {
    const old = [at(9, 7), at(9, 22), at(9, 37), at(9, 52)];
    const { load, request } = setup(old.map(row));
    request.mockRejectedValueOnce(new Error('rate limited'));

    const window = [at(9), at(10)] as const;
    await expect(load(...window)).resolves.toEqual(old);
    jest.spyOn(Date, 'now').mockReturnValue(now + 3 * MINUTE);
    await expect(load(...window)).resolves.toEqual([
      at(9),
      at(9, 15),
      at(9, 30),
      at(9, 45),
      at(10),
    ]);
  });

  it('replaces only what a partial answer covers', async () => {
    const old = [at(9, 7), at(9, 22), at(9, 37), at(9, 52)];
    const { load, request } = setup(old.map(row));
    request.mockResolvedValue({
      data: { results: [{ t: at(9, 45), o: 1, h: 2, l: 0.5, c: 1.1 }] },
    });

    const starts = await load(at(9), at(10));

    expect(starts).toEqual([at(9, 7), at(9, 22), at(9, 45)]);
    expect(noOverlaps(starts, 15 * MINUTE)).toBe(true);
  });

  it('leaves out one overlapped by a bar just outside the window', async () => {
    const { load } = setup([at(9), at(9, 15), at(9, 22), at(9, 30)].map(row));

    // 9:22 overlaps 9:15 before one window, and 9:30 after the other.
    await expect(load(at(9, 20), at(9, 29))).resolves.toEqual([]);
    await expect(load(at(9), at(9, 29))).resolves.toEqual([at(9), at(9, 15)]);
  });

  it.each([
    ['a chain', [at(9, 7), at(9, 17), at(9, 27)]],
    [
      'two sets of starts',
      [at(9, 7), at(9, 12), at(9, 22), at(9, 27), at(9, 37), at(9, 42)],
    ],
    ['later starts first', [at(9, 14), at(9, 16), at(9, 29), at(9, 31)]],
  ])('shows the same old bars in every window for %s', async (_name, old) => {
    const { load, request } = setup(old.map(row));
    request.mockRejectedValue(new Error('provider down'));

    const all = await load(at(8), at(11));
    expect(all.length).toBeGreaterThan(0);
    expect(noOverlaps(all, 15 * MINUTE)).toBe(true);
    for (let from = at(8, 30); from < at(10); from += 5 * MINUTE) {
      for (const length of [10, 30, 60]) {
        const to = from + length * MINUTE;
        await expect(load(from, to)).resolves.toEqual(
          all.filter((ts) => ts >= from && ts <= to),
        );
      }
    }
  });

  it('sends live updates without overlaps', async () => {
    const { service } = setup(
      [at(13, 30), at(13, 45), at(13, 52), at(14)].map(row),
    );

    const update = await service.getLiveUpdate('EURUSD', 'M15');

    expect(update?.bars.map((b) => b.time * 1000)).toEqual([
      at(13, 30),
      at(13, 45),
      at(14),
    ]);
  });

  it("never overwrites another provider's bar", async () => {
    const other = { ...row(at(9, 15)), source: 'oanda', close: 1.7 };
    const old = [at(9, 7), at(9, 22), at(9, 37), at(9, 52)].map(row);
    const { service, rows, db } = setup([...old, other]);

    const { candles } = await service.getCandles({
      symbol: 'EURUSD',
      timeframe: 'M15',
      from: at(9),
      to: at(10),
    });

    expect(rows.find((r) => +r.ts === at(9, 15))).toBe(other);
    expect(db.$executeRaw).not.toHaveBeenCalled();
    expect(candles.map((c) => c.time * 1000)).toEqual([
      at(9),
      at(9, 30),
      at(9, 45),
      at(10),
    ]);
  });

  it('leaves daily bars on their own boundaries', async () => {
    const day = 24 * HOUR;
    const start = Date.UTC(2026, 11, 1, 5);
    const old = [0, 1, 2, 3].map((i) => start + i * day);
    const { load, request } = setup(old.map(row));

    await expect(load(start, start + 3 * day + HOUR, 'D1')).resolves.toEqual(
      old,
    );
    expect(request).not.toHaveBeenCalled();
  });
});
