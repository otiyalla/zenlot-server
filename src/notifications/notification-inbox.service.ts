import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  Prisma,
  PrismaClient,
  notificationPreference,
} from '../../prisma/generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationInboxLiveService } from './notification-inbox-live.service';
import { isWithinQuietHours } from './notification-preference.service';
import {
  CATEGORY_PREFERENCE_KEY,
  NotificationCategory,
  NotificationContent,
} from './notification.types';

export const NOTIFICATION_RETENTION_MS = 60 * 24 * 60 * 60 * 1000;
const MAX_VERSION = BigInt('9223372036854775807');

type Snapshot = { version: bigint; now: Date };
type Tx = Prisma.TransactionClient;

const itemSelect = {
  id: true,
  category: true,
  urgency: true,
  title: true,
  body: true,
  destination: true,
  createdAt: true,
  readAt: true,
  createdVersion: true,
} satisfies Prisma.notificationInboxItemSelect;

const detailSelect = {
  ...itemSelect,
  fullText: true,
} satisfies Prisma.notificationInboxItemSelect;
type InboxRow = Prisma.notificationInboxItemGetPayload<{
  select: typeof itemSelect;
}>;

function toItem<T extends InboxRow>(row: T) {
  return {
    ...row,
    createdVersion: row.createdVersion.toString(),
  };
}

function parseVersion(value: string): bigint {
  if (!/^(0|[1-9]\d{0,18})$/.test(value)) {
    throw new BadRequestException('Invalid inbox cursor or version');
  }
  const parsed = BigInt(value);
  if (parsed > MAX_VERSION)
    throw new BadRequestException('Invalid inbox cursor or version');
  return parsed;
}

function liveWhere(
  userId: string,
  now: Date,
): Prisma.notificationInboxItemWhereInput {
  return {
    userId,
    deletedAt: null,
    createdAt: { gt: new Date(now.getTime() - NOTIFICATION_RETENTION_MS) },
  };
}

const redact = (
  now: Date,
): Prisma.notificationInboxItemUpdateManyMutationInput => ({
  deletedAt: now,
  title: null,
  body: null,
  fullText: null,
  destination: Prisma.DbNull,
});

export interface InboxRecordInput {
  /** Stable, non-secret identity of the originating event, scoped to category and user. */
  eventKey: string;
  /** Original occurrence instant, identical on retry; do not replace it with the retry time. */
  occurredAt: Date;
  /** Already localized title, body and destination data. */
  content: NotificationContent;
  fullText?: string;
  timezone?: string | null;
  /** Reminders own a persisted date lease; a stale worker must not create a
   * brand-new record after a category disable/re-enable replaced that lease. */
  reminderClaim?: { localDate: string; claimedAt: Date };
}

