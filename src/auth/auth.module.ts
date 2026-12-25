import { CurrentEmailVerificationController } from './current-email-verification.controller';
import { CurrentEmailVerificationService } from './current-email-verification.service';
import { AccountRecoveryController } from './account-recovery.controller';
import { AccountRecoveryService } from './account-recovery.service';
import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { EmailChangeController } from './email-change.controller';
import { EmailChangeService } from './email-change.service';
import { JwtModule } from '@nestjs/jwt';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { defaultExpiresIn, resolveExpiration } from './auth.constants';
import { UserModule } from 'src/user/user.module';
import { APP_GUARD } from '@nestjs/core';
import { AuthGuard } from './auth.guard';
import { EmailModule } from '../email/email.module';
import { AnalyticsModule } from '../analytics/analytics.module';
import { AuditModule } from '../audit/audit.module';
import { SocketSessionModule } from './socket-session.module';
import {
  REFRESH_TOKEN_CLEANUP_QUEUE,
  RefreshTokenCleanupProcessor,
} from './refresh-token-cleanup.processor';

@Module({
  imports: [
    UserModule,
    ConfigModule,
    EmailModule,
    AnalyticsModule,
    AuditModule,
    SocketSessionModule,
    BullModule.registerQueue({ name: REFRESH_TOKEN_CLEANUP_QUEUE }),
    JwtModule.registerAsync({
      global: true,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('JWT_SECRET'),
        signOptions: {
          expiresIn: resolveExpiration(
            config.get<string>('JWT_EXPIRES'),
            defaultExpiresIn,
          ),
        },
      }),
    }),
  ],
  providers: [
    AuthService,
    EmailChangeService,
    CurrentEmailVerificationService,
    AccountRecoveryService,
    RefreshTokenCleanupProcessor,
    {
      provide: APP_GUARD,
      useClass: AuthGuard,
    },
  ],
  controllers: [
    AuthController,
    EmailChangeController,
    CurrentEmailVerificationController,
    AccountRecoveryController,
  ],
  exports: [AuthService],
})
export class AuthModule {}
