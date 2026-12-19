import { ConfigService } from '@nestjs/config';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';
import { AccountRecoveryService } from './account-recovery.service';
import { SocketSessionRegistry } from './socket-session-registry.service';

describe('account recovery setup prompt', () => {
  const actor = { id: 'test-trader', authVersion: 1 };
  const trader = { ...actor, role: 'trader', deletedAt: null };
  const available = {
    available: true,
    hasActiveCode: false,
    shouldPrompt: true,
  };
  const unavailable = {
    available: false,
    hasActiveCode: false,
    shouldPrompt: false,
  };
  let service: AccountRecoveryService;
  let config: ConfigService;
  const findUnique = jest.fn();
  const lockUser = jest.fn();
  const upsert = jest.fn();
  const tx = { $queryRaw: lockUser, recoverySetupPrompt: { upsert } };

  beforeEach(() => {
    jest.resetAllMocks();
    findUnique.mockResolvedValue(trader);
    lockUser.mockResolvedValue([trader]);
    config = new ConfigService({
      ACCOUNT_RECOVERY_ENABLED: 'true',
      ACCOUNT_RECOVERY_SECRET: 'a'.repeat(64),
    });
    service = new AccountRecoveryService(
      {
        user: { findUnique },
        $transaction: (fn: (trx: typeof tx) => unknown) => fn(tx),
      } as unknown as PrismaService,
      config,
      {} as EmailService,
      {} as SocketSessionRegistry,
    );
  });

  it('includes unverified traders but excludes passcodes or case details', async () => {
    findUnique.mockResolvedValue({ ...trader, emailVerified: false });
    expect(await service.setupStatus(actor)).toEqual(available);
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: actor.id },
      select: {
        role: true,
        deletedAt: true,
        authVersion: true,
        accountRecoveryCode: { select: { userId: true } },
        recoverySetupPrompt: { select: { userId: true } },
      },
    });
  });

  it.each([
    ['ACCOUNT_RECOVERY_ENABLED', 'false'],
    ['ACCOUNT_RECOVERY_SECRET', 'bad-key'],
  ])('does not advertise setup if %s is not configured', async (key, value) => {
    config.set(key, value);
    expect(await service.setupStatus(actor)).toEqual(unavailable);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it.each([{ role: 'admin' }, { deletedAt: new Date() }, { authVersion: 2 }])(
    'does not advertise setup to ineligible account state %j',
    async (change) => {
      findUnique.mockResolvedValue({ ...trader, ...change });
      expect(await service.setupStatus(actor)).toEqual(unavailable);
    },
  );

  it('separates pending code, active code and prompt dismissal', async () => {
    findUnique.mockResolvedValueOnce({
      ...trader,
      accountRecoveryCodeCandidate: { userId: actor.id },
    });
    expect(await service.setupStatus(actor)).toEqual(available);

    findUnique.mockResolvedValueOnce({
      ...trader,
      accountRecoveryCode: { userId: actor.id },
    });
    expect(await service.setupStatus(actor)).toEqual({
      available: true,
      hasActiveCode: true,
      shouldPrompt: false,
    });

    findUnique.mockResolvedValueOnce({
      ...trader,
      recoverySetupPrompt: { userId: actor.id },
    });
    expect(await service.setupStatus(actor)).toEqual({
      ...available,
      shouldPrompt: false,
    });
  });

  it('idempotently records dismissal only for the signed-in trader', async () => {
    await expect(service.dismissSetupPrompt(actor)).resolves.toEqual({
      success: true,
    });
    await expect(service.dismissSetupPrompt(actor)).resolves.toEqual({
      success: true,
    });
    expect(upsert.mock.calls).toEqual([
      [
        {
          where: { userId: actor.id },
          create: { userId: actor.id },
          update: {},
        },
      ],
      [
        {
          where: { userId: actor.id },
          create: { userId: actor.id },
          update: {},
        },
      ],
    ]);
  });

  it.each([{ role: 'admin' }, { authVersion: 2 }, { deletedAt: new Date() }])(
    'does not record dismissal for ineligible account state %j',
    async (change) => {
      lockUser.mockResolvedValue([{ ...trader, ...change }]);
      await expect(service.dismissSetupPrompt(actor)).rejects.toMatchObject({
        status: 403,
      });
      expect(upsert).not.toHaveBeenCalled();
    },
  );
});
