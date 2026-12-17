import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { AccountRecoveryService } from './account-recovery.service';
import { SocketSessionRegistry } from './socket-session-registry.service';

const localDb =
  /^postgresql:\/\/postgres:local_test_only@127\.0\.0\.1:\d+\/postgres$/.test(
    process.env.DATABASE_URL ?? '',
  );
const integration =
  process.env.ACCOUNT_RECOVERY_INTEGRATION === '1' && localDb
    ? describe
    : describe.skip;

integration('verified recovery with disposable PostgreSQL', () => {
  let db: PrismaService;
  beforeAll(() => {
    db = new PrismaService();
  });
  afterAll(async () => {
    if (db) await db.$disconnect();
  });

  async function setup() {
    const password = 'fixtures-not-a-real-password';
    const digest = await bcrypt.hash(password, 4);
    const user = async (role: string) =>
      db.user.create({
        data: {
          email: `${randomUUID()}@example.test`,
          fname: 'Fixture',
          lname: 'Test',
          role,
          password: digest,
          language: 'en',
          tags: [],
          accountCurrency: 'usd',
          rules: {},
          emailVerified: true,
        },
      });
    const trader = await user('trader');
    const admin = await user('admin');
    const other = await user('admin');
    const newEmail = `${randomUUID()}@example.test`;
    const config = new ConfigService({
      ACCOUNT_RECOVERY_ENABLED: 'true',
      ACCOUNT_RECOVERY_SECRET: 'ab'.repeat(32),
      ACCOUNT_RECOVERY_ADMIN_IDS: admin.id,
      ADMIN_USER_MANAGEMENT_ADMIN_IDS: `${admin.id},${other.id}`,
    });
    const mail = {
      sendEmailChangeCode: jest
        .fn<Promise<boolean>, [string, string, string, number]>()
        .mockResolvedValue(true),
      sendEmailChangedNotice: jest
        .fn<Promise<boolean>, [string, Record<string, unknown>, string]>()
        .mockResolvedValue(true),
    };
    const sockets = { advanceAuthVersion: jest.fn() };
    const service = new AccountRecoveryService(
      db,
      config,
      mail as unknown as EmailService,
      sockets as unknown as SocketSessionRegistry,
    );
    const prepare = () => service.prepareEnrollment(trader, password);
    const activate = (recoveryCode: string) =>
      service.activateEnrollment(trader, recoveryCode);
    const enroll = async () => {
      const { recoveryCode } = await prepare();
      await activate(recoveryCode);
      return recoveryCode;
    };
    const open = () =>
      service.open(admin, trader.id, trader.email, newEmail, password);
    return {
      trader,
      admin,
      other,
      newEmail,
      password,
      service,
      config,
      enroll,
      prepare,
      activate,
      open,
      mail,
      sockets,
    };
  }

  it('keeps prompt dismissal account-scoped and distinguishes candidate from active codes', async () => {
    const first = await setup();
    const second = await setup();
    await db.user.update({
      where: { id: second.trader.id },
      data: { emailVerified: false },
    });

    const status = {
      available: true,
      hasActiveCode: false,
      shouldPrompt: true,
    };
    await expect(first.service.setupStatus(first.trader)).resolves.toEqual(
      status,
    );
    await expect(first.service.setupStatus(second.trader)).resolves.toEqual(
      status,
    );
    await expect(first.service.setupStatus(first.admin)).resolves.toEqual({
      available: false,
      hasActiveCode: false,
      shouldPrompt: false,
    });

    const { recoveryCode } = await first.prepare();
    await expect(first.service.setupStatus(first.trader)).resolves.toEqual(
      status,
    );
    await first.service.dismissSetupPrompt(second.trader);
    await first.service.dismissSetupPrompt(second.trader);
    expect(
      await db.recoverySetupPrompt.count({
        where: { userId: second.trader.id },
      }),
    ).toBe(1);
    await expect(first.service.setupStatus(second.trader)).resolves.toEqual({
      ...status,
      shouldPrompt: false,
    });
    await expect(first.service.setupStatus(first.trader)).resolves.toEqual(
      status,
    );

    await first.activate(recoveryCode);
    await expect(first.service.setupStatus(first.trader)).resolves.toEqual({
      available: true,
      hasActiveCode: true,
      shouldPrompt: false,
    });

    await db.user.delete({ where: { id: second.trader.id } });
    expect(
      await db.recoverySetupPrompt.count({
        where: { userId: second.trader.id },
      }),
    ).toBe(0);
  });

  it('fails closed unless enabled and scoped; no code, no case; no case, no mail', async () => {
    const f = await setup();
    f.config.set('ACCOUNT_RECOVERY_ENABLED', 'false');
    await expect(f.enroll()).rejects.toMatchObject({ status: 404 });
    f.config.set('ACCOUNT_RECOVERY_ENABLED', 'true');
    await expect(f.open()).rejects.toMatchObject({ status: 400 });
    await f.enroll();
    await expect(
      f.service.open(
        f.other,
        f.trader.id,
        f.trader.email,
        f.newEmail,
        f.password,
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      f.service.sendChallenge(randomUUID(), 'x'.repeat(32)),
    ).rejects.toMatchObject({ status: 400 });
    expect(f.mail.sendEmailChangeCode).not.toHaveBeenCalled();
  });

  it('requires verified email for an authenticated trader and returns a safelisted UX reason', async () => {
    const f = await setup();
    await db.user.update({
      where: { id: f.trader.id },
      data: { emailVerified: false },
    });
    await expect(f.prepare()).rejects.toMatchObject({
      status: 403,
      response: { code: 'RECOVERY_EMAIL_VERIFICATION_REQUIRED' },
    });
    expect(
      await db.accountRecoveryCodeCandidate.count({
        where: { userId: f.trader.id },
      }),
    ).toBe(0);
  });

  it('needs the saved code and new inbox; completes atomically once, revokes old access, and masks the old notice', async () => {
    const f = await setup();
    const code = await f.enroll();
    const { caseId } = await f.open();
    expect(
      (
        await db.accountRecoveryCode.findUniqueOrThrow({
          where: { userId: f.trader.id },
        })
      ).digest,
    ).not.toContain(code);
    await expect(
      f.service.sendChallenge(caseId, 'x'.repeat(32)),
    ).rejects.toMatchObject({ status: 400 });
    expect(f.mail.sendEmailChangeCode).not.toHaveBeenCalled();
    const expiresAt = new Date(Date.now() + 60_000);
    await db.refreshToken.create({
      data: { userId: f.trader.id, token: randomUUID(), expiresAt },
    });
    await db.passwordResetToken.create({
      data: { userId: f.trader.id, tokenHash: randomUUID(), expiresAt },
    });
    await db.pushToken.create({
      data: { userId: f.trader.id, token: randomUUID(), platform: 'ios' },
    });
    await f.service.sendChallenge(caseId, code);
    await f.service.sendChallenge(caseId, code);
    expect(f.mail.sendEmailChangeCode).toHaveBeenCalledTimes(1);
    const [recipient, otp] = f.mail.sendEmailChangeCode.mock.calls[0];
    expect(recipient).toBe(f.newEmail);
    expect(otp).toMatch(/^\d{8}$/);
    await expect(
      f.service.finish(caseId, 'x'.repeat(32), otp, 'Replacement1!', {}),
    ).rejects.toMatchObject({ status: 400 });
    expect(
      (await db.user.findUniqueOrThrow({ where: { id: f.trader.id } })).email,
    ).toBe(f.trader.email);
    await expect(
      f.service.finish(caseId, code, otp, 'abcdefgh', {}),
    ).rejects.toMatchObject({ status: 400 });
    expect(await db.accountRecoveryCase.count({ where: { id: caseId } })).toBe(
      1,
    );
    expect(
      (await db.user.findUniqueOrThrow({ where: { id: f.trader.id } })).email,
    ).toBe(f.trader.email);
    const finish = () =>
      f.service.finish(caseId, code, otp, 'Replacement1!', {
        ip: '192.0.2.8',
        location: 'Ottawa, Canada',
      });
    const results = await Promise.allSettled([finish(), finish()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const updated = await db.user.findUniqueOrThrow({
      where: { id: f.trader.id },
    });
    expect(updated.email).toBe(f.newEmail);
    expect(updated.authVersion).toBe(f.trader.authVersion + 1);
    expect(await bcrypt.compare('Replacement1!', updated.password)).toBe(true);
    expect(
      await db.refreshToken.count({
        where: { userId: f.trader.id, isRevoked: false },
      }),
    ).toBe(0);
    expect(
      await db.passwordResetToken.count({
        where: { userId: f.trader.id, usedAt: null },
      }),
    ).toBe(0);
    expect(await db.pushToken.count({ where: { userId: f.trader.id } })).toBe(
      0,
    );
    expect(
      await db.accountRecoveryCode.count({ where: { userId: f.trader.id } }),
    ).toBe(0);
    expect(f.sockets.advanceAuthVersion).toHaveBeenCalledTimes(1);
    expect(f.mail.sendEmailChangedNotice.mock.calls).toHaveLength(2);
    expect(f.mail.sendEmailChangedNotice.mock.calls[0]).toMatchObject([
      f.trader.email,
      { newEmail: '•••@•••' },
      'en',
    ]);
    expect(
      f.mail.sendEmailChangedNotice.mock.calls[0][1].requestIp,
    ).toBeUndefined();
    expect(f.mail.sendEmailChangedNotice.mock.calls[1]).toMatchObject([
      f.newEmail,
      {
        oldEmail: f.trader.email,
        newEmail: f.newEmail,
        requestIp: '192.0.2.8',
      },
      'en',
    ]);
    expect(
      await db.auditLog.count({
        where: {
          resourceId: f.trader.id,
          action: 'ACCOUNT_RECOVERY_COMPLETED',
        },
      }),
    ).toBe(1);
    await expect(finish()).rejects.toMatchObject({ status: 400 });
  });

  it('persists wrong-attempt limits, forbids a parallel case, and lets an enrolled user cancel by replacing the saved code', async () => {
    const f = await setup();
    const original = await f.enroll();
    const { caseId } = await f.open();
    await expect(f.open()).resolves.toMatchObject({ caseId });
    await expect(
      f.service.open(
        f.admin,
        f.trader.id,
        f.trader.email,
        'different@example.test',
        f.password,
      ),
    ).rejects.toMatchObject({ status: 409 });
    for (let i = 0; i < 5; i += 1) {
      await expect(
        f.service.sendChallenge(caseId, 'x'.repeat(32)),
      ).rejects.toMatchObject({ status: 400 });
    }
    await expect(
      f.service.sendChallenge(caseId, original),
    ).rejects.toMatchObject({ status: 400 });
    expect(f.mail.sendEmailChangeCode).not.toHaveBeenCalled();
    const replacement = await f.enroll();
    expect(replacement).not.toBe(original);
    await expect(
      f.service.sendChallenge(caseId, replacement),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('rejects an expired case and a case whose initiator lost administrator permission', async () => {
    const f = await setup();
    const code = await f.enroll();
    const { caseId } = await f.open();
    await db.accountRecoveryCase.update({
      where: { id: caseId },
      data: { expiresAt: new Date(0) },
    });
    await expect(f.service.sendChallenge(caseId, code)).rejects.toMatchObject({
      status: 400,
    });
    const second = await f.open();
    f.config.set('ACCOUNT_RECOVERY_ADMIN_IDS', '');
    await expect(
      f.service.sendChallenge(second.caseId, code),
    ).rejects.toMatchObject({ status: 400 });
    expect(f.mail.sendEmailChangeCode).not.toHaveBeenCalled();
  });

  it('keeps the old code/case until activation, and activation can be retried without invalidating a newer case', async () => {
    const f = await setup();
    const oldCode = await f.enroll();
    const { caseId } = await f.open();
    const { recoveryCode: proposed, expiresAt } = await f.prepare();
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(await db.accountRecoveryCase.count({ where: { id: caseId } })).toBe(
      1,
    );
    await expect(f.service.sendChallenge(caseId, oldCode)).resolves.toEqual({
      success: true,
    });
    await expect(f.activate('x'.repeat(32))).rejects.toMatchObject({
      status: 400,
    });
    await expect(f.activate(proposed)).resolves.toEqual({ success: true });
    expect(await db.accountRecoveryCase.count({ where: { id: caseId } })).toBe(
      0,
    );
    const { caseId: next } = await f.open();
    await expect(f.activate(proposed)).resolves.toEqual({ success: true });
    expect(await db.accountRecoveryCase.count({ where: { id: next } })).toBe(1);
    await expect(f.service.sendChallenge(next, oldCode)).rejects.toMatchObject({
      status: 400,
    });
    await expect(f.service.sendChallenge(next, proposed)).resolves.toEqual({
      success: true,
    });
  });

  it('does not promote an expired candidate or one tied to an old credential version', async () => {
    const f = await setup();
    await f.enroll();
    const { caseId } = await f.open();
    const { recoveryCode } = await f.prepare();
    await db.accountRecoveryCodeCandidate.update({
      where: { userId: f.trader.id },
      data: { expiresAt: new Date(0) },
    });
    await expect(f.activate(recoveryCode)).rejects.toMatchObject({
      status: 400,
    });
    const candidate = await f.prepare();
    const updated = await db.user.update({
      where: { id: f.trader.id },
      data: { authVersion: { increment: 1 } },
    });
    await expect(
      f.service.activateEnrollment(updated, candidate.recoveryCode),
    ).rejects.toMatchObject({ status: 400 });
    expect(await db.accountRecoveryCase.count({ where: { id: caseId } })).toBe(
      1,
    );
  });

  it('does not disclose an existing case to another authorized administrator', async () => {
    const f = await setup();
    await f.enroll();
    const first = await f.open();
    await expect(
      f.service.open(
        f.admin,
        f.trader.id,
        f.trader.email,
        f.newEmail.toUpperCase(),
        f.password,
      ),
    ).resolves.toEqual(first);
    f.config.set('ACCOUNT_RECOVERY_ADMIN_IDS', `${f.admin.id},${f.other.id}`);
    await expect(
      f.service.open(
        f.other,
        f.trader.id,
        f.trader.email,
        f.newEmail,
        f.password,
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('reports concurrent delivery as pending, preserves proof failures on mail failure, and permits one successful retry', async () => {
    const f = await setup();
    const code = await f.enroll();
    const { caseId } = await f.open();
    await expect(
      f.service.sendChallenge(caseId, 'x'.repeat(32)),
    ).rejects.toMatchObject({ status: 400 });
    let beginDelivery!: () => void;
    const started = new Promise<void>((resolve) => {
      beginDelivery = resolve;
    });
    let finishDelivery!: (delivered: boolean) => void;
    const transport = new Promise<boolean>((resolve) => {
      finishDelivery = resolve;
    });
    f.mail.sendEmailChangeCode.mockImplementationOnce(() => {
      beginDelivery();
      return transport;
    });
    const first = f.service.sendChallenge(caseId, code);
    await started;
    try {
      const [, pendingOtp] = f.mail.sendEmailChangeCode.mock.calls[0];
      await expect(f.service.sendChallenge(caseId, code)).rejects.toMatchObject(
        { status: 409 },
      );
      await expect(
        f.service.finish(caseId, code, pendingOtp, 'Replacement1!', {}),
      ).rejects.toMatchObject({ status: 409 });
      expect(f.mail.sendEmailChangeCode).toHaveBeenCalledTimes(1);
    } finally {
      finishDelivery(false);
      await expect(first).rejects.toMatchObject({ status: 503 });
    }
    expect(
      await db.accountRecoveryCase.findUnique({ where: { id: caseId } }),
    ).toMatchObject({
      attempts: 1,
      otpDigest: null,
      otpDeliveryLeaseUntil: null,
      otpDeliveredAt: null,
    });
    await expect(f.service.sendChallenge(caseId, code)).resolves.toEqual({
      success: true,
    });
    await expect(f.service.sendChallenge(caseId, code)).resolves.toEqual({
      success: true,
    });
    expect(f.mail.sendEmailChangeCode).toHaveBeenCalledTimes(2);
  });

  it('reclaims expired delivery state without allowing stale provider results to alter the replacement', async () => {
    const f = await setup();
    const code = await f.enroll();
    const { caseId } = await f.open();
    let beginDelivery!: () => void;
    const started = new Promise<void>((resolve) => {
      beginDelivery = resolve;
    });
    let finishDelivery!: (delivered: boolean) => void;
    const transport = new Promise<boolean>((resolve) => {
      finishDelivery = resolve;
    });
    f.mail.sendEmailChangeCode.mockImplementationOnce(() => {
      beginDelivery();
      return transport;
    });
    const first = f.service.sendChallenge(caseId, code);
    await started;
    try {
      await db.accountRecoveryCase.update({
        where: { id: caseId },
        data: { otpDeliveryLeaseUntil: new Date(0) },
      });
      await expect(f.service.sendChallenge(caseId, code)).resolves.toEqual({
        success: true,
      });
    } finally {
      finishDelivery(true);
      await expect(first).rejects.toMatchObject({ status: 409 });
    }
    await expect(f.service.sendChallenge(caseId, code)).resolves.toEqual({
      success: true,
    });
    expect(f.mail.sendEmailChangeCode).toHaveBeenCalledTimes(2);
  });
});
