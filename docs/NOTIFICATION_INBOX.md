# SCRUM-89 notification center — backend

Product source: [Notification Center PRD](https://docs.google.com/document/d/1WgydEWDHUsojxJSb0fWfPB4TcZZr4rLy8Z6iRPtdx-0/edit), [SCRUM-89](https://zenlot.atlassian.net/browse/SCRUM-89).

The additive server implementation includes the durable inbox/API, six producers, push compatibility, category-only reminder scheduling and authenticated, cross-instance live invalidation. The app UI and actual staging delivery are separate release gates.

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

Every response includes unreadCount, version (decimal string), snapshotAt (UTC ISO string). Items contain id, category, urgency, title and short body as recorded, destination (existing route/IDs object), createdAt, readAt, createdVersion (decimal string); detail additionally provides fullText (null when not applicable) and item.destinationAvailable, determined from the current user’s exact trade/governance log/behavioral report when required. Generic journal/drawdown destinations remain available; client navigation still needs to prove it can open the specific report. API output does not include user IDs, source event keys or tombstones. The client compares version as an integer, never JS Number; if equal, compare snapshotAt, since expiry can reduce a count without a mutation. Apply only newer snapshots to the unread count; independently manage pagination request generations. List keyset cursor uses immutable per-user createdVersion (descending), so arrivals between pages do not shift the cursor.

For bulk actions pass the latest authoritative snapshot version observed at the start of the action, and preserve that boundary while the action is in flight. Only createdVersion <= throughVersion is updated. Repeating the same boundary cannot affect later arrivals. Any version greater than the current mutation version is rejected. The client should refresh promptly when the action begins if its cached snapshot is old; items unseen beyond the chosen snapshot are left unread, or not deleted.

## Persistence and concurrency

An additive migration creates an inbox state row (per-user version, on mutation only) and inbox items. The write transaction uses an atomic row UPSERT, locks that user's state and increments the watermark. The item and snapshot commit together. Read transactions use Repeatable Read and database time; they do not create or update state, reducing write traffic on reconnect/foreground polling. Different users do not serialize on a global lock. The read path uses DB-backed counts; no stale Redis count or cache.

Producer calls use NotificationInboxService.record with immutable source eventKey, occurrence time, localized content, and optional full coaching text. Dedupe per user/category/eventKey, independent of master phone alerts, quiet hours and push tokens. Current preference and reminder lease are checked under the locked preference row. Background recording uses BACKGROUND_PRISMA when configured (otherwise the same client), while API reads and writes use the foreground client.

| Category | Stable identity |
|---|---|
| Automatic trade close | Persisted trade ID and closure timestamp |
| Coaching ready | Governance log ID, original BullMQ job timestamp, full original formatted coaching |
| Drawdown alert | Period and local breaker-reset window captured in settlement, Monday week start or calendar month; occurrence is the persisted drawdown-state update timestamp, independent of the trade's historic close date |
| Governance alert | Governance log ID and creation timestamp |
| Journal reminder | Claimed local YYYY-MM-DD (actual scheduled instant, DST-aware) |
| Weekly behavioral review | Scheduled Sunday UTC week start; retries can generate a different report ID but not another notification that week |

Record before push. Only a successful new record may initiate push; a duplicate (including an ambiguous commit response followed by retry) completes a reminder but never initiates a second push. Bounded, idempotent database retries reuse the same identity. If persistence ultimately fails, no push is sent from that attempt: a legacy no-ID fallback after an ambiguous commit could duplicate the push. Existing older servers still supply their legacy no-ID pushes; the coaching socket event likewise preserves the old payload on a recording failure. Non-reminder producers remain best-effort and cannot roll back their main trade/coaching/report action; a process crash or prolonged outage before the record commits can lose that notification (a durable source-event outbox/reconciliation would be a separate reliability enhancement). A committed inbox item remains available even if the push itself fails.

Push data adds `notificationId`, `urgency`, and string `allowHaptic`; existing route/category/destination fields remain. The full formatted coaching is stored once in `fullText`, not in the list destination. The legacy plain-text push coaching is still available within the existing UTF-8/serialized message budget. Legacy `coaching_ready` emits immediately after the record outcome, before token lookup, Expo transport or receipts. It carries `notificationId` when durable (including duplicates), or `notificationCategoryDisabled:true` when muted.

Journal scheduling keeps the existing explicit preference-row/daily eligibility and lease rules, but ignores master phone alerts and quiet hours for due/claim selection. No token is needed. Completion is acknowledged immediately on a committed record or an already-recorded duplicate, before push-token/Expo transport and receipt work. A failed acknowledgement is retried under the same owned lease. Master changes never move the category opt-in timestamp, reset a claim, or reschedule the day. Disabling/re-enabling the reminder category still establishes its own boundary. The new app should load preferences even when OS permission is refused, so its default-enabled category has a row.

Single/bulk delete immediately redacts all message/destination/full-text fields and hides the row, retaining only a minimal event-key tombstone to prevent a retried job resurrecting it. All APIs exclude expired rows at the precise 60-day cutoff even before the daily idempotent purge. A bounded 30-second producer/database clock skew is allowed; physical purge waits until both the creation and original occurrence are 60 days old, so even such an event cannot be recreated in the gap. User hard deletion cascades both inbox tables.

## Live contract

Use existing authenticated Socket.IO namespace `/user` and event `notification-inbox-changed`.

- New record: `{ change: 'created', notificationId, category, urgency, title, body, allowHaptic, version, snapshotAt }`. `allowHaptic` is a boolean based on category/phone-alert/quiet-hour eligibility at commit; the client also checks current local preferences. Urgent notices still show without a haptic when quiet or master off. Urgent system pushes retain the existing quiet-hours exemption outside the app.
- Read/delete of one record: `{ change: 'updated', notificationId, version, snapshotAt }`.
- Bulk read/clear or physical expiry: `{ change: 'updated', version, snapshotAt }`. Refresh count and list from API; timestamps break equal-version expiry ties.

Only after commit, emit to the user’s authenticated room locally and publish best-effort through existing BullMQ's Redis connection to an environment-scoped channel, using one extra subscriber connection per API replica. Replicas ignore their own frame and revalidate current authVersion before emitting to each local owner socket; a token revoked on one instance cannot receive future private notification copy from another. A Redis interruption does not roll back a record/mutation. Pub/Sub is not durable; reconcile count/list on sign-in, foreground, socket reconnect and pushes and periodically while the notification center is open. Staging must verify the environment scope (consistent SENTRY_ENVIRONMENT/ NODE_ENV), Redis Pub/Sub permissions, connection budget and separate staging/prod configuration. No new dependencies or public socket join/event are introduced.

## Remaining before release

1. Frontend bell, authoritative snapshot ordering (version then snapshotAt), list/detail, accessible actions, destinations, push navigation, urgent foreground notice/haptic dedupe and settings copy in EN/FR/ES/HI.
2. Deploy additive migration to staging first; run actual-device foreground, background, quiet/master-off and tokenless acceptance cases, two-device/read/delete/expiry/version convergence, and older-client compatibility. No claim of a completed staging test or app implementation from the server PR alone.

No production migration or deployment is authorized by this PR.
