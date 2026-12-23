import {
  JsonWebTokenError,
  NotBeforeError,
  TokenExpiredError,
} from '@nestjs/jwt';

export type SocketAuthRejection =
  | 'missing_token'
  | 'invalid_identity'
  | 'stale_credentials'
  | 'closed_during_setup';

/** A refusal raised by a gateway itself. The message must be a static string. */
export class SocketAuthError extends Error {
  constructor(
    readonly rejection: SocketAuthRejection,
    message: string,
  ) {
    super(message);
    this.name = 'SocketAuthError';
  }
}

const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
]);
const PRISMA_CODE = /^P\d{4}$/;

function safeErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  // Prisma initialization errors use `errorCode`; everything else uses `code`.
  const { code, errorCode } = error as { code?: unknown; errorCode?: unknown };
  return [code, errorCode].find(
    (value): value is string =>
      typeof value === 'string' &&
      (PRISMA_CODE.test(value) || NETWORK_CODES.has(value)),
  );
}

/**
 * Describes a socket auth/setup failure for the log using only allowlisted
 * categories and codes. Never add `error.message`: database and adapter errors
 * can carry query arguments, user identifiers or connection details.
 */
export function describeSocketAuthFailure(error: unknown): string {
  if (error instanceof SocketAuthError) return error.rejection;
  if (error instanceof TokenExpiredError) return 'token_expired';
  if (error instanceof NotBeforeError) return 'token_not_active';
  if (error instanceof JsonWebTokenError) return 'token_invalid';

  const code = safeErrorCode(error);
  return code ? `unexpected_error (${code})` : 'unexpected_error';
}
