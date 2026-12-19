import { resolveSupportedEmailLanguage } from './language.util';
import { toHtmlName, toPlainName } from './name.util';

const INSTAGRAM_URL = 'https://www.instagram.com/zenlot_app/';

type BuildWelcomeTemplateParams = {
  fname: string;
  language: string;
  supportEmail: string;
  /** Destination for the primary call-to-action button (the app entry point). */
  ctaUrl: string;
  mentionRecovery?: boolean;
};

type WelcomeTemplate = {
  subject: string;
  html: string;
  replyTo: string;
};

export const buildWelcomeTemplate = ({
  fname,
  language,
  supportEmail,
  ctaUrl,
  mentionRecovery = false,
}: BuildWelcomeTemplateParams): WelcomeTemplate => {
  const supportedLanguage = resolveSupportedEmailLanguage(language);

  const plainName = toPlainName(fname);
  const htmlName = toHtmlName(fname);

  const copyByLanguage = {
    en: {
      subject: `Welcome to Zenlot, ${plainName} — let's build your trading discipline`,
      heroAnimationUrl:
        'https://pub-61217234bef24505baffb476955a8686.r2.dev/zenlot_welcome_hero.gif',
      heroAlt: 'Trade with discipline, not emotion',
      heading: `👋 Welcome to Zenlot, ${htmlName}!`,
      intro:
        "Zenlot isn't a signal service or just another trade journal. It's your trading-discipline and risk-management OS — it grades how well you follow your own process, not your P&L. A trade that follows your rules and loses beats one that breaks them and wins.",
      milestoneIntro: 'Here is what Zenlot does for you from day one:',
      bulletOne:
        '<strong>Risk engine</strong> — position sizing, exposure limits, and drawdown circuit-breakers that warn you before you over-risk. Advisory only — you always stay in control.',
      bulletTwo:
        '<strong>Pre-trade evaluation</strong> — score your setup quality and check it against your own trading plan before you enter.',
      bulletThree:
        '<strong>Process-vs-outcome verdicts</strong> — see when a win was actually luck, so you never reinforce a habit that will cost you later.',
      bulletFour:
        '<strong>Behavioral intelligence</strong> — once you have logged a few trades, Zenlot surfaces the patterns holding you back, with plain-language coaching.',
      ctaIntro:
        'Start by setting your risk limits and defining your trading plan:',
      ctaLabel: 'Open Zenlot',
      recoveryTip:
        'While you still have access to your sign-in email, you can set up a recovery code in Zenlot under Profile → Security → Recovery code.',
      instagramMessage:
        'Want more? We share risk maths, pre-trade checklists and journaling tips on Instagram:',
      instagramSafety: 'We never DM you for money.',
      supportMessage:
        'Questions or feedback? Just reply to this email or reach us at',
      footer:
        "Process over outcome — let's build the discipline that compounds.",
    },
    fr: {
      subject: `Bienvenue sur Zenlot, ${plainName} — bâtissons votre discipline de trading`,
      heroAnimationUrl:
        'https://pub-61217234bef24505baffb476955a8686.r2.dev/zenlot_welcome_hero.gif',
      heroAlt: 'Tradez avec discipline, pas avec émotion',
      heading: `👋 Bienvenue sur Zenlot, ${htmlName}!`,
      intro:
        "Zenlot n'est ni un service de signaux ni un simple journal de trading. C'est votre système de discipline et de gestion du risque — il évalue la manière dont vous suivez votre propre processus, pas votre P&L. Un trade qui respecte vos règles et perd vaut mieux qu'un trade qui les enfreint et gagne.",
      milestoneIntro:
        'Voici ce que Zenlot fait pour vous dès le premier jour :',
      bulletOne:
        "<strong>Moteur de risque</strong> — calcul de la taille de position, limites d'exposition et coupe-circuits de drawdown qui vous alertent avant de trop risquer. À titre indicatif — vous gardez toujours le contrôle.",
      bulletTwo:
        "<strong>Évaluation avant trade</strong> — notez la qualité de votre setup et confrontez-le à votre propre plan de trading avant d'entrer.",
      bulletThree:
        "<strong>Verdict processus vs résultat</strong> — repérez quand un gain n'était que de la chance, pour ne jamais renforcer une habitude qui vous coûtera plus tard.",
      bulletFour:
        '<strong>Intelligence comportementale</strong> — après quelques trades enregistrés, Zenlot révèle les schémas qui vous freinent, avec un coaching en langage clair.',
      ctaIntro:
        'Commencez par définir vos limites de risque et votre plan de trading :',
      ctaLabel: 'Ouvrir Zenlot',
      recoveryTip:
        'Tant que vous avez accès à votre adresse de connexion, vous pouvez configurer un code de récupération dans Zenlot : Profil → Sécurité → Code de récupération.',
      instagramMessage:
        'Envie d’aller plus loin ? Nous partageons des calculs de risque, des checklists avant trade et des conseils de journal sur Instagram :',
      instagramSafety:
        'Nous ne vous demanderons jamais d’argent en message privé.',
      supportMessage:
        'Une question ou un retour ? Répondez simplement à cet email ou écrivez-nous à',
      footer:
        'Le processus avant le résultat — bâtissons la discipline qui se cumule.',
    },
    es: {
      subject: `Te damos la bienvenida a Zenlot, ${plainName} — construyamos tu disciplina de trading`,
      heroAnimationUrl:
        'https://pub-61217234bef24505baffb476955a8686.r2.dev/zenlot_welcome_hero.gif',
      heroAlt: 'Opera con disciplina, no con emoción',
      heading: `👋 ¡Hola, ${htmlName}! Te damos la bienvenida a Zenlot`,
      intro:
        'Zenlot no es un servicio de señales ni otro diario de trading más. Es tu sistema operativo de disciplina y gestión de riesgo: evalúa qué tan bien sigues tu propio proceso, no tu P&L. Una operación que sigue tus reglas y pierde es mejor que una que las rompe y gana.',
      milestoneIntro: 'Esto es lo que Zenlot hace por ti desde el primer día:',
      bulletOne:
        '<strong>Motor de riesgo</strong> — dimensionamiento de posiciones, límites de exposición y límites automáticos de drawdown que te avisan antes de arriesgar de más. Solo de carácter informativo — siempre mantienes el control.',
      bulletTwo:
        '<strong>Evaluación previa a la operación</strong> — califica la calidad de tu configuración y contrástala con tu propio plan de trading antes de entrar.',
      bulletThree:
        '<strong>Veredictos de proceso frente a resultado</strong> — descubre cuándo una ganancia fue en realidad suerte, para que nunca refuerces un hábito que te costará más adelante.',
      bulletFour:
        '<strong>Inteligencia conductual</strong> — una vez que hayas registrado algunas operaciones, Zenlot revela los patrones que te frenan, con coaching en lenguaje sencillo.',
      ctaIntro:
        'Comienza estableciendo tus límites de riesgo y definiendo tu plan de trading:',
      ctaLabel: 'Abrir Zenlot',
      recoveryTip:
        'Mientras tengas acceso a tu correo de inicio de sesión, puedes configurar un código de recuperación en Zenlot: Perfil → Seguridad → Código de recuperación.',
      instagramMessage:
        '¿Quieres más? Compartimos cálculos de riesgo, listas de verificación y consejos para tu diario de trading en Instagram:',
      instagramSafety: 'Nunca te pediremos dinero por mensaje directo.',
      supportMessage:
        '¿Preguntas o comentarios? Responde este correo o escríbenos a',
      footer:
        'El proceso antes que el resultado: construyamos la disciplina que se acumula.',
    },
  };

  const copy = copyByLanguage[supportedLanguage];

  const html = `
      <!-- Hero Animation (Replace URL with your hosted animation or GIF) -->
        <div style="text-align:center; margin-bottom:24px;">
          <img
            src="${copy.heroAnimationUrl}"
            alt="${copy.heroAlt}"
            style="width:100%; max-width:600px; height:auto;"
          />
        </div>

        <h1 style="color:#2A2A2A; font-family:Arial, sans-serif; text-align:center;">
          ${copy.heading}
        </h1>

        <p style="font-family:Arial, sans-serif; font-size:16px; color:#4A4A4A;">
          ${copy.intro}
        </p>

        <p style="font-family:Arial, sans-serif; font-size:16px; color:#4A4A4A;">
          ${copy.milestoneIntro}
        </p>

        <ul style="font-family:Arial, sans-serif; font-size:16px; color:#4A4A4A;">
          <li style="margin-bottom:8px;">${copy.bulletOne}</li>
          <li style="margin-bottom:8px;">${copy.bulletTwo}</li>
          <li style="margin-bottom:8px;">${copy.bulletThree}</li>
          <li style="margin-bottom:8px;">${copy.bulletFour}</li>
        </ul>

        <p style="font-family:Arial, sans-serif; font-size:16px; color:#4A4A4A;">
          ${copy.ctaIntro}
        </p>

        <!-- Primary call-to-action -->
        <div style="text-align:center; margin:28px 0;">
          <a
            href="${ctaUrl}"
            style="display:inline-block; background-color:#1A73E8; color:#ffffff; text-decoration:none; font-family:Arial, sans-serif; font-size:16px; font-weight:bold; padding:14px 32px; border-radius:8px;"
          >
            ${copy.ctaLabel}
          </a>
        </div>

        ${mentionRecovery ? `<p style="font-family:Arial, sans-serif; font-size:16px; color:#4A4A4A;">${copy.recoveryTip}</p>` : ''}

        <p style="font-family:Arial, sans-serif; font-size:16px; color:#4A4A4A;">
          ${copy.instagramMessage}
          <a href="${INSTAGRAM_URL}" style="color:#1A73E8;">@zenlot_app</a>.
          ${copy.instagramSafety}
        </p>

        <p style="font-family:Arial, sans-serif; font-size:16px; color:#4A4A4A;">
          ${copy.supportMessage}
          <a href="mailto:${supportEmail}" style="color:#1A73E8;">${supportEmail}</a>.
        </p>

        <hr style="border:none; border-top:1px solid #E0E0E0; margin:24px 0;" />

        <p style="font-family:Arial, sans-serif; font-size:14px; color:#888888; text-align:center;">
          ${copy.footer}
        </p>
      `;

  return {
    subject: copy.subject,
    html,
    replyTo: supportEmail,
  };
};
