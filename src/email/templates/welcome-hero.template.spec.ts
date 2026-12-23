import { buildWelcomeTemplate } from './welcome.template';

describe('welcome hero', () => {
  const params = {
    fname: 'Alex',
    language: 'fr-CA',
    supportEmail: 'support@example.test',
    ctaUrl: 'https://example.test/open',
    mentionRecovery: true,
  };

  it('shows the hosted image after the intro with localized alt text', () => {
    const { html } = buildWelcomeTemplate({
      ...params,
      heroImageUrl: 'https://example.test/welcome-v2.gif?set=1&v=2',
    });
    expect(html).toContain(
      'src="https://example.test/welcome-v2.gif?set=1&amp;v=2"',
    );
    expect(html).toContain('alt="Vérifiez votre plan de trading');
    expect(html.indexOf('<h1')).toBeLessThan(html.indexOf('<img'));
    expect(html.indexOf('<img')).toBeLessThan(
      html.indexOf('href="https://example.test/open"'),
    );
  });

  it.each([
    undefined,
    '',
    'not a URL',
    'http://example.test/hero.gif',
    'https://user:pass@example.test/hero.gif',
    'data:image/gif;base64,example',
  ])(
    'keeps the welcome email usable without a public HTTPS image: %s',
    (heroImageUrl) => {
      const { html, replyTo } = buildWelcomeTemplate({
        ...params,
        heroImageUrl,
      });
      expect(html).not.toContain('<img');
      expect(html).toContain('href="https://example.test/open"');
      expect(html).toContain('Profil → Sécurité → Code de récupération');
      expect(replyTo).toBe(params.supportEmail);
    },
  );
});
