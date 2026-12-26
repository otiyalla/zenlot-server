import {
  NOTIFICATION_INBOX_CHANGED,
  type NotificationInboxChange,
} from '../notifications/notification-inbox-live.types';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  OnGatewayInit,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Namespace, Socket } from 'socket.io';
import { getCorsOrigins } from '../config/cors.config';
import { PrismaService } from '../prisma/prisma.service';
import {
  describeSocketAuthFailure,
  SocketAuthError,
} from '../auth/socket-auth-failure';
import {
  isSocketSessionRevoked,
  SocketSessionRegistry,
} from '../auth/socket-session-registry.service';

interface AccessTokenPayload {
  sub?: unknown;
  id?: unknown;
  authVersion?: unknown;
}

interface AuthenticatedSocketData {
  userId: string;
  authVersion: number;
  authSessionRevoked?: boolean;
}

type AuthenticatedSocket = Socket<
  Record<string, never>,
  Record<string, never>,
  Record<string, never>,
  AuthenticatedSocketData
>;

export interface UserUpdateEvent {
  id?: unknown;
  fname?: unknown;
  lname?: unknown;
  email?: unknown;
  role?: unknown;
  tags?: unknown;
  language?: unknown;
  accountCurrency?: unknown;
  theme?: unknown;
  rules?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  profileRevision?: unknown;
  timezone?: unknown;
  togglePipValue?: unknown;
  deletedAt?: unknown;
  deleteScheduledFor?: unknown;
  emailVerified?: unknown;
  daysRemaining?: unknown;
}

@WebSocketGateway({
  cors: {
    origin: getCorsOrigins(),
    methods: ['GET', 'POST'],
    credentials: true,
  },
  namespace: 'user',
})
export class UserGateway implements OnGatewayInit {
  private readonly logger = new Logger(UserGateway.name);

  @WebSocketServer()
  server: Namespace;

  constructor(
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
    private readonly socketSessions: SocketSessionRegistry,
  ) {}

  afterInit(server: Namespace): void {
    server.use((socket, next) => {
      void this.authenticate(socket as AuthenticatedSocket)
        .then(() => {
          // Why sockets end (ping timeout, transport close, server namespace
          // disconnect, ...) is the first thing needed to explain client
          // reconnect storms.
          socket.once('disconnect', (reason: string) => {
            this.logger.log(
              `Client disconnected: ${socket.id} - reason: ${reason}`,
            );
          });
          next();
        })
        .catch((error: unknown) => {
          // The client only ever sees a bare "Unauthorized"; keep a safe
          // category for the real cause in the server log.
          this.logger.warn(
            `Socket auth rejected: ${socket.id} - ${describeSocketAuthFailure(error)}`,
          );
          next(new Error('Unauthorized'));
        });
    });
  }

  emitUserUpdate(userId: string, user: UserUpdateEvent): void {
    this.server
      .to(this.getUserRoom(userId))
      .emit('updated-user', this.toSafeUserUpdate(user));
  }

  async emitNotificationInboxChange(
    userId: string,
    change: NotificationInboxChange,
  ): Promise<void> {
    // Credentials may have been revoked on a different API replica. Recheck
    // the generation before emitting private notification copy; skip the DB
    // read altogether if that account has no local socket.
    const room = this.getUserRoom(userId);
    const sockets = this.server?.adapter.rooms.get(room);
    if (!sockets?.size) return;
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { authVersion: true },
    });
    if (!user) return;
    this.socketSessions.advanceAuthVersion(userId, user.authVersion);
    for (const id of this.server.adapter.rooms.get(room) ?? []) {
      const socket = this.server.sockets.get(id) as
        | AuthenticatedSocket
        | undefined;
      if (
        socket?.data.userId === userId &&
        socket.data.authVersion === user.authVersion &&
        !isSocketSessionRevoked(socket)
      ) {
        // Namespace/socket types intentionally restrict incoming handlers; the
        // outgoing event is a server-only notification.
        this.server.to(id).emit(NOTIFICATION_INBOX_CHANGED, change);
      }
    }
  }

  private async authenticate(socket: AuthenticatedSocket): Promise<void> {
    const token = this.extractAccessToken(socket);
    if (!token) {
      throw new SocketAuthError('missing_token', 'Missing access token');
    }

    const payload =
      await this.jwtService.verifyAsync<AccessTokenPayload>(token);
    const userId = this.getVerifiedUserId(payload);
    if (!userId || !Number.isInteger(payload.authVersion)) {
      throw new SocketAuthError(
        'invalid_identity',
        'Access token has no valid user identity',
      );
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { authVersion: true },
    });
    if (!user || user.authVersion !== payload.authVersion) {
      throw new SocketAuthError(
        'stale_credentials',
        'Access token credential generation is invalid',
      );
    }

    socket.data.userId = userId;
    socket.data.authVersion = user.authVersion;
    if (
      !this.socketSessions.register(socket, userId, user.authVersion, '/user')
    ) {
      throw new SocketAuthError(
        'stale_credentials',
        'Access token credential generation is stale',
      );
    }
    try {
      const userRoom = this.getUserRoom(userId);
      await socket.join(userRoom);
      // This runs in namespace middleware, where Socket.IO still reports every
      // socket as `disconnected`, so check the underlying transport instead.
      if (socket.conn.readyState !== 'open' || isSocketSessionRevoked(socket)) {
        await socket.leave(userRoom);
        throw new SocketAuthError(
          'closed_during_setup',
          'Socket disconnected during room join',
        );
      }
    } catch (error) {
      // A socket refused in middleware never emits `disconnect`, which is what
      // normally removes it from the registry.
      this.socketSessions.release(socket, userId, '/user');
      socket.disconnect(true);
      throw error;
    }
  }

  private extractAccessToken(socket: Socket): string | undefined {
    const auth = socket.handshake.auth as Record<string, unknown> | undefined;

    if (auth && Object.prototype.hasOwnProperty.call(auth, 'accessToken')) {
      return this.asNonEmptyString(auth.accessToken);
    }

    if (auth && Object.prototype.hasOwnProperty.call(auth, 'token')) {
      return this.asNonEmptyString(auth.token);
    }

    const authorization = socket.handshake.headers.authorization;
    if (authorization !== undefined) {
      if (typeof authorization !== 'string') return undefined;
      const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
      return match ? match[1] : undefined;
    }

    return this.asNonEmptyString(socket.handshake.headers.accesstoken);
  }

  private getVerifiedUserId(payload: AccessTokenPayload): string | undefined {
    return (
      this.asNonEmptyString(payload.sub) ?? this.asNonEmptyString(payload.id)
    );
  }

  private asNonEmptyString(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const normalized = value.trim();
    return normalized || undefined;
  }

  private getUserRoom(userId: string): string {
    return `user:${userId}`;
  }

  private toSafeUserUpdate(user: UserUpdateEvent): UserUpdateEvent {
    return {
      id: user.id,
      fname: user.fname,
      lname: user.lname,
      email: user.email,
      role: user.role,
      tags: user.tags,
      language: user.language,
      accountCurrency: user.accountCurrency,
      theme: user.theme,
      rules: user.rules,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      profileRevision: user.profileRevision,
      timezone: user.timezone,
      togglePipValue: user.togglePipValue,
      deletedAt: user.deletedAt,
      deleteScheduledFor: user.deleteScheduledFor,
      emailVerified: user.emailVerified,
      daysRemaining: user.daysRemaining,
    };
  }
}
