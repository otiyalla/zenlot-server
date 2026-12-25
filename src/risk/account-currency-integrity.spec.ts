import { randomBytes } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { PrismaClient } from '../../prisma/generated/prisma/client';
import type { AuditService } from '../audit/audit.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { DrawdownService } from './drawdown.service';
import { RiskProfileService } from './risk-profile.service';
import {
  assertAccountCurrencyMatches,
  assertNoMonetaryHistory,
  lockAccountCurrency,
} from './account-currency-integrity';

const databaseUrl = process.env.ACCOUNT_CURRENCY_TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

const deferred = () => {
  let release!: () => void;
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { done, release };
};

describeWithDatabase('Account currency integrity (PostgreSQL)', () => {
  const schemaName = `currency_${randomBytes(8).toString('hex')}`;
  const schema = `"${schemaName}"`;
  let setup: Pool;
  let prisma: PrismaClient;
  const userId = 'user-1';

  beforeAll(async () => {
    setup = new Pool({ connectionString: databaseUrl });
    await setup.query(`
      CREATE SCHEMA ${schema};
      CREATE TABLE ${schema}."user" (
        "id" TEXT PRIMARY KEY, "email" TEXT, "accountCurrency" TEXT NOT NULL
      );
      CREATE TABLE ${schema}."trade" ("userId" TEXT NOT NULL);
      CREATE TABLE ${schema}."riskProfile" (
        "userId" TEXT PRIMARY KEY, "accountBalance" NUMERIC NOT NULL,
        "maxRiskPerTradePct" FLOAT NOT NULL DEFAULT 1,
        "maxPortfolioExposurePct" FLOAT NOT NULL DEFAULT 3,
        "maxDailyDrawdownPct" FLOAT NOT NULL DEFAULT 5,
        "maxWeeklyDrawdownPct" FLOAT NOT NULL DEFAULT 8,
        "maxMonthlyDrawdownPct" FLOAT NOT NULL DEFAULT 10,
        "maxOpenTrades" INT NOT NULL DEFAULT 5,
        "maxCorrelatedExposure" FLOAT NOT NULL DEFAULT 6,
        "lastBalanceSetAt" TIMESTAMP NOT NULL DEFAULT now(),
        "lastBalanceSource" TEXT NOT NULL DEFAULT 'manual',
        "overrideMode" TEXT NOT NULL DEFAULT 'simple',
        "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP NOT NULL DEFAULT now()
      );
      CREATE TABLE ${schema}."drawdownState" (
        "userId" TEXT PRIMARY KEY, "accountBalance" NUMERIC NOT NULL,
        "peakBalance" NUMERIC NOT NULL, "dailyOpenBalance" NUMERIC NOT NULL,
        "weeklyOpenBalance" NUMERIC NOT NULL, "monthlyOpenBalance" NUMERIC NOT NULL
      );
    `);
    prisma = new PrismaClient({
      adapter: new PrismaPg(
        {
          connectionString: databaseUrl,
          max: 4,
          options: `-c search_path=${schemaName}`,
        },
        { schema: schemaName },
      ),
    });
  });

  beforeEach(async () => {
    await prisma.$executeRaw`TRUNCATE "user", "trade", "riskProfile", "drawdownState"`;
    await prisma.$executeRaw`
      INSERT INTO "user" ("id", "email", "accountCurrency")
      VALUES (${userId}, 'currency@example.test', 'USD')
    `;
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    if (setup) {
      await setup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await setup.end();
    }
  });

  it('allows a zero/default risk profile and zero drawdown state', async () => {
    await prisma.$executeRaw`INSERT INTO "riskProfile" VALUES (${userId}, 0)`;
    await prisma.$executeRaw`INSERT INTO "drawdownState" VALUES (${userId}, 0, 0, 0, 0, 0)`;
    await expect(
      prisma.$transaction((tx) => assertNoMonetaryHistory(tx, userId)),
    ).resolves.toBeUndefined();
  });

  it('does not ignore a remaining historical peak when the current balance is zero', async () => {
    await prisma.$executeRaw`INSERT INTO "drawdownState" VALUES (${userId}, 0, 10000, 0, 0, 0)`;
    await expect(
      prisma.$transaction((tx) => assertNoMonetaryHistory(tx, userId)),
    ).rejects.toMatchObject({ response: { code: 'ACCOUNT_CURRENCY_LOCKED' } });
  });

  it('rejects an old-currency monetary write after a currency change commits', async () => {
    const changeHasLock = deferred();
    const allowChangeCommit = deferred();
    const monetaryWriteEntered = deferred();
    let writeSettled = false;
    const change = prisma.$transaction(async (tx) => {
      await lockAccountCurrency(tx, userId);
      await assertNoMonetaryHistory(tx, userId);
      await tx.$executeRaw`UPDATE "user" SET "accountCurrency" = 'EUR' WHERE "id" = ${userId}`;
      changeHasLock.release();
      await allowChangeCommit.done;
    });
    await changeHasLock.done;
    const write = prisma
      .$transaction(async (tx) => {
        monetaryWriteEntered.release();
        const account = await lockAccountCurrency(tx, userId);
        assertAccountCurrencyMatches(account.accountCurrency, 'USD');
        await tx.$executeRaw`INSERT INTO "riskProfile" VALUES (${userId}, 10000)`;
      })
      .finally(() => {
        writeSettled = true;
      });
    const rejected = expect(write).rejects.toMatchObject({
      response: { code: 'ACCOUNT_CURRENCY_CHANGED' },
    });
    try {
      await monetaryWriteEntered.done;
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(writeSettled).toBe(false);
    } finally {
      allowChangeCommit.release();
      await change;
      await rejected;
    }
    const rows = await prisma.$queryRaw<unknown[]>`SELECT * FROM "riskProfile"`;
    expect(rows).toHaveLength(0);
  });

  it.each(['risk balance', 'trade'])(
    'rejects a currency change queued behind creation of a %s',
    async (source) => {
      const writeHasLock = deferred();
      const allowWriteCommit = deferred();
      const currencyChangeEntered = deferred();
      let changeSettled = false;
      const write = prisma.$transaction(async (tx) => {
        const account = await lockAccountCurrency(tx, userId);
        assertAccountCurrencyMatches(account.accountCurrency, 'USD');
        if (source === 'trade') {
          await tx.$executeRaw`INSERT INTO "trade" VALUES (${userId})`;
        } else {
          await tx.$executeRaw`INSERT INTO "riskProfile" VALUES (${userId}, 10000)`;
        }
        writeHasLock.release();
        await allowWriteCommit.done;
      });
      await writeHasLock.done;
      const change = prisma
        .$transaction(async (tx) => {
          currencyChangeEntered.release();
          await lockAccountCurrency(tx, userId);
          await assertNoMonetaryHistory(tx, userId);
          await tx.$executeRaw`UPDATE "user" SET "accountCurrency" = 'EUR' WHERE "id" = ${userId}`;
        })
        .finally(() => {
          changeSettled = true;
        });
      const rejected = expect(change).rejects.toMatchObject({
        response: { code: 'ACCOUNT_CURRENCY_LOCKED' },
      });
      try {
        await currencyChangeEntered.done;
        await new Promise((resolve) => setTimeout(resolve, 75));
        expect(changeSettled).toBe(false);
      } finally {
        allowWriteCommit.release();
        await write;
        await rejected;
      }
      const rows = await prisma.$queryRaw<unknown[]>`
        SELECT "accountCurrency" FROM "user" WHERE "id" = ${userId}
      `;
      expect(rows).toEqual([{ accountCurrency: 'USD' }]);
    },
  );

  describe('balance edits from two sessions', () => {
    const makeService = () =>
      new RiskProfileService(
        prisma as unknown as PrismaService,
        { log: () => Promise.resolve() } as unknown as AuditService,
        {
          setManualBalance: () => Promise.resolve(),
        } as unknown as DrawdownService,
      );
    const savedBalance = async () => {
      const [row] = await prisma.$queryRaw<{ balance: number }[]>`
        SELECT "accountBalance"::float8 AS "balance" FROM "riskProfile"
      `;
      return row.balance;
    };

    beforeEach(async () => {
      await prisma.$executeRaw`INSERT INTO "riskProfile" VALUES (${userId}, 0)`;
    });

    it('rejects an amount when another session switches currency between GET and PUT', async () => {
      const service = makeService();
      const shown = await service.getProfile(userId);

      await prisma.$transaction(async (tx) => {
        await lockAccountCurrency(tx, userId);
        await assertNoMonetaryHistory(tx, userId);
        await tx.$executeRaw`UPDATE "user" SET "accountCurrency" = 'EUR' WHERE "id" = ${userId}`;
      });

      // The PUT authenticates after the switch, so its own currency is EUR.
      await expect(
        service.updateProfile(
          userId,
          {
            accountBalance: 10000,
            expectedAccountCurrency: shown.accountCurrency,
            expectedAccountBalance: shown.accountBalance,
          },
          'EUR',
        ),
      ).rejects.toMatchObject({
        response: { code: 'ACCOUNT_CURRENCY_CHANGED' },
      });
      expect(await savedBalance()).toBe(0);
    });

    it('strict mode does not let a currency-only edit replace settled profit', async () => {
      const previous = process.env.RISK_BALANCE_PRECONDITION_REQUIRED;
      process.env.RISK_BALANCE_PRECONDITION_REQUIRED = 'true';
      const settlementHasLock = deferred();
      const allowSettlement = deferred();
      const settlement = prisma.$transaction(async (tx) => {
        await lockAccountCurrency(tx, userId);
        settlementHasLock.release();
        await allowSettlement.done;
        await tx.$executeRaw`UPDATE "riskProfile" SET "accountBalance" = "accountBalance" + 250.5`;
      });
      try {
        await settlementHasLock.done;
        await expect(
          makeService().updateProfile(
            userId,
            { accountBalance: 100, expectedAccountCurrency: 'USD' },
            'USD',
          ),
        ).rejects.toMatchObject({
          response: { code: 'ACCOUNT_BALANCE_PRECONDITION_REQUIRED' },
        });
      } finally {
        allowSettlement.release();
        await settlement;
        if (previous === undefined) {
          delete process.env.RISK_BALANCE_PRECONDITION_REQUIRED;
        } else {
          process.env.RISK_BALANCE_PRECONDITION_REQUIRED = previous;
        }
      }
      expect(await savedBalance()).toBe(250.5);
    });

    it('keeps profit from a trade that settles while the balance edit waits', async () => {
      const service = makeService();
      const shown = await service.getProfile(userId);
      const settlementHasLock = deferred();
      const allowSettlement = deferred();
      const settlement = prisma.$transaction(async (tx) => {
        await lockAccountCurrency(tx, userId);
        settlementHasLock.release();
        await allowSettlement.done;
        await tx.$executeRaw`UPDATE "riskProfile" SET "accountBalance" = "accountBalance" + 250.5`;
      });
      await settlementHasLock.done;

      const edit = expect(
        service.updateProfile(
          userId,
          {
            accountBalance: 100,
            expectedAccountCurrency: 'USD',
            expectedAccountBalance: shown.accountBalance,
          },
          'USD',
        ),
      ).rejects.toMatchObject({
        response: { code: 'ACCOUNT_BALANCE_CHANGED' },
      });
      await new Promise((resolve) => setTimeout(resolve, 75));
      allowSettlement.release();
      await settlement;
      await edit;
      expect(await savedBalance()).toBe(250.5);
    });
  });
});
