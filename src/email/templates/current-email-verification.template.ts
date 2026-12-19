import { resolveSupportedEmailLanguage } from './language.util';
import { escapeHtml } from './name.util';
import { renderVerificationCodeCard } from './verification-code-card';

const labels = {
  en: {
    subject: 'Verify your current Zenlot email',
    preheader: 'Enter the code in Zenlot to verify your current sign-in email.',
    eyebrow: 'ACCOUNT SECURITY',
    headline: 'Verify your sign-in email',
    intro:
      'Enter the code below in Zenlot to verify the email address you currently use to sign in.',
    codeLabel: 'VERIFICATION CODE',
    expiryStart: 'This code expires in',
    minute: 'minute',
    minutes: 'minutes',
    keepPrivate: 'Keep this code private.',
    warning:
      'Enter it only in Zenlot. If you didn’t request this code, you can ignore this email.',
    footer: 'Zenlot · Account security',
  },
  fr: {
    subject: 'Vérifiez votre adresse e-mail Zenlot actuelle',
    preheader:
      'Saisissez ce code dans Zenlot pour vérifier votre adresse de connexion actuelle.',
    eyebrow: 'SÉCURITÉ DU COMPTE',
    headline: 'Vérifiez votre adresse de connexion',
    intro:
      'Saisissez le code ci-dessous dans Zenlot pour vérifier l’adresse e-mail que vous utilisez actuellement pour vous connecter.',
    codeLabel: 'CODE DE VÉRIFICATION',
    expiryStart: 'Ce code expire dans',
    minute: 'minute',
    minutes: 'minutes',
    keepPrivate: 'Ne partagez pas ce code.',
    warning:
      'Saisissez-le uniquement dans Zenlot. Si vous n’avez pas demandé ce code, vous pouvez ignorer cet e-mail.',
    footer: 'Zenlot · Sécurité du compte',
  },
  es: {
    subject: 'Verifica tu correo electrónico actual de Zenlot',
    preheader:
      'Introduce este código en Zenlot para verificar tu correo de inicio de sesión actual.',
    eyebrow: 'SEGURIDAD DE LA CUENTA',
    headline: 'Verifica tu correo de inicio de sesión',
    intro:
      'Introduce el siguiente código en Zenlot para verificar el correo electrónico que usas actualmente para iniciar sesión.',
    codeLabel: 'CÓDIGO DE VERIFICACIÓN',
    expiryStart: 'Este código caduca en',
    minute: 'minuto',
    minutes: 'minutos',
    keepPrivate: 'No compartas este código.',
    warning:
      'Introdúcelo solo en Zenlot. Si no solicitaste este código, puedes ignorar este correo.',
    footer: 'Zenlot · Seguridad de la cuenta',
  },
} as const;

export function buildCurrentEmailVerificationCode(
  code: string,
  language: string,
  minutes: number,
  supportEmail?: string,
) {
  const locale = resolveSupportedEmailLanguage(language);
  const copy = labels[locale];
  return {
    subject: copy.subject,
    html: renderVerificationCodeCard(
      locale,
      code,
      {
        ...copy,
        expiry: (value) =>
          `${copy.expiryStart} <strong>${escapeHtml(String(value))} ${value === 1 ? copy.minute : copy.minutes}</strong>.`,
      },
      minutes,
      supportEmail,
    ),
  };
}
