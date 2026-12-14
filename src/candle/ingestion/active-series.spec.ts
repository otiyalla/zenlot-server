import { Queue } from 'bullmq';
import { ActiveSeries, ACTIVE_TTL_MS } from './active-series';

const now = Date.UTC(2026, 11, 9, 12);

function fakeRedis() {
  const scores = new Map<string, number>();
  const hash = new Map<string, string>();
  return {
    zadd: jest.fn((_key: string, score: number, member: string) =>
      Promise.resolve(void scores.set(member, score)),
    ),
    zrangebyscore: jest.fn((_key: string, min: unknown, max: unknown) => {
      const low = min === '-inf' ? -Infinity : Number(min);
      const high = max === '+inf' ? Infinity : Number(max);
      return Promise.resolve(
        [...scores]
          .filter(([, score]) => score >= low && score <= high)
          .map(([member]) => member),
      );
    }),
    zrem: jest.fn((_key: string, ...members: string[]) =>
      Promise.resolve(members.forEach((m) => scores.delete(m))),
    ),
    hdel: jest.fn((_key: string, ...fields: string[]) =>
      Promise.resolve(fields.forEach((f) => hash.delete(f))),
    ),
    hset: jest.fn((_key: string, field: string, value: string) =>
      Promise.resolve(void hash.set(field, value)),
    ),
    hget: jest.fn((_key: string, field: string) =>
      Promise.resolve(hash.get(field) ?? null),
    ),
  };
}

function registry(client: unknown) {
  return new ActiveSeries({ client, add: jest.fn() } as unknown as Queue);
}

const series = { pair: 'USDCAD', timeframe: 'H4' as const };

describe('ActiveSeries', () => {
  it('lists requested series and drops expired ones with their state', async () => {
    const redis = fakeRedis();
    const active = registry(Promise.resolve(redis));
    await active.touch({ pair: 'EURUSD', timeframe: 'H1' }, now);
    await active.touch(series, now - ACTIVE_TTL_MS - 1);
    await active.markRefreshed(series, true, now);

    await expect(active.list(now)).resolves.toEqual([
      { pair: 'EURUSD', timeframe: 'H1' },
    ]);
    await expect(active.state(series)).resolves.toBeUndefined();
  });

  it('round-trips the refresh state', async () => {
    const active = registry(Promise.resolve(fakeRedis()));
    await active.markRefreshed(series, false, now);

    await expect(active.state(series)).resolves.toEqual({ at: now, ok: false });
  });

  it('gives up quickly instead of hanging when Redis is unreachable', async () => {
    jest.useFakeTimers();
    const active = registry(new Promise(() => undefined));
    const state = active.state(series);
    await jest.advanceTimersByTimeAsync(500);

    await expect(state).resolves.toBeUndefined();
    jest.useRealTimers();
  });
});
