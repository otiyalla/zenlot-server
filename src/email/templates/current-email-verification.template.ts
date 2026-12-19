import { resolveSupportedEmailLanguage } from './language.util';
import { escapeHtml } from './name.util';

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
) {
  const locale = resolveSupportedEmailLanguage(language);
  const copy = labels[locale];
  return {
    subject: copy.subject,
    html: `<!doctype html>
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
              <p style="margin:14px 0 22px;text-align:center;font-size:14px;line-height:21px;color:#46556c;">${copy.expiryStart} <strong>${escapeHtml(String(minutes))} ${minutes === 1 ? copy.minute : copy.minutes}</strong>.</p>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td bgcolor="#f7f9fc" style="border-top:1px solid #dce4ef;padding:14px;font-size:14px;line-height:21px;color:#3e4d64;">
                    <strong style="color:#18243a;">${copy.keepPrivate}</strong> ${copy.warning}
                  </td>
                </tr>
              </table>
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
</html>`,
  };
}
