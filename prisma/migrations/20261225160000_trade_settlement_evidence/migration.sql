-- SCRUM-94: settlement evidence for trades (MT4 import prerequisite).
ALTER TABLE "trade" ADD COLUMN "settledPnl" DECIMAL(18,2),
ADD COLUMN "settledCurrency" TEXT,
ADD COLUMN "settlementState" TEXT,
ADD COLUMN "settledAt" TIMESTAMP(3),
ADD COLUMN "settledBalanceEpoch" INTEGER;

ALTER TABLE "riskProfile" ADD COLUMN "balanceEpoch" INTEGER NOT NULL DEFAULT 0;

-- No historical settledPnl is guessed. Closes that skipped settlement on a
-- currency mismatch, and neutral legacy closes, provably applied nothing.
UPDATE "trade"
SET "settlementState" = 'verified_not_applied'
WHERE "status" <> 'open'
  AND ("balanceReviewRequired" = true
    OR "status" NOT IN ('closed_in_profit', 'closed_in_loss', 'reached_tp', 'reached_sl'));

-- Every other existing settled close may or may not have reached the balance
-- (no risk profile, currency, rounding). Deleting one flags a balance review.
UPDATE "trade"
SET "settlementState" = 'legacy_unknown'
WHERE "settlementState" IS NULL
  AND "status" IN ('closed_in_profit', 'closed_in_loss', 'reached_tp', 'reached_sl');
