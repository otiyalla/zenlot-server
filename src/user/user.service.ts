import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { PrismaService } from '../prisma/prisma.service';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import * as bcrypt from 'bcryptjs';
import { Prisma } from '../../prisma/generated/prisma/client';
import { AuthenticatedUser } from './interfaces/authenticated-user.interface';
import { UserGateway } from './user.gateway';
import { UserPasswordDto } from './dto/user-password.dto';
import { AuditService } from '../audit/audit.service';
import { EmailService } from '../email/email.service';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { AnalyticsService } from '../analytics/analytics.service';
import { SocketSessionRegistry } from '../auth/socket-session-registry.service';
import { isJournalReminderClaimActive } from '../notifications/journal-reminder-lease';
import { localDateHour } from '../notifications/journal-reminder.service';
import {
  assertNoMonetaryHistory,
  canonicalAccountCurrency,
  lockAccountCurrency,
} from '../risk/account-currency-integrity';

// Emails are case-insensitive identifiers. New and updated addresses are
// stored in this canonical form so lookups stay on the unique index.
export const normalizeEmail = (email: string) => email.trim().toLowerCase();

// Clients match on this text to send an existing user to sign-in.
const emailTakenError = () =>
  new ConflictException('User already exists with this email');

/** The reset link was already used, has expired, or never existed. */
export class InvalidPasswordResetTokenError extends BadRequestException {
  constructor() {
    super('This password reset link is invalid or has expired.');
  }
}

@Injectable()
export class UserService {
  private readonly logger = new Logger(UserService.name);
  private readonly GRACE_PERIOD_DAYS = 30; // 30 days grace period
  private readonly DATA_RETENTION_DAYS = 210; // 210 days retention after deletion

  constructor(
    private readonly prisma: PrismaService,
    private readonly userGateway: UserGateway,
    private readonly auditService: AuditService,
    private readonly emailService: EmailService,
    private readonly analytics: AnalyticsService,
    private readonly socketSessions: SocketSessionRegistry,
    @InjectQueue('deletion') private deletionQueue: Queue,
  ) {}

  /**
   * Removes secrets/credentials that must never be serialized to clients:
   * the password hash and the email-verification token (which could be used
   * for account takeover if leaked).
   */
  private stripPassword<T extends { password?: string | null }>(
    user: T,
  ): Omit<T, 'password'> {
    const {
      password,
      emailVerificationToken,
      emailVerificationTokenExpiry,
      ...safeUser
    } = user as T & {
      emailVerificationToken?: string | null;
      emailVerificationTokenExpiry?: Date | string | null;
    };
    void password;
    void emailVerificationToken;
    void emailVerificationTokenExpiry;
    return safeUser as Omit<T, 'password'>;
  }

