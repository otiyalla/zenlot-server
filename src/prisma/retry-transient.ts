import { AsyncLocalStorage } from 'node:async_hooks';
import { Logger } from '@nestjs/common';
import { Prisma } from '../../prisma/generated/prisma/client';

/** Retries after the first failure, so an operation runs at most 4 times. */
export const MAX_TRANSIENT_RETRIES = 3;
const BASE_DELAY_MS = 250;

/**
 * Total time a read retried by the extension may spend on attempts and backoff.
 * Kept short because chart and API reads run on the request path.
 */
export const FOREGROUND_RETRY_BUDGET_MS = 2_000;

/** Total time a background job's withTransientRetry operation may spend. */
export const BACKGROUND_RETRY_BUDGET_MS = 10_000;

const logger = new Logger('PrismaTransientRetry');

/**
 * Accelerate codes that can succeed on a later attempt: generic server error,
 * query timeout and engine start failure. Other P6xxx codes (bad URL, API key,
 * plan limit, response too large, ...) fail the same way every time.
 */
const TRANSIENT_ACCELERATE_CODES = new Set(['P6000', 'P6004', 'P6008']);

/**
 * Connection failures a driver adapter (BACKGROUND_DATABASE_URL) reports as
 * request errors: database unreachable, connect/socket timeout, connection
 * closed, pool timeout and too many connections.
 */
const TRANSIENT_CONNECTION_CODES = new Set([
  'P1001',
  'P1002',
  'P1008',
  'P1017',
  'P2024',
  'P2037',
]);

/** Socket errors from Node and undici that a request to Accelerate can hit. */
const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/**
 * Postgres SQLSTATEs for a lost or refused connection: class 08 (connection
 * exception) and admin/crash shutdown. Prisma passes these through unmapped.
 */
const TRANSIENT_SQLSTATE = /^(08|57P0[123]$)/;

/**
 * Reads that change nothing, so repeating one after an ambiguous failure is
 * always safe. Writes are never retried here: a request that failed on the way
 * back may already have been applied.
 */
const RETRYABLE_OPERATIONS = new Set([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
]);

/** Set while withTransientRetry owns the retries, so they are not nested. */
const retryScope = new AsyncLocalStorage<true>();

/**
 * True for database failures worth retrying. An HTTP error Accelerate cannot
 * classify (such as a Cloudflare 1102 page) surfaces as P6000 with the
 * response body in `meta`, so a non-5xx status there is treated as permanent.
 */
export function isTransientPrismaError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const status = error.meta?.status;
    if (status === 503 || error.meta?.error_code === 1102) return true;
    if (typeof status === 'number' && status < 500) return false;

    return (
      TRANSIENT_ACCELERATE_CODES.has(error.code) ||
      TRANSIENT_CONNECTION_CODES.has(error.code)
    );
  }
  return isTransientConnectionError(error);
}

function isTransientConnectionError(error: unknown): boolean {
  // Walk a short `cause` chain: undici wraps socket errors in "fetch failed".
  let current: unknown = error;
  for (let depth = 0; depth < 4 && isRecord(current); depth += 1) {
    const { code, name, cause } = current;
    if (typeof code === 'string' && TRANSIENT_NETWORK_CODES.has(code)) {
      return true;
    }
    if (name === 'DriverAdapterError' && isPostgresConnectionCause(cause)) {
      return true;
    }
    current = cause;
  }
  return false;
}

