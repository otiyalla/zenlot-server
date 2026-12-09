import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import type { Prisma } from '../../prisma/generated/prisma/client';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';

const MINUTE = 60_000;
const CODE_TTL_MINUTES = 10;
const REQUEST_WINDOW_MINUTES = 15;
const MAX_REQUESTS = 5;
const MAX_GUESSES = 5;
const success = { success: true } as const;
const clearChallenge = {
  codeDigest: null,
  email: null,
  authVersion: null,
  issuedAt: null,
  codeExpiresAt: null,
  deliveredAt: null,
  attempts: 0,
} as const;

type Session = { id: string; authVersion: number; email: string };
type User = {
  password: string;
  email: string;
  authVersion: number;
  emailVerified: boolean;
  deletedAt: Date | null;
  role: string;
  language: string;
};

@Injectable()
export class CurrentEmailVerificationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly email: EmailService,
  ) {}

  async request(session: Session, password: string): Promise<typeof success> {
    const key = this.featureKey();
    // The database-backed request limit also counts invalid passwords across
    // devices and server instances. Don't hold a DB connection during bcrypt.
    const passwordHash = await this.prisma.$transaction(async (tx) => {
      const user = await this.lockUser(tx, session);
      this.requireUnverified(user);
      const now = new Date();
      const where = { userId: session.id };
      const row = await tx.currentEmailVerification.findUnique({ where });
      const inWindow = row && row.windowExpiresAt > now;
      if (inWindow && row.requestCount >= MAX_REQUESTS) this.throttled();
      const rate = {
        requestCount: inWindow ? row.requestCount + 1 : 1,
        windowExpiresAt: inWindow
          ? row.windowExpiresAt
          : new Date(now.getTime() + REQUEST_WINDOW_MINUTES * MINUTE),
      };
      await tx.currentEmailVerification.upsert({
        where,
        create: { ...where, ...rate },
        update: rate,
      });
      return user.password;
    });

    if (!(await bcrypt.compare(password, passwordHash))) {
      throw new BadRequestException('Could not verify the current password.');
    }

    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const issued = await this.prisma.$transaction(async (tx) => {
      const user = await this.lockUser(tx, session);
      this.requireUnverified(user);
      if (user.password !== passwordHash) this.staleSession();
      const now = new Date();
      const where = { userId: session.id };
      const row = await tx.currentEmailVerification.findUnique({ where });
      if (!row) throw this.unavailable();
      if (
        row.codeExpiresAt &&
        row.codeExpiresAt > now &&
        row.authVersion === user.authVersion &&
        row.email === user.email
      ) {
        // Includes in-flight delivery. A retry cannot invalidate the current
        // code or restore guesses for a code that has exhausted them.
        this.throttled();
      }

      const codeDigest = this.digest(key, session, now, code).toString('hex');
      await tx.currentEmailVerification.update({
        where,
        data: {
          codeDigest,
          email: user.email,
          authVersion: user.authVersion,
          issuedAt: now,
          codeExpiresAt: new Date(now.getTime() + CODE_TTL_MINUTES * MINUTE),
          deliveredAt: null,
          attempts: 0,
        },
      });
      return { email: user.email, language: user.language, codeDigest };
    });

    const accepted = await this.email
      .sendCurrentEmailVerificationCode(
        issued.email,
        code,
        issued.language,
        CODE_TTL_MINUTES,
      )
      .catch(() => false);
    if (!accepted) {
      // Clear only the exact failed issuance; keep request counters.
      await this.prisma.currentEmailVerification.updateMany({
        where: {
          userId: session.id,
          codeDigest: issued.codeDigest,
          deliveredAt: null,
        },
        data: clearChallenge,
      });
      throw this.unavailable();
    }

    const delivered = await this.prisma.$transaction(async (tx) => {
      const user = await this.lockUser(tx, session);
      this.requireUnverified(user);
      const now = new Date();
      const { count } = await tx.currentEmailVerification.updateMany({
        where: {
          userId: session.id,
          codeDigest: issued.codeDigest,
          email: user.email,
          authVersion: user.authVersion,
          codeExpiresAt: { gt: now },
          deliveredAt: null,
        },
        data: { deliveredAt: now },
      });
      return count === 1;
    });
    if (!delivered) throw this.unavailable();
    return success;
  }

  async confirm(session: Session, code: string): Promise<typeof success> {
    const key = this.featureKey();
    const matched = await this.prisma.$transaction(async (tx) => {
      // Serialize against account email/password changes as well as other
      // verification requests/attempts. Never trust an address from the body.
      const user = await this.lockUser(tx, session);
      const where = { userId: session.id };
      const row = await tx.currentEmailVerification.findUnique({ where });
      const now = new Date();
      if (
        user.emailVerified ||
        !row?.codeDigest ||
        !row.issuedAt ||
        !row.deliveredAt ||
        !row.codeExpiresAt ||
        row.codeExpiresAt <= now ||
        row.email !== user.email ||
        row.authVersion !== user.authVersion
      ) {
        return false;
      }
      if (row.attempts >= MAX_GUESSES) this.throttled();

      const expected = Buffer.from(row.codeDigest, 'hex');
      const digest = this.digest(key, session, row.issuedAt, code);
      if (
        expected.length !== digest.length ||
        !timingSafeEqual(expected, digest)
      ) {
        await tx.currentEmailVerification.update({
          where,
          data: { attempts: { increment: 1 } },
        });
        return false;
      }

      await tx.user.update({
        where: { id: session.id },
        // Invalidate any legacy unused verification proof for this inbox.
        data: {
          emailVerified: true,
          emailVerificationToken: null,
          emailVerificationTokenExpiry: null,
        },
      });
      await tx.currentEmailVerification.delete({ where });
      return true;
    });
    if (!matched) {
      throw new BadRequestException(
        'The email verification code is invalid or expired.',
      );
    }
    return success;
  }

  private async lockUser(tx: Prisma.TransactionClient, session: Session) {
    const [user] = await tx.$queryRaw<User[]>`
      SELECT "password", "email", "authVersion", "emailVerified",
             "deletedAt", "role", "language"
      FROM "user" WHERE "id" = ${session.id} FOR NO KEY UPDATE
    `;
    if (
      !user ||
      user.deletedAt ||
      user.authVersion !== session.authVersion ||
      user.email !== session.email
    ) {
      this.staleSession();
    }
    if (user.role !== 'trader') {
      throw new ForbiddenException('An active trader account is required.');
    }
    return user;
  }

  private staleSession(): never {
    throw new BadRequestException('Sign in again before verifying your email.');
  }

  private requireUnverified(user: User) {
    if (user.emailVerified) {
      throw new ConflictException({
        code: 'EMAIL_ALREADY_VERIFIED',
        message: 'Your current email is already verified.',
      });
    }
  }

  private featureKey() {
    if (this.config.get<string>('ACCOUNT_RECOVERY_ENABLED') !== 'true') {
      throw new NotFoundException();
    }
    const key = this.config.get<string>('ACCOUNT_RECOVERY_SECRET');
    if (!key || !/^[a-f0-9]{64}$/i.test(key)) throw this.unavailable();
    return Buffer.from(key, 'hex');
  }

  private digest(key: Buffer, session: Session, issuedAt: Date, code: string) {
    return createHmac('sha256', key)
      .update(
        JSON.stringify([
          'zenlot:current-email-verification:v1',
          session.id,
          session.email,
          session.authVersion,
          issuedAt.toISOString(),
          code,
        ]),
      )
      .digest();
  }

  private unavailable() {
    return new ServiceUnavailableException(
      'Email verification is temporarily unavailable.',
    );
  }

  private throttled(): never {
    throw new HttpException(
      'Too many verification attempts. Use your current code or try again later.',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
