import { ValidationPipe } from '@nestjs/common';
import { NotificationInboxController } from './notification-inbox.controller';
import { NotificationInboxService } from './notification-inbox.service';
import {
  NotificationInboxBulkDto,
  NotificationInboxQueryDto,
} from './dto/notification-inbox.dto';
import { AuthenticatedRequest } from '../user/interfaces/authenticated-request.interface';

describe('notification inbox HTTP boundary', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  });
  it('accepts only explicit string snapshots rather than coercing JS numbers', async () => {
    const meta = { type: 'body' as const, metatype: NotificationInboxBulkDto };
    await expect(
      pipe.transform({ throughVersion: '19' }, meta),
    ).resolves.toMatchObject({ throughVersion: '19' });
    for (const body of [
      { throughVersion: 19 },
      { throughVersion: '-1' },
      { throughVersion: '1e3' },
      {},
      { throughVersion: '4', userId: 'other' },
    ]) {
      await expect(pipe.transform(body, meta)).rejects.toThrow();
    }
  });
  it('bounds page size and rejects a supplied user id or invalid cursor', async () => {
    const meta = {
      type: 'query' as const,
      metatype: NotificationInboxQueryDto,
    };
    await expect(
      pipe.transform({ limit: '25', before: '9' }, meta),
    ).resolves.toMatchObject({ limit: 25, before: '9' });
    for (const query of [
      { limit: '101' },
      { limit: '0' },
      { before: '-4' },
      { userId: 'other' },
    ]) {
      await expect(pipe.transform(query, meta)).rejects.toThrow();
    }
  });
  it('routes all actions using only the session owner, never a user supplied id', async () => {
    const service = {
      list: jest.fn(),
      unreadCount: jest.fn(),
      get: jest.fn(),
      markRead: jest.fn(),
      deleteOne: jest.fn(),
      markAllRead: jest.fn(),
      clearAll: jest.fn(),
    };
    const controller = new NotificationInboxController(
      service as unknown as NotificationInboxService,
    );
    const req = { user: { id: 'authenticated-owner' } } as AuthenticatedRequest;
    await controller.list(req, { limit: 30, before: '5' });
    await controller.unreadCount(req);
    await controller.get(req, 'item');
    await controller.markRead(req, 'item');
    await controller.delete(req, 'item');
    await controller.markAllRead(req, { throughVersion: '4' });
    await controller.clearAll(req, { throughVersion: '3' });
    expect(service.list).toHaveBeenCalledWith('authenticated-owner', 30, '5');
    expect(service.unreadCount).toHaveBeenCalledWith('authenticated-owner');
    for (const fn of [service.get, service.markRead, service.deleteOne])
      expect(fn).toHaveBeenCalledWith('authenticated-owner', 'item');
    expect(service.markAllRead).toHaveBeenCalledWith(
      'authenticated-owner',
      '4',
    );
    expect(service.clearAll).toHaveBeenCalledWith('authenticated-owner', '3');
  });
});
