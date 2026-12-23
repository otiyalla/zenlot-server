/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument */
import { ConfigService } from '@nestjs/config';
import { EmailService } from './email.service';
import type { EmailMessage } from './interfaces/email-transport.interface';

describe('EmailService', () => {
  let service: EmailService;
  let configService: ConfigService;
  let getConfig: jest.Mock<string | undefined, [string]>;
  let transport: { send: jest.Mock };

  beforeEach(() => {
    const configValues = {
      EMAIL_FROM: 'noreply@zenlot.app',
      SUPPORT_EMAIL: 'support@zenlot.app',
      FEEDBACK_EMAIL_RECIPIENT: 'feedback@zenlot.app',
    };

    getConfig = jest.fn((key: string) => {
      if (key in configValues) {
        return configValues[key as keyof typeof configValues];
      }
      return undefined;
    });
    configService = { get: getConfig } as unknown as ConfigService;

    transport = {
      send: jest.fn().mockResolvedValue(undefined),
    };

    service = new EmailService(configService, transport);
  });

  it('routes replies by message purpose without changing the sender', async () => {
    const config = {
      EMAIL_FROM: 'info@zenlot.net',
      FEEDBACK_EMAIL_RECIPIENT: 'info@zenlot.net',
      SUPPORT_EMAIL: 'support@zenlot.net',
      NO_REPLY_EMAIL: 'noreply@zenlot.net',
    };
    getConfig.mockImplementation((key) => config[key as keyof typeof config]);
    const to = 'trader@example.test';
    const detail = {
      oldEmail: 'before@example.test',
      newEmail: to,
      changedAt: new Date('2026-12-19T04:00:00Z'),
    };
    expect(await service.sendWelcomeEmail(to, 'Test', 'Trader', 'en')).toBe(
      true,
    );
    expect(
      await service.sendAccountDeletionNotice(
        to,
        'Test Trader',
        'en',
        30,
        'UTC',
      ),
    ).toBe(true);
    expect(
      await service.sendAccountDeletionCancelledNotice(
        to,
        'Test Trader',
        'en',
        'UTC',
      ),
    ).toBe(true);
    expect(await service.sendEmailChangedNotice(to, detail, 'en')).toBe(true);
    expect(
      await service.sendPasswordResetLinkEmail(
        to,
        'test-token',
        'Test',
        'en',
        30,
      ),
    ).toBe(true);
    expect(
      await service.sendCurrentEmailVerificationCode(to, '012345', 'fr', 10),
    ).toBe(true);
    expect(await service.sendEmailChangeCode(to, '01234567', 'es', 29)).toBe(
      true,
    );
    expect(await service.sendVerificationEmail(to, '012345', 'Test')).toBe(
      true,
    );
    expect(
      await service.sendFeedbackEmail(
        to,
        'Feedback',
        'Example feedback',
        'feature',
      ),
    ).toBe(true);

    const messages = transport.send.mock.calls.map(
      ([message]) => message as EmailMessage,
    );
    expect(messages.map((message) => message.from)).toEqual(
      Array(9).fill(config.EMAIL_FROM),
    );
    expect(messages.map((message) => message.to)).toEqual([
      ...Array(8).fill(to),
      config.FEEDBACK_EMAIL_RECIPIENT,
    ]);
    expect(messages.map((message) => message.replyTo)).toEqual([
      ...Array(4).fill(config.SUPPORT_EMAIL),
      ...Array(4).fill(config.NO_REPLY_EMAIL),
      to,
    ]);
    expect(messages[1].attachments).toHaveLength(1);
    expect(messages[1].attachments?.[0].contentType).toContain('text/calendar');
    expect(messages[2].attachments).toBeUndefined();
    expect(messages[4].html).toContain(config.SUPPORT_EMAIL);
    expect(messages[5].html).toContain('Contactez l’assistance Zenlot');
    expect(messages[5].html).toContain(config.SUPPORT_EMAIL);
    expect(messages[6].html).toContain('Contacta con el soporte de Zenlot');
    expect(messages[6].html).toContain(config.SUPPORT_EMAIL);
  });

  it('preserves default reply behavior when NO_REPLY_EMAIL is not configured', async () => {
    const result = await service.sendCurrentEmailVerificationCode(
      'trader@example.test',
      '012345',
      'en',
      10,
    );
    expect(result).toBe(true);
    expect(transport.send.mock.calls[0][0].replyTo).toBeUndefined();
  });

  it.each([
    ['en-CA', 'Verify Your Zenlot Email Address', 'Verify My Email'],
    [
      'fr-CA',
      'Vérifiez votre adresse e-mail Zenlot',
      'Vérifier mon adresse e-mail',
    ],
    [
      'es-MX',
      'Verifica tu correo electrónico de Zenlot',
      'Verificar mi correo electrónico',
    ],
    ['de-DE', 'Verify Your Zenlot Email Address', 'Verify My Email'],
  ])(
    'localizes the legacy verification subject and body for %s',
    async (language, subject, button) => {
      const ok = await service.sendVerificationEmail(
        'trader@example.test',
        '<tag>&',
        'Alex',
        language,
      );
      expect(ok).toBe(true);
      const message = transport.send.mock.calls[0][0] as EmailMessage;
      expect(message.subject).toBe(subject);
      expect(message.html).toContain(button);
      expect(message.html).toContain('&lt;tag&gt;&amp;');
      expect(message.html).toContain('code=%3Ctag%3E%26');
      expect(message.html).not.toContain('<tag>');
    },
  );

  it('uses the verified hosted welcome hero by default', async () => {
    expect(
      await service.sendWelcomeEmail(
        'trader@example.test',
        'Alex',
        'Trader',
        'en',
      ),
    ).toBe(true);
    const message = transport.send.mock.calls[0][0] as EmailMessage;
    expect(message.html).toContain(
      'src="https://pub-61217234bef24505baffb476955a8686.r2.dev/zenlot_welcome_hero_v2.gif"',
    );
  });

  it.each([
    ['en', 'Profile → Security → Recovery code'],
    ['fr-CA', 'Profil → Sécurité → Code de récupération'],
    ['es-MX', 'Perfil → Seguridad → Código de recuperación'],
  ])(
    'adds just a localized recovery setup tip to the welcome message (%s)',
    async (language, tip) => {
      getConfig.mockImplementation(
        (key: string) =>
          ({
            EMAIL_FROM: 'noreply@example.test',
            ACCOUNT_RECOVERY_ENABLED: 'true',
            ACCOUNT_RECOVERY_SECRET: 'a'.repeat(64),
          })[key],
      );

      const success = await service.sendWelcomeEmail(
        'user@example.test',
        'Test',
        'User',
        language,
      );

      expect(success).toBe(true);
      expect(transport.send).toHaveBeenCalledTimes(1);
      const { html } = transport.send.mock.calls[0][0] as { html: string };
      expect(html.split(tip)).toHaveLength(2);
      expect(html).not.toContain('a'.repeat(64));
    },
  );

  it.each([
    ['false', 'a'.repeat(64)],
    ['true', 'invalid-key'],
    ['true', undefined],
  ])(
    'omits recovery guidance when the signup deployment is not ready (%s)',
    async (enabled, secret) => {
      getConfig.mockImplementation(
        (key: string) =>
          ({
            EMAIL_FROM: 'noreply@example.test',
            ACCOUNT_RECOVERY_ENABLED: enabled,
            ACCOUNT_RECOVERY_SECRET: secret,
          })[key],
      );
      const success = await service.sendWelcomeEmail(
        'user@example.test',
        'Test',
        'User',
        'en',
      );
      expect(success).toBe(true);
      expect(transport.send.mock.calls[0][0].html).not.toContain(
        'Profile → Security → Recovery code',
      );
    },
  );

  it('sendWelcomeEmail sends English content for en language', async () => {
    const result = await service.sendWelcomeEmail(
      'user@example.com',
      'John',
      'Doe',
      'en',
    );

    expect(result).toBe(true);
    expect(transport.send).toHaveBeenCalledTimes(1);

    const message = transport.send.mock.calls[0][0];
    expect(message.subject).toBe(
      "Welcome to Zenlot, John — let's build your trading discipline",
    );
    expect(message.html).toContain('Welcome to Zenlot, John</h1>');
    expect(message.html).toContain('Start with your trading plan');
    expect(message.html).toContain('Open Zenlot');
    // CTA is the zenlot.net/open universal link (the app's auth gate → Home).
    expect(message.html).toContain('href="https://zenlot.net/open"');
  });

  it('sendWelcomeEmail sends French content for fr language', async () => {
    const result = await service.sendWelcomeEmail(
      'user@example.com',
      'Jean',
      'Dupont',
      'fr',
    );

    expect(result).toBe(true);
    expect(transport.send).toHaveBeenCalledTimes(1);

    const message = transport.send.mock.calls[0][0];
    expect(message.subject).toBe(
      'Bienvenue sur Zenlot, Jean — bâtissons votre discipline de trading',
    );
    expect(message.html).toContain('Bienvenue sur Zenlot, Jean!');
    // French copy now uses proper accents + the CTA button.
    expect(message.html).toContain('Ouvrir Zenlot');
    expect(message.html).toContain('gestion du risque');
  });

  it('sendWelcomeEmail sends gender-neutral Spanish content for es language', async () => {
    const result = await service.sendWelcomeEmail(
      'user@example.com',
      'Ana',
      'Garcia',
      'es',
    );

    expect(result).toBe(true);
    expect(transport.send).toHaveBeenCalledTimes(1);

    const message = transport.send.mock.calls[0][0];
    expect(message.subject).toBe(
      'Te damos la bienvenida a Zenlot, Ana \u2014 construyamos tu disciplina de trading',
    );
    expect(message.html).toContain('Te damos la bienvenida a Zenlot');
    // "Bienvenido" is masculine and misgenders most recipients; the greeting
    // must stay neutral.
    expect(message.subject).not.toContain('Bienvenido');
    expect(message.html).not.toContain('Bienvenido');
  });

  it.each([
    ['en', 'on Instagram', 'We never DM you for money.'],
    ['fr', 'sur Instagram', 'd’argent en message privé'],
    ['es', 'en Instagram', 'Nunca te pediremos dinero'],
  ])(
    'sendWelcomeEmail links to Instagram with the safety line (%s)',
    async (language, invite, safety) => {
      await service.sendWelcomeEmail('user@example.com', 'A', 'B', language);

      const { html } = transport.send.mock.calls[0][0];
      expect(html).toContain('href="https://www.instagram.com/zenlot_app/"');
      expect(html).toContain(invite);
      expect(html).toContain(safety);
    },
  );

  const otherEmails: [string, (name: string) => Promise<boolean>][] = [
    [
      'password reset',
      (name) =>
        service.sendPasswordResetLinkEmail(
          'user@example.com',
          'token',
          name,
          'en',
          30,
        ),
    ],
    [
      'deletion notice',
      (name) =>
        service.sendAccountDeletionNotice(
          'user@example.com',
          name,
          'en',
          30,
          'UTC',
        ),
    ],
    [
      'deletion cancelled',
      (name) =>
        service.sendAccountDeletionCancelledNotice(
          'user@example.com',
          name,
          'en',
          'UTC',
        ),
    ],
  ];

  it.each(otherEmails)(
    'keeps the Instagram link out of %s emails',
    async (_, send) => {
      await send('Ana');

      expect(JSON.stringify(transport.send.mock.calls[0][0])).not.toContain(
        'instagram',
      );
    },
  );

  const hostileName = '<a href="https://evil.example">Verify now</a>';

  it.each([
    ...otherEmails,
    [
      'welcome',
      (name: string) =>
        service.sendWelcomeEmail('user@example.com', name, 'B', 'en'),
    ],
    [
      'verification',
      (name: string) =>
        service.sendVerificationEmail('user@example.com', '123', name),
    ],
  ] as typeof otherEmails)(
    'does not let a name add a link to %s emails',
    async (_, send) => {
      await send(hostileName);

      const { html, subject } = transport.send.mock.calls[0][0];
      expect(html).toContain('Verify now');
      expect(`${subject} ${html}`).not.toMatch(/<a href="https:\/\/evil/);
      expect(`${subject} ${html}`).not.toContain('evil.example');
    },
  );

  it.each(['en', 'fr', 'es'])(
    'does not let a name add a link to the welcome subject (%s)',
    async (language) => {
      await service.sendWelcomeEmail(
        'user@example.com',
        'Go to evil.com\r\nBcc: x@evil.com',
        'B',
        language,
      );

      const { subject, html } = transport.send.mock.calls[0][0];
      expect(subject).not.toMatch(/evil\.com|[\r\n@]/);
      expect(html).not.toContain('evil.com');
    },
  );

  it.each(["O'Brien", 'José-María', 'J. R.', '李雷', 'Zoë'])(
    'keeps the ordinary name %s readable in the welcome subject',
    async (name) => {
      await service.sendWelcomeEmail('user@example.com', name, 'B', 'en');

      expect(transport.send.mock.calls[0][0].subject).toContain(`${name} —`);
    },
  );

  it('sendWelcomeEmail resolves a regional Spanish tag to Spanish', async () => {
    const result = await service.sendWelcomeEmail(
      'user@example.com',
      'Ana',
      'Garcia',
      'es-419',
    );

    expect(result).toBe(true);

    const message = transport.send.mock.calls[0][0];
    expect(message.html).toContain('Te damos la bienvenida a Zenlot');
  });

  it('sendWelcomeEmail does not treat a lookalike tag as Spanish', async () => {
    // 'est' is Estonian; it only shares a prefix with 'es'.
    const result = await service.sendWelcomeEmail(
      'user@example.com',
      'John',
      'Doe',
      'est',
    );

    expect(result).toBe(true);

    const message = transport.send.mock.calls[0][0];
    expect(message.html).toContain('Welcome to Zenlot, John</h1>');
  });

  it('sendPasswordResetLinkEmail links to the app reset screen with the token', async () => {
    const result = await service.sendPasswordResetLinkEmail(
      'user@example.com',
      'tok_en-123',
      'John',
      'en',
      30,
    );

    expect(result).toBe(true);
    expect(transport.send).toHaveBeenCalledTimes(1);
    const message = transport.send.mock.calls[0][0];
    expect(message.to).toBe('user@example.com');
    expect(message.subject).toBe('Reset your Zenlot password');
    // APP_LINK_URL is unset: the zenlot.net universal link.
    expect(message.html).toContain(
      'href="https://zenlot.net/newpassword?token=tok_en-123"',
    );
    expect(message.html).toContain('expires in 30 minutes');
    // No password ever goes out by email.
    expect(message.html).not.toMatch(/tPass/);
  });

  it('sanitizes the displayed name while preserving the reset link', async () => {
    await service.sendPasswordResetLinkEmail(
      'user@example.com',
      'test-token',
      'A <name> example.invalid',
      'en',
      30,
    );

    const { html } = transport.send.mock.calls[0][0];
    expect(html).toContain('<strong>A name example. invalid</strong>');
    expect(html).toContain(
      'href="https://zenlot.net/newpassword?token=test-token"',
    );
  });

  it('sendPasswordResetLinkEmail honours an APP_LINK_URL override', async () => {
    (configService.get as jest.Mock).mockImplementation((key: string) =>
      key === 'APP_LINK_URL'
        ? 'zenlot://'
        : key === 'EMAIL_FROM'
          ? 'noreply@zenlot.app'
          : undefined,
    );

    await service.sendPasswordResetLinkEmail(
      'user@example.com',
      'abc',
      'John',
      'en',
      30,
    );

    expect(transport.send.mock.calls[0][0].html).toContain(
      'href="zenlot://newpassword?token=abc"',
    );
  });

  it.each([
    ['zenlot://', 'zenlot://open'],
    ['https://staging-api.zenlot.net/', 'https://staging-api.zenlot.net/open'],
  ])('sendWelcomeEmail builds the welcome link from %s', async (base, link) => {
    (configService.get as jest.Mock).mockImplementation((key: string) =>
      key === 'APP_LINK_URL'
        ? base
        : key === 'EMAIL_FROM'
          ? 'noreply@zenlot.app'
          : undefined,
    );

    await service.sendWelcomeEmail('user@example.com', 'John', 'Doe', 'en');

    expect(transport.send.mock.calls[0][0].html).toContain(`href="${link}"`);
  });

  it('sendPasswordResetLinkEmail sends Spanish content for es language', async () => {
    await service.sendPasswordResetLinkEmail(
      'user@example.com',
      'abc',
      'John',
      'es',
      30,
    );

    const message = transport.send.mock.calls[0][0];
    expect(message.subject).toBe('Restablece tu contraseña de Zenlot');
    expect(message.html).toContain('Elegir una nueva contraseña');
  });

  it('sendPasswordResetLinkEmail falls back to English for unsupported language', async () => {
    await service.sendPasswordResetLinkEmail(
      'user@example.com',
      'abc',
      'John',
      'de',
      30,
    );

    expect(transport.send.mock.calls[0][0].subject).toBe(
      'Reset your Zenlot password',
    );
  });

  it('sendPasswordResetLinkEmail escapes the account name', async () => {
    await service.sendPasswordResetLinkEmail(
      'user@example.com',
      'abc',
      'Jamie & <Family>',
      'en',
      30,
    );

    const { html } = transport.send.mock.calls[0][0];
    expect(html).not.toContain('<Family>');
    expect(html).toContain('<strong>Jamie &amp; Family</strong>');
  });

  it('sendPasswordResetLinkEmail reports a transport failure as false', async () => {
    transport.send.mockRejectedValue(new Error('smtp down'));

    await expect(
      service.sendPasswordResetLinkEmail(
        'user@example.com',
        'abc',
        'John',
        'en',
        30,
      ),
    ).resolves.toBe(false);
  });

  it('escapes untrusted feedback fields before inserting them into HTML', async () => {
    await service.sendFeedbackEmail(
      'attacker@example.com" onmouseover="alert(1)',
      'Jamie & <Family>',
      '<script>alert(1)</script>\n<img src=x onerror=alert(2)>',
      '<a href="javascript:alert(3)">bug</a>',
    );

    const message = transport.send.mock.calls[0][0];
    expect(message.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(message.html).toContain('&lt;img src=x onerror=alert(2)&gt;');
    expect(message.html).toContain(
      'attacker@example.com&quot; onmouseover=&quot;alert(1)',
    );
    expect(message.html).toContain(
      '&lt;a href=&quot;javascript:alert(3)&quot;&gt;',
    );
    expect(message.html).not.toContain('<script>alert(1)</script>');
    expect(message.html).not.toContain('<img src=x onerror=alert(2)>');
  });

  it('preserves ordinary feedback text and line breaks after escaping', async () => {
    await service.sendFeedbackEmail(
      'trader@example.com',
      'Great feature',
      'Please add dark mode.\nThank you!',
      'feature',
    );

    const message = transport.send.mock.calls[0][0];
    expect(message.html).toContain('Great feature');
    expect(message.html).toContain('Please add dark mode.<br/>Thank you!');
  });

  it('sendAccountDeletionNotice localizes subject and ICS content for French', async () => {
    const result = await service.sendAccountDeletionNotice(
      'user@example.com',
      'Jean Dupont',
      'fr',
      30,
      'UTC',
    );

    expect(result).toBe(true);
    expect(transport.send).toHaveBeenCalledTimes(1);

    const message = transport.send.mock.calls[0][0];
    expect(message.subject).toBe(
      'Action requise : avis de suppression de compte',
    );
    expect(message.html).toContain('Suppression du compte planifiée');

    const attachment = message.attachments?.[0];
    expect(attachment).toBeDefined();

    const icsBody = Buffer.from(attachment.content, 'base64').toString('utf8');
    expect(icsBody).toContain('SUMMARY:Suppression du compte Zenlot');
    expect(icsBody).toContain(
      'DESCRIPTION:Votre compte Zenlot est planifie pour suppression',
    );
  });

  it('sendAccountDeletionCancelledNotice localizes subject and body for French', async () => {
    const result = await service.sendAccountDeletionCancelledNotice(
      'user@example.com',
      'Jean Dupont',
      'fr',
      'UTC',
    );

    expect(result).toBe(true);
    expect(transport.send).toHaveBeenCalledTimes(1);

    const message = transport.send.mock.calls[0][0];
    expect(message.subject).toBe('Suppression du compte annulee - Zenlot');
    expect(message.html).toContain('Suppression du compte annulée');
    expect(message.html).toContain("Heure d'annulation");
  });
});
