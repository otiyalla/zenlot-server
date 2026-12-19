import { buildCurrentEmailVerificationCode } from './current-email-verification.template';

describe('current email verification email', () => {
  it.each([
    ['en-CA', 'en', 'Verify your current Zenlot email', 'VERIFICATION CODE'],
    [
      'FR-ca',
      'fr',
      'Vérifiez votre adresse e-mail Zenlot actuelle',
      'CODE DE VÉRIFICATION',
    ],
    [
      'es_MX',
      'es',
      'Verifica tu correo electrónico actual de Zenlot',
      'CÓDIGO DE VERIFICACIÓN',
    ],
    ['de', 'en', 'Verify your current Zenlot email', 'VERIFICATION CODE'],
  ])(
    'renders the option 1 layout for %s',
    (language, locale, subject, label) => {
      const result = buildCurrentEmailVerificationCode('047291', language, 12);
      expect(result.subject).toBe(subject);
      expect(result.html).toContain('<html lang="' + locale + '">');
      expect(result.html).toContain(label);
      expect(result.html).toContain('border-top:4px solid #1a73e8');
      expect(result.html).toContain(
        locale === 'es'
          ? '<strong>12 minutos</strong>'
          : '<strong>12 minutes</strong>',
      );
      expect(result.html.match(/047291/g)).toHaveLength(1);
      expect(result.html).not.toContain('123456');
      expect(result.html).not.toMatch(/<(?:a|img|script)\b/i);
    },
  );

  it('escapes the code before rendering it as HTML', () => {
    const result = buildCurrentEmailVerificationCode('<b>&', 'en', 1);
    expect(result.html).toContain('&lt;b&gt;&amp;');
    expect(result.html).not.toContain('<b>&');
    expect(result.html).toContain('<strong>1 minute</strong>');
  });
});
