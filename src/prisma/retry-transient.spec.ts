import { Logger } from '@nestjs/common';
import { Prisma } from '../../prisma/generated/prisma/client';
import {
  BACKGROUND_RETRY_BUDGET_MS,
  isTransientPrismaError,
  RetryAllowance,
  withTransientRetry,
} from './retry-transient';

const prismaError = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError('failed', {
    code,
    clientVersion: 'test',
    meta,
  });

describe('isTransientPrismaError', () => {
  it.each([
    ['a Cloudflare 1102 page', 'P6000', { status: 503, error_code: 1102 }],
    ['an unreadable 503', 'P6000', {}],
    ['a query timeout', 'P6004', undefined],
    ['an engine start failure', 'P6008', undefined],
    ['an unreachable database', 'P1001', undefined],
    ['a socket timeout', 'P1008', undefined],
    ['a closed connection', 'P1017', undefined],
    ['a connection pool timeout', 'P2024', undefined],
    ['too many connections', 'P2037', undefined],
  ])('retries %s', (_label, code, meta) => {
    expect(isTransientPrismaError(prismaError(code, meta))).toBe(true);
  });

  it.each([
    ['an invalid API key', 'P6002', undefined],
    ['a plan limit', 'P6003', undefined],
    ['an oversized response', 'P6009', undefined],
    ['an unclassified 4xx', 'P6000', { status: 400 }],
    ['a unique constraint violation', 'P2002', undefined],
  ])('does not retry %s', (_label, code, meta) => {
    expect(isTransientPrismaError(prismaError(code, meta))).toBe(false);
  });

  it('does not retry errors that are not from Prisma', () => {
    expect(isTransientPrismaError(new Error('503'))).toBe(false);
  });

  const withCode = (code: string) => Object.assign(new Error(code), { code });

  it.each(['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET'])(
    'retries a fetch that failed with %s',
    (code) => {
      const error = new TypeError('fetch failed', { cause: withCode(code) });
      expect(isTransientPrismaError(error)).toBe(true);
    },
  );

  it('does not retry a DNS name that does not exist', () => {
    const error = new TypeError('fetch failed', {
      cause: withCode('ENOTFOUND'),
    });
    expect(isTransientPrismaError(error)).toBe(false);
  });

  const driverAdapterError = (code: string) =>
    Object.assign(new Error('postgres'), {
      name: 'DriverAdapterError',
      cause: { kind: 'postgres', code },
    });

  it.each([
    ['a connection failure', '08006'],
    ['an admin shutdown', '57P01'],
  ])('retries a postgres %s', (_label, sqlstate) => {
    expect(isTransientPrismaError(driverAdapterError(sqlstate))).toBe(true);
  });

  it('does not retry a postgres constraint violation', () => {
    expect(isTransientPrismaError(driverAdapterError('23505'))).toBe(false);
  });
});

describe('withTransientRetry', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('backs off exponentially with jitter and gives up after 3 retries', async () => {
    const error = prismaError('P6000', { status: 503 });
    const operation = jest.fn().mockRejectedValue(error);

    const result = expect(withTransientRetry(operation)).rejects.toBe(error);

    // Delays with jitter pinned at 0.5: 188ms, 375ms, 750ms.
    await jest.advanceTimersByTimeAsync(187);
    expect(operation).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(operation).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(374);
    expect(operation).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(operation).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(749);
    expect(operation).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(1);
    expect(operation).toHaveBeenCalledTimes(4);
    await result;
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('logs each retry with its label at warn level', async () => {
    const operation = jest
      .fn()
      .mockRejectedValueOnce(prismaError('P6000', { status: 503 }))
      .mockResolvedValue('ok');

    const result = withTransientRetry(operation, 'reminder claim');
    await jest.runAllTimersAsync();

    await expect(result).resolves.toBe('ok');
    expect(warn).toHaveBeenCalledWith(
      'Transient database error on reminder claim (P6000, status 503); ' +
        'retry 1/3 in 188ms',
    );
  });

  it('returns the result of a later successful attempt', async () => {
    const operation = jest
      .fn()
      .mockRejectedValueOnce(prismaError('P6004'))
      .mockResolvedValue('ok');

    const result = withTransientRetry(operation);
    await jest.runAllTimersAsync();

    await expect(result).resolves.toBe('ok');
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it('throws other errors without retrying', async () => {
    const error = prismaError('P2002');
    const operation = jest.fn().mockRejectedValue(error);

    await expect(withTransientRetry(operation)).rejects.toBe(error);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('withTransientRetry budgets', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** Fails with a query timeout after `ms`, as a slow attempt would. */
  const slowFailure = (ms: number) => () =>
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(prismaError('P6004')), ms),
    );

  it('stops before a retry that would run past the background budget', async () => {
    const operation = jest.fn(slowFailure(4_000));

    const result = expect(
      withTransientRetry(operation, 'job', { allowance: new RetryAllowance() }),
    ).rejects.toMatchObject({ code: 'P6004' });
    await jest.runAllTimersAsync();
    await result;

    // 4s + 125ms + 4s fits in 10s; a third 4s attempt would not.
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it('keeps the total time within the budget', async () => {
    const startedAt = Date.now();
    const result = withTransientRetry(slowFailure(3_000), 'job', {
      allowance: new RetryAllowance(),
    }).catch(() => undefined);
    await jest.runAllTimersAsync();
    await result;

    expect(Date.now() - startedAt).toBeLessThanOrEqual(
      BACKGROUND_RETRY_BUDGET_MS,
    );
  });

  it('honours a shorter budget given by the caller', async () => {
    const operation = jest.fn(slowFailure(300));

    const result = withTransientRetry(operation, 'job', {
      budgetMs: 500,
      allowance: new RetryAllowance(),
    }).catch(() => undefined);
    await jest.runAllTimersAsync();
    await result;

    expect(operation).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('RetryAllowance', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-23T00:00:00Z'));
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('hands out its capacity, then fails fast and logs once', () => {
    const allowance = new RetryAllowance(2, 1);

    expect(allowance.tryTake('a')).toBe(true);
    expect(allowance.tryTake('a')).toBe(true);
    expect(allowance.tryTake('a')).toBe(false);
    expect(allowance.tryTake('a')).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'Retry allowance exhausted on a; failing fast until it refills',
    );
  });

  it('refills over time up to its capacity', () => {
    const allowance = new RetryAllowance(2, 1);
    allowance.tryTake('a');
    allowance.tryTake('a');

    jest.advanceTimersByTime(1_000);
    expect(allowance.tryTake('a')).toBe(true);
    expect(allowance.tryTake('a')).toBe(false);

    jest.advanceTimersByTime(60_000);
    expect(allowance.tryTake('a')).toBe(true);
    expect(allowance.tryTake('a')).toBe(true);
    expect(allowance.tryTake('a')).toBe(false);
  });

  it('is not drained when the clock steps back', () => {
    const allowance = new RetryAllowance(2, 1);
    jest.setSystemTime(new Date('2026-12-22T23:00:00Z'));

    expect(allowance.tryTake('a')).toBe(true);
    expect(allowance.tryTake('a')).toBe(true);
  });

  it('logs exhaustion again after it has recovered', () => {
    const allowance = new RetryAllowance(1, 1);
    allowance.tryTake('a');
    allowance.tryTake('a');
    jest.advanceTimersByTime(1_000);
    allowance.tryTake('a');
    allowance.tryTake('a');

    expect(warn).toHaveBeenCalledTimes(2);
  });
});
