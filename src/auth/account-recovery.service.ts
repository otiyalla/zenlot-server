import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  RECOVERY_PASSWORD_MESSAGE,
  RECOVERY_PASSWORD_PATTERN,
} from './account-recovery-password';
import { ConfigService } from '@nestjs/config';
import {
  accountRecoveryKeyIsValid,
  isAccountRecoveryAvailable,
} from './account-recovery-config';
import { isUUID } from 'class-validator';
import * as bcrypt from 'bcryptjs';
import {
  createHmac,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import {
  Prisma,
  AccountRecoveryCase,
} from '../../prisma/generated/prisma/client';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';
import { normalizeEmail } from '../user/user.service';
import { SocketSessionRegistry } from './socket-session-registry.service';

const CASE_MINUTES = 30;
const CANDIDATE_MILLISECONDS = 15 * 60_000;
const CHALLENGE_DELIVERY_LEASE_MS = 90_000;
const MAX_ATTEMPTS = 5;
const success = { success: true } as const;
const unavailableStatus = {
  available: false,
  hasActiveCode: false,
  shouldPrompt: false,
} as const;
type Session = { id: string; authVersion: number };
type User = {
  id: string;
  email: string;
  language: string;
  role: string;
  deletedAt: Date | null;
  authVersion: number;
  emailVerified: boolean;
};
type Metadata = { ip?: string; location?: string };

@Injectable()
export class AccountRecoveryService {
  private readonly logger = new Logger(AccountRecoveryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly email: EmailService,
    private readonly sockets: SocketSessionRegistry,
  ) {}

  async setupStatus(session: Session) {
    // Disabled or unconfigured deployments do not depend on the new table.
    if (!isAccountRecoveryAvailable(this.config)) return unavailableStatus;
    const user = await this.prisma.user.findUnique({
      where: { id: session.id },
      select: {
        role: true,
        deletedAt: true,
        authVersion: true,
        accountRecoveryCode: { select: { userId: true } },
        recoverySetupPrompt: { select: { userId: true } },
      },
    });
    if (
      !user ||
      user.deletedAt ||
      user.authVersion !== session.authVersion ||
      user.role !== 'trader'
    ) {
      return unavailableStatus;
    }

    // A prepared candidate is not active. Unverified traders may still begin
    // setup; that flow guides them through current-inbox verification.
    const hasActiveCode = !!user.accountRecoveryCode;
    return {
      available: true,
      hasActiveCode,
      shouldPrompt: !hasActiveCode && !user.recoverySetupPrompt,
    };
  }

  async dismissSetupPrompt(session: Session) {
    this.feature();
    return this.prisma.$transaction(async (tx) => {
      const user = await this.lockUser(tx, session.id);
      this.requireSession(user, session);
      if (user.role !== 'trader') throw new ForbiddenException();
      await tx.recoverySetupPrompt.upsert({
        where: { userId: user.id },
        create: { userId: user.id },
        update: {},
      });
      return success;
    });
  }

  // Generate in-app only. Never email it, return it from a read API, or store
  // it in plaintext. The JWT signing key is not used as the recovery digest key.
  async prepareEnrollment(session: Session, password: string) {
    this.feature();
    await this.reservePasswordAttempt(session);
    const passwordHash = await this.verifyPassword(session.id, password);
    const recoveryCode = randomBytes(24).toString('base64url');
    const digest = this.digest('saved', session.id, recoveryCode);
    const expiresAt = await this.prisma.$transaction(async (tx) => {
      const user = await this.lockUser(tx, session.id);
      this.requireSession(user, session);
      await this.requireUnchangedPassword(tx, session.id, passwordHash);
      this.requireEligibleTrader(user);
      const expiresAt = new Date(Date.now() + CANDIDATE_MILLISECONDS);
      const candidate = { digest, authVersion: user.authVersion, expiresAt };
      await tx.accountRecoveryCodeCandidate.upsert({
        where: { userId: user.id },
        create: { userId: user.id, ...candidate },
        update: candidate,
      });
      return expiresAt;
    });
    return { recoveryCode, expiresAt };
  }

  async activateEnrollment(session: Session, recoveryCode: string) {
    this.feature();
    const digest = this.digest('saved', session.id, recoveryCode);
    return this.prisma.$transaction(async (tx) => {
      const user = await this.lockUser(tx, session.id);
      this.requireSession(user, session);
      this.requireEligibleTrader(user);
      const active = await tx.accountRecoveryCode.findUnique({
        where: { userId: user.id },
      });
      if (this.matches(active?.digest, digest)) {
        // A lost activation response can be retried without consuming a case
        // that might have opened after the first activation succeeded.
        return success;
      }
      const candidate = await tx.accountRecoveryCodeCandidate.findUnique({
        where: { userId: user.id },
      });
      if (
        !candidate ||
        candidate.expiresAt <= new Date() ||
        candidate.authVersion !== session.authVersion ||
        !this.matches(candidate.digest, digest)
      ) {
        throw new BadRequestException(
          'That recovery code is no longer pending. Prepare a new code and save it first.',
        );
      }
      // Replace the previously saved code only after explicit confirmation.
      await tx.accountRecoveryCase.deleteMany({ where: { userId: user.id } });
      await tx.accountRecoveryCode.upsert({
        where: { userId: user.id },
        create: { userId: user.id, digest },
        update: { digest },
      });
      await tx.accountRecoveryCodeCandidate.delete({
        where: { userId: user.id },
      });
      return success;
    });
  }

  private requireEligibleTrader(user: User) {
    if (user.role !== 'trader') throw new ForbiddenException();
    if (!user.emailVerified) {
      throw new ForbiddenException({
        statusCode: HttpStatus.FORBIDDEN,
        error: 'Forbidden',
        code: 'RECOVERY_EMAIL_VERIFICATION_REQUIRED',
        message:
          'Verify your current sign-in email before creating a recovery code.',
      });
    }
  }

  async open(
    actor: Session,
    targetId: string,
    confirmEmail: string,
    address: string,
    password: string,
  ) {
    this.feature();
    this.requireRecoveryAdmin(actor.id);
    if (actor.id === targetId) throw new ForbiddenException();
    await this.reservePasswordAttempt(actor);
    const passwordHash = await this.verifyPassword(actor.id, password);
    const newEmail = normalizeEmail(address);
    const caseId = randomUUID();

    return this.prisma.$transaction(async (tx) => {
      const admin = await this.lockUser(tx, actor.id);
      this.requireSession(admin, actor);
      await this.requireUnchangedPassword(tx, actor.id, passwordHash);
      if (admin.role !== 'admin') throw new ForbiddenException();
      const user = await this.lockUser(tx, targetId);
      if (
        !user ||
        user.role !== 'trader' ||
        user.deletedAt ||
        !user.emailVerified
      )
        throw new BadRequestException(
          'Only active, verified trader accounts can be recovered.',
        );
      if (user.email !== confirmEmail.trim())
        throw new BadRequestException(
          'Confirm the current address exactly as shown.',
        );
      if (normalizeEmail(user.email) === newEmail)
        throw new BadRequestException('Enter a different email address.');
      if (
        !(await tx.accountRecoveryCode.findUnique({
          where: { userId: user.id },
        }))
      )
        throw new BadRequestException(
          'The user has no saved recovery code. Do not change the account.',
        );
      const now = new Date();
      const existing = await tx.accountRecoveryCase.findUnique({
        where: { userId: user.id },
      });
      if (
        existing &&
        existing.expiresAt > now &&
        existing.oldEmail === user.email &&
        existing.authVersion === user.authVersion
      ) {
        if (existing.actorId === actor.id && existing.newEmail === newEmail) {
          return { caseId: existing.id, expiresAt: existing.expiresAt };
        }
        throw new ConflictException(
          'A recovery case is already active for this user.',
        );
      }
      await this.checkAvailable(tx, user.id, newEmail);
      await tx.accountRecoveryCase.deleteMany({ where: { userId: user.id } });
      const expiresAt = new Date(now.getTime() + CASE_MINUTES * 60_000);
      await tx.accountRecoveryCase.create({
        data: {
          id: caseId,
          userId: user.id,
          actorId: actor.id,
          oldEmail: user.email,
          newEmail,
          authVersion: user.authVersion,
          expiresAt,
        },
      });
      await tx.auditLog.create({
        data: {
          userId: actor.id,
          action: 'ACCOUNT_RECOVERY_OPENED',
          resource: 'user',
          resourceId: user.id,
          changes: { caseId },
        },
      });
      return { caseId, expiresAt };
    });
  }

  async sendChallenge(caseId: string, recoveryCode: string) {
    this.feature();
    const snapshot = await this.lookup(caseId);
    const code = String(randomInt(100_000_000)).padStart(8, '0');
    const issued = await this.prisma.$transaction(async (tx) => {
      const result = await this.checkProof(tx, snapshot, recoveryCode);
      if (!result) return null;
      const { pending, user } = result;
      if (pending.otpDigest && pending.otpDeliveredAt) {
        return { alreadySent: true as const };
      }
      const now = new Date();
      if (
        pending.otpDeliveryLeaseUntil &&
        pending.otpDeliveryLeaseUntil > now
      ) {
        throw new ConflictException(
          'The verification email is being sent. Try again shortly.',
        );
      }
      const otpDeliveryLeaseUntil = new Date(
        now.getTime() + CHALLENGE_DELIVERY_LEASE_MS,
      );
      const otpDigest = this.digest(
        'inbox',
        pending.id,
        pending.newEmail,
        code,
      );
      const minutes = Math.max(
        1,
        Math.floor((pending.expiresAt.getTime() - Date.now()) / 60_000),
      );
      await tx.accountRecoveryCase.update({
        where: { id: pending.id },
        data: { otpDigest, otpDeliveryLeaseUntil, otpDeliveredAt: null },
      });
      return {
        alreadySent: false as const,
        otpDigest,
        otpDeliveryLeaseUntil,
        language: user.language,
        newEmail: pending.newEmail,
        minutes,
      };
    });
    if (!issued) this.invalid();
    if (issued.alreadySent) return success;
    let delivered = false;
    try {
      delivered = await this.email.sendEmailChangeCode(
        issued.newEmail,
        code,
        issued.language,
        issued.minutes,
      );
    } catch {
      // Treat a transport exception as failure; never expose the raw object.
    }
    const claim = {
      id: caseId,
      otpDigest: issued.otpDigest,
      otpDeliveryLeaseUntil: issued.otpDeliveryLeaseUntil,
    };
    if (!delivered) {
      // Only release this attempt, not its successor or the proof attempt budget.
      await this.prisma.accountRecoveryCase.updateMany({
        where: claim,
        data: { otpDigest: null, otpDeliveryLeaseUntil: null },
      });
      throw new ServiceUnavailableException(
        'The verification email could not be sent. Try again.',
      );
    }
    const deliveredAt = new Date();
    const accepted = await this.prisma.accountRecoveryCase.updateMany({
      where: { ...claim, expiresAt: { gt: deliveredAt } },
      data: { otpDeliveredAt: deliveredAt, otpDeliveryLeaseUntil: null },
    });
    if (accepted.count !== 1) {
      throw new ConflictException(
        'This verification email was superseded. Try again or use the latest code.',
      );
    }
    return success;
  }

  async finish(
    caseId: string,
    recoveryCode: string,
    inboxCode: string,
    password: string,
    metadata: Metadata,
  ) {
    this.feature();
    if (!RECOVERY_PASSWORD_PATTERN.test(password))
      throw new BadRequestException(RECOVERY_PASSWORD_MESSAGE);
    const snapshot = await this.lookup(caseId);
    const outcome = await this.prisma
      .$transaction(async (tx) => {
        const result = await this.checkProof(
          tx,
          snapshot,
          recoveryCode,
          inboxCode,
        );
        if (!result) return null;
        const { pending, user } = result;
        await this.checkAvailable(tx, user.id, pending.newEmail);
        const nextPassword = await bcrypt.hash(password, 10);
        const changedAt = new Date();
        if (pending.expiresAt <= changedAt) return null;
        const { authVersion } = await tx.user.update({
          where: { id: user.id },
          data: {
            email: pending.newEmail,
            emailVerified: true,
            emailVerificationToken: null,
            emailVerificationTokenExpiry: null,
            password: nextPassword,
            authVersion: { increment: 1 },
          },
          select: { authVersion: true },
        });
        await tx.refreshToken.updateMany({
          where: { userId: user.id, isRevoked: false },
          data: { isRevoked: true, revokedAt: changedAt },
        });
        await tx.passwordResetToken.updateMany({
          where: { userId: user.id, usedAt: null },
          data: { usedAt: changedAt },
        });
        await tx.pushToken.deleteMany({ where: { userId: user.id } });
        await tx.accountEmailChange.deleteMany({ where: { userId: user.id } });
        await tx.accountRecoveryCode.delete({ where: { userId: user.id } });
        await tx.accountRecoveryCodeCandidate.deleteMany({
          where: { userId: user.id },
        });
        await tx.accountRecoveryCase.delete({ where: { id: pending.id } });
        await tx.auditLog.create({
          data: {
            userId: user.id,
            action: 'ACCOUNT_RECOVERY_COMPLETED',
            resource: 'user',
            resourceId: user.id,
            changes: { caseId, openedBy: pending.actorId },
          },
        });
        return { authVersion, user, newEmail: pending.newEmail, changedAt };
      })
      .catch((error: unknown) => {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        )
          throw new ConflictException(
            'The new email address is no longer available.',
          );
        throw error;
      });
    if (!outcome) this.invalid();
    this.sockets.advanceAuthVersion(outcome.user.id, outcome.authVersion);
    const detail = {
      oldEmail: outcome.user.email,
      newEmail: outcome.newEmail,
      requestIp: metadata.ip,
      location: metadata.location,
      changedAt: outcome.changedAt,
    };
    const results = await Promise.allSettled([
      // An old inbox may be controlled by someone else. Don't reveal the new
      // address (including its domain) or the claimant’s network metadata there.
      this.email.sendEmailChangedNotice(
        outcome.user.email,
        {
          ...detail,
          newEmail: '•••@•••',
          requestIp: undefined,
          location: undefined,
        },
        outcome.user.language,
      ),
      this.email.sendEmailChangedNotice(
        outcome.newEmail,
        detail,
        outcome.user.language,
      ),
    ]);
    if (results.some((result) => result.status === 'rejected' || !result.value))
      this.logger.warn(
        'An account recovery completion notice was not accepted for delivery',
      );
    return success;
  }

  private async lookup(caseId: string) {
    const pending = await this.prisma.accountRecoveryCase.findUnique({
      where: { id: caseId },
    });
    if (!pending) this.invalid();
    return pending;
  }

  private async checkProof(
    tx: Prisma.TransactionClient,
    snapshot: AccountRecoveryCase,
    recoveryCode: string,
    inboxCode?: string,
  ) {
    // Same actor -> trader order as case opening. A role revocation that
    // commits first must prevent both challenge issuance and completion.
    if (!this.allowedAdmin(snapshot.actorId)) return null;
    const originalAdmin = await this.lockUser(tx, snapshot.actorId);
    if (originalAdmin?.role !== 'admin' || originalAdmin.deletedAt) return null;
    const user = await this.lockUser(tx, snapshot.userId);
    const pending = await tx.accountRecoveryCase.findUnique({
      where: { id: snapshot.id },
    });
    if (
      !user ||
      !pending ||
      !user.emailVerified ||
      user.deletedAt ||
      user.role !== 'trader' ||
      user.email !== pending.oldEmail ||
      user.authVersion !== pending.authVersion ||
      pending.expiresAt <= new Date() ||
      pending.attempts >= MAX_ATTEMPTS ||
      !this.allowedAdmin(pending.actorId)
    )
      return null;
    const saved = await tx.accountRecoveryCode.findUnique({
      where: { userId: user.id },
    });
    const savedMatches = this.matches(
      saved?.digest,
      this.digest('saved', user.id, recoveryCode),
    );
    const inboxMatches =
      inboxCode === undefined ||
      this.matches(
        pending.otpDigest,
        this.digest('inbox', pending.id, pending.newEmail, inboxCode),
      );
    if (!savedMatches || !inboxMatches) {
      // Persist failed attempts even when the caller gets a generic error.
      await tx.accountRecoveryCase.update({
        where: { id: pending.id },
        data: { attempts: { increment: 1 } },
      });
      return null;
    }
    if (inboxCode !== undefined && !pending.otpDeliveredAt) {
      throw new ConflictException(
        'The verification email is being sent. Try again shortly.',
      );
    }
    return { pending, user };
  }

  private async lockUser(tx: Prisma.TransactionClient, id: string) {
    const [user] = await tx.$queryRaw<User[]>`
      SELECT "id", "email", "language", "role", "deletedAt", "authVersion", "emailVerified"
      FROM "user" WHERE "id" = ${id} FOR NO KEY UPDATE
    `;
    return user;
  }

  private requireSession(
    user: User | undefined,
    session: Session,
  ): asserts user is User {
    if (!user || user.deletedAt || user.authVersion !== session.authVersion)
      throw new ForbiddenException();
  }

  // Share the durable account-email reauthentication budget with self-service.
  // An IP-only limit is not sufficient across proxies or several API instances.
  private async reservePasswordAttempt(session: Session) {
    await this.prisma.$transaction(async (tx) => {
      this.requireSession(await this.lockUser(tx, session.id), session);
      const now = new Date();
      const rate = await tx.accountEmailChangeRate.findUnique({
        where: { userId: session.id },
      });
      const active = !!rate && rate.expiresAt > now;
      if (active && rate.attempts >= MAX_ATTEMPTS)
        throw new HttpException(
          'Too many credential checks. Try again later.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      const data = {
        startsAt: active ? rate.startsAt : now,
        expiresAt: active
          ? rate.expiresAt
          : new Date(now.getTime() + 15 * 60_000),
        attempts: active ? rate.attempts + 1 : 1,
      };
      await tx.accountEmailChangeRate.upsert({
        where: { userId: session.id },
        create: { userId: session.id, ...data },
        update: data,
      });
    });
  }

  private async verifyPassword(userId: string, password: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { password: true },
    });
    if (!user || !(await bcrypt.compare(password, user.password)))
      throw new ForbiddenException('Could not verify your current password.');
    return user.password;
  }

  private async requireUnchangedPassword(
    tx: Prisma.TransactionClient,
    id: string,
    passwordHash: string,
  ) {
    const user = await tx.user.findUnique({
      where: { id },
      select: { password: true },
    });
    if (user?.password !== passwordHash)
      throw new ForbiddenException('Sign in again.');
  }

  private async checkAvailable(
    tx: Prisma.TransactionClient,
    userId: string,
    email: string,
  ) {
    if (
      await tx.user.findFirst({
        where: {
          id: { not: userId },
          email: { equals: email, mode: 'insensitive' },
        },
        select: { id: true },
      })
    )
      throw new ConflictException('The new email address is already in use.');
  }

  private allowedAdmin(id: string) {
    const adminIds = (
      this.config.get<string>('ADMIN_USER_MANAGEMENT_ADMIN_IDS') ?? ''
    )
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    const ids = (this.config.get<string>('ACCOUNT_RECOVERY_ADMIN_IDS') ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    return (
      [...ids, ...adminIds].every((value) => isUUID(value)) &&
      ids.includes(id) &&
      adminIds.includes(id)
    );
  }

  private requireRecoveryAdmin(id: string) {
    if (!this.allowedAdmin(id))
      throw new ForbiddenException('Account recovery permission is required.');
  }

  private feature() {
    if (this.config.get<string>('ACCOUNT_RECOVERY_ENABLED') !== 'true')
      throw new NotFoundException();
    this.key();
  }

  private key() {
    const key = this.config.get<string>('ACCOUNT_RECOVERY_SECRET');
    if (!accountRecoveryKeyIsValid(key))
      throw new ServiceUnavailableException(
        'Account recovery is temporarily unavailable.',
      );
    return Buffer.from(key, 'hex');
  }

  private digest(purpose: string, ...values: string[]) {
    return createHmac('sha256', this.key())
      .update(
        JSON.stringify(['zenlot:account-recovery:v1', purpose, ...values]),
      )
      .digest('hex');
  }

  private matches(expected: string | null | undefined, actual: string) {
    const left = Buffer.from(expected ?? '', 'hex');
    const right = Buffer.from(actual, 'hex');
    return left.length === right.length && timingSafeEqual(left, right);
  }

  private invalid(): never {
    throw new BadRequestException(
      'The recovery case or code is invalid or expired.',
    );
  }
}
