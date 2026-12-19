ALTER TABLE "AccountRecoveryCase"
  ADD COLUMN "otpDeliveryLeaseUntil" TIMESTAMP(3),
  ADD COLUMN "otpDeliveredAt" TIMESTAMP(3);

CREATE TABLE "AccountRecoveryCodeCandidate" (
  "userId" TEXT NOT NULL,
  "digest" TEXT NOT NULL,
  "authVersion" INTEGER NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AccountRecoveryCodeCandidate_pkey" PRIMARY KEY ("userId"),
  CONSTRAINT "AccountRecoveryCodeCandidate_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "user"("id")
    ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE INDEX "AccountRecoveryCodeCandidate_expiresAt_idx"
  ON "AccountRecoveryCodeCandidate"("expiresAt");