function isPostgresConnectionCause(cause: unknown): boolean {
  return (
    isRecord(cause) &&
    cause.kind === 'postgres' &&
    typeof cause.code === 'string' &&
    TRANSIENT_SQLSTATE.test(cause.code)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Exponential backoff with equal jitter: 125-250ms, 250-500ms, 500-1000ms. */
export function transientRetryDelayMs(retry: number): number {
  const backoffMs = BASE_DELAY_MS * 2 ** retry;
  return Math.round(backoffMs / 2 + Math.random() * (backoffMs / 2));
}

/**
 * Names the failure without its message: Prisma messages can echo query
 * arguments, which may hold personal data.
 */
function describeError(error: unknown): string {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const status = error.meta?.status;
    const cfCode = error.meta?.error_code;
    return [
      error.code,
      typeof status === 'number' ? `status ${status}` : null,
      typeof cfCode === 'number' ? `error_code ${cfCode}` : null,
    ]
      .filter(Boolean)
      .join(', ');
  }
  let current: unknown = error;
  for (let depth = 0; depth < 4 && isRecord(current); depth += 1) {
    if (typeof current.code === 'string') return current.code;
    current = current.cause;
  }
  return error instanceof Error ? error.name : 'unknown error';
}

/**
 * A token bucket of retries shared by every operation on one client, so a
 * sustained outage cannot multiply traffic: once it is empty, failures are
 * returned at once until tokens refill. A retry costs one token.
 */
export class RetryAllowance {
  private tokens: number;
  private refilledAt = Date.now();
  private exhaustionLogged = false;

  constructor(
    private readonly capacity = 10,
    private readonly refillPerSecond = 1,
  ) {
    this.tokens = capacity;
  }

  /** Takes one token if there is one; logs once each time the bucket runs dry. */
  tryTake(label: string): boolean {
    const now = Date.now();
    this.tokens = Math.min(
      this.capacity,
      // Clamped: a clock that steps back must not drain the bucket.
      this.tokens +
        (Math.max(0, now - this.refilledAt) / 1000) * this.refillPerSecond,
    );
    this.refilledAt = now;

    if (this.tokens >= 1) {
      this.tokens -= 1;
      this.exhaustionLogged = false;
      return true;
    }
    if (!this.exhaustionLogged) {
      this.exhaustionLogged = true;
      logger.warn(
        `Retry allowance exhausted on ${label}; failing fast until it refills`,
      );
    }
    return false;
  }
}

interface RetryPolicy {
  label: string;
  /** Total time for every attempt and backoff together. */
  budgetMs: number;
  allowance: RetryAllowance;
}

async function runWithRetry<T>(
  operation: () => Promise<T>,
  { label, budgetMs, allowance }: RetryPolicy,
): Promise<T> {
  const startedAt = Date.now();
  for (let retry = 0; ; retry += 1) {
    const attemptStartedAt = Date.now();
    try {
      return await operation();
    } catch (error) {
      if (retry >= MAX_TRANSIENT_RETRIES || !isTransientPrismaError(error)) {
        throw error;
      }
      const now = Date.now();
      const delayMs = transientRetryDelayMs(retry);
      // A query cannot be cancelled once sent, so assume the next attempt
      // takes as long as the last one and only start it if both fit.
      const lastAttemptMs = now - attemptStartedAt;
      const remainingMs = budgetMs - (now - startedAt);
      if (delayMs + lastAttemptMs > remainingMs) throw error;
      if (!allowance.tryTake(label)) throw error;

      logger.warn(
        `Transient database error on ${label} (${describeError(error)}); ` +
          `retry ${retry + 1}/${MAX_TRANSIENT_RETRIES} in ${delayMs}ms`,
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/** Shared by background jobs' compare-and-set writes. */
const backgroundAllowance = new RetryAllowance();

export interface TransientRetryOptions {
  budgetMs?: number;
  allowance?: RetryAllowance;
}

/**
 * Runs a Prisma operation, retrying transient errors with exponential backoff
 * and jitter, within BACKGROUND_RETRY_BUDGET_MS and a retry allowance shared by
 * all callers. A failed request may still have been applied, so only wrap
 * writes that are safe to repeat (such as a compare-and-set `updateMany`).
 * Reads need no wrapper: the client extension already retries them.
 */
export function withTransientRetry<T>(
  operation: () => Promise<T>,
  label = 'database operation',
  options: TransientRetryOptions = {},
): Promise<T> {
  return retryScope.run(true, () =>
    runWithRetry(operation, {
      label,
      budgetMs: options.budgetMs ?? BACKGROUND_RETRY_BUDGET_MS,
      allowance: options.allowance ?? backgroundAllowance,
    }),
  );
}

interface QueryHookInternals {
  __internalParams?: { transaction?: unknown };
}

/** Inside a transaction one failed query aborts the whole unit; never replay it. */
function isInTransaction(params: unknown): boolean {
  const internal = (params as QueryHookInternals).__internalParams;
  return internal?.transaction !== undefined;
}

/**
 * Retries read queries on every model after a transient error (Accelerate 503
 * or Cloudflare 1102, retryable P6xxx codes, dropped connections), within a
 * total time budget and a retry allowance shared by the whole client. Writes,
 * queries inside a transaction and queries already under withTransientRetry
 * pass straight through. Give each client its own extension, so one backend's
 * outage does not use up another's allowance.
 */
export function createTransientRetryExtension(
  options: TransientRetryOptions = {},
) {
  const budgetMs = options.budgetMs ?? FOREGROUND_RETRY_BUDGET_MS;
  const allowance = options.allowance ?? new RetryAllowance();

  return Prisma.defineExtension({
    name: 'transient-retry',
    query: {
      $allModels: {
        $allOperations(params) {
          const { model, operation, args, query } = params;
          if (
            !RETRYABLE_OPERATIONS.has(operation) ||
            retryScope.getStore() ||
            isInTransaction(params)
          ) {
            return query(args);
          }
          return runWithRetry(() => query(args), {
            label: `${model}.${operation}`,
            budgetMs,
            allowance,
          });
        },
      },
    },
  });
}
