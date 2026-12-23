import type { ErrorEvent, init } from '@sentry/nestjs';
import {
  hasProviderKeyInUrl,
  isTradeDateRangeUrl,
  isSensitiveAuthRequestUrl,
  redactSensitiveRequestData,
} from './request-privacy';

type SentryOptions = NonNullable<Parameters<typeof init>[0]>;
type TransactionEvent = Parameters<
  NonNullable<SentryOptions['beforeSendTransaction']>
>[0];

describe('Sentry outbound provider URL filter', () => {
  it.each(['apikey', 'api_key', 'API-Key', 'api%5Fkey'])(
    'suppresses telemetry for the %s credential parameter',
    (key) => {
      expect(
        hasProviderKeyInUrl(
          `https://example.invalid/quote?symbol=EURUSD&${key}=fake-key`,
        ),
      ).toBe(true);
    },
  );

  it('does not suppress unrelated query parameters or paths', () => {
    expect(hasProviderKeyInUrl('https://example.invalid/apikey')).toBe(false);
    expect(
      hasProviderKeyInUrl(
        'https://example.invalid/quote?symbol=EURUSD&apikeyHint=foo',
      ),
    ).toBe(false);
  });
});

describe('Sentry trade-history request privacy', () => {
  it.each(['/trade/range', '/trade/symbol/range', '/trade/symbol/range/'])(
    'preserves error context but strips filters from %s',
    (route) => {
      const url = `https://api.example.invalid${route}`;
      const query = 'userId=fake-user-id&symbol=EURUSD';
      expect(isTradeDateRangeUrl(route)).toBe(true);
      expect(
        redactSensitiveRequestData({
          message: 'Trade history failed',
          request: { url: `${url}?${query}`, query_string: query },
        }),
      ).toEqual({
        message: 'Trade history failed',
        request: { url },
      });
    },
  );

  it('strips trade filters from event and envelope trace names without losing trace IDs', () => {
    const route = '/trade/range';
    const transaction = `GET ${route}?userId=fake-private-id`;
    const dynamicSamplingContext = {
      trace_id: 'test-trace',
      public_key: 'test-public-key',
      transaction,
    };
    const event: ErrorEvent = {
      type: undefined,
      transaction,
      request: {
        url: `https://api.example.invalid${route}?userId=fake-private-id`,
      },
      sdkProcessingMetadata: { dynamicSamplingContext },
    };

    const redacted = redactSensitiveRequestData(event);
    expect(redacted.transaction).toBe(`GET ${route}`);
    expect(redacted.sdkProcessingMetadata?.dynamicSamplingContext).toEqual({
      trace_id: 'test-trace',
      public_key: 'test-public-key',
      transaction: `GET ${route}`,
    });
    expect(
      event.sdkProcessingMetadata?.dynamicSamplingContext?.transaction,
    ).toBe(transaction);
  });

  it('leaves other transaction request context unchanged', () => {
    const event = {
      request: { url: 'https://api.example.invalid/health?check=true' },
    };
    expect(redactSensitiveRequestData(event)).toBe(event);
    expect(isTradeDateRangeUrl('/trade/range-preview')).toBe(false);
  });
});

describe('Sentry custom auth header privacy', () => {
  it.each(['accesstoken', 'AccessToken', 'ACCESSTOKEN', 'aCcEsStOkEn'])(
    'removes %s while retaining route and ordinary headers on error events',
    (header) => {
      const url =
        'https://api.example.invalid/trade/range?userId=fake-private-id';
      const original: ErrorEvent = {
        type: undefined,
        message: 'Trade history failed',
        request: {
          url,
          query_string: 'userId=fake-private-id',
          headers: { [header]: 'fake-token', accept: 'application/json' },
        },
      };
      const redacted: ErrorEvent = redactSensitiveRequestData(original);
      expect(redacted).toEqual({
        type: undefined,
        message: 'Trade history failed',
        request: {
          url: 'https://api.example.invalid/trade/range',
          headers: { accept: 'application/json' },
        },
      });
      expect(original.request?.headers?.[header]).toBe('fake-token');
      expect(original.request?.url).toBe(url);
    },
  );

  it('also protects transaction events without removing unrelated queries or lookalike headers', () => {
    const url = 'https://api.example.invalid/health?check=true';
    const original: TransactionEvent = {
      type: 'transaction',
      transaction: 'GET /health',
      request: {
        url,
        query_string: 'check=true',
        headers: { AccessTOKEN: 'fake-token', accessTokenHint: 'safe' },
      },
    };
    const redacted: TransactionEvent = redactSensitiveRequestData(original);
    expect(redacted).toEqual({
      type: 'transaction',
      transaction: 'GET /health',
      request: {
        url,
        query_string: 'check=true',
        headers: { accessTokenHint: 'safe' },
      },
    });
  });
});

describe('Sentry credential-bearing auth body privacy', () => {
  it.each([
    '/auth/email-change/request',
    '/auth/email-change/confirm',
    '/auth/email-verification/request',
    '/auth/email-verification/confirm',
    '/auth/account-recovery/request',
    '/auth/account-recovery/confirm',
    '/auth/%65mail-change/confirm/',
  ])('blocks capture and drops injected request data on %s', (route) => {
    const url = `https://api.example.invalid${route}`;
    const original: ErrorEvent = {
      type: undefined,
      message: 'Auth request failed',
      request: {
        url,
        method: 'POST',
        headers: { AccessToken: 'fake-access-token' },
        data: {
          password: 'fake-password',
          code: 'fake-code',
          email: 'test@example.invalid',
        },
      },
    };
    expect(isSensitiveAuthRequestUrl(route)).toBe(true);
    expect(redactSensitiveRequestData(original)).toEqual({
      type: undefined,
      message: 'Auth request failed',
      request: { url, method: 'POST', headers: {} },
    });
    expect(original.request?.data).toHaveProperty('password', 'fake-password');
  });

  it.each([
    '/auth/account-recovery-guide',
    '/auth/email-verification-hint',
    '/logs',
  ])('preserves unrelated request bodies on %s', (route) => {
    const event: TransactionEvent = {
      type: 'transaction',
      request: {
        url: `https://api.example.invalid${route}`,
        data: { check: 'safe' },
      },
    };
    expect(isSensitiveAuthRequestUrl(route)).toBe(false);
    expect(redactSensitiveRequestData(event)).toBe(event);
  });
});
