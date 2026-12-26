import { Controller, Get, Query } from '@nestjs/common';
import {
  ApiOperation,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { CalendarService } from './calendar.service';
import { EconomicEventsQueryDto } from './dto/economic-events-query.dto';
import { EconomicEventsResponse } from './economic-event.interface';

@ApiTags('Calendar')
@ApiSecurity('access-token')
@Controller('calendar')
export class CalendarController {
  constructor(private readonly calendarService: CalendarService) {}

  @Get('events')
  @ApiOperation({
    summary:
      'High-impact economic events in a time window, for the History calendar (SCRUM-13)',
  })
  @ApiResponse({ status: 200, description: 'Events ordered by time.' })
  @ApiResponse({ status: 400, description: 'Invalid or too long a window.' })
  events(
    @Query() query: EconomicEventsQueryDto,
  ): Promise<EconomicEventsResponse> {
    return this.calendarService.listEvents(query.from, query.to);
  }
}
