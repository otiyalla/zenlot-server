import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isUUID } from 'class-validator';
import { UserRole } from '../auth/roles.constants';

type AdminCandidate = { id?: string; role?: string };

export function assertAdminManagementAccess(
  config: ConfigService,
  user?: AdminCandidate,
): void {
  if (user?.role !== UserRole.ADMIN) {
    throw new ForbiddenException('Admin access required');
  }

  // A stored role alone is not trusted: older API versions accepted
  // client-assigned roles. Invalid allowlist configuration fails closed.
  const allowed = (config.get<string>('ADMIN_USER_MANAGEMENT_ADMIN_IDS') ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (
    !user.id ||
    !allowed.every((id) => isUUID(id)) ||
    !allowed.includes(user.id)
  ) {
    throw new ForbiddenException(
      'Admin user management is not enabled for this account',
    );
  }
}

@Injectable()
export class AdminManagementGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const { user } = context
      .switchToHttp()
      .getRequest<{ user?: AdminCandidate }>();
    assertAdminManagementAccess(this.config, user);
    return true;
  }
}
