import { Inject, Injectable, Logger } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import {
  notificationPreference,
  PrismaClient,
} from '../../prisma/generated/prisma/client';
import { BACKGROUND_PRISMA } from '../prisma/background-prisma';
import { withTransientRetry } from '../prisma/retry-transient';
import { NotificationsService } from './notifications.service';
import {
  isJournalReminderClaimActive,
  journalReminderClaimLeaseCutoff,
} from './journal-reminder-lease';

/**
 * Users processed at once; each chunk finishes before the next one starts. Kept
 * at 1 to limit load on Accelerate; raise it only if the sweep gets too slow.
 */
export const JOURNAL_REMINDER_CONCURRENCY = 1;

type ReminderCandidate = notificationPreference & {
  user: { timezone: string | null; language: string | null } | null;
};

/**
 * Sends the daily journaling / discipline nudge. Intended to run hourly; for
 * each opted-in user it becomes due once per local day at the user's configured
 * local `reminderHour`, using their IANA timezone. DST-safe (no stored offsets)
 * and idempotent across retries via `lastReminderLocalDate` — the same pattern
 * the drawdown circuit-breaker reset uses.
 */
@Injectable()
export class JournalReminderService {
  private readonly logger = new Logger(JournalReminderService.name);

  constructor(
    @Inject(BACKGROUND_PRISMA) private readonly prisma: PrismaClient,
    private readonly notifications: NotificationsService,
  ) {}

  async sendDueReminders(now: Date = new Date()): Promise<void> {
    const prefs = await withTransientRetry(() =>
      this.prisma.notificationPreference.findMany({
        where: { journalReminders: true },
        include: { user: { select: { timezone: true, language: true } } },
      }),
    );

    for (let i = 0; i < prefs.length; i += JOURNAL_REMINDER_CONCURRENCY) {
      await Promise.all(
        prefs
          .slice(i, i + JOURNAL_REMINDER_CONCURRENCY)
          .map((pref) => this.sendDueReminder(pref, now)),
      );
    }
  }

