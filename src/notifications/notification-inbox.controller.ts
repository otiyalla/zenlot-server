import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Request,
} from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest } from '../user/interfaces/authenticated-request.interface';
import {
  NotificationInboxBulkDto,
  NotificationInboxQueryDto,
} from './dto/notification-inbox.dto';
import { NotificationInboxService } from './notification-inbox.service';

@ApiTags('Notifications')
@ApiSecurity('access-token')
@Controller('notifications/inbox')
export class NotificationInboxController {
  constructor(private readonly inbox: NotificationInboxService) {}

  @Get()
  @ApiOperation({
    summary: 'List the authenticated user’s notifications newest first',
  })
  list(
    @Request() req: AuthenticatedRequest,
    @Query() query: NotificationInboxQueryDto,
  ) {
    return this.inbox.list(req.user.id, query.limit, query.before);
  }

  @Get('unread-count')
  @ApiOperation({ summary: 'Get the authoritative unread count and version' })
  unreadCount(@Request() req: AuthenticatedRequest) {
    return this.inbox.unreadCount(req.user.id);
  }

  @Post('read-all')
  @ApiOperation({
    summary: 'Mark notifications observed at the given snapshot as read',
  })
  markAllRead(
    @Request() req: AuthenticatedRequest,
    @Body() body: NotificationInboxBulkDto,
  ) {
    return this.inbox.markAllRead(req.user.id, body.throughVersion);
  }

  @Post('clear-all')
  @ApiOperation({
    summary: 'Clear notifications observed at the given snapshot',
  })
  clearAll(
    @Request() req: AuthenticatedRequest,
    @Body() body: NotificationInboxBulkDto,
  ) {
    return this.inbox.clearAll(req.user.id, body.throughVersion);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Get an inbox item, including full message, if owned by this user',
  })
  get(
    @Request() req: AuthenticatedRequest,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.inbox.get(req.user.id, id);
  }

  @Put(':id/read')
  @ApiOperation({
    summary: 'Mark an owned inbox item read and return its detail',
  })
  markRead(
    @Request() req: AuthenticatedRequest,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.inbox.markRead(req.user.id, id);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete an owned inbox item' })
  delete(
    @Request() req: AuthenticatedRequest,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.inbox.deleteOne(req.user.id, id);
  }
}