  async create(user: CreateUserDto, ipAddress?: string, userAgent?: string) {
    const {
      fname,
      lname,
      language,
      accountCurrency,
      rules,
      tags,
      timezone,
      togglePipValue,
      theme,
    } = user;
    const email = normalizeEmail(user.email);
    // Catches legacy mixed-case rows, which the case-sensitive unique index
    // would miss. It can't stop a concurrent signup; the index does that.
    const userFound = await this.prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      select: { id: true },
    });
    if (userFound) throw emailTakenError();
    const salt = await bcrypt.genSalt(10);
    const hashed = await bcrypt.hash(user.password, salt);

    const defaultRules = { forex: { take_profit: [], stop_loss: [] } };
    const rulesData = rules ? rules : defaultRules;

    const data: Prisma.userCreateInput = {
      fname: fname,
      lname: lname,
      email,
      role: 'trader',
      language: language,
      password: hashed,
      accountCurrency: accountCurrency,
      tags: tags || [],
      rules: rulesData as Prisma.InputJsonValue,
      ...(theme !== undefined && { theme }),
      ...(timezone !== undefined && { timezone }),
      ...(togglePipValue !== undefined && { togglePipValue }),
    };
    const result = await this.prisma.user
      .create({ data })
      .catch((error: unknown) => {
        // email is the only unique column a new user can collide on.
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        )
          throw emailTakenError();
        throw error;
      });

    // Log user creation
    await this.auditService.log({
      userId: result.id,
      action: 'USER_CREATED',
      resource: 'user',
      resourceId: result.id,
      ipAddress,
      userAgent,
    });
    this.analytics.identifyUser(result);
    this.analytics.trackAccountCreated(result.id, 'email');
    await this.emailService.sendWelcomeEmail(email, fname, lname, language);

    return this.stripPassword(result);
  }

  async validateUser(
    email: string,
    password: string,
  ): Promise<AuthenticatedUser | null> {
    const user = await this.findByEmail(email);
    if (!user) return null;

    // Prevent login if account is scheduled for deletion
    if (user.deletedAt) {
      return null;
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) return null;

    const newUser = this.stripPassword(user);

    return {
      ...newUser,
      rules: (typeof user.rules === 'string'
        ? JSON.parse(user.rules)
        : user.rules && typeof user.rules === 'object'
          ? user.rules
          : {
              forex: { take_profit: [], stop_loss: [] },
            }) as AuthenticatedUser['rules'],
    };
  }

  async changePassword(
    dto: UserPasswordDto,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const { userId, currentPassword, newPassword } = dto;
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.id) {
      throw new NotFoundException('password updated failed: user not found');
    }
    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) return null;
    const success = await this.resetPassword(user.id, newPassword);

    // Log password change
    await this.auditService.log({
      userId: user.id,
      action: 'PASSWORD_CHANGED',
      resource: 'user',
      resourceId: user.id,
      ipAddress,
      userAgent,
    });
    this.analytics.trackPasswordChanged(user.id);

    return !!success;
  }

  /**
   * Sets a new password, bumps `authVersion`, revokes every refresh token and
   * spends any outstanding password-reset links, all in one transaction.
   *
   * With `resetTokenHash`, the password only changes if that reset link is
   * still unspent and unexpired when claimed: two concurrent redemptions of
   * one link can't both succeed.
   */
  async resetPassword(
    id: string,
    newPassword: string,
    { resetTokenHash }: { resetTokenHash?: string } = {},
  ) {
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);
    // Keep the credential update and persisted refresh-token revocation atomic.
    // Live sockets are contained immediately after this transaction commits.
    const updated = await this.prisma.$transaction(async (tx) => {
      // Lock the user first, as normal password changes and session rotation do.
      // A rejected token claim rolls back this tentative password/version update.
      const updated = await tx.user.update({
        where: { id },
        data: { password: hashedPassword, authVersion: { increment: 1 } },
      });
      // Measure expiration after waiting for the user row, not before it.
      const now = new Date();
      if (resetTokenHash !== undefined) {
        const { count } = await tx.passwordResetToken.updateMany({
          where: {
            tokenHash: resetTokenHash,
            userId: id,
            usedAt: null,
            expiresAt: { gt: now },
          },
          data: { usedAt: now },
        });
        if (count !== 1) throw new InvalidPasswordResetTokenError();
      }
      await tx.refreshToken.updateMany({
        where: { userId: id, isRevoked: false },
        data: { isRevoked: true, revokedAt: now },
      });
      // A link requested before this change must not undo it later.
      await tx.passwordResetToken.updateMany({
        where: { userId: id, usedAt: null },
        data: { usedAt: now },
      });
      return updated;
    });
    this.socketSessions.advanceAuthVersion(id, updated.authVersion);
    return updated;
  }

  /**
   * Preserve exact lookup for legacy accounts that only differ by case.
   * Fall back to case-insensitive lookup only when it identifies one account.
   */
  async findByEmail(email: string) {
    const exact = await this.prisma.user.findUnique({
      where: { email: email.trim() },
    });
    if (exact) return exact;
    const matches = await this.prisma.user.findMany({
      where: { email: { equals: normalizeEmail(email), mode: 'insensitive' } },
      take: 2,
    });
    return matches.length === 1 ? matches[0] : null;
  }

  async findAll() {
    return this.prisma.user
      .findMany({
        where: { deletedAt: null },
      })
      .then((users) => users.map((user) => this.stripPassword(user)))
      .catch((error) => {
        this.logger.error('Error finding all users', error);
        Sentry.captureException(error, {
          extra: { context: 'findAll' },
        });
        throw error;
      });
  }

  async findOne(id: string): Promise<unknown> {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('User not found');

    // Exclude deleted users
    if (user.deletedAt) {
      throw new NotFoundException('User account is scheduled for deletion');
    }

    return this.stripPassword(user);
  }

  async verifyEmailUpdate(id: string, email: string) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('User not found');
    if (normalizeEmail(user.email) === normalizeEmail(email)) return true;
    await this.assertEmailAvailable(this.prisma, id, email);
    return true;
  }

  private async assertEmailAvailable(
    tx: Pick<Prisma.TransactionClient, 'user'>,
    id: string,
    email: string,
  ): Promise<void> {
    const taken = await tx.user.findFirst({
      where: {
        id: { not: id },
        email: { equals: normalizeEmail(email), mode: 'insensitive' },
      },
      select: { id: true },
    });
    if (taken) throw new NotFoundException('Email already in use');
  }

  private async updateProfileInTransaction(
    tx: Prisma.TransactionClient,
    id: string,
    where: Prisma.userWhereUniqueInput,
    data: Prisma.userUpdateInput,
  ) {
    if (typeof data.accountCurrency === 'string') {
      const current = await lockAccountCurrency(tx, id);
      if (
        canonicalAccountCurrency(data.accountCurrency) ===
        canonicalAccountCurrency(current.accountCurrency)
      ) {
        // Never treat a case-only edit as a denomination change.
        data = { ...data, accountCurrency: current.accountCurrency };
      } else {
        await assertNoMonetaryHistory(tx, id);
      }
    }
    if (typeof data.email !== 'string') return tx.user.update({ where, data });

    const suppliedEmail = data.email;
    const [existing] = await tx.$queryRaw<{ email: string }[]>`
      SELECT "email" FROM "user" WHERE "id" = ${id} FOR NO KEY UPDATE
    `;
    if (!existing) throw new NotFoundException('User not found');
    if (normalizeEmail(existing.email) !== normalizeEmail(suppliedEmail)) {
      throw new BadRequestException(
        'Email changes require verification. Use the Change email flow.',
      );
    }
    // Old mobile builds include the existing email with unrelated profile edits.
    // Accept that no-op without writing it, even for legacy mixed-case addresses.
    const nonEmailData = { ...data };
    delete nonEmailData.email;
    return tx.user.update({ where, data: nonEmailData });
  }

  private async updateWithTimezoneReminderRebase(
    id: string,
    timezone: string,
    data: Prisma.userUpdateInput,
  ) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        return await this.prisma.$transaction(async (tx) => {
          const existing = await tx.user.findUniqueOrThrow({
            where: { id },
            select: { timezone: true },
          });
          const timezoneChanged = existing.timezone !== timezone;

          if (timezoneChanged) {
            const basisChangedAt = new Date();
            const preference = await tx.notificationPreference.findUnique({
              where: { userId: id },
              select: {
                reminderHour: true,
                lastReminderLocalDate: true,
                reminderClaimLocalDate: true,
                reminderClaimedAt: true,
              },
            });

            if (preference) {
              const oldLocal = localDateHour(basisChangedAt, existing.timezone);
              const oldDueDate = latestReminderDueDate(
                oldLocal.date,
                oldLocal.hour,
                preference.reminderHour,
              );
              const rebasedLocalDate = localDateHour(
                basisChangedAt,
                timezone,
              ).date;
              const activeClaim = isJournalReminderClaimActive(
                preference.reminderClaimLocalDate,
                preference.reminderClaimedAt,
                basisChangedAt,
              );
              const preferenceUpdate =
                await tx.notificationPreference.updateMany({
                  where: {
                    userId: id,
                    reminderHour: preference.reminderHour,
                    lastReminderLocalDate: preference.lastReminderLocalDate,
                    reminderClaimLocalDate: preference.reminderClaimLocalDate,
                    reminderClaimedAt: preference.reminderClaimedAt,
                  },
                  data: {
                    ...(preference.lastReminderLocalDate === oldDueDate
                      ? { lastReminderLocalDate: rebasedLocalDate }
                      : {}),
                    reminderClaimLocalDate: activeClaim
                      ? rebasedLocalDate
                      : null,
                    reminderClaimedAt: activeClaim
                      ? preference.reminderClaimedAt
                      : null,
                  },
                });
              if (preferenceUpdate.count === 0) {
                throw new TimezoneReminderBasisConflict();
              }
            }
          }

          // Include the observed timezone to guard concurrent basis changes.
          return this.updateProfileInTransaction(
            tx,
            id,
            { id, timezone: existing.timezone },
            data,
          );
        });
      } catch (error) {
        const errorCode =
          typeof error === 'object' && error !== null
            ? (error as { code?: unknown }).code
            : undefined;
        const isConditionalConflict =
          errorCode === 'P2025' ||
          error instanceof TimezoneReminderBasisConflict;
        if (!isConditionalConflict || attempt === 4) throw error;
      }
    }

    throw new Error(`User timezone changed too frequently for ${id}`);
  }

  async update(
    id: string,
    dto: UpdateUserDto,
    ipAddress?: string,
    userAgent?: string,
  ) {
    delete dto.id;
    const allowedData: Prisma.userUpdateInput = {};

    if (dto.fname !== undefined) allowedData.fname = dto.fname;
    if (dto.lname !== undefined) allowedData.lname = dto.lname;
    if (dto.email !== undefined) allowedData.email = normalizeEmail(dto.email);
    if (dto.language !== undefined) allowedData.language = dto.language;
    if (dto.accountCurrency !== undefined)
      allowedData.accountCurrency = dto.accountCurrency;
    if (dto.theme !== undefined) allowedData.theme = dto.theme;
    if (dto.rules !== undefined)
      allowedData.rules = dto.rules as unknown as Prisma.InputJsonValue;
    if (dto.tags !== undefined) allowedData.tags = dto.tags;
    if (dto.timezone !== undefined) allowedData.timezone = dto.timezone;
    if (dto.togglePipValue !== undefined)
      allowedData.togglePipValue = dto.togglePipValue;

    const updatedFields = Object.entries(allowedData)
      .filter(([key, value]) => key !== 'email' && value !== undefined)
      .map(([key]) => key);
    const data: Prisma.userUpdateInput = {
      ...allowedData,
      updatedAt: new Date(),
      // Committed atomically with the change, so the returned row and the
      // socket broadcast carry a revision clients can order by.
      profileRevision: { increment: 1 },
    };
    const update =
      dto.timezone !== undefined
        ? await this.updateWithTimezoneReminderRebase(id, dto.timezone, data)
        : dto.email !== undefined || dto.accountCurrency !== undefined
          ? await this.prisma.$transaction((tx) =>
              this.updateProfileInTransaction(tx, id, { id }, data),
            )
          : await this.prisma.user.update({ where: { id }, data });

    // The legacy email field is accepted only as a no-op, not an edit.
    const auditedData = { ...data };
    delete auditedData.email;
    delete auditedData.profileRevision;
    await this.auditService.log({
      userId: id,
      action: 'USER_UPDATED',
      resource: 'user',
      resourceId: id,
      changes: { updated: auditedData },
      ipAddress,
      userAgent,
    });
    this.analytics.trackUserUpdated(id, updatedFields);
    this.userGateway.emitUserUpdate(id, update);

    return this.stripPassword(update);
  }

  /**
   * Initiate account deletion with grace period
   * User has 30 days to cancel the deletion
   * After 30 days, the account is permanently deleted
   */
  async initiateAccountDeletion(
    id: string,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<any> {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (user.deletedAt) {
      throw new BadRequestException(
        'Account is already scheduled for deletion',
      );
    }

    // Calculate grace period end time (30 days from now)
    const deleteScheduledFor = new Date();
    deleteScheduledFor.setDate(
      deleteScheduledFor.getDate() + this.GRACE_PERIOD_DAYS,
    );

    // Soft delete: set deletedAt timestamp
    const updatedUser = await this.prisma.user.update({
      where: { id },
      data: {
        deletedAt: new Date(),
        deleteScheduledFor,
        profileRevision: { increment: 1 },
      },
    });

    const daysRemaining = this.getDaysRemaining(deleteScheduledFor);

    this.userGateway.emitUserUpdate(id, {
      ...updatedUser,
      daysRemaining,
    });

    await this.deletionQueue.add(
      'permanent-deletion',
      { userId: id },
      {
        delay: this.GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000, // 30 days in milliseconds
        jobId: `deletion-${id}`,
      },
    );

    await this.auditService.log({
      userId: id,
      action: 'ACCOUNT_DELETION_INITIATED',
      resource: 'user',
      resourceId: id,
      changes: {
        deleteScheduledFor: deleteScheduledFor.toISOString(),
        gracePeriodDays: this.GRACE_PERIOD_DAYS,
      },
      ipAddress,
      userAgent,
    });
    this.analytics.trackAccountDeletionInitiated(
      id,
      this.GRACE_PERIOD_DAYS,
      deleteScheduledFor,
    );

    await this.emailService.sendAccountDeletionNotice(
      user.email,
      `${user.fname} ${user.lname}`,
      user.language,
      this.GRACE_PERIOD_DAYS,
      user.timezone,
    );

    return {
      message: 'Account deletion initiated',
      deleteScheduledFor,
      gracePeriodDays: this.GRACE_PERIOD_DAYS,
    };
  }

  /**
   * Cancel account deletion (undo the soft delete)
   */
  async cancelAccountDeletion(
    id: string,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<any> {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (!user.deletedAt) {
      throw new BadRequestException('Account is not scheduled for deletion');
    }

    const restoredUser = await this.prisma.user.update({
      where: { id },
      data: {
        deletedAt: null,
        deleteScheduledFor: null,
        profileRevision: { increment: 1 },
      },
    });

    try {
      const job = await this.deletionQueue.getJob(`deletion-${id}`);
      if (job) {
        await job.remove();
      }
    } catch (error) {
      this.logger.error('Failed to remove scheduled deletion job', error);
      Sentry.captureException(error, {
        extra: { userId: id, context: 'cancelAccountDeletion' },
      });
    }

    this.userGateway.emitUserUpdate(id, restoredUser);

    await this.emailService.sendAccountDeletionCancelledNotice(
      user.email,
      `${user.fname} ${user.lname}`,
      user.language,
      user.timezone,
    );

    await this.auditService.log({
      userId: id,
      action: 'ACCOUNT_DELETION_CANCELLED',
      resource: 'user',
      resourceId: id,
      ipAddress,
      userAgent,
    });
    this.analytics.trackAccountDeletionCancelled(id);

    return {
      message: 'Account deletion cancelled',
    };
  }

  /**
   * Permanently delete the user account and all associated data
   * This should only be called after the grace period expires
   */
  async permanentlyDeleteUser(
    id: string,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        deletedAt: true,
        deleteScheduledFor: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const now = new Date();
    if (
      !user.deletedAt ||
      !user.deleteScheduledFor ||
      user.deleteScheduledFor > now
    ) {
      // A restored account, or a job that ran before its deadline, is stale.
      return;
    }

    // Re-check the deletion state atomically so a cancellation racing this job
    // cannot allow a stale snapshot to remove the restored account. The
    // database cascades associated records from this conditional delete.
    const deletion = await this.prisma.user.deleteMany({
      where: {
        id,
        deletedAt: { not: null },
        deleteScheduledFor: { lte: now },
      },
    });
    if (deletion.count === 0) {
      return;
    }

    await this.auditService.log({
      action: 'ACCOUNT_DELETED',
      resource: 'user',
      resourceId: id,
      ipAddress,
      userAgent,
    });
    this.analytics.trackAccountDeleted(id);

    this.logger.log(`User ${id} permanently deleted`);
  }

  private getDaysRemaining = (deleteScheduledFor: Date): number => {
    const now = new Date();
    const daysRemaining = Math.ceil(
      (deleteScheduledFor.getTime() - now.getTime()) / (1000 * 60 * 60 * 24),
    );
    return daysRemaining;
  };

  /**
   * Get account deletion status
   */
  async getDeletionStatus(id: string): Promise<any> {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (!user.deletedAt) {
      return {
        isScheduledForDeletion: false,
      };
    }

    const now = new Date();
    const deleteScheduledFor = user.deleteScheduledFor ?? now;
    const daysRemaining = this.getDaysRemaining(deleteScheduledFor);

    return {
      isScheduledForDeletion: true,
      deletedAt: user.deletedAt,
      deleteScheduledFor: user.deleteScheduledFor,
      daysRemaining: Math.max(0, daysRemaining),
    };
  }

  // Legacy method - kept for backward compatibility, now calls initiateAccountDeletion
  async remove(
    id: string,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<unknown> {
    return this.initiateAccountDeletion(id, ipAddress, userAgent);
  }
}

class TimezoneReminderBasisConflict extends Error {}

function latestReminderDueDate(
  localDate: string,
  localHour: number,
  reminderHour: number,
): string {
  if (localHour >= reminderHour) return localDate;
  const previousDate = new Date(`${localDate}T00:00:00.000Z`);
  previousDate.setUTCDate(previousDate.getUTCDate() - 1);
  return previousDate.toISOString().slice(0, 10);
}