  /** Never rejects, so one user's failure cannot abort the sweep. */
  private async sendDueReminder(
    pref: ReminderCandidate,
    now: Date,
  ): Promise<void> {
    try {
      const timezone = pref.user?.timezone ?? 'UTC';
      const { date, hour } = localDateHour(now, timezone);
      const scheduledDueDate = latestReminderDueDate(
        date,
        hour,
        pref.reminderHour,
      );
      const persistedDueDate =
        pref.reminderClaimLocalDate &&
        (pref.reminderClaimedAt !== null ||
          pref.reminderClaimLocalDate !== pref.lastReminderLocalDate)
          ? pref.reminderClaimLocalDate
          : null;
      let dueDate = persistedDueDate ?? scheduledDueDate;

      const persistedClaimInvalidForCurrentBasis =
        persistedDueDate !== null &&
        (persistedDueDate !== scheduledDueDate ||
          preferenceWasEnabledAfterDueDate(
            pref.journalRemindersEnabledAt,
            pref.user?.timezone,
            persistedDueDate,
            pref.reminderHour,
          ));

      // A claim from a previous hour/timezone basis remains valid while its
      // worker owns the lease. Once released or expired, remove it instead of
      // letting the old local date (including a same-date, different-hour
      // claim) pin every future schedule.
      if (persistedDueDate && persistedClaimInvalidForCurrentBasis) {
        const cleanupAt = new Date();
        if (
          isJournalReminderClaimActive(
            persistedDueDate,
            pref.reminderClaimedAt,
            cleanupAt,
          )
        ) {
          return;
        }

        const cleanup = await withTransientRetry(() =>
          this.prisma.notificationPreference.updateMany({
            where: {
              userId: pref.userId,
              reminderClaimLocalDate: persistedDueDate,
              reminderClaimedAt: pref.reminderClaimedAt,
              OR: [
                { reminderClaimedAt: null },
                {
                  reminderClaimedAt: {
                    lt: journalReminderClaimLeaseCutoff(cleanupAt),
                  },
                },
              ],
            },
            data: {
              reminderClaimLocalDate: null,
              reminderClaimedAt: null,
            },
          }),
        );
        if (cleanup.count === 0) return;
        dueDate = scheduledDueDate;
      }

      // Do not backfill a reminder from before the latest opt-in. Existing
      // rows are migrated with createdAt as this boundary, preserving the
      // historical behavior until the category is explicitly re-enabled.
      if (
        preferenceWasEnabledAfterDueDate(
          pref.journalRemindersEnabledAt,
          pref.user?.timezone,
          dueDate,
          pref.reminderHour,
        )
      ) {
        return;
      }
      // ISO local dates sort chronologically. A later record also satisfies
      // an older due date that can appear after reminderHour is moved later.
      if (pref.lastReminderLocalDate && pref.lastReminderLocalDate >= dueDate) {
        return;
      }

      // Lease the due date before crossing the recording boundary. The
      // date remains persisted after retryable failures, so a local-midnight
      // rollover cannot turn an outstanding reminder into today's schedule.
      const claimedAt = new Date();
      const leaseExpiresBefore = journalReminderClaimLeaseCutoff(claimedAt);
      const claim = await withTransientRetry(() =>
        this.prisma.notificationPreference.updateMany({
          where: {
            userId: pref.userId,
            journalReminders: true,
            journalRemindersEnabledAt: pref.journalRemindersEnabledAt,
            reminderHour: pref.reminderHour,
            user: { timezone },
            AND: [
              {
                OR: [
                  { lastReminderLocalDate: null },
                  { lastReminderLocalDate: { lt: dueDate } },
                ],
              },
              {
                OR: [
                  { reminderClaimLocalDate: null },
                  {
                    reminderClaimLocalDate: dueDate,
                    OR: [
                      { reminderClaimedAt: null },
                      { reminderClaimedAt: { lt: leaseExpiresBefore } },
                    ],
                  },
                ],
              },
            ],
          },
          data: {
            reminderClaimLocalDate: dueDate,
            reminderClaimedAt: claimedAt,
          },
        }),
      );
      if (claim.count === 0) return;

      let recorded: boolean;
      let completed = false;
      const complete = async () => {
        await this.completeOwnedClaim(
          pref.userId,
          dueDate,
          claimedAt,
          timezone,
          new Date(),
        );
        completed = true;
      };
      try {
        recorded = await this.notifications.notifyJournalReminder(
          pref.userId,
          {
            localDate: dueDate,
            occurredAt: scheduledReminderOccurrence(
              dueDate,
              pref.reminderHour,
              timezone,
            ),
            claimedAt,
            onRecorded: complete,
          },
          {
            db: this.prisma,
            preference: pref,
            language: pref.user?.language,
            timezone: pref.user?.timezone,
          },
        );
      } catch (error) {
        await this.clearOwnedClaimAfterBasisChange(
          pref.userId,
          claimedAt,
          pref.reminderHour,
          timezone,
        );
        throw error;
      }
      // Complete or release only the lease owned by this attempt, so a slow
      // worker cannot overwrite a replacement lease after its own expires.
      if (recorded) {
        // Production dispatch completes immediately after record commit, not
        // after Expo. If that source acknowledgement failed, retry it now;
        // duplicate detection protects a later sweep from sending again.
        if (!completed) await complete();
      } else {
        const release = await withTransientRetry(() =>
          this.prisma.notificationPreference.updateMany({
            where: {
              userId: pref.userId,
              reminderClaimLocalDate: dueDate,
              reminderClaimedAt: claimedAt,
              reminderHour: pref.reminderHour,
              user: { timezone },
            },
            data: {
              reminderClaimLocalDate: dueDate,
              reminderClaimedAt: null,
            },
          }),
        );

        if (release.count === 0) {
          await withTransientRetry(() =>
            this.prisma.notificationPreference.updateMany({
              where: {
                userId: pref.userId,
                reminderClaimedAt: claimedAt,
              },
              data: {
                reminderClaimLocalDate: null,
                reminderClaimedAt: null,
              },
            }),
          );
        }
      }
    } catch (error) {
      this.logger.warn(
        `Failed to send journal reminder for user ${pref.userId}: ${String(error)}`,
      );
      Sentry.captureException(error, {
        extra: {
          userId: pref.userId,
          context: 'JournalReminderService.sendDueReminders',
        },
      });
    }
  }

  private async clearOwnedClaimAfterBasisChange(
    userId: string,
    claimedAt: Date,
    reminderHour: number,
    timezone: string,
  ): Promise<void> {
    await withTransientRetry(() =>
      this.prisma.notificationPreference.updateMany({
        where: {
          userId,
          reminderClaimedAt: claimedAt,
          OR: [
            { reminderHour: { not: reminderHour } },
            { user: { timezone: { not: timezone } } },
          ],
        },
        data: {
          reminderClaimLocalDate: null,
          reminderClaimedAt: null,
        },
      }),
    );
  }

  private async completeOwnedClaim(
    userId: string,
    claimedDueDate: string,
    claimedAt: Date,
    claimedTimezone: string,
    completedAt: Date,
  ): Promise<void> {
    const completion = await withTransientRetry(() =>
      this.prisma.notificationPreference.updateMany({
        where: {
          userId,
          reminderClaimLocalDate: claimedDueDate,
          reminderClaimedAt: claimedAt,
          user: { timezone: claimedTimezone },
          OR: [
            { lastReminderLocalDate: null },
            { lastReminderLocalDate: { lt: claimedDueDate } },
          ],
        },
        data: {
          lastReminderLocalDate: claimedDueDate,
          reminderClaimLocalDate: null,
          reminderClaimedAt: null,
        },
      }),
    );
    if (completion.count === 1) return;

    // The user's timezone can change while the recording is in flight.
    // Re-read that scheduling basis and count the recorded notification
    // against the local date at completion. The timezone predicate is a CAS:
    // if it changes again before the write, retry with the latest basis.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const state = await withTransientRetry(() =>
        this.prisma.notificationPreference.findUnique({
          where: { userId },
          select: {
            reminderClaimLocalDate: true,
            reminderClaimedAt: true,
            lastReminderLocalDate: true,
            user: { select: { timezone: true } },
          },
        }),
      );
      if (
        !state ||
        !state.reminderClaimLocalDate ||
        state.reminderClaimedAt?.getTime() !== claimedAt.getTime()
      ) {
        return;
      }

