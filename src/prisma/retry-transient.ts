import { Prisma } from '../../prisma/generated/prisma/client';

const MAX_ATTEMPTS = 3;
const BASE_DELAY_MS = 250;

/**
 * Accelerate codes that can succeed on a later attempt: generic server error,
 * query timeout and engine start failure. Other P6xxx codes (bad URL, API key,
 * plan limit, response too large, ...) fail the same way every time.
 */
const TRANSIENT_CODES = new Set(['P6000', 'P6004', 'P6008']);

/**
 * True for Prisma Accelerate failures worth retrying. An HTTP error Accelerate
 * cannot classify (such as a Cloudflare 1102 page) surfaces as P6000 with the
 * response body in `meta`, so a non-5xx status there is treated as permanent.
 */
export function isTransientPrismaError(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;

  const status = error.meta?.status;
  if (status === 503 || error.meta?.error_code === 1102) return true;
  if (typeof status === 'number' && status < 500) return false;

  return TRANSIENT_CODES.has(error.code);
}

/**
 * Runs a Prisma operation, retrying transient Accelerate errors with exponential
 * backoff and jitter. A failed request may still have been applied, so only wrap
 * reads and writes that are safe to repeat.
 */
export async function withTransientRetry<T>(
  operation: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS || !isTransientPrismaError(error)) {
        throw error;
      }
      const backoffMs = BASE_DELAY_MS * 2 ** (attempt - 1);
      const delayMs = backoffMs / 2 + Math.random() * (backoffMs / 2);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}
