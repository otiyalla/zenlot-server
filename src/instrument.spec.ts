import type { Event } from '@sentry/nestjs';
import * as Sentry from '@sentry/nestjs';

jest.mock('@sentry/nestjs', () => ({
  init: jest.fn(),
  httpIntegration: jest.fn(),
  consoleLoggingIntegration: jest.fn(),
}));
jest.mock('@sentry/profiling-node', () => ({
  nodeProfilingIntegration: jest.fn(),
}));

import './instrument';

describe('Sentry privacy configuration', () => {
  const options = jest.mocked(Sentry.init).mock.calls[0][0] as {
    beforeSend: (event: Event) => Event | null;
    beforeSendTransaction: (event: Event) => Event | null;
  };
  const http = jest.mocked(Sentry.httpIntegration).mock.calls[0][0] as {
    ignoreOutgoingRequests: (url: string) => boolean;
    ignoreIncomingRequests: (url: string) => boolean;
    ignoreIncomingRequestBody: (url: string) => boolean;
  };

  it('keeps both the provider and private request filters at collection', () => {
    expect(
      http.ignoreOutgoingRequests('https://example.test/?apikey=synthetic'),
    ).toBe(true);
    expect(http.ignoreIncomingRequests('/trade/range?from=synthetic')).toBe(
      true,
    );
    expect(http.ignoreIncomingRequestBody('/auth/email-change/confirm')).toBe(
      true,
    );
    expect(http.ignoreIncomingRequests('/health')).toBe(false);
  });

  it.each(['beforeSend', 'beforeSendTransaction'] as const)(
    '%s drops private auth events but redacts rather than dropping trade telemetry',
    (hook) => {
      expect(
        options[hook]({ transaction: 'POST /auth/email-change/confirm' }),
      ).toBeNull();
      expect(
        options[hook]({
          request: { url: '/auth/account-recovery/open', data: 'synthetic' },
        }),
      ).toBeNull();
      expect(
        options[hook]({
          transaction: 'GET /trade/range?from=synthetic',
          request: {
            url: '/trade/range?from=synthetic',
            query_string: 'from=synthetic',
            headers: { AccessToken: 'synthetic', Accept: 'application/json' },
          },
        }),
      ).toEqual({
        transaction: 'GET /trade/range',
        request: {
          url: '/trade/range',
          headers: { Accept: 'application/json' },
        },
      });
      expect(options[hook]({ transaction: 'GET /health' })).toEqual({
        transaction: 'GET /health',
      });
    },
  );
});
