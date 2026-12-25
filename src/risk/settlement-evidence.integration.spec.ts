import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { DrawdownService } from './drawdown.service';
import { TradeLogService } from './trade-log.service';
import type { RiskCalculationService } from './risk-calculation.service';
import type { RateResolverService } from './rate-resolver.service';
import type { RiskProfileService } from './risk-profile.service';
import type { NotificationsService } from '../notifications/notifications.service';
import type { EvaluationService } from '../evaluation/evaluation.service';
import type { PostTradeGradingService } from '../evaluation/post-trade-grading.service';
import type { QuoteGateway } from '../quote/quote.gateway';
import type { Queue } from 'bullmq';

// Runs only against a disposable local PostgreSQL:
// SETTLEMENT_INTEGRATION=1 DATABASE_URL=postgresql://postgres:local_test_only@127.0.0.1:<port>/postgres
const localDb =
  /^postgresql:\/\/postgres:local_test_only@127\.0\.0\.1:\d+\/postgres$/.test(
    process.env.DATABASE_URL ?? '',
  );
const integration =
  process.env.SETTLEMENT_INTEGRATION === '1' && localDb
    ? describe
    : describe.skip;

integration('settlement evidence with disposable PostgreSQL (SCRUM-94)', () => {
  let db: PrismaService;
  let service: TradeLogService;

  beforeAll(() => {
    db = new PrismaService();
    const drawdown = new DrawdownService(db);
    service = new TradeLogService(
      db,
      {} as RiskCalculationService,
      {
        resolveExchangeRate: jest.fn().mockResolvedValue(1),
      } as unknown as RateResolverService,
      drawdown,
      {
        getProfile: jest.fn().mockResolvedValue({}),
      } as unknown as RiskProfileService,
      {
        notifyDrawdownBreach: jest.fn().mockResolvedValue(undefined),
      } as unknown as NotificationsService,
      {} as EvaluationService,
      {
        gradeClosedTrade: jest.fn().mockResolvedValue(undefined),
      } as unknown as PostTradeGradingService,
      { emitTradeClosed: jest.fn() } as unknown as QuoteGateway,
      { add: jest.fn() } as unknown as Queue,
    );
  });
  afterAll(async () => {
    if (db) await db.$disconnect();
  });

  async function setup(withProfile = true) {
    const user = await db.user.create({
      data: {
        email: `${randomUUID()}@example.test`,
        fname: 'Fixture',
        lname: 'Test',
        role: 'trader',
        password: 'not-a-real-password',
        language: 'en',
        tags: [],
        accountCurrency: 'USD',
        rules: {},
      },
    });
    if (withProfile) {
      await db.riskProfile.create({
        data: { userId: user.id, accountBalance: 10000 },
      });
    }
    const trade = await db.trade.create({
      data: {
        userId: user.id,
        symbol: 'EURUSD',
        entry: 1.1,
        lot: 0.2,
        pips: 50,
        execution: 'buy',
        accountCurrency: 'USD',
        exchangeRate: 1,
        rr: 1,
        risk: 100,
        reward: 100,
        tags: [],
        stopLoss: { value: 1.095, pips: 50 },
        takeProfit: { value: 1.105, pips: 50 },
      },
    });
    return { userId: user.id, tradeId: trade.id };
  }

  const balance = async (userId: string) => {
    const profile = await db.riskProfile.findUnique({ where: { userId } });
    const drawdown = await db.drawdownState.findUnique({ where: { userId } });
    return {
      profile: profile ? Number(profile.accountBalance) : null,
      drawdown: drawdown ? Number(drawdown.accountBalance) : null,
    };
  };

  it('records the applied delta on close and reverses exactly it on delete', async () => {
    const { userId, tradeId } = await setup();

    const closed = await service.closeTrade(userId, tradeId, 1.105);
    expect(closed.settlementState).toBe('verified_applied');
    expect(Number(closed.settledPnl)).toBe(100);
    expect(closed.settledCurrency).toBe('USD');
    expect(closed.settledBalanceEpoch).toBe(0);
    expect(await balance(userId)).toEqual({ profile: 10100, drawdown: 10100 });

    await expect(service.deleteTrade(userId, tradeId)).resolves.toEqual({
      deleted: true,
      balanceReversed: true,
      balanceReviewRequired: false,
    });
    expect(await balance(userId)).toEqual({ profile: 10000, drawdown: 10000 });
  });

  it('never reverses after a manual balance rebase', async () => {
    const { userId, tradeId } = await setup();
    await service.closeTrade(userId, tradeId, 1.105);
    await db.riskProfile.update({
      where: { userId },
      data: { accountBalance: 12000, balanceEpoch: { increment: 1 } },
    });

    await expect(service.deleteTrade(userId, tradeId)).resolves.toMatchObject({
      balanceReversed: false,
      balanceReviewRequired: true,
      balanceReviewReason: 'balance_rebased',
    });
    expect((await balance(userId)).profile).toBe(12000);
  });

  it('changes no balance when a trade that never settled is deleted', async () => {
    const { userId, tradeId } = await setup();
    // A historical import: closed, with broker P&L, never settled.
    await db.trade.update({
      where: { id: tradeId },
      data: {
        status: 'closed_in_profit',
        pnl: 250,
        settlementState: 'verified_not_applied',
      },
    });

    await expect(service.deleteTrade(userId, tradeId)).resolves.toMatchObject({
      balanceReversed: false,
      balanceReviewRequired: false,
    });
    expect((await balance(userId)).profile).toBe(10000);
  });

  it('flags a legacy settled close instead of guessing', async () => {
    const { userId, tradeId } = await setup();
    await db.trade.update({
      where: { id: tradeId },
      data: {
        status: 'closed_in_loss',
        pnl: -80,
        settlementState: 'legacy_unknown',
      },
    });

    await expect(service.deleteTrade(userId, tradeId)).resolves.toMatchObject({
      balanceReversed: false,
      balanceReviewRequired: true,
      balanceReviewReason: 'legacy_unknown',
    });
    expect((await balance(userId)).profile).toBe(10000);
  });
});
