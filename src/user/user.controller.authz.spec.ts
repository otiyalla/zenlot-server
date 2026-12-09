import { ConfigService } from '@nestjs/config';
import { ForbiddenException } from '@nestjs/common';
import { UserController } from './user.controller';
import { UserService } from './user.service';
import { AuthenticatedRequest } from './interfaces/authenticated-request.interface';

describe('UserController authorization', () => {
  const userService = {
    create: jest.fn(),
    changePassword: jest.fn(),
    findAll: jest.fn(),
    getDeletionStatus: jest.fn(),
    findOne: jest.fn(),
    update: jest.fn(),
    initiateAccountDeletion: jest.fn(),
    cancelAccountDeletion: jest.fn(),
    remove: jest.fn(),
  } as unknown as UserService;

  const adminId = '3f1c2a9e-5b7d-4c1e-9a2b-6d8e0f4a1b2c';
  const otherAdminId = '013df653-c69e-4d18-aad1-ed294ab44a39';
  const config = new ConfigService({
    ADMIN_USER_MANAGEMENT_ADMIN_IDS: adminId,
  });
  const controller = new UserController(userService, config);

  function request(id: string, role: string): AuthenticatedRequest {
    return {
      user: { id, role },
      ip: '127.0.0.1',
      headers: { 'user-agent': 'jest' },
    } as unknown as AuthenticatedRequest;
  }

  beforeEach(() => jest.clearAllMocks());

  it('forces current user id in changePassword payload', async () => {
    const dto = {
      userId: 'attacker-id',
      currentPassword: 'currpass123',
      newPassword: 'newpass123',
    };
    const req = {
      user: { id: 'owner-1', role: 'trader' },
      ip: '127.0.0.1',
      headers: { 'user-agent': 'jest' },
    } as unknown as AuthenticatedRequest;

    await controller.changePassword(dto as never, req);

    expect(dto.userId).toBe('owner-1');
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(userService.changePassword).toHaveBeenCalledWith(
      dto,
      '127.0.0.1',
      'jest',
    );
  });

  it('rejects listing all users for non-admin', () => {
    const req = {
      user: { id: 'owner-1', role: 'trader' },
    } as unknown as AuthenticatedRequest;

    expect(() => controller.findAll(req)).toThrow(ForbiddenException);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(userService.findAll).not.toHaveBeenCalled();
  });

  it('allows an allowlisted admin to list all users', () => {
    const req = {
      user: { id: adminId, role: 'admin' },
    } as unknown as AuthenticatedRequest;

    void controller.findAll(req);

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(userService.findAll).toHaveBeenCalled();
  });

  it('rejects access to another users profile for non-admin', () => {
    const req = {
      user: { id: 'owner-1', role: 'trader' },
    } as unknown as AuthenticatedRequest;

    expect(() => controller.findOne('owner-2', req)).toThrow(
      ForbiddenException,
    );
  });

  it('allows an allowlisted admin to access another users profile', () => {
    const req = {
      user: { id: adminId, role: 'admin' },
    } as unknown as AuthenticatedRequest;

    void controller.findOne('owner-2', req);

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(userService.findOne).toHaveBeenCalledWith('owner-2');
  });

  it('rejects updates to another user for non-admin', () => {
    const req = {
      user: { id: 'owner-1', role: 'trader' },
      ip: '127.0.0.1',
      headers: { 'user-agent': 'jest' },
    } as unknown as AuthenticatedRequest;

    expect(() => controller.update('owner-2', {} as never, req)).toThrow(
      ForbiddenException,
    );
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(userService.update).not.toHaveBeenCalled();
  });

  it('rejects deleting another user for non-admin', () => {
    const req = {
      user: { id: 'owner-1', role: 'trader' },
      ip: '127.0.0.1',
      headers: { 'user-agent': 'jest' },
    } as unknown as AuthenticatedRequest;

    expect(() => controller.remove('owner-2', req)).toThrow(ForbiddenException);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(userService.remove).not.toHaveBeenCalled();
  });

  const adminOperations = [
    ['list', (req: AuthenticatedRequest) => controller.findAll(req)],
    ['read', (req: AuthenticatedRequest) => controller.findOne('target', req)],
    [
      'update',
      (req: AuthenticatedRequest) =>
        controller.update('target', {} as never, req),
    ],
    [
      'initiate deletion',
      (req: AuthenticatedRequest) =>
        controller.initiateAccountDeletion('target', req),
    ],
    [
      'cancel deletion',
      (req: AuthenticatedRequest) =>
        controller.cancelAccountDeletion('target', req),
    ],
    [
      'legacy delete',
      (req: AuthenticatedRequest) => controller.remove('target', req),
    ],
  ] as const;

  it.each(adminOperations)(
    'blocks %s for an unlisted stored admin',
    (_name, operation) => {
      expect(() => operation(request(otherAdminId, 'admin'))).toThrow(
        ForbiddenException,
      );
      for (const serviceFn of Object.values(userService) as jest.Mock[]) {
        expect(serviceFn).not.toHaveBeenCalled();
      }
    },
  );

  it('requires the admin role even when the account appears on the list', () => {
    expect(() => controller.findAll(request(adminId, 'trader'))).toThrow(
      ForbiddenException,
    );
  });

  it('fails closed for malformed allowlist configuration', () => {
    const malformed = new UserController(
      userService,
      new ConfigService({
        ADMIN_USER_MANAGEMENT_ADMIN_IDS: `${adminId},not-a-uuid`,
      }),
    );
    expect(() => malformed.findAll(request(adminId, 'admin'))).toThrow(
      ForbiddenException,
    );
  });

  it('preserves self profile updates and deletion controls for traders', () => {
    const req = request('owner', 'trader');
    expect(() => {
      void controller.findOne('owner', req);
      void controller.update('owner', {} as never, req);
      void controller.initiateAccountDeletion('owner', req);
      void controller.cancelAccountDeletion('owner', req);
      void controller.remove('owner', req);
    }).not.toThrow();
  });
});
