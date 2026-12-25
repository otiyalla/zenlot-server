import {
  getLocaleForLanguage,
  resolveSupportedEmailLanguage,
  type SupportedEmailLanguage,
} from './language.util';
import { escapeHtml } from './name.util';
import { renderVerificationCodeCard } from './verification-code-card';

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
    codePreheader:
      'Enter this code in Zenlot to verify your new email address.',
    codeHeadline: 'Verify your new email address',
    codeIntro:
      'Enter the code below in Zenlot to verify your new email address. Your sign-in email won’t change until you confirm the update.',
    codeLabel: 'VERIFICATION CODE',
    codeExpiry: 'This code expires in',
    codeMinute: 'minute',
    codeMinutes: 'minutes',
    codeExpiryEnd: '.',
    codePrivacy: 'Keep this code private.',
    codeWarning:
      'Enter it only in Zenlot. If you didn’t request this email change, you can ignore this email.',
    noticeSubject: 'Your Zenlot sign-in email changed',
    noticeIntro:
      'The email address you use to sign in to Zenlot has been updated.',
    preheader:
      'Review your sign-in email change. If it wasn’t you, contact Zenlot support.',
    eyebrow: 'ACCOUNT SECURITY',
    requestDetails: 'Request details',
    unexpected: 'Didn’t make this change?',
    contact: 'Contact Zenlot support right away:',
    footer: 'Account security',
    at: 'at',
    previous: 'Previous email',
    next: 'New email',
    ip: 'Request IP address',
    location: 'Approximate request location',
    time: 'Change completed (UTC)',
    unavailable: 'Unavailable',
  },
  fr: {
    codeSubject: 'Code de vérification du changement d’adresse Zenlot',
    codePreheader:
      'Saisissez ce code dans Zenlot pour vérifier votre nouvelle adresse e-mail.',
    codeHeadline: 'Vérifiez votre nouvelle adresse e-mail',
    codeIntro:
      'Saisissez le code ci-dessous dans Zenlot pour vérifier votre nouvelle adresse e-mail. Votre adresse de connexion ne changera pas tant que vous n’aurez pas confirmé la modification.',
    codeLabel: 'CODE DE VÉRIFICATION',
    codeExpiry: 'Ce code expire dans',
    codeMinute: 'minute',
    codeMinutes: 'minutes',
    codeExpiryEnd: '.',
    codePrivacy: 'Ne partagez pas ce code.',
    codeWarning:
      'Saisissez-le uniquement dans Zenlot. Si vous n’avez pas demandé ce changement d’adresse, ignorez cet e-mail.',
    noticeSubject: 'Votre adresse de connexion Zenlot a changé',
    noticeIntro:
      'L’adresse e-mail que vous utilisez pour vous connecter à Zenlot a été mise à jour.',
    preheader:
      'Vérifiez le changement d’adresse. Si vous n’en êtes pas à l’origine, contactez l’assistance Zenlot.',
    eyebrow: 'SÉCURITÉ DU COMPTE',
    requestDetails: 'Détails de la demande',
    unexpected: 'Vous n’avez pas effectué ce changement ?',
    contact: 'Contactez immédiatement l’assistance Zenlot :',
    footer: 'Sécurité du compte',
    at: 'à',
    previous: 'Ancienne adresse',
    next: 'Nouvelle adresse',
    ip: 'Adresse IP de la demande',
    location: 'Lieu approximatif de la demande',
    time: 'Changement effectué (UTC)',
    unavailable: 'Indisponible',
  },
  es: {
    codeSubject: 'Código de verificación de cambio de correo de Zenlot',
    codePreheader:
      'Introduce este código en Zenlot para verificar tu nuevo correo electrónico.',
    codeHeadline: 'Verifica tu nuevo correo electrónico',
    codeIntro:
      'Introduce el código de abajo en Zenlot para verificar tu nuevo correo electrónico. Tu correo de inicio de sesión no cambiará hasta que confirmes el cambio.',
    codeLabel: 'CÓDIGO DE VERIFICACIÓN',
    codeExpiry: 'Este código caduca en',
    codeMinute: 'minuto',
    codeMinutes: 'minutos',
    codeExpiryEnd: '.',
    codePrivacy: 'No compartas este código.',
    codeWarning:
      'Introdúcelo solo en Zenlot. Si no solicitaste este cambio de correo, ignora este mensaje.',
    noticeSubject: 'Cambió tu correo de inicio de sesión de Zenlot',
    noticeIntro:
      'Se actualizó el correo electrónico que usas para iniciar sesión en Zenlot.',
    preheader:
      'Revisa el cambio de correo. Si no lo hiciste tú, contacta con el soporte de Zenlot.',
    eyebrow: 'SEGURIDAD DE LA CUENTA',
    requestDetails: 'Detalles de la solicitud',
    unexpected: '¿No hiciste este cambio?',
    contact: 'Contacta de inmediato con el soporte de Zenlot:',
    footer: 'Seguridad de la cuenta',
    at: 'a las',
    previous: 'Correo anterior',
    next: 'Correo nuevo',
    ip: 'Dirección IP de la solicitud',
    location: 'Ubicación aproximada de la solicitud',
    time: 'Cambio completado (UTC)',
    unavailable: 'No disponible',
  },
  hi: {
    codeSubject: 'Zenlot ईमेल बदलने का वेरिफ़िकेशन कोड',
    codePreheader:
      'अपना नया ईमेल पता वेरिफ़ाई करने के लिए Zenlot में यह कोड डालें।',
    codeHeadline: 'अपना नया ईमेल पता वेरिफ़ाई करें',
    codeIntro:
      'अपना नया ईमेल पता वेरिफ़ाई करने के लिए नीचे दिया कोड Zenlot में डालें। जब तक आप बदलाव कन्फ़र्म नहीं करते, आपका साइन-इन ईमेल नहीं बदलेगा।',
    codeLabel: 'वेरिफ़िकेशन कोड',
    codeExpiry: 'यह कोड',
    codeMinute: 'मिनट',
    codeMinutes: 'मिनट',
    codeExpiryEnd: ' में एक्सपायर हो जाएगा।',
    codePrivacy: 'यह कोड किसी को न बताएँ।',
    codeWarning:
      'इसे सिर्फ़ Zenlot में डालें। अगर आपने ईमेल बदलने को नहीं कहा था, तो इस ईमेल को अनदेखा कर सकते हैं।',
    noticeSubject: 'आपका Zenlot साइन-इन ईमेल बदल गया',
    noticeIntro: 'Zenlot में साइन इन करने वाला आपका ईमेल पता अपडेट हो गया है।',
    preheader:
      'अपने साइन-इन ईमेल का बदलाव देख लें। अगर यह आपने नहीं किया, तो Zenlot सपोर्ट से संपर्क करें।',
    eyebrow: 'अकाउंट की सिक्योरिटी',
    requestDetails: 'रिक्वेस्ट की जानकारी',
    unexpected: 'यह बदलाव आपने नहीं किया?',
    contact: 'तुरंत Zenlot सपोर्ट से संपर्क करें:',
    footer: 'अकाउंट की सिक्योरिटी',
    at: 'को',
    previous: 'पुराना ईमेल',
    next: 'नया ईमेल',
    ip: 'रिक्वेस्ट का IP पता',
    location: 'रिक्वेस्ट की अनुमानित जगह',
    time: 'बदलाव पूरा हुआ (UTC)',
    unavailable: 'उपलब्ध नहीं',
  },
} as const satisfies Record<SupportedEmailLanguage, Record<string, string>>;

