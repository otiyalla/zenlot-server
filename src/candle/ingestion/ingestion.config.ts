export const CANDLE_INGEST_QUEUE = 'candle-ingest';

/** Injection token for the CandleService instance the background job uses. */
export const CANDLE_INGESTOR = Symbol('CANDLE_INGESTOR');

const DEFAULT_CALLS_PER_MINUTE = 5;

export function isBackgroundIngestionEnabled(): boolean {
  return process.env.CANDLE_BACKGROUND_INGESTION === 'true';
}

/** Primary-provider calls per minute after which a sweep stops. */
export function ingestCallsPerMinute(): number {
  const value = Number(process.env.CANDLE_INGEST_CALLS_PER_MINUTE);
  return Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_CALLS_PER_MINUTE;
}
