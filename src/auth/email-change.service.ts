import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '../../prisma/generated/prisma/client';
import * as bcrypt from 'bcryptjs';
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';
import { normalizeEmail } from '../user/user.service';
import { SocketSessionRegistry } from './socket-session-registry.service';

const MINUTE = 60_000;
export const EMAIL_CHANGE_EXPIRY_MINUTES = 15;
const MAX_ATTEMPTS = 5;
const success = { success: true } as const;
type Session = { id: string; authVersion: number };
type ChangeMetadata = { ip?: string; location?: string };
type RequestMetadata = {
  raw?: { socket?: { remoteAddress?: string } };
  headers: Record<string, string | undefined>;
};

type LockedUser = {
  email: string;
  authVersion: number;
  deletedAt: Date | null;
  language: string;
};

@Injectable()
export class EmailChangeService {
  private readonly logger = new Logger(EmailChangeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly email: EmailService,
    private readonly sockets: SocketSessionRegistry,
  ) {}

  // req.ip is not suitable here: the app's general trustProxy setting accepts
  // user-supplied forwarding chains. Only use dedicated headers overwritten by
  // a specifically configured and verified immediate reverse proxy.
  getRequestMetadata(req: RequestMetadata): ChangeMetadata {
    const normalizeIp = (value?: string): string | undefined => {
      if (typeof value !== 'string') return undefined;
      const ip = value.trim().replace(/^::ffff:(?=\d+\.)/i, '');
      return ip && isIP(ip) ? ip : undefined;
    };
    const expected = normalizeIp(
      this.config.get<string>('EMAIL_CHANGE_METADATA_PROXY_IP'),
    );
    if (!expected || normalizeIp(req.raw?.socket?.remoteAddress) !== expected) {
      return {};
    }
    const ip = normalizeIp(req.headers['x-zenlot-client-ip']);
    if (!ip) return {};
    const rawLocation = req.headers['x-zenlot-client-location'];
    const location =
      typeof rawLocation === 'string' ? rawLocation.trim() : undefined;
    // Plain coarse text only (city/region/country), never coordinates or a link.
    return {
      ip,
      ...(location &&
        location.length <= 200 &&
        /^[\p{L}\p{M} ,.'’()-]+$/u.test(location) && { location }),
    };
  }

  async request(
    session: Session,
    newAddress: string,
    currentPassword: string,
    metadata: ChangeMetadata,
  ): Promise<typeof success> {
    const newEmail = normalizeEmail(newAddress);
    const now = new Date();

    // Durable per-account limit even for bad passwords, across IPs/instances.
    await this.prisma.$transaction(async (tx) => {
      await this.lockUser(tx, session);
      const rate = await tx.accountEmailChangeRate.findUnique({
        where: { userId: session.id },
      });
      const inWindow = !!rate && rate.expiresAt > now;
      if (inWindow && rate.attempts >= MAX_ATTEMPTS) this.throttled();
      const data = {
        startsAt: inWindow ? rate.startsAt : now,
        expiresAt: inWindow
          ? rate.expiresAt
          : new Date(now.getTime() + EMAIL_CHANGE_EXPIRY_MINUTES * MINUTE),
        attempts: inWindow ? rate.attempts + 1 : 1,
      };
      await tx.accountEmailChangeRate.upsert({
        where: { userId: session.id },
        create: { userId: session.id, ...data },
        update: data,
      });
    });

    // Run bcrypt off the database connection; the next transaction rechecks
    // the authentication version so a concurrent password change invalidates it.
    const account = await this.prisma.user.findUnique({
      where: { id: session.id },
      select: { password: true },
    });
    if (
      !account?.password ||
      !(await bcrypt.compare(currentPassword, account.password))
    ) {
      throw new BadRequestException('Could not verify the current password.');
    }
    const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
    const requestedAt = new Date();
    const issued = await this.prisma.$transaction(async (tx) => {
      const user = await this.lockUser(tx, session);
      if (normalizeEmail(user.email) === newEmail) {
        throw new BadRequestException('Enter a different email address.');
      }
      const pending = await tx.accountEmailChange.findUnique({
        where: { userId: session.id },
      });
      if (pending && pending.expiresAt > requestedAt) {
        // Never reset attempt count or rotate a still-valid code by resending.
        this.throttled();
      }
      await this.ensureEmailAvailable(tx, session.id, newEmail);
      const data = {
        oldEmail: user.email,
        newEmail,
        authVersion: user.authVersion,
        codeDigest: this.digest(
          session.id,
          newEmail,
          user.authVersion,
          requestedAt,
          code,
        ).toString('hex'),
        attempts: 0,
        requestedAt,
        expiresAt: new Date(
          requestedAt.getTime() + EMAIL_CHANGE_EXPIRY_MINUTES * MINUTE,
        ),
        requestIp: metadata.ip,
        location: metadata.location,
      };
      // Explicit null clears stale metadata when replacing an expired record.
      const record = {
        ...data,
        requestIp: data.requestIp ?? null,
        location: data.location ?? null,
      };
      await tx.accountEmailChange.upsert({
        where: { userId: session.id },
        create: { userId: session.id, ...record },
        update: record,
      });
      return { language: user.language, codeDigest: data.codeDigest };
    });

    // No previous address or IP is disclosed to an as-yet unverified inbox.
    const sent = await this.email.sendEmailChangeCode(
      newEmail,
      code,
      issued.language,
      EMAIL_CHANGE_EXPIRY_MINUTES,
    );
    if (!sent) {
      await this.prisma.accountEmailChange.deleteMany({
        where: { userId: session.id, codeDigest: issued.codeDigest },
      });
      throw new ServiceUnavailableException(
        'Could not send the verification email. Try again.',
      );
    }
    return success;
  }

  async confirm(
    session: Session,
    newAddress: string,
    code: string,
  ): Promise<typeof success> {
    const newEmail = normalizeEmail(newAddress);
    const outcome = await this.commitConfirmation(session, newEmail, code);
    if (!outcome) {
      throw new BadRequestException(
        'The email-change code is invalid or expired.',
      );
    }
    this.sockets.advanceAuthVersion(session.id, outcome.authVersion);
    const detail = {
      oldEmail: outcome.oldEmail,
      newEmail,
      requestIp: outcome.requestIp ?? undefined,
      location: outcome.location ?? undefined,
      changedAt: outcome.changedAt,
    };
    // Two independent deliveries after commit: a provider error must not turn
    // a completed email change into a reported failure or skip the other notice.
    const results = await Promise.allSettled([
      this.email.sendEmailChangedNotice(
        outcome.oldEmail,
        detail,
        outcome.language,
      ),
      this.email.sendEmailChangedNotice(newEmail, detail, outcome.language),
    ]);
    if (results.some((r) => r.status === 'rejected' || !r.value)) {
      this.logger.warn(
        'An email change completion notice was not accepted for delivery',
      );
    }
    return success;
  }

  private async commitConfirmation(
    session: Session,
    newEmail: string,
    code: string,
  ) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const user = await this.lockUser(tx, session);
        const pending = await tx.accountEmailChange.findUnique({
          where: { userId: session.id },
        });
        const changedAt = new Date();
        if (
          !pending ||
          pending.expiresAt <= changedAt ||
          pending.oldEmail !== user.email ||
          pending.authVersion !== user.authVersion
        )
          return null;
        if (pending.attempts >= MAX_ATTEMPTS) this.throttled();
        const expected = Buffer.from(pending.codeDigest, 'hex');
        const supplied = this.digest(
          session.id,
          pending.newEmail,
          pending.authVersion,
          pending.requestedAt,
          code,
        );
        if (
          expected.length !== supplied.length ||
          !timingSafeEqual(expected, supplied) ||
          pending.newEmail !== newEmail
        ) {
          // Return, rather than throw, so the failed attempt commits.
          await tx.accountEmailChange.update({
            where: { userId: session.id },
            data: { attempts: { increment: 1 } },
          });
          return null;
        }
        await this.ensureEmailAvailable(tx, session.id, newEmail);
        const updated = await tx.user.update({
          where: { id: session.id },
          data: {
            email: newEmail,
            emailVerified: true,
            emailVerificationToken: null,
            emailVerificationTokenExpiry: null,
            authVersion: { increment: 1 },
          },
          select: { authVersion: true },
        });
        await tx.passwordResetToken.updateMany({
          where: { userId: session.id, usedAt: null },
          data: { usedAt: changedAt },
        });
        await tx.refreshToken.updateMany({
          where: { userId: session.id, isRevoked: false },
          data: { isRevoked: true, revokedAt: changedAt },
        });
        // Signed-out devices cannot unregister their own push token after
        // the version changes. Stop reminders at the same credential boundary.
        await tx.pushToken.deleteMany({ where: { userId: session.id } });
        await tx.accountEmailChange.delete({ where: { userId: session.id } });
        await tx.auditLog.create({
          data: {
            userId: session.id,
            action: 'ACCOUNT_EMAIL_CHANGED',
            resource: 'user',
            resourceId: session.id,
          },
        });
        return {
          oldEmail: user.email,
          language: user.language,
          requestIp: pending.requestIp,
          location: pending.location,
          changedAt,
          authVersion: updated.authVersion,
        };
      });
    } catch (error) {
      // A signup or another confirmation may acquire the unique address
      // between our availability check and the UPDATE.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new BadRequestException('That email address is unavailable.');
      }
      throw error;
    }
  }

  private async lockUser(
    tx: Prisma.TransactionClient,
    session: Session,
  ): Promise<LockedUser> {
    const [user] = await tx.$queryRaw<LockedUser[]>`
      SELECT "email", "authVersion", "deletedAt", "language"
      FROM "user" WHERE "id" = ${session.id} FOR NO KEY UPDATE
    `;
    if (!user || user.deletedAt || user.authVersion !== session.authVersion) {
      throw new BadRequestException(
        'Sign in again before changing your email.',
      );
    }
    return user;
  }

  private async ensureEmailAvailable(
    tx: Prisma.TransactionClient,
    id: string,
    email: string,
  ) {
    const taken = await tx.user.findFirst({
      where: { id: { not: id }, email: { equals: email, mode: 'insensitive' } },
      select: { id: true },
    });
    if (taken)
      throw new BadRequestException('That email address is unavailable.');
  }

  private digest(
    id: string,
    email: string,
    version: number,
    requestedAt: Date,
    code: string,
  ) {
    const key = this.config.get<string>('JWT_SECRET');
    if (!key)
      throw new ServiceUnavailableException(
        'Email verification is temporarily unavailable.',
      );
    return createHmac('sha256', key)
      .update(
        JSON.stringify([
          'zenlot:email-change:v1',
          id,
          email,
          version,
          requestedAt.toISOString(),
          code,
        ]),
      )
      .digest();
  }

  private throttled(): never {
    throw new HttpException(
      'Too many requests. Use the current code or try again in 15 minutes.',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
