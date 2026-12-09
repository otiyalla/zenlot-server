import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';
import { AccountRecoveryService } from './account-recovery.service';
import { CurrentEmailVerificationService } from './current-email-verification.service';
import { SocketSessionRegistry } from './socket-session-registry.service';

const localDb =
  /^postgresql:\/\/postgres:local_test_only@127\.0\.0\.1:\d+\/postgres$/.test(
    process.env.DATABASE_URL ?? '',
  );
const integration =
  process.env.ACCOUNT_RECOVERY_INTEGRATION === '1' && localDb
    ? describe
    : describe.skip;

integration('Current email verification with disposable PostgreSQL', () => {
  let db: PrismaService;
  beforeAll(() => {
    db = new PrismaService();
  });
  afterAll(async () => {
    if (db) await db.$disconnect();
  });

  async function setup() {
    const password = 'fixtures-not-a-real-password';
    const user = await db.user.create({
      data: {
        email: `${randomUUID()}@example.test`,
        fname: 'Fixture',
        lname: 'Test',
        role: 'trader',
        language: 'en',
        tags: [],
        accountCurrency: 'USD',
        rules: {},
        password: await bcrypt.hash(password, 4),
      },
    });
    const config = new ConfigService({
      ACCOUNT_RECOVERY_ENABLED: 'true',
      ACCOUNT_RECOVERY_SECRET: 'ab'.repeat(32),
    });
    const mail = {
      sendCurrentEmailVerificationCode: jest
        .fn<Promise<boolean>, [string, string, string, number]>()
        .mockResolvedValue(true),
    };
    const emailService = mail as unknown as EmailService;
    const service = new CurrentEmailVerificationService(
      db,
      config,
      emailService,
    );
    const recovery = new AccountRecoveryService(
      db,
      config,
      emailService,
      {} as SocketSessionRegistry,
    );
    const code = () =>
      mail.sendCurrentEmailVerificationCode.mock.calls.at(-1)![1];
    const stored = () => db.user.findUniqueOrThrow({ where: { id: user.id } });
    return { user, password, config, service, recovery, mail, code, stored };
  }

  it('bridges unverified signup state to recovery enrollment, without changing address, password or version', async () => {
    const f = await setup();
    await expect(
      f.recovery.prepareEnrollment(f.user, f.password),
    ).rejects.toMatchObject({ status: 403 });
    await expect(f.service.request(f.user, f.password)).resolves.toEqual({
      success: true,
    });
    expect(f.mail.sendCurrentEmailVerificationCode).toHaveBeenCalledWith(
      f.user.email,
      expect.stringMatching(/^\d{6}$/),
      'en',
      10,
    );
    const pending = await db.currentEmailVerification.findUniqueOrThrow({
      where: { userId: f.user.id },
    });
    expect(pending.codeDigest).toHaveLength(64);
    expect(pending.codeDigest).not.toBe(f.code());
    expect(pending.deliveredAt).not.toBeNull();
    await expect(f.service.confirm(f.user, f.code())).resolves.toEqual({
      success: true,
    });
    expect(await f.stored()).toMatchObject({
      email: f.user.email,
      password: f.user.password,
      authVersion: f.user.authVersion,
      emailVerified: true,
    });
    await expect(f.service.confirm(f.user, f.code())).rejects.toMatchObject({
      status: 400,
    });
    const enrollment = await f.recovery.prepareEnrollment(f.user, f.password);
    expect(enrollment.recoveryCode).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });

  it('counts invalid fresh passwords across requests and sends no email', async () => {
    const f = await setup();
    for (let i = 0; i < 5; i++) {
      await expect(
        f.service.request(f.user, 'wrong-fixture-password'),
      ).rejects.toMatchObject({ status: 400 });
    }
    await expect(f.service.request(f.user, f.password)).rejects.toMatchObject({
      status: 429,
    });
    expect(f.mail.sendCurrentEmailVerificationCode).not.toHaveBeenCalled();
  });

  it('never acknowledges delivery before acceptance and rejects concurrent proof issuance', async () => {
    const f = await setup();
    let accepted!: (sent: boolean) => void;
    let sending!: () => void;
    const mailStarted = new Promise<void>((resolve) => {
      sending = resolve;
    });
    f.mail.sendCurrentEmailVerificationCode.mockImplementationOnce(() => {
      sending();
      return new Promise((resolve) => {
        accepted = resolve;
      });
    });
    const request = f.service.request(f.user, f.password);
    try {
      await mailStarted;
      await expect(f.service.confirm(f.user, f.code())).rejects.toMatchObject({
        status: 400,
      });
      await expect(f.service.request(f.user, f.password)).rejects.toMatchObject(
        { status: 429 },
      );
      expect(f.mail.sendCurrentEmailVerificationCode).toHaveBeenCalledTimes(1);
    } finally {
      accepted(true);
      await request;
    }
    const settled = await Promise.allSettled([
      f.service.confirm(f.user, f.code()),
      f.service.confirm(f.user, f.code()),
    ]);
    expect(
      settled.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(
      settled.filter((result) => result.status === 'rejected'),
    ).toHaveLength(1);
  });

  it('does not activate failed delivery, and allows a bounded retry', async () => {
    const f = await setup();
    f.mail.sendCurrentEmailVerificationCode.mockResolvedValueOnce(false);
    await expect(f.service.request(f.user, f.password)).rejects.toMatchObject({
      status: 503,
    });
    await expect(f.service.confirm(f.user, f.code())).rejects.toMatchObject({
      status: 400,
    });
    await expect(f.service.request(f.user, f.password)).resolves.toEqual({
      success: true,
    });
    await expect(f.service.confirm(f.user, f.code())).resolves.toEqual({
      success: true,
    });
  });

  it('enforces expiry and never resets exhausted guesses by requesting another active code', async () => {
    const f = await setup();
    await f.service.request(f.user, f.password);
    const wrong = f.code() === '999999' ? '111111' : '999999';
    for (let i = 0; i < 5; i++) {
      await expect(f.service.confirm(f.user, wrong)).rejects.toMatchObject({
        status: 400,
      });
    }
    await expect(f.service.confirm(f.user, f.code())).rejects.toMatchObject({
      status: 429,
    });
    await expect(f.service.request(f.user, f.password)).rejects.toMatchObject({
      status: 429,
    });
    const where = { userId: f.user.id };
    await db.currentEmailVerification.update({
      where,
      data: { codeExpiresAt: new Date(0) },
    });
    await expect(f.service.confirm(f.user, f.code())).rejects.toMatchObject({
      status: 400,
    });
    expect((await f.stored()).emailVerified).toBe(false);
  });

  it.each(['email', 'authVersion'] as const)(
    'rejects a stale proof after the current %s changes',
    async (field) => {
      const f = await setup();
      await f.service.request(f.user, f.password);
      const current = await db.user.update({
        where: { id: f.user.id },
        data:
          field === 'email'
            ? { email: `${randomUUID()}@example.test` }
            : { authVersion: { increment: 1 } },
      });
      await expect(f.service.confirm(f.user, f.code())).rejects.toMatchObject({
        status: 400,
      });
      await expect(f.service.confirm(current, f.code())).rejects.toMatchObject({
        status: 400,
      });
      expect(await f.stored()).toMatchObject({
        email: current.email,
        emailVerified: false,
      });
    },
  );

  it('fails closed with the feature disabled', async () => {
    const f = await setup();
    f.config.set('ACCOUNT_RECOVERY_ENABLED', 'false');
    await expect(f.service.request(f.user, f.password)).rejects.toMatchObject({
      status: 404,
    });
    expect(f.mail.sendCurrentEmailVerificationCode).not.toHaveBeenCalled();
    expect((await f.stored()).emailVerified).toBe(false);
  });
});
