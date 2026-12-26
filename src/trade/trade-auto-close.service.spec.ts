import { Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { QuoteGateway } from '../quote/quote.gateway';
import { QuoteService } from '../quote/quote.service';
import { DrawdownService } from '../risk/drawdown.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PostTradeGradingService } from '../evaluation/post-trade-grading.service';
import {
  SCAN_OPEN_TRADES_JOB,
  TRADE_SCAN_INTERVAL_MS,
  TradeAutoCloseService,
} from './trade-auto-close.service';

type OpenTradeFixture = {
  id: string;
  userId: string;
  symbol: string;
  execution: string;
  entry: number;
  lot: number;
  accountCurrency: string;
  exchangeRate: number;
  stopLoss: { value: number; pips: number };
  takeProfit: { value: number; pips: number };
};

type TradeUpdateArg = {
  where: { id: string; status: string };
  data: {
    closedAt: Date;
    closedExchangeRate: number;
    closedPrice: number;
    closedReason: string;
    isAutoClosed: boolean;
    status: string;
    pnl: number;
    rMultiple: number | null;
  };
};

describe('TradeAutoCloseService', () => {
  const openTrade: OpenTradeFixture = {
    id: 'trade-1',
    userId: 'user-1',
    symbol: 'EURUSD',
    execution: 'buy',
    entry: 1.1,
    lot: 0.2,
    accountCurrency: 'USD',
    exchangeRate: 1.1,
    stopLoss: { value: 1.09, pips: 10 },
    takeProfit: { value: 1.11, pips: 10 },
  };

  const createSubject = (
    trades: OpenTradeFixture[] = [openTrade],
    accountCurrency = trades[0]?.accountCurrency ?? 'USD',
    drawdownFindUnique?: jest.Mock,
  ) => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ language: 'en' }) },
      trade: {
        findMany: jest.fn().mockResolvedValue(trades),
        // updateMany runs inside $transaction; expose the same mock on prisma
        // so existing assertions on prisma.trade.updateMany keep working.
        updateMany,
        findUnique: jest.fn().mockImplementation(() => {
          const close = updateMany.mock.lastCall?.[0] as
            | { data?: Record<string, unknown> }
            | undefined;
          return Promise.resolve({
            ...trades[0],
            status: 'reached_tp',
            ...(close?.data ?? {}),
          });
        }),
      },
      $transaction: jest.fn((cb: (tx: unknown) => unknown) =>
        cb({
          $queryRaw: jest.fn().mockResolvedValue([{ accountCurrency }]),
          trade: { updateMany },
          // The auto-close path snapshots breach flags before/after settlement
          // to detect newly tripped circuit breakers for a drawdown push.
          drawdownState: {
            findUnique:
              drawdownFindUnique ??
              jest.fn().mockResolvedValue({
                dailyBreached: false,
                weeklyBreached: false,
                monthlyBreached: false,
              }),
          },
        }),
      ),
    };
    const quoteService = {
      fxRate: jest.fn(),
    };
    const gateway = {
      emitTradeClosed: jest.fn(),
    };
    const drawdown = {
      settleRealizedPnL: jest.fn().mockResolvedValue(undefined),
    };
    const notifications = {
      notifyTradeClosed: jest.fn().mockResolvedValue(undefined),
      notifyDrawdownBreach: jest.fn().mockResolvedValue(undefined),
    };
    const queue = {
      add: jest.fn(),
    };
    const postTradeGrading = {
      gradeClosedTrade: jest.fn().mockResolvedValue(undefined),
    };
    const service = new TradeAutoCloseService(
      prisma as unknown as PrismaService,
      quoteService as unknown as QuoteService,
      gateway as unknown as QuoteGateway,
      drawdown as unknown as DrawdownService,
      notifications as unknown as NotificationsService,
      postTradeGrading as unknown as PostTradeGradingService,
      queue as unknown as Queue,
    );

    return {
      drawdown,
      gateway,
      notifications,
      postTradeGrading,
      prisma,
      queue,
      quoteService,
      service,
    };
  };

  const getLastUpdateArg = (updateMany: jest.Mock): TradeUpdateArg => {
    const calls = updateMany.mock.calls as Array<[TradeUpdateArg]>;
    const call = calls.at(-1)?.[0];
    if (!call) {
      throw new Error('updateMany was not called');
    }
    return call;
  };

  it('registers one five-minute scan job at initialization', async () => {
    const { queue, service } = createSubject();

    await service.onModuleInit();

    expect(queue.add).toHaveBeenCalledWith(
      SCAN_OPEN_TRADES_JOB,
      {},
      {
        jobId: SCAN_OPEN_TRADES_JOB,
        repeat: { every: TRADE_SCAN_INTERVAL_MS },
      },
    );
  });

  it.each([
    ['buy', 1.11, 'reached_tp', 'take_profit', 1.11],
    ['buy', 1.12, 'reached_tp', 'take_profit', 1.11],
    ['buy', 1.09, 'reached_sl', 'stop_loss', 1.09],
    ['buy', 1.08, 'reached_sl', 'stop_loss', 1.09],
    ['sell', 1.09, 'reached_tp', 'take_profit', 1.09],
    ['sell', 1.08, 'reached_tp', 'take_profit', 1.09],
    ['sell', 1.11, 'reached_sl', 'stop_loss', 1.11],
    ['sell', 1.12, 'reached_sl', 'stop_loss', 1.11],
  ])(
    'closes a %s trade at its configured boundary for observed price %s',
    async (execution, observedPrice, status, reason, closedPrice) => {
      const levels: OpenTradeFixture =
        execution === 'buy'
          ? openTrade
          : {
              ...openTrade,
              execution: 'sell',
              stopLoss: { value: 1.11, pips: 10 },
              takeProfit: { value: 1.09, pips: 10 },
            };
      const { gateway, prisma, quoteService, service } = createSubject([
        levels,
      ]);
      quoteService.fxRate.mockResolvedValue({ price: observedPrice });

      await service.scanOpenTrades();

      const updateArg = getLastUpdateArg(prisma.trade.updateMany);
      expect(updateArg.where).toEqual({ id: 'trade-1', status: 'open' });
      expect(updateArg.data.closedAt).toBeInstanceOf(Date);
      expect(updateArg.data.closedExchangeRate).toBe(1);
      expect(updateArg.data.closedPrice).toBe(closedPrice);
      expect(updateArg.data.closedReason).toBe(reason);
      expect(updateArg.data.isAutoClosed).toBe(true);
      expect(updateArg.data.status).toBe(status);
      expect(gateway.emitTradeClosed).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({ id: 'trade-1', status }),
      );
    },
  );

  it('records PnL/R-multiple and settles balance + drawdown on close', async () => {
    const { drawdown, prisma, quoteService, service } = createSubject();
    quoteService.fxRate.mockResolvedValue({ price: 1.11 }); // buy TP hit

    await service.scanOpenTrades();

    const data = getLastUpdateArg(prisma.trade.updateMany).data;
    // entry 1.10 → exit 1.11, lot 0.2, forex contract 100000, rate 1 → +200
    expect(data.pnl).toBeCloseTo(200, 6);
    // R = (1.11-1.10)/(1.10-1.09) = 1
    expect(data.rMultiple).toBeCloseTo(1, 6);
    expect(drawdown.settleRealizedPnL).toHaveBeenCalledWith(
      expect.anything(),
      'user-1',
      expect.closeTo(200, 6),
    );
  });

  it('auto-closes a CAD trade without updating a USD ledger', async () => {
    const { drawdown, gateway, prisma, quoteService, service } = createSubject(
      [{ ...openTrade, accountCurrency: 'CAD' }],
      'USD',
    );
    quoteService.fxRate
      .mockResolvedValueOnce({ price: 1.11 })
      .mockResolvedValueOnce({ price: 1.35 });

    await service.scanOpenTrades();

    expect(quoteService.fxRate).toHaveBeenCalledWith({
      base: 'USD',
      quote: 'CAD',
    });
    expect(getLastUpdateArg(prisma.trade.updateMany).data).toMatchObject({
      balanceReviewRequired: true,
      closedExchangeRate: 1.35,
      pnl: expect.closeTo(270, 6),
    });
    expect(drawdown.settleRealizedPnL).not.toHaveBeenCalled();
    expect(gateway.emitTradeClosed).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ balanceReviewRequired: true }),
    );
  });

  it.each([
    ['buy', 1.105, 1.12, 1.104],
    ['sell', 1.095, 1.08, 1.096],
  ] as const)(
    'auto-closes a %s profit-lock stop with positive PnL',
    async (execution, stopPrice, targetPrice, observedPrice) => {
      const { prisma, quoteService, service } = createSubject([
        {
          ...openTrade,
          execution,
          stopLoss: { value: stopPrice, pips: 50 },
          takeProfit: { value: targetPrice, pips: 200 },
        },
      ]);
      quoteService.fxRate.mockResolvedValue({ price: observedPrice });

      await service.scanOpenTrades();

      const data = getLastUpdateArg(prisma.trade.updateMany).data;
      expect(data.closedPrice).toBe(stopPrice);
      expect(data.closedReason).toBe('stop_loss');
      expect(data.status).toBe('reached_sl');
      expect(data.pnl).toBeCloseTo(100, 6);
      // R currently uses the active stop as its denominator.
      expect(data.rMultiple).toBeCloseTo(1, 6);
    },
  );

  it('requests a symbol quote once in entry orientation and leaves untriggered trades open', async () => {
    const secondTrade = { ...openTrade, id: 'trade-2' };
    const { prisma, quoteService, service } = createSubject([
      openTrade,
      secondTrade,
    ]);
    quoteService.fxRate.mockResolvedValue({ price: 1.1 });

    await service.scanOpenTrades();

    expect(quoteService.fxRate).toHaveBeenCalledTimes(1);
    expect(quoteService.fxRate).toHaveBeenCalledWith({
      base: 'EUR',
      quote: 'USD',
    });
    expect(prisma.trade.updateMany).not.toHaveBeenCalled();
  });

  it('skips trades with malformed levels or unsupported executions', async () => {
    const { prisma, quoteService, service } = createSubject([
      {
        ...openTrade,
        id: 'bad-level',
        stopLoss: { value: 'bad', pips: 0 },
      } as unknown as OpenTradeFixture,
      { ...openTrade, id: 'bad-side', execution: 'limit' },
    ]);

    await service.scanOpenTrades();

    expect(quoteService.fxRate).not.toHaveBeenCalled();
    expect(prisma.trade.updateMany).not.toHaveBeenCalled();
  });

  it('does not retrieve or emit when another worker already closed the trade', async () => {
    const { gateway, prisma, quoteService, service } = createSubject();
    quoteService.fxRate.mockResolvedValue({ price: 1.11 });
    prisma.trade.updateMany.mockResolvedValue({ count: 0 });

    await service.scanOpenTrades();

    expect(prisma.trade.findUnique).not.toHaveBeenCalled();
    expect(gateway.emitTradeClosed).not.toHaveBeenCalled();
  });

  it('timestamps an automatic drawdown breach from the persisted settlement, not the close time', async () => {
    const settlementAt = new Date('2026-12-09T12:00:05Z');
    const drawdownFindUnique = jest
      .fn()
      .mockResolvedValueOnce({
        dailyBreached: false,
        weeklyBreached: false,
        monthlyBreached: false,
      })
      .mockResolvedValueOnce({
        dailyBreached: true,
        weeklyBreached: false,
        monthlyBreached: false,
        lastResetLocalDate: '2026-12-09',
        updatedAt: settlementAt,
      });
    const { service, quoteService, notifications } = createSubject(
      [openTrade],
      'USD',
      drawdownFindUnique,
    );
    quoteService.fxRate.mockResolvedValue({ price: 1.09 });
    await service.scanOpenTrades();
    expect(notifications.notifyDrawdownBreach).toHaveBeenCalledWith(
      'user-1',
      'daily',
      settlementAt,
      '2026-12-09',
    );
    expect(notifications.notifyTradeClosed).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ occurredAt: expect.any(Date) }),
    );
  });

  it('records a committed closure even if the trade disappears before readback', async () => {
    const { prisma, quoteService, service, notifications, gateway } =
      createSubject();
    quoteService.fxRate.mockResolvedValue({ price: 1.11 });
    prisma.trade.findUnique.mockResolvedValueOnce(null as never);
    await service.scanOpenTrades();
    expect(notifications.notifyTradeClosed).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        tradeId: 'trade-1',
        occurredAt: expect.any(Date),
      }),
    );
    expect(gateway.emitTradeClosed).not.toHaveBeenCalled();
  });

  it('stores the current closing exchange rate when one is available', async () => {
    const { prisma, quoteService, service } = createSubject([
      { ...openTrade, accountCurrency: 'CAD' },
    ]);
    quoteService.fxRate
      .mockResolvedValueOnce({ price: 1.11 })
      .mockResolvedValueOnce({ price: 1.37 });

    await service.scanOpenTrades();

    expect(quoteService.fxRate).toHaveBeenNthCalledWith(2, {
      base: 'USD',
      quote: 'CAD',
    });
    expect(
      getLastUpdateArg(prisma.trade.updateMany).data.closedExchangeRate,
    ).toBe(1.37);
  });

  it('retains the stored entry exchange rate if close-time conversion fails', async () => {
    const { prisma, quoteService, service } = createSubject([
      { ...openTrade, accountCurrency: 'CAD', exchangeRate: 1.31 },
    ]);
    quoteService.fxRate
      .mockResolvedValueOnce({ price: 1.11 })
      .mockRejectedValueOnce(new Error('provider unavailable'));

    await service.scanOpenTrades();

    expect(
      getLastUpdateArg(prisma.trade.updateMany).data.closedExchangeRate,
    ).toBe(1.31);
  });

  describe('calculated pairs', () => {
    const gold: OpenTradeFixture = {
      ...openTrade,
      id: 'gold',
      symbol: 'XAUJPY',
      accountCurrency: 'JPY',
      entry: 580000,
      stopLoss: { value: 570000, pips: 10 },
      takeProfit: { value: 590000, pips: 10 },
    };

    /** Wednesday, with both markets open. */
    const start = Date.UTC(2026, 11, 9, 12);
    const current = (price: number) => ({ price, observedAt: Date.now() });
    const nextScan = async (service: TradeAutoCloseService) => {
      jest.advanceTimersByTime(TRADE_SCAN_INTERVAL_MS);
      await service.scanOpenTrades();
    };

    beforeEach(() => jest.useFakeTimers({ now: start }));
    afterEach(() => jest.useRealTimers());

    it('are priced on every other scan, unlike quoted pairs', async () => {
      const { quoteService, service } = createSubject([gold, openTrade]);
      const scanned: string[][] = [];
      quoteService.fxRate.mockImplementation(({ base }: { base: string }) => {
        scanned.at(-1)?.push(base);
        return Promise.resolve(
          base === 'XAU' ? current(580000) : { price: 1.1 },
        );
      });

      for (let scan = 0; scan < 4; scan++) {
        scanned.push([]);
        await service.scanOpenTrades();
        // Scans can start a little early.
        jest.advanceTimersByTime(TRADE_SCAN_INTERVAL_MS - 1000);
      }

      expect(scanned).toEqual([
        ['XAU', 'EUR'],
        ['EUR'],
        ['XAU', 'EUR'],
        ['EUR'],
      ]);
    });

    it('are retried on the next scan after a failure, and close at the stop', async () => {
      const { prisma, quoteService, service } = createSubject([gold]);
      quoteService.fxRate
        .mockRejectedValueOnce(new Error('provider down'))
        .mockImplementationOnce(() => Promise.resolve(current(569000)));

      await service.scanOpenTrades();
      expect(prisma.trade.updateMany).not.toHaveBeenCalled();
      await nextScan(service);

      expect(getLastUpdateArg(prisma.trade.updateMany).data).toMatchObject({
        closedPrice: 570000,
        closedReason: 'stop_loss',
      });
    });

    it('are retried on the next scan when closing a trade fails', async () => {
      const { gateway, prisma, quoteService, service } = createSubject([gold]);
      quoteService.fxRate.mockImplementation(() =>
        Promise.resolve(current(569000)),
      );
      prisma.$transaction.mockImplementationOnce(() => {
        throw new Error('database down');
      });

      await service.scanOpenTrades();
      expect(gateway.emitTradeClosed).not.toHaveBeenCalled();
      await nextScan(service);

      expect(quoteService.fxRate).toHaveBeenCalledTimes(2);
      expect(gateway.emitTradeClosed).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['has no time, as from a fallback provider', undefined],
      ['is old', start - 301_000],
    ])('stay open when the price %s', async (_name, observedAt) => {
      const { prisma, quoteService, service } = createSubject([gold]);
      quoteService.fxRate.mockResolvedValue({ price: 569000, observedAt });

      await service.scanOpenTrades();

      expect(prisma.trade.updateMany).not.toHaveBeenCalled();
    });

    it('are not priced while the market is closed', async () => {
      jest.setSystemTime(Date.UTC(2026, 11, 12, 12));
      const { quoteService, service } = createSubject([gold]);

      await service.scanOpenTrades();

      expect(quoteService.fxRate).not.toHaveBeenCalled();
    });
  });

  it.each([0, -1, NaN])(
    'never closes a trade on a price of %s',
    async (price) => {
      const { drawdown, prisma, quoteService, service } = createSubject();
      quoteService.fxRate.mockResolvedValue({ price });

      await service.scanOpenTrades();

      expect(prisma.trade.updateMany).not.toHaveBeenCalled();
      expect(drawdown.settleRealizedPnL).not.toHaveBeenCalled();
    },
  );
});
