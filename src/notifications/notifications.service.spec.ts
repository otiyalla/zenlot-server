import {
  notificationPreference,
  Prisma,
  PrismaClient,
} from '../../prisma/generated/prisma/client';
import { NotificationsService } from './notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { ExpoPushService } from './expo-push.service';
import { PushTokenService } from './push-token.service';
import { NotificationPreferenceService } from './notification-preference.service';
import { NotificationInboxService } from './notification-inbox.service';
import {
  serializedPushBytes,
  PUSH_CONTENT_MAX_BYTES,
} from './notification.copy';

const WHEN = new Date('2026-06-23T20:00:00Z');
const reminder = {
  localDate: '2026-06-23',
  occurredAt: WHEN,
  claimedAt: WHEN,
};
const pushId = '00000000-0000-4000-8000-000000000001';

function setup(opts: {
  allowed: boolean;
  tokens?: { token: string }[];
  sendResult?: { sentTokens: string[]; invalidTokens: string[] };
}) {
  const prisma = {
    user: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ language: 'en', timezone: 'UTC' }),
    },
  } as unknown as PrismaService;

  const send = jest
    .fn()
    .mockResolvedValue(
      opts.sendResult ?? { sentTokens: ['t1'], invalidTokens: [] },
    );
  const expoPush = { send } as unknown as ExpoPushService;

  const getEnabledTokens = jest
    .fn()
    .mockResolvedValue(opts.tokens ?? [{ token: 't1' }]);
  const markUsed = jest.fn().mockResolvedValue(undefined);
  const disableTokens = jest.fn().mockResolvedValue(undefined);
  const pushTokens = {
    getEnabledTokens,
    markUsed,
    disableTokens,
  } as unknown as PushTokenService;

  const getOrCreate = jest.fn().mockResolvedValue({});
  const isAllowed = jest.fn().mockReturnValue(opts.allowed);
  const preferences = {
    getOrCreate,
    isAllowed,
  } as unknown as NotificationPreferenceService;

  const record = jest.fn().mockResolvedValue({
    created: true,
    status: 'created',
    notificationId: pushId,
    allowHaptic: true,
    preference: {},
  });
  const service = new NotificationsService(
    prisma,
    expoPush,
    pushTokens,
    preferences,
    { record } as unknown as NotificationInboxService,
  );
  return {
    service,
    record,
    findUser: prisma.user.findUnique as jest.Mock,
    getOrCreate,
    send,
    getEnabledTokens,
    markUsed,
    disableTokens,
    isAllowed,
  };
}