      const ownedClaimDate = state.reminderClaimLocalDate;
      const currentTimezone = state.user?.timezone ?? 'UTC';
      const completionDueDate =
        currentTimezone === claimedTimezone
          ? claimedDueDate
          : localDateHour(completedAt, currentTimezone).date;

      if (
        state.lastReminderLocalDate &&
        state.lastReminderLocalDate >= completionDueDate
      ) {
        const release = await withTransientRetry(() =>
          this.prisma.notificationPreference.updateMany({
            where: {
              userId,
              reminderClaimLocalDate: ownedClaimDate,
              reminderClaimedAt: claimedAt,
              lastReminderLocalDate: state.lastReminderLocalDate,
              user: { timezone: currentTimezone },
            },
            data: {
              reminderClaimLocalDate: null,
              reminderClaimedAt: null,
            },
          }),
        );
        if (release.count === 1) return;
        continue;
      }

      const rebasedCompletion = await withTransientRetry(() =>
        this.prisma.notificationPreference.updateMany({
          where: {
            userId,
            reminderClaimLocalDate: ownedClaimDate,
            reminderClaimedAt: claimedAt,
            lastReminderLocalDate: state.lastReminderLocalDate,
            user: { timezone: currentTimezone },
          },
          data: {
            lastReminderLocalDate: completionDueDate,
            reminderClaimLocalDate: null,
            reminderClaimedAt: null,
          },
        }),
      );
      if (rebasedCompletion.count === 1) return;
    }
  }
}

/**
 * Resolves an instant into the user's local date and time using their IANA
 * timezone (UTC fallback for missing/invalid names, so one bad value can't
 * break the whole loop).
 */
export function localDateHour(
  now: Date,
  timezone: string | null | undefined,
): {
  date: string;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
} {
  const tz = timezone || 'UTC';
  const fmt = (zone: string): Intl.DateTimeFormatPart[] =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      fractionalSecondDigits: 3,
      hour12: false,
    }).formatToParts(now);

  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = fmt(tz);
  } catch {
    parts = fmt('UTC');
  }
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '';
  const date = `${get('year')}-${get('month')}-${get('day')}`;
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  const second = Number(get('second'));
  const millisecond = Number(get('fractionalSecond'));
  return { date, hour, minute, second, millisecond };
}

function latestReminderDueDate(
  localDate: string,
  localHour: number,
  reminderHour: number,
): string {
  if (localHour >= reminderHour) return localDate;

  const previousDate = new Date(`${localDate}T00:00:00.000Z`);
  previousDate.setUTCDate(previousDate.getUTCDate() - 1);
  return previousDate.toISOString().slice(0, 10);
}

function preferenceWasEnabledAfterDueDate(
  enabledAt: Date,
  timezone: string | null | undefined,
  dueDate: string,
  reminderHour: number,
): boolean {
  const enabled = localDateHour(enabledAt, timezone);
  if (enabled.date !== dueDate) return enabled.date > dueDate;
  const enabledTime =
    enabled.hour * 60 * 60 * 1000 +
    enabled.minute * 60 * 1000 +
    enabled.second * 1000 +
    enabled.millisecond;
  return enabledTime > reminderHour * 60 * 60 * 1000;
}

/** The first real instant for the scheduled local hour; if DST skips that
 * hour, use the corresponding time after the gap. The date, not UTC offset or
 * retry time, is the dedupe key. */
export function scheduledReminderOccurrence(
  dueDate: string,
  reminderHour: number,
  timezone: string,
): Date {
  const nominal = Date.parse(
    `${dueDate}T${String(reminderHour).padStart(2, '0')}:00:00.000Z`,
  );
  const DAY = 24 * 60 * 60 * 1000;
  const wallMillis = (epoch: number): number => {
    const local = localDateHour(new Date(epoch), timezone);
    return (
      Date.parse(`${local.date}T00:00:00.000Z`) +
      local.hour * 3600000 +
      local.minute * 60000 +
      local.second * 1000 +
      local.millisecond
    );
  };
  const candidates = [
    ...new Set(
      [nominal - DAY, nominal, nominal + DAY].map(
        (epoch) => nominal - (wallMillis(epoch) - epoch),
      ),
    ),
  ].sort((a, b) => a - b);
  const exact = candidates.find((epoch) => wallMillis(epoch) === nominal);
  if (exact !== undefined) return new Date(exact);
  // In a spring-forward gap the later local wall-clock candidate is the first
  // possible due hour at/after the configured hour; fall-back chooses earlier.
  const later = candidates
    .filter((epoch) => wallMillis(epoch) > nominal)
    .sort((a, b) => wallMillis(a) - wallMillis(b));
  return new Date(later[0] ?? nominal);
}
