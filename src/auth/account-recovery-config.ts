import type { ConfigService } from '@nestjs/config';

// Enrollment and welcome guidance share the same environment readiness check.
export function accountRecoveryKeyIsValid(
  key: string | undefined,
): key is string {
  return !!key && /^[a-f0-9]{64}$/i.test(key);
}

export function isAccountRecoveryAvailable(config: ConfigService): boolean {
  return (
    config.get<string>('ACCOUNT_RECOVERY_ENABLED') === 'true' &&
    accountRecoveryKeyIsValid(config.get<string>('ACCOUNT_RECOVERY_SECRET'))
  );
}
