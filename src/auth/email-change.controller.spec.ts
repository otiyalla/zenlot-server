import { ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { EmailChangeController } from './email-change.controller';
import { EmailChangeService } from './email-change.service';

describe('Email change HTTP contract', () => {
  const account = { id: 'user-1', authVersion: 7 };
  const newEmail = 'new@example.test';
  const paths = ['/auth/email-change/request', '/auth/email-change/confirm'];
  const payloads = [
    { newEmail, currentPassword: 'test-password' },
    { newEmail, code: '01234567' },
  ];
  const authHeaders = { accesstoken: 'test-authenticated-session' };
  const emailChange = {
    request: jest.fn(),
    confirm: jest.fn(),
    getRequestMetadata: jest.fn(),
  };
  let app: NestFastifyApplication;
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [EmailChangeController],
      providers: [
        { provide: APP_GUARD, useClass: AuthGuard },
        {
          provide: AuthService,
          useValue: { verifyToken: jest.fn().mockResolvedValue(account) },
        },
        { provide: EmailChangeService, useValue: emailChange },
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
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  beforeEach(() => {
    jest.resetAllMocks();
    jest
      .mocked(app.get(AuthService).verifyToken)
      .mockResolvedValue(
        account as Awaited<ReturnType<AuthService['verifyToken']>>,
      );
    emailChange.request.mockResolvedValue({ success: true });
    emailChange.confirm.mockResolvedValue({ success: true });
    emailChange.getRequestMetadata.mockReturnValue({});
  });
  afterAll(async () => app.close());

  it('does not allow either endpoint to run without an access token', async () => {
    for (let i = 0; i < 2; i++) {
      const response = await app.inject({
        method: 'POST',
        url: paths[i],
        payload: payloads[i],
      });
      expect(response.statusCode).toBe(401);
    }
    expect(emailChange.request).not.toHaveBeenCalled();
    expect(emailChange.confirm).not.toHaveBeenCalled();
  });

  it('dispatches only the authenticated identity and documented input, with a minimal response', async () => {
    for (let i = 0; i < 2; i++) {
      const response = await app.inject({
        method: 'POST',
        url: paths[i],
        headers: authHeaders,
        payload: payloads[i],
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ success: true });
    }
    expect(emailChange.request).toHaveBeenCalledWith(
      account,
      newEmail,
      'test-password',
      {},
    );
    expect(emailChange.confirm).toHaveBeenCalledWith(
      account,
      newEmail,
      '01234567',
    );
  });

  it('rejects invalid proof shape and additional client-supplied user or metadata fields', async () => {
    for (const payload of [
      { newEmail, code: '1234567' },
      { ...payloads[1], userId: 'other', requestIp: '1.2.3.4' },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: paths[1],
        headers: authHeaders,
        payload,
      });
      expect(response.statusCode).toBe(400);
    }
    expect(emailChange.confirm).not.toHaveBeenCalled();
  });

  it('does not expose sensitive details in raw errors or return them to the caller', async () => {
    emailChange.request.mockRejectedValueOnce(
      new Error('provider secret sentinel'),
    );
    const response = await app.inject({
      method: 'POST',
      url: paths[0],
      headers: authHeaders,
      payload: payloads[0],
    });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('provider secret sentinel');
  });
});
