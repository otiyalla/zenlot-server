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
      'December 9, 2026 at 17:00 UTC',
      'support@example.test',
    ]) {
      expect(html).toContain(required);
    }
    expect(html).toContain('border-top:4px solid #1a73e8');
    expect(html).toContain('Didn’t make this change?');
    expect(html).not.toMatch(
      /<(?:a|img|script)\b|verification code|password reset token/i,
    );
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
    expect(html).toContain('<html lang="fr">');
    expect(html).toContain('9 décembre 2026 à 17:00 UTC');
  });

  it('localizes Spanish and escapes request metadata and support text', () => {
    const { subject, html } = buildEmailChangedNotice(
      {
        oldEmail: 'old@example.test',
        newEmail: 'new@example.test',
        requestIp: '<ip>',
        location: '<city>',
        changedAt: new Date('2026-12-09T00:05:00Z'),
      },
      'es-MX',
      'support+<tag>@example.test',
    );
    expect(subject).toBe('Cambió tu correo de inicio de sesión de Zenlot');
    expect(html).toContain('<html lang="es">');
    expect(html).toContain('9 de diciembre de 2026 a las 00:05 UTC');
    for (const literal of ['ip', 'city', 'tag']) {
      expect(html).toContain('&lt;' + literal + '&gt;');
      expect(html).not.toContain('<' + literal + '>');
    }
  });
});
