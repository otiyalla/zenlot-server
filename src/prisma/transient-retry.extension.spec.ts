import { Logger } from '@nestjs/common';
import { Prisma } from '../../prisma/generated/prisma/client';
import { PrismaService } from './prisma.service';
import { BackgroundPrismaClient } from './background-prisma';
import { withTransientRetry } from './retry-transient';
import {
  ACCELERATE_TEST_URL,
  AccelerateReply,
  ok,
  outage1102,
  stubAccelerate,
} from '../../test/mocks/accelerate';

/** What undici rejects with when the socket to Accelerate is reset. */
const socketReset = (): Error =>
  new TypeError('fetch failed', {
    cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
  });

const uniqueViolation: AccelerateReply = {
  status: 400,
  body: { code: 'P2002', message: 'Unique constraint failed' },
};

describe('transientRetryExtension', () => {
  const env = { ...process.env };
  let restoreFetch: () => void = () => undefined;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    process.env.DATABASE_URL = ACCELERATE_TEST_URL;
    process.env.NODE_ENV = 'production';
    // Lowest jitter: 125ms, 250ms, 500ms, so exhaustion takes under a second.
    jest.spyOn(Math, 'random').mockReturnValue(0);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    restoreFetch();
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  function stub(...replies: AccelerateReply[]) {
    const stubbed = stubAccelerate(replies);
    restoreFetch = stubbed.restore;
    return stubbed;
  }

  describe('retry success', () => {
    it('retries reads on any model and returns the later result', async () => {
      // count() runs as an aggregate on the wire.
      const { queries } = stub(
        outage1102,
        socketReset(),
        ok({ _count: { _all: 7 } }),
      );
      const prisma = new PrismaService();

      await expect(prisma.trade.count()).resolves.toBe(7);
      expect(queries).toEqual([
        'trade.aggregate',
        'trade.aggregate',
        'trade.aggregate',
      ]);
    });

    it('logs each retry at warn level without the error message', async () => {
      stub(outage1102, socketReset(), ok([]));
      const prisma = new PrismaService();

      await prisma.notificationPreference.findMany();

      expect(warn.mock.calls.map(([message]) => message as string)).toEqual([
        'Transient database error on notificationPreference.findMany ' +
          '(P6000, status 503, error_code 1102); retry 1/3 in 125ms',
        'Transient database error on notificationPreference.findMany ' +
          '(ECONNRESET); retry 2/3 in 250ms',
      ]);
    });
  });

  describe('retry exhaustion', () => {
    it('gives up after 3 retries and throws the last error', async () => {
      const { queries } = stub(outage1102, outage1102, outage1102, outage1102);
      const prisma = new PrismaService();

      await expect(
        prisma.user.findUnique({ where: { id: 'user-1' } }),
      ).rejects.toMatchObject({
        code: 'P6000',
        meta: { status: 503, error_code: 1102 },
      });
      expect(queries).toHaveLength(4);
      expect(warn).toHaveBeenCalledTimes(3);
    });

    it('does not nest with an outer withTransientRetry', async () => {
      const { queries } = stub(outage1102, outage1102, outage1102, outage1102);
      const prisma = new PrismaService();

      await expect(
        withTransientRetry(() => prisma.user.findMany()),
      ).rejects.toMatchObject({ code: 'P6000' });
      expect(queries).toHaveLength(4);
    });
  });

  describe('no retry', () => {
    it('does not retry a non-transient error', async () => {
      const { queries } = stub(uniqueViolation);
      const prisma = new PrismaService();

      await expect(prisma.journal.findFirst()).rejects.toMatchObject({
        code: 'P2002',
      });
      expect(queries).toHaveLength(1);
      expect(warn).not.toHaveBeenCalled();
    });

    it('does not retry a 4xx Accelerate reply', async () => {
      const { queries } = stub({
        status: 401,
        body: { code: 'P6002', message: 'API key is invalid' },
      });
      const prisma = new PrismaService();

      await expect(prisma.user.findMany()).rejects.toMatchObject({
        code: 'P6002',
      });
      expect(queries).toHaveLength(1);
    });

    it.each([
      [
        'update',
        (p: PrismaService) =>
          p.user.update({ where: { id: 'u' }, data: { language: 'en' } }),
      ],
      [
        'updateMany',
        (p: PrismaService) =>
          p.notificationPreference.updateMany({ data: { reminderHour: 9 } }),
      ],
      [
        'upsert',
        (p: PrismaService) =>
          p.notificationPreference.upsert({
            where: { userId: 'u' },
            create: { userId: 'u' },
            update: {},
          }),
      ],
      [
        'delete',
        (p: PrismaService) => p.pushToken.delete({ where: { token: 't' } }),
      ],
      ['deleteMany', (p: PrismaService) => p.pushToken.deleteMany()],
    ])(
      'does not retry %s, which may have been applied',
      async (_label, write) => {
        const { queries } = stub(outage1102, outage1102);
        const prisma = new PrismaService();

        await expect(write(prisma)).rejects.toMatchObject({ code: 'P6000' });
        expect(queries).toHaveLength(1);
        expect(warn).not.toHaveBeenCalled();
      },
    );

    it('does not replay a read inside an interactive transaction', async () => {
      const { queries } = stub(outage1102, outage1102);
      const prisma = new PrismaService();

      await expect(
        prisma.$transaction((tx) => tx.user.findMany()),
      ).rejects.toMatchObject({ code: 'P6000' });
      expect(queries).toEqual(['user.findMany (tx)']);
    });

    it('does not replay a read inside a batch transaction', async () => {
      const { queries } = stub(outage1102, outage1102, outage1102);
      const prisma = new PrismaService();

      await expect(
        prisma.$transaction([prisma.user.findMany(), prisma.trade.count()]),
      ).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
      expect(queries).toHaveLength(1);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('retry budgets (review on #76)', () => {
    /** A query timeout that took `delayMs` to come back. */
    const slowTimeout = (delayMs: number): AccelerateReply => ({
      status: 504,
      body: { code: 'P6004', message: 'Query timed out' },
      delayMs,
    });

    it('does not start a retry that would run past the request budget', async () => {
      const { queries } = stub(slowTimeout(1500), slowTimeout(1500));
      const prisma = new PrismaService();
      const startedAt = Date.now();

      await expect(prisma.user.findMany()).rejects.toMatchObject({
        code: 'P6004',
      });

      // One 1.5s attempt leaves no room in the 2s budget for another one.
      expect(queries).toHaveLength(1);
      expect(Date.now() - startedAt).toBeLessThan(2000);
    });

    it('shares a retry allowance across parallel reads during an outage', async () => {
      const { queries } = stub(...Array.from({ length: 60 }, () => outage1102));
      const prisma = new PrismaService();

      // findMany is not batched, so each call is its own request.
      const reads = Array.from({ length: 10 }, () =>
        prisma.user.findMany().catch((e: unknown) => e),
      );
      const results = await Promise.all(reads);

      expect(results.every((r) => r instanceof Error)).toBe(true);
      // 10 first attempts plus at most the 10 retries the allowance holds,
      // instead of 3 retries each (40 requests).
      expect(queries.length).toBeLessThanOrEqual(20);
      const retries = warn.mock.calls.filter(([m]) =>
        String(m).includes('; retry '),
      );
      expect(retries.length).toBeLessThanOrEqual(10);
    });
  });

  describe('PrismaService', () => {
    it('keeps its own lifecycle methods on the extended client', async () => {
      stub();
      const prisma = new PrismaService();
      const log = jest
        .spyOn(Logger.prototype, 'log')
        .mockImplementation(() => {});

      expect(typeof prisma.enableShutdownHooks).toBe('function');
      await prisma.onModuleInit();
      expect(log).toHaveBeenCalledWith(
        'Prisma connected to the database (Accelerate)',
      );
      await prisma.onModuleDestroy();
    });
  });

  describe('BackgroundPrismaClient', () => {
    it('retries a read when the database refuses the connection', async () => {
      // Nothing listens on port 1, so every attempt fails with P1001.
      const prisma = new BackgroundPrismaClient(
        'postgresql://user:pass@127.0.0.1:1/zenlot',
      );
      try {
        await expect(prisma.user.findMany()).rejects.toMatchObject({
          code: 'P1001',
        });
        expect(warn).toHaveBeenCalledTimes(3);
        expect(warn).toHaveBeenLastCalledWith(
          'Transient database error on user.findMany (P1001); retry 3/3 in 500ms',
        );
      } finally {
        await prisma.$disconnect();
      }
    });
  });
});
