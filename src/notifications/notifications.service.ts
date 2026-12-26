import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { ExpoPushMessage } from 'expo-server-sdk';
import {
  notificationPreference,
  PrismaClient,
} from '../../prisma/generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { BACKGROUND_PRISMA } from '../prisma/background-prisma';
import { withTransientRetry } from '../prisma/retry-transient';
import { ExpoPushService } from './expo-push.service';
import { PushTokenService } from './push-token.service';
import { NotificationPreferenceService } from './notification-preference.service';
import { NotificationInboxService } from './notification-inbox.service';
import {
  drawdownWindowKey,
  weeklyReviewWindowKey,
} from './notification-event-identity';
import {
  NotificationCategory,
  NotificationContent,
} from './notification.types';
import {
  BehavioralPatternKey,
  buildBehavioralReportContent,
  buildCoachingReadyContent,
  buildDrawdownAlertContent,
  buildGovernanceAlertContent,
  buildJournalReminderContent,
  buildTradeClosedContent,
  DrawdownPeriod,
  TradeClosedCopyInput,
  withCoachingWithinBudget,
} from './notification.copy';

/** Channel id the client registers on Android; mirrored here for parity. */
const ANDROID_CHANNEL_ID = 'default';

/** Recipient data a batch caller has already loaded, so dispatch skips it. */
export interface PreloadedRecipient {
  /** Client for the queries dispatch still makes, so a job stays on its own. */
  db: PrismaClient;
  preference: notificationPreference;
  language: string | null | undefined;
  timezone: string | null | undefined;
}

export interface JournalReminderEvent {
  localDate: string;
  occurredAt: Date;
  claimedAt: Date;
  onRecorded?: () => Promise<void>;
}

