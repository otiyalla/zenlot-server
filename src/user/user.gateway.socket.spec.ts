import { createServer, Server as HttpServer } from 'http';
import { AddressInfo } from 'net';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Namespace, Server } from 'socket.io';
import { io, Socket as ClientSocket } from 'socket.io-client';
import { SocketSessionRegistry } from '../auth/socket-session-registry.service';
import { PrismaService } from '../prisma/prisma.service';
import { UserGateway } from './user.gateway';

/**
 * Runs the gateway on a real Socket.IO server. Connection state during
 * namespace middleware (`connected` is still false there) is easy to get wrong
 * with a hand-written socket mock.
 */
describe('UserGateway over a real Socket.IO server', () => {
  const jwtService = new JwtService({ secret: 'test-secret' });
  const clients: ClientSocket[] = [];
  let findUnique: jest.Mock;
  let registry: SocketSessionRegistry;
  let gateway: UserGateway;
  let httpServer: HttpServer;
  let server: Server;
  let namespace: Namespace;

  const tokenFor = (authVersion: number) =>
    jwtService.sign({ sub: 'user-1', authVersion });

  const openClient = (accessToken: string): ClientSocket => {
    const { port } = httpServer.address() as AddressInfo;
    const client = io(`http://localhost:${port}/user`, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      auth: { accessToken },
    });
    clients.push(client);
    return client;
  };

  const connect = (accessToken: string): Promise<ClientSocket> =>
    new Promise((resolve, reject) => {
      const client = openClient(accessToken);
      client.once('connect', () => resolve(client));
      client.once('connect_error', reject);
    });

  const registeredSessions = (): number =>
    (
      registry as unknown as {
        sessionsByUser: Map<string, Map<string, unknown>>;
      }
    ).sessionsByUser.get('user-1')?.size ?? 0;

  const waitFor = async (condition: () => boolean): Promise<void> => {
    const deadline = Date.now() + 3_000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error('Condition not met in time');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  beforeEach(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    findUnique = jest.fn().mockResolvedValue({ authVersion: 3 });
    registry = new SocketSessionRegistry();
    gateway = new UserGateway(
      jwtService,
      { user: { findUnique } } as unknown as PrismaService,
      registry,
    );
    httpServer = createServer();
    server = new Server(httpServer);
    namespace = server.of('/user');
    gateway.server = namespace;
    gateway.afterInit(namespace);
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  });

  afterEach(async () => {
    clients.splice(0).forEach((client) => client.disconnect());
    await server.close();
    registry.onModuleDestroy();
    jest.restoreAllMocks();
  });

  it('accepts a valid token and delivers updates to that user', async () => {
    const client = await connect(tokenFor(3));
    const update = new Promise((resolve) =>
      client.once('updated-user', resolve),
    );

    gateway.emitUserUpdate('user-1', { id: 'user-1', theme: 'dark' });

    await expect(update).resolves.toEqual({ id: 'user-1', theme: 'dark' });
    expect(registeredSessions()).toBe(1);
  });

  it('forgets the session once an accepted client disconnects', async () => {
    const client = await connect(tokenFor(3));

    client.disconnect();

    await waitFor(() => registeredSessions() === 0);
  });

  it('still rejects a token from an older credential version', async () => {
    await expect(connect(tokenFor(2))).rejects.toThrow('Unauthorized');
    expect(registeredSessions()).toBe(0);
  });

  it('disconnects an accepted socket when its session is revoked', async () => {
    const client = await connect(tokenFor(3));
    const reason = new Promise((resolve) => client.once('disconnect', resolve));

    registry.advanceAuthVersion('user-1', 4);

    // `disconnect(true)` closes the transport too, so either reason may win.
    expect(['io server disconnect', 'transport close']).toContain(await reason);
    expect(registeredSessions()).toBe(0);
  });

  it('leaves no session behind when the client drops mid-handshake', async () => {
    let finishLookup!: (user: { authVersion: number }) => void;
    findUnique.mockReturnValue(
      new Promise((resolve) => {
        finishLookup = resolve;
      }),
    );
    const register = jest.spyOn(registry, 'register');
    const client = openClient(tokenFor(3));
    await waitFor(() => findUnique.mock.calls.length === 1);

    client.disconnect();
    await waitFor(() => server.engine.clientsCount === 0);
    finishLookup({ authVersion: 3 });

    await waitFor(() => register.mock.calls.length === 1);
    await waitFor(() => registeredSessions() === 0);
    expect(namespace.sockets.size).toBe(0);
  });

  it('leaves no session behind when the room join fails', async () => {
    jest
      .spyOn(namespace.adapter, 'addAll')
      .mockRejectedValueOnce(new Error('adapter unavailable') as never);

    await expect(connect(tokenFor(3))).rejects.toThrow('Unauthorized');
    expect(registeredSessions()).toBe(0);
  });
});
