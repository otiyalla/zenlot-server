import { QueueOptions } from 'bullmq';
import Redis from 'ioredis';
import { ConfigService } from '@nestjs/config';
import {
  BULLMQ_QUIT_TIMEOUT_MS,
  BULLMQ_WORKER_DRAIN_MS,
  BullMqConnectionCloser,
} from './bullmq-connection.closer';
import {
  createBullMqConnections,
  getBullMqWorkerConnection,
} from './bullmq-connections';

jest.mock('@sentry/nestjs', () => ({ captureException: jest.fn() }));

function lazyRedis() {
  // lazyConnect so the test never opens a socket.
  return new Redis({ lazyConnect: true });
}

describe('BullMqConnectionCloser', () => {
  it('quits the shared connection on shutdown', async () => {
    const connection = lazyRedis();
    Object.defineProperty(connection, 'status', { value: 'ready' });
    const quit = jest.spyOn(connection, 'quit').mockResolvedValue('OK');
    const closer = new BullMqConnectionCloser({ connection } as QueueOptions);

    await closer.onApplicationShutdown();

    expect(quit).toHaveBeenCalledTimes(1);
  });

  it('quits the attached worker connection too', async () => {
    const connection = createBullMqConnections({
      get: (key: string) => ({ REDIS_HOST: '127.0.0.1', REDIS_PORT: '1' })[key],
    } as unknown as ConfigService);
    const workerConnection = getBullMqWorkerConnection(connection)!;
    try {
      const quitQueue = jest.spyOn(connection, 'quit').mockResolvedValue('OK');
      const quitWorker = jest
        .spyOn(workerConnection, 'quit')
        .mockResolvedValue('OK');
      const closer = new BullMqConnectionCloser({ connection } as QueueOptions);

      await closer.onApplicationShutdown();

      expect(quitQueue).toHaveBeenCalledTimes(1);
      expect(quitWorker).toHaveBeenCalledTimes(1);
    } finally {
      connection.disconnect();
      workerConnection.disconnect();
    }
  });

  it('falls back to disconnect when quit fails', async () => {
    const connection = lazyRedis();
    Object.defineProperty(connection, 'status', { value: 'ready' });
    jest.spyOn(connection, 'quit').mockRejectedValue(new Error('closed'));
    const disconnect = jest
      .spyOn(connection, 'disconnect')
      .mockImplementation(() => undefined);
    const closer = new BullMqConnectionCloser({ connection } as QueueOptions);

    await closer.onApplicationShutdown();

    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('bounds shutdown when Redis stops responding to QUIT', async () => {
    jest.useFakeTimers();
    try {
      const connection = lazyRedis();
      Object.defineProperty(connection, 'status', { value: 'ready' });
      jest.spyOn(connection, 'quit').mockReturnValue(new Promise(() => {}));
      const disconnect = jest
        .spyOn(connection, 'disconnect')
        .mockImplementation(() => undefined);
      const closer = new BullMqConnectionCloser({ connection } as QueueOptions);
      const shutdown = closer.onApplicationShutdown();

      await jest.advanceTimersByTimeAsync(BULLMQ_QUIT_TIMEOUT_MS - 1);
      expect(disconnect).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      await shutdown;
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('clears the shutdown deadline after a graceful quit', async () => {
    jest.useFakeTimers();
    try {
      const connection = lazyRedis();
      Object.defineProperty(connection, 'status', { value: 'ready' });
      jest.spyOn(connection, 'quit').mockResolvedValue('OK');
      const disconnect = jest
        .spyOn(connection, 'disconnect')
        .mockImplementation(() => undefined);
      await new BullMqConnectionCloser({
        connection,
      } as QueueOptions).onApplicationShutdown();
      expect(disconnect).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(BULLMQ_QUIT_TIMEOUT_MS);
      expect(disconnect).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('disconnects the shared clients and private worker duplicate when the worker drain expires', async () => {
    jest.useFakeTimers();
    const connection = createBullMqConnections({
      get: (key: string) => ({ REDIS_HOST: '127.0.0.1', REDIS_PORT: '1' })[key],
    } as unknown as ConfigService);
    const worker = getBullMqWorkerConnection(connection)!;
    const duplicate = worker.duplicate({ lazyConnect: true });
    try {
      const queueDisconnect = jest.spyOn(connection, 'disconnect');
      const workerDisconnect = jest.spyOn(worker, 'disconnect');
      const blockingDisconnect = jest.spyOn(duplicate, 'disconnect');
      const closer = new BullMqConnectionCloser({ connection } as QueueOptions);
      closer.beforeApplicationShutdown();

      await jest.advanceTimersByTimeAsync(BULLMQ_WORKER_DRAIN_MS - 1);
      expect(blockingDisconnect).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(queueDisconnect).toHaveBeenCalledTimes(1);
      expect(workerDisconnect).toHaveBeenCalledTimes(1);
      expect(blockingDisconnect).toHaveBeenCalledTimes(1);
    } finally {
      connection.disconnect();
      worker.disconnect();
      duplicate.disconnect();
      jest.useRealTimers();
    }
  });

  it('skips a connection that has already ended', async () => {
    const connection = lazyRedis();
    Object.defineProperty(connection, 'status', { value: 'end' });
    const quit = jest.spyOn(connection, 'quit');
    const closer = new BullMqConnectionCloser({ connection } as QueueOptions);

    await closer.onApplicationShutdown();

    expect(quit).not.toHaveBeenCalled();
  });

  it('ignores plain connection options', async () => {
    const closer = new BullMqConnectionCloser({
      connection: { host: 'localhost', port: 6379 },
    } as QueueOptions);

    await expect(closer.onApplicationShutdown()).resolves.toBeUndefined();
  });
});
