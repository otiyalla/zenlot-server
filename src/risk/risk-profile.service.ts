import {
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { Prisma, riskProfile } from '../../prisma/generated/prisma/client';
import { UpdateRiskProfileDto } from './dto/update-risk-profile.dto';
import { DrawdownService } from './drawdown.service';
import {
  assertAccountCurrencyMatches,
  lockAccountCurrency,
} from './account-currency-integrity';

const toNumber = (value: number | { toString(): string }): number =>
  typeof value === 'number' ? value : Number(value.toString());

const roundCurrency = (value: number): number =>
  Math.round((value + Number.EPSILON) * 100) / 100;

/**
 * Plain scalar patch shared by the upsert's `update` and `create` branches.
 * Concrete primitives (not Prisma field-update operations) so the same object
 * satisfies both input types.
 */
type RiskProfileScalarPatch = Partial<{
  maxRiskPerTradePct: number;
  maxPortfolioExposurePct: number;
  maxDailyDrawdownPct: number;
  maxWeeklyDrawdownPct: number;
  maxMonthlyDrawdownPct: number;
  maxOpenTrades: number;
  maxCorrelatedExposure: number;
  accountBalance: number;
  lastBalanceSetAt: Date;
  lastBalanceSource: string;
  overrideMode: string;
}>;

/**
 * A risk profile as returned to clients. Mirrors the stored row plus
 * `accountCurrency`, which is the single source of truth on the `user` record
 * (kept off the profile table to avoid drift — spec Phase 1 RiskProfile).
 */
export interface RiskProfileResponse extends Omit<
  riskProfile,
  'accountBalance'
> {
  accountBalance: number;
  accountCurrency: string;
}

function toRiskProfileResponse(
  profile: riskProfile,
  accountCurrency: string,
): RiskProfileResponse {
  return {
    ...profile,
    accountBalance: toNumber(profile.accountBalance),
    accountCurrency,
  };
}

@Injectable()
export class RiskProfileService {
  private readonly logger = new Logger(RiskProfileService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly drawdownService: DrawdownService,
  ) {}

  /**
   * Returns the user's risk profile, lazily creating one with the spec's
   * conservative defaults on first access (1% / 3% / 5% / 8% / 10% / 5 / 6%).
   */
  async getProfile(
    userId: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<RiskProfileResponse> {
    const profile = await db.riskProfile.upsert({
      where: { userId },
      update: {},
      create: { userId },
      include: { user: { select: { accountCurrency: true } } },
    });
    const { user, ...row } = profile;
    return toRiskProfileResponse(row, user.accountCurrency);
  }

  /**
   * Patches the user's risk governance rules. Setting `accountBalance` is treated
   * as an explicit manual reconciliation, so `lastBalanceSource` is stamped
   * 'manual' and `lastBalanceSetAt` is refreshed (spec Section 11.2).
   */
  async updateProfile(
    userId: string,
    dto: UpdateRiskProfileDto,
    accountCurrency: string,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<RiskProfileResponse> {
    const {
      expectedAccountCurrency,
      expectedAccountBalance,
      ...updatedFields
    } = dto;
    const data: RiskProfileScalarPatch = {};

    if (dto.maxRiskPerTradePct !== undefined)
      data.maxRiskPerTradePct = dto.maxRiskPerTradePct;
    if (dto.maxPortfolioExposurePct !== undefined)
      data.maxPortfolioExposurePct = dto.maxPortfolioExposurePct;
    if (dto.maxDailyDrawdownPct !== undefined)
      data.maxDailyDrawdownPct = dto.maxDailyDrawdownPct;
    if (dto.maxWeeklyDrawdownPct !== undefined)
      data.maxWeeklyDrawdownPct = dto.maxWeeklyDrawdownPct;
    if (dto.maxMonthlyDrawdownPct !== undefined)
      data.maxMonthlyDrawdownPct = dto.maxMonthlyDrawdownPct;
    if (dto.maxOpenTrades !== undefined) data.maxOpenTrades = dto.maxOpenTrades;
    if (dto.maxCorrelatedExposure !== undefined)
      data.maxCorrelatedExposure = dto.maxCorrelatedExposure;
    if (dto.overrideMode !== undefined) data.overrideMode = dto.overrideMode;
    const balanceChanged = dto.accountBalance !== undefined;
    if (balanceChanged) {
      data.accountBalance = roundCurrency(dto.accountBalance as number);
      data.lastBalanceSetAt = new Date();
      data.lastBalanceSource = 'manual';
      const missing = Object.entries({
        expectedAccountCurrency,
        expectedAccountBalance,
      })
        .filter(([, value]) => value === undefined)
        .map(([field]) => field);
      if (missing.length > 0) {
        this.handleMissingBalancePreconditions(missing, userId, userAgent);
      }
    }

    // Circuit-breaker breaches are sticky until the period reset, so changing a
    // drawdown limit must re-evaluate the corresponding flag against the new
    // limit — otherwise raising a limit leaves a trade blocked by a breach that
    // no longer applies (SCRUM-53).
    const drawdownLimitsChanged =
      dto.maxDailyDrawdownPct !== undefined ||
      dto.maxWeeklyDrawdownPct !== undefined ||
      dto.maxMonthlyDrawdownPct !== undefined;

    // When the balance is manually reconciled we must keep the drawdown row's
    // running balance in lock-step with the profile — otherwise the Drawdown
    // screen (which reads drawdownState, seeded once and only moved by realized
    // PnL) shows a stale value. Do both writes in one transaction so they never
    // diverge.
    const profile = await this.prisma.$transaction(async (tx) => {
      // A balance submitted concurrently with a currency change must not
      // be silently interpreted in the new currency.
      if (balanceChanged) {
        const current = await lockAccountCurrency(tx, userId);
        assertAccountCurrencyMatches(current.accountCurrency, accountCurrency);
        // The current request may have authenticated after a currency change
        // even though the user's balance draft was entered before it.
        if (expectedAccountCurrency !== undefined) {
          assertAccountCurrencyMatches(
            current.accountCurrency,
            expectedAccountCurrency,
          );
        }
        if (expectedAccountBalance !== undefined) {
          await this.assertBalanceUnchanged(tx, userId, expectedAccountBalance);
        }
      }
      const updated = await tx.riskProfile.upsert({
        where: { userId },
        // A manual balance is a rebase: settlements applied before it can no
        // longer be reversed safely by a later delete (SCRUM-94).
        update: balanceChanged
          ? { ...data, balanceEpoch: { increment: 1 } }
          : data,
        create: { userId, ...data },
        include: { user: { select: { accountCurrency: true } } },
      });
      if (balanceChanged) {
        await this.drawdownService.setManualBalance(
          tx,
          userId,
          data.accountBalance as number,
        );
      }
      if (drawdownLimitsChanged) {
        await this.drawdownService.reconcileBreachFlags(tx, userId, {
          maxDailyDrawdownPct: dto.maxDailyDrawdownPct,
          maxWeeklyDrawdownPct: dto.maxWeeklyDrawdownPct,
          maxMonthlyDrawdownPct: dto.maxMonthlyDrawdownPct,
        });
      }
      return updated;
    });

    try {
      await this.auditService.log({
        userId,
        action: 'RISK_PROFILE_UPDATED',
        resource: 'riskProfile',
        resourceId: userId,
        changes: { updated: updatedFields },
        ipAddress,
        userAgent,
      });
    } catch (error) {
      // Audit must never block the update.
      this.logger.error('Risk profile audit logging failed', error);
      Sentry.captureException(error, {
        extra: { userId, context: 'updateProfile' },
      });
    }

    const { user, ...row } = profile;
    return toRiskProfileResponse(row, user.accountCurrency);
  }

  /**
   * Installed app versions from before the preconditions existed can't say
   * which currency a balance was typed in, or which saved balance it replaces.
   * They keep working, with a warning so their remaining use can be measured,
   * until RISK_BALANCE_PRECONDITION_REQUIRED is turned on (see
   * docs/RISK_ACCOUNT_CURRENCY.md). Then both are required.
   */
  private handleMissingBalancePreconditions(
    missing: string[],
    userId: string,
    userAgent?: string,
  ): void {
    if (process.env.RISK_BALANCE_PRECONDITION_REQUIRED === 'true') {
      throw new HttpException(
        {
          code: 'ACCOUNT_BALANCE_PRECONDITION_REQUIRED',
          message: 'Update Zenlot to change your account balance.',
        },
        HttpStatus.PRECONDITION_REQUIRED,
      );
    }
    this.logger.warn(
      `Balance written without ${missing.join(' and ')} (user ${userId}, ${userAgent ?? 'unknown client'})`,
    );
  }

  /** Settlement takes the same user lock, so a trade that closed after the
   * draft was started is always visible here. */
  private async assertBalanceUnchanged(
    tx: Prisma.TransactionClient,
    userId: string,
    expectedBalance: number,
  ): Promise<void> {
    const saved = await tx.riskProfile.findUnique({
      where: { userId },
      select: { accountBalance: true },
    });
    const savedBalance = roundCurrency(toNumber(saved?.accountBalance ?? 0));
    if (savedBalance !== roundCurrency(expectedBalance)) {
      throw new ConflictException({
        code: 'ACCOUNT_BALANCE_CHANGED',
        message:
          'Your account balance changed. Refresh and check the amount before saving.',
      });
    }
  }
}
