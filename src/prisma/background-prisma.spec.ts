import { Test } from '@nestjs/testing';
import {
  BackgroundPrismaClient,
  createBackgroundPrisma,
} from './background-prisma';
import { PrismaService } from './prisma.service';

describe('createBackgroundPrisma', () => {
  const original = process.env.BACKGROUND_DATABASE_URL;
  const main = {} as PrismaService;
  const directUrl = 'postgres://user:secret@localhost:5432/db';

  afterEach(() => {
    if (original === undefined) delete process.env.BACKGROUND_DATABASE_URL;
    else process.env.BACKGROUND_DATABASE_URL = original;
    jest.restoreAllMocks();
  });

  it.each([undefined, ''])(
    'falls back to the main client when the variable is %p',
    (value) => {
      if (value === undefined) delete process.env.BACKGROUND_DATABASE_URL;
      else process.env.BACKGROUND_DATABASE_URL = value;

      expect(createBackgroundPrisma(main)).toBe(main);
    },
  );

  it('creates its own client for a Postgres URL', async () => {
    process.env.BACKGROUND_DATABASE_URL = directUrl;

    const client = createBackgroundPrisma(main);

    // Not toBeInstanceOf: Prisma's constructor returns a proxy that fails it.
    expect(client).not.toBe(main);
    expect(client).toHaveProperty('onModuleDestroy');
    await client.$disconnect();
  });

  it('rejects an Accelerate URL without echoing it', () => {
    process.env.BACKGROUND_DATABASE_URL = 'prisma://host/?api_key=secret';

    expect(() => createBackgroundPrisma(main)).toThrow(
      /^BACKGROUND_DATABASE_URL must be/,
    );
    expect(() => createBackgroundPrisma(main)).not.toThrow(/secret/);
  });

  it('is disconnected when the Nest module closes', async () => {
    const disconnect = jest.spyOn(
      BackgroundPrismaClient.prototype,
      'onModuleDestroy',
    );
    const module = await Test.createTestingModule({
      providers: [
        {
          provide: 'client',
          useFactory: () => new BackgroundPrismaClient(directUrl),
        },
      ],
    }).compile();

    await module.close();

    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
