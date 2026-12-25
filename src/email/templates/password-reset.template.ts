import {
  emailButton,
  emailPanel,
  emailParagraph,
  renderCustomerEmail,
} from './customer-email-card';
import {
  resolveSupportedEmailLanguage,
  type SupportedEmailLanguage,
} from './language.util';
import { escapeHtml, toHtmlName } from './name.util';

type BuildPasswordResetTemplateParams = {
  fname: string;
  resetUrl: string;
  expiresInMinutes: number;
  language: string;
  supportEmail: string;
};

type PasswordResetTemplate = {
  subject: string;
  html: string;
};

/**
 * Emails a single-use link that opens the app's "set a new password" screen.
 * Nothing about the account changes until the link is used, so the copy tells
 * the recipient they can safely ignore an email they didn't ask for.
 */
export const buildPasswordResetTemplate = ({
  fname,
  resetUrl,
  expiresInMinutes,
  language,
  supportEmail,
}: BuildPasswordResetTemplateParams): PasswordResetTemplate => {
  const supportedLanguage = resolveSupportedEmailLanguage(language);

  const copyByLanguage = {
    en: {
      subject: 'Reset your Zenlot password',
      headline: 'Reset your password',
      greeting: 'Hi',
      resetMessage:
        'We received a request to reset your Zenlot password. Open the link on the device where Zenlot is installed to choose a new password.',
      button: 'Set a new password',
      expiry: `The link expires in ${expiresInMinutes} minutes and can only be used once.`,
      fallback:
        'If the button doesn’t open, copy and paste the reset link into your browser.',
      warning:
        'You can ignore this email. Your password stays the same. If you keep receiving these emails, contact',
      unexpected: 'Didn’t request a reset?',
    },
    fr: {
      subject: 'Réinitialisez votre mot de passe Zenlot',
      headline: 'Réinitialisez votre mot de passe',
      greeting: 'Bonjour',
      resetMessage:
        'Nous avons reçu une demande de réinitialisation du mot de passe de votre compte Zenlot. Ouvrez le lien ci-dessous sur l’appareil où Zenlot est installé pour choisir un nouveau mot de passe :',
      button: 'Choisir un nouveau mot de passe',
      expiry: `Ce lien expire dans ${expiresInMinutes} minutes et ne peut être utilisé qu’une seule fois.`,
      fallback:
        'Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur :',
      warning:
        'Si vous n’êtes pas à l’origine de cette demande, ignorez cet e-mail : votre mot de passe reste inchangé. Si vous continuez à recevoir ces e-mails, contactez-nous à',
      unexpected: 'Vous n’avez pas demandé cette réinitialisation ?',
    },
    es: {
      subject: 'Restablece tu contraseña de Zenlot',
      headline: 'Restablece tu contraseña',
      greeting: 'Hola',
      resetMessage:
        'Recibimos una solicitud para restablecer la contraseña de tu cuenta de Zenlot. Abre el siguiente enlace en el dispositivo donde tienes instalado Zenlot para elegir una nueva contraseña:',
      button: 'Elegir una nueva contraseña',
      expiry: `Este enlace caduca en ${expiresInMinutes} minutos y solo se puede usar una vez.`,
      fallback: 'Si el botón no funciona, copia este enlace en tu navegador:',
      warning:
        'Si no solicitaste esto, puedes ignorar este correo: tu contraseña no cambia. Si sigues recibiendo estos correos, contáctanos en',
      unexpected: '¿No solicitaste el restablecimiento?',
    },
    hi: {
      subject: 'अपना Zenlot पासवर्ड रीसेट करें',
      headline: 'अपना पासवर्ड रीसेट करें',
      greeting: 'नमस्ते',
      resetMessage:
        'हमें आपका Zenlot पासवर्ड रीसेट करने की रिक्वेस्ट मिली है। नया पासवर्ड चुनने के लिए यह लिंक उस डिवाइस पर खोलें जिस पर Zenlot इंस्टॉल है।',
      button: 'नया पासवर्ड सेट करें',
      expiry: `यह लिंक ${expiresInMinutes} मिनट में एक्सपायर हो जाएगा और सिर्फ़ एक बार इस्तेमाल हो सकता है।`,
      fallback:
        'अगर बटन न खुले, तो रीसेट लिंक कॉपी करके अपने ब्राउज़र में पेस्ट करें।',
      warning:
        'आप इस ईमेल को अनदेखा कर सकते हैं। आपका पासवर्ड वही रहेगा। अगर ऐसे ईमेल आते रहें, तो संपर्क करें:',
      unexpected: 'रीसेट नहीं माँगा था?',
    },
  } satisfies Record<SupportedEmailLanguage, Record<string, string>>;

  const copy = copyByLanguage[supportedLanguage];
  const safeName = toHtmlName(fname);
  const safeUrl = escapeHtml(resetUrl);
  const safeSupport = escapeHtml(supportEmail);

  const html = renderCustomerEmail(
    supportedLanguage,
    'security',
    copy.subject,
    copy.headline,
    [
      emailParagraph(`${copy.greeting} <strong>${safeName}</strong>,`),
      emailParagraph(copy.resetMessage),
      emailButton(copy.button, safeUrl),
      emailParagraph(copy.expiry),
      emailParagraph(
        `${copy.fallback}<br><a href="${safeUrl}" style="overflow-wrap:anywhere;word-break:break-word;color:#1857a7;">${safeUrl}</a>`,
      ),
      emailPanel(
        copy.unexpected,
        `${copy.warning} <a href="mailto:${safeSupport}">${safeSupport}</a>.`,
        'amber',
      ),
    ].join(''),
  );

  return {
    subject: copy.subject,
    html,
  };
};
