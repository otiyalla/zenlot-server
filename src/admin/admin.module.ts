import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { PrismaModule } from '../prisma/prisma.module';
import { ConfigModule } from '@nestjs/config';
import { AdminManagementGuard } from './admin-management.guard';
import { AnalyticsModule } from '../analytics/analytics.module';
import { SocketSessionModule } from '../auth/socket-session.module';

@Module({
  imports: [
    PrismaModule,
    ConfigModule,
    AnalyticsModule,
    SocketSessionModule,
    BullModule.registerQueue({ name: 'deletion' }),
  ],
  controllers: [AdminController],
  providers: [AdminService, AdminManagementGuard],
})
export class AdminModule {}
