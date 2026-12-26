import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  notificationPreference,
} from '../../prisma/generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  CATEGORY_PREFERENCE_KEY,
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
}

@Injectable()
export class NotificationInboxService {
  constructor(private readonly prisma: PrismaService) {}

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
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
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
    return toItem(item);
  }

  async get(userId: string, id: string) {
    return this.withReadSnapshot(userId, async (tx, snapshot) => ({
      item: await this.findItem(tx, userId, id, snapshot),
      ...(await this.counts(tx, userId, snapshot)),
    }));
  }

  async markRead(userId: string, id: string) {
    return this.withWriteSnapshot(userId, async (tx, snapshot) => {
      await tx.notificationInboxItem.updateMany({
        where: { ...liveWhere(userId, snapshot.now), id, readAt: null },
        data: { readAt: snapshot.now },
      });
      return {
        item: await this.findItem(tx, userId, id, snapshot),
        ...(await this.counts(tx, userId, snapshot)),
      };
    });
  }

  async deleteOne(userId: string, id: string) {
    return this.withWriteSnapshot(userId, async (tx, snapshot) => {
      const result = await tx.notificationInboxItem.updateMany({
        where: { ...liveWhere(userId, snapshot.now), id },
        data: redact(snapshot.now),
      });
      if (!result.count) throw new NotFoundException('Notification not found');
      return { deleted: true, ...(await this.counts(tx, userId, snapshot)) };
    });
  }

  private async bulk(userId: string, throughVersion: string, clear: boolean) {
    const boundary = parseVersion(throughVersion);
    return this.withWriteSnapshot(userId, async (tx, snapshot) => {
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
    });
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
  async record(userId: string, input: InboxRecordInput) {
    const { eventKey, occurredAt, content } = input;
    if (
      !eventKey.trim() ||
      eventKey.length > 256 ||
      !Number.isFinite(occurredAt.getTime())
    ) {
      throw new BadRequestException('Invalid notification event identity');
    }
    return this.withWriteSnapshot(userId, async (tx, snapshot) => {
      if (occurredAt.getTime() > snapshot.now.getTime()) {
        throw new BadRequestException(
          'Notification occurrence is in the future',
        );
      }
      // A retry after 60-day tombstone cleanup must not recreate an old event.
      if (
        occurredAt.getTime() <=
        snapshot.now.getTime() - NOTIFICATION_RETENTION_MS
      ) {
        return {
          created: false,
          status: 'expired' as const,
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
          item: null,
          ...(await this.counts(tx, userId, snapshot)),
        };
      }
      // The master switch, quiet hours and device availability are deliberately
      // not consulted. A missing preferences row has the existing all-on defaults.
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
          item: null,
          ...(await this.counts(tx, userId, snapshot)),
        };
      }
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
        item: toItem(item),
        ...(await this.counts(tx, userId, snapshot)),
      };
    });
  }
}
