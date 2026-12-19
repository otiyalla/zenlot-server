CREATE TABLE "RecoverySetupPrompt" (
    "userId" TEXT NOT NULL,
    "dismissedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RecoverySetupPrompt_pkey" PRIMARY KEY ("userId"),
    CONSTRAINT "RecoverySetupPrompt_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
