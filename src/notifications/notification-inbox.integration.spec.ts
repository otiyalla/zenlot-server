import {
  BadRequestException,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AuthGuard } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import { NotificationInboxController } from './notification-inbox.controller';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationCategory } from './notification.types';
import {
  NotificationInboxService,
  NOTIFICATION_RETENTION_MS,
} from './notification-inbox.service';
import { NotificationInboxRetentionProcessor } from './notification-inbox-retention.processor';
import { Queue } from 'bullmq';
import { NotificationsService } from './notifications.service';
import {
  JournalReminderService,
  localDateHour,
} from './journal-reminder.service';
import { NotificationPreferenceService } from './notification-preference.service';
import { NotificationInboxLiveService } from './notification-inbox-live.service';
import { ExpoPushService } from './expo-push.service';
import { PushTokenService } from './push-token.service';

// Never point these mutation tests at any environment other than an explicitly
// created local disposable PostgreSQL container.
const localDb =
  /^postgresql:\/\/postgres:local_test_only@127\.0\.0\.1:\d+\/postgres$/.test(
    process.env.DATABASE_URL ?? '',
  );
const integration =
  process.env.NOTIFICATION_INBOX_INTEGRATION === '1' && localDb
    ? describe
    : describe.skip;

integration('notification inbox (disposable PostgreSQL)', () => {
  let db: PrismaService;
  let inbox: NotificationInboxService;
  const ids: string[] = [];
  const makeUser = async () => {
    const u = await db.user.create({
      data: {
        email: `${randomUUID()}@example.test`,
        fname: 'Inbox',
        lname: 'Fixture',
        role: 'trader',
        password: 'test-fixture-only',
        language: 'en',
        tags: [],
        accountCurrency: 'usd',
        rules: {},
      },
    });
    ids.push(u.id);
    return u.id;
  };
  const fixture = (
    eventKey: string,
    occurredAt = new Date(Date.now() - 1_000),
  ) => ({
    eventKey,
    occurredAt,
    content: {
      category: NotificationCategory.CoachingReady,
      urgency: 'gentle' as const,
      title: 'Coaching ready',
      body: 'short preview',
      data: { route: '/governance', tradeId: 'test-trade' },
    },
    fullText: 'Full private coaching text',
  });

  beforeAll(() => {
    db = new PrismaService();
    inbox = new NotificationInboxService(db);
  });
  afterEach(async () => {
    if (ids.length)
      await db.user.deleteMany({ where: { id: { in: ids.splice(0) } } });
  });
  afterAll(async () => {
    if (db) await db.$disconnect();
  });

  it('serializes simultaneous first creates and deduplicates a retried event', async () => {
    const user = await makeUser();
    const event = fixture('coaching:1');
    const results = await Promise.all(
      Array.from({ length: 15 }, () => inbox.record(user, event)),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.version)).size).toBe(15);
    const page = await inbox.list(user);
    expect(page.unreadCount).toBe(1);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).not.toHaveProperty('fullText');
    expect(page.items[0]).not.toHaveProperty('eventKey');
    const detail = await inbox.get(user, page.items[0].id);
    expect(detail.item.fullText).toBe(event.fullText);
    expect(JSON.stringify(detail)).toContain('"version"');
  }, 30_000);

  it('records enabled categories despite master alerts off, quiet hours and no token; disabled category stays absent', async () => {
    const user = await makeUser();
    await db.notificationPreference.create({
      data: {
        userId: user,
        pushEnabled: false,
        quietHoursStart: '00:00',
        quietHoursEnd: '23:59',
        coachingReady: true,
      },
    });
    const accepted = await inbox.record(user, fixture('master-off'));
    expect(accepted).toMatchObject({
      created: true,
      status: 'created',
      unreadCount: 1,
    });
    await db.notificationPreference.update({
      where: { userId: user },
      data: { coachingReady: false },
    });
    expect(await inbox.record(user, fixture('category-off'))).toMatchObject({
      created: false,
      status: 'category_disabled',
      unreadCount: 1,
    });
    expect(await inbox.record(user, fixture('master-off'))).toMatchObject({
      created: false,
      status: 'duplicate',
      unreadCount: 1,
    });
    expect((await inbox.list(user)).items.map((row) => row.id)).toEqual([
      accepted.item!.id,
    ]);
  });

  it('does not create or increment state when polling and orders expiry-only snapshots', async () => {
    const user = await makeUser();
    const empty = await inbox.unreadCount(user);
    expect(empty).toMatchObject({ unreadCount: 0, version: '0' });
    expect(
      await db.notificationInboxState.findUnique({ where: { userId: user } }),
    ).toBeNull();
    const event = fixture('expires');
    const added = await inbox.record(user, event);
    const first = await inbox.list(user);
    expect(first.version).toEqual(added.version);
    expect((await inbox.unreadCount(user)).version).toBe(first.version);
    // Set the same existing row to expire shortly, without going through an
    // inbox mutation. A later read has the same version but newer snapshotAt.
    await db.notificationInboxItem.update({
      where: { id: added.item!.id },
      data: {
        createdAt: new Date(Date.now() - NOTIFICATION_RETENTION_MS - 1_000),
      },
    });
    const expired = await inbox.unreadCount(user);
    expect(expired).toMatchObject({ unreadCount: 0, version: first.version });
    expect(Date.parse(expired.snapshotAt)).toBeGreaterThanOrEqual(
      Date.parse(first.snapshotAt),
    );
    expect(
      (
        await db.notificationInboxState.findUniqueOrThrow({
          where: { userId: user },
        })
      ).version.toString(),
    ).toBe(first.version);
  });

  it('maintains a keyset cursor across insertions and returns ordered snapshots', async () => {
    const user = await makeUser();
    const first = await inbox.record(user, fixture('one'));
    const second = await inbox.record(user, fixture('two'));
    const page = await inbox.list(user, 1);
    expect(page.items.map((row) => row.id)).toEqual([second.item!.id]);
    await inbox.record(user, fixture('three'));
    const older = await inbox.list(user, 1, page.nextCursor!);
    expect(older.items.map((row) => row.id)).toEqual([first.item!.id]);
    expect(older.nextCursor).toBeNull();
    expect(older.unreadCount).toBe(3);
    expect(BigInt(older.version)).toBeGreaterThan(BigInt(page.version));
  });

  it('never marks or clears items that arrived since the client action snapshot', async () => {
    const user = await makeUser();
    const first = await inbox.record(user, fixture('first'));
    const before = await inbox.unreadCount(user);
    const second = await inbox.record(user, fixture('second'));
    const read = await inbox.markAllRead(user, before.version);
    expect(read.affected).toBe(1);
    expect(read.unreadCount).toBe(1);
    expect((await inbox.get(user, first.item!.id)).item.readAt).not.toBeNull();
    expect((await inbox.get(user, second.item!.id)).item.readAt).toBeNull();
    const clearStart = await inbox.list(user);
    const third = await inbox.record(user, fixture('third'));
    const cleared = await inbox.clearAll(user, clearStart.version);
    expect(cleared.affected).toBe(2);
    expect(cleared.unreadCount).toBe(1);
    expect((await inbox.list(user)).items.map((row) => row.id)).toEqual([
      third.item!.id,
    ]);
    await expect(
      inbox.markAllRead(user, '9223372036854775808'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(inbox.clearAll(user, '9999999')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('makes concurrent reads idempotent and prevents a cleared event from being resurrected', async () => {
    const user = await makeUser();
    const event = fixture('event:delete');
    const added = await inbox.record(user, event);
    const id = added.item!.id;
    const reads = await Promise.all(
      Array.from({ length: 8 }, () => inbox.markRead(user, id)),
    );
    expect(reads.every((r) => r.unreadCount === 0)).toBe(true);
    expect(new Set(reads.map((r) => r.version)).size).toBe(8);
    await inbox.deleteOne(user, id);
    await expect(inbox.get(user, id)).rejects.toBeInstanceOf(NotFoundException);
    const tombstone = await db.notificationInboxItem.findUniqueOrThrow({
      where: { id },
    });
    expect(tombstone).toMatchObject({
      title: null,
      body: null,
      destination: null,
      fullText: null,
    });
    expect(tombstone.deletedAt).not.toBeNull();
    expect(await inbox.record(user, event)).toMatchObject({
      created: false,
      unreadCount: 0,
      item: null,
    });
  });

  it('enforces auth and ownership through the actual inbox HTTP routes', async () => {
    const owner = await makeUser();
    const other = await makeUser();
    const stored = await inbox.record(owner, fixture('http-event'));
    const itemPath = `/notifications/inbox/${stored.item!.id}`;
    const module = await Test.createTestingModule({
      controllers: [NotificationInboxController],
      providers: [{ provide: NotificationInboxService, useValue: inbox }],
    }).compile();
    const app = module.createNestApplication();
    const auth = {
      verifyToken: (token: string) =>
        Promise.resolve(
          token === 'fixture-owner-token'
            ? { id: owner }
            : token === 'fixture-other-token'
              ? { id: other }
              : null,
        ),
    } as unknown as AuthService;
    app.useGlobalGuards(new AuthGuard(auth, new Reflector()));
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    try {
      await app.init();
      const server = app.getHttpServer() as Parameters<typeof request>[0];
      await request(server).get('/notifications/inbox').expect(401);
      await request(server)
        .get('/notifications/inbox/unread-count')
        .set('accessToken', 'fixture-owner-token')
        .expect(200)
        .expect(({ body }) => {
          const snapshot = body as {
            unreadCount: number;
            version: string;
            snapshotAt: string;
          };
          expect(snapshot.unreadCount).toBe(1);
          expect(typeof snapshot.version).toBe('string');
          expect(typeof snapshot.snapshotAt).toBe('string');
        });
      await request(server)
        .get(itemPath)
        .set('accessToken', 'fixture-other-token')
        .expect(404);
      await request(server)
        .put(itemPath + '/read')
        .set('accessToken', 'fixture-other-token')
        .expect(404);
      await request(server)
        .delete(itemPath)
        .set('accessToken', 'fixture-other-token')
        .expect(404);
      await request(server)
        .get('/notifications/inbox?userId=' + other)
        .set('accessToken', 'fixture-owner-token')
        .expect(400);
      await request(server)
        .put(itemPath + '/read')
        .set('accessToken', 'fixture-owner-token')
        .expect(200)
        .expect(({ body }) => {
          const detail = body as {
            unreadCount: number;
            item: { fullText: string; readAt: string };
          };
          expect(detail.unreadCount).toBe(0);
          expect(detail.item.fullText).toBe('Full private coaching text');
          expect(typeof detail.item.readAt).toBe('string');
        });
    } finally {
      await app.close();
    }
  });

  it('does not expose or alter another user’s records through the item id', async () => {
    const owner = await makeUser();
    const other = await makeUser();
    const row = await inbox.record(owner, fixture('private'));
    const id = row.item!.id;
    for (const action of [
      () => inbox.get(other, id),
      () => inbox.markRead(other, id),
      () => inbox.deleteOne(other, id),
    ]) {
      await expect(action()).rejects.toBeInstanceOf(NotFoundException);
    }
    expect((await inbox.list(other)).items).toEqual([]);
    expect((await inbox.get(owner, id)).item.readAt).toBeNull();
    expect((await inbox.unreadCount(owner)).unreadCount).toBe(1);
  });

  it('excludes expired rows before cleanup, purges them and prevents an old retry', async () => {
    const user = await makeUser();
    const original = fixture('old');
    const row = await inbox.record(user, original);
    const id = row.item!.id;
    const old = new Date(Date.now() - NOTIFICATION_RETENTION_MS - 1_000);
    await db.notificationInboxItem.update({
      where: { id },
      data: { createdAt: old, occurredAt: old },
    });
    expect((await inbox.list(user)).unreadCount).toBe(0);
    await expect(inbox.get(user, id)).rejects.toBeInstanceOf(NotFoundException);
    const processor = new NotificationInboxRetentionProcessor(db, {} as Queue);
    await processor.process();
    expect(
      await db.notificationInboxItem.findUnique({ where: { id } }),
    ).toBeNull();
    expect(await inbox.record(user, fixture('old', old))).toMatchObject({
      created: false,
      unreadCount: 0,
    });
  });

  it('hard-deleting the account cascades inbox content and version state', async () => {
    const user = await makeUser();
    await inbox.record(user, fixture('event'));
    await db.user.delete({ where: { id: user } });
    expect(
      await db.notificationInboxItem.count({ where: { userId: user } }),
    ).toBe(0);
    expect(
      await db.notificationInboxState.findUnique({ where: { userId: user } }),
    ).toBeNull();
  });

  function realDispatch(
    recorder: NotificationInboxService = inbox,
    tokens = ['fixture-token'],
  ) {
    const send = jest
      .fn()
      .mockResolvedValue({ sentTokens: tokens, invalidTokens: [] });
    const pushTokens = {
      getEnabledTokens: jest
        .fn()
        .mockResolvedValue(tokens.map((token) => ({ token }))),
      markUsed: jest.fn().mockResolvedValue(undefined),
      disableTokens: jest.fn().mockResolvedValue(undefined),
    };
    const prefs = new NotificationPreferenceService(db);
    const notifications = new NotificationsService(
      db,
      { send } as unknown as ExpoPushService,
      pushTokens as unknown as PushTokenService,
      prefs,
      recorder,
      db,
    );
    return { notifications, prefs, send, pushTokens };
  }

  it('records all six actual producer entry points, keeps full coaching text and sends only one push per identity', async () => {
    const user = await makeUser();
    const occurredAt = new Date(Date.now() - 1000);
    const { notifications, send } = realDispatch();
    await db.notificationPreference.create({
      data: {
        userId: user,
        reminderClaimLocalDate: '2026-12-25',
        reminderClaimedAt: occurredAt,
      },
    });
    const coaching = '**Complete coaching**\n- Reflect on your trading plan.';
    const trade = {
      tradeId: 'trade-1',
      symbol: 'EURUSD',
      pnl: 15,
      accountCurrency: 'USD',
      closedReason: 'reached_tp',
      occurredAt,
    };
    await Promise.all(
      Array.from({ length: 4 }, () =>
        notifications.notifyTradeClosed(user, trade),
      ),
    );
    await notifications.notifyCoachingReady(user, {
      tradeId: 'trade-1',
      governanceLogId: 'log-1',
      coaching,
      occurredAt,
    });
    await notifications.notifyDrawdownBreach(
      user,
      'daily',
      occurredAt,
      '2026-12-25',
    );
    await notifications.notifyGovernanceViolation(user, {
      governanceLogId: 'log-1',
      tradeId: 'trade-1',
      occurredAt,
    });
    expect(
      await notifications.notifyJournalReminder(user, {
        localDate: '2026-12-25',
        occurredAt,
        claimedAt: occurredAt,
      }),
    ).toBe(true);
    await notifications.notifyBehavioralReport(user, {
      reportId: 'report-1',
      sweepAt: occurredAt,
    });
    const page = await inbox.list(user);
    expect(page.unreadCount).toBe(6);
    expect(new Set(page.items.map((item) => item.category))).toEqual(
      new Set(Object.values(NotificationCategory)),
    );
    expect(send).toHaveBeenCalledTimes(6);
    const coach = page.items.find(
      (item) => item.category === String(NotificationCategory.CoachingReady),
    )!;
    expect((await inbox.get(user, coach.id)).item.fullText).toBe(coaching);
    for (const [, message] of send.mock.calls as [
      string[],
      { data: { notificationId: string } },
    ][]) {
      expect(page.items.map((item) => item.id)).toContain(
        message.data.notificationId,
      );
    }
  }, 30000);

  it('completes concurrent real reminder workers with master off, quiet hours or no device, and master toggle does not reschedule', async () => {
    const now = new Date();
    const local = localDateHour(now, 'UTC');
    const midnight = Date.parse(`${local.date}T00:00:00Z`);
    const boundary = new Date(midnight - 24 * 3600000);
    const masterOff = await makeUser(),
      quiet = await makeUser(),
      tokenless = await makeUser(),
      disabled = await makeUser();
    for (const [userId, overrides] of [
      [masterOff, { pushEnabled: false }],
      [
        quiet,
        {
          quietHoursStart: `${String(local.hour).padStart(2, '0')}:00`,
          quietHoursEnd: `${String((local.hour + 1) % 24).padStart(2, '0')}:00`,
        },
      ],
      [tokenless, {}],
      [disabled, { journalReminders: false }],
    ] as const) {
      await db.notificationPreference.create({
        data: {
          userId,
          reminderHour: local.hour,
          journalRemindersEnabledAt: boundary,
          ...overrides,
        },
      });
    }
    const { notifications, prefs, send, pushTokens } = realDispatch(inbox, []);
    // No registered devices, while the quiet-hours and disabled switches also
    // prove that push eligibility is independent of the due date.
    const one = new JournalReminderService(db, notifications),
      two = new JournalReminderService(db, notifications);
    await Promise.all([one.sendDueReminders(now), two.sendDueReminders(now)]);
    for (const userId of [masterOff, quiet, tokenless]) {
      expect((await inbox.list(userId)).unreadCount).toBe(1);
      expect(
        (
          await db.notificationPreference.findUniqueOrThrow({
            where: { userId },
          })
        ).lastReminderLocalDate,
      ).toBe(local.date);
    }
    expect((await inbox.list(disabled)).unreadCount).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect(pushTokens.getEnabledTokens).not.toHaveBeenCalledWith(masterOff, db);
    expect(pushTokens.getEnabledTokens).not.toHaveBeenCalledWith(quiet, db);
    // Toggle only the master setting without changing the category's boundary.
    const original = await db.notificationPreference.findUniqueOrThrow({
      where: { userId: masterOff },
    });
    await prefs.update(masterOff, { pushEnabled: true });
    await one.sendDueReminders(now);
    const updated = await db.notificationPreference.findUniqueOrThrow({
      where: { userId: masterOff },
    });
    expect(updated.journalRemindersEnabledAt).toEqual(
      original.journalRemindersEnabledAt,
    );
    expect(updated.lastReminderLocalDate).toBe(local.date);
    expect((await inbox.list(masterOff)).unreadCount).toBe(1);
  }, 30000);

  it('emits after commit, suppresses haptic in quiet hours, publishes mutations and expiry without private copies', async () => {
    const user = await makeUser();
    const now = new Date();
    const current = localDateHour(now, 'UTC');
    await db.notificationPreference.create({
      data: {
        userId: user,
        quietHoursStart: `${String(current.hour).padStart(2, '0')}:00`,
        quietHoursEnd: `${String((current.hour + 1) % 24).padStart(2, '0')}:00`,
      },
    });
    const published: Promise<unknown>[] = [];
    const publish = jest.fn(
      (userId: string, change: { notificationId?: string; change: string }) => {
        if (change.change === 'created') {
          published.push(
            inbox.get(userId, change.notificationId!).then((result) => {
              expect(result.item.id).toBe(change.notificationId);
            }),
          );
        }
      },
    );
    const live = { publish } as unknown as NotificationInboxLiveService;
    const recorder = new NotificationInboxService(db, live);
    const { notifications, send } = realDispatch(recorder);
    await notifications.notifyTradeClosed(user, {
      tradeId: 'urgent',
      symbol: 'EURUSD',
      pnl: 1,
      accountCurrency: 'USD',
      closedReason: 'reached_tp',
      occurredAt: now,
    });
    await Promise.all(published);
    expect(publish).toHaveBeenCalledWith(
      user,
      expect.objectContaining({ change: 'created', allowHaptic: false }),
    );
    expect(send).toHaveBeenCalledTimes(1); // urgent still bypasses quiet hours outside app
    const page = await recorder.list(user);
    const id = page.items[0].id;
    await recorder.markRead(user, id);
    expect(publish).toHaveBeenLastCalledWith(
      user,
      expect.objectContaining({ change: 'updated', notificationId: id }),
    );
    await db.notificationInboxItem.update({
      where: { id },
      data: {
        createdAt: new Date(Date.now() - NOTIFICATION_RETENTION_MS - 1000),
        occurredAt: new Date(Date.now() - NOTIFICATION_RETENTION_MS - 1000),
      },
    });
    const retention = new NotificationInboxRetentionProcessor(
      db,
      {} as Queue,
      live,
    );
    await retention.process();
    expect(publish).toHaveBeenLastCalledWith(
      user,
      expect.objectContaining({ change: 'updated' }),
    );
    expect(
      publish.mock.calls[publish.mock.calls.length - 1][1],
    ).not.toHaveProperty('title');
    expect((await recorder.list(user)).unreadCount).toBe(0);
  }, 30000);

  it('completes a real reminder after a previous record committed but its claim did not complete', async () => {
    const userId = await makeUser();
    const now = new Date();
    const local = localDateHour(now, 'UTC');
    const prior = new Date(Date.now() - 60 * 60 * 1000);
    await db.notificationPreference.create({
      data: {
        userId,
        reminderHour: local.hour,
        journalRemindersEnabledAt: new Date(Date.now() - 2 * 86400000),
        reminderClaimLocalDate: local.date,
        reminderClaimedAt: prior,
      },
    });
    const { notifications, send } = realDispatch();
    expect(
      await notifications.notifyJournalReminder(userId, {
        localDate: local.date,
        occurredAt: new Date(Date.now() - 1000),
        claimedAt: prior,
      }),
    ).toBe(true);
    // A worker died after the inbox transaction (and push) but before marking
    // the schedule complete. Another worker takes its expired lease.
    expect(
      (await db.notificationPreference.findUniqueOrThrow({ where: { userId } }))
        .lastReminderLocalDate,
    ).toBeNull();
    await new JournalReminderService(db, notifications).sendDueReminders(now);
    expect(
      (await db.notificationPreference.findUniqueOrThrow({ where: { userId } }))
        .lastReminderLocalDate,
    ).toBe(local.date);
    expect((await inbox.list(userId)).unreadCount).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
  }, 30000);

  it('simultaneous first-producer preference creation does not lose notifications', async () => {
    const userId = await makeUser();
    const { notifications, send } = realDispatch();
    const occurredAt = new Date(Date.now() - 1000);
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        notifications.notifyGovernanceViolation(userId, {
          governanceLogId: `log-${i}`,
          occurredAt,
        }),
      ),
    );
    expect((await inbox.list(userId)).unreadCount).toBe(8);
    expect(send).toHaveBeenCalledTimes(8);
    expect(await db.notificationPreference.count({ where: { userId } })).toBe(
      1,
    );
  }, 30000);

  it('detail preserves the saved content while hiding a deleted or foreign related record', async () => {
    const userId = await makeUser(),
      foreignUser = await makeUser();
    const owned = await db.governanceLog.create({
      data: {
        userId,
        overallStatus: 'warning',
        checksJson: [],
        acknowledgedRules: [],
      },
    });
    const foreign = await db.governanceLog.create({
      data: {
        userId: foreignUser,
        overallStatus: 'warning',
        checksJson: [],
        acknowledgedRules: [],
      },
    });
    const { notifications } = realDispatch();
    const occurredAt = new Date(Date.now() - 1000);
    await notifications.notifyGovernanceViolation(userId, {
      governanceLogId: owned.id,
      occurredAt,
    });
    const item = (await inbox.list(userId)).items[0];
    expect((await inbox.get(userId, item.id)).item.destinationAvailable).toBe(
      true,
    );
    await db.governanceLog.delete({ where: { id: owned.id } });
    const read = await inbox.markRead(userId, item.id);
    expect(read.item.destinationAvailable).toBe(false);
    expect(read.item.title).toBe(item.title);
    expect(read.unreadCount).toBe(0);
    await notifications.notifyGovernanceViolation(userId, {
      governanceLogId: foreign.id,
      occurredAt,
    });
    const otherItem = (await inbox.list(userId)).items[0];
    expect(
      (await inbox.get(userId, otherItem.id)).item.destinationAvailable,
    ).toBe(false);
  });

  it('persists actual journal completion before sending through Expo', async () => {
    const userId = await makeUser();
    const now = new Date();
    const due = localDateHour(now, 'UTC');
    await db.notificationPreference.create({
      data: {
        userId,
        reminderHour: due.hour,
        journalRemindersEnabledAt: new Date(Date.now() - 2 * 86400000),
      },
    });
    const { notifications, send } = realDispatch();
    let completedAtSend: string | null | undefined;
    send.mockImplementation(async () => {
      completedAtSend = (
        await db.notificationPreference.findUniqueOrThrow({ where: { userId } })
      ).lastReminderLocalDate;
      return { sentTokens: ['fixture-token'], invalidTokens: [] };
    });
    await new JournalReminderService(db, notifications).sendDueReminders(now);
    expect(send).toHaveBeenCalledTimes(1);
    expect(completedAtSend).toBe(due.date);
  }, 30000);
});
