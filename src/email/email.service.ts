import { Inject, Injectable, Logger } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { ConfigService } from '@nestjs/config';
import { isAccountRecoveryAvailable } from '../auth/account-recovery-config';
import {
  EMAIL_TRANSPORT,
  EmailTransport,
  EmailMessage,
} from './interfaces/email-transport.interface';
import {
  buildAccountDeletionCancelledTemplate,
  buildAccountDeletionNoticeTemplate,
  buildPasswordResetTemplate,
  buildWelcomeTemplate,
} from './templates';
import {
  buildEmailChangeCode,
  buildEmailChangedNotice,
  EmailChangeDetails,
} from './templates/email-change.template';
import {
  resolveSupportedEmailLanguage,
  type SupportedEmailLanguage,
} from './templates/language.util';
import { escapeHtml, toHtmlName } from './templates/name.util';
import { buildCurrentEmailVerificationCode } from './templates/current-email-verification.template';

const SIGNUP_VERIFICATION_COPY = {
  en: {
    subject: 'Verify Your Zenlot Email Address',
    heading: 'Verify Your Email',
    greeting: 'Hi',
    intro:
      'Welcome to Zenlot! To complete your registration, please verify your email address.',
    label: 'Your verification code:',
    or: 'OR',
    button: 'Verify My Email',
    expiry: 'This code and link will expire in <strong>24 hours</strong>.',
    ignore:
      'If you didn’t sign up for Zenlot, just ignore this email — no action is needed.',
  },
  fr: {
    subject: 'Vérifiez votre adresse e-mail Zenlot',
    heading: 'Vérifiez votre adresse e-mail',
    greeting: 'Bonjour',
    intro:
      'Bienvenue sur Zenlot ! Vérifiez votre adresse e-mail pour terminer votre inscription.',
    label: 'Votre code de vérification :',
    or: 'OU',
    button: 'Vérifier mon adresse e-mail',
    expiry: 'Ce code et ce lien expirent dans <strong>24 heures</strong>.',
    ignore:
      'Si vous ne vous êtes pas inscrit à Zenlot, ignorez cet e-mail. Aucune action n’est nécessaire.',
  },
  es: {
    subject: 'Verifica tu correo electrónico de Zenlot',
    heading: 'Verifica tu correo electrónico',
    greeting: 'Hola',
    intro:
      'Te damos la bienvenida a Zenlot. Verifica tu correo electrónico para completar el registro.',
    label: 'Tu código de verificación:',
    or: 'O',
    button: 'Verificar mi correo electrónico',
    expiry: 'Este código y el enlace caducan en <strong>24 horas</strong>.',
    ignore:
      'Si no te registraste en Zenlot, ignora este correo. No tienes que hacer nada.',
  },
  hi: {
    subject: 'अपना Zenlot ईमेल पता वेरिफ़ाई करें',
    heading: 'अपना ईमेल वेरिफ़ाई करें',
    greeting: 'नमस्ते',
    intro:
      'Zenlot में आपका स्वागत है! रजिस्ट्रेशन पूरा करने के लिए कृपया अपना ईमेल पता वेरिफ़ाई करें।',
    label: 'आपका वेरिफ़िकेशन कोड:',
    or: 'या',
    button: 'मेरा ईमेल वेरिफ़ाई करें',
    expiry: 'यह कोड और लिंक <strong>24 घंटे</strong> में एक्सपायर हो जाएंगे।',
    ignore:
      'अगर आपने Zenlot के लिए साइन अप नहीं किया था, तो इस ईमेल को अनदेखा करें — कुछ करने की ज़रूरत नहीं है।',
  },
} as const satisfies Record<SupportedEmailLanguage, Record<string, string>>;

const DEFAULT_WELCOME_HERO_URL =
  'https://pub-61217234bef24505baffb476955a8686.r2.dev/zenlot_welcome_hero_v2.gif';

// App route (expo-router) that redeems a password-reset token.
export const PASSWORD_RESET_APP_PATH = 'newpassword';

// App route behind the welcome email's "Open Zenlot" button: it hands off to the
// app's auth gate, which sends a signed-in user to Home and anyone else to sign in.
export const WELCOME_APP_PATH = 'open';

