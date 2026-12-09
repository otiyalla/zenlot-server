import {
  hasProviderKeyInUrl,
  isTradeDateRangeUrl,
  redactTradeDateRangeQuery,
} from './request-privacy';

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
        redactTradeDateRangeQuery({
          message: 'Trade history failed',
          request: { url: `${url}?${query}`, query_string: query },
        }),
      ).toEqual({
        message: 'Trade history failed',
        request: { url },
      });
    },
  );

  it('leaves other transaction request context unchanged', () => {
    const event = {
      request: { url: 'https://api.example.invalid/health?check=true' },
    };
    expect(redactTradeDateRangeQuery(event)).toBe(event);
    expect(isTradeDateRangeUrl('/trade/range-preview')).toBe(false);
  });
});
