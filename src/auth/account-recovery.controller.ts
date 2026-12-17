import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpException,
  Logger,
  Post,
  Request,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  RECOVERY_PASSWORD_MESSAGE,
  RECOVERY_PASSWORD_PATTERN,
} from './account-recovery-password';
import { RouteConfig } from '@nestjs/platform-fastify';
import {
  IsEmail,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Public } from '../custom_decorator/public.decorator';
import { AuthenticatedRequest } from '../user/interfaces/authenticated-request.interface';
import { AccountRecoveryService } from './account-recovery.service';
import { EmailChangeService } from './email-change.service';

class PasswordDto {
  @IsString()
  @MinLength(1)
  @MaxLength(256)
  currentPassword: string;
}

class ActivateRecoveryCodeDto {
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{32}$/)
  recoveryCode: string;
}

class OpenRecoveryDto extends PasswordDto {
  @IsUUID()
  userId: string;

  @IsEmail()
  @MaxLength(254)
  confirmEmail: string;

  @IsEmail()
  @MaxLength(254)
  newEmail: string;
}

class RecoveryProofDto {
  @IsUUID('4')
  caseId: string;

  @IsString()
  @Matches(/^[A-Za-z0-9_-]{32}$/)
  recoveryCode: string;
}

class CompleteRecoveryDto extends RecoveryProofDto {
  @IsString()
  @Matches(/^\d{8}$/)
  inboxCode: string;

  @IsString()
  @Matches(RECOVERY_PASSWORD_PATTERN, { message: RECOVERY_PASSWORD_MESSAGE })
  newPassword: string;
}

const rateLimit = { max: 8, timeWindow: '15 minutes' };

@Controller('auth/account-recovery')
export class AccountRecoveryController {
  private readonly logger = new Logger(AccountRecoveryController.name);

  constructor(
    private readonly recovery: AccountRecoveryService,
    private readonly emailChange: EmailChangeService,
  ) {}

  @Get('status')
  @Header('Cache-Control', 'no-store')
  setupStatus(@Request() req: AuthenticatedRequest) {
    return this.safely(() => this.recovery.setupStatus(req.user));
  }

  @Post('setup-prompt/dismiss')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  dismissSetupPrompt(@Request() req: AuthenticatedRequest) {
    return this.safely(() => this.recovery.dismissSetupPrompt(req.user));
  }

  @Post('enroll/prepare')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @RouteConfig({ rateLimit })
  prepareEnrollment(
    @Request() req: AuthenticatedRequest,
    @Body() body: PasswordDto,
  ) {
    return this.safely(() =>
      this.recovery.prepareEnrollment(req.user, body.currentPassword),
    );
  }

  @Post('enroll/activate')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @RouteConfig({ rateLimit })
  activateEnrollment(
    @Request() req: AuthenticatedRequest,
    @Body() body: ActivateRecoveryCodeDto,
  ) {
    return this.safely(() =>
      this.recovery.activateEnrollment(req.user, body.recoveryCode),
    );
  }

  @Post('open')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @RouteConfig({ rateLimit })
  open(@Request() req: AuthenticatedRequest, @Body() body: OpenRecoveryDto) {
    return this.safely(() =>
      this.recovery.open(
        req.user,
        body.userId,
        body.confirmEmail,
        body.newEmail,
        body.currentPassword,
      ),
    );
  }

  @Public()
  @Post('challenge')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @RouteConfig({ rateLimit })
  challenge(@Body() body: RecoveryProofDto) {
    return this.safely(() =>
      this.recovery.sendChallenge(body.caseId, body.recoveryCode),
    );
  }

  @Public()
  @Post('complete')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @RouteConfig({ rateLimit })
  complete(
    @Request()
    req: AuthenticatedRequest & {
      raw?: { socket?: { remoteAddress?: string } };
    },
    @Body() body: CompleteRecoveryDto,
  ) {
    return this.safely(() =>
      this.recovery.finish(
        body.caseId,
        body.recoveryCode,
        body.inboxCode,
        body.newPassword,
        this.emailChange.getRequestMetadata(req),
      ),
    );
  }

  private async safely<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.warn('An account recovery operation did not complete');
      throw new ServiceUnavailableException(
        'Account recovery is temporarily unavailable.',
      );
    }
  }
}
