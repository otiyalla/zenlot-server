import {
  dropPrivateAuthEvent,
  isPrivateAuthRoute,
} from './private-auth-telemetry';

describe('private auth telemetry', () => {
  it.each([
    '/auth/email-change/request',
    '/auth/email-change/confirm',
    '/auth/email-verification/request',
    '/auth/email-verification/confirm',
    '/auth/account-recovery/open',
  ])('ignores %s at collection and at send time', (route) => {
    const url = `https://example.test${route}?source=mobile`;
    expect(isPrivateAuthRoute(url)).toBe(true);
    expect(
      dropPrivateAuthEvent({ request: { url, data: 'test-only' } }),
    ).toBeNull();
    expect(dropPrivateAuthEvent({ transaction: `POST ${route}` })).toBeNull();
  });

  it('keeps unrelated events', () => {
    const event = { request: { url: '/health' }, transaction: 'GET /health' };
    expect(dropPrivateAuthEvent(event)).toBe(event);
    expect(isPrivateAuthRoute('/auth/email-change-help')).toBe(false);
  });
});
