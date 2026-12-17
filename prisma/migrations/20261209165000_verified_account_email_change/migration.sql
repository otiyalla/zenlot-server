CREATE TABLE "AccountEmailChange" (
    "userId" TEXT NOT NULL,
    "oldEmail" VARCHAR(256) NOT NULL,
    "newEmail" VARCHAR(256) NOT NULL,
    "authVersion" INTEGER NOT NULL,
    "codeDigest" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "requestedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "requestIp" VARCHAR(45),
    "location" VARCHAR(200),
    CONSTRAINT "AccountEmailChange_pkey" PRIMARY KEY ("userId"),
    CONSTRAINT "AccountEmailChange_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "AccountEmailChange_expiresAt_idx" ON "AccountEmailChange"("expiresAt");

CREATE TABLE "AccountEmailChangeRate" (
    "userId" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AccountEmailChangeRate_pkey" PRIMARY KEY ("userId"),
    CONSTRAINT "AccountEmailChangeRate_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "AccountEmailChangeRate_expiresAt_idx" ON "AccountEmailChangeRate"("expiresAt");
