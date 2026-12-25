import {
  buildAccountDeletionCancelledTemplate,
  buildAccountDeletionNoticeTemplate,
  buildPasswordResetTemplate,
  buildWelcomeTemplate,
} from './index';

describe('consistent customer email layouts', () => {
  const now = new Date('2026-12-19T15:00:00Z');
  const supportEmail = 'support@example.test';
  const shared = {
    now,
    supportEmail,
    timeZone: 'America/Toronto',
    userName: 'Alex',
  };
  const resetUrl = 'https://example.test/newpassword?token=test&mode=reset';
  const ctaUrl = 'https://example.test/open';

  it.each([
    ['en-CA', 'en'],
    ['fr-CA', 'fr'],
    ['es-MX', 'es'],
  ])(
    'renders all four templates using the same card for %s',
    (language, locale) => {
      const scheduled = buildAccountDeletionNoticeTemplate({
        ...shared,
        language,
        email: 'trader@example.test',
        gracePeriodDays: 30,
      });
      const cancelled = buildAccountDeletionCancelledTemplate({
        ...shared,
        language,
      });
      const reset = buildPasswordResetTemplate({
        fname: 'Alex',
        resetUrl,
        expiresInMinutes: 30,
        supportEmail,
        language,
      });
      const welcome = buildWelcomeTemplate({
        fname: 'Alex',
        ctaUrl,
        supportEmail,
        language,
        mentionRecovery: true,
      });
      for (const message of [scheduled, cancelled, reset, welcome]) {
        expect(message.html).toContain('<html lang="' + locale + '">');
        expect(message.html).toContain('border-top:4px solid #1a73e8');
        expect(message.html.match(/<h1\b/g)).toHaveLength(1);
      }
      expect(
        reset.html.match(
          /href="https:\/\/example\.test\/newpassword\?token=test&amp;mode=reset"/g,
        ),
      ).toHaveLength(2);
      expect(welcome.html).toContain('href="' + ctaUrl + '"');
      const invite = Buffer.from(
        scheduled.attachments[0].content,
        'base64',
      ).toString('utf8');
      expect(invite).toContain('DTSTART:20270118T150000Z');
      expect(invite).toContain('DTEND:20270118T151500Z');
      expect(scheduled.replyTo).toBe(supportEmail);
      expect(cancelled.replyTo).toBe(supportEmail);
      expect(cancelled).not.toHaveProperty('attachments');
    },
  );
});
