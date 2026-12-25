import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { JwtService, TokenExpiredError } from '@nestjs/jwt';
import { Namespace, Socket } from 'socket.io';
import { UserGateway } from './user.gateway';
import { PrismaService } from '../prisma/prisma.service';
import { SocketSessionRegistry } from '../auth/socket-session-registry.service';

describe('UserGateway', () => {
  let gateway: UserGateway;
  let jwtService: { verifyAsync: jest.Mock };
  let prisma: { user: { findUnique: jest.Mock } };
  let socketSessions: { register: jest.Mock; release: jest.Mock };
  let middleware: (socket: Socket, next: (error?: Error) => void) => void;

  const registerMiddleware = () => {
    const namespace = {
      use: jest.fn(
        (handler: (socket: Socket, next: (error?: Error) => void) => void) => {
          middleware = handler;
        },
      ),
    };
    gateway.afterInit(namespace as unknown as Namespace);
  };

  const connect = (
    handshake: {
      auth?: Record<string, unknown>;
      headers?: Record<string, unknown>;
    } = {},
    overrides: { join?: jest.Mock } = {},
  ) => {
    const socket = {
      data: {},
      handshake: {
        auth: handshake.auth ?? {},
        headers: handshake.headers ?? {},
      },
      id: 'socket-1',
      // Socket.IO reports this until every namespace middleware has passed.
      disconnected: true,
      conn: { readyState: 'open' },
      join: jest.fn().mockResolvedValue(undefined),
      once: jest.fn(),
      disconnect: jest.fn(),
      ...overrides,
    };

    return new Promise<{ error?: Error; socket: typeof socket }>((resolve) => {
      middleware(socket as unknown as Socket, (error?: Error) =>
        resolve({ error, socket }),
      );
    });
  };

  beforeEach(async () => {
    jwtService = { verifyAsync: jest.fn() };
    prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue({ authVersion: 3 }),
      },
    };
    socketSessions = {
      register: jest.fn().mockReturnValue(true),
      release: jest.fn(),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserGateway,
        {
          provide: JwtService,
          useValue: jwtService,
        },
        {
          provide: PrismaService,
          useValue: prisma,
        },
        {
          provide: SocketSessionRegistry,
          useValue: socketSessions,
        },
      ],
    }).compile();

    gateway = module.get<UserGateway>(UserGateway);
    registerMiddleware();
  });

  it('should be defined', () => {
    expect(gateway).toBeDefined();
  });

  describe('logging', () => {
    afterEach(() => jest.restoreAllMocks());

    it('logs a safe rejection category but still answers the client with a bare Unauthorized', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      jwtService.verifyAsync.mockRejectedValue(
        new TokenExpiredError('jwt expired', new Date()),
      );

      const { error } = await connect({
        auth: { accessToken: 'secret-token' },
      });

      expect(error).toEqual(new Error('Unauthorized'));
      expect(warn).toHaveBeenCalledWith(
        'Socket auth rejected: socket-1 - token_expired',
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-token');
    });

    it.each(['lookup', 'room join'])(
      'keeps sensitive details of an unexpected %s failure out of the log',
      async (stage) => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
        const failure = Object.assign(
          new Error(
            'query for private-user-id at postgresql://admin:hunter2@db',
          ),
          { code: 'P1001' },
        );
        jwtService.verifyAsync.mockResolvedValue({
          sub: 'user-1',
          authVersion: 3,
        });
        if (stage === 'lookup') {
          prisma.user.findUnique.mockRejectedValue(failure);
        }

        const { error } = await connect(
          { auth: { accessToken: 'secret-token' } },
          stage === 'room join'
            ? { join: jest.fn().mockRejectedValue(failure) }
            : {},
        );

        expect(error).toEqual(new Error('Unauthorized'));
        expect(warn.mock.calls).toEqual([
          ['Socket auth rejected: socket-1 - unexpected_error (P1001)'],
        ]);
      },
    );

    it('logs the disconnect reason of an accepted socket', async () => {
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      jwtService.verifyAsync.mockResolvedValue({
        sub: 'user-1',
        authVersion: 3,
      });

      const { error, socket } = await connect({
        auth: { accessToken: 'good-token' },
      });
      expect(error).toBeUndefined();

      const [event, onDisconnect] = socket.once.mock.calls[0] as [
        string,
        (reason: string) => void,
      ];
      expect(event).toBe('disconnect');
      onDisconnect('ping timeout');
      expect(log).toHaveBeenCalledWith(
        'Client disconnected: socket-1 - reason: ping timeout',
      );
    });
  });

  it('rejects a connection with no access token', async () => {
    const { error, socket } = await connect();

    expect(error).toEqual(new Error('Unauthorized'));
    expect(jwtService.verifyAsync).not.toHaveBeenCalled();
    expect(socket.join).not.toHaveBeenCalled();
  });

  it.each([
    ['an invalid token', { auth: { accessToken: 'bad-token' } }],
    ['a malformed auth token', { auth: { accessToken: { token: 'bad' } } }],
    ['a malformed bearer header', { headers: { authorization: 'Basic abc' } }],
  ])('rejects %s', async (_label, handshake) => {
    jwtService.verifyAsync.mockRejectedValue(new Error('invalid token'));

    const { error, socket } = await connect(handshake);

    expect(error).toEqual(new Error('Unauthorized'));
    expect(socket.join).not.toHaveBeenCalled();
  });

  it('rejects a valid JWT without a string user identity', async () => {
    jwtService.verifyAsync.mockResolvedValue({ sub: 123, authVersion: 3 });

    const { error, socket } = await connect({
      auth: { accessToken: 'valid-token' },
    });

    expect(error).toEqual(new Error('Unauthorized'));
    expect(socket.join).not.toHaveBeenCalled();
  });

  it('rejects an access token after the user auth version changes', async () => {
    jwtService.verifyAsync.mockResolvedValue({
      sub: 'verified-user',
      authVersion: 2,
    });

    const { error, socket } = await connect({
      auth: { accessToken: 'old-access-token' },
    });

    expect(error).toEqual(new Error('Unauthorized'));
    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { id: 'verified-user' },
      select: { authVersion: true },
    });
    expect(socket.join).not.toHaveBeenCalled();
  });

  it('rejects a legacy access token without an auth version', async () => {
    jwtService.verifyAsync.mockResolvedValue({ sub: 'verified-user' });

    const { error, socket } = await connect({
      auth: { accessToken: 'legacy-access-token' },
    });

    expect(error).toEqual(new Error('Unauthorized'));
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(socket.join).not.toHaveBeenCalled();
  });

  it.each([
    ['auth accessToken', { auth: { accessToken: 'valid-token' } }],
    ['auth token', { auth: { token: 'valid-token' } }],
    ['bearer header', { headers: { authorization: 'Bearer valid-token' } }],
    ['legacy accessToken header', { headers: { accesstoken: 'valid-token' } }],
  ])(
    'accepts a valid token from %s and joins its verified room',
    async (_label, handshake) => {
      jwtService.verifyAsync.mockResolvedValue({
        sub: 'verified-user',
        authVersion: 3,
      });

      const { error, socket } = await connect(handshake);

      expect(error).toBeUndefined();
      expect(jwtService.verifyAsync).toHaveBeenCalledWith('valid-token');
      expect(socket.data).toEqual({
        userId: 'verified-user',
        authVersion: 3,
      });
      expect(socket.join).toHaveBeenCalledWith('user:verified-user');
      expect(socketSessions.register).toHaveBeenCalledWith(
        socket,
        'verified-user',
        3,
        '/user',
      );
    },
  );

  it('fails closed when a handshake becomes stale before registration', async () => {
    jwtService.verifyAsync.mockResolvedValue({
      sub: 'verified-user',
      authVersion: 3,
    });
    socketSessions.register.mockReturnValue(false);

    const { error } = await connect({
      auth: { accessToken: 'stale-during-handshake' },
    });

    expect(error).toEqual(new Error('Unauthorized'));
  });

  it('disconnects a registered socket when its room join fails', async () => {
    jwtService.verifyAsync.mockResolvedValue({
      sub: 'verified-user',
      authVersion: 3,
    });
    const joinError = new Error('adapter unavailable');
    const socket = {
      data: {},
      handshake: {
        auth: { accessToken: 'valid-token' },
        headers: {},
      },
      join: jest.fn().mockRejectedValue(joinError),
      disconnect: jest.fn(),
    };

    const error = await new Promise<Error | undefined>((resolve) => {
      middleware(socket as unknown as Socket, resolve);
    });

    expect(error).toEqual(new Error('Unauthorized'));
    expect(socketSessions.register).toHaveBeenCalledWith(
      socket,
      'verified-user',
      3,
      '/user',
    );
    expect(socketSessions.release).toHaveBeenCalledWith(
      socket,
      'verified-user',
      '/user',
    );
    expect(socket.disconnect).toHaveBeenCalledWith(true);
  });

  it('leaves a room joined after the session was revoked mid-join', async () => {
    jwtService.verifyAsync.mockResolvedValue({
      sub: 'verified-user',
      authVersion: 3,
    });
    let resolveJoin!: () => void;
    let joinStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      joinStarted = resolve;
    });
    const socket = {
      data: {} as Record<string, unknown>,
      disconnected: true,
      conn: { readyState: 'open' },
      handshake: {
        auth: { accessToken: 'valid-token' },
        headers: {},
      },
      join: jest.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveJoin = resolve;
            joinStarted();
          }),
      ),
      leave: jest.fn().mockResolvedValue(undefined),
      disconnect: jest.fn(),
    };
    const connection = new Promise<Error | undefined>((resolve) => {
      middleware(socket as unknown as Socket, resolve);
    });

    await started;
    socket.data.authSessionRevoked = true;
    resolveJoin();

    await expect(connection).resolves.toEqual(new Error('Unauthorized'));
    expect(socket.leave).toHaveBeenCalledWith('user:verified-user');
    expect(socket.disconnect).toHaveBeenCalledWith(true);
  });

  it('targets only each requested owner room and allowlists the payload', () => {
    const roomEmits = new Map<string, jest.Mock>();
    const emittedPayloads = new Map<string, unknown>();
    const server = {
      to: jest.fn((room: string) => {
        const emit = jest.fn((event: string, payload: unknown) => {
          if (event === 'updated-user') emittedPayloads.set(room, payload);
        });
        roomEmits.set(room, emit);
        return { emit };
      }),
      emit: jest.fn(),
    };
    gateway.server = server as unknown as Namespace;

    const unsafeUser = {
      id: 'user-1',
      email: 'owner@example.com',
      fname: 'Owner',
      deletedAt: new Date('2026-07-01'),
      deleteScheduledFor: new Date('2026-07-31'),
      daysRemaining: 4,
      profileRevision: 7,
      password: 'password-hash',
      emailVerificationToken: 'verification-secret',
      emailVerificationTokenExpiry: new Date('2026-08-01'),
      unexpectedPrivateField: 'must-not-leak',
    };

    gateway.emitUserUpdate('user-1', unsafeUser);
    gateway.emitUserUpdate('user-2', { ...unsafeUser, id: 'user-2' });

    expect(server.to).toHaveBeenNthCalledWith(1, 'user:user-1');
    expect(server.to).toHaveBeenNthCalledWith(2, 'user:user-2');
    expect(server.emit).not.toHaveBeenCalled();
    expect(roomEmits.get('user:user-1')).toHaveBeenCalledWith(
      'updated-user',
      expect.objectContaining({
        id: 'user-1',
        email: 'owner@example.com',
        daysRemaining: 4,
        // Clients order socket updates against PUT responses by it.
        profileRevision: 7,
      }),
    );
    expect(roomEmits.get('user:user-2')).toHaveBeenCalledWith(
      'updated-user',
      expect.objectContaining({ id: 'user-2' }),
    );

    for (const payload of emittedPayloads.values()) {
      expect(payload).not.toHaveProperty('password');
      expect(payload).not.toHaveProperty('emailVerificationToken');
      expect(payload).not.toHaveProperty('emailVerificationTokenExpiry');
      expect(payload).not.toHaveProperty('unexpectedPrivateField');
    }
  });
});
