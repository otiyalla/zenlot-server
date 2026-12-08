import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isUUID } from 'class-validator';

@Injectable()
export class AdminManagementGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const { user } = context
      .switchToHttp()
      .getRequest<{ user?: { id?: string } }>();
    // A stored admin role alone must never activate the new endpoints.
    // Operators explicitly allowlist trusted IDs after the role reset.
    const allowed = (
      this.config.get<string>('ADMIN_USER_MANAGEMENT_ADMIN_IDS') ?? ''
    )
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    if (
      !user?.id ||
      !allowed.every((id) => isUUID(id)) ||
      !allowed.includes(user.id)
    ) {
      throw new ForbiddenException(
        'Admin user management is not enabled for this account',
      );
    }
    return true;
  }
}
