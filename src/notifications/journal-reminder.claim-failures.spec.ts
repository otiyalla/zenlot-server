/**
 * Claim / complete / release under Accelerate failures (Sentry NODE-NESTJS-2R,
 * NODE-NESTJS-33). The preference row lives in memory and every `where` the
 * service sends is evaluated against it, so a write that was applied before
 * its response was lost behaves as it would in Postgres.
 */
import { Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '../../prisma/generated/prisma/client';
import { JournalReminderService } from './journal-reminder.service';
import { NotificationsService } from './notifications.service';

type Row = {
  userId: string;
  pushEnabled: boolean;
  journalReminders: boolean;
  journalRemindersEnabledAt: Date;
  reminderHour: number;
  quietHoursStart: number | null;
  quietHoursEnd: number | null;
  lastReminderLocalDate: string | null;
  reminderClaimLocalDate: string | null;
  reminderClaimedAt: Date | null;
  user: { timezone: string | null; language: string | null };
};
type Where = Record<string, unknown>;
type WriteKind = 'claim' | 'complete' | 'release';
/** `lost`: applied, then the response failed. `failed`: never reached the database. */
type Fault = 'lost' | 'failed';

const accelerate1102 = () =>
  new Prisma.PrismaClientKnownRequestError('Error 1102', {
    code: 'P6000',
    clientVersion: 'test',
    meta: { status: 503, error_code: 1102 },
  });

function matchesValue(value: unknown, cond: unknown): boolean {
  if (cond === null) return value === null;
  if (cond instanceof Date) {
    return value instanceof Date && value.getTime() === cond.getTime();
  }
  if (typeof cond === 'object') {
    const op = cond as { lt?: string | Date; not?: unknown };
    if ('lt' in op) {
      return value !== null && (value as string | Date) < op.lt!;
    }
    if ('not' in op) return !matchesValue(value, op.not);
    throw new Error(`Unsupported condition ${JSON.stringify(cond)}`);
  }
  return value === cond;
}

function matches(row: Record<string, unknown>, where: Where): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'AND') return (cond as Where[]).every((c) => matches(row, c));
    if (key === 'OR') return (cond as Where[]).some((c) => matches(row, c));
    if (key === 'user') {
      return matches(row.user as Record<string, unknown>, cond as Where);
    }
    return matchesValue(row[key], cond);
  });
}

function writeKind(data: Partial<Row>): WriteKind | 'cleanup' {
  if (data.lastReminderLocalDate !== undefined) return 'complete';
  if (data.reminderClaimedAt instanceof Date) return 'claim';
  if (data.reminderClaimLocalDate) return 'release';
  return 'cleanup';
}

/** Faults of the running test; each must be used, or the test proves nothing. */
let pendingFaults: Partial<Record<WriteKind, Fault[]>> = {};

function setup() {
  const row: Row = {
    userId: 'user-1',
    pushEnabled: true,
    journalReminders: true,
    journalRemindersEnabledAt: new Date('2026-06-23T00:00:00.000Z'),
    reminderHour: 20,
    quietHoursStart: null,
    quietHoursEnd: null,
    lastReminderLocalDate: null,
    reminderClaimLocalDate: null,
    reminderClaimedAt: null,
    user: { timezone: 'UTC', language: 'en' },
  };
  const faults: Partial<Record<WriteKind, Fault[]>> = {};
  pendingFaults = faults;
  const snapshot = () => ({ ...row, user: { ...row.user } });

  const prisma = {
    notificationPreference: {
      findMany: jest.fn(() => Promise.resolve([snapshot()])),
      findUnique: jest.fn(() => Promise.resolve(snapshot())),
      updateMany: jest.fn(
        ({ where, data }: { where: Where; data: Partial<Row> }) => {
          const kind = writeKind(data);
          const fault = kind === 'cleanup' ? undefined : faults[kind]?.shift();
          if (fault === 'failed') return Promise.reject(accelerate1102());

          const count = matches(
            row as unknown as Record<string, unknown>,
            where,
          )
            ? 1
            : 0;
          if (count) Object.assign(row, data);
          if (fault === 'lost') return Promise.reject(accelerate1102());
          return Promise.resolve({ count });
        },
      ),
    },
  };
  const notifications = { notifyJournalReminder: jest.fn() };
  const service = new JournalReminderService(
    prisma as unknown as PrismaClient,
    notifications as unknown as NotificationsService,
  );

  /** One hourly sweep at `iso`, letting the retry backoff timers run. */
  async function sweep(iso: string): Promise<void> {
    const at = new Date(iso);
    jest.setSystemTime(at);
    const done = service.sendDueReminders(at);
    await jest.runAllTimersAsync();
    await done;
  }

  return { row, faults, notifications, sweep };
}

