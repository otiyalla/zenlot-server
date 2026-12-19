import {
  Body,
  Controller,
  Header,
  HttpCode,
  HttpException,
  Logger,
  Post,
  Request,
  ServiceUnavailableException,
} from '@nestjs/common';
import { RouteConfig } from '@nestjs/platform-fastify';
import { Transform } from 'class-transformer';
import { IsString, Matches, MaxLength, MinLength } from 'class-validator';
import type { AuthenticatedRequest } from '../user/interfaces/authenticated-request.interface';
import { CurrentEmailVerificationService } from './current-email-verification.service';

class RequestVerificationDto {
  @IsString()
  @MinLength(1)
  @MaxLength(256)
  @Transform(({ obj }: { obj: { password?: unknown } }) => obj.password)
  password: string;
}

class ConfirmVerificationDto {
  @IsString()
  @Matches(/^\d{6}$/)
  @Transform(({ obj }: { obj: { code?: unknown } }) => obj.code)
  code: string;
}

const rateLimit = { max: 12, timeWindow: '15 minutes' };

@Controller('auth/email-verification')
export class CurrentEmailVerificationController {
  private readonly logger = new Logger(CurrentEmailVerificationController.name);

  constructor(private readonly verification: CurrentEmailVerificationService) {}

  @Post('request')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @RouteConfig({ rateLimit })
  request(
    @Request() req: AuthenticatedRequest,
    @Body() body: RequestVerificationDto,
  ) {
    return this.safely(() =>
      this.verification.request(req.user, body.password),
    );
  }

  @Post('confirm')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @RouteConfig({ rateLimit })
  confirm(
    @Request() req: AuthenticatedRequest,
    @Body() body: ConfirmVerificationDto,
  ) {
    return this.safely(() => this.verification.confirm(req.user, body.code));
  }

  private async safely<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.warn(
        'A current email verification operation did not complete',
      );
      throw new ServiceUnavailableException(
        'Email verification is temporarily unavailable.',
      );
    }
  }
}
