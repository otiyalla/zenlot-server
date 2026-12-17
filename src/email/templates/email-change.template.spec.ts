import {
  buildEmailChangeCode,
  buildEmailChangedNotice,
} from './email-change.template';

describe('email-change templates', () => {
  it('verification message shows the code and expiry without prior account metadata', () => {
    const msg = buildEmailChangeCode('01234567', 'en', 15);
    expect(msg.html).toContain('01234567');
    expect(msg.html).toContain('15 minutes');
    expect(msg.html).not.toContain('Previous email');
    expect(msg.html).not.toContain('IP address');
  });

  it('completion message lists both addresses, coarse metadata, UTC and support without a code', () => {
    const html = buildEmailChangedNotice(
      {
        oldEmail: 'old@example.test',
        newEmail: 'new@example.test',
        requestIp: '2001:db8::1',
        location: 'Ottawa, Canada',
        changedAt: new Date('2026-12-09T17:00:00.000Z'),
      },
      'en',
      'support@example.test',
    ).html;
    for (const required of [
      'old@example.test',
      'new@example.test',
      '2001:db8::1',
      'Ottawa, Canada',
      '2026-12-09T17:00:00.000Z',
      'support@example.test',
    ]) {
      expect(html).toContain(required);
    }
    expect(html).not.toMatch(/verification code|password reset token/i);
  });

  it('escapes dynamic fields and reports unavailable data without inventing it', () => {
    const html = buildEmailChangedNotice(
      {
        oldEmail: 'old+<tag>@example.test',
        newEmail: 'new@example.test',
        changedAt: new Date('2026-12-09T17:00:00.000Z'),
      },
      'fr-CA',
      'support@example.test',
    ).html;
    expect(html).not.toContain('<tag>');
    expect(html).toContain('old+&lt;tag&gt;@example.test');
    expect(html.match(/Indisponible/g)).toHaveLength(2);
  });
});
