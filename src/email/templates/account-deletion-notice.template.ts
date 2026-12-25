import {
  emailList,
  emailPanel,
  emailParagraph,
  renderCustomerEmail,
} from './customer-email-card';
import { EmailAttachment } from '../interfaces/email-transport.interface';
import {
  getLocaleForLanguage,
  resolveSupportedEmailLanguage,
  type SupportedEmailLanguage,
} from './language.util';
import { toHtmlName } from './name.util';

type BuildAccountDeletionNoticeTemplateParams = {
  email: string;
  userName: string;
  language: string;
  gracePeriodDays: number;
  timeZone: string;
  supportEmail: string;
  now?: Date;
};

type AccountDeletionNoticeTemplate = {
  subject: string;
  html: string;
  replyTo: string;
  attachments: EmailAttachment[];
};

export const buildAccountDeletionNoticeTemplate = ({
  email,
  userName,
  language,
  gracePeriodDays,
  timeZone,
  supportEmail,
  now = new Date(),
}: BuildAccountDeletionNoticeTemplateParams): AccountDeletionNoticeTemplate => {
  const supportedLanguage = resolveSupportedEmailLanguage(language);
  const locale = getLocaleForLanguage(supportedLanguage);

  const copyByLanguage = {
    en: {
      subject: 'Action Required: Account Deletion Notice',
      headline: 'Account deletion scheduled',
      dateLabel: 'Scheduled deletion',
      unexpected: 'Didn’t request deletion?',
      greeting: 'Hi',
      scheduledMessage: 'Your Zenlot account is scheduled for deletion.',
      gracePeriodIntro: 'Before that date, you can:',
      restoreBullet: 'Sign in to restore your account and cancel the deletion.',
      exportBullet: 'Export your trading data.',
      supportBullet: 'Contact Zenlot support for help.',
      permanentDeletionMessage: (daysLabel: string) =>
        `After <strong>${daysLabel}</strong>, your account and all associated data will be <strong>permanently deleted</strong> and cannot be recovered.`,
      calendarMessage: 'A calendar event is attached so you can keep track.',
      securityNotice: 'Sign in to Zenlot right away to cancel it.',
      footerTeam: 'Zenlot Support Team',
      icsSummary: 'Zenlot account deletion',
      icsDescription: (deletionDateDisplay: string) =>
        `Your Zenlot account is scheduled for deletion on ${deletionDateDisplay}. Sign in before then to cancel.`,
      gracePeriodLabel: (days: number) => `${days} day${days === 1 ? '' : 's'}`,
    },
    fr: {
      subject: 'Action requise : avis de suppression de compte',
      headline: 'Suppression du compte planifiée',
      dateLabel: 'Date prévue de suppression',
      unexpected: 'Vous n’avez pas demandé la suppression ?',
      greeting: 'Bonjour',
      scheduledMessage:
        "La suppression de votre compte Zenlot est planifiee. Il s'agit de l'etape finale et elle aura lieu dans :",
      gracePeriodIntro:
        'Pendant cette <strong>periode de grace</strong>, vous avez encore des options :',
      restoreBullet:
        'Connectez-vous a votre compte pour <strong>le restaurer</strong>',
      exportBullet: 'Exportez vos donnees de trading',
      supportBullet: "Contactez notre equipe support pour obtenir de l'aide",
      permanentDeletionMessage: (daysLabel: string) =>
        `Apres <strong>${daysLabel}</strong>, votre compte et toutes les donnees associees seront <strong>supprimes definitivement</strong> et ne pourront pas etre recuperees.`,
      calendarMessage:
        'Nous avons egalement joint un evenement calendrier pour la date de suppression planifiee afin de vous aider a la suivre.',
      securityNotice:
        "Si vous n'avez <strong>pas</strong> demande cette suppression, vous pouvez l'annuler en vous connectant immediatement a votre compte.",
      footerTeam: 'Equipe support Zenlot',
      icsSummary: 'Suppression du compte Zenlot',
      icsDescription: (deletionDateDisplay: string) =>
        `Votre compte Zenlot est planifie pour suppression le ${deletionDateDisplay}. Connectez-vous avant cette date pour annuler.`,
      gracePeriodLabel: (days: number) =>
        `${days} jour${days === 1 ? '' : 's'}`,
    },
    es: {
      subject: 'Acción requerida: aviso de eliminación de cuenta',
      headline: 'Eliminación de cuenta programada',
      dateLabel: 'Fecha de eliminación prevista',
      unexpected: '¿No solicitaste la eliminación?',
      greeting: 'Hola',
      scheduledMessage:
        'Tu cuenta de Zenlot está programada para su eliminación. Este es el paso final y tendrá lugar en:',
      gracePeriodIntro:
        'Durante este <strong>período de gracia</strong>, todavía tienes opciones:',
      restoreBullet:
        'Inicia sesión en tu cuenta para <strong>restaurarla</strong>',
      exportBullet: 'Exporta tus datos de trading',
      supportBullet: 'Contacta a nuestro equipo de soporte para obtener ayuda',
      permanentDeletionMessage: (daysLabel: string) =>
        `Después de <strong>${daysLabel}</strong>, tu cuenta y todos los datos asociados se <strong>eliminarán de forma permanente</strong> y no podrán recuperarse.`,
      calendarMessage:
        'También hemos adjuntado un evento de calendario para la fecha de eliminación programada, para ayudarte a llevar el control.',
      securityNotice:
        'Si <strong>no</strong> solicitaste esta eliminación, puedes cancelarla iniciando sesión en tu cuenta de inmediato.',
      footerTeam: 'Equipo de soporte de Zenlot',
      icsSummary: 'Eliminación de cuenta de Zenlot',
      icsDescription: (deletionDateDisplay: string) =>
        `Tu cuenta de Zenlot está programada para eliminarse el ${deletionDateDisplay}. Inicia sesión antes de esa fecha para cancelar.`,
      gracePeriodLabel: (days: number) => `${days} día${days === 1 ? '' : 's'}`,
    },
    hi: {
      subject: 'ज़रूरी: अकाउंट डिलीट होने की सूचना',
      headline: 'अकाउंट डिलीट होना तय है',
      dateLabel: 'डिलीट होने की तारीख',
      unexpected: 'डिलीट करने को नहीं कहा था?',
      greeting: 'नमस्ते',
      scheduledMessage: 'आपका Zenlot अकाउंट डिलीट होना तय है।',
      gracePeriodIntro: 'उस तारीख से पहले आप ये कर सकते हैं:',
      restoreBullet:
        'साइन इन करके अपना अकाउंट वापस पाएँ और डिलीट करना रद्द करें।',
      exportBullet: 'अपना ट्रेडिंग डेटा एक्सपोर्ट करें।',
      supportBullet: 'मदद के लिए Zenlot सपोर्ट से संपर्क करें।',
      permanentDeletionMessage: (daysLabel: string) =>
        `<strong>${daysLabel}</strong> के बाद आपका अकाउंट और उससे जुड़ा सारा डेटा <strong>हमेशा के लिए डिलीट</strong> हो जाएगा और वापस नहीं आ पाएगा।`,
      calendarMessage: 'याद रखने के लिए एक कैलेंडर इवेंट साथ में जोड़ा गया है।',
      securityNotice: 'इसे रद्द करने के लिए तुरंत Zenlot में साइन इन करें।',
      footerTeam: 'Zenlot सपोर्ट टीम',
      icsSummary: 'Zenlot अकाउंट डिलीट होना',
      icsDescription: (deletionDateDisplay: string) =>
        `आपका Zenlot अकाउंट ${deletionDateDisplay} को डिलीट होना तय है। रद्द करने के लिए उससे पहले साइन इन करें।`,
      gracePeriodLabel: (days: number) => `${days} दिन`,
    },
  } satisfies Record<SupportedEmailLanguage, Record<string, unknown>>;

  const copy = copyByLanguage[supportedLanguage];

  const deletionDate = new Date(
    now.getTime() + gracePeriodDays * 24 * 60 * 60 * 1000,
  );
  const deletionDateDisplay = deletionDate.toLocaleString(locale, {
    timeZone,
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });

  const formatIcsDate = (date: Date): string =>
    date
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d{3}Z$/, 'Z');

  const uid = `zenlot-deletion-${Buffer.from(email).toString('hex')}`;
  const eventStart = deletionDate;
  const eventEnd = new Date(deletionDate.getTime() + 15 * 60 * 1000);
  const daysLabel = copy.gracePeriodLabel(gracePeriodDays);

  const icsBody = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Zenlot//Account Deletion//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${formatIcsDate(now)}`,
    `DTSTART:${formatIcsDate(eventStart)}`,
    `DTEND:${formatIcsDate(eventEnd)}`,
    `SUMMARY:${copy.icsSummary}`,
    `DESCRIPTION:${copy.icsDescription(deletionDateDisplay)}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  const html = renderCustomerEmail(
    supportedLanguage,
    'security',
    copy.subject,
    copy.headline,
    [
      emailParagraph(
        `${copy.greeting} <strong>${toHtmlName(userName)}</strong>,`,
      ),
      emailParagraph(copy.scheduledMessage),
      emailPanel(
        copy.dateLabel,
        `${deletionDateDisplay}<br>${daysLabel}`,
        'amber',
      ),
      emailParagraph(copy.gracePeriodIntro),
      emailList([copy.restoreBullet, copy.exportBullet, copy.supportBullet]),
      emailParagraph(copy.permanentDeletionMessage(daysLabel)),
      emailParagraph(copy.calendarMessage),
      emailPanel(copy.unexpected, copy.securityNotice, 'amber'),
    ].join(''),
  );

  return {
    subject: copy.subject,
    html,
    replyTo: supportEmail,
    attachments: [
      {
        filename: 'zenlot-account-deletion.ics',
        content: Buffer.from(icsBody).toString('base64'),
        contentType: 'text/calendar; charset=utf-8',
        disposition: 'attachment',
        encoding: 'base64',
      },
    ],
  };
};
