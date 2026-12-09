import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';
import { EmailChangeService } from './email-change.service';
import { SocketSessionRegistry } from './socket-session-registry.service';

const session = { id: 'user-1', authVersion: 4 };
const oldEmail = 'Old@Example.test';
const newEmail = 'new@example.test';
const password = 'test-password-123';
const passwordHash = bcrypt.hashSync(password, 4);
const TEST_SECRET = 'value-used-only-by-mock-tests';
const requestIp = '2001:db8::1';
const location = 'Ottawa, Ontario, Canada';

function setup() {
  const tx = {
    $queryRaw: jest
      .fn()
      .mockResolvedValue([
        { email: oldEmail, authVersion: 4, deletedAt: null, language: 'en' },
      ]),
    user: {
      findUnique: jest.fn().mockResolvedValue({ password: passwordHash }),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({ authVersion: 5 }),
    },
    accountEmailChange: {
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockResolvedValue(undefined),
    },
    accountEmailChangeRate: {
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue(undefined),
    },
    passwordResetToken: {
      updateMany: jest.fn().mockResolvedValue({ count: 2 }),
    },
    refreshToken: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) },
    pushToken: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
    auditLog: { create: jest.fn().mockResolvedValue(undefined) },
  };
  const prisma = {
    ...tx,
    $transaction: jest.fn(
      async (work: (client: typeof tx) => Promise<unknown>) => work(tx),
    ),
  };
  const mail = {
    sendEmailChangeCode: jest
      .fn<Promise<boolean>, [string, string, string, number]>()
      .mockResolvedValue(true),
    sendEmailChangedNotice: jest.fn().mockResolvedValue(true),
  };
  const sockets = { advanceAuthVersion: jest.fn() };
  const config = {
    get: (key: string) =>
      key === 'JWT_SECRET'
        ? TEST_SECRET
        : key === 'EMAIL_CHANGE_METADATA_PROXY_IP'
          ? '10.0.0.2'
          : undefined,
  };
  const service = new EmailChangeService(
    prisma as unknown as PrismaService,
    config as ConfigService,
    mail as unknown as EmailService,
    sockets as unknown as SocketSessionRegistry,
  );
  async function issue() {
    await service.request(session, 'New@Example.test', password, {
      ip: requestIp,
      location,
    });
    const [, code] = mail.sendEmailChangeCode.mock.calls[0];
    const { create: pending } = tx.accountEmailChange.upsert.mock
      .calls[0][0] as { create: Record<string, unknown> };
    tx.accountEmailChange.findUnique.mockResolvedValue(pending);
    return { code, pending };
  }
  return { tx, prisma, mail, sockets, service, issue };
}

