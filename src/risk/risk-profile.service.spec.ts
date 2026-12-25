import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { RiskProfileService } from './risk-profile.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { DrawdownService } from './drawdown.service';

const USER_ID = 'user-1';
const CURRENCY = 'USD';

// A representative stored row (Prisma defaults applied).
const storedRow = {
  user: { accountCurrency: CURRENCY },
  userId: USER_ID,
  maxRiskPerTradePct: 1,
  maxPortfolioExposurePct: 3,
  maxDailyDrawdownPct: 5,
  maxWeeklyDrawdownPct: 8,
  maxMonthlyDrawdownPct: 10,
  maxOpenTrades: 5,
  maxCorrelatedExposure: 6,
  accountBalance: 0,
  lastBalanceSetAt: new Date('2026-01-01T00:00:00Z'),
  lastBalanceSource: 'manual',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
};

interface UpsertArg {
  where: { userId: string };
  update: Record<string, unknown>;
  create: Record<string, unknown>;
}

describe('RiskProfileService', () => {
  let service: RiskProfileService;
  let upsert: jest.Mock;
  let auditLog: jest.Mock;
  let setManualBalance: jest.Mock;
  let reconcileBreachFlags: jest.Mock;
  let transaction: jest.Mock;
  let queryRaw: jest.Mock;
  let findUnique: jest.Mock;

  const firstUpsertArg = (): UpsertArg => {
    const calls = upsert.mock.calls as unknown as [UpsertArg][];
    return calls[0][0];
  };

  beforeEach(async () => {
    upsert = jest.fn().mockResolvedValue(storedRow);
    auditLog = jest.fn().mockResolvedValue(undefined);
    setManualBalance = jest.fn().mockResolvedValue(undefined);
    reconcileBreachFlags = jest.fn().mockResolvedValue(undefined);

    // The tx client the service operates on; getProfile uses the bare prisma
    // client, updateProfile runs inside $transaction with this same shape.
    queryRaw = jest.fn().mockResolvedValue([{ accountCurrency: CURRENCY }]);
    findUnique = jest.fn().mockResolvedValue({ accountBalance: 10250.5 });
    const tx = { riskProfile: { upsert, findUnique }, $queryRaw: queryRaw };
    transaction = jest.fn((cb: (client: typeof tx) => unknown) => cb(tx));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RiskProfileService,
        {
          provide: PrismaService,
          useValue: { riskProfile: { upsert }, $transaction: transaction },
        },
        { provide: AuditService, useValue: { log: auditLog } },
        {
          provide: DrawdownService,
          useValue: { setManualBalance, reconcileBreachFlags },
        },
      ],
    }).compile();

    service = module.get<RiskProfileService>(RiskProfileService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getProfile', () => {
    it('lazily creates a default profile and echoes the account currency', async () => {
      const result = await service.getProfile(USER_ID);

      expect(upsert).toHaveBeenCalledWith({
        where: { userId: USER_ID },
        update: {},
        create: { userId: USER_ID },
        include: { user: { select: { accountCurrency: true } } },
      });
      // Spec conservative defaults surface through.
      expect(result).toMatchObject({
        userId: USER_ID,
        accountCurrency: CURRENCY,
        maxRiskPerTradePct: 1,
        maxPortfolioExposurePct: 3,
        maxOpenTrades: 5,
      });
    });
  });

  describe('updateProfile', () => {
    it('maps only provided governance fields into the update', async () => {
      await service.updateProfile(
        USER_ID,
        { maxRiskPerTradePct: 2, maxOpenTrades: 8 },
        CURRENCY,
      );

      const arg = firstUpsertArg();
      expect(arg.where).toEqual({ userId: USER_ID });
      expect(arg.update).toEqual({ maxRiskPerTradePct: 2, maxOpenTrades: 8 });
      // No balance touched → no reconciliation stamp.
      expect(arg.update).not.toHaveProperty('lastBalanceSource');
      expect(arg.update).not.toHaveProperty('lastBalanceSetAt');
      expect(arg.update).not.toHaveProperty('balanceEpoch');
      // …and the drawdown row is left untouched.
      expect(setManualBalance).not.toHaveBeenCalled();
      expect(reconcileBreachFlags).not.toHaveBeenCalled();
    });

    it('re-evaluates sticky breach flags when a drawdown limit changes', async () => {
      await service.updateProfile(
        USER_ID,
        { maxMonthlyDrawdownPct: 15 },
        CURRENCY,
      );

      // The profile write and breach reconciliation share one $transaction, and
      // only the changed limit is forwarded (SCRUM-53).
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(reconcileBreachFlags).toHaveBeenCalledWith(
        expect.anything(),
        USER_ID,
        {
          maxDailyDrawdownPct: undefined,
          maxWeeklyDrawdownPct: undefined,
          maxMonthlyDrawdownPct: 15,
        },
      );
      const txClient = reconcileBreachFlags.mock.calls[0][0] as {
        riskProfile: { upsert: jest.Mock };
      };
      expect(txClient.riskProfile.upsert).toBe(upsert);
    });

    it('does not record a balance submitted under a stale currency', async () => {
      queryRaw.mockResolvedValueOnce([{ accountCurrency: 'EUR' }]);
      await expect(
        service.updateProfile(USER_ID, { accountBalance: 10000 }, CURRENCY),
      ).rejects.toMatchObject({
        response: { code: 'ACCOUNT_CURRENCY_CHANGED' },
      });
      expect(upsert).not.toHaveBeenCalled();
      expect(setManualBalance).not.toHaveBeenCalled();
      expect(auditLog).not.toHaveBeenCalled();
    });

    it('rejects an old-currency balance draft even if the request authenticated after the switch', async () => {
      queryRaw.mockResolvedValueOnce([{ accountCurrency: 'EUR' }]);
      const error = await service
        .updateProfile(
          USER_ID,
          { accountBalance: 10000, expectedAccountCurrency: 'USD' },
          'EUR',
        )
        .catch((error: unknown) => error);

      expect(error).toMatchObject({
        status: 409,
        response: { code: 'ACCOUNT_CURRENCY_CHANGED' },
      });
      expect(upsert).not.toHaveBeenCalled();
      expect(setManualBalance).not.toHaveBeenCalled();
      expect(auditLog).not.toHaveBeenCalled();
    });

    it('accepts zero in the matching currency without persisting or auditing the precondition', async () => {
      await service.updateProfile(
        USER_ID,
        { accountBalance: 0, expectedAccountCurrency: 'usd' },
        CURRENCY,
      );

      expect(firstUpsertArg().update).toMatchObject({ accountBalance: 0 });
      expect(firstUpsertArg().update).not.toHaveProperty(
        'expectedAccountCurrency',
      );
      const [auditEntry] = auditLog.mock.calls[0] as [unknown];
      expect(auditEntry).toMatchObject({
        changes: { updated: { accountBalance: 0 } },
      });
      expect(auditEntry).not.toHaveProperty(
        'changes.updated.expectedAccountCurrency',
      );
    });

    it('rejects a balance draft when a trade settled after it was started', async () => {
      await expect(
        service.updateProfile(
          USER_ID,
          {
            accountBalance: 10000,
            expectedAccountCurrency: CURRENCY,
            expectedAccountBalance: 10000,
          },
          CURRENCY,
        ),
      ).rejects.toMatchObject({
        status: 409,
        response: { code: 'ACCOUNT_BALANCE_CHANGED' },
      });
      expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        findUnique.mock.invocationCallOrder[0],
      );
      expect(upsert).not.toHaveBeenCalled();
      expect(setManualBalance).not.toHaveBeenCalled();
    });

    it('accepts a reconciliation started from the saved balance', async () => {
      await service.updateProfile(
        USER_ID,
        {
          accountBalance: 9000,
          expectedAccountCurrency: CURRENCY,
          expectedAccountBalance: 10250.5,
        },
        CURRENCY,
      );
      expect(firstUpsertArg().update).toMatchObject({ accountBalance: 9000 });
      expect(firstUpsertArg().update).not.toHaveProperty(
        'expectedAccountBalance',
      );
    });

    it.each([
      [{}, 'without expectedAccountCurrency and expectedAccountBalance'],
      [{ expectedAccountCurrency: CURRENCY }, 'without expectedAccountBalance'],
      [{ expectedAccountBalance: 10250.5 }, 'without expectedAccountCurrency'],
    ])(
      'saves and logs an older client balance sent with only %j',
      async (sent, message) => {
        const warn = jest
          .spyOn(Logger.prototype, 'warn')
          .mockImplementation(() => undefined);
        try {
          await service.updateProfile(
            USER_ID,
            { accountBalance: 10000, ...sent },
            CURRENCY,
          );
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining(`${message} (`),
          );
          expect(upsert).toHaveBeenCalledTimes(1);
        } finally {
          warn.mockRestore();
        }
      },
    );

    describe('when RISK_BALANCE_PRECONDITION_REQUIRED is on', () => {
      const previous = process.env.RISK_BALANCE_PRECONDITION_REQUIRED;
      beforeEach(() => {
        process.env.RISK_BALANCE_PRECONDITION_REQUIRED = 'true';
      });
      afterEach(() => {
        if (previous === undefined) {
          delete process.env.RISK_BALANCE_PRECONDITION_REQUIRED;
        } else {
          process.env.RISK_BALANCE_PRECONDITION_REQUIRED = previous;
        }
      });

      it.each([
        ['either precondition', {}],
        ['the saved balance', { expectedAccountCurrency: CURRENCY }],
        ['the currency', { expectedAccountBalance: 10250.5 }],
      ])('rejects a balance sent without %s', async (_missing, sent) => {
        await expect(
          service.updateProfile(
            USER_ID,
            { accountBalance: 10000, ...sent },
            CURRENCY,
          ),
        ).rejects.toMatchObject({
          status: 428,
          response: { code: 'ACCOUNT_BALANCE_PRECONDITION_REQUIRED' },
        });
        expect(transaction).not.toHaveBeenCalled();
        expect(upsert).not.toHaveBeenCalled();
      });

      it('accepts zero as the saved balance', async () => {
        findUnique.mockResolvedValueOnce({ accountBalance: 0 });
        await service.updateProfile(
          USER_ID,
          {
            accountBalance: 10000,
            expectedAccountCurrency: CURRENCY,
            expectedAccountBalance: 0,
          },
          CURRENCY,
        );
        expect(firstUpsertArg().update).toMatchObject({
          accountBalance: 10000,
        });
      });

      it('still accepts governance-only edits', async () => {
        await expect(
          service.updateProfile(USER_ID, { maxOpenTrades: 4 }, CURRENCY),
        ).resolves.toBeDefined();
      });
    });

    it('does not require a balance precondition for governance-only edits', async () => {
      await service.updateProfile(
        USER_ID,
        { maxRiskPerTradePct: 2, expectedAccountCurrency: 'EUR' },
        CURRENCY,
      );

      expect(queryRaw).not.toHaveBeenCalled();
      expect(firstUpsertArg().update).toEqual({ maxRiskPerTradePct: 2 });
    });

    it('stamps a manual reconciliation when accountBalance is set', async () => {
      await service.updateProfile(USER_ID, { accountBalance: 10000 }, CURRENCY);

      const arg = firstUpsertArg();
      expect(arg.update.accountBalance).toBe(10000);
      expect(arg.update.lastBalanceSource).toBe('manual');
      expect(arg.update.lastBalanceSetAt).toBeInstanceOf(Date);
      // A manual balance is a rebase for settlement reversals (SCRUM-94).
      expect(arg.update.balanceEpoch).toEqual({ increment: 1 });
      expect(arg.create).not.toHaveProperty('balanceEpoch');
    });

    it('syncs the new balance into the drawdown row, in the same transaction', async () => {
      await service.updateProfile(USER_ID, { accountBalance: 10000 }, CURRENCY);

      // Profile write and drawdown reconciliation share one $transaction so the
      // Drawdown screen never reads a stale balance.
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(setManualBalance).toHaveBeenCalledWith(
        expect.anything(),
        USER_ID,
        10000,
      );
      // The upsert ran on the tx client passed to setManualBalance.
      const txClient = setManualBalance.mock.calls[0][0] as {
        riskProfile: { upsert: jest.Mock };
      };
      expect(txClient.riskProfile.upsert).toBe(upsert);
    });

    it('reconciles a changed limit against the newly set balance', async () => {
      let drawdownRow = {
        userId: USER_ID,
        accountBalance: 9000,
        peakBalance: 10000,
        dailyOpenBalance: 10000,
        weeklyOpenBalance: 10000,
        monthlyOpenBalance: 10000,
        dailyBreached: false,
        weeklyBreached: false,
        monthlyBreached: true,
      };
      const drawdownState = {
        findUnique: jest.fn(() => Promise.resolve({ ...drawdownRow })),
        create: jest.fn(),
        update: jest.fn(({ data }: { data: Partial<typeof drawdownRow> }) => {
          drawdownRow = { ...drawdownRow, ...data };
          return Promise.resolve(drawdownRow);
        }),
      };
      const riskProfile = {
        upsert: jest.fn(({ update }: { update: Record<string, unknown> }) =>
          Promise.resolve({ ...storedRow, ...update }),
        ),
        findUnique: jest.fn(),
      };
      const tx = { riskProfile, drawdownState, $queryRaw: queryRaw };
      const prisma = {
        $transaction: jest.fn((callback: (client: typeof tx) => unknown) =>
          callback(tx),
        ),
      };
      const actualService = new RiskProfileService(
        prisma as unknown as PrismaService,
        {
          log: jest.fn().mockResolvedValue(undefined),
        } as unknown as AuditService,
        new DrawdownService({} as PrismaService),
      );

      await actualService.updateProfile(
        USER_ID,
        { accountBalance: 9800, maxMonthlyDrawdownPct: 5 },
        CURRENCY,
      );

      // The top-up reduces the current drawdown from 10% to 2%, so the raised
      // 5% limit must clear the sticky flag using the row written just before.
      expect(drawdownRow.accountBalance).toBe(9800);
      expect(drawdownRow.monthlyBreached).toBe(false);
      expect(drawdownState.findUnique).toHaveBeenCalledTimes(2);
    });

    it('writes an audit log entry', async () => {
      await service.updateProfile(
        USER_ID,
        { maxRiskPerTradePct: 2 },
        CURRENCY,
        '1.2.3.4',
        'jest',
      );

      expect(auditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: USER_ID,
          action: 'RISK_PROFILE_UPDATED',
          resource: 'riskProfile',
          resourceId: USER_ID,
        }),
      );
    });

    it('does not throw if audit logging fails', async () => {
      auditLog.mockRejectedValueOnce(new Error('audit down'));

      await expect(
        service.updateProfile(USER_ID, { maxRiskPerTradePct: 2 }, CURRENCY),
      ).resolves.toMatchObject({ accountCurrency: CURRENCY });
    });
  });
});
