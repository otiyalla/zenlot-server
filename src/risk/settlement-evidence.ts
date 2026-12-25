import type { Prisma } from '../../prisma/generated/prisma/client';
import { canonicalAccountCurrency } from './account-currency-integrity';

/**
 * Settlement evidence (SCRUM-94). A trade records exactly what its close
 * applied to the live balance, in the same transaction as the balance change,
 * so a later delete reverses that amount and nothing else.
 *
 * - `verified_applied`: `settledPnl` was added to the balance in
 *   `settledCurrency` during balance epoch `settledBalanceEpoch`.
 * - `verified_not_applied`: the close provably changed no balance (no risk
 *   profile, currency mismatch, no computable P&L, neutral close, or a
 *   historical import).
 * - `legacy_unknown`: closed before evidence existed; whether (and how much)
 *   reached the balance cannot be proven, so it is never reversed blindly.
 */
export const SETTLEMENT_STATES = {
  applied: 'verified_applied',
  notApplied: 'verified_not_applied',
  legacyUnknown: 'legacy_unknown',
} as const;

export type SettlementState =
  (typeof SETTLEMENT_STATES)[keyof typeof SETTLEMENT_STATES];

/** What {@link DrawdownService#settleRealizedPnL} actually applied. */
export interface AppliedSettlement {
  /** The exact rounded delta added to the balance (may be a verified 0). */
  appliedPnl: number;
  /** riskProfile.balanceEpoch the delta was applied in. */
  balanceEpoch: number;
}

/** Fields written by the close claim before any balance is touched. If the
 * close then settles, {@link recordAppliedSettlement} overwrites them inside
 * the same transaction. */
export const NOT_APPLIED_EVIDENCE = {
  settlementState: SETTLEMENT_STATES.notApplied,
  settledPnl: null,
  settledCurrency: null,
  settledAt: null,
  settledBalanceEpoch: null,
} as const;

/** Writes verified evidence after a successful settlement. A missing result
 * (no risk profile) leaves the claim's `verified_not_applied` evidence. */
export async function recordAppliedSettlement(
  tx: Prisma.TransactionClient,
  tradeId: string,
  applied: AppliedSettlement | null | undefined,
  currency: string,
): Promise<void> {
  if (!applied) return;
  await tx.trade.update({
    where: { id: tradeId },
    data: {
      settlementState: SETTLEMENT_STATES.applied,
      settledPnl: applied.appliedPnl,
      settledCurrency: canonicalAccountCurrency(currency),
      settledAt: new Date(),
      settledBalanceEpoch: applied.balanceEpoch,
    },
  });
}

export type ReversalDecision =
  | { kind: 'none' }
  | { kind: 'reverse'; amount: number }
  | { kind: 'review'; reason: ReversalReviewReason };

export type ReversalReviewReason =
  | 'legacy_unknown'
  | 'no_risk_profile'
  | 'currency_changed'
  | 'balance_rebased';

interface DeletedTradeEvidence {
  settlementState: string | null;
  settledPnl: { toString(): string } | number | null;
  settledCurrency: string | null;
  settledBalanceEpoch: number | null;
  pnl: number | null;
}

/**
 * Decides what deleting a trade may do to the live balance. Only a verified,
 * non-zero `settledPnl` in the current currency and balance epoch is reversed.
 * Anything that may have touched the balance but cannot be proven is flagged
 * for the user to review instead of guessed. `pnl` is never reversed.
 */
export function decideReversal(
  deleted: DeletedTradeEvidence,
  current: { accountCurrency: string; balanceEpoch: number | null },
): ReversalDecision {
  if (deleted.settlementState === SETTLEMENT_STATES.legacyUnknown) {
    return deleted.pnl
      ? { kind: 'review', reason: 'legacy_unknown' }
      : { kind: 'none' };
  }
  if (deleted.settlementState !== SETTLEMENT_STATES.applied) {
    return { kind: 'none' };
  }
  const amount =
    deleted.settledPnl === null ? 0 : Number(deleted.settledPnl.toString());
  if (!Number.isFinite(amount) || amount === 0) return { kind: 'none' };
  if (current.balanceEpoch === null) {
    return { kind: 'review', reason: 'no_risk_profile' };
  }
  if (
    !deleted.settledCurrency ||
    canonicalAccountCurrency(deleted.settledCurrency) !==
      canonicalAccountCurrency(current.accountCurrency)
  ) {
    return { kind: 'review', reason: 'currency_changed' };
  }
  if (deleted.settledBalanceEpoch !== current.balanceEpoch) {
    return { kind: 'review', reason: 'balance_rebased' };
  }
  return { kind: 'reverse', amount };
}
