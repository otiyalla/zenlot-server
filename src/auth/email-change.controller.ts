import {
  Body,
  Controller,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  Post,
  Request,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiSecurity, ApiTags } from '@nestjs/swagger';
import { RouteConfig } from '@nestjs/platform-fastify';
import {
  IsEmail,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { AuthenticatedRequest } from '../user/interfaces/authenticated-request.interface';
import { EmailChangeService } from './email-change.service';

export class RequestEmailChangeDto {
  @IsEmail()
  @MaxLength(256)
  newEmail: string;

  @IsString()
  @MinLength(1)
  @MaxLength(256)
  currentPassword: string;
}

export class ConfirmEmailChangeDto {
  @IsEmail()
  @MaxLength(256)
  newEmail: string;

  @IsString()
  @Matches(/^\d{8}$/)
  code: string;
}

@ApiTags('Auth')
@ApiSecurity('access-token')
@Controller('auth/email-change')
export class EmailChangeController {
  private readonly logger = new Logger(EmailChangeController.name);

  constructor(private readonly emailChange: EmailChangeService) {}

  @Post('request')
  @HttpCode(HttpStatus.OK)
  @RouteConfig({ rateLimit: { max: 10, timeWindow: '15 minutes' } })
  request(
    @Body() body: RequestEmailChangeDto,
    @Request()
    req: AuthenticatedRequest & {
      raw?: { socket?: { remoteAddress?: string } };
    },
  ) {
    return this.withSafeErrors('request', () =>
      this.emailChange.request(
        req.user,
        body.newEmail,
        body.currentPassword,
        this.emailChange.getRequestMetadata(req),
      ),
    );
  }

  @Post('confirm')
  @HttpCode(HttpStatus.OK)
  @RouteConfig({ rateLimit: { max: 15, timeWindow: '15 minutes' } })
  confirm(
    @Body() body: ConfirmEmailChangeDto,
    @Request() req: AuthenticatedRequest,
  ) {
    return this.withSafeErrors('confirm', () =>
      this.emailChange.confirm(req.user, body.newEmail, body.code),
    );
  }

  private async withSafeErrors<T>(
    stage: 'request' | 'confirm',
    work: () => Promise<T>,
  ) {
    try {
      return await work();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      // Do not forward raw Prisma/transport errors (which may embed identifiers
      // or proof metadata) to request logs, responses or the global Sentry filter.
      this.logger.warn(`Email change ${stage} failed unexpectedly`);
      throw new ServiceUnavailableException(
        'Email verification is temporarily unavailable.',
      );
    }
  }
}
