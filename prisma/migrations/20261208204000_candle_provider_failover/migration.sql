BEGIN;

-- Separate provider bars without changing the legacy table or its writers.
CREATE TABLE "candleProviderBar" (LIKE "candle" INCLUDING DEFAULTS);
ALTER TABLE "candleProviderBar" ADD CONSTRAINT "candleProviderBar_pkey"
  PRIMARY KEY ("pair", "timeframe", "source", "ts");

-- Staging a new feed's rows does not activate it until this pointer is updated.
CREATE TABLE "candleFeed" (
  "pair" TEXT NOT NULL,
  "timeframe" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "candleFeed_pkey" PRIMARY KEY ("pair", "timeframe")
);

COMMIT;
