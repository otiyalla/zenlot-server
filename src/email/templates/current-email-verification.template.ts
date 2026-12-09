import { escapeHtml } from './name.util';

const labels = {
  en: {
    subject: 'Verify your current Zenlot email',
    intro: 'Enter this code in Zenlot to verify your current sign-in email.',
    warning: (minutes: number) =>
      `It expires in ${minutes} minutes. Do not share this code. If you did not request it, ignore this message.`,
  },
  fr: {
    subject: 'Vérifiez votre adresse e-mail Zenlot actuelle',
    intro:
      'Saisissez ce code dans Zenlot pour vérifier votre adresse de connexion actuelle.',
    warning: (minutes: number) =>
      `Ce code expire dans ${minutes} minutes. Ne le partagez pas. Si vous ne l’avez pas demandé, ignorez ce message.`,
  },
  es: {
    subject: 'Verifica tu correo electrónico actual de Zenlot',
    intro:
      'Introduce este código en Zenlot para verificar el correo con el que inicias sesión.',
    warning: (minutes: number) =>
      `Caduca en ${minutes} minutos. No compartas este código. Si no lo solicitaste, ignora este mensaje.`,
  },
} as const;

export function buildCurrentEmailVerificationCode(
  code: string,
  language: string,
  minutes: number,
) {
  const base = language.toLowerCase().split(/[-_]/, 1)[0];
  const { subject, intro, warning } =
    base === 'fr' || base === 'es' ? labels[base] : labels.en;
  return {
    subject,
    html: `<p>${intro}</p><p><strong>${escapeHtml(code)}</strong></p><p>${warning(minutes)}</p>`,
  };
}
