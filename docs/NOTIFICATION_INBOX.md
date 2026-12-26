# SCRUM-89 notification center — backend milestone 1

Product source: [Notification Center PRD](https://docs.google.com/document/d/1WgydEWDHUsojxJSb0fWfPB4TcZZr4rLy8Z6iRPtdx-0/edit), [SCRUM-89](https://zenlot.atlassian.net/browse/SCRUM-89).

This additive milestone introduces the durable inbox, REST contract, reliable snapshot ordering, and expiry. Existing push dispatch, preferences, reminder scheduling, and app clients are unchanged. No producer calls the new inbox yet; do not claim end-to-end delivery from this PR alone.

## REST contract

Authenticated under the existing global auth guard; all operations scope by session user ID. Get/read/delete return 404 for missing, expired, deleted or foreign IDs.

| Method | Path | Query or body | Result in addition to snapshot |
|---|---|---|---|
| GET | /notifications/inbox | limit (1–100, default 30), before (optional nextCursor) | items, nextCursor |
| GET | /notifications/inbox/unread-count | — | — |
| GET | /notifications/inbox/:id | UUID | item incl. fullText |
| PUT | /notifications/inbox/:id/read | — | read item incl. fullText |
| DELETE | /notifications/inbox/:id | — | deleted: true |
| POST | /notifications/inbox/read-all | { throughVersion } | affected |
| POST | /notifications/inbox/clear-all | { throughVersion } | affected |

Every response includes unreadCount, version (decimal string), snapshotAt (UTC ISO string). Items contain id, category, urgency, title and short body as recorded, destination (existing route/IDs object), createdAt, readAt, createdVersion (decimal string); detail additionally provides fullText, which is null when not applicable. API output does not include user IDs, source event keys or tombstones. The client compares version as an integer, never JS Number; if equal, compare snapshotAt, since expiry can reduce a count without a mutation. Apply only newer snapshots to the unread count; independently manage pagination request generations. List keyset cursor uses immutable per-user createdVersion (descending), so arrivals between pages do not shift the cursor.

For bulk actions pass the latest authoritative snapshot version observed at the start of the action, and preserve that boundary while the action is in flight. Only createdVersion <= throughVersion is updated. Repeating the same boundary cannot affect later arrivals. Any version greater than the current mutation version is rejected. The client should refresh promptly when the action begins if its cached snapshot is old; items unseen beyond the chosen snapshot are left unread, or not deleted.

## Persistence and concurrency

An additive migration creates an inbox state row (per-user version, on mutation only) and inbox items. The write transaction uses an atomic row UPSERT, locks that user's state and increments the watermark. The item and snapshot commit together. Read transactions use Repeatable Read and database time; they do not create or update state, reducing write traffic on reconnect/foreground polling. Different users do not serialize on a global lock. The read path uses DB-backed counts; no stale Redis count or cache.

Producer contract: use NotificationInboxService.record with immutable source eventKey, original occurredAt, localized content, optional full coaching text. Dedupe per user/category/eventKey and only allow an event within 60 days. Check current category preference (missing row = default enabled) independently from master alerts, quiet hours and push tokens. Source event identity and occurrence time must be stable on retries. Return created=false with status duplicate, category_disabled or expired (only duplicate indicates an already-recorded event); a future producer must only initiate push or live notice after a **new** record commits. Event record failure must not be mistaken for delivery. This milestone intentionally does not change push dispatch or the reminder selection and claim logic; those require the producer integration milestone.

Single/bulk delete immediately redacts all message/destination/full-text fields and hides the row, retaining only a minimal event-key tombstone to prevent a retried job resurrecting it. Physical tombstones and items are purged on the daily job after 60 days; all read APIs exclude expired rows at the exact cutoff even before purge. Original occurrence timestamps prevent expired events from being re-created after purge. User hard deletion cascades both inbox tables. This avoids retaining message content after an explicit clear/delete. The retention worker is idempotent.

## Remaining before feature release

1. Integrate six existing producers with canonical source identities, localization, preference/category eligibility independent from push eligibility, full coaching text, and notification ID on push/live payload.
2. Make journal reminders complete on durable record, including master-off, quiet-hours/no-device, retry and concurrent-worker scenarios; master-only toggles must not reschedule reminders. Keep background processing on the appropriate client and never fall back to re-sending after ambiguous record creation.
3. Publish authenticated per-user create/read/delete/expiry invalidation after commit and across the deployed multi-instance topology. Verify server version ordering and reconnect reconciliation. No live event has been added in milestone 1.
4. Build frontend bell, authoritative snapshot ordering (version then snapshotAt), list/detail, accessible actions, push navigation, urgent foreground notice/haptic dedupe and settings copy. Keep older app push routing and legacy toasts.
5. Deploy additive server migration to staging first; test all PRD acceptance cases on two devices, explicit actual push properties, retained messages, older-build compatibility, and expiry. The app remains unchanged until its PR.

No production migration or deployment is authorized by this PR.
