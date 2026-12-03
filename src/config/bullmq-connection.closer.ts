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
export const BULLMQ_HEALTH_PROBE_MS = 1_000;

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
  private draining = false;
  private readonly logger = new Logger(BullMqConnectionCloser.name);

  constructor(
    @Inject(getSharedConfigToken())
    private readonly bullConfig: QueueOptions,
  ) {}

  beforeApplicationShutdown(): void {
    const { connection } = this.bullConfig;
    const worker = getBullMqWorkerConnection(connection);
    if (!(connection instanceof Redis) || !worker || this.draining) return;

    this.draining = true;
    // BullMQ jobs can do network work well beyond the first drain check.
    // Only force a disconnect if Redis itself is unresponsive.
    const schedule = () => {
      this.workerDeadline = setTimeout(() => {
        void check();
      }, BULLMQ_WORKER_DRAIN_MS);
      this.workerDeadline.unref?.();
    };
    const check = async () => {
      this.workerDeadline = undefined;
      const [queueReady, workerReady] = await Promise.all([
        this.isResponsive(connection),
        this.isResponsive(worker),
      ]);
      if (!this.draining) return;
      if (!queueReady && connection.status !== 'end') {
        this.logger.warn(
          'Queue Redis unavailable during shutdown; disconnecting',
        );
        connection.disconnect();
      }
      if (!workerReady) {
        this.logger.warn(
          'Worker Redis unavailable during shutdown; disconnecting',
        );
        worker.disconnectWorkers();
        return;
      }
      schedule();
    };
    schedule();
  }

  private async isResponsive(client: Redis): Promise<boolean> {
    if (client.status !== 'ready') return false;
    try {
      return (
        (await this.withDeadline(
          client.ping(),
          BULLMQ_HEALTH_PROBE_MS,
          'Redis PING timed out',
        )) === 'PONG'
      );
    } catch (error) {
      // A Redis error reply (for example an ACL denying PING) still proves
      // the socket is alive. Only a failed transport or timeout is unhealthy.
      return error instanceof Error && error.name === 'ReplyError';
    }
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
      this.draining = false;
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
    try {
      // A worker connection has unlimited retries. If Redis stops responding,
      // QUIT may sit in the offline queue forever instead of rejecting.
      await this.withDeadline(
        client.quit(),
        BULLMQ_QUIT_TIMEOUT_MS,
        'Redis QUIT timed out',
      );
    } catch (error) {
      this.logger.warn(
        `Shared BullMQ connection ${client.options.connectionName ?? ''} did not quit cleanly: ${String(error)}`,
      );
      client.disconnect();
    }
  }

  private async withDeadline<T>(
    operation: Promise<T>,
    timeoutMs: number,
    message: string,
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
