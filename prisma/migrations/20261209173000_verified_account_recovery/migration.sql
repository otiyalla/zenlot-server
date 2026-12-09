CREATE TABLE "AccountRecoveryCode" (
  "userId" TEXT NOT NULL,
  "digest" TEXT NOT NULL,
  CONSTRAINT "AccountRecoveryCode_pkey" PRIMARY KEY ("userId"),
  CONSTRAINT "AccountRecoveryCode_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE TABLE "AccountRecoveryCase" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "oldEmail" VARCHAR(256) NOT NULL,
  "newEmail" VARCHAR(256) NOT NULL,
  "authVersion" INTEGER NOT NULL,
  "otpDigest" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AccountRecoveryCase_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AccountRecoveryCase_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE UNIQUE INDEX "AccountRecoveryCase_userId_key" ON "AccountRecoveryCase"("userId");
CREATE INDEX "AccountRecoveryCase_expiresAt_idx" ON "AccountRecoveryCase"("expiresAt");