export type DispatchResult = {
  recorded: boolean;
  notificationId?: string;
  categoryDisabled?: boolean;
};
type EventIdentity = {
  eventKey: string | ((timezone?: string | null) => string);
  occurredAt: Date;
  fullText?: string;
  reminderClaim?: { localDate: string; claimedAt: Date };
  onRecorded?: () => Promise<void>;
  onOutcome?: (outcome: DispatchResult) => void;
};

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly expoPush: ExpoPushService,
    private readonly pushTokens: PushTokenService,
    private readonly preferences: NotificationPreferenceService,
    private readonly inbox: NotificationInboxService,
    @Optional()
    @Inject(BACKGROUND_PRISMA)
    private readonly background?: PrismaClient,
  ) {}

  // ---- Public trigger entry points -------------------------------------------
  // Each is best-effort: it must never throw into the caller (a trigger's main
  // job — closing a trade, generating coaching — must succeed regardless).

  async notifyTradeClosed(
    userId: string,
    input: TradeClosedCopyInput & { tradeId: string; occurredAt: Date },
  ): Promise<void> {
    await this.dispatch(
      userId,
      {
        eventKey: input.tradeId,
        occurredAt: input.occurredAt,
      },
      (locale) =>
        buildTradeClosedContent(input, locale, {
          category: NotificationCategory.TradeClosed,
          tradeId: input.tradeId,
          route: '/(protected)/(tabs)/history',
        }),
    );
  }

  async notifyCoachingReady(
    userId: string,
    params: {
      tradeId: string;
      governanceLogId: string;
      symbol?: string;
      coaching?: string;
      occurredAt: Date;
      onOutcome?: (outcome: DispatchResult) => void;
    },
  ): Promise<DispatchResult> {
    return this.dispatch(
      userId,
      {
        eventKey: params.governanceLogId,
        occurredAt: params.occurredAt,
        fullText: params.coaching,
        onOutcome: params.onOutcome,
      },
      (locale) =>
        buildCoachingReadyContent(params.symbol, params.coaching, locale, {
          category: NotificationCategory.CoachingReady,
          tradeId: params.tradeId,
          governanceLogId: params.governanceLogId,
          route: '/(protected)/(profile)/governance',
        }),
    );
  }

  async notifyDrawdownBreach(
    userId: string,
    period: DrawdownPeriod,
    occurredAt: Date,
    resetLocalDate: string | null,
  ): Promise<void> {
    await this.dispatch(
      userId,
      {
        eventKey: (timezone) =>
          drawdownWindowKey(period, occurredAt, resetLocalDate, timezone),
        occurredAt,
      },
      (locale) =>
        buildDrawdownAlertContent(period, locale, {
          category: NotificationCategory.DrawdownAlert,
          period,
          route: '/(protected)/(profile)/drawdown',
        }),
    );
  }

  async notifyGovernanceViolation(
    userId: string,
    params: {
      tradeId?: string;
      governanceLogId: string;
      symbol?: string;
      occurredAt: Date;
    },
  ): Promise<void> {
    await this.dispatch(
      userId,
      {
        eventKey: params.governanceLogId,
        occurredAt: params.occurredAt,
      },
      (locale) =>
        buildGovernanceAlertContent(params.symbol, locale, {
          category: NotificationCategory.GovernanceAlert,
          ...(params.tradeId ? { tradeId: params.tradeId } : {}),
          governanceLogId: params.governanceLogId,
          route: '/(protected)/(profile)/governance',
        }),
    );
  }

  async notifyJournalReminder(
    userId: string,
    event: JournalReminderEvent,
    recipient?: PreloadedRecipient,
  ): Promise<boolean> {
    const result = await this.dispatch(
      userId,
      {
        eventKey: event.localDate,
        occurredAt: event.occurredAt,
        onRecorded: event.onRecorded,
        reminderClaim: {
          localDate: event.localDate,
          claimedAt: event.claimedAt,
        },
      },
      (locale) =>
        buildJournalReminderContent(locale, {
          category: NotificationCategory.JournalReminder,
          route: '/(protected)/(tabs)/journal',
        }),
      recipient,
    );
    return result.recorded;
  }

  /**
   * Weekly behavioral-review push (spec 13.3). Pattern-specific when a
   * top-priority pattern is known. Best-effort — never throws into the caller.
   */
  async notifyBehavioralReport(
    userId: string,
    params: {
      reportId: string;
      topPriority?: BehavioralPatternKey | null;
      sweepAt: Date;
    },
  ): Promise<void> {
    await this.dispatch(
      userId,
      {
        eventKey: weeklyReviewWindowKey(params.sweepAt),
        occurredAt: new Date(
          weeklyReviewWindowKey(params.sweepAt).slice('week:'.length) +
            'T00:00:00.000Z',
        ),
      },
      (locale) =>
        buildBehavioralReportContent(params.topPriority ?? null, locale, {
          category: NotificationCategory.BehavioralReport,
          reportId: params.reportId,
          route: '/(protected)/(tabs)/journal',
        }),
    );
  }

  // ---- Core dispatch ---------------------------------------------------------

  /**
   * Persist first, independent of phone alerts. The outcome is durable-record
   * acceptance, not Expo delivery. Only a newly committed record may initiate
   * a push; a duplicate (also after an ambiguous commit) completes a reminder
   * but cannot send again. Legacy notification fields remain on the push.
   */
  private async dispatch(
    userId: string,
    event: EventIdentity,
    build: (locale: string) => NotificationContent,
    preloaded?: PreloadedRecipient,
  ): Promise<DispatchResult> {
    let outcome: DispatchResult = { recorded: false };
    let signalled = false;
    // Legacy coaching clients require the saved notification ID if available,
    // but their socket update must not wait for Expo transport. Even if record
    // fails or the category is muted, release the appropriate legacy event.
    const signalOutcome = () => {
      if (signalled) return;
      signalled = true;
      try {
        event.onOutcome?.(outcome);
      } catch {
        this.logger.warn('Notification source live event failed');
      }
    };
    try {
      const db = preloaded?.db ?? this.background ?? this.prisma;
      const user =
        preloaded ??
        (await db.user.findUnique({
          where: { id: userId },
          select: { language: true, timezone: true },
        }));
      if (!user) return outcome;

      // Ensure non-batch recipients have the same supportive preference defaults
      // as before. Scheduled work stays on its preloaded background client.
      if (!preloaded)
        await withTransientRetry(
          () => this.preferences.getOrCreate(userId, db),
          'notificationPreference.getOrCreate',
        );
      const content = build(user.language ?? 'en');
      const destination = { ...content.data };
      // The complete original formatted text lives in fullText; the truncated
      // legacy plain-text coaching belongs only to the push payload.
      delete destination.coaching;
      const eventKey =
        typeof event.eventKey === 'function'
          ? event.eventKey(user.timezone)
          : event.eventKey;
      const record = await withTransientRetry(
        () =>
          this.inbox.record(
            userId,
            {
              eventKey,
              occurredAt: event.occurredAt,
              fullText: event.fullText,
              reminderClaim: event.reminderClaim,
              timezone: user.timezone,
              content: { ...content, data: destination },
            },
            db,
          ),
        'notificationInbox.record',
      );
      if (record.status === 'duplicate') {
        outcome = {
          recorded: true,
          notificationId: record.notificationId ?? undefined,
        };
        await this.completeSourceRecord(event);
        return outcome;
      }
      if (record.status === 'category_disabled') {
        outcome = { recorded: false, categoryDisabled: true };
        return outcome;
      }
      if (!record.created || !record.notificationId) return outcome;
      outcome = { recorded: true, notificationId: record.notificationId };
      signalOutcome();
      // Complete the owning reminder's lease before any push token lookup,
      // Expo network/receipt work or token bookkeeping.
      await this.completeSourceRecord(event);

      const pref =
        record.preference ??
        preloaded?.preference ??
        (await this.preferences.getOrCreate(userId, db));
      if (
        !this.preferences.isAllowed(
          pref,
          content.category,
          content.urgency,
          user.timezone,
        )
      ) {
        return outcome;
      }
      const tokens = await withTransientRetry(() =>
        this.pushTokens.getEnabledTokens(userId, db),
      );
      if (tokens.length === 0) return outcome;

      const pushData = {
        ...destination,
        notificationId: record.notificationId,
        urgency: content.urgency,
        allowHaptic: String(record.allowHaptic),
      };
      const data = content.data.coaching
        ? withCoachingWithinBudget(
            content.title,
            content.body,
            pushData,
            content.data.coaching,
          )
        : pushData;
      const message: Omit<ExpoPushMessage, 'to'> = {
        title: content.title,
        body: content.body,
        data,
        sound: 'default',
        channelId: ANDROID_CHANNEL_ID,
        priority: content.urgency === 'urgent' ? 'high' : 'default',
      };

      const result = await this.expoPush.send(
        tokens.map((t) => t.token),
        message,
      );

      const bookkeepingResults = await Promise.allSettled([
        this.pushTokens.markUsed(result.sentTokens, db),
        this.pushTokens.disableTokens(
          result.invalidTokens,
          'DeviceNotRegistered',
          db,
        ),
      ]);

      for (const bookkeepingResult of bookkeepingResults) {
        if (bookkeepingResult.status === 'rejected') {
          this.logger.error(
            `Failed to reconcile push tokens for user ${userId}`,
          );
          Sentry.captureException(bookkeepingResult.reason, {
            extra: { userId, context: 'NotificationsService.dispatch' },
          });
        }
      }

      return outcome;
    } catch (error) {
      // A Prisma error can embed private notification text in its message.
      this.logger.error(`Failed to dispatch notification to user ${userId}`);
      Sentry.captureMessage('Notification dispatch failed', {
        level: 'error',
        extra: {
          userId,
          context: 'NotificationsService.dispatch',
          errorKind: error instanceof Error ? error.name : 'unknown',
        },
      });
      return outcome;
    } finally {
      signalOutcome();
    }
  }

  private async completeSourceRecord(event: EventIdentity): Promise<void> {
    try {
      await event.onRecorded?.();
    } catch {
      // The durable notification is already committed. Do not turn its source
      // acknowledgement failure into record failure or block best-effort push.
      // The reminder caller can reattempt the owned completion and a later
      // sweep will see the same notification ID without sending again.
      this.logger.warn('Notification source completion failed after recording');
    }
  }
}
