import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { UserModule } from '../user/user.module';
import { NotificationInboxLiveService } from './notification-inbox-live.service';
import { NotificationsController } from './notifications.controller';
import { NotificationInboxController } from './notification-inbox.controller';
import { NotificationInboxService } from './notification-inbox.service';
import {
  NOTIFICATION_INBOX_RETENTION_QUEUE,
  NotificationInboxRetentionProcessor,
} from './notification-inbox-retention.processor';
import { NotificationsService } from './notifications.service';
import { ExpoPushService } from './expo-push.service';
import { PushTokenService } from './push-token.service';
import { NotificationPreferenceService } from './notification-preference.service';
import { JournalReminderService } from './journal-reminder.service';
import {
  JOURNAL_REMINDER_QUEUE,
  JournalReminderProcessor,
} from './journal-reminder.processor';

/**
 * Push-notification subsystem (Expo). Exposes:
 *  - REST endpoints to register/unregister device tokens and manage preferences;
 *  - {@link NotificationsService} for triggers across the app to fire pushes.
 *
 * Exported so trigger sites (trade auto-close, coaching, drawdown/governance,
 * scheduled reminders) can inject NotificationsService.
 */
@Module({
  imports: [
    UserModule,
    BullModule.registerQueue(
      { name: JOURNAL_REMINDER_QUEUE },
      { name: NOTIFICATION_INBOX_RETENTION_QUEUE },
    ),
  ],
  controllers: [NotificationsController, NotificationInboxController],
  providers: [
    NotificationsService,
    ExpoPushService,
    PushTokenService,
    NotificationPreferenceService,
    JournalReminderService,
    JournalReminderProcessor,
    NotificationInboxService,
    NotificationInboxLiveService,
    NotificationInboxRetentionProcessor,
  ],
  exports: [NotificationsService, NotificationInboxService],
})
export class NotificationsModule {}
