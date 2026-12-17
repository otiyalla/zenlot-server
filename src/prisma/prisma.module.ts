import { Module, Global } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { BACKGROUND_PRISMA, createBackgroundPrisma } from './background-prisma';

@Global()
@Module({
  providers: [
    PrismaService,
    {
      provide: BACKGROUND_PRISMA,
      useFactory: createBackgroundPrisma,
      inject: [PrismaService],
    },
  ],
  exports: [PrismaService, BACKGROUND_PRISMA],
})
export class PrismaModule {}
