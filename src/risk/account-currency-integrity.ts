import { ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '../../prisma/generated/prisma/client';

export const canonicalAccountCurrency = (currency: string): string =>
  currency.trim().toUpperCase();

export function assertAccountCurrencyMatches(
  currentCurrency: string,
  expectedCurrency: string,
): void {
  if (
    canonicalAccountCurrency(currentCurrency) !==
    canonicalAccountCurrency(expectedCurrency)
  ) {
    throw new ConflictException({
      code: 'ACCOUNT_CURRENCY_CHANGED',
      message: 'Your account currency changed. Refresh and try again.',
    });
  }
}

/** All writes that can establish a monetary state or change its currency
 * take this same user-row lock before touching risk profile or trade rows. */
export async function lockAccountCurrency(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<{ accountCurrency: string }> {
  const [account] = await tx.$queryRaw<{ accountCurrency: string }[]>`
    SELECT "accountCurrency"
    FROM "user" WHERE "id" = ${userId} FOR NO KEY UPDATE
  `;
  if (!account) throw new NotFoundException('User not found');
  return account;
}

/** Keep historical trade amounts in their recorded currency. A profile edit
 * is not a conversion, and existing currency data must not be relabelled. */
export async function assertNoMonetaryHistory(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  const [state] = await tx.$queryRaw<{ hasHistory: boolean }[]>`
    SELECT (
      EXISTS (SELECT 1 FROM "trade" WHERE "userId" = ${userId})
      OR EXISTS (
        SELECT 1 FROM "riskProfile"
        WHERE "userId" = ${userId} AND "accountBalance" <> 0
      )
      OR EXISTS (
        SELECT 1 FROM "drawdownState" WHERE "userId" = ${userId}
          AND ("accountBalance" <> 0 OR "peakBalance" <> 0
            OR "dailyOpenBalance" <> 0 OR "weeklyOpenBalance" <> 0
            OR "monthlyOpenBalance" <> 0)
      )
    ) AS "hasHistory"
  `;
  if (state?.hasHistory !== false) {
    throw new ConflictException({
      code: 'ACCOUNT_CURRENCY_LOCKED',
      message:
        'You can’t change account currency after setting a risk balance or recording a trade. Contact support if your currency needs to be corrected.',
    });
  }
}
