import { ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { CurrentEmailVerificationController } from './current-email-verification.controller';
import { CurrentEmailVerificationService } from './current-email-verification.service';

describe('Current email verification HTTP contract', () => {
  const actor = {
    id: 'trader-id',
    authVersion: 3,
    email: 'current@example.test',
  };
  const verifyToken = jest.fn();
  const service = { request: jest.fn(), confirm: jest.fn() };
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [CurrentEmailVerificationController],
      providers: [
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: AuthService, useValue: { verifyToken } },
        { provide: CurrentEmailVerificationService, useValue: service },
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

  afterAll(async () => app.close());
  beforeEach(() => {
    jest.resetAllMocks();
    verifyToken.mockResolvedValue(actor);
    service.request.mockResolvedValue({ success: true });
    service.confirm.mockResolvedValue({ success: true });
  });

  const post = (path: string, payload: object, verified = true) =>
    app.inject({
      method: 'POST',
      url: `/auth/email-verification/${path}`,
      headers: verified ? { accesstoken: 'fixture-access' } : {},
      payload,
    });

  it('requires authentication to send and confirm', async () => {
    expect(
      (await post('request', { password: 'Fixture-password' }, false))
        .statusCode,
    ).toBe(401);
    expect((await post('confirm', { code: '012345' }, false)).statusCode).toBe(
      401,
    );
    expect(service.request).not.toHaveBeenCalled();
    expect(service.confirm).not.toHaveBeenCalled();
  });

  it('rejects recipient overrides and non-string proofs', async () => {
    expect(
      (
        await post('request', {
          password: 'Fixture-password',
          email: 'another@example.test',
        })
      ).statusCode,
    ).toBe(400);
    expect((await post('request', { password: 123456 })).statusCode).toBe(400);
    expect((await post('confirm', { code: 123456 })).statusCode).toBe(400);
    expect(
      (await post('confirm', { code: '123456', userId: 'other' })).statusCode,
    ).toBe(400);
    expect(service.request).not.toHaveBeenCalled();
    expect(service.confirm).not.toHaveBeenCalled();
  });

  it('passes only authenticated identity and preserves leading zeros without cache', async () => {
    const request = await post('request', { password: 'Fixture-password' });
    const confirmation = await post('confirm', { code: '012345' });
    for (const response of [request, confirmation]) {
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json()).toEqual({ success: true });
    }
    expect(service.request).toHaveBeenCalledWith(actor, 'Fixture-password');
    expect(service.confirm).toHaveBeenCalledWith(actor, '012345');
  });

  it('returns a static outage error without provider or proof details', async () => {
    service.request.mockRejectedValue(
      new Error('fixture provider credentials'),
    );
    const failure = await post('request', { password: 'Fixture-password' });
    expect(failure.statusCode).toBe(503);
    expect(failure.body).not.toContain('fixture provider');
    expect(failure.body).not.toContain('Fixture-password');
  });
});
