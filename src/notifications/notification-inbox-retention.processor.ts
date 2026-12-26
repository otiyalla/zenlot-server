import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { Queue } from 'bullmq';
import { PrismaClient } from '../../prisma/generated/prisma/client';
import { BACKGROUND_PRISMA } from '../prisma/background-prisma';
import { NOTIFICATION_INBOX_RETENTION_QUEUE } from './notification-inbox-live.types';
import { NotificationInboxLiveService } from './notification-inbox-live.service';

export { NOTIFICATION_INBOX_RETENTION_QUEUE };
export const PURGE_EXPIRED_INBOX_JOB = 'purge-expired-inbox-items';

@Processor(NOTIFICATION_INBOX_RETENTION_QUEUE)
export class NotificationInboxRetentionProcessor
  extends WorkerHost
  implements OnModuleInit
{
  private readonly logger = new Logger(
    NotificationInboxRetentionProcessor.name,
  );
  constructor(
    @Inject(BACKGROUND_PRISMA) private readonly prisma: PrismaClient,
    @InjectQueue(NOTIFICATION_INBOX_RETENTION_QUEUE)
    private readonly queue: Queue,
    @Optional() private readonly live?: NotificationInboxLiveService,
  ) {
    super();
  }

  async onModuleInit() {
    await this.queue.add(
      PURGE_EXPIRED_INBOX_JOB,
      {},
      {
        jobId: PURGE_EXPIRED_INBOX_JOB,
        repeat: { pattern: '15 3 * * *', tz: 'UTC' },
      },
    );
  }

  async process() {
    // Expired items are already invisible in all API reads, even before this
    // physical purge. The idempotent delete is safe after a retry/multiple workers.
    // One database-clock cut-off and a grouped RETURNING result. No user
    // payload is retained or returned, and other replicas receive invalidation
    // only for owners affected by a physical expiry.
    const expired = await this.prisma.$queryRaw<
      {
        userId: string;
        count: bigint;
        version: bigint;
        now: Date;
      }[]
    >`
      WITH removed AS (
        DELETE FROM "notificationInboxItem"
        WHERE "createdAt" <= statement_timestamp() - INTERVAL '60 days'
          AND "occurredAt" <= statement_timestamp() - INTERVAL '60 days'
        RETURNING "userId"
      )
      SELECT r."userId", count(*) AS "count", COALESCE(s."version", 0::bigint) AS "version",
        clock_timestamp() AS "now"
      FROM removed r LEFT JOIN "notificationInboxState" s ON r."userId" = s."userId"
      GROUP BY r."userId", s."version"
    `;
    for (const owner of expired) {
      this.live?.publish(owner.userId, {
        change: 'updated',
        version: owner.version.toString(),
        snapshotAt: owner.now.toISOString(),
      });
    }
    this.logger.log(
      `Purged ${expired.reduce((count, owner) => count + owner.count, 0n)} expired inbox items`,
    );
  }
}