// Origin of the app's universal links (iOS associated domains / Android App
// Links). zenlot.net serves the apple-app-site-association and assetlinks.json
// files that let it open the app, and a fallback page when the app isn't
// installed. Override with APP_LINK_URL (e.g. `zenlot://` for a local build
// without the associated-domains entitlement).
export const DEFAULT_APP_LINK_URL = 'https://zenlot.net/';

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);

  constructor(
    private readonly configService: ConfigService,
    @Inject(EMAIL_TRANSPORT) private readonly transport: EmailTransport,
  ) {}

  private getFromEmail(): string {
    const from = this.configService.get<string>('EMAIL_FROM');
    if (!from) {
      throw new Error('EMAIL_FROM not configured');
    }
    return from;
  }

  private getSupportEmail(): string {
    const supportEmail =
      this.configService.get<string>('SUPPORT_EMAIL') || this.getFromEmail();
    if (!supportEmail) {
      throw new Error('Support email is not provided');
    }
    return supportEmail;
  }

  private getNoReplyEmail(): string | undefined {
    // If not configured, preserve the previous behavior: replies go to From.
    return (
      this.configService.get<string>('NO_REPLY_EMAIL')?.trim() || undefined
    );
  }

  async sendFeedbackEmail(
    senderEmail: string,
    subject: string,
    message: string,
    type: string = 'feedback',
  ): Promise<boolean> {
    try {
      const feedbackRecipient = this.configService.get<string>(
        'FEEDBACK_EMAIL_RECIPIENT',
      );
      if (!feedbackRecipient) {
        this.logger.error('FEEDBACK_EMAIL_RECIPIENT not configured');
        return false;
      }

      const emailBody = `
      <!-- Header -->
        <div style="background-color:#f7f9fc; padding:15px 20px; text-align:center; border-radius:8px;">
          <h3 style="font-family:Arial, sans-serif; color:#333333; margin:0;">
            📩 New ${escapeHtml(type)} Submission
          </h3>
        </div>

        <!-- Body -->
        <div style="background-color:#ffffff; padding:24px; border-radius:8px; font-family:Arial, sans-serif; color:#444444; margin-top:16px;">

          <p style="font-size:16px; margin:0;">
            <strong>From:</strong> <a href="mailto:${escapeHtml(senderEmail)}" style="color:#1A73E8; text-decoration:none;">${escapeHtml(senderEmail)}</a>
          </p>

          <p style="font-size:16px; margin-top:8px;">
            <strong>Type:</strong> ${escapeHtml(type)}
          </p>

          <p style="font-size:16px; margin-top:8px;">
            <strong>Subject:</strong> ${escapeHtml(subject || '—')}
          </p>

          <hr style="border:none; border-top:1px solid #E0E0E0; margin:20px 0;" />

          <p style="font-size:16px; font-weight:bold; margin-bottom:8px;">
            Message:
          </p>

          <div style="font-size:15px; line-height:1.6; color:#444444;">
            ${escapeHtml(message).replace(/\n/g, '<br/>')}
          </div>

          <hr style="border:none; border-top:1px solid #E0E0E0; margin:20px 0;" />

          <p style="font-size:13px; color:#888888; text-align:right; margin:0;">
            Sent at ${new Date().toLocaleString()}
          </p>

        </div>
      `;

      const emailOptions = {
        from: this.getFromEmail(),
        to: feedbackRecipient,
        replyTo: senderEmail,
        subject: `[${type.toUpperCase()}] - ${subject}`,
        html: emailBody,
      };
      await this.transport.send(emailOptions);

      this.logger.log(`Feedback email sent to ${feedbackRecipient}`);
      return true;
    } catch (error) {
      this.logger.error('Failed to send feedback email', error);
      Sentry.captureException(error, {
        extra: { senderEmail, subject, context: 'sendFeedbackEmail' },
      });
      return false;
    }
  }

  // Legacy sender; not wired into signup.
  async sendVerificationEmail(
    email: string,
    verificationCode: string,
    userName: string,
    language?: string,
  ): Promise<boolean> {
    try {
      const appUrl =
        this.configService.get<string>('APP_URL') || 'https://zenlot.app';
      const locale = resolveSupportedEmailLanguage(language);
      const copy = SIGNUP_VERIFICATION_COPY[locale];
      const verificationLink = `${appUrl}/verify-email?code=${encodeURIComponent(verificationCode)}`;

      const emailBody = `
        <!-- Header -->
          <div style="background-color:#f7f9fc; padding:20px; text-align:center; border-radius:8px;">
            <h2 style="font-family:Arial, sans-serif; color:#333333; margin:0;">
              📧 ${copy.heading}
            </h2>
          </div>

          <!-- Body -->
          <div style="background-color:#ffffff; padding:24px; border-radius:8px; font-family:Arial, sans-serif; color:#444444; margin-top:16px;">

            <p style="font-size:16px; margin:0;">
              ${copy.greeting} <strong>${toHtmlName(userName)}</strong>,
            </p>

            <p style="font-size:16px; margin-top:12px;">
              ${copy.intro}
            </p>

            <p style="font-size:18px; font-weight:bold; text-align:center; margin:20px 0;">
              ${copy.label}
            </p>

            <div style="text-align:center;">
              <span style="
                display:inline-block;
                background-color:#eef3fa;
                color:#2a2a2a;
                padding:14px 24px;
                font-size:20px;
                font-weight:bold;
                border-radius:6px;
                letter-spacing:2px;
              ">
                ${escapeHtml(verificationCode)}
              </span>
            </div>

            <p style="font-size:16px; text-align:center; margin:20px 0;">
              — ${copy.or} —
            </p>

            <div style="text-align:center; margin-bottom:20px;">
              <a href="${escapeHtml(verificationLink)}" style="
                display:inline-block;
                background-color:#1A73E8;
                color:#ffffff;
                padding:12px 28px;
                border-radius:6px;
                font-size:16px;
                font-weight:bold;
                text-decoration:none;
              ">
                ${copy.button}
              </a>
            </div>

            <p style="font-size:14px; color:#888888;">
              ${copy.expiry}
            </p>

            <hr style="border:none; border-top:1px solid #E0E0E0; margin:24px 0;" />

            <p style="font-size:14px; color:#888888;">
              ${copy.ignore}
            </p>

          </div>
        `;

      const emailOptions = {
        from: this.getFromEmail(),
        to: email,
        replyTo: this.getNoReplyEmail(),
        subject: copy.subject,
        html: emailBody,
      };
      await this.transport.send(emailOptions);

      this.logger.log(`Verification email sent to ${email}`);
      return true;
    } catch (error) {
      this.logger.error('Failed to send verification email', error);
      Sentry.captureException(error, {
        extra: { email, context: 'sendVerificationEmail' },
      });
      return false;
    }
  }

  async sendAccountDeletionNotice(
    email: string,
    userName: string,
    language: string,
    gracePeriodDays: number = 30,
    timeZone = 'UTC',
  ): Promise<boolean> {
    try {
      const supportEmail = this.getSupportEmail();
      const template = buildAccountDeletionNoticeTemplate({
        email,
        userName,
        language,
        gracePeriodDays,
        timeZone,
        supportEmail,
      });

      const emailOptions: EmailMessage = {
        from: this.getFromEmail(),
        to: email,
        subject: template.subject,
        replyTo: template.replyTo,
        html: template.html,
        attachments: template.attachments,
      };

      await this.transport.send(emailOptions);
      this.logger.log(`Deletion notice email sent to ${email}`);
      return true;
    } catch (error) {
      this.logger.error('Failed to send deletion notice email', error);
      Sentry.captureException(error, {
        extra: { email, context: 'sendAccountDeletionNotice' },
      });
      return false;
    }
  }

  async sendAccountDeletionCancelledNotice(
    email: string,
    userName: string,
    language: string,
    timeZone = 'UTC',
  ): Promise<boolean> {
    try {
      const supportEmail = this.getSupportEmail();
      const template = buildAccountDeletionCancelledTemplate({
        userName,
        language,
        timeZone,
        supportEmail,
      });

      const emailOptions: EmailMessage = {
        from: this.getFromEmail(),
        to: email,
        subject: template.subject,
        replyTo: template.replyTo,
        html: template.html,
      };

      await this.transport.send(emailOptions);
      this.logger.log(`Deletion cancellation email sent to ${email}`);
      return true;
    } catch (error) {
      this.logger.error('Failed to send deletion cancellation email', error);
      Sentry.captureException(error, {
        extra: { email, context: 'sendAccountDeletionCancelledNotice' },
      });
      return false;
    }
  }

  async sendWelcomeEmail(
    email: string,
    fname: string,
    lname: string,
    language: string,
  ): Promise<boolean> {
    const supportEmail = this.getSupportEmail();
    try {
      const template = buildWelcomeTemplate({
        fname,
        language,
        supportEmail,
        ctaUrl: this.buildAppLink(WELCOME_APP_PATH),
        heroImageUrl:
          this.configService.get<string>('WELCOME_HERO_URL') ??
          DEFAULT_WELCOME_HERO_URL,
        mentionRecovery: isAccountRecoveryAvailable(this.configService),
      });

      const emailOptions: EmailMessage = {
        from: this.getFromEmail(),
        to: email,
        subject: template.subject,
        replyTo: template.replyTo,
        html: template.html,
      };

      await this.transport.send(emailOptions);
      this.logger.log(`Welcome email sent to ${email}`);
      return true;
    } catch (error) {
      this.logger.error('Failed to send welcome email', error);
      Sentry.captureException(error, {
        extra: { email, context: 'sendWelcomeEmail' },
      });
      return false;
    }
  }

  /**
   * Emails a single-use link to the app's "set a new password" screen
   * (`https://zenlot.net/newpassword?token=…`). The token is the only credential in the
   * link; nothing about the account changes until it is redeemed.
   */
  async sendPasswordResetLinkEmail(
    email: string,
    token: string,
    fname: string,
    language: string,
    expiresInMinutes: number,
  ): Promise<boolean> {
    try {
      const supportEmail = this.getSupportEmail();
      const template = buildPasswordResetTemplate({
        fname,
        resetUrl: this.buildAppLink(PASSWORD_RESET_APP_PATH, { token }),
        expiresInMinutes,
        language,
        supportEmail,
      });

      const emailOptions: EmailMessage = {
        from: this.getFromEmail(),
        to: email,
        replyTo: this.getNoReplyEmail(),
        subject: template.subject,
        html: template.html,
      };
      await this.transport.send(emailOptions);

      this.logger.log('Password reset link email sent');
      return true;
    } catch (error) {
      this.logger.error('Failed to send password reset link email', error);
      Sentry.captureException(error, {
        extra: { context: 'sendPasswordResetLinkEmail' },
      });
      return false;
    }
  }

  async sendCurrentEmailVerificationCode(
    to: string,
    code: string,
    language: string,
    expiresInMinutes: number,
  ): Promise<boolean> {
    try {
      const template = buildCurrentEmailVerificationCode(
        code,
        language,
        expiresInMinutes,
        this.getSupportEmail(),
      );
      await this.transport.send({
        from: this.getFromEmail(),
        to,
        replyTo: this.getNoReplyEmail(),
        ...template,
      });
      return true;
    } catch {
      this.logger.warn(
        'Current-email verification message was not accepted for delivery',
      );
      return false;
    }
  }

  async sendEmailChangeCode(
    to: string,
    code: string,
    language: string,
    expiresInMinutes: number,
  ): Promise<boolean> {
    return this.deliverEmailChange(
      to,
      buildEmailChangeCode(
        code,
        language,
        expiresInMinutes,
        this.getSupportEmail(),
      ),
      this.getNoReplyEmail(),
    );
  }

  async sendEmailChangedNotice(
    to: string,
    detail: EmailChangeDetails,
    language: string,
  ): Promise<boolean> {
    const supportEmail = this.getSupportEmail();
    return this.deliverEmailChange(
      to,
      buildEmailChangedNotice(detail, language, supportEmail),
      supportEmail,
    );
  }

  private async deliverEmailChange(
    to: string,
    template: { subject: string; html: string },
    replyTo: string | undefined,
  ): Promise<boolean> {
    try {
      await this.transport.send({
        from: this.getFromEmail(),
        to,
        replyTo,
        ...template,
      });
      return true;
    } catch {
      // Provider errors may contain recipient data, headers, or the message.
      this.logger.warn('Email-change message was not accepted for delivery');
      return false;
    }
  }

  /** Universal-link origin for app routes zenlot.net claims. */
  private getAppLinkUrl(): string {
    return (
      this.configService.get<string>('APP_LINK_URL') || DEFAULT_APP_LINK_URL
    );
  }

  /**
   * `APP_LINK_URL` joined with an app route, e.g. `https://zenlot.net/open` or
   * `https://zenlot.net/newpassword?token=…`.
   */
  private buildAppLink(
    path: string,
    params: Record<string, string> = {},
  ): string {
    const base = this.getAppLinkUrl();
    const separator = base.endsWith('/') ? '' : '/';
    const query = new URLSearchParams(params).toString();
    return `${base}${separator}${path}${query ? `?${query}` : ''}`;
  }
}
