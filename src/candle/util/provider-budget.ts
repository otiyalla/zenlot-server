import { Injectable } from '@nestjs/common';
import { CandleSource } from '../interface/candle.interface';

/**
 * In-memory request budget + circuit breaker per upstream provider. The
 * read-through cache means most reads never hit a provider, but cold pairs can,
 * so we guard the free-tier daily quotas and back off when a provider returns
 * 429. State is per-instance (the deployment is a single EC2 box today); if it
 * ever scales horizontally this should move to Redis.
 */
interface BudgetState {
  /** Successful requests made in the current budget window. */
  count: number;
  /** Epoch ms when the daily counter resets. */
  resetAt: number;
  /** Epoch ms until which the provider is circuit-broken (0 = open). */
  blockedUntil: number;
  /** Consecutive non-rate-limit failures used for transient backoff. */
  consecutiveErrors: number;
}

/** Conservative free-tier daily ceilings; 0 = effectively uncapped (per-day). */
const DAILY_BUDGET: Record<CandleSource, number> = {
  massive: 0,
  twelvedata: 800,
  oanda: 0,
  'oanda-bid': 0,
};

const RATE_LIMIT_COOLDOWN_MS = 60 * 1000;
const ERROR_BACKOFF_BASE_MS = 1000;
const ERROR_BACKOFF_MAX_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

@Injectable()
export class ProviderBudget {
  private readonly state = new Map<CandleSource, BudgetState>();
  private readonly recent = new Map<CandleSource, number[]>();

  /** Requests made to a provider, successful or not, in the last minute. */
  callsInLastMinute(source: CandleSource, now: number = Date.now()): number {
    const calls = (this.recent.get(source) ?? []).filter(
      (at) => at > now - MINUTE_MS,
    );
    this.recent.set(source, calls);
    return calls.length;
  }

  private recordCall(source: CandleSource, now: number): void {
    this.callsInLastMinute(source, now);
    this.recent.get(source)?.push(now);
  }

  private get(source: CandleSource, now: number): BudgetState {
    let s = this.state.get(source);
    if (!s) {
      s = {
        count: 0,
        resetAt: now + DAY_MS,
        blockedUntil: 0,
        consecutiveErrors: 0,
      };
      this.state.set(source, s);
    }
    if (now >= s.resetAt) {
      s.count = 0;
      s.resetAt = now + DAY_MS;
    }
    return s;
  }

  /** Whether the provider may be called right now. */
  canUse(source: CandleSource, now: number = Date.now()): boolean {
    const s = this.get(source, now);
    if (s.blockedUntil > now) {
      return false;
    }
    const budget = DAILY_BUDGET[source];
    return budget === 0 || s.count < budget;
  }

  recordSuccess(source: CandleSource, now: number = Date.now()): void {
    this.recordCall(source, now);
    const s = this.get(source, now);
    s.count += 1;
    s.consecutiveErrors = 0;
    s.blockedUntil = 0;
  }

  recordFailure(
    source: CandleSource,
    rateLimited: boolean,
    now: number = Date.now(),
  ): void {
    this.recordCall(source, now);
    const s = this.get(source, now);
    if (rateLimited) {
      s.consecutiveErrors = 0;
      s.blockedUntil = now + RATE_LIMIT_COOLDOWN_MS;
      return;
    }
    s.consecutiveErrors += 1;
    const backoffMs = Math.min(
      ERROR_BACKOFF_BASE_MS * 2 ** (s.consecutiveErrors - 1),
      ERROR_BACKOFF_MAX_MS,
    );
    s.blockedUntil = now + backoffMs;
  }
}
