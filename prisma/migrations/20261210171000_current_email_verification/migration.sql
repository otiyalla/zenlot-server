CREATE TABLE "CurrentEmailVerification" (
    "userId" TEXT NOT NULL,
    "requestCount" INTEGER NOT NULL,
    "windowExpiresAt" TIMESTAMP(3) NOT NULL,
    "email" VARCHAR(256),
    "authVersion" INTEGER,
    "codeDigest" VARCHAR(64),
    "issuedAt" TIMESTAMP(3),
    "codeExpiresAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "CurrentEmailVerification_pkey" PRIMARY KEY ("userId")
);

CREATE INDEX "CurrentEmailVerification_windowExpiresAt_idx"
  ON "CurrentEmailVerification"("windowExpiresAt");

ALTER TABLE "CurrentEmailVerification" ADD CONSTRAINT "CurrentEmailVerification_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
