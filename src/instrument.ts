/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return */
import type { Event } from '@sentry/nestjs';

const Sentry = require('@sentry/nestjs');
const { nodeProfilingIntegration } = require('@sentry/profiling-node');
const {
  hasProviderKeyInUrl,
  isTradeDateRangeUrl,
  redactSensitiveRequestData,
} = require('./telemetry/request-privacy');
const {
  isPrivateAuthRoute,
  dropPrivateAuthEvent,
} = require('./telemetry/private-auth-telemetry');

function filterTelemetry<T extends Event>(event: T): T | null {
  const permitted = dropPrivateAuthEvent(event);
  return permitted === null ? null : redactSensitiveRequestData(permitted);
}

function parseBoolean(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'y'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'n'].includes(normalized)) return false;
  return fallback;
}

function parseNumber(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Pick the Sentry environment: SENTRY_ENVIRONMENT, then NODE_ENV, then
 * 'development'. Without this the SDK reports every machine as 'production'.
 */
export function resolveSentryEnvironment(
  vars: NodeJS.ProcessEnv = process.env,
): string {
  for (const value of [vars.SENTRY_ENVIRONMENT, vars.NODE_ENV]) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return 'development';
}

const env = (process.env.NODE_ENV || '').toLowerCase();
const isProd = env === 'production' || env === 'prod';

const tracesSampleRate = parseNumber(
  process.env.SENTRY_TRACES_SAMPLE_RATE,
  isProd ? 0.1 : 1,
);
const profilesSampleRate = parseNumber(
  process.env.SENTRY_PROFILE_SAMPLE_RATE,
  isProd ? 0 : 0.5,
);
const sendDefaultPii = parseBoolean(process.env.SENTRY_PII, !isProd);

// Ensure to call this before requiring any other modules!
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: resolveSentryEnvironment(),
  integrations: [
    // Preserve other HTTP tracing without recording provider credentials or private history filters.
    Sentry.httpIntegration({
      ignoreOutgoingRequests: hasProviderKeyInUrl,
      ignoreIncomingRequests: isTradeDateRangeUrl,
      ignoreIncomingRequestBody: isPrivateAuthRoute,
    }),
    Sentry.consoleLoggingIntegration({ levels: ['log', 'warn', 'error'] }),
    nodeProfilingIntegration(),
  ],

  // Add Tracing by setting tracesSampleRate
  // We recommend adjusting this value in production
  tracesSampleRate,

  // Set sampling rate for profiling
  // This is relative to tracesSampleRate
  profilesSampleRate,
  sendDefaultPii,
  enableLogs: true,
  beforeSend: filterTelemetry,
  beforeSendTransaction: filterTelemetry,
});
