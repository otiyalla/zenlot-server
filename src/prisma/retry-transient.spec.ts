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
});

describe('withTransientRetry', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('backs off exponentially with jitter and gives up after 3 attempts', async () => {
    const error = prismaError('P6000', { status: 503 });
    const operation = jest.fn().mockRejectedValue(error);

    const result = expect(withTransientRetry(operation)).rejects.toBe(error);

    await jest.advanceTimersByTimeAsync(186);
    expect(operation).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(2);
    expect(operation).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(373);
    expect(operation).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(2);
    expect(operation).toHaveBeenCalledTimes(3);
    await result;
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
  });
});
