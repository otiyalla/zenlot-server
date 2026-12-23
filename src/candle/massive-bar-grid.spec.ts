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
        rows.sort((a, b) => +a.ts - +b.ts);
        return Promise.resolve({ count: data.length });
      }),
    },
    $executeRaw: jest.fn().mockResolvedValue(0),
  };
  jest.spyOn(axios, 'create').mockReturnValue(jest.fn(massive) as never);
  const config = { get: () => 'fixture-key' } as unknown as ConfigService;
  const service = new CandleService(db as never, [
    new MassiveCandleProvider(config),
  ]);
  return { service, rows };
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

  it('continue on the grid after stored bars that are off it', async () => {
    const barMs = 15 * MINUTE;
    const offGrid = Date.UTC(2026, 11, 9, 13, 22);
    const stored = [offGrid - 2 * barMs, offGrid - barMs, offGrid];
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const { service, rows } = fixture(stored.map(row));

    await service.getCandles({
      symbol: 'EURUSD',
      timeframe: 'M15',
      from: stored[0],
    });

    expect(rows.map((r) => +r.ts)).toEqual([
      ...stored,
      Date.UTC(2026, 11, 9, 13, 30),
      Date.UTC(2026, 11, 9, 13, 45),
      Date.UTC(2026, 11, 9, 14, 0),
    ]);
  });
});
