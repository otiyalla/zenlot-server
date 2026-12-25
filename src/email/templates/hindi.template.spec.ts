import { EmailChangeDetails } from './email-change.template';
import {
  buildEmailChangeCode,
  buildEmailChangedNotice,
} from './email-change.template';
import { buildCurrentEmailVerificationCode } from './current-email-verification.template';
import {
  buildAccountDeletionCancelledTemplate,
  buildAccountDeletionNoticeTemplate,
  buildPasswordResetTemplate,
  buildWelcomeTemplate,
} from './index';
import { getLocaleForLanguage } from './language.util';

// SCRUM-90: Hindi users get every customer email in Hindi. A missing Hindi
// entry would render "undefined" (or throw), so each template is checked.
const DEVANAGARI = /[\u0900-\u097F]/;

const expectHindi = (message: { subject: string; html: string }) => {
  expect(message.subject).toMatch(DEVANAGARI);
  expect(message.html).toContain('<html lang="hi">');
  expect(message.html).not.toContain('undefined');
};

describe('Hindi email templates', () => {
  const now = new Date('2026-12-25T04:05:00Z');

  it('uses Western digits for Hindi dates', () => {
    expect(getLocaleForLanguage('hi')).toBe('hi-IN-u-nu-latn');
  });

  it('localizes the welcome email', () => {
    expectHindi(
      buildWelcomeTemplate({
        fname: 'Asha',
        language: 'hi',
        supportEmail: 'help@example.test',
        ctaUrl: 'https://zenlot.net/open',
        mentionRecovery: true,
        heroImageUrl: 'https://example.test/hero.gif',
      }),
    );
  });

  it('localizes the password reset email', () => {
    const message = buildPasswordResetTemplate({
      fname: 'Asha',
      resetUrl: 'https://zenlot.net/newpassword?token=t',
      expiresInMinutes: 30,
      language: 'hi',
      supportEmail: 'help@example.test',
    });
    expectHindi(message);
    expect(message.html).toContain('30 मिनट');
  });

  it('localizes the account deletion emails', () => {
    const notice = buildAccountDeletionNoticeTemplate({
      email: 'asha@example.test',
      userName: 'Asha',
      language: 'hi',
      gracePeriodDays: 30,
      timeZone: 'Asia/Kolkata',
      supportEmail: 'help@example.test',
      now,
    });
    expectHindi(notice);
    expect(notice.html).toContain('30 दिन');
    expect(notice.html).not.toMatch(/[०-९]/);

    expectHindi(
      buildAccountDeletionCancelledTemplate({
        userName: 'Asha',
        language: 'hi',
        timeZone: 'Asia/Kolkata',
        supportEmail: 'help@example.test',
        now,
      }),
    );
  });

  it('localizes the verification code emails with Hindi word order', () => {
    const change = buildEmailChangeCode('01234567', 'hi', 15);
    expectHindi(change);
    expect(change.html).toContain('<strong>15 मिनट</strong> में एक्सपायर');

    const current = buildCurrentEmailVerificationCode('123456', 'hi-IN', 10);
    expectHindi(current);
    expect(current.html).toContain('<strong>10 मिनट</strong> में एक्सपायर');
  });

  it('localizes the email-changed notice', () => {
    const detail: EmailChangeDetails = {
      oldEmail: 'old@example.test',
      newEmail: 'new@example.test',
      changedAt: now,
    };
    const message = buildEmailChangedNotice(detail, 'hi', 'help@example.test');
    expectHindi(message);
    expect(message.html).toContain('04:05 UTC');
    expect(message.html).not.toMatch(/[०-९]/);
  });
});
