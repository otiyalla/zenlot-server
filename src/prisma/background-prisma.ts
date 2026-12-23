import { Logger, OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../prisma/generated/prisma/client';
import { PrismaService } from './prisma.service';
import { createTransientRetryExtension } from './retry-transient';

/** Injection token for the Prisma client used by background jobs and charts. */
export const BACKGROUND_PRISMA = Symbol('BACKGROUND_PRISMA');

const MAX_CONNECTIONS = 5;
const CONNECTION_TIMEOUT_MS = 10_000;

/** A Postgres client that connects over TCP, bypassing Accelerate. */
export class BackgroundPrismaClient
  extends PrismaClient
  implements OnModuleDestroy
{
  constructor(connectionString: string) {
    super({
      adapter: new PrismaPg({
        connectionString,
        max: MAX_CONNECTIONS,
        connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
      }),
    });

    // Same read retries as PrismaService (dropped connections, pool timeouts).
    return this.$extends(
      createTransientRetryExtension(),
    ) as unknown as BackgroundPrismaClient;
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}

/**
 * Uses BACKGROUND_DATABASE_URL when it is set, otherwise the app's main client, so
 * environments without the variable keep working unchanged.
 */
export function createBackgroundPrisma(prisma: PrismaService): PrismaClient {
  const connectionString = process.env.BACKGROUND_DATABASE_URL;
  if (!connectionString) return prisma;

  // Never include the value in the message: it carries the database password.
  if (!/^postgres(ql)?:\/\//.test(connectionString)) {
    throw new Error(
      'BACKGROUND_DATABASE_URL must be a postgres:// or postgresql:// connection string',
    );
  }
  new Logger('BackgroundPrisma').log(
    'Background jobs and charts are using BACKGROUND_DATABASE_URL',
  );
  return new BackgroundPrismaClient(connectionString);
}
