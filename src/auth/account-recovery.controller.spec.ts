import { ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { AccountRecoveryController } from './account-recovery.controller';
import { AccountRecoveryService } from './account-recovery.service';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { EmailChangeService } from './email-change.service';

describe('Account recovery HTTP contract', () => {
  const actor = { id: 'da561dea-e35b-45cc-a8c3-34e92a6d5140', authVersion: 3 };
  const proof = {
    caseId: 'dee6c566-ea15-4684-9e6c-a227a98d69d3',
    recoveryCode: 'a'.repeat(32),
  };
  const open = {
    userId: 'e6f74d67-c410-419e-a5ad-cd64c3051723',
    confirmEmail: 'old@example.test',
    newEmail: 'new@example.test',
    currentPassword: 'fresh-admin-password',
  };
  const body = {
    ...proof,
    inboxCode: '01234567',
    newPassword: 'Replacement1!',
  };
  const service = {
    setupStatus: jest.fn(),
    dismissSetupPrompt: jest.fn(),
    open: jest.fn(),
    prepareEnrollment: jest.fn(),
    activateEnrollment: jest.fn(),
    sendChallenge: jest.fn(),
    finish: jest.fn(),
  };
  const verifyToken = jest.fn();
  const getRequestMetadata = jest.fn();
  let app: NestFastifyApplication;
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [AccountRecoveryController],
      providers: [
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: AuthService, useValue: { verifyToken } },
        { provide: AccountRecoveryService, useValue: service },
        { provide: EmailChangeService, useValue: { getRequestMetadata } },
      ],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(async () => app.close());
  beforeEach(() => {
    jest.resetAllMocks();
    verifyToken.mockResolvedValue(actor);
    getRequestMetadata.mockReturnValue({ ip: '192.0.2.10' });
    service.setupStatus.mockResolvedValue({
      available: true,
      hasActiveCode: false,
      shouldPrompt: true,
    });
    service.dismissSetupPrompt.mockResolvedValue({ success: true });
    service.open.mockResolvedValue({ caseId: proof.caseId });
    service.prepareEnrollment.mockResolvedValue({
      recoveryCode: proof.recoveryCode,
      expiresAt: new Date(0),
    });
    service.activateEnrollment.mockResolvedValue({ success: true });
    service.sendChallenge.mockResolvedValue({ success: true });
    service.finish.mockResolvedValue({ success: true });
  });
  const post = (route: string, payload: object, signIn = false) =>
    app.inject({
      method: 'POST',
      url: `/auth/account-recovery/${route}`,
      payload,
      headers: signIn ? { accesstoken: 'fixture-access' } : {},
    });

  it('requires auth for status and dismissal and uses only the signed-in actor', async () => {
    const url = '/auth/account-recovery/status';
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    expect((await post('setup-prompt/dismiss', {})).statusCode).toBe(401);
    expect(service.setupStatus).not.toHaveBeenCalled();
    expect(service.dismissSetupPrompt).not.toHaveBeenCalled();

    const status = await app.inject({
      method: 'GET',
      url: `${url}?userId=${open.userId}`,
      headers: { accesstoken: 'fixture-access' },
    });
    expect(status.statusCode).toBe(200);
    expect(status.headers['cache-control']).toBe('no-store');
    expect(status.json()).toEqual({
      available: true,
      hasActiveCode: false,
      shouldPrompt: true,
    });
    expect(service.setupStatus).toHaveBeenCalledWith(actor);

    const dismissed = await post(
      'setup-prompt/dismiss',
      { userId: open.userId },
      true,
    );
    expect(dismissed.statusCode).toBe(200);
    expect(dismissed.headers['cache-control']).toBe('no-store');
    expect(dismissed.json()).toEqual({ success: true });
    expect(service.dismissSetupPrompt).toHaveBeenCalledWith(actor);
  });

  it('requires auth for both opening cases and enrolling a code', async () => {
    expect((await post('open', open)).statusCode).toBe(401);
    expect(
      (await post('enroll/prepare', { currentPassword: 'fresh-password' }))
        .statusCode,
    ).toBe(401);
    expect(service.open).not.toHaveBeenCalled();
    expect(service.prepareEnrollment).not.toHaveBeenCalled();
    expect(
      (await post('enroll/activate', { recoveryCode: proof.recoveryCode }))
        .statusCode,
    ).toBe(401);
    expect(service.activateEnrollment).not.toHaveBeenCalled();
  });
  it('uses the authenticated actor, and recovery codes are never cacheable', async () => {
    expect((await post('open', open, true)).statusCode).toBe(200);
    expect(service.open).toHaveBeenCalledWith(
      actor,
      open.userId,
      open.confirmEmail,
      open.newEmail,
      open.currentPassword,
    );
    const code = await post(
      'enroll/prepare',
      { currentPassword: 'fixture-password' },
      true,
    );
    expect(code.statusCode).toBe(200);
    expect(code.headers['cache-control']).toBe('no-store');
  });
  it('activates with the authenticated account and removes the destructive legacy route', async () => {
    const activated = await post(
      'enroll/activate',
      { recoveryCode: proof.recoveryCode },
      true,
    );
    expect(activated.statusCode).toBe(200);
    expect(activated.headers['cache-control']).toBe('no-store');
    expect(activated.json()).toEqual({ success: true });
    expect(service.activateEnrollment).toHaveBeenCalledWith(
      actor,
      proof.recoveryCode,
    );
    expect(
      (await post('enroll', { currentPassword: 'fixture-password' }, true))
        .statusCode,
    ).toBe(404);
  });

  it('permits anonymous claimant proof and rejects extra address or metadata overrides', async () => {
    expect((await post('challenge', proof)).statusCode).toBe(200);
    expect(
      (await post('complete', { ...body, newEmail: 'another@example.test' }))
        .statusCode,
    ).toBe(400);
    expect(
      (await post('complete', { ...body, requestIp: '192.0.2.50' })).statusCode,
    ).toBe(400);
    expect(
      (await post('complete', { ...body, inboxCode: '12345' })).statusCode,
    ).toBe(400);
    expect(service.finish).not.toHaveBeenCalled();
    expect((await post('complete', body)).statusCode).toBe(200);
    expect(service.finish).toHaveBeenCalledWith(
      proof.caseId,
      proof.recoveryCode,
      body.inboxCode,
      body.newPassword,
      { ip: '192.0.2.10' },
    );
  });
  it.each(['abcdefgh', 'abcdefg1', 'abcdef1?', 'a'.repeat(71) + '1!'])(
    'rejects incompatible passwords before invoking recovery',
    async (newPassword) => {
      const response = await post('complete', { ...body, newPassword });
      expect(response.statusCode).toBe(400);
      expect(response.body).toContain('Use 8–72 characters');
      expect(service.finish).not.toHaveBeenCalled();
    },
  );
  it('does not forward an unexpected database or mail error with proof data', async () => {
    service.finish.mockRejectedValueOnce(new Error('sensitive sentinel'));
    const response = await post('complete', body);
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('sensitive sentinel');
  });
});
