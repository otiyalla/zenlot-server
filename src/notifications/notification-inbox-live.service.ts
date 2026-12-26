import { InjectQueue } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { buildRedisOptions, reportRedisErrors } from '../config/redis.config';
import { UserGateway } from '../user/user.gateway';
import {
  NOTIFICATION_INBOX_RETENTION_QUEUE,
  NotificationInboxChange,
} from './notification-inbox-live.types';

// Redis invalidation across API replicas/workers using the existing BullMQ
// publisher connection and one subscriber per replica. REST remains the source
// of truth. A broker outage must never roll back a committed inbox mutation.
export const NOTIFICATION_INBOX_CHANNEL = 'zenlot:notification-inbox:v1';

/** Redis Pub/Sub crosses logical Redis databases. Keep independently deployed
 * environments isolated even if they share a Redis host. */
export function notificationInboxChannel(config: ConfigService): string {
  const raw = (
    config.get<string>('SENTRY_ENVIRONMENT') ||
    config.get<string>('NODE_ENV') ||
    'local'
  ).toLowerCase();
  const scope =
    raw === 'prod' ? 'production' : raw === 'dev' ? 'development' : raw;
  return `${NOTIFICATION_INBOX_CHANNEL}:${scope.replace(/[^a-z0-9_-]/g, '_')}`;
}

@Injectable()
export class NotificationInboxLiveService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(NotificationInboxLiveService.name);
  private readonly instanceId = randomUUID();
  private readonly subscriber: Redis;
  private readonly channel: string;
  private closed = false;

  constructor(
    private readonly gateway: UserGateway,
    config: ConfigService,
    @InjectQueue(NOTIFICATION_INBOX_RETENTION_QUEUE)
    private readonly queue: Queue,
  ) {
    this.channel = notificationInboxChannel(config);
    this.subscriber = new Redis({
      ...buildRedisOptions(config),
      connectionName: 'zenlot:notification-inbox-subscriber',
      lazyConnect: true,
      commandTimeout: 2000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    reportRedisErrors(this.subscriber, this.logger, 'NotificationInboxLive');
  }

  onModuleInit(): void {
    this.subscriber.on('message', (channel, message) => {
      if (channel !== this.channel || this.closed) return;
      try {
        const envelope = JSON.parse(message) as {
          source?: string;
          userId?: string;
          change?: NotificationInboxChange;
        };
        if (
          envelope.source === this.instanceId ||
          typeof envelope.userId !== 'string' ||
          !envelope.userId ||
          !isChange(envelope.change)
        )
          return;
        void this.gateway
          .emitNotificationInboxChange(envelope.userId, envelope.change)
          .catch(() => {
            this.logger.warn('Remote notification inbox socket emit failed');
          });
      } catch {
        // Do not log payloads; they can contain user notification copy.
        this.logger.warn('Invalid notification inbox live message');
      }
    });
    this.subscriber.on('ready', () => {
      if (this.closed) return;
      void this.subscriber.subscribe(this.channel).catch(() => {
        this.logger.warn('Notification inbox live subscription unavailable');
      });
    });
    void this.subscriber.connect().catch(() => {
      this.logger.warn('Notification inbox live subscriber unavailable');
    });
  }

  publish(userId: string, change: NotificationInboxChange): void {
    if (this.closed) return;
    // The origin replica can refresh its own devices even during Redis failure.
    // A subscriber on that replica ignores its own published frame.
    void this.gateway.emitNotificationInboxChange(userId, change).catch(() => {
      this.logger.warn('Local notification inbox live emit failed');
    });
    void this.publishRemote(userId, change).catch(() => {
      this.logger.warn('Remote notification inbox live emit failed');
    });
  }

  private async publishRemote(userId: string, change: NotificationInboxChange) {
    const redis = await this.queue.client;
    if (this.closed || redis.status !== 'ready') return;
    await redis.publish(
      this.channel,
      JSON.stringify({
        source: this.instanceId,
        userId,
        change,
      }),
    );
  }

  onModuleDestroy(): void {
    this.closed = true;
    this.subscriber.disconnect();
  }
}

function isChange(value: unknown): value is NotificationInboxChange {
  if (!value || typeof value !== 'object') return false;
  const change = value as Partial<NotificationInboxChange>;
  if (
    (change.change !== 'created' && change.change !== 'updated') ||
    typeof change.version !== 'string' ||
    !/^\d{1,19}$/.test(change.version) ||
    typeof change.snapshotAt !== 'string' ||
    !Number.isFinite(Date.parse(change.snapshotAt))
  )
    return false;
  if (change.change === 'created') {
    return (
      typeof change.notificationId === 'string' &&
      typeof change.category === 'string' &&
      (change.urgency === 'gentle' || change.urgency === 'urgent') &&
      typeof change.title === 'string' &&
      typeof change.body === 'string' &&
      typeof change.allowHaptic === 'boolean'
    );
  }
  return true;
}
