import { escapeHtml } from './name.util';

export type EmailChangeDetails = {
  oldEmail: string;
  newEmail: string;
  requestIp?: string;
  location?: string;
  changedAt: Date;
};

const copy = {
  en: {
    codeSubject: 'Zenlot email change verification code',
    codeIntro: 'Enter this code in Zenlot to verify your new email address.',
    codeEnd: (minutes: number) =>
      `It expires in ${minutes} minutes. If you did not request this change, ignore this email. Do not share the code.`,
    noticeSubject: 'Your Zenlot sign-in email changed',
    noticeIntro: 'The sign-in email for your Zenlot account has changed.',
    previous: 'Previous email',
    next: 'New email',
    ip: 'Request IP address',
    location: 'Approximate request location',
    time: 'Change completed (UTC)',
    unavailable: 'Unavailable',
    contact:
      'If you did not make this change, contact Zenlot support right away.',
  },
  fr: {
    codeSubject: 'Code de vérification du changement d’adresse Zenlot',
    codeIntro:
      'Saisissez ce code dans Zenlot pour vérifier votre nouvelle adresse e-mail.',
    codeEnd: (minutes: number) =>
      `Il expire dans ${minutes} minutes. Si vous n’avez pas demandé ce changement, ignorez ce message. Ne partagez pas ce code.`,
    noticeSubject: 'Votre adresse de connexion Zenlot a changé',
    noticeIntro:
      'L’adresse e-mail de connexion à votre compte Zenlot a changé.',
    previous: 'Ancienne adresse',
    next: 'Nouvelle adresse',
    ip: 'Adresse IP de la demande',
    location: 'Lieu approximatif de la demande',
    time: 'Changement effectué (UTC)',
    unavailable: 'Indisponible',
    contact:
      'Si vous n’avez pas effectué ce changement, contactez immédiatement l’assistance Zenlot.',
  },
  es: {
    codeSubject: 'Código de verificación de cambio de correo de Zenlot',
    codeIntro:
      'Introduce este código en Zenlot para verificar tu nuevo correo electrónico.',
    codeEnd: (minutes: number) =>
      `Caduca en ${minutes} minutos. Si no solicitaste este cambio, ignora este mensaje. No compartas el código.`,
    noticeSubject: 'Cambió tu correo de inicio de sesión de Zenlot',
    noticeIntro:
      'Cambió el correo electrónico que usas para iniciar sesión en Zenlot.',
    previous: 'Correo anterior',
    next: 'Correo nuevo',
    ip: 'Dirección IP de la solicitud',
    location: 'Ubicación aproximada de la solicitud',
    time: 'Cambio completado (UTC)',
    unavailable: 'No disponible',
    contact:
      'Si no realizaste este cambio, comunícate de inmediato con el soporte de Zenlot.',
  },
} as const;

const localized = (language: string) => {
  const base = language.toLowerCase().split(/[-_]/, 1)[0];
  return base === 'fr' || base === 'es' ? copy[base] : copy.en;
};

export const buildEmailChangeCode = (
  code: string,
  language: string,
  minutes: number,
) => {
  const labels = localized(language);
  return {
    subject: labels.codeSubject,
    html: `<p>${labels.codeIntro}</p><p><strong>${escapeHtml(code)}</strong></p><p>${labels.codeEnd(minutes)}</p>`,
  };
};

export const buildEmailChangedNotice = (
  detail: EmailChangeDetails,
  language: string,
  supportEmail: string,
) => {
  const labels = localized(language);
  const fields = [
    [labels.previous, detail.oldEmail],
    [labels.next, detail.newEmail],
    [labels.ip, detail.requestIp ?? labels.unavailable],
    [labels.location, detail.location ?? labels.unavailable],
    [labels.time, detail.changedAt.toISOString()],
  ];
  const list = fields
    .map(
      ([label, value]) =>
        `<dt><strong>${label}</strong></dt><dd>${escapeHtml(value)}</dd>`,
    )
    .join('');
  return {
    subject: labels.noticeSubject,
    html: `<p>${labels.noticeIntro}</p><dl>${list}</dl><p>${labels.contact} ${escapeHtml(supportEmail)}</p>`,
  };
};
