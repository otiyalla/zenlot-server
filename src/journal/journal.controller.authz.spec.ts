import { ConfigService } from '@nestjs/config';
import { ForbiddenException } from '@nestjs/common';
import { JournalController } from './journal.controller';
import { JournalService } from './journal.service';
import { AuthenticatedRequest } from '../user/interfaces/authenticated-request.interface';

describe('JournalController authorization', () => {
  const journalService = {
    create: jest.fn(),
    findByUserId: jest.fn(),
    search: jest.fn(),
    findOneByUser: jest.fn(),
    updateByUser: jest.fn(),
    removeByUser: jest.fn(),
  } as unknown as JournalService;

  const adminId = '3f1c2a9e-5b7d-4c1e-9a2b-6d8e0f4a1b2c';
  const otherAdminId = '013df653-c69e-4d18-aad1-ed294ab44a39';
  const config = new ConfigService({
    ADMIN_USER_MANAGEMENT_ADMIN_IDS: adminId,
  });
  const controller = new JournalController(journalService, config);

  function request(id: string, role: string): AuthenticatedRequest {
    return {
      user: { id, role },
      ip: '127.0.0.1',
      headers: { 'user-agent': 'jest' },
    } as unknown as AuthenticatedRequest;
  }

  beforeEach(() => jest.clearAllMocks());

  it('forces request user id on search', async () => {
    const searchDto = { userId: 'attacker-id', query: 'plan' };
    const req = {
      user: { id: 'owner-1', role: 'trader' },
    } as unknown as AuthenticatedRequest;

    await controller.search(searchDto as never, req);

    expect(searchDto.userId).toBe('owner-1');
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(journalService.search).toHaveBeenCalledWith(searchDto);
  });

  it('blocks access to another user journals', async () => {
    const req = {
      user: { id: 'owner-1', role: 'trader' },
    } as unknown as AuthenticatedRequest;

    await expect(
      controller.findByUserId('owner-2', req),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('blocks a stored admin who is not on the allowlist', async () => {
    await expect(
      controller.findByUserId('owner-2', request(otherAdminId, 'admin')),
    ).rejects.toThrow(ForbiddenException);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(journalService.findByUserId).not.toHaveBeenCalled();
  });

  it('allows an allowlisted admin to read another user journals', async () => {
    await controller.findByUserId('owner-2', request(adminId, 'admin'));
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(journalService.findByUserId).toHaveBeenCalledWith('owner-2');
  });

  it('allows a trader to read their own journals', async () => {
    await controller.findByUserId('owner-2', request('owner-2', 'trader'));
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(journalService.findByUserId).toHaveBeenCalledWith('owner-2');
  });
});
