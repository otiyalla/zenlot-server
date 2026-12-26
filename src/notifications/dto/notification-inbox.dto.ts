import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';

const DECIMAL_VERSION = /^(0|[1-9]\d{0,18})$/;

export class NotificationInboxQueryDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 30 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({
    description: 'Opaque decimal-string nextCursor from previous page',
  })
  @IsOptional()
  @Transform(
    ({ obj, key }: { obj: Record<string, unknown>; key: string }) => obj[key],
  )
  @IsString()
  @Matches(DECIMAL_VERSION)
  before?: string;
}

export class NotificationInboxBulkDto {
  @ApiProperty({
    description:
      'Version of the latest server snapshot observed when starting the action; decimal string, not a JS number',
  })
  @Transform(
    ({ obj, key }: { obj: Record<string, unknown>; key: string }) => obj[key],
  )
  @IsString()
  @Matches(DECIMAL_VERSION)
  throughVersion!: string;
}
