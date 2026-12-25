import { Module } from '@nestjs/common';
import { CalendarController } from './calendar.controller';
import { CalendarService } from './calendar.service';
import {
  ECONOMIC_CALENDAR_SOURCE,
  EmptyEconomicCalendarSource,
} from './economic-calendar.source';

@Module({
  controllers: [CalendarController],
  providers: [
    CalendarService,
    // Swap for the official-schedules source once its loader exists.
    {
      provide: ECONOMIC_CALENDAR_SOURCE,
      useClass: EmptyEconomicCalendarSource,
    },
  ],
})
export class CalendarModule {}
