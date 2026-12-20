import { Logger } from '@nestjs/common';
import { Prisma } from '../../prisma/generated/prisma/client';
import { isTransientPrismaError, withTransientRetry } from './retry-transient';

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
