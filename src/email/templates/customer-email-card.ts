import type { SupportedEmailLanguage } from './language.util';

export const emailParagraph = (body: string): string =>
  `<p style="margin:0 0 15px;font-size:16px;line-height:24px;color:#3e4d64;">${body}</p>`;

export const emailList = (items: readonly string[]): string =>
  `<ul style="margin:0 0 20px;padding-left:22px;font-size:16px;line-height:24px;color:#3e4d64;">${items.map((item) => `<li style="padding:0 0 5px;">${item}</li>`).join('')}</ul>`;

// URL values supplied by templates must already be escaped for HTML.
export const emailButton = (label: string, href: string): string =>
  `<p style="margin:0 0 16px;"><a href="${href}" style="display:inline-block;background-color:#155fcc;color:#fff;border-radius:7px;padding:12px 19px;font-size:16px;line-height:22px;font-weight:bold;text-decoration:none;">${label}</a></p>`;

const panelColors = {
  blue: ['#edf5ff', '#1a73e8', '#17335e'],
  amber: ['#fff6e7', '#b46912', '#65421d'],
  green: ['#eaf7f0', '#218453', '#20573c'],
} as const;

export const emailPanel = (
  label: string,
  body: string,
  tone: keyof typeof panelColors = 'blue',
): string => {
  const [background, border, ink] = panelColors[tone];
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 17px;"><tr><td bgcolor="${background}" style="padding:13px 14px;border-left:4px solid ${border};color:${ink};font-size:15px;line-height:23px;"><strong>${label}</strong><br>${body}</td></tr></table>`;
};

const tags = {
  en: { security: 'ACCOUNT SECURITY', welcome: 'GETTING STARTED' },
  fr: { security: 'SÉCURITÉ DU COMPTE', welcome: 'BIEN DÉMARRER' },
  es: { security: 'SEGURIDAD DE LA CUENTA', welcome: 'PRIMEROS PASOS' },
  hi: { security: 'अकाउंट की सिक्योरिटी', welcome: 'शुरुआत' },
} as const satisfies Record<
  SupportedEmailLanguage,
  { security: string; welcome: string }
>;

export const renderCustomerEmail = (
  locale: SupportedEmailLanguage,
  category: 'security' | 'welcome',
  title: string,
  heading: string,
  body: string,
): string => `<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head>
<body style="margin:0;background-color:#f7f9fc;font-family:Arial,sans-serif;color:#172943;-webkit-text-size-adjust:100%;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#f7f9fc"><tr><td align="center" style="padding:24px 12px;">
<!--[if mso]><table role="presentation" width="560" cellspacing="0" cellpadding="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;"><tr><td bgcolor="#ffffff" style="padding:26px 22px;border:1px solid #dce4ef;border-top:4px solid #1a73e8;border-radius:12px;">
<p style="margin:0 0 18px;font-size:22px;line-height:28px;font-weight:bold;color:#172943;">Zenlot</p>
<p style="margin:0 0 7px;font-size:12px;line-height:18px;letter-spacing:1px;font-weight:bold;color:#1857a7;">${tags[locale][category]}</p>
<h1 style="margin:0 0 15px;font-size:26px;line-height:34px;color:#172943;">${heading}</h1>
${body}
</td></tr><tr><td align="center" style="padding:15px 10px;font-size:13px;color:#536278;">Zenlot</td></tr></table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table></body></html>`;
