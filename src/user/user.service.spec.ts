import * as bcrypt from 'bcryptjs';
import { ConflictException } from '@nestjs/common';
import { Prisma } from '../../prisma/generated/prisma/client';
import { Test, TestingModule } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { InvalidPasswordResetTokenError, UserService } from './user.service';
import { PrismaService } from '../prisma/prisma.service';
import { UserGateway } from './user.gateway';
import { AuditService } from '../audit/audit.service';
import { EmailService } from '../email/email.service';
import { AnalyticsService } from '../analytics/analytics.service';
import { SocketSessionRegistry } from '../auth/socket-session-registry.service';
import { UpdateUserDto } from './dto/update-user.dto';
import { CreateUserDto } from './dto/create-user.dto';

function createPrismaMock() {
  const prisma = {
    user: {
      findUnique: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      findUniqueOrThrow: jest.fn(),
      deleteMany: jest.fn(),
      update: jest.fn(),
    },
    notificationPreference: {
      create: jest.fn(),
      findUnique: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
    passwordResetToken: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    $transaction: jest.fn(),
  };

  prisma.$transaction.mockImplementation(
    async (callback: (client: typeof prisma) => Promise<unknown>) =>
      callback(prisma),
  );
  return prisma;
}

describe('UserService', () => {
  let service: UserService;
  let prisma: ReturnType<typeof createPrismaMock>;
  let audit: { log: jest.Mock };
  let analytics: {
    trackAccountDeleted: jest.Mock;
    trackAccountDeletionCancelled: jest.Mock;
    trackUserUpdated: jest.Mock;
  };
  let email: { sendAccountDeletionCancelledNotice: jest.Mock };
  let queue: { getJob: jest.Mock };
  let socketSessions: { advanceAuthVersion: jest.Mock };
  let userGateway: { emitUserUpdate: jest.Mock };

  afterEach(() => {
    jest.useRealTimers();
  });

  beforeEach(async () => {
    prisma = createPrismaMock();
    audit = { log: jest.fn() };
    analytics = {
      trackAccountDeleted: jest.fn(),
      trackAccountDeletionCancelled: jest.fn(),
      trackUserUpdated: jest.fn(),
    };
    email = {
      sendAccountDeletionCancelledNotice: jest.fn(),
    };
    queue = { getJob: jest.fn() };
    socketSessions = { advanceAuthVersion: jest.fn() };
    userGateway = { emitUserUpdate: jest.fn() };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserService,
        {
          provide: PrismaService,
          useValue: prisma,
        },
        {
          provide: UserGateway,
          useValue: userGateway,
        },
        {
          provide: AuditService,
          useValue: audit,
        },
        {
          provide: EmailService,
          useValue: email,
        },
        {
          provide: AnalyticsService,
          useValue: analytics,
        },
        {
          provide: SocketSessionRegistry,
          useValue: socketSessions,
        },
        {
          provide: getQueueToken('deletion'),
          useValue: queue,
        },
      ],
    }).compile();

    service = module.get<UserService>(UserService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it.each([
    ['profile changes', { fname: 'Updated', theme: 'dark' }],
    ['an empty patch', {}],
  ])('returns the updated user for %s', async (_label, dto) => {
    const updatedUser = {
      id: 'user-1',
      fname: 'Updated',
      email: 'trader@example.com',
      password: 'hashed-password',
      emailVerificationToken: 'verification-secret',
      emailVerificationTokenExpiry: new Date('2026-08-01'),
    };
    prisma.user.update.mockResolvedValue(updatedUser);

    const result = await service.update('user-1', dto as UpdateUserDto);

    expect(result).toEqual({
      id: 'user-1',
      fname: 'Updated',
      email: 'trader@example.com',
    });
    expect(userGateway.emitUserUpdate).toHaveBeenCalledWith(
      'user-1',
      updatedUser,
    );
    expect(prisma.notificationPreference.create).not.toHaveBeenCalled();
  });

  it('does not create notification preferences solely to clear a timezone claim', async () => {
    prisma.user.findUniqueOrThrow.mockResolvedValue({ timezone: 'UTC' });
    prisma.user.update.mockResolvedValue({
      id: 'user-1',
      timezone: 'Europe/London',
    });
    prisma.notificationPreference.updateMany.mockResolvedValueOnce({
      count: 0,
    });

    await service.update('user-1', {
      timezone: 'Europe/London',
    } as UpdateUserDto);

    expect(prisma.notificationPreference.findUnique).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      select: {
        reminderHour: true,
        lastReminderLocalDate: true,
        reminderClaimLocalDate: true,
        reminderClaimedAt: true,
      },
    });
    expect(prisma.notificationPreference.updateMany).not.toHaveBeenCalled();
    expect(prisma.notificationPreference.create).not.toHaveBeenCalled();
  });

  it('atomically clears an outstanding reminder claim on an explicit timezone update', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-23T20:05:00.000Z'));
    const updatedUser = {
      id: 'user-1',
      email: 'trader@example.com',
      password: 'hashed-password',
      timezone: 'America/Toronto',
    };
    prisma.user.findUniqueOrThrow.mockResolvedValue({ timezone: 'UTC' });
    prisma.user.update.mockResolvedValue(updatedUser);
    prisma.notificationPreference.findUnique.mockResolvedValue({
      reminderHour: 20,
      lastReminderLocalDate: '2026-06-22',
      reminderClaimLocalDate: '2026-06-23',
      reminderClaimedAt: null,
    });

    const result = await service.update('user-1', {
      timezone: 'America/Toronto',
    } as UpdateUserDto);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'user-1', timezone: 'UTC' },
      data: {
        timezone: 'America/Toronto',
        updatedAt: expect.any(Date),
        profileRevision: { increment: 1 },
      },
    });
    expect(prisma.notificationPreference.updateMany).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        reminderHour: 20,
        lastReminderLocalDate: '2026-06-22',
        reminderClaimLocalDate: '2026-06-23',
        reminderClaimedAt: null,
      },
      data: {
        reminderClaimLocalDate: null,
        reminderClaimedAt: null,
      },
    });
    expect(result).toEqual({
      id: 'user-1',
      email: 'trader@example.com',
      timezone: 'America/Toronto',
    });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        changes: {
          updated: {
            timezone: 'America/Toronto',
            updatedAt: expect.any(Date),
          },
        },
      }),
    );
    expect(analytics.trackUserUpdated).toHaveBeenCalledWith('user-1', [
      'timezone',
    ]);
    expect(userGateway.emitUserUpdate).toHaveBeenCalledWith(
      'user-1',
      updatedUser,
    );
  });

  it('preserves an active reminder claim when the supplied timezone is unchanged', async () => {
    prisma.user.findUniqueOrThrow.mockResolvedValue({ timezone: 'UTC' });
    prisma.user.update.mockResolvedValue({
      id: 'user-1',
      timezone: 'UTC',
    });

    await service.update('user-1', {
      timezone: 'UTC',
    } as UpdateUserDto);

    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'user-1', timezone: 'UTC' },
      data: {
        timezone: 'UTC',
        updatedAt: expect.any(Date),
        profileRevision: { increment: 1 },
      },
    });
    expect(prisma.notificationPreference.updateMany).not.toHaveBeenCalled();
  });

  it('preserves an active reminder claim when the timezone changes', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-23T23:05:00.000Z'));
    prisma.user.findUniqueOrThrow.mockResolvedValue({
      timezone: 'Asia/Tokyo',
    });
    prisma.user.update.mockResolvedValue({
      id: 'user-1',
      timezone: 'America/Los_Angeles',
    });
    const claimedAt = new Date('2026-06-23T23:00:00.000Z');
    prisma.notificationPreference.findUnique.mockResolvedValue({
      reminderHour: 8,
      lastReminderLocalDate: '2026-06-23',
      reminderClaimLocalDate: '2026-06-24',
      reminderClaimedAt: claimedAt,
    });

    await service.update('user-1', {
      timezone: 'America/Los_Angeles',
    } as UpdateUserDto);

    expect(prisma.notificationPreference.updateMany).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        reminderHour: 8,
        lastReminderLocalDate: '2026-06-23',
        reminderClaimLocalDate: '2026-06-24',
        reminderClaimedAt: claimedAt,
      },
      data: {
        reminderClaimLocalDate: '2026-06-23',
        reminderClaimedAt: claimedAt,
      },
    });
    expect(
      prisma.notificationPreference.updateMany.mock.invocationCallOrder[0],
    ).toBeLessThan(prisma.user.update.mock.invocationCallOrder[0]);
  });

  it('retries and rebases a delivery that wins the timezone preference CAS', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-23T23:05:00.000Z'));
    const claimedAt = new Date('2026-06-23T23:00:00.000Z');
    prisma.user.findUniqueOrThrow.mockResolvedValue({
      timezone: 'Asia/Tokyo',
    });
    prisma.user.update.mockResolvedValue({
      id: 'user-1',
      timezone: 'America/Los_Angeles',
    });
    prisma.notificationPreference.findUnique
      .mockResolvedValueOnce({
        reminderHour: 8,
        lastReminderLocalDate: '2026-06-23',
        reminderClaimLocalDate: '2026-06-24',
        reminderClaimedAt: claimedAt,
      })
      .mockResolvedValueOnce({
        reminderHour: 8,
        lastReminderLocalDate: '2026-06-24',
        reminderClaimLocalDate: null,
        reminderClaimedAt: null,
      });
    prisma.notificationPreference.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    await service.update('user-1', {
      timezone: 'America/Los_Angeles',
    } as UpdateUserDto);

    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(prisma.user.update).toHaveBeenCalledTimes(1);
    expect(prisma.notificationPreference.updateMany).toHaveBeenLastCalledWith({
      where: {
        userId: 'user-1',
        reminderHour: 8,
        lastReminderLocalDate: '2026-06-24',
        reminderClaimLocalDate: null,
        reminderClaimedAt: null,
      },
      data: {
        lastReminderLocalDate: '2026-06-23',
        reminderClaimLocalDate: null,
        reminderClaimedAt: null,
      },
    });
  });

  it('retries and re-evaluates claim clearing after a concurrent timezone change', async () => {
    prisma.user.findUniqueOrThrow
      .mockResolvedValueOnce({ timezone: 'UTC' })
      .mockResolvedValueOnce({ timezone: 'America/Toronto' });
    prisma.user.update
      .mockRejectedValueOnce({ code: 'P2025' })
      .mockResolvedValueOnce({
        id: 'user-1',
        timezone: 'UTC',
      });

    await service.update('user-1', {
      timezone: 'UTC',
    } as UpdateUserDto);

    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(prisma.user.update).toHaveBeenNthCalledWith(1, {
      where: { id: 'user-1', timezone: 'UTC' },
      data: {
        timezone: 'UTC',
        updatedAt: expect.any(Date),
        profileRevision: { increment: 1 },
      },
    });
    expect(prisma.user.update).toHaveBeenNthCalledWith(2, {
      where: { id: 'user-1', timezone: 'America/Toronto' },
      data: {
        timezone: 'UTC',
        updatedAt: expect.any(Date),
        profileRevision: { increment: 1 },
      },
    });
    expect(prisma.notificationPreference.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.notificationPreference.updateMany).not.toHaveBeenCalled();
  });

  it('does not emit update side effects when atomic claim clearing fails', async () => {
    prisma.user.findUniqueOrThrow.mockResolvedValue({ timezone: 'UTC' });
    prisma.user.update.mockResolvedValue({
      id: 'user-1',
      timezone: 'America/Toronto',
    });
    prisma.notificationPreference.findUnique.mockResolvedValue({
      reminderHour: 20,
      lastReminderLocalDate: '2026-06-22',
      reminderClaimLocalDate: '2026-06-23',
      reminderClaimedAt: null,
    });
    prisma.notificationPreference.updateMany.mockRejectedValue(
      new Error('claim clear failed'),
    );

    await expect(
      service.update('user-1', {
        timezone: 'America/Toronto',
      } as UpdateUserDto),
    ).rejects.toThrow('claim clear failed');

    expect(audit.log).not.toHaveBeenCalled();
    expect(analytics.trackUserUpdated).not.toHaveBeenCalled();
    expect(userGateway.emitUserUpdate).not.toHaveBeenCalled();
  });

  it('does not clear reminder claims or open a transaction for unrelated user updates', async () => {
    prisma.user.update.mockResolvedValue({
      id: 'user-1',
      fname: 'Updated',
      password: 'hashed-password',
    });

    await service.update('user-1', {
      fname: 'Updated',
    } as UpdateUserDto);

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.notificationPreference.updateMany).not.toHaveBeenCalled();
  });

  describe('resetPassword', () => {
    const buildPrisma = (resetTokenCount = 1) => {
      const prisma = {
        user: {
          update: jest.fn().mockResolvedValue({ id: 'user-1', authVersion: 4 }),
        },
        refreshToken: {
          updateMany: jest.fn().mockResolvedValue({ count: 2 }),
        },
        passwordResetToken: {
          updateMany: jest
            .fn()
            .mockResolvedValueOnce({ count: resetTokenCount })
            .mockResolvedValue({ count: 0 }),
        },
        $transaction: jest
          .fn()
          .mockImplementation(async (callback: any) => callback(prisma)),
      };
      (service as any).prisma = prisma;
      return prisma;
    };

    it('revokes existing refresh tokens and spends outstanding reset links', async () => {
      const prisma = buildPrisma();

      await service.resetPassword('user-1', 'new-password');

      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        data: {
          password: expect.any(String),
          authVersion: { increment: 1 },
        },
      });
      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', isRevoked: false },
        data: { isRevoked: true, revokedAt: expect.any(Date) },
      });
      // Without a reset token, only the "spend every outstanding link" update.
      expect(prisma.passwordResetToken.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.passwordResetToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', usedAt: null },
        data: { usedAt: expect.any(Date) },
      });
      expect(socketSessions.advanceAuthVersion).toHaveBeenCalledWith(
        'user-1',
        4,
      );
    });

    it('locks and updates the user before claiming the reset link inside the transaction', async () => {
      const prisma = buildPrisma(1);

      await service.resetPassword('user-1', 'new-password', {
        resetTokenHash: 'hash-1',
      });

      expect(prisma.passwordResetToken.updateMany).toHaveBeenNthCalledWith(1, {
        where: {
          tokenHash: 'hash-1',
          userId: 'user-1',
          usedAt: null,
          expiresAt: { gt: expect.any(Date) },
        },
        data: { usedAt: expect.any(Date) },
      });
      expect(prisma.user.update.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.passwordResetToken.updateMany.mock.invocationCallOrder[0],
      );
      expect(
        prisma.passwordResetToken.updateMany.mock.invocationCallOrder[0],
      ).toBeLessThan(
        prisma.refreshToken.updateMany.mock.invocationCallOrder[0],
      );
      expect(socketSessions.advanceAuthVersion).toHaveBeenCalledWith(
        'user-1',
        4,
      );
    });

    it('rejects a spent link inside the transaction before revoking sessions or publishing the change', async () => {
      const prisma = buildPrisma(0);

      await expect(
        service.resetPassword('user-1', 'new-password', {
          resetTokenHash: 'hash-1',
        }),
      ).rejects.toBeInstanceOf(InvalidPasswordResetTokenError);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.user.update).toHaveBeenCalledTimes(1);
      expect(prisma.passwordResetToken.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
      expect(socketSessions.advanceAuthVersion).not.toHaveBeenCalled();
    });
  });

  it('fails the password reset when refresh-token revocation fails', async () => {
    const revocationError = new Error('refresh-token database unavailable');
    const prisma = {
      user: { update: jest.fn().mockResolvedValue({ id: 'user-1' }) },
      refreshToken: {
        updateMany: jest.fn().mockRejectedValue(revocationError),
      },
      passwordResetToken: { updateMany: jest.fn() },
      $transaction: jest
        .fn()
        .mockImplementation(async (callback: any) => callback(prisma)),
    };
    (service as any).prisma = prisma;

    await expect(service.resetPassword('user-1', 'new-password')).rejects.toBe(
      revocationError,
    );
    expect(socketSessions.advanceAuthVersion).not.toHaveBeenCalled();
  });

  it('permanently deletes a due scheduled account and records the audit', async () => {
    prisma.user.findUnique.mockResolvedValue({
      deletedAt: new Date('2026-01-01'),
      deleteScheduledFor: new Date('2026-01-02'),
    });
    prisma.user.deleteMany.mockResolvedValue({ count: 1 });

    await service.permanentlyDeleteUser('user-1');

    expect(prisma.user.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'user-1' }),
      }),
    );
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ACCOUNT_DELETED' }),
    );
    expect(analytics.trackAccountDeleted).toHaveBeenCalledWith('user-1');
  });

  it.each([
    ['restored account', { deletedAt: null, deleteScheduledFor: null }],
    [
      'not-yet-due account',
      {
        deletedAt: new Date(),
        deleteScheduledFor: new Date(Date.now() + 60_000),
      },
    ],
  ])('skips a %s', async (_label, state) => {
    prisma.user.findUnique.mockResolvedValue(state);

    await service.permanentlyDeleteUser('user-1');

    expect(prisma.user.deleteMany).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
    expect(analytics.trackAccountDeleted).not.toHaveBeenCalled();
  });

  it('skips cleanly when cancellation wins the conditional deletion race', async () => {
    prisma.user.findUnique.mockResolvedValue({
      deletedAt: new Date('2026-01-01'),
      deleteScheduledFor: new Date('2026-01-02'),
    });
    prisma.user.deleteMany.mockResolvedValue({ count: 0 });

    await service.permanentlyDeleteUser('user-1');

    expect(audit.log).not.toHaveBeenCalled();
    expect(analytics.trackAccountDeleted).not.toHaveBeenCalled();
  });

  it('preserves missing-user NotFound behavior', async () => {
    prisma.user.findUnique.mockResolvedValue(null);

    await expect(service.permanentlyDeleteUser('missing')).rejects.toThrow(
      'User not found',
    );
    expect(prisma.user.deleteMany).not.toHaveBeenCalled();
  });

  it('completes cancellation when scheduled job removal fails', async () => {
    const user = {
      id: 'user-1',
      deletedAt: new Date(),
      email: 'a@example.com',
      fname: 'A',
      lname: 'User',
      language: 'en',
      timezone: 'UTC',
    };
    prisma.user.findUnique.mockResolvedValue(user);
    prisma.user.update.mockResolvedValue({
      ...user,
      deletedAt: null,
      deleteScheduledFor: null,
    });
    queue.getJob.mockRejectedValue(new Error('redis unavailable'));

    await expect(service.cancelAccountDeletion('user-1')).resolves.toEqual({
      message: 'Account deletion cancelled',
    });
    expect(prisma.user.update).toHaveBeenCalled();
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ACCOUNT_DELETION_CANCELLED' }),
    );
  });
  describe('create with an email that is already taken', () => {
    const dto = {
      fname: 'Jane',
      lname: 'Doe',
      email: 'jane@example.com',
      password: 'secret123',
      language: 'en',
      accountCurrency: 'USD',
    } as CreateUserDto;

    // Stands in for the table and its case-sensitive unique index on email.
    let rows: { id: string; email: string }[];

    beforeEach(() => {
      rows = [];
      prisma.user.findFirst.mockImplementation(async ({ where }: any) => {
        const wanted = where.email.equals.toLowerCase();
        return rows.find((r) => r.email.toLowerCase() === wanted) ?? null;
      });
      prisma.user.create = jest.fn().mockImplementation(async ({ data }) => {
        if (rows.some((r) => r.email === data.email)) {
          throw new Prisma.PrismaClientKnownRequestError(
            'Unique constraint failed on the fields: (`email`)',
            { code: 'P2002', clientVersion: 'test' },
          );
        }
        const row = { ...data, id: `user-${rows.length + 1}` };
        rows.push(row);
        return row;
      });
      analytics.identifyUser = jest.fn();
      analytics.trackAccountCreated = jest.fn();
      email.sendWelcomeEmail = jest.fn();
    });

    const expectConflict = async (promise: Promise<unknown>) => {
      await expect(promise).rejects.toThrow(ConflictException);
      await expect(promise).rejects.toThrow(
        'User already exists with this email',
      );
    };

    it('rejects a duplicate email without writing', async () => {
      rows.push({ id: 'user-0', email: 'jane@example.com' });

      await expectConflict(service.create(dto));

      expect(prisma.user.create).not.toHaveBeenCalled();
    });

    it.each(['JANE@Example.COM', '  jane@example.com  '])(
      'treats %j as the stored address',
      async (variant) => {
        rows.push({ id: 'user-0', email: 'jane@example.com' });

        await expectConflict(service.create({ ...dto, email: variant }));

        expect(prisma.user.create).not.toHaveBeenCalled();
      },
    );

    it('rejects a case variant of a legacy mixed-case row', async () => {
      rows.push({ id: 'user-0', email: 'Jane@Example.com' });

      await expectConflict(service.create(dto));

      expect(prisma.user.create).not.toHaveBeenCalled();
    });

    it('stores and emails the normalized address', async () => {
      await service.create({ ...dto, email: ' Jane@Example.COM ' });

      expect(rows[0].email).toBe('jane@example.com');
      expect(email.sendWelcomeEmail).toHaveBeenCalledWith(
        'jane@example.com',
        'Jane',
        'Doe',
        'en',
      );
    });

    it('lets one of two concurrent signups win and gives the other a 409', async () => {
      const first = service.create(dto);
      const second = service.create({ ...dto, email: 'JANE@example.com' });

      const results = await Promise.allSettled([first, second]);

      // Both got past the lookup, so only the unique index could stop one.
      expect(prisma.user.create).toHaveBeenCalledTimes(2);
      expect(rows).toHaveLength(1);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const [rejected] = results.filter((r) => r.status === 'rejected');
      expect(rejected.reason).toBeInstanceOf(ConflictException);
      expect(audit.log).toHaveBeenCalledTimes(1);
      expect(email.sendWelcomeEmail).toHaveBeenCalledTimes(1);
    });

    it('passes other database errors through', async () => {
      const failure = new Error('connection lost');
      prisma.user.create.mockRejectedValue(failure);

      await expect(service.create(dto)).rejects.toBe(failure);
    });
  });

  describe('email lookups are case-insensitive', () => {
    const stored = {
      id: 'user-1',
      email: 'Jane@Example.com',
      password: bcrypt.hashSync('secret123', 4),
      deletedAt: null,
      rules: { forex: { take_profit: [], stop_loss: [] } },
    };

    it('prefers the exact trimmed address even when another account differs only by case', async () => {
      prisma.user.findUnique.mockResolvedValue(stored);

      await expect(service.findByEmail('  Jane@Example.com ')).resolves.toBe(
        stored,
      );

      expect(prisma.user.findUnique).toHaveBeenCalledWith({
        where: { email: 'Jane@Example.com' },
      });
      expect(prisma.user.findMany).not.toHaveBeenCalled();
    });

    it('falls back only when the case-insensitive lookup identifies one account', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.user.findMany
        .mockResolvedValueOnce([stored])
        .mockResolvedValueOnce([
          stored,
          { ...stored, id: 'user-2', email: 'jane@example.com' },
        ]);

      await expect(service.findByEmail('JANE@example.com')).resolves.toBe(
        stored,
      );
      await expect(service.findByEmail('JANE@example.com')).resolves.toBeNull();
      expect(prisma.user.findMany).toHaveBeenCalledWith({
        where: { email: { equals: 'jane@example.com', mode: 'insensitive' } },
        take: 2,
      });
    });

    it('signs in regardless of the casing typed when there is one account', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.user.findMany.mockResolvedValue([stored]);

      const user = await service.validateUser('JANE@EXAMPLE.COM', 'secret123');

      expect(user).toMatchObject({ id: 'user-1' });
      expect(user).not.toHaveProperty('password');
    });

    it("treats a re-cased address as the user's own when updating email", async () => {
      prisma.user.findUnique.mockResolvedValue(stored);

      await expect(
        service.verifyEmailUpdate('user-1', 'jane@example.com'),
      ).resolves.toBe(true);
    });

    it("rejects another account's email in a different case", async () => {
      prisma.user.findUnique.mockResolvedValueOnce(stored);
      prisma.user.findFirst.mockResolvedValueOnce({ id: 'user-2' });

      await expect(
        service.verifyEmailUpdate('user-1', 'Taken@Example.com'),
      ).rejects.toThrow('Email already in use');
    });
  });

  const currencyUpdateDb = () =>
    prisma as {
      $queryRaw: jest.Mock<Promise<unknown[]>>;
      $transaction: jest.Mock;
      user: {
        findUniqueOrThrow: jest.Mock;
        update: jest.Mock<Promise<unknown>, [unknown]>;
      };
    };

  it.each([undefined, 'America/Toronto'])(
    'blocks changing the denomination of an established risk account (%s)',
    async (timezone) => {
      const db = currencyUpdateDb();
      db.user.findUniqueOrThrow.mockResolvedValue({ timezone: 'UTC' });
      db.$queryRaw
        .mockResolvedValueOnce([{ accountCurrency: 'usd' }])
        .mockResolvedValueOnce([{ hasHistory: true }]);

      await expect(
        service.update('user-1', {
          accountCurrency: 'eur',
          timezone,
        } as UpdateUserDto),
      ).rejects.toMatchObject({
        response: { code: 'ACCOUNT_CURRENCY_LOCKED' },
      });

      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(db.user.update).not.toHaveBeenCalled();
      expect((audit as { log: jest.Mock }).log).not.toHaveBeenCalled();
      expect(
        (userGateway as { emitUserUpdate: jest.Mock }).emitUserUpdate,
      ).not.toHaveBeenCalled();
    },
  );

  it('lets a user with no monetary history choose a new currency', async () => {
    const db = currencyUpdateDb();
    db.$queryRaw
      .mockResolvedValueOnce([{ accountCurrency: 'usd' }])
      .mockResolvedValueOnce([{ hasHistory: false }]);
    db.user.update.mockResolvedValue({
      id: 'user-1',
      accountCurrency: 'eur',
    });

    await expect(
      service.update('user-1', { accountCurrency: 'eur' } as UpdateUserDto),
    ).resolves.toMatchObject({ accountCurrency: 'eur' });

    expect(db.$queryRaw).toHaveBeenCalledTimes(2);
    expect(db.user.update.mock.calls[0][0]).toMatchObject({
      data: { accountCurrency: 'eur' },
    });
  });

  it('does not reject ordinary profile edits carrying the same currency with different casing', async () => {
    const db = currencyUpdateDb();
    db.$queryRaw.mockResolvedValueOnce([{ accountCurrency: 'usd' }]);
    db.user.update.mockResolvedValue({
      id: 'user-1',
      accountCurrency: 'usd',
    });

    await expect(
      service.update('user-1', {
        fname: 'Jane',
        accountCurrency: 'USD',
      } as UpdateUserDto),
    ).resolves.toMatchObject({ accountCurrency: 'usd' });

    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(db.user.update.mock.calls[0][0]).toMatchObject({
      data: { fname: 'Jane', accountCurrency: 'usd' },
    });
  });

  it.each([undefined, 'America/Toronto'])(
    'rejects a direct recovery address change without updating anything (%s)',
    async (timezone) => {
      prisma.$queryRaw.mockResolvedValue([{ email: 'Old@Example.com' }]);
      prisma.user.findUniqueOrThrow.mockResolvedValue({ timezone: 'UTC' });
      prisma.notificationPreference.findUnique.mockResolvedValue(null);

      await expect(
        service.update('user-1', {
          email: 'New@Example.com',
          timezone,
        } as UpdateUserDto),
      ).rejects.toThrow('Email changes require verification.');

      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(prisma.passwordResetToken.updateMany).not.toHaveBeenCalled();
      expect(userGateway.emitUserUpdate).not.toHaveBeenCalled();
    },
  );

  it('keeps the exact stored email and existing reset links for a casing-only edit', async () => {
    prisma.$queryRaw.mockResolvedValue([{ email: 'Legacy@Example.com' }]);
    prisma.user.update.mockResolvedValue({
      id: 'user-1',
      email: 'Legacy@Example.com',
    });

    await service.update('user-1', {
      email: 'legacy@example.com',
      fname: 'Updated',
    } as UpdateUserDto);

    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          fname: 'Updated',
          updatedAt: expect.any(Date),
          profileRevision: { increment: 1 },
        },
      }),
    );
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
    expect(prisma.passwordResetToken.updateMany).not.toHaveBeenCalled();
  });
});
