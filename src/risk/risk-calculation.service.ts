import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { RiskProfileService } from './risk-profile.service';
import { PortfolioService } from './portfolio.service';
import { DrawdownService } from './drawdown.service';
import { RateResolverService } from './rate-resolver.service';
import {
  computeRiskCalculation,
  evaluateGovernance,
  GovernanceResult,
  RiskCalculation,
  RiskCalculationError,
  resolveLanguage,
  validateActiveTradeGeometry as validateEngineActiveTradeGeometry,
} from './engine';
import {
  ActiveTradeRiskView,
  executionToDirection,
  RiskCalculationView,
  toRiskCalculationView,
} from './risk.mapper';
import { CalculateRiskDto } from './dto/calculate-risk.dto';
import {
  assertAccountCurrencyMatches,
  canonicalAccountCurrency,
} from './account-currency-integrity';

export interface CalculateRiskResult {
  calculation: RiskCalculationView;
  governance: GovernanceResult;
}

@Injectable()
export class RiskCalculationService {
  private readonly logger = new Logger(RiskCalculationService.name);

  constructor(
    private readonly rateResolver: RateResolverService,
    private readonly riskProfileService: RiskProfileService,
    private readonly portfolioService: PortfolioService,
    private readonly drawdownService: DrawdownService,
  ) {}

  /**
   * Sizes a prospective trade and runs the deterministic governance check
   * against the user's live portfolio + drawdown state. AI coaching is absent
   * here (added async in a later PR). Governance messages are localized to the
   * user's language.
   */
  async calculate(
    userId: string,
    accountCurrency: string,
    dto: CalculateRiskDto,
    language: string = 'en',
  ): Promise<CalculateRiskResult> {
    const profile = await this.riskProfileService.getProfile(userId);
    assertAccountCurrencyMatches(profile.accountCurrency, accountCurrency);
    this.assertBalanceSet(profile.accountBalance);
    const { calculation, view } = await this.compute(
      accountCurrency,
      profile.accountBalance,
      profile.maxRiskPerTradePct,
      dto,
      'prospective',
    );
    const portfolio = await this.portfolioService.getSnapshot(
      userId,
      accountCurrency,
    );
    const drawdown = await this.drawdownService.getState(userId);
    const governance = evaluateGovernance(
      calculation,
      portfolio,
      drawdown,
      profile,
      resolveLanguage(language),
    );

    return { calculation: view, governance };
  }

  /**
   * Recomputes derived fields for an already-open position. Unlike prospective
   * sizing, an active position may move its stop to/beyond entry to lock profit.
   * Governance is intentionally not re-run because this does not add a position
   * to the portfolio.
   *
   * Monetary values stay in `tradeCurrency`, the currency the trade was opened
   * in. When the account now uses another currency, the balance is converted so
   * the percentage compares like with like. A failed conversion must not block
   * a protective stop, so the percentage is reported as null instead.
   */
  async calculateActiveTrade(
    userId: string,
    tradeCurrency: string,
    dto: CalculateRiskDto,
  ): Promise<ActiveTradeRiskView> {
    const profile = await this.riskProfileService.getProfile(userId);
    const sameCurrency =
      canonicalAccountCurrency(profile.accountCurrency) ===
      canonicalAccountCurrency(tradeCurrency);
    const holdsLot = typeof dto.lot === 'number' && dto.lot > 0;
    // Without a held lot the position is sized from the balance, so the balance
    // has to be usable.
    if (sameCurrency || !holdsLot) {
      this.assertBalanceSet(profile.accountBalance);
    }
    const balance = sameCurrency
      ? profile.accountBalance
      : await this.convertBalance(
          profile.accountBalance,
          profile.accountCurrency,
          tradeCurrency,
          holdsLot,
        );

    const { view } = await this.compute(
      tradeCurrency,
      // With a held lot only the percentage and the sizing advice depend on the
      // balance, and both are dropped below when it is unknown.
      balance ?? 1,
      profile.maxRiskPerTradePct,
      dto,
      'active',
    );
    const {
      maxCapitalExposure: _maxCapitalExposure,
      lotSize: _lotSize,
      recommendedLotSizeRounded: _recommendedLotSizeRounded,
      ...active
    } = view;
    // Zero exposure (a stop locking in profit) is 0% of any balance.
    return balance === null && active.actualCapitalExposure !== 0
      ? { ...active, capitalExposurePct: null }
      : active;
  }

  /** The balance in the trade's currency, or null when it can't be verified
   * and `optional` allows carrying on without it. */
  private async convertBalance(
    balance: number,
    from: string,
    to: string,
    optional: boolean,
  ): Promise<number | null> {
    if (!(balance > 0)) return null;
    try {
      return balance * (await this.rateResolver.resolveCurrencyRate(from, to));
    } catch (error) {
      if (!optional) throw error;
      // RateResolverService has already reported the provider failure.
      this.logger.warn(
        `No ${from}/${to} rate; leaving the exposure percentage unverified`,
      );
      return null;
    }
  }

  private assertBalanceSet(balance: number): void {
    if (!(balance > 0)) {
      throw new BadRequestException(
        'Set your account balance in your risk profile before calculating position size.',
      );
    }
  }

  validateActiveTradeGeometry(dto: CalculateRiskDto): void {
    try {
      validateEngineActiveTradeGeometry({
        direction: executionToDirection(dto.execution),
        entryPrice: dto.entry,
        stopPrice: dto.stopPrice,
        targetPrice: dto.targetPrice ?? null,
      });
    } catch (error) {
      if (error instanceof RiskCalculationError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }

  private async compute(
    currency: string,
    accountBalance: number,
    maxRiskPct: number,
    dto: CalculateRiskDto,
    context: 'prospective' | 'active',
  ) {
    const direction = executionToDirection(dto.execution);
    const exchangeRate = await this.rateResolver.resolveExchangeRate(
      dto.symbol,
      currency,
    );

    let calculation: RiskCalculation;
    try {
      calculation = computeRiskCalculation(
        {
          pair: dto.symbol.toUpperCase(),
          direction,
          entryPrice: dto.entry,
          stopPrice: dto.stopPrice,
          targetPrice: dto.targetPrice ?? null,
          accountBalance,
          maxRiskPct,
          exchangeRate,
          lot: dto.lot ?? null,
        },
        { context },
      );
    } catch (error) {
      if (error instanceof RiskCalculationError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }

    return {
      calculation,
      view: toRiskCalculationView(calculation, exchangeRate),
    };
  }
}
