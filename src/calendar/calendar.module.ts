import { Module } from '@nestjs/common';
import { CalendarController } from './calendar.controller';
import { CalendarService } from './calendar.service';
import { ECONOMIC_CALENDAR_SOURCE } from './economic-calendar.source';
import { OfficialSchedulesSource } from './official-schedules.source';

@Module({
  controllers: [CalendarController],
  providers: [
    CalendarService,
    {
      provide: ECONOMIC_CALENDAR_SOURCE,
      useClass: OfficialSchedulesSource,
    },
  ],
})
export class CalendarModule {}
