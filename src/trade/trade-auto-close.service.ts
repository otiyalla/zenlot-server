import {
  canonicalAccountCurrency,
  lockAccountCurrency,
} from '../risk/account-currency-integrity';
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { isRegularlyClosed } from '../candle/util/gap-detection.util';
import { calculatedRate, isRecentPrice } from '../quote/calculated-rate';
import { QuoteGateway } from '../quote/quote.gateway';
import { QuoteService } from '../quote/quote.service';
import { DrawdownService } from '../risk/drawdown.service';
import { calculatePnL, calculateRMultiple } from '../risk/engine';
import { executionToDirection } from '../risk/risk.mapper';
import { NotificationsService } from '../notifications/notifications.service';
import { DrawdownPeriod } from '../notifications/notification.copy';
import { PostTradeGradingService } from '../evaluation/post-trade-grading.service';

export const TRADE_AUTO_CLOSE_QUEUE = 'trade-auto-close';
export const SCAN_OPEN_TRADES_JOB = 'scan-open-trades';
export const TRADE_SCAN_INTERVAL_MS = 300000;
/**
 * Calculated pairs take up to two calls each, so they are priced on every other
 * scan to stay within Twelve Data's daily limit. Half a scan of slack keeps a
 * scan that starts slightly early from being skipped.
 */
const CALCULATED_PAIR_WAIT_MS = 1.5 * TRADE_SCAN_INTERVAL_MS;

type Execution = 'buy' | 'sell';
type CloseReason = 'take_profit' | 'stop_loss';
type ClosedStatus = 'reached_tp' | 'reached_sl';

interface StoredTrade {
  id: string;
  userId: string;
  symbol: string;
  execution: string;
  entry: number;
  lot: number;
  accountCurrency: string;
  exchangeRate: number;
  stopLoss: unknown;
  takeProfit: unknown;
}

interface MonitoredTrade extends StoredTrade {
  symbol: string;
  execution: Execution;
  stopLossValue: number;
  takeProfitValue: number;
}

interface Trigger {
  price: number;
  reason: CloseReason;
  status: ClosedStatus;
}

interface BreachFlags {
  dailyBreached: boolean;
  weeklyBreached: boolean;
  monthlyBreached: boolean;
}

