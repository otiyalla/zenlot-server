/* eslint-disable @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await */
import {
  AuthService,
  PASSWORD_RESET_COOLDOWN_MS,
  PASSWORD_RESET_TOKEN_TTL_MS,
  hashPasswordResetToken,
} from './auth.service';
import { InvalidPasswordResetTokenError } from '../user/user.service';
import { JwtService, TokenExpiredError } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { UnauthorizedException } from '@nestjs/common';
import * as crypto from 'crypto';
import { UserService } from '../user/user.service';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';
import { AnalyticsService } from '../analytics/analytics.service';
import { AuditService } from '../audit/audit.service';
import { SocketSessionRegistry } from './socket-session-registry.service';
import * as Sentry from '@sentry/nestjs';

jest.mock('@sentry/nestjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

const hashed = (token: string) =>
  `sha256:${crypto.createHash('sha256').update(token).digest('hex')}`;

describe('AuthService', () => {
  let service: AuthService;
  let jwtService: JwtService;
  let configService: ConfigService;
  let prisma: any;
  let userService: any;
  let emailService: any;
  let analytics: any;
  let auditService: any;
  let socketSessions: any;

  const user = {
    id: 'user-1',
    email: 'user@example.com',
    password: 'hashed',
    authVersion: 3,
    isAuthenticated: true,
  };

  const configMock = {
    JWT_SECRET: 'test-secret',
    JWT_REFRESH_SECRET: 'test-refresh-secret',
    JWT_EXPIRES: '3600s',
    JWT_REFRESH_EXPIRES: '7d',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jwtService = {
      sign: jest.fn(),
      verify: jest.fn(),
      decode: jest.fn(() => ({
        exp: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60,
      })),
    } as unknown as JwtService;
    prisma = {
      user: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({ authVersion: 8 }),
      },
      refreshToken: {
        create: jest.fn(),
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        updateMany: jest.fn(),
      },
      pushToken: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      passwordResetToken: {
        create: jest.fn().mockResolvedValue({}),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        findUnique: jest.fn(),
      },
      $queryRaw: jest.fn().mockResolvedValue([{ id: user.id }]),
      $transaction: jest
        .fn()
        .mockImplementation(async (callback: any) => callback(prisma)),
    };
    userService = {
      validateUser: jest.fn(),
      findByEmail: jest.fn(),
      create: jest.fn(),
      resetPassword: jest.fn(),
    };
    emailService = {
      sendPasswordResetLinkEmail: jest.fn(),
    };
    configService = {
      get: jest.fn((key: string) => {
        if (key in configMock)
          return configMock[key as keyof typeof configMock];
        return undefined;
      }),
    } as unknown as ConfigService;

    analytics = {
      trackAuthFailed: jest.fn(),
      trackUserSignedIn: jest.fn(),
      trackTokensRefreshed: jest.fn(),
      trackSessionVerified: jest.fn(),
      trackPasswordReset: jest.fn(),
      trackPasswordResetRequested: jest.fn(),
      trackUserSignedOut: jest.fn(),
    };

    auditService = {
      log: jest.fn(),
    };
    socketSessions = {
      advanceAuthVersion: jest.fn(),
    };

    service = new AuthService(
      jwtService,
      userService as unknown as UserService,
      emailService as unknown as EmailService,
      prisma as unknown as PrismaService,
      configService,
      analytics as unknown as AnalyticsService,
      auditService as unknown as AuditService,
      socketSessions as unknown as SocketSessionRegistry,
    );
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('uses a non-identifying analytics bucket for a failed sign-in to an unknown email', async () => {
    userService.validateUser.mockResolvedValue(null);
    userService.findByEmail.mockResolvedValue(null);

    await expect(
      service.signin('TEST@example.com', 'test-password', '192.0.2.7'),
    ).rejects.toThrow('User not found');

    expect(analytics.trackAuthFailed.mock.calls).toEqual([
      ['anonymous_auth_failure', 'signin', 'invalid_credentials'],
    ]);
  });

  it('keeps the existing internal account ID for a failed sign-in to a known account', async () => {
    userService.validateUser.mockResolvedValue(null);
    userService.findByEmail.mockResolvedValue(user);
    await expect(service.signin(user.email, 'test-password')).rejects.toThrow(
      'User not found',
    );
    expect(analytics.trackAuthFailed.mock.calls).toEqual([
      [user.id, 'signin', 'invalid_credentials'],
    ]);
  });

  it('keeps the IP in the audit record only when token verification is rejected', async () => {
    jest.spyOn(service, 'verifyToken').mockResolvedValue(null);
    const ip = '192.0.2.7';
    await expect(service.verify('bad-token', undefined, ip)).rejects.toThrow(
      'Invalid token',
    );
    expect(analytics.trackAuthFailed.mock.calls).toEqual([
      ['anonymous_auth_failure', 'verify', 'invalid_token'],
    ]);
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'AUTH_VERIFY_FAILED',
        ipAddress: ip,
      }),
    );
  });

  it('does not use the request IP for a failed refresh analytics event', async () => {
    jest
      .spyOn(service, 'verifyRefreshToken')
      .mockRejectedValue(new UnauthorizedException('Invalid refresh token'));
    await expect(
      service.refreshTokens('bad-token', '192.0.2.7'),
    ).rejects.toThrow('Invalid refresh token');
    expect(analytics.trackAuthFailed.mock.calls).toEqual([
      ['anonymous_auth_failure', 'refresh', 'invalid_refresh_token'],
    ]);
  });

  it('signs in and returns tokens', async () => {
    userService.validateUser.mockResolvedValue(user);
    jest
      .spyOn(service, 'createRefreshToken')
      .mockResolvedValue('refresh-token');
    (jwtService.sign as jest.Mock).mockReturnValue('access-token');

    const result = await service.signin(user.email, 'password');

    expect(userService.validateUser).toHaveBeenCalledWith(
      user.email,
      'password',
    );
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: user.id, authVersion: user.authVersion },
      data: { authVersion: { increment: 1 } },
    });
    expect(socketSessions.advanceAuthVersion).toHaveBeenCalledWith(
      user.id,
      user.authVersion + 1,
    );
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(jwtService.sign).toHaveBeenCalledWith(
      {
        email: user.email,
        sub: user.id,
        authVersion: user.authVersion + 1,
      },
      expect.objectContaining({ secret: configMock.JWT_SECRET }),
    );
    expect(result).toEqual(
      expect.objectContaining({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        user: expect.objectContaining({
          email: user.email,
          isAuthenticated: true,
        }),
      }),
    );
  });

  it('signs up with the initial auth version in the access token', async () => {
    userService.create.mockResolvedValue(user);
    jest
      .spyOn(service, 'createRefreshToken')
      .mockResolvedValue('refresh-token');
    (jwtService.sign as jest.Mock).mockReturnValue('access-token');

    await service.signup({ email: user.email } as any);

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(jwtService.sign).toHaveBeenCalledWith(
      {
        email: user.email,
        sub: user.id,
        authVersion: user.authVersion,
      },
      expect.objectContaining({ secret: configMock.JWT_SECRET }),
    );
  });

  it('creates a refresh token and stores it', async () => {
    const randomSpy = jest
      .spyOn(crypto, 'randomBytes')
      .mockImplementation(
        () => Buffer.from('a'.repeat(32)) as unknown as Buffer,
      );
    (jwtService.sign as jest.Mock).mockReturnValue('public-refresh-token');
    prisma.refreshToken.create.mockResolvedValue({ id: 'refresh-1' });

    const result = await service.createRefreshToken({
      email: user.email,
      sub: user.id,
    });

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(jwtService.sign).toHaveBeenCalledWith(
      {
        token:
          '6161616161616161616161616161616161616161616161616161616161616161',
      },
      expect.objectContaining({ secret: configMock.JWT_REFRESH_SECRET }),
    );
    // Only the hash is stored; the raw value lives solely inside the JWT.
    expect(prisma.refreshToken.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: user.id,
          token: hashed(
            '6161616161616161616161616161616161616161616161616161616161616161',
          ),
        }),
      }),
    );
    expect(result).toBe('public-refresh-token');
    randomSpy.mockRestore();
  });

  it('surfaces a database fault (not a 401) when a refresh token cannot be persisted', async () => {
    const randomSpy = jest
      .spyOn(crypto, 'randomBytes')
      .mockImplementation(
        () => Buffer.from('b'.repeat(32)) as unknown as Buffer,
      );
    (jwtService.sign as jest.Mock).mockReturnValue('public-refresh-token');
    const dbError = new Error('db unavailable');
    prisma.refreshToken.create.mockRejectedValue(dbError);

    await expect(
      service.createRefreshToken({
        email: user.email,
        sub: user.id,
      }),
    ).rejects.toBe(dbError);
    randomSpy.mockRestore();
  });

  it('verifies refresh token and returns user payload', async () => {
    (jwtService.verify as jest.Mock).mockReturnValue({
      token: 'db-refresh-token',
    });
    prisma.refreshToken.findFirst.mockResolvedValue({
      token: 'db-refresh-token',
      isRevoked: false,
      revokedAt: null,
      user: { ...user, password: 'hashed' },
    });

    const result = await service.verifyRefreshToken('public-refresh-token');

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(jwtService.verify).toHaveBeenCalledWith('public-refresh-token', {
      secret: configMock.JWT_REFRESH_SECRET,
    });

    expect(prisma.refreshToken.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          token: { in: [hashed('db-refresh-token'), 'db-refresh-token'] },
          expiresAt: { gt: expect.any(Date) },
        },
      }),
    );
    expect(result).toEqual({
      user: { ...user, password: undefined, isAuthenticated: true },
      token: 'db-refresh-token',
      isRevoked: false,
      revokedAt: null,
    });
  });

  it('rejects an access token after the user auth version changes', async () => {
    (jwtService.verify as jest.Mock).mockReturnValue({
      email: user.email,
      sub: user.id,
      authVersion: user.authVersion - 1,
    });
    userService.findByEmail.mockResolvedValue(user);

    await expect(service.verifyToken('old-access-token')).resolves.toBeNull();
  });

  it('rejects a legacy access token without an auth version', async () => {
    (jwtService.verify as jest.Mock).mockReturnValue({
      email: user.email,
      sub: user.id,
    });

    await expect(
      service.verifyToken('legacy-access-token'),
    ).resolves.toBeNull();
    expect(userService.findByEmail).not.toHaveBeenCalled();
  });

  it('rejects unknown or expired refresh tokens', async () => {
    (jwtService.verify as jest.Mock).mockReturnValue({
      token: 'unknown-token',
    });
    prisma.refreshToken.findFirst.mockResolvedValue(null);

    await expect(
      service.verifyRefreshToken('public-refresh-token'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('fails sign-in when existing session revocation is unavailable', async () => {
    userService.validateUser.mockResolvedValue(user);
    const revocationError = new Error('refresh-token database unavailable');
    prisma.refreshToken.updateMany.mockRejectedValue(revocationError);
    const createRefreshToken = jest
      .spyOn(service, 'createRefreshToken')
      .mockResolvedValue('unused');

    await expect(service.signin(user.email, 'password')).rejects.toBe(
      revocationError,
    );
    expect(createRefreshToken).not.toHaveBeenCalled();
  });

  it('does not sign in when a password reset wins the credential claim', async () => {
    userService.validateUser.mockResolvedValue(user);
    prisma.user.updateMany.mockResolvedValue({ count: 0 });
    const createRefreshToken = jest.spyOn(service, 'createRefreshToken');

    await expect(
      service.signin(user.email, 'old-password'),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
    expect(createRefreshToken).not.toHaveBeenCalled();
  });

  it('surfaces a database fault (not a 401) from verify when revocation is unavailable', async () => {
    jest.spyOn(service, 'verifyToken').mockResolvedValue(null);
    jest
      .spyOn(service, 'verifyRefreshToken')
      .mockResolvedValue({ user, token: 'old-db-token' } as any);
    jest
      .spyOn(service, 'createRefreshToken')
      .mockResolvedValue('new-refresh-token');
    const revocationError = new Error('refresh-token database unavailable');
    jest
      .spyOn(service as any, 'revokeRefreshToken')
      .mockRejectedValue(revocationError);

    await expect(
      service.verify('expired-access-token', 'valid-refresh-token'),
    ).rejects.toBe(revocationError);
    expect(auditService.log).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'AUTH_VERIFY_FAILED' }),
    );
  });

  it('fails sign-out when session revocation is unavailable', async () => {
    const revocationError = new Error('refresh-token database unavailable');
    jest
      .spyOn(service as any, 'revokeAllRefreshTokens')
      .mockRejectedValue(revocationError);

    await expect(service.signout(user.id)).rejects.toBe(revocationError);
    expect(analytics.trackUserSignedOut).not.toHaveBeenCalled();
    expect(analytics.trackAuthFailed).toHaveBeenCalledWith(
      user.id,
      'signout',
      'server_error',
    );
  });

  it('bumps the auth version before revoking tokens in the same committed sign-out transaction', async () => {
    const steps: string[] = [];
    const tx = {
      user: {
        update: jest.fn(async () => {
          await Promise.resolve();
          steps.push('user update finished');
          return { authVersion: 8 };
        }),
      },
      refreshToken: {
        updateMany: jest.fn(async () => {
          steps.push('refresh tokens revoked');
          return { count: 2 };
        }),
      },
    };
    prisma.$transaction.mockImplementationOnce(
      async (callback: (client: typeof tx) => Promise<unknown>) => {
        const result = await callback(tx);
        steps.push('database committed');
        return result;
      },
    );
    socketSessions.advanceAuthVersion.mockImplementationOnce(() => {
      steps.push('socket sessions invalidated');
    });

    await service.signout(user.id);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
    expect(tx.user.update).toHaveBeenCalledTimes(1);
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: user.id },
      data: { authVersion: { increment: 1 } },
      select: { authVersion: true },
    });
    expect(tx.refreshToken.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { userId: user.id, isRevoked: false },
      data: { isRevoked: true, revokedAt: expect.any(Date) },
    });
    expect(steps).toEqual([
      'user update finished',
      'refresh tokens revoked',
      'database committed',
      'socket sessions invalidated',
    ]);
    expect(socketSessions.advanceAuthVersion).toHaveBeenCalledWith(user.id, 8);
  });

  it('does not publish sign-out effects when the transaction fails to commit', async () => {
    const tx = {
      user: { update: jest.fn().mockResolvedValue({ authVersion: 8 }) },
      refreshToken: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) },
    };
    const error = new Error('commit failed');
    prisma.$transaction.mockImplementationOnce(
      async (callback: (client: typeof tx) => Promise<unknown>) => {
        await callback(tx);
        throw error;
      },
    );

    await expect(service.signout(user.id)).rejects.toBe(error);

    expect(tx.user.update).toHaveBeenCalledTimes(1);
    expect(tx.refreshToken.updateMany).toHaveBeenCalledTimes(1);
    expect(socketSessions.advanceAuthVersion).not.toHaveBeenCalled();
    expect(prisma.pushToken.deleteMany).not.toHaveBeenCalled();
    expect(analytics.trackUserSignedOut).not.toHaveBeenCalled();
    expect(auditService.log).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'AUTH_SIGNOUT_SUCCESS' }),
    );
  });

  it('does not report sign-out when the auth version cannot be bumped', async () => {
    prisma.user.update.mockRejectedValue(new Error('database unavailable'));

    await expect(service.signout(user.id)).rejects.toThrow(
      'database unavailable',
    );
    expect(socketSessions.advanceAuthVersion).not.toHaveBeenCalled();
    expect(prisma.pushToken.deleteMany).not.toHaveBeenCalled();
    expect(analytics.trackUserSignedOut).not.toHaveBeenCalled();
  });

  it("removes the user's push tokens on sign-out", async () => {
    jest
      .spyOn(service as any, 'revokeAllRefreshTokens')
      .mockResolvedValue(undefined);

    await service.signout(user.id);

    expect(prisma.pushToken.deleteMany).toHaveBeenCalledWith({
      where: { userId: user.id },
    });
    expect(analytics.trackUserSignedOut).toHaveBeenCalledWith(user.id);
  });

  it('does not touch push tokens when session revocation fails', async () => {
    jest
      .spyOn(service as any, 'revokeAllRefreshTokens')
      .mockRejectedValue(new Error('refresh-token database unavailable'));

    await expect(service.signout(user.id)).rejects.toThrow();

    expect(prisma.pushToken.deleteMany).not.toHaveBeenCalled();
  });

  it('still signs out when push-token removal fails', async () => {
    jest
      .spyOn(service as any, 'revokeAllRefreshTokens')
      .mockResolvedValue(undefined);
    prisma.pushToken.deleteMany.mockRejectedValue(
      new Error('push-token database unavailable'),
    );

    await expect(service.signout(user.id)).resolves.toBeUndefined();

    expect(analytics.trackUserSignedOut).toHaveBeenCalledWith(user.id);
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'AUTH_SIGNOUT_SUCCESS' }),
    );
  });

  it('does not mint a replacement token when refresh revocation fails', async () => {
    jest
      .spyOn(service, 'verifyRefreshToken')
      .mockResolvedValue({ user, token: 'old-db-token' } as any);
    const revocationError = new Error('refresh-token database unavailable');
    const revoke = jest
      .spyOn(service as any, 'revokeRefreshToken')
      .mockRejectedValue(revocationError);
    const createRefreshToken = jest
      .spyOn(service, 'createRefreshToken')
      .mockResolvedValue('must-not-be-created');

    // A server fault must not look like a rejected session (401): the client
    // keeps the still-valid refresh token and retries.
    await expect(service.refreshTokens('old-public-token')).rejects.toBe(
      revocationError,
    );
    expect(revoke).toHaveBeenCalledWith('old-db-token', prisma);
    expect(createRefreshToken).not.toHaveBeenCalled();
  });

  it('returns the verified payload when the access token is valid', async () => {
    const payload = { id: 'user-1', email: 'user@example.com' };
    jest.spyOn(service, 'verifyToken').mockResolvedValue(payload as any);

    const result = await service.verify('valid-access-token');

    expect(result).toBe(payload);
  });

  it('rejects an invalid access token with a 401 when no refresh token is supplied', async () => {
    jest.spyOn(service, 'verifyToken').mockResolvedValue(null);
    const verifyRefreshToken = jest.spyOn(service, 'verifyRefreshToken');

    await expect(service.verify('expired-access-token')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(verifyRefreshToken).not.toHaveBeenCalled();
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'AUTH_VERIFY_FAILED' }),
    );
  });

  it('treats an empty refresh token like a missing one', async () => {
    jest.spyOn(service, 'verifyToken').mockResolvedValue(null);

    await expect(
      service.verify('expired-access-token', ''),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('refreshes tokens when the access token is invalid and refresh token is valid', async () => {
    jest.spyOn(service, 'verifyToken').mockResolvedValue(null);
    jest
      .spyOn(service, 'verifyRefreshToken')
      .mockResolvedValue({ user, token: 'refresh-db-token' } as any);
    jest
      .spyOn(service, 'createRefreshToken')
      .mockResolvedValue('new-refresh-token');

    const revokeSpy = jest
      .spyOn(service as any, 'revokeRefreshToken')
      .mockResolvedValue(true);

    (jwtService.sign as jest.Mock).mockReturnValue('new-access-token');

    const result = await service.verify(
      'expired-access-token',
      'valid-refresh-token',
    );

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(jwtService.sign).toHaveBeenCalledWith(
      {
        email: 'user@example.com',
        sub: 'user-1',
        authVersion: user.authVersion,
      },
      expect.objectContaining({ secret: configMock.JWT_SECRET }),
    );
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: user.id, authVersion: user.authVersion },
      data: { authVersion: user.authVersion },
    });
    expect(revokeSpy).toHaveBeenCalledWith('refresh-db-token', prisma);
    expect(prisma.user.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      revokeSpy.mock.invocationCallOrder[0],
    );
    expect(result).toEqual(
      expect.objectContaining({
        id: 'user-1',
        email: 'user@example.com',
        accessToken: 'new-access-token',
        refreshToken: 'new-refresh-token',
      }),
    );
  });

  it('takes the user row lock before reading the successor', async () => {
    jest
      .spyOn(service, 'verifyRefreshToken')
      .mockResolvedValue({ user, token: 'old-db-token' } as any);
    prisma.refreshToken.updateMany.mockResolvedValue({ count: 0 });
    prisma.refreshToken.findFirst.mockResolvedValue({ revokedAt: new Date() });
    prisma.refreshToken.findUnique.mockResolvedValue({
      isRevoked: false,
      expiresAt: new Date(Date.now() + 60_000),
    });
    (jwtService.sign as jest.Mock).mockImplementation((claims: any) =>
      claims.token ? `public:${claims.token}` : 'new-access-token',
    );

    await service.refreshTokens('old-public-token');

    // Rotation holds this lock until it commits, so reading the successor
    // behind it cannot observe a token that is about to be revoked.
    const lastLock = prisma.user.updateMany.mock.invocationCallOrder.at(-1)!;
    const successorRead =
      prisma.refreshToken.findUnique.mock.invocationCallOrder.at(-1)!;
    expect(lastLock).toBeLessThan(successorRead);
  });

  it("returns the concurrent winner's successor instead of minting a second one", async () => {
    jest
      .spyOn(service, 'verifyRefreshToken')
      .mockResolvedValue({ user, token: 'old-db-token' } as any);
    prisma.refreshToken.updateMany.mockResolvedValue({ count: 0 });
    // The winner revoked it moments ago.
    prisma.refreshToken.findFirst.mockResolvedValue({ revokedAt: new Date() });
    prisma.refreshToken.findUnique.mockResolvedValue({
      isRevoked: false,
      expiresAt: new Date(Date.now() + 60_000),
    });
    (jwtService.sign as jest.Mock).mockImplementation((claims: any) =>
      claims.token ? `public:${claims.token}` : 'new-access-token',
    );
    const createRefreshToken = jest.spyOn(service, 'createRefreshToken');

    const result = await service.refreshTokens('old-public-token');

    // Two transactions: the rotation attempt that lost the race, then the
    // locked re-read of the winner's successor (an unlocked read could see it
    // active in the instant before a further rotation replaced it).
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
      where: {
        token: { in: [hashed('old-db-token'), 'old-db-token'] },
        isRevoked: false,
      },
      data: { isRevoked: true, revokedAt: expect.any(Date) },
    });
    expect(createRefreshToken).not.toHaveBeenCalled();
    const successor = crypto
      .createHmac('sha256', configMock.JWT_REFRESH_SECRET)
      .update('rotate:old-db-token')
      .digest('hex');
    expect(prisma.refreshToken.findUnique).toHaveBeenCalledWith({
      where: { token: hashed(successor) },
    });
    expect(result.refreshToken).toBe(`public:${successor}`);
  });

  it('rejects a concurrently claimed token whose successor is gone', async () => {
    jest
      .spyOn(service, 'verifyRefreshToken')
      .mockResolvedValue({ user, token: 'old-db-token' } as any);
    prisma.refreshToken.updateMany.mockResolvedValue({ count: 0 });
    prisma.refreshToken.findUnique.mockResolvedValue(null);

    await expect(
      service.refreshTokens('old-public-token'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('includes the current auth version in dedicated refresh access tokens', async () => {
    jest
      .spyOn(service, 'verifyRefreshToken')
      .mockResolvedValue({ user, token: 'old-db-token' } as any);
    jest.spyOn(service as any, 'revokeRefreshToken').mockResolvedValue(true);
    jest
      .spyOn(service, 'createRefreshToken')
      .mockResolvedValue('new-refresh-token');
    (jwtService.sign as jest.Mock).mockReturnValue('new-access-token');

    await service.refreshTokens('old-public-token');

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(jwtService.sign).toHaveBeenCalledWith(
      {
        email: user.email,
        sub: user.id,
        authVersion: user.authVersion,
      },
      expect.objectContaining({ secret: configMock.JWT_SECRET }),
    );
  });

  it('does not rotate after password reset changes the auth version', async () => {
    jest
      .spyOn(service, 'verifyRefreshToken')
      .mockResolvedValue({ user, token: 'old-db-token' } as any);
    prisma.user.updateMany.mockResolvedValue({ count: 0 });
    const revoke = jest.spyOn(service as any, 'revokeRefreshToken');
    const createRefreshToken = jest.spyOn(service, 'createRefreshToken');

    await expect(
      service.refreshTokens('old-public-token'),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: user.id, authVersion: user.authVersion },
      data: { authVersion: user.authVersion },
    });
    expect(revoke).not.toHaveBeenCalled();
    expect(createRefreshToken).not.toHaveBeenCalled();
  });

  describe('refresh failure classification', () => {
    it('rejects a malformed or expired refresh JWT with a 401', async () => {
      (jwtService.verify as jest.Mock).mockImplementation(() => {
        throw new TokenExpiredError('jwt expired', new Date());
      });

      await expect(
        service.refreshTokens('expired-public-token'),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(prisma.refreshToken.findFirst).not.toHaveBeenCalled();
    });

    it('surfaces a database fault during the refresh-token lookup as a server error', async () => {
      (jwtService.verify as jest.Mock).mockReturnValue({ token: 'db-token' });
      const dbError = new Error('connection refused');
      prisma.refreshToken.findFirst.mockRejectedValue(dbError);

      await expect(service.refreshTokens('public-token')).rejects.toBe(dbError);
      expect(auditService.log).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: 'AUTH_REFRESH_FAILED' }),
      );
    });

    it('still rejects a revoked refresh token with a 401', async () => {
      (jwtService.verify as jest.Mock).mockReturnValue({ token: 'db-token' });
      prisma.refreshToken.findFirst.mockResolvedValue(null);

      await expect(
        service.refreshTokens('public-token'),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'AUTH_REFRESH_FAILED' }),
      );
    });
  });

  describe('refresh-token expiry', () => {
    const DAY = 24 * 60 * 60;

    it.each([
      ['7d', 7 * DAY],
      ['1w', 7 * DAY],
      ['7 days', 7 * DAY],
      ['12h', 12 * 60 * 60],
      ['3600s', 3600],
    ])(
      'stores the expiry the JWT carries for JWT_REFRESH_EXPIRES=%s',
      async (value, expectedSeconds) => {
        const realJwt = new JwtService();
        const svc = new AuthService(
          realJwt,
          userService as unknown as UserService,
          emailService as unknown as EmailService,
          prisma as unknown as PrismaService,
          {
            get: (key: string) =>
              key === 'JWT_REFRESH_EXPIRES'
                ? value
                : configMock[key as keyof typeof configMock],
          } as unknown as ConfigService,
          analytics as unknown as AnalyticsService,
          auditService as unknown as AuditService,
          socketSessions as unknown as SocketSessionRegistry,
        );
        const issuedAt = Date.now() / 1000;

        const publicToken = await svc.createRefreshToken({
          email: user.email,
          sub: user.id,
        });

        const { exp } = realJwt.decode<{ exp: number }>(publicToken);
        const { expiresAt } = prisma.refreshToken.create.mock.calls[0][0].data;
        expect(expiresAt.getTime()).toBe(exp * 1000);
        expect(Math.abs(exp - (issuedAt + expectedSeconds))).toBeLessThan(5);
      },
    );
  });

  describe('Sentry noise', () => {
    it('does not report routine expired access tokens', async () => {
      (jwtService.verify as jest.Mock).mockImplementation(() => {
        throw new TokenExpiredError('jwt expired', new Date());
      });

      await expect(service.verifyToken('expired')).resolves.toBeNull();
      expect(Sentry.captureException).not.toHaveBeenCalled();
    });

    it('does not report a token whose auth version is stale', async () => {
      (jwtService.verify as jest.Mock).mockReturnValue({
        email: user.email,
        sub: user.id,
        authVersion: user.authVersion - 1,
      });
      userService.findByEmail.mockResolvedValue(user);

      await expect(service.verifyToken('stale')).resolves.toBeNull();
      expect(Sentry.captureException).not.toHaveBeenCalled();
    });

    it('reports and propagates unexpected failures while verifying an access token (5xx, not 401)', async () => {
      (jwtService.verify as jest.Mock).mockReturnValue({
        email: user.email,
        sub: user.id,
        authVersion: user.authVersion,
      });
      const dbError = new Error('db down');
      userService.findByEmail.mockRejectedValue(dbError);

      await expect(service.verifyToken('valid')).rejects.toBe(dbError);
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      // /auth/verify surfaces it as a server error, not an invalid token.
      await expect(service.verify('valid')).rejects.toBe(dbError);
      expect(auditService.log).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: 'AUTH_VERIFY_FAILED' }),
      );
    });

    it('does not report a rejected refresh token', async () => {
      (jwtService.verify as jest.Mock).mockReturnValue({ token: 'db-token' });
      prisma.refreshToken.findFirst.mockResolvedValue(null);

      await expect(
        service.refreshTokens('public-token'),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(Sentry.captureException).not.toHaveBeenCalled();
    });
  });

  describe('password reset link', () => {
    const account = {
      id: user.id,
      email: user.email,
      fname: 'Jane',
      language: 'fr',
      authVersion: user.authVersion,
    };
    // Lets the background reset job settle with the mocked dependencies.
    const flush = () => new Promise((resolve) => setImmediate(resolve));

    beforeEach(() => {
      userService.resetPassword.mockResolvedValue({ id: user.id });
      emailService.sendPasswordResetLinkEmail.mockResolvedValue(true);
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    describe('requestPasswordReset', () => {
      it('stores a hashed, expiring token, then emails the raw token', async () => {
        jest.useFakeTimers({
          now: new Date('2026-11-10T10:00:00Z'),
          doNotFake: ['setImmediate'],
        });
        userService.findByEmail.mockResolvedValue(account);

        await expect(service.requestPasswordReset(user.email)).resolves.toBe(
          true,
        );
        await flush();

        // Older links for the account are replaced by the new one.
        expect(prisma.passwordResetToken.deleteMany).toHaveBeenCalledWith({
          where: { userId: user.id },
        });
        const [{ data }] = prisma.passwordResetToken.create.mock.calls[0];
        expect(data.userId).toBe(user.id);
        expect(data.expiresAt).toEqual(
          new Date(Date.now() + PASSWORD_RESET_TOKEN_TTL_MS),
        );

        expect(emailService.sendPasswordResetLinkEmail).toHaveBeenCalledWith(
          user.email,
          expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
          'Jane',
          'fr',
          PASSWORD_RESET_TOKEN_TTL_MS / 60_000,
        );
        const [, token] = emailService.sendPasswordResetLinkEmail.mock.calls[0];
        // Only the hash is persisted.
        expect(data.tokenHash).toBe(hashPasswordResetToken(token));
        expect(data.tokenHash).not.toContain(token);
        // The token is written before the email goes out.
        expect(
          prisma.passwordResetToken.create.mock.invocationCallOrder[0],
        ).toBeLessThan(
          emailService.sendPasswordResetLinkEmail.mock.invocationCallOrder[0],
        );
      });

      it('changes nothing about the account at request time', async () => {
        userService.findByEmail.mockResolvedValue(account);

        await service.requestPasswordReset(user.email);
        await flush();

        // No password change, no session revocation.
        expect(userService.resetPassword).not.toHaveBeenCalled();
        expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
        expect(socketSessions.advanceAuthVersion).not.toHaveBeenCalled();
      });

      it('answers an unknown email like a sent one, without storing or sending anything', async () => {
        userService.findByEmail.mockResolvedValue(null);

        await expect(
          service.requestPasswordReset('nobody@example.com'),
        ).resolves.toBe(true);
        await flush();

        expect(prisma.passwordResetToken.create).not.toHaveBeenCalled();
        expect(emailService.sendPasswordResetLinkEmail).not.toHaveBeenCalled();
      });

      it('does not store or email a link when the account version changed, and allows a retry', async () => {
        userService.findByEmail.mockResolvedValue(account);
        prisma.$queryRaw.mockResolvedValueOnce([]);

        await expect(service.requestPasswordReset(user.email)).resolves.toBe(
          true,
        );
        await flush();
        expect(prisma.passwordResetToken.deleteMany).not.toHaveBeenCalled();
        expect(prisma.passwordResetToken.create).not.toHaveBeenCalled();
        expect(emailService.sendPasswordResetLinkEmail).not.toHaveBeenCalled();

        await service.requestPasswordReset(user.email);
        await flush();
        expect(prisma.passwordResetToken.create).toHaveBeenCalledTimes(1);
        expect(emailService.sendPasswordResetLinkEmail).toHaveBeenCalledTimes(
          1,
        );
      });

      it.each([true, false])(
        'acknowledges before looking up the address (registered: %s)',
        async (registered) => {
          userService.findByEmail.mockResolvedValue(
            registered ? account : null,
          );

          await expect(service.requestPasswordReset(user.email)).resolves.toBe(
            true,
          );
          expect(userService.findByEmail).not.toHaveBeenCalled();
          expect(prisma.$transaction).not.toHaveBeenCalled();
          expect(
            emailService.sendPasswordResetLinkEmail,
          ).not.toHaveBeenCalled();

          await flush();
          expect(userService.findByEmail).toHaveBeenCalledWith(user.email);
          expect(emailService.sendPasswordResetLinkEmail).toHaveBeenCalledTimes(
            registered ? 1 : 0,
          );
        },
      );

      it('acknowledges even when the background lookup fails', async () => {
        userService.findByEmail.mockRejectedValueOnce(
          new Error('lookup failed'),
        );

        await expect(service.requestPasswordReset(user.email)).resolves.toBe(
          true,
        );
        await flush();
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(emailService.sendPasswordResetLinkEmail).not.toHaveBeenCalled();
      });

      it('sends one link per address per cooldown, whatever its casing', async () => {
        userService.findByEmail.mockResolvedValue(account);

        await service.requestPasswordReset(user.email);
        await service.requestPasswordReset(user.email.toUpperCase());
        await flush();

        expect(prisma.passwordResetToken.create).toHaveBeenCalledTimes(1);
        expect(emailService.sendPasswordResetLinkEmail).toHaveBeenCalledTimes(
          1,
        );
      });

      it('allows another link once the cooldown has passed', async () => {
        jest.useFakeTimers({
          now: new Date('2026-11-10T10:00:00Z'),
          doNotFake: ['setImmediate'],
        });
        userService.findByEmail.mockResolvedValue(account);

        await service.requestPasswordReset(user.email);
        await flush();
        jest.setSystemTime(Date.now() + PASSWORD_RESET_COOLDOWN_MS);
        await service.requestPasswordReset(user.email);
        await flush();

        expect(emailService.sendPasswordResetLinkEmail).toHaveBeenCalledTimes(
          2,
        );
      });

      it.each([true, false])(
        'lifts the cooldown after an email failure (rejected: %s)',
        async (rejected) => {
          userService.findByEmail.mockResolvedValue(account);
          if (rejected) {
            emailService.sendPasswordResetLinkEmail.mockRejectedValueOnce(
              new Error('email failed'),
            );
          } else {
            emailService.sendPasswordResetLinkEmail.mockResolvedValueOnce(
              false,
            );
          }

          await service.requestPasswordReset(user.email);
          await flush();
          await service.requestPasswordReset(user.email);
          await flush();

          expect(emailService.sendPasswordResetLinkEmail).toHaveBeenCalledTimes(
            2,
          );
        },
      );

      it('sends nothing and lifts the cooldown when the token cannot be stored', async () => {
        userService.findByEmail.mockResolvedValue(account);
        const dbError = new Error('db down');
        prisma.passwordResetToken.create.mockRejectedValueOnce(dbError);

        await expect(service.requestPasswordReset(user.email)).resolves.toBe(
          true,
        );
        await flush();
        expect(emailService.sendPasswordResetLinkEmail).not.toHaveBeenCalled();

        await service.requestPasswordReset(user.email);
        await flush();
        expect(emailService.sendPasswordResetLinkEmail).toHaveBeenCalledTimes(
          1,
        );
      });
    });

    describe('confirmPasswordReset', () => {
      const token = 'emailed-token';
      const validRow = () => ({
        userId: user.id,
        usedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
      });

      it('sets the password through the token-gated reset', async () => {
        prisma.passwordResetToken.findUnique.mockResolvedValue(validRow());

        await expect(
          service.confirmPasswordReset(token, 'new-password-1'),
        ).resolves.toBe(true);

        expect(prisma.passwordResetToken.findUnique).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { tokenHash: hashPasswordResetToken(token) },
          }),
        );
        expect(userService.resetPassword).toHaveBeenCalledWith(
          user.id,
          'new-password-1',
          { resetTokenHash: hashPasswordResetToken(token) },
        );
        expect(analytics.trackPasswordReset).toHaveBeenCalledWith(user.id);
        expect(auditService.log).toHaveBeenCalledWith(
          expect.objectContaining({ action: 'PASSWORD_RESET_SUCCESS' }),
        );
      });

      it.each([
        ['unknown', null],
        ['already used', { ...validRow(), usedAt: new Date() }],
        ['expired', { ...validRow(), expiresAt: new Date(Date.now() - 1_000) }],
      ])(
        'rejects an %s token without touching the password',
        async (_, row) => {
          prisma.passwordResetToken.findUnique.mockResolvedValue(row);

          await expect(
            service.confirmPasswordReset(token, 'new-password-1'),
          ).rejects.toBeInstanceOf(InvalidPasswordResetTokenError);
          expect(userService.resetPassword).not.toHaveBeenCalled();
        },
      );

      it('surfaces a token spent concurrently as invalid', async () => {
        prisma.passwordResetToken.findUnique.mockResolvedValue(validRow());
        userService.resetPassword.mockRejectedValue(
          new InvalidPasswordResetTokenError(),
        );

        await expect(
          service.confirmPasswordReset(token, 'new-password-1'),
        ).rejects.toBeInstanceOf(InvalidPasswordResetTokenError);
        expect(analytics.trackPasswordReset).not.toHaveBeenCalled();
      });
    });
  });
});