describe('NotificationsService dispatch', () => {
  it('records but does not send when phone alert preference disallows it', async () => {
    const { service, send, getEnabledTokens } = setup({ allowed: false });
    await expect(service.notifyJournalReminder('u1', reminder)).resolves.toBe(
      true,
    );
    expect(getEnabledTokens).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('sends and marks tokens used when allowed', async () => {
    const { service, record, send, markUsed, disableTokens } = setup({
      allowed: true,
    });
    await service.notifyTradeClosed('u1', {
      tradeId: 'tr1',
      symbol: 'EURUSD',
      pnl: 123.45,
      accountCurrency: 'USD',
      closedReason: 'reached_tp',
      occurredAt: WHEN,
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(record.mock.invocationCallOrder[0]).toBeLessThan(
      send.mock.invocationCallOrder[0],
    );
    expect(send.mock.calls[0][1].data).toMatchObject({
      notificationId: pushId,
      tradeId: 'tr1',
      urgency: 'urgent',
    });
    expect(markUsed).toHaveBeenCalledWith(['t1'], expect.anything());
    // No undeliverable tokens this time (disableTokens itself no-ops on []).
    expect(disableTokens).toHaveBeenCalledWith(
      [],
      'DeviceNotRegistered',
      expect.anything(),
    );
  });

  it('disables tokens Expo reported as undeliverable', async () => {
    const { service, disableTokens } = setup({
      allowed: true,
      sendResult: { sentTokens: [], invalidTokens: ['t1'] },
    });
    await expect(service.notifyJournalReminder('u1', reminder)).resolves.toBe(
      true,
    );
    expect(disableTokens).toHaveBeenCalledWith(
      ['t1'],
      'DeviceNotRegistered',
      expect.anything(),
    );
  });

  it('never throws into the caller (best-effort)', async () => {
    const { service, send } = setup({ allowed: true });
    send.mockRejectedValueOnce(new Error('expo down'));
    await expect(service.notifyJournalReminder('u1', reminder)).resolves.toBe(
      true,
    );
  });

  it('reports successful journal reminder recording', async () => {
    const { service } = setup({ allowed: true });
    await expect(service.notifyJournalReminder('u1', reminder)).resolves.toBe(
      true,
    );
  });

  it('preserves successful delivery when marking tokens used fails', async () => {
    const { service, markUsed, disableTokens } = setup({ allowed: true });
    markUsed.mockRejectedValueOnce(new Error('database unavailable'));

    await expect(service.notifyJournalReminder('u1', reminder)).resolves.toBe(
      true,
    );
    expect(disableTokens).toHaveBeenCalledWith(
      [],
      'DeviceNotRegistered',
      expect.anything(),
    );
  });

  it('preserves successful delivery when disabling invalid tokens fails', async () => {
    const { service, disableTokens } = setup({
      allowed: true,
      sendResult: { sentTokens: ['t1'], invalidTokens: ['t2'] },
    });
    disableTokens.mockRejectedValueOnce(new Error('database unavailable'));

    await expect(service.notifyJournalReminder('u1', reminder)).resolves.toBe(
      true,
    );
  });

  it('respects the preference toggle for the weekly behavioral push', async () => {
    const { service, send } = setup({ allowed: false });
    await service.notifyBehavioralReport('u1', {
      reportId: 'r1',
      sweepAt: WHEN,
      topPriority: 'overtrading',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('sends the pattern-specific weekly behavioral push when allowed', async () => {
    const { service, send } = setup({ allowed: true });
    await service.notifyBehavioralReport('u1', {
      reportId: 'r1',
      sweepAt: WHEN,
      topPriority: 'early_exit',
    });
    expect(send).toHaveBeenCalledTimes(1);
    const [, message] = send.mock.calls[0];
    expect(message.data.category).toBe('behavioralReports');
    expect(message.data.reportId).toBe('r1');
    // English label for early_exit appears in the body.
    expect(message.body).toContain('exiting winners early');
  });
});

describe('NotificationsService preloaded recipient', () => {
  const recipient = {
    db: {} as PrismaClient,
    preference: {} as notificationPreference,
    language: 'en',
    timezone: 'UTC',
  };

  it('skips the user and preference lookups', async () => {
    const { service, record, findUser, getOrCreate, getEnabledTokens, send } =
      setup({
        allowed: true,
      });

    await expect(
      service.notifyJournalReminder('u1', reminder, recipient),
    ).resolves.toBe(true);

    expect(findUser).not.toHaveBeenCalled();
    expect(getEnabledTokens).toHaveBeenCalledWith('u1', recipient.db);
    expect(record).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({
        eventKey: reminder.localDate,
        reminderClaim: { localDate: reminder.localDate, claimedAt: WHEN },
      }),
      recipient.db,
    );
    expect(getOrCreate).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('retries the token lookup after a transient Accelerate error', async () => {
    const { service, getEnabledTokens, send } = setup({ allowed: true });
    getEnabledTokens.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Error 1102', {
        code: 'P6000',
        clientVersion: 'test',
        meta: { status: 503, error_code: 1102 },
      }),
    );

    await expect(
      service.notifyJournalReminder('u1', reminder, recipient),
    ).resolves.toBe(true);

    expect(getEnabledTokens).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('durable notification producer semantics', () => {
  it('completes a duplicate or tokenless reminder without sending a push', async () => {
    const duplicate = setup({ allowed: true });
    duplicate.record.mockResolvedValue({
      created: false,
      status: 'duplicate',
      notificationId: pushId,
    });
    expect(await duplicate.service.notifyJournalReminder('u1', reminder)).toBe(
      true,
    );
    expect(duplicate.send).not.toHaveBeenCalled();
    const tokenless = setup({ allowed: true, tokens: [] });
    expect(await tokenless.service.notifyJournalReminder('u1', reminder)).toBe(
      true,
    );
    expect(tokenless.send).not.toHaveBeenCalled();
  });

  it('never claims completion or pushes when record fails or category is disabled', async () => {
    const { service, record, send } = setup({ allowed: true });
    record.mockRejectedValueOnce(new Error('DB failed'));
    expect(await service.notifyJournalReminder('u1', reminder)).toBe(false);
    record.mockResolvedValueOnce({
      created: false,
      status: 'category_disabled',
    });
    expect(await service.notifyJournalReminder('u1', reminder)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('an ambiguous commit retries by identity and must not send twice', async () => {
    const { service, record, send } = setup({ allowed: true });
    record
      .mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('test lost response', {
          code: 'P6000',
          clientVersion: 'test',
          meta: { status: 503 },
        }),
      )
      .mockResolvedValueOnce({
        created: false,
        status: 'duplicate',
        notificationId: pushId,
      });
    expect(await service.notifyJournalReminder('u1', reminder)).toBe(true);
    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[0][1]).toEqual(record.mock.calls[1][1]);
    expect(send).not.toHaveBeenCalled();
  });

  it('retains the complete formatted coaching and budget-caps only legacy push text', async () => {
    const { service, record, send, findUser } = setup({ allowed: true });
    findUser.mockResolvedValue({ language: 'hi', timezone: 'UTC' });
    const coaching = '**कोचिंग**\n' + 'सुझाव और अनुशासन '.repeat(1000);
    const result = await service.notifyCoachingReady('u1', {
      tradeId: 'trade',
      governanceLogId: 'log',
      symbol: 'EURUSD',
      coaching,
      occurredAt: WHEN,
    });
    expect(result.notificationId).toBe(pushId);
    expect(record.mock.calls[0][1].fullText).toBe(coaching);
    expect(record.mock.calls[0][1].content.data).not.toHaveProperty('coaching');
    const push = send.mock.calls[0][1];
    expect(push.data).toMatchObject({
      notificationId: pushId,
      governanceLogId: 'log',
      tradeId: 'trade',
    });
    expect(serializedPushBytes(push)).toBeLessThanOrEqual(
      PUSH_CONTENT_MAX_BYTES,
    );
    expect(push.data.coaching).toBeTruthy();
  });

  it('uses period window keys, not closure IDs or retry time', async () => {
    const { service, record } = setup({ allowed: false });
    await service.notifyDrawdownBreach('u1', 'daily', WHEN, '2026-06-23');
    await service.notifyDrawdownBreach('u1', 'weekly', WHEN, '2026-06-23');
    await service.notifyDrawdownBreach(
      'u1',
      'weekly',
      new Date('2026-06-25T23:00Z'),
      '2026-06-25',
    );
    await service.notifyDrawdownBreach('u1', 'monthly', WHEN, '2026-06-23');
    expect(record.mock.calls.map((c) => c[1].eventKey)).toEqual([
      'daily:2026-06-23',
      'weekly:2026-06-22',
      'weekly:2026-06-22',
      'monthly:2026-06',
    ]);
  });

  it('a re-run of the weekly sweep preserves the same identity even when it produces a fresh report row', async () => {
    const { service, record } = setup({ allowed: false });
    await service.notifyBehavioralReport('u1', {
      reportId: 'r1',
      sweepAt: WHEN,
    });
    await service.notifyBehavioralReport('u1', {
      reportId: 'r2',
      sweepAt: new Date('2026-06-24T00:00Z'),
    });
    expect(record.mock.calls.map((c) => c[1].eventKey)).toEqual([
      'week:2026-06-21',
      'week:2026-06-21',
    ]);
  });

  it('acknowledges the durable reminder before any token lookup or push, including a duplicate', async () => {
    const { service, record, getEnabledTokens, send } = setup({
      allowed: true,
    });
    const onRecorded = jest.fn().mockResolvedValue(undefined);
    expect(
      await service.notifyJournalReminder('u1', { ...reminder, onRecorded }),
    ).toBe(true);
    expect(record.mock.invocationCallOrder[0]).toBeLessThan(
      onRecorded.mock.invocationCallOrder[0],
    );
    expect(onRecorded.mock.invocationCallOrder[0]).toBeLessThan(
      getEnabledTokens.mock.invocationCallOrder[0],
    );
    expect(onRecorded.mock.invocationCallOrder[0]).toBeLessThan(
      send.mock.invocationCallOrder[0],
    );
    record.mockResolvedValueOnce({
      created: false,
      status: 'duplicate',
      notificationId: pushId,
    });
    expect(
      await service.notifyJournalReminder('u1', { ...reminder, onRecorded }),
    ).toBe(true);
    expect(onRecorded).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('releases coaching readiness with its ID before token lookup and Expo, exactly once', async () => {
    const { service, record, getEnabledTokens, send } = setup({
      allowed: true,
    });
    const onOutcome = jest.fn();
    await service.notifyCoachingReady('u1', {
      tradeId: 'trade',
      governanceLogId: 'log',
      coaching: 'A coaching message',
      occurredAt: WHEN,
      onOutcome,
    });
    expect(onOutcome).toHaveBeenCalledTimes(1);
    expect(onOutcome).toHaveBeenCalledWith({
      recorded: true,
      notificationId: pushId,
    });
    expect(record.mock.invocationCallOrder[0]).toBeLessThan(
      onOutcome.mock.invocationCallOrder[0],
    );
    expect(onOutcome.mock.invocationCallOrder[0]).toBeLessThan(
      getEnabledTokens.mock.invocationCallOrder[0],
    );
    expect(onOutcome.mock.invocationCallOrder[0]).toBeLessThan(
      send.mock.invocationCallOrder[0],
    );
  });

  it('retains the legacy coaching update on safe fallback and labels a muted category', async () => {
    const { service, record, send } = setup({ allowed: true });
    const onOutcome = jest.fn();
    const params = {
      tradeId: 'trade',
      governanceLogId: 'log',
      coaching: 'Saved coaching',
      occurredAt: WHEN,
      onOutcome,
    };
    record.mockRejectedValueOnce(new Error('DB failed'));
    await service.notifyCoachingReady('u1', params);
    expect(onOutcome).toHaveBeenLastCalledWith({ recorded: false });
    record.mockResolvedValueOnce({
      created: false,
      status: 'category_disabled',
    });
    await service.notifyCoachingReady('u1', params);
    expect(onOutcome).toHaveBeenLastCalledWith({
      recorded: false,
      categoryDisabled: true,
    });
    expect(onOutcome).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
  });
});
