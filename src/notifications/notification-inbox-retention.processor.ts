import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger, OnModuleInit } from '@nestjs/common';
import { Queue } from 'bullmq';
import { PrismaClient } from '../../prisma/generated/prisma/client';
import { BACKGROUND_PRISMA } from '../prisma/background-prisma';
import { NOTIFICATION_RETENTION_MS } from './notification-inbox.service';

export const NOTIFICATION_INBOX_RETENTION_QUEUE =
  'notification-inbox-retention';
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
    const cutoff = new Date(Date.now() - NOTIFICATION_RETENTION_MS);
    const { count } = await this.prisma.notificationInboxItem.deleteMany({
      where: { createdAt: { lte: cutoff } },
    });
    this.logger.log(`Purged ${count} expired inbox items`);
  }
}