describe('EmailChangeService', () => {
  it('requires the current password and persists the per-account request count even on rejection', async () => {
    const { service, tx, mail } = setup();
    await expect(
      service.request(session, newEmail, 'wrong-password', {}),
    ).rejects.toThrow('Could not verify');
    expect(tx.accountEmailChangeRate.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: session.id },
        update: expect.objectContaining({ attempts: 1 }),
      }),
    );
    expect(tx.accountEmailChange.upsert).not.toHaveBeenCalled();
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(mail.sendEmailChangeCode).not.toHaveBeenCalled();
  });

  it('blocks attempts at the durable per-account request limit before comparing a password', async () => {
    const { service, tx, mail } = setup();
    tx.accountEmailChangeRate.findUnique.mockResolvedValue({
      expiresAt: new Date(Date.now() + 60_000),
      attempts: 5,
    });
    await expect(
      service.request(session, newEmail, password, {}),
    ).rejects.toMatchObject({ status: 429 });
    expect(tx.user.findUnique).not.toHaveBeenCalled();
    expect(mail.sendEmailChangeCode).not.toHaveBeenCalled();
  });

  it('keeps login unchanged and sends only the short-lived code to the proposed new address', async () => {
    const { tx, mail, issue } = setup();
    const { code, pending } = await issue();
    expect(mail.sendEmailChangeCode).toHaveBeenCalledWith(
      newEmail,
      expect.stringMatching(/^\d{8}$/),
      'en',
      15,
    );
    expect(pending).toMatchObject({
      newEmail,
      oldEmail,
      authVersion: session.authVersion,
      codeDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(pending.codeDigest).not.toBe(code);
    expect(pending).not.toHaveProperty('code');
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(mail.sendEmailChangedNotice).not.toHaveBeenCalled();
  });

  it('does not rotate a still-live code or reset its attempts on another request', async () => {
    const { service, tx, mail, issue } = setup();
    await issue();
    await expect(
      service.request(session, 'other@example.test', password, {}),
    ).rejects.toMatchObject({ status: 429 });
    expect(tx.accountEmailChange.upsert).toHaveBeenCalledTimes(1);
    expect(mail.sendEmailChangeCode).toHaveBeenCalledTimes(1);
  });

  it('cleans up a failed verification delivery without changing login', async () => {
    const { service, tx, mail } = setup();
    mail.sendEmailChangeCode.mockResolvedValue(false);
    await expect(
      service.request(session, newEmail, password, {}),
    ).rejects.toMatchObject({ status: 503 });
    expect(tx.accountEmailChange.deleteMany).toHaveBeenCalledWith({
      where: { userId: session.id, codeDigest: expect.any(String) },
    });
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it('spends the challenge, reset links and refresh sessions with the verified write, then alerts both addresses', async () => {
    const { service, tx, mail, sockets, issue } = setup();
    const { code } = await issue();
    await expect(
      service.confirm(session, 'NEW@example.test', code),
    ).resolves.toEqual({ success: true });
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: session.id },
      data: {
        email: newEmail,
        emailVerified: true,
        emailVerificationToken: null,
        emailVerificationTokenExpiry: null,
        authVersion: { increment: 1 },
      },
      select: { authVersion: true },
    });
    expect(tx.passwordResetToken.updateMany).toHaveBeenCalledWith({
      where: { userId: session.id, usedAt: null },
      data: { usedAt: expect.any(Date) },
    });
    expect(tx.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { userId: session.id, isRevoked: false },
      data: { isRevoked: true, revokedAt: expect.any(Date) },
    });
    expect(tx.pushToken.deleteMany).toHaveBeenCalledWith({
      where: { userId: session.id },
    });
    expect(tx.accountEmailChange.delete).toHaveBeenCalledWith({
      where: { userId: session.id },
    });
    expect(sockets.advanceAuthVersion).toHaveBeenCalledWith(session.id, 5);
    expect(
      sockets.advanceAuthVersion.mock.invocationCallOrder[0],
    ).toBeGreaterThan(tx.auditLog.create.mock.invocationCallOrder[0]);
    expect(mail.sendEmailChangedNotice).toHaveBeenCalledTimes(2);
    for (const destination of [oldEmail, newEmail]) {
      expect(mail.sendEmailChangedNotice).toHaveBeenCalledWith(
        destination,
        {
          oldEmail,
          newEmail,
          requestIp,
          location,
          changedAt: expect.any(Date),
        },
        'en',
      );
    }
    tx.accountEmailChange.findUnique.mockResolvedValue(null);
    await expect(service.confirm(session, newEmail, code)).rejects.toThrow(
      'invalid or expired',
    );
    expect(tx.user.update).toHaveBeenCalledTimes(1);
  });

  it('does not send completion notices on transaction failure', async () => {
    const { service, tx, mail, sockets, issue } = setup();
    const { code } = await issue();
    tx.refreshToken.updateMany.mockRejectedValue(new Error('write failed'));
    await expect(service.confirm(session, newEmail, code)).rejects.toThrow(
      'write failed',
    );
    expect(mail.sendEmailChangedNotice).not.toHaveBeenCalled();
    expect(sockets.advanceAuthVersion).not.toHaveBeenCalled();
  });

  it('tries the new inbox independently even if the old inbox refuses delivery', async () => {
    const { service, mail, issue } = setup();
    const { code } = await issue();
    mail.sendEmailChangedNotice.mockRejectedValueOnce(
      new Error('simulated transport failure'),
    );
    await expect(service.confirm(session, newEmail, code)).resolves.toEqual({
      success: true,
    });
    expect(mail.sendEmailChangedNotice).toHaveBeenCalledTimes(2);
  });

  it('counts failed confirmations, refuses exhausted or expired challenges and rechecks address availability', async () => {
    const { service, tx, mail, issue } = setup();
    const { pending, code } = await issue();
    await expect(
      service.confirm(session, 'different@example.test', code),
    ).rejects.toThrow('invalid or expired');
    expect(tx.accountEmailChange.update).toHaveBeenCalledWith({
      where: { userId: session.id },
      data: { attempts: { increment: 1 } },
    });
    tx.accountEmailChange.findUnique.mockResolvedValueOnce({
      ...pending,
      attempts: 5,
    });
    await expect(
      service.confirm(session, newEmail, code),
    ).rejects.toMatchObject({ status: 429 });
    tx.accountEmailChange.findUnique.mockResolvedValueOnce({
      ...pending,
      expiresAt: new Date(0),
    });
    await expect(service.confirm(session, newEmail, code)).rejects.toThrow(
      'invalid or expired',
    );
    tx.user.findFirst.mockResolvedValue({ id: 'another-user' });
    await expect(service.confirm(session, newEmail, code)).rejects.toThrow(
      'email address is unavailable',
    );
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(mail.sendEmailChangedNotice).not.toHaveBeenCalled();
  });

  it('invalidates a pending challenge when auth version changes', async () => {
    const { service, tx, issue } = setup();
    const { code } = await issue();
    tx.$queryRaw.mockResolvedValueOnce([
      { email: oldEmail, authVersion: 5, deletedAt: null, language: 'en' },
    ]);
    await expect(service.confirm(session, newEmail, code)).rejects.toThrow(
      'Sign in again',
    );
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it('uses dedicated headers only from the configured immediate proxy, with IP/location validation', () => {
    const { service } = setup();
    const headers = {
      'x-zenlot-client-ip': requestIp,
      'x-zenlot-client-location': location,
    };
    expect(
      service.getRequestMetadata({
        raw: { socket: { remoteAddress: '10.0.0.3' } },
        headers,
      }),
    ).toEqual({});
    const raw = { socket: { remoteAddress: '::ffff:10.0.0.2' } };
    expect(service.getRequestMetadata({ raw, headers })).toEqual({
      ip: requestIp,
      location,
    });
    expect(
      service.getRequestMetadata({
        raw,
        headers: { ...headers, 'x-zenlot-client-ip': '1.2.3.4, 5.6.7.8' },
      }),
    ).toEqual({});
    expect(
      service.getRequestMetadata({
        raw,
        headers: { ...headers, 'x-zenlot-client-location': 'https://a.test' },
      }),
    ).toEqual({ ip: requestIp });
  });
});
