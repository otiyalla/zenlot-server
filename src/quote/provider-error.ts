import axios from 'axios';

const NETWORK_CODES = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ERR_NETWORK',
  'ETIMEDOUT',
]);

class ProviderError extends Error {
  constructor(operation: string, status?: number, networkCode?: string) {
    const detail = status !== undefined ? `HTTP ${status}` : networkCode;
    super(detail ? `${operation} (${detail})` : operation);
    this.name = 'ProviderError';
  }
}

export function isProviderError(error: unknown): error is Error {
  return error instanceof ProviderError;
}

function safeStatus(status: unknown): number | undefined {
  return typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
    ? status
    : undefined;
}

/**
 * Never attach the original error as a cause or copy its message, stack,
 * request, response, or config. Those can contain credentials and payloads.
 * Operation must be a static string, not provider or caller input.
 */
export function providerError(operation: string, error: unknown): Error {
  if (error instanceof ProviderError) return error;
  if (axios.isAxiosError(error)) {
    const code =
      typeof error.code === 'string' && NETWORK_CODES.has(error.code)
        ? error.code
        : undefined;
    return new ProviderError(
      operation,
      safeStatus(error.response?.status),
      code,
    );
  }
  return new ProviderError(operation);
}

/** Provider returned an application error inside a successful HTTP envelope. */
export function providerResponseError(operation: string, code: unknown): Error {
  const status = safeStatus(code);
  return new ProviderError(
    status === undefined ? operation : `${operation} (provider code ${status})`,
  );
}