@Injectable()
export class TradeAutoCloseService implements OnModuleInit {
  private readonly logger = new Logger(TradeAutoCloseService.name);
  /** When each calculated pair was last checked without a failure. */
  private readonly calculatedPricedAt = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly quoteService: QuoteService,
    private readonly quoteGateway: QuoteGateway,
    private readonly drawdownService: DrawdownService,
    private readonly notifications: NotificationsService,
    private readonly postTradeGrading: PostTradeGradingService,
    @InjectQueue(TRADE_AUTO_CLOSE_QUEUE)
    private readonly autoCloseQueue: Queue,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.autoCloseQueue.add(
      SCAN_OPEN_TRADES_JOB,
      {},
      {
        jobId: SCAN_OPEN_TRADES_JOB,
        repeat: { every: TRADE_SCAN_INTERVAL_MS },
      },
    );
  }

  async scanOpenTrades(): Promise<void> {
    const openTrades = (await this.prisma.trade.findMany({
      where: { status: 'open' },
    })) as StoredTrade[];
    const tradesBySymbol = new Map<string, MonitoredTrade[]>();

    for (const trade of openTrades) {
      const monitoredTrade = this.toMonitoredTrade(trade);
      if (!monitoredTrade) {
        continue;
      }

      const trades = tradesBySymbol.get(monitoredTrade.symbol) ?? [];
      trades.push(monitoredTrade);
      tradesBySymbol.set(monitoredTrade.symbol, trades);
    }

    for (const [symbol, trades] of tradesBySymbol.entries()) {
      const calculated = calculatedRate(symbol) !== undefined;
      if (calculated) {
        const now = Date.now();
        const pricedAt = this.calculatedPricedAt.get(symbol) ?? -Infinity;
        if (now - pricedAt < CALCULATED_PAIR_WAIT_MS) continue;
        // There is no recent price to be had, so don't spend calls asking.
        if (isRegularlyClosed(symbol, now)) continue;
      }

      let price: number;
      try {
        const result = await this.quoteService.fxRate({
          base: symbol.substring(0, 3),
          quote: symbol.substring(3, 6),
        });
        price = result.price;
        if (!Number.isFinite(price) || price <= 0) {
          throw new Error(`Invalid price returned for ${symbol}`);
        }
        // The fallback providers don't say how old their prices are.
        if (calculated && !isRecentPrice(result.observedAt)) {
          throw new Error(`No recent price for ${symbol}`);
        }
        if (calculated) this.calculatedPricedAt.set(symbol, Date.now());
      } catch (error) {
        this.logger.error(
          `Unable to evaluate open trades for ${symbol}`,
          error,
        );
        Sentry.captureException(error, {
          extra: { symbol, context: 'TradeAutoCloseService.symbolQuote' },
        });
        continue;
      }

      for (const trade of trades) {
        const trigger = this.getTrigger(trade, price);
        if (trigger) {
          try {
            await this.closeTriggeredTrade(trade, trigger);
          } catch (tradeError) {
            // The trade is still open: check it again on the next scan.
            this.calculatedPricedAt.delete(symbol);
            this.logger.error(
              `Failed to auto-close trade ${trade.id}`,
              tradeError,
            );
            Sentry.captureException(tradeError, {
              extra: {
                tradeId: trade.id,
                context: 'TradeAutoCloseService.closeTriggeredTrade',
              },
            });
          }
        }
      }
    }
  }

  private toMonitoredTrade(trade: StoredTrade): MonitoredTrade | null {
    const symbol = trade.symbol?.trim().toUpperCase();
    if (!/^[A-Z]{6}$/.test(symbol)) {
      this.logger.warn(`Skipping trade ${trade.id}: invalid symbol`);
      return null;
    }

    const execution = trade.execution?.toLowerCase();
    if (execution !== 'buy' && execution !== 'sell') {
      this.logger.warn(`Skipping trade ${trade.id}: invalid execution`);
      return null;
    }

    const stopLossValue = this.readLevel(trade.stopLoss);
    const takeProfitValue = this.readLevel(trade.takeProfit);
    if (stopLossValue === null || takeProfitValue === null) {
      this.logger.warn(`Skipping trade ${trade.id}: invalid TP/SL level`);
      return null;
    }

    return {
      ...trade,
      symbol,
      execution,
      stopLossValue,
      takeProfitValue,
    };
  }

  private readLevel(level: unknown): number | null {
    if (
      typeof level !== 'object' ||
      level === null ||
      !('value' in level) ||
      typeof level.value !== 'number' ||
      !Number.isFinite(level.value)
    ) {
      return null;
    }
    return level.value;
  }

  private getTrigger(trade: MonitoredTrade, price: number): Trigger | null {
    if (trade.execution === 'buy') {
      if (trade.takeProfitValue > 0 && price >= trade.takeProfitValue) {
        return {
          price: trade.takeProfitValue,
          reason: 'take_profit',
          status: 'reached_tp',
        };
      }
      if (price <= trade.stopLossValue) {
        return {
          price: trade.stopLossValue,
          reason: 'stop_loss',
          status: 'reached_sl',
        };
      }
      return null;
    }

    if (trade.takeProfitValue > 0 && price <= trade.takeProfitValue) {
      return {
        price: trade.takeProfitValue,
        reason: 'take_profit',
        status: 'reached_tp',
      };
    }
    if (price >= trade.stopLossValue) {
      return {
        price: trade.stopLossValue,
        reason: 'stop_loss',
        status: 'reached_sl',
      };
    }
    return null;
  }
  private async closeTriggeredTrade(
    trade: MonitoredTrade,
    trigger: Trigger,
  ): Promise<void> {
    const closedExchangeRate = await this.getClosedExchangeRate(trade);
    const direction = executionToDirection(trade.execution);
    const pnl = calculatePnL({
      symbol: trade.symbol,
      entryPrice: trade.entry,
      exitPrice: trigger.price,
      lotSize: trade.lot,
      direction,
      exchangeRate: closedExchangeRate,
    });
    // calculateRMultiple throws when entry === stop; tolerate that in the job.
    const rMultiple =
      trade.entry !== trade.stopLossValue
        ? calculateRMultiple(
            trade.entry,
            trigger.price,
            trade.stopLossValue,
            direction,
          )
        : null;

    const occurredAt = new Date();
    const settlement = await this.prisma.$transaction(async (tx) => {
      const { accountCurrency } = await lockAccountCurrency(tx, trade.userId);
      const balanceReviewRequired =
        canonicalAccountCurrency(accountCurrency) !==
        canonicalAccountCurrency(trade.accountCurrency);
      const { count } = await tx.trade.updateMany({
        where: { id: trade.id, status: 'open' },
        data: {
          closedAt: occurredAt,
          closedPrice: trigger.price,
          closedReason: trigger.reason,
          closedExchangeRate,
          isAutoClosed: true,
          status: trigger.status,
          pnl,
          rMultiple,
          balanceReviewRequired,
        },
      });
      if (count === 0) {
        return null;
      }
      if (balanceReviewRequired) return { before: null, after: null };
      // Snapshot the circuit-breaker flags before settlement so we can tell which
      // (if any) this close newly tripped, then push a drawdown alert for those.
      const before = await tx.drawdownState.findUnique({
        where: { userId: trade.userId },
        select: {
          dailyBreached: true,
          weeklyBreached: true,
          monthlyBreached: true,
        },
      });
      // Reflect the realized PnL on the account balance + drawdown (no-op if the
      // user has no risk profile). Atomic with the trade close.
      await this.drawdownService.settleRealizedPnL(tx, trade.userId, pnl);
      const after = await tx.drawdownState.findUnique({
        where: { userId: trade.userId },
        select: {
          dailyBreached: true,
          weeklyBreached: true,
          monthlyBreached: true,
          lastResetLocalDate: true,
          updatedAt: true,
        },
      });
      return { before, after };
    });

    if (!settlement) {
      return;
    }

    // The committed event can be recorded even if the trade is deleted before
    // read-back. Its message stays in the inbox; the missing detail hides its CTA.
    // Best-effort: no notification failure can block the close.
    void this.notifications.notifyTradeClosed(trade.userId, {
      tradeId: trade.id,
      symbol: trade.symbol,
      pnl: pnl ?? 0,
      accountCurrency: trade.accountCurrency,
      closedReason: trigger.status,
      occurredAt,
    });

    // Push: drawdown circuit breaker(s) this close newly tripped.
    for (const period of this.newlyBreachedPeriods(
      settlement.before,
      settlement.after,
    )) {
      if (settlement.after) {
        void this.notifications.notifyDrawdownBreach(
          trade.userId,
          period,
          settlement.after.updatedAt,
          settlement.after.lastResetLocalDate,
        );
      }
    }

    const updatedTrade = await this.prisma.trade.findUnique({
      where: { id: trade.id },
    });
    if (!updatedTrade) {
      this.logger.warn(
        `Closed trade ${trade.id} no longer exists for trade history update`,
      );
      return;
    }

    this.quoteGateway.emitTradeClosed(trade.userId, updatedTrade);

    // Phase 2 post-trade grading (spec Sections 6 & 7). Runs AFTER the close
    // transaction has committed and is fully best-effort — never affects the
    // auto-close. Load the user's preferred language so coaching is localised.
    const userLanguage = await this.prisma.user
      .findUnique({ where: { id: trade.userId }, select: { language: true } })
      .then((u) => u?.language ?? 'en')
      .catch(() => 'en');
    void this.postTradeGrading
      .gradeClosedTrade(trade.userId, trade.id, userLanguage)
      .catch(() => undefined);
  }

  /** Periods whose breach flag flipped false→true between two snapshots. */
  private newlyBreachedPeriods(
    before: BreachFlags | null,
    after: BreachFlags | null,
  ): DrawdownPeriod[] {
    if (!after) return [];
    const periods: DrawdownPeriod[] = [];
    if (after.dailyBreached && !before?.dailyBreached) periods.push('daily');
    if (after.weeklyBreached && !before?.weeklyBreached) periods.push('weekly');
    if (after.monthlyBreached && !before?.monthlyBreached) {
      periods.push('monthly');
    }
    return periods;
  }

  private async getClosedExchangeRate(trade: MonitoredTrade): Promise<number> {
    const quoteCurrency = trade.symbol.substring(3, 6);
    const accountCurrency = trade.accountCurrency?.trim().toUpperCase();
    if (quoteCurrency === accountCurrency) {
      return 1;
    }

    try {
      const { price } = await this.quoteService.fxRate({
        base: quoteCurrency,
        quote: accountCurrency,
      });
      if (!Number.isFinite(price) || price <= 0) {
        throw new Error('Invalid closing exchange rate returned');
      }
      return price;
    } catch (error) {
      this.logger.warn(
        `Unable to fetch closing exchange rate for trade ${trade.id}; using entry rate`,
      );
      Sentry.captureException(error, {
        extra: {
          tradeId: trade.id,
          context: 'TradeAutoCloseService.exchangeRate',
        },
      });
      return trade.exchangeRate;
    }
  }
}