@Injectable()
export class NotificationInboxService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly live?: NotificationInboxLiveService,
  ) {}

  // Read snapshots are genuinely read-only (no state row creation or version
  // increment when polling the bell). Repeatable read pins state, items and
  // count to one PostgreSQL MVCC snapshot. For identical mutation versions,
  // snapshotAt breaks ties as retention expiry can change a count over time.
  private async withReadSnapshot<T>(
    userId: string,
    fn: (tx: Tx, snapshot: Snapshot) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        const [snapshot] = await tx.$queryRaw<Snapshot[]>`
        SELECT COALESCE(
          (SELECT "version" FROM "notificationInboxState" WHERE "userId" = ${userId}),
          0::bigint
        ) AS "version", clock_timestamp() AS "now"
      `;
        return fn(tx, snapshot);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  // All writes serialize on a dedicated per-user row. The version of every
  // newly committed item is therefore immutable and higher than any older
  // snapshot; versioned bulk actions cannot touch items created afterwards.
  // Use the database clock, not potentially skewed server clocks.
  private async withWriteSnapshot<T>(
    userId: string,
    fn: (tx: Tx, snapshot: Snapshot) => Promise<T>,
    db: PrismaClient = this.prisma,
  ): Promise<T> {
    return db.$transaction(async (tx) => {
      const [snapshot] = await tx.$queryRaw<Snapshot[]>`
        INSERT INTO "notificationInboxState" ("userId", "version")
        VALUES (${userId}, 1)
        ON CONFLICT ("userId") DO UPDATE
        SET "version" = "notificationInboxState"."version" + 1
        RETURNING "version", clock_timestamp() AS "now"
      `;
      return fn(tx, snapshot);
    });
  }

  private async counts(tx: Tx, userId: string, snapshot: Snapshot) {
    const unreadCount = await tx.notificationInboxItem.count({
      where: { ...liveWhere(userId, snapshot.now), readAt: null },
    });
    return {
      unreadCount,
      version: snapshot.version.toString(),
      snapshotAt: snapshot.now.toISOString(),
    };
  }

  async unreadCount(userId: string) {
    return this.withReadSnapshot(userId, (tx, snapshot) =>
      this.counts(tx, userId, snapshot),
    );
  }

  async list(userId: string, limit = 30, before?: string) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new BadRequestException('Invalid inbox page size');
    }
    const cursor = before === undefined ? undefined : parseVersion(before);
    return this.withReadSnapshot(userId, async (tx, snapshot) => {
      const rows = await tx.notificationInboxItem.findMany({
        where: {
          ...liveWhere(userId, snapshot.now),
          ...(cursor !== undefined ? { createdVersion: { lt: cursor } } : {}),
        },
        select: itemSelect,
        orderBy: { createdVersion: 'desc' },
        take: limit + 1,
      });
      const page = rows.slice(0, limit);
      return {
        items: page.map(toItem),
        nextCursor:
          rows.length > limit
            ? page[page.length - 1].createdVersion.toString()
            : null,
        ...(await this.counts(tx, userId, snapshot)),
      };
    });
  }

  private async findItem(
    tx: Tx,
    userId: string,
    id: string,
    snapshot: Snapshot,
  ) {
    const item = await tx.notificationInboxItem.findFirst({
      where: { ...liveWhere(userId, snapshot.now), id },
      select: detailSelect,
    });
    if (!item) throw new NotFoundException('Notification not found');
    return {
      ...toItem(item),
      destinationAvailable: await this.destinationAvailable(tx, userId, item),
    };
  }

  /** Message text remains available after its related entity is deleted.
   * Validate exact owned destinations only when fetching a detail, not on
   * every paginated list or unread-count request. */
  private async destinationAvailable(
    tx: Tx,
    userId: string,
    item: InboxRow,
  ): Promise<boolean> {
    const destination = item.destination;
    if (
      !destination ||
      typeof destination !== 'object' ||
      Array.isArray(destination)
    )
      return false;
    const tradeId =
      typeof destination.tradeId === 'string' && destination.tradeId
        ? destination.tradeId
        : null;
    const governanceLogId =
      typeof destination.governanceLogId === 'string' &&
      destination.governanceLogId
        ? destination.governanceLogId
        : null;
    const reportId =
      typeof destination.reportId === 'string' && destination.reportId
        ? destination.reportId
        : null;
    switch (item.category) {
      case String(NotificationCategory.TradeClosed):
        return (
          !!tradeId &&
          !!(await tx.trade.findFirst({
            where: { id: tradeId, userId },
            select: { id: true },
          }))
        );
      case String(NotificationCategory.CoachingReady):
      case String(NotificationCategory.GovernanceAlert):
        if (
          !governanceLogId ||
          !(await tx.governanceLog.findFirst({
            where: { id: governanceLogId, userId },
            select: { id: true },
          }))
        )
          return false;
        return (
          !tradeId ||
          !!(await tx.trade.findFirst({
            where: { id: tradeId, userId },
            select: { id: true },
          }))
        );
      case String(NotificationCategory.BehavioralReport):
        return (
          !!reportId &&
          !!(await tx.behavioralReport.findFirst({
            where: { id: reportId, userId },
            select: { id: true },
          }))
        );
      case String(NotificationCategory.DrawdownAlert):
      case String(NotificationCategory.JournalReminder):
        return true; // destination is the general screen, not an entity ID.
      default:
        return false;
    }
  }

  async get(userId: string, id: string) {
    return this.withReadSnapshot(userId, async (tx, snapshot) => ({
      item: await this.findItem(tx, userId, id, snapshot),
      ...(await this.counts(tx, userId, snapshot)),
    }));
  }

  async markRead(userId: string, id: string) {
    const result = await this.withWriteSnapshot(
      userId,
      async (tx, snapshot) => {
        await tx.notificationInboxItem.updateMany({
          where: { ...liveWhere(userId, snapshot.now), id, readAt: null },
          data: { readAt: snapshot.now },
        });
        return {
          item: await this.findItem(tx, userId, id, snapshot),
          ...(await this.counts(tx, userId, snapshot)),
        };
      },
    );
    this.live?.publish(userId, {
      change: 'updated',
      notificationId: id,
      version: result.version,
      snapshotAt: result.snapshotAt,
    });
    return result;
  }

  async deleteOne(userId: string, id: string) {
    const result = await this.withWriteSnapshot(
      userId,
      async (tx, snapshot) => {
        const result = await tx.notificationInboxItem.updateMany({
          where: { ...liveWhere(userId, snapshot.now), id },
          data: redact(snapshot.now),
        });
        if (!result.count)
          throw new NotFoundException('Notification not found');
        return { deleted: true, ...(await this.counts(tx, userId, snapshot)) };
      },
    );
    this.live?.publish(userId, {
      change: 'updated',
      notificationId: id,
      version: result.version,
      snapshotAt: result.snapshotAt,
    });
    return result;
  }

  private async bulk(userId: string, throughVersion: string, clear: boolean) {
    const boundary = parseVersion(throughVersion);
    const response = await this.withWriteSnapshot(
      userId,
      async (tx, snapshot) => {
        // Accept only a version already emitted by this inbox. Later arrivals
        // always have a higher createdVersion, even across processes/devices.
        if (boundary >= snapshot.version)
          throw new BadRequestException('Inbox snapshot is not current');
        const result = await tx.notificationInboxItem.updateMany({
          where: {
            ...liveWhere(userId, snapshot.now),
            createdVersion: { lte: boundary },
            ...(!clear ? { readAt: null } : {}),
          },
          data: clear ? redact(snapshot.now) : { readAt: snapshot.now },
        });
        return {
          affected: result.count,
          ...(await this.counts(tx, userId, snapshot)),
        };
      },
    );
    this.live?.publish(userId, {
      change: 'updated',
      version: response.version,
      snapshotAt: response.snapshotAt,
    });
    return response;
  }

  markAllRead(userId: string, throughVersion: string) {
    return this.bulk(userId, throughVersion, false);
  }

  clearAll(userId: string, throughVersion: string) {
    return this.bulk(userId, throughVersion, true);
  }

  /** Internal entry point for later producer integration. Never call it from HTTP.
   * Caller supplies stable event time/key. Category eligibility is checked here
   * against current preferences, independently of phone-alert settings. Only
   * a newly created record may trigger a push/live notice after commit.
   */
  async record(
    userId: string,
    input: InboxRecordInput,
    db: PrismaClient = this.prisma,
  ) {
    const { eventKey, occurredAt, content } = input;
    if (
      !eventKey.trim() ||
      eventKey.length > 256 ||
      !Number.isFinite(occurredAt.getTime())
    ) {
      throw new BadRequestException('Invalid notification event identity');
    }
    const result = await this.withWriteSnapshot(
      userId,
      async (tx, snapshot) => {
        if (occurredAt.getTime() > snapshot.now.getTime() + 30_000) {
          throw new BadRequestException(
            'Notification occurrence is in the future',
          );
        }
        // Allow only bounded clock skew between trusted producers and Postgres.
        // A retry after 60-day tombstone cleanup must not recreate an old event.
        if (
          occurredAt.getTime() <=
          snapshot.now.getTime() - NOTIFICATION_RETENTION_MS
        ) {
          return {
            created: false,
            status: 'expired' as const,
            notificationId: null,
            preference: null,
            allowHaptic: false,
            item: null,
            ...(await this.counts(tx, userId, snapshot)),
          };
        }
        const existing = await tx.notificationInboxItem.findUnique({
          where: {
            userId_category_eventKey: {
              userId,
              category: content.category,
              eventKey,
            },
          },
          select: { id: true },
        });
        if (existing) {
          return {
            created: false,
            status: 'duplicate' as const,
            notificationId: existing.id,
            preference: null,
            allowHaptic: false,
            item: null,
            ...(await this.counts(tx, userId, snapshot)),
          };
        }
        // The master switch, quiet hours and device availability are deliberately
        // not consulted. A missing preferences row has the existing all-on defaults.
        // The lock serializes recording against a simultaneous category/push
        // preference update. For scheduled reminders it also protects the lease.
        await tx.$queryRaw`SELECT "userId" FROM "notificationPreference" WHERE "userId" = ${userId} FOR UPDATE`;
        const pref = await tx.notificationPreference.findUnique({
          where: { userId },
        });
        const key = CATEGORY_PREFERENCE_KEY[
          content.category
        ] as keyof notificationPreference;
        if (pref?.[key] === false) {
          return {
            created: false,
            status: 'category_disabled' as const,
            notificationId: null,
            preference: null,
            allowHaptic: false,
            item: null,
            ...(await this.counts(tx, userId, snapshot)),
          };
        }
        if (
          input.reminderClaim &&
          (pref?.reminderClaimLocalDate !== input.reminderClaim.localDate ||
            pref.reminderClaimedAt?.getTime() !==
              input.reminderClaim.claimedAt.getTime())
        ) {
          return {
            created: false,
            status: 'claim_changed' as const,
            notificationId: null,
            preference: null,
            allowHaptic: false,
            item: null,
            ...(await this.counts(tx, userId, snapshot)),
          };
        }
        const allowHaptic =
          pref?.pushEnabled !== false &&
          !isWithinQuietHours(
            pref?.quietHoursStart ?? null,
            pref?.quietHoursEnd ?? null,
            input.timezone,
            snapshot.now,
          );
        const item = await tx.notificationInboxItem.create({
          data: {
            userId,
            eventKey,
            category: content.category,
            urgency: content.urgency,
            title: content.title,
            body: content.body,
            fullText: input.fullText,
            destination: content.data,
            occurredAt,
            createdAt: snapshot.now,
            createdVersion: snapshot.version,
          },
          select: detailSelect,
        });
        return {
          created: true,
          status: 'created' as const,
          notificationId: item.id,
          preference: pref,
          allowHaptic,
          item: toItem(item),
          ...(await this.counts(tx, userId, snapshot)),
        };
      },
      db,
    );
    if (result.created && result.item) {
      this.live?.publish(userId, {
        change: 'created',
        notificationId: result.item.id,
        category: result.item.category,
        urgency: result.item.urgency,
        title: content.title,
        body: content.body,
        allowHaptic: result.allowHaptic,
        version: result.version,
        snapshotAt: result.snapshotAt,
      });
    }
    return result;
  }
}
