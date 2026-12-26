-- SCRUM-89: additive inbox foundation; no existing preferences or pushes change.
CREATE TABLE "notificationInboxState" (
    "userId" TEXT NOT NULL,
    "version" BIGINT NOT NULL DEFAULT 0,
    CONSTRAINT "notificationInboxState_pkey" PRIMARY KEY ("userId")
);
CREATE TABLE "notificationInboxItem" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "eventKey" TEXT NOT NULL,
    "urgency" TEXT NOT NULL,
    "title" TEXT,
    "body" TEXT,
    "fullText" TEXT,
    "destination" JSONB,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdVersion" BIGINT NOT NULL,
    "readAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),
    CONSTRAINT "notificationInboxItem_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "notificationInboxItem_payload_check" CHECK (
       ("deletedAt" IS NULL AND "title" IS NOT NULL AND "body" IS NOT NULL AND "destination" IS NOT NULL)
       OR ("deletedAt" IS NOT NULL AND "title" IS NULL AND "body" IS NULL AND "fullText" IS NULL AND "destination" IS NULL)
    )
);
CREATE UNIQUE INDEX "notificationInboxItem_userId_category_eventKey_key" ON "notificationInboxItem"("userId", "category", "eventKey");
CREATE UNIQUE INDEX "notificationInboxItem_userId_createdVersion_key" ON "notificationInboxItem"("userId", "createdVersion");
CREATE INDEX "notificationInboxItem_userId_deletedAt_readAt_createdAt_idx" ON "notificationInboxItem"("userId", "deletedAt", "readAt", "createdAt");
CREATE INDEX "notificationInboxItem_createdAt_idx" ON "notificationInboxItem"("createdAt");
ALTER TABLE "notificationInboxState" ADD CONSTRAINT "notificationInboxState_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "notificationInboxItem" ADD CONSTRAINT "notificationInboxItem_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