export const buildEmailChangeCode = (
  code: string,
  language: string,
  minutes: number,
  supportEmail?: string,
) => {
  const locale = resolveSupportedEmailLanguage(language);
  const labels = copy[locale];
  return {
    subject: labels.codeSubject,
    html: renderVerificationCodeCard(
      locale,
      code,
      {
        subject: labels.codeSubject,
        preheader: labels.codePreheader,
        eyebrow: labels.eyebrow,
        headline: labels.codeHeadline,
        intro: labels.codeIntro,
        codeLabel: labels.codeLabel,
        expiry: (value) =>
          `${labels.codeExpiry} <strong>${escapeHtml(String(value))} ${value === 1 ? labels.codeMinute : labels.codeMinutes}</strong>${labels.codeExpiryEnd}`,
        keepPrivate: labels.codePrivacy,
        warning: labels.codeWarning,
        footer: 'Zenlot · ' + labels.footer,
      },
      minutes,
      supportEmail,
    ),
  };
};

export const buildEmailChangedNotice = (
  detail: EmailChangeDetails,
  language: string,
  supportEmail: string,
) => {
  const locale = resolveSupportedEmailLanguage(language);
  const labels = copy[locale];
  const date = new Intl.DateTimeFormat(getLocaleForLanguage(locale), {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(detail.changedAt);
  const time = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: 'UTC',
  }).format(detail.changedAt);
  const completedAt = `${date} ${labels.at} ${time} UTC`;
  return {
    subject: labels.noticeSubject,
    html: `<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${labels.noticeSubject}</title></head>
<body style="margin:0;padding:0;background-color:#f7f9fc;font-family:Arial,sans-serif;color:#172943;-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${labels.preheader}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#f7f9fc"><tr><td align="center" style="padding:24px 12px;">
<!--[if mso]><table role="presentation" width="560" cellspacing="0" cellpadding="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;">
<tr><td bgcolor="#ffffff" style="border:1px solid #dce4ef;border-top:4px solid #1a73e8;border-radius:12px;padding:24px 20px;"><p style="margin:0 0 18px;font-size:22px;line-height:28px;font-weight:bold;color:#172943;">Zenlot</p><p style="margin:0 0 7px;font-size:12px;font-weight:bold;letter-spacing:1px;color:#1857a7;">${labels.eyebrow}</p><h1 style="margin:0 0 10px;font-size:26px;line-height:33px;color:#172943;">${labels.noticeSubject}</h1><p style="margin:0 0 20px;font-size:16px;line-height:24px;color:#3e4d64;">${labels.noticeIntro}</p><table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#edf5ff"><tr><td style="padding:10px 14px;"><p style="margin:0 0 3px;font-size:13px;line-height:18px;font-weight:bold;color:#3e4d64;">${labels.previous}</p><p style="margin:0;font-size:16px;line-height:23px;color:#172943;overflow-wrap:anywhere;word-break:break-word;">${escapeHtml(detail.oldEmail)}</p></td></tr><tr><td style="padding:10px 14px;border-top:1px solid #dce4ef;"><p style="margin:0 0 3px;font-size:13px;line-height:18px;font-weight:bold;color:#3e4d64;">${labels.next}</p><p style="margin:0;font-size:16px;line-height:23px;color:#172943;overflow-wrap:anywhere;word-break:break-word;">${escapeHtml(detail.newEmail)}</p></td></tr></table><h2 style="margin:20px 0 8px;font-size:16px;line-height:22px;color:#172943;">${labels.requestDetails}</h2><table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#f7f9fc"><tr><td style="padding:10px 14px;"><p style="margin:0 0 3px;font-size:13px;line-height:18px;font-weight:bold;color:#3e4d64;">${labels.time}</p><p style="margin:0;font-size:16px;line-height:23px;color:#172943;overflow-wrap:anywhere;word-break:break-word;">${escapeHtml(completedAt)}</p></td></tr><tr><td style="padding:10px 14px;border-top:1px solid #dce4ef;"><p style="margin:0 0 3px;font-size:13px;line-height:18px;font-weight:bold;color:#3e4d64;">${labels.ip}</p><p style="margin:0;font-size:16px;line-height:23px;color:#172943;overflow-wrap:anywhere;word-break:break-word;">${escapeHtml(detail.requestIp ?? labels.unavailable)}</p></td></tr><tr><td style="padding:10px 14px;border-top:1px solid #dce4ef;"><p style="margin:0 0 3px;font-size:13px;line-height:18px;font-weight:bold;color:#3e4d64;">${labels.location}</p><p style="margin:0;font-size:16px;line-height:23px;color:#172943;overflow-wrap:anywhere;word-break:break-word;">${escapeHtml(detail.location ?? labels.unavailable)}</p></td></tr></table><div style="height:18px;line-height:18px;">&nbsp;</div><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td bgcolor="#fff6e7" style="border-left:4px solid #b46912;padding:13px 14px;font-size:14px;line-height:22px;color:#65421d;"><strong>${labels.unexpected}</strong><br>${labels.contact} <strong>${escapeHtml(supportEmail)}</strong>.</td></tr></table></td></tr>
<tr><td align="center" style="padding:14px 8px 0;font-size:13px;color:#536278;line-height:20px;">Zenlot · ${labels.footer}</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table></body></html>`,
  };
};
