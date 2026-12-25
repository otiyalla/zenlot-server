import { ApiProperty } from '@nestjs/swagger';
import { IsISO8601 } from 'class-validator';

export class EconomicEventsQueryDto {
  @IsISO8601({ strict: true })
  @ApiProperty({
    description:
      'Start of the window (inclusive), as an ISO 8601 instant, e.g. the first local midnight of the month in the user timezone.',
    example: '2026-12-01T05:00:00.000Z',
  })
  from!: string;

  @IsISO8601({ strict: true })
  @ApiProperty({
    description: 'End of the window (exclusive), as an ISO 8601 instant.',
    example: '2027-01-01T05:00:00.000Z',
  })
  to!: string;
}
