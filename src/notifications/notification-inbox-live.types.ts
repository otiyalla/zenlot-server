export const NOTIFICATION_INBOX_CHANGED = 'notification-inbox-changed';
export const NOTIFICATION_INBOX_RETENTION_QUEUE =
  'notification-inbox-retention';

export type NotificationInboxChange = {
  change: 'created' | 'updated';
  notificationId?: string;
  category?: string;
  urgency?: string;
  title?: string;
  body?: string;
  allowHaptic?: boolean;
  version: string;
  snapshotAt: string;
};