describe('JournalReminderService claim/release under transient failures', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    expect(Object.values(pendingFaults).flat()).toEqual([]);
  });

  it('sends once when the claim was applied but its response was lost', async () => {
    const { row, faults, notifications, sweep } = setup();
    notifications.notifyJournalReminder.mockResolvedValue(true);
    faults.claim = ['lost'];

    // The retried claim finds the row already leased and skips it, so nothing
    // is sent while the lease belongs to a request that never returned.
    await sweep('2026-06-23T20:15:00.000Z');
    expect(notifications.notifyJournalReminder).not.toHaveBeenCalled();
    expect(row.reminderClaimLocalDate).toBe('2026-06-23');

    // The orphaned lease expires before the next hourly sweep, which sends it.
    await sweep('2026-06-23T21:15:00.000Z');
    await sweep('2026-06-23T22:15:00.000Z');

    expect(notifications.notifyJournalReminder).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({
      lastReminderLocalDate: '2026-06-23',
      reminderClaimLocalDate: null,
      reminderClaimedAt: null,
    });
  });

  it('leaves the row untouched and sends next hour when every claim attempt fails', async () => {
    const { row, faults, notifications, sweep } = setup();
    notifications.notifyJournalReminder.mockResolvedValue(true);
    faults.claim = ['failed', 'failed', 'failed', 'failed'];

    await sweep('2026-06-23T20:15:00.000Z');
    expect(notifications.notifyJournalReminder).not.toHaveBeenCalled();
    expect(row.reminderClaimedAt).toBeNull();

    await sweep('2026-06-23T21:15:00.000Z');
    expect(notifications.notifyJournalReminder).toHaveBeenCalledTimes(1);
    expect(row.lastReminderLocalDate).toBe('2026-06-23');
  });

  it.each<[string, Fault[]]>([
    ['was applied but its response was lost', ['lost']],
    ['failed twice before succeeding', ['failed', 'failed']],
  ])('does not resend when completion %s', async (_label, completionFaults) => {
    const { row, faults, notifications, sweep } = setup();
    notifications.notifyJournalReminder.mockResolvedValue(true);
    faults.complete = completionFaults;

    await sweep('2026-06-23T20:15:00.000Z');
    await sweep('2026-06-23T21:15:00.000Z');

    expect(notifications.notifyJournalReminder).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({
      lastReminderLocalDate: '2026-06-23',
      reminderClaimLocalDate: null,
      reminderClaimedAt: null,
    });
  });

  it.each<[string, Fault[]]>([
    ['was applied but its response was lost', ['lost']],
    ['failed on every attempt', ['failed', 'failed', 'failed', 'failed']],
  ])(
    'retries an undelivered reminder next hour when its release %s',
    async (_label, releaseFaults) => {
      const { row, faults, notifications, sweep } = setup();
      notifications.notifyJournalReminder
        .mockResolvedValueOnce(false)
        .mockResolvedValue(true);
      faults.release = releaseFaults;

      await sweep('2026-06-23T20:15:00.000Z');
      await sweep('2026-06-23T21:15:00.000Z');
      await sweep('2026-06-23T22:15:00.000Z');

      expect(notifications.notifyJournalReminder).toHaveBeenCalledTimes(2);
      expect(row).toMatchObject({
        lastReminderLocalDate: '2026-06-23',
        reminderClaimLocalDate: null,
        reminderClaimedAt: null,
      });
    },
  );

  // The one window left: the push was accepted, then all four completion
  // attempts failed. The lease expires and the next sweep sends again. This is
  // the deliberate at-least-once choice from #29 (a lost reminder is worse
  // than a rare duplicate); the retries only make the window much smaller.
  it('resends only when completion fails on every attempt (at-least-once)', async () => {
    const { row, faults, notifications, sweep } = setup();
    notifications.notifyJournalReminder.mockResolvedValue(true);
    faults.complete = ['failed', 'failed', 'failed', 'failed'];

    await sweep('2026-06-23T20:15:00.000Z');
    expect(row.reminderClaimedAt).not.toBeNull();

    await sweep('2026-06-23T21:15:00.000Z');
    await sweep('2026-06-23T22:15:00.000Z');

    expect(notifications.notifyJournalReminder).toHaveBeenCalledTimes(2);
    expect(row).toMatchObject({
      lastReminderLocalDate: '2026-06-23',
      reminderClaimLocalDate: null,
      reminderClaimedAt: null,
    });
  });
});
