/**
 * Reproduces Sentry NODE-NESTJS-33 / NODE-NESTJS-2R / NODE-NESTJS-2S through the
 * real Prisma client: only `fetch` is stubbed, so the error is built by Prisma's
 * own Accelerate executor exactly as it was in production.
 */
import { Logger } from '@nestjs/common';
import { Prisma } from '../../prisma/generated/prisma/client';
import { PrismaService } from './prisma.service';
import { NotificationInboxService } from '../notifications/notification-inbox.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ExpoPushService } from '../notifications/expo-push.service';
import { PushTokenService } from '../notifications/push-token.service';
import { NotificationPreferenceService } from '../notifications/notification-preference.service';
import {
  ACCELERATE_TEST_URL,
  ok,
  outage1102,
  stubAccelerate,
} from '../../test/mocks/accelerate';

describe('Accelerate Error 1102 (Sentry NODE-NESTJS-33)', () => {
  const env = { ...process.env };
  let restoreFetch: () => void = () => undefined;

  beforeEach(() => {
    process.env.DATABASE_URL = ACCELERATE_TEST_URL;
    process.env.NODE_ENV = 'production';
    // Pin the jitter so the backoff is short and the test stays deterministic.
    jest.spyOn(Math, 'random').mockReturnValue(0);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    restoreFetch();
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  function stub(...replies: Parameters<typeof stubAccelerate>[0]) {
    const stubbed = stubAccelerate(replies);
    restoreFetch = stubbed.restore;
    return stubbed;
  }

  it('surfaces as the P6000 error Sentry captured', async () => {
    stub(outage1102, outage1102, outage1102, outage1102);
    const prisma = new PrismaService();

    const error = await prisma.user
      .findUnique({
        where: { id: 'user-1' },
        select: { language: true, timezone: true },
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(error).toMatchObject({
      code: 'P6000',
      meta: { status: 503, error_code: 1102 },
    });
    expect((error as Error).message).toContain(
      'Invalid `prisma.user.findUnique()` invocation',
    );
  });

  it('retries a read that hits one 1102 and returns the data', async () => {
    const { queries } = stub(
      outage1102,
      ok({ language: 'en', timezone: 'UTC' }),
    );
    const prisma = new PrismaService();

    await expect(
      prisma.user.findUnique({
        where: { id: 'user-1' },
        select: { language: true, timezone: true },
      }),
    ).resolves.toEqual({ language: 'en', timezone: 'UTC' });
    expect(queries).toEqual(['user.findUnique', 'user.findUnique']);
  });

  it('delivers the notification when the user lookup in dispatch hits one 1102', async () => {
    stub(outage1102, ok({ language: 'en', timezone: 'UTC' }));
    const send = jest
      .fn()
      .mockResolvedValue({ sentTokens: ['t1'], invalidTokens: [] });
    const notifications = new NotificationsService(
      new PrismaService(),
      { send } as unknown as ExpoPushService,
      {
        getEnabledTokens: jest.fn().mockResolvedValue([{ token: 't1' }]),
        markUsed: jest.fn().mockResolvedValue(undefined),
        disableTokens: jest.fn().mockResolvedValue(undefined),
      } as unknown as PushTokenService,
      {
        getOrCreate: jest.fn().mockResolvedValue({}),
        isAllowed: jest.fn().mockReturnValue(true),
      } as unknown as NotificationPreferenceService,
      {
        record: jest.fn().mockResolvedValue({
          created: true,
          status: 'created',
          notificationId: 'notification-id',
          preference: {},
          allowHaptic: true,
        }),
      } as unknown as NotificationInboxService,
    );

    await expect(
      notifications.notifyJournalReminder('user-1', {
        localDate: '2026-06-23',
        occurredAt: new Date('2026-06-23T20:00Z'),
        claimedAt: new Date('2026-06-23T20:00Z'),
      }),
    ).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not repeat a create that hits 1102, because it may have been applied', async () => {
    const { queries } = stub(outage1102, outage1102);
    const prisma = new PrismaService();

    await expect(
      prisma.pushToken.create({
        data: { userId: 'user-1', token: 't1', platform: 'ios' },
      }),
    ).rejects.toMatchObject({ code: 'P6000' });
    // Prisma sends `create` as `createOne`.
    expect(queries).toEqual(['pushToken.createOne']);
  });
});
