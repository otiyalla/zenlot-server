import type { SupportedEmailLanguage } from './language.util';
import { escapeHtml } from './name.util';

type VerificationCodeCopy = {
  subject: string;
  preheader: string;
  eyebrow: string;
  headline: string;
  intro: string;
  codeLabel: string;
  expiry: (minutes: number) => string;
  keepPrivate: string;
  warning: string;
  footer: string;
};

const supportLabel = {
  en: 'Need help? Contact Zenlot support:',
  fr: 'Besoin d’aide ? Contactez l’assistance Zenlot :',
  es: '¿Necesitas ayuda? Contacta con el soporte de Zenlot:',
  hi: 'मदद चाहिए? Zenlot सपोर्ट से संपर्क करें:',
} as const satisfies Record<SupportedEmailLanguage, string>;

export const renderVerificationCodeCard = (
  locale: SupportedEmailLanguage,
  code: string,
  copy: VerificationCodeCopy,
  minutes: number,
  supportEmail?: string,
): string => `<!doctype html>
<html lang="${locale}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${copy.subject}</title>
</head>
<body style="margin:0;padding:0;background-color:#f7f9fc;color:#18243a;font-family:Arial,sans-serif;-webkit-text-size-adjust:100%;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${copy.preheader}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#f7f9fc">
    <tr>
      <td align="center" style="padding:28px 14px;">
        <!--[if mso]><table role="presentation" width="560" cellspacing="0" cellpadding="0"><tr><td><![endif]-->
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;">
          <tr>
            <td bgcolor="#ffffff" style="border:1px solid #dce4ef;border-top:4px solid #1a73e8;border-radius:12px;padding:28px 24px;">
              <p style="margin:0 0 22px;font-size:22px;line-height:28px;font-weight:bold;color:#18243a;">Zenlot</p>
              <p style="margin:0 0 7px;font-size:12px;line-height:18px;letter-spacing:1.2px;font-weight:bold;color:#1857a7;">${copy.eyebrow}</p>
              <h1 style="margin:0 0 12px;font-size:27px;line-height:34px;color:#18243a;">${copy.headline}</h1>
              <p style="margin:0 0 22px;font-size:16px;line-height:24px;color:#3e4d64;">${copy.intro}</p>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td align="center" bgcolor="#edf5ff" style="border:1px solid #cddff8;border-radius:10px;padding:18px 10px;">
                    <p style="margin:0 0 6px;font-size:12px;line-height:18px;font-weight:bold;letter-spacing:1px;color:#1857a7;">${copy.codeLabel}</p>
                    <p style="margin:0;font-family:Consolas,'Courier New',monospace;font-size:32px;line-height:40px;letter-spacing:4px;font-weight:bold;color:#17335e;">${escapeHtml(code)}</p>
                  </td>
                </tr>
              </table>
              <p style="margin:14px 0 22px;text-align:center;font-size:14px;line-height:21px;color:#46556c;">${copy.expiry(minutes)}</p>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td bgcolor="#f7f9fc" style="border-top:1px solid #dce4ef;padding:14px;font-size:14px;line-height:21px;color:#3e4d64;">
                    <strong style="color:#18243a;">${copy.keepPrivate}</strong> ${copy.warning}
                  </td>
                </tr>
              </table>${
                supportEmail
                  ? '<p style="margin:14px 0 0;font-size:14px;line-height:21px;color:#3e4d64;">' +
                    supportLabel[locale] +
                    ' ' +
                    escapeHtml(supportEmail) +
                    '</p>'
                  : ''
              }
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:16px 12px 0;font-size:13px;line-height:20px;color:#536278;">${copy.footer}</td>
          </tr>
        </table>
        <!--[if mso]></td></tr></table><![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>`;
