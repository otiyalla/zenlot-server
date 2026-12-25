import {
  emailPanel,
  emailParagraph,
  renderCustomerEmail,
} from './customer-email-card';
import {
  getLocaleForLanguage,
  resolveSupportedEmailLanguage,
  type SupportedEmailLanguage,
} from './language.util';
import { escapeHtml, toHtmlName } from './name.util';

type BuildAccountDeletionCancelledTemplateParams = {
  userName: string;
  language: string;
  timeZone: string;
  supportEmail: string;
  now?: Date;
};

type AccountDeletionCancelledTemplate = {
  subject: string;
  html: string;
  replyTo: string;
};

export const buildAccountDeletionCancelledTemplate = ({
  userName,
  language,
  timeZone,
  supportEmail,
  now = new Date(),
}: BuildAccountDeletionCancelledTemplateParams): AccountDeletionCancelledTemplate => {
  const supportedLanguage = resolveSupportedEmailLanguage(language);
  const locale = getLocaleForLanguage(supportedLanguage);

  const copyByLanguage = {
    en: {
      subject: 'Account Deletion Cancelled - Zenlot',
      headline: 'Account deletion cancelled',
      unexpected: 'Didn’t cancel the deletion?',
      contact: 'Contact Zenlot support at',
      greeting: 'Hi',
      cancelledMessage:
        'The scheduled deletion was cancelled. Your account and its data are still available.',
      cancellationLabel: 'Cancellation confirmed',
      securityMessage:
        'If you did <strong>not</strong> request this change, please contact our support team at',
      footerTeam: 'Zenlot Support Team',
    },
    fr: {
      subject: 'Suppression du compte annulee - Zenlot',
      headline: 'Suppression du compte annulée',
      unexpected: 'Vous n’avez pas annulé la suppression ?',
      contact: 'Contactez l’assistance Zenlot à',
      greeting: 'Bonjour',
      cancelledMessage:
        'La suppression de votre compte Zenlot a ete <strong>annulee</strong>. Votre compte et vos donnees sont en securite.',
      cancellationLabel: "Heure d'annulation",
      securityMessage:
        "Si vous n'avez <strong>pas</strong> demande ce changement, veuillez contacter notre equipe support a",
      footerTeam: 'Equipe support Zenlot',
    },
    es: {
      subject: 'Eliminación de cuenta cancelada - Zenlot',
      headline: 'Eliminación de cuenta cancelada',
      unexpected: '¿No cancelaste la eliminación?',
      contact: 'Contacta con el soporte de Zenlot en',
      greeting: 'Hola',
      cancelledMessage:
        'La eliminación de tu cuenta de Zenlot ha sido <strong>cancelada</strong>. Tu cuenta y tus datos están a salvo.',
      cancellationLabel: 'Hora de cancelación',
      securityMessage:
        'Si <strong>no</strong> solicitaste este cambio, contacta a nuestro equipo de soporte en',
      footerTeam: 'Equipo de soporte de Zenlot',
    },
    hi: {
      subject: 'अकाउंट डिलीट करना रद्द हुआ - Zenlot',
      headline: 'अकाउंट डिलीट करना रद्द हुआ',
      unexpected: 'डिलीट करना आपने रद्द नहीं किया?',
      contact: 'इस पते पर Zenlot सपोर्ट से संपर्क करें:',
      greeting: 'नमस्ते',
      cancelledMessage:
        'तय किया गया डिलीट रद्द हो गया है। आपका अकाउंट और उसका डेटा अब भी मौजूद है।',
      cancellationLabel: 'रद्द होने की पुष्टि',
      securityMessage:
        'अगर यह बदलाव आपने <strong>नहीं</strong> किया, तो कृपया इस पते पर हमारी सपोर्ट टीम से संपर्क करें:',
      footerTeam: 'Zenlot सपोर्ट टीम',
    },
  } satisfies Record<SupportedEmailLanguage, Record<string, string>>;

  const copy = copyByLanguage[supportedLanguage];

  const cancelledAtDisplay = now.toLocaleString(locale, {
    timeZone,
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });

  const safeSupport = escapeHtml(supportEmail);
  const html = renderCustomerEmail(
    supportedLanguage,
    'security',
    copy.subject,
    copy.headline,
    [
      emailParagraph(
        `${copy.greeting} <strong>${toHtmlName(userName)}</strong>,`,
      ),
      emailParagraph(copy.cancelledMessage),
      emailPanel(copy.cancellationLabel, cancelledAtDisplay, 'green'),
      emailPanel(
        copy.unexpected,
        `${copy.contact} <a href="mailto:${safeSupport}">${safeSupport}</a>.`,
        'amber',
      ),
    ].join(''),
  );

  return {
    subject: copy.subject,
    html,
    replyTo: supportEmail,
  };
};
