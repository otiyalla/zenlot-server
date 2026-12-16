import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Socket } from 'socket.io';
import { QuoteGateway } from './quote.gateway';
import { QuoteService } from './quote.service';
import { AuthService } from '../auth/auth.service';
import { SocketSessionRegistry } from '../auth/socket-session-registry.service';

describe('QuoteGateway', () => {
  let gateway: QuoteGateway;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        QuoteGateway,
        {
          provide: QuoteService,
          useValue: {},
        },
        {
          provide: AuthService,
          useValue: {},
        },
        {
          provide: SocketSessionRegistry,
          useValue: { register: jest.fn() },
        },
      ],
    }).compile();

    gateway = module.get<QuoteGateway>(QuoteGateway);
  });

  it('should be defined', () => {
    expect(gateway).toBeDefined();
  });

  describe('extractAccessToken', () => {
    const extractAccessToken = (socket: Partial<Socket>) =>
      (
        gateway as unknown as {
          extractAccessToken(socket: Partial<Socket>): string | undefined;
        }
      ).extractAccessToken(socket);

    it('falls back to accessToken header when auth payload is missing', () => {
      expect(
        extractAccessToken({
          handshake: {
            headers: {
              accesstoken: ' header-token ',
            },
          } as unknown as Socket['handshake'],
        }),
      ).toBe('header-token');
    });

    it('falls back to authorization bearer header when auth payload is missing', () => {
      expect(
        extractAccessToken({
          handshake: {
            headers: {
              authorization: 'Bearer bearer-token',
            },
          } as unknown as Socket['handshake'],
        }),
      ).toBe('bearer-token');
    });
  });

  it('does not emit a quote response when revocation happens during lookup', async () => {
    let resolveQuotes!: (quotes: string[]) => void;
    const quoteService = (
      gateway as unknown as { quoteService: { getAvailableForex: jest.Mock } }
    ).quoteService;
    quoteService.getAvailableForex = jest.fn(
      () =>
        new Promise<string[]>((resolve) => {
          resolveQuotes = resolve;
        }),
    );
    const client = {
      data: {} as Record<string, unknown>,
      emit: jest.fn(),
    };

    const response = gateway.handleEvent(client as unknown as Socket);
    client.data.authSessionRevoked = true;
    resolveQuotes(['EURUSD']);
    await response;

    expect(client.emit).not.toHaveBeenCalled();
  });

  describe('connection logging', () => {
    afterEach(() => jest.restoreAllMocks());

    const startGateway = (verifyToken: jest.Mock) => {
      let onConnection!: (socket: Socket) => Promise<void>;
      const instance = new QuoteGateway(
        {} as QuoteService,
        { verifyToken } as unknown as AuthService,
        {
          register: jest.fn().mockReturnValue(true),
        } as unknown as SocketSessionRegistry,
      );
      instance.server = {
        setMaxListeners: jest.fn(),
        on: jest.fn((_event: string, handler: typeof onConnection) => {
          onConnection = handler;
        }),
      } as never;
      instance.onModuleInit();
      return (socket: unknown) => onConnection(socket as Socket);
    };

    const makeSocket = () => {
      const handlers = new Map<string, (...args: unknown[]) => void>();
      return {
        handlers,
        id: 'socket-1',
        data: {},
        disconnected: false,
        rooms: new Set<string>(),
        handshake: { auth: { accessToken: 'secret-token' }, headers: {} },
        join: jest.fn().mockResolvedValue(undefined),
        leave: jest.fn().mockResolvedValue(undefined),
        disconnect: jest.fn(),
        on: jest.fn((event: string, handler: (...args: unknown[]) => void) => {
          handlers.set(event, handler);
        }),
      };
    };

    it('logs why an accepted socket disconnected', async () => {
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      const connect = startGateway(
        jest.fn().mockResolvedValue({ id: 'user-1', authVersion: 1 }),
      );
      const socket = makeSocket();

      await connect(socket);
      socket.handlers.get('disconnect')?.('transport close');

      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('reason: transport close'),
      );
    });

    it('logs the auth failure cause (not the token) and still disconnects the socket', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const connect = startGateway(
        jest.fn().mockRejectedValue(new Error('jwt expired')),
      );
      const socket = makeSocket();

      await connect(socket);

      expect(warn).toHaveBeenCalledWith(
        'Socket auth/setup failed: socket-1 - jwt expired',
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-token');
      expect(socket.disconnect).toHaveBeenCalledWith(true);
    });
  });
});
