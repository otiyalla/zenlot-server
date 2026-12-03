import {
  BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  OnApplicationShutdown,
} from '@nestjs/common';
import { getSharedConfigToken } from '@nestjs/bullmq';
import { QueueOptions } from 'bullmq';
import Redis from 'ioredis';
import { getBullMqWorkerConnection } from './bullmq-connections';

export const BULLMQ_QUIT_TIMEOUT_MS = 2_000;
export const BULLMQ_WORKER_DRAIN_MS = 4_000;

/**
 * Closes the shared BullMQ connections (queue and worker) on shutdown.
 * BullMQ never closes a connection it was handed, only the ones it created.
 *
 * Register in AppModule so the worker grace timer starts before Nest dispatches
 * any onApplicationShutdown hooks, regardless of module ordering.
 */
@Injectable()
export class BullMqConnectionCloser
  implements BeforeApplicationShutdown, OnApplicationShutdown
{
  private workerDeadline?: NodeJS.Timeout;
  private readonly logger = new Logger(BullMqConnectionCloser.name);

  constructor(
    @Inject(getSharedConfigToken())
    private readonly bullConfig: QueueOptions,
  ) {}

  beforeApplicationShutdown(): void {
    const { connection } = this.bullConfig;
    const worker = getBullMqWorkerConnection(connection);
    if (!(connection instanceof Redis) || !worker || this.workerDeadline)
      return;
    // Nest asks BullMQ to close workers before the root module can quit the
    // shared clients. Start the deadline in the earlier lifecycle phase.
    this.workerDeadline = setTimeout(() => {
      this.workerDeadline = undefined;
      this.logger.warn(
        'BullMQ workers exceeded shutdown grace; disconnecting Redis',
      );
      worker.disconnectWorkers();
      connection.disconnect();
    }, BULLMQ_WORKER_DRAIN_MS);
    this.workerDeadline.unref?.();
  }

  async onApplicationShutdown(): Promise<void> {
    const { connection } = this.bullConfig;
    if (!(connection instanceof Redis)) return;

    const workerConnection = getBullMqWorkerConnection(connection);
    // Nest hooks may overlap. Worker.close() is idempotent, so wait for its
    // actual drain rather than closing Redis while active jobs still need it.
    try {
      await workerConnection?.closeWorkers();
    } finally {
      if (this.workerDeadline) clearTimeout(this.workerDeadline);
      this.workerDeadline = undefined;
      const clients = workerConnection
        ? [connection, workerConnection]
        : [connection];
      await Promise.all(clients.map((client) => this.close(client)));
    }
  }

  private async close(client: Redis): Promise<void> {
    if (client.status === 'end') return;
    let timer: NodeJS.Timeout | undefined;
    try {
      // A worker connection has unlimited retries. If Redis stops responding,
      // QUIT may sit in the offline queue forever instead of rejecting.
      await Promise.race([
        client.quit(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Redis QUIT timed out')),
            BULLMQ_QUIT_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (error) {
      this.logger.warn(
        `Shared BullMQ connection ${client.options.connectionName ?? ''} did not quit cleanly: ${String(error)}`,
      );
      client.disconnect();
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
