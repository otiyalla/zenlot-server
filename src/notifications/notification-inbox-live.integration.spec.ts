import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import Redis from 'ioredis';
import { Queue } from 'bullmq';
import { Server } from 'socket.io';
import { io, Socket as ClientSocket } from 'socket.io-client';
import { SocketSessionRegistry } from '../auth/socket-session-registry.service';
import { PrismaService } from '../prisma/prisma.service';
import { UserGateway } from '../user/user.gateway';
import {
  notificationInboxChannel,
  NotificationInboxLiveService,
} from './notification-inbox-live.service';
import {
  NOTIFICATION_INBOX_CHANGED,
  NotificationInboxChange,
} from './notification-inbox-live.types';

// Only explicitly provisioned loopback, disposable Redis. Never use any
// deployment REDIS_HOST/PORT or authentication settings in these tests.
const port = Number(process.env.NOTIFICATION_INBOX_TEST_REDIS_PORT);
const integration =
  process.env.NOTIFICATION_INBOX_INTEGRATION === '1' &&
  /^\d{1,5}$/.test(process.env.NOTIFICATION_INBOX_TEST_REDIS_PORT ?? '') &&
  port > 1024 &&
  port <= 65535
    ? describe
    : describe.skip;

integration(
  'notification inbox across real Redis and two Socket.IO replicas',
  () => {
    it('delivers once to both owner devices, never another account, and rejects remotely revoked sessions', async () => {
      const jwt = new JwtService({ secret: 'notification-local-test-secret' });
      const authVersions = new Map([
        ['owner', 3],
        ['other', 1],
      ]);
      const redis = new Redis({
        host: '127.0.0.1',
        port,
        maxRetriesPerRequest: 1,
        commandTimeout: 2000,
      });
      const config = new ConfigService({
        REDIS_HOST: '127.0.0.1',
        REDIS_PORT: String(port),
        REDIS_USERNAME: undefined,
        REDIS_PASSWORD: undefined,
        REDIS_TLS: 'false',
        SENTRY_ENVIRONMENT: 'inbox-integration-test',
      });
      const queue = { client: Promise.resolve(redis) } as unknown as Queue;
      const clients: ClientSocket[] = [];
      const replicas: {
        server: Server;
        registry: SocketSessionRegistry;
        live: NotificationInboxLiveService;
        url: string;
      }[] = [];
      const createReplica = async () => {
        const registry = new SocketSessionRegistry();
        const gateway = new UserGateway(
          jwt,
          {
            user: {
              findUnique: ({ where }: { where: { id: string } }) => {
                const authVersion = authVersions.get(where.id);
                return Promise.resolve(
                  authVersion === undefined ? null : { authVersion },
                );
              },
            },
          } as unknown as PrismaService,
          registry,
        );
        const http = createServer();
        const server = new Server(http);
        gateway.server = server.of('/user');
        gateway.afterInit(gateway.server);
        await new Promise<void>((resolve) =>
          http.listen(0, '127.0.0.1', resolve),
        );
        const live = new NotificationInboxLiveService(gateway, config, queue);
        live.onModuleInit();
        const replica = {
          server,
          registry,
          live,
          url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/user`,
        };
        replicas.push(replica);
        return replica;
      };
      const connect = (url: string, userId: string, authVersion: number) =>
        new Promise<ClientSocket>((resolve, reject) => {
          const socket = io(url, {
            transports: ['websocket'],
            forceNew: true,
            reconnection: false,
            auth: { accessToken: jwt.sign({ sub: userId, authVersion }) },
          });
          clients.push(socket);
          socket.once('connect', () => resolve(socket));
          socket.once('connect_error', reject);
        });
      const waitFor = async (condition: () => boolean | Promise<boolean>) => {
        const until = Date.now() + 4000;
        while (!(await condition())) {
          if (Date.now() > until)
            throw new Error('Timed out waiting for local delivery');
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };
      try {
        const a = await createReplica(),
          b = await createReplica();
        await waitFor(async () => {
          const subs = (await redis.pubsub(
            'NUMSUB',
            notificationInboxChannel(config),
          )) as unknown as [string, number];
          return Number(subs[1]) === 2;
        });
        const [one, two, other] = await Promise.all([
          connect(a.url, 'owner', 3),
          connect(b.url, 'owner', 3),
          connect(b.url, 'other', 1),
        ]);
        const logs: NotificationInboxChange[][] = [[], [], []];
        [one, two, other].forEach((socket, index) =>
          socket.on(
            NOTIFICATION_INBOX_CHANGED,
            (event: NotificationInboxChange) => logs[index].push(event),
          ),
        );
        const created: NotificationInboxChange = {
          change: 'created',
          notificationId: 'demo-notification',
          category: 'tradeClosed',
          urgency: 'urgent',
          title: 'Trade closed',
          body: 'Example content',
          allowHaptic: false,
          version: '1',
          snapshotAt: new Date().toISOString(),
        };
        a.live.publish('owner', created);
        await waitFor(() => logs[0].length === 1 && logs[1].length === 1);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(logs).toEqual([[created], [created], []]);
        // Model a credential revocation on another API replica (database truth).
        // Neither stale socket may read subsequent private notification content.
        authVersions.set('owner', 4);
        a.live.publish('owner', {
          ...created,
          notificationId: 'second',
          version: '2',
        });
        await waitFor(() => !one.connected && !two.connected);
        expect(logs).toEqual([[created], [created], []]);
        const fresh = await connect(b.url, 'owner', 4);
        const updates: NotificationInboxChange[] = [];
        fresh.on(NOTIFICATION_INBOX_CHANGED, (event: NotificationInboxChange) =>
          updates.push(event),
        );
        const updated: NotificationInboxChange = {
          change: 'updated',
          version: '3',
          snapshotAt: new Date().toISOString(),
        };
        a.live.publish('owner', updated);
        await waitFor(() => updates.length === 1);
        expect(updates).toEqual([updated]);
        expect(logs[2]).toEqual([]);
      } finally {
        clients.forEach((socket) => socket.disconnect());
        for (const { server, registry, live } of replicas) {
          live.onModuleDestroy();
          await server.close();
          registry.onModuleDestroy();
        }
        redis.disconnect();
      }
    }, 15000);
  },
);
