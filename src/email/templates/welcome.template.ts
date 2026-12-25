import {
  emailButton,
  emailList,
  emailPanel,
  emailParagraph,
  renderCustomerEmail,
} from './customer-email-card';
import {
  resolveSupportedEmailLanguage,
  type SupportedEmailLanguage,
} from './language.util';
import { escapeHtml, toHtmlName, toPlainName } from './name.util';

const INSTAGRAM_URL = 'https://www.instagram.com/zenlot_app/';

const heroAlt = {
  en: 'Check your trading plan, set your risk, and review the trade.',
  fr: 'Vérifiez votre plan de trading, définissez votre risque et analysez votre trade.',
  es: 'Revisa tu plan de trading, define tu riesgo y repasa la operación.',
  hi: 'अपना ट्रेडिंग प्लान देखें, अपना रिस्क तय करें और ट्रेड का रिव्यू करें।',
} as const satisfies Record<SupportedEmailLanguage, string>;

const resolveHeroImageUrl = (value?: string): string | undefined => {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.username || url.password) {
      return undefined;
    }
    return url.href;
  } catch {
    return undefined;
  }
};

type BuildWelcomeTemplateParams = {
  fname: string;
  language: string;
  supportEmail: string;
  /** Destination for the primary call-to-action button (the app entry point). */
  ctaUrl: string;
  mentionRecovery?: boolean;
  heroImageUrl?: string;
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
  heroImageUrl,
}: BuildWelcomeTemplateParams): WelcomeTemplate => {
  const supportedLanguage = resolveSupportedEmailLanguage(language);

  const plainName = toPlainName(fname);
  const htmlName = toHtmlName(fname);

  const copyByLanguage = {
    en: {
      subject: `Welcome to Zenlot, ${plainName} — let's build your trading discipline`,
      heading: `Welcome to Zenlot, ${htmlName}`,
      planTitle: 'Start with your trading plan',
      recoveryTitle: 'Set up account recovery',
      intro:
        'Zenlot helps you manage trading risk and build discipline. It evaluates whether you followed your process, not just whether a trade made money.',
      milestoneIntro: 'Here’s what you can do in Zenlot:',
      bulletOne:
        'Calculate position sizes and see exposure and drawdown warnings. You stay in control of every trade.',
      bulletTwo: 'Evaluate a setup against your plan before entering.',
      bulletThree:
        'See whether your process was sound, regardless of the outcome.',
      bulletFour: 'Spot recurring habits once you’ve logged a few trades.',
      ctaIntro:
        'Set your risk limits and define what a good trade looks like before entering a position.',
      ctaLabel: 'Open Zenlot',
      recoveryTip:
        'While you can still access your sign-in email, go to <strong>Profile → Security → Recovery code</strong>. Save your code somewhere private.',
      instagramMessage: 'For trading-discipline tips, find',
      instagramSafety: 'We never DM you for money.',
      supportMessage: 'Questions or feedback? Reply to this email or contact',
      footer:
        "Process over outcome — let's build the discipline that compounds.",
    },
    fr: {
      subject: `Bienvenue sur Zenlot, ${plainName} — bâtissons votre discipline de trading`,
      heading: `Bienvenue sur Zenlot, ${htmlName}!`,
      planTitle: 'Commencez par votre plan de trading',
      recoveryTitle: 'Configurez la récupération du compte',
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
      heading: `¡Hola, ${htmlName}! Te damos la bienvenida a Zenlot`,
      planTitle: 'Empieza con tu plan de trading',
      recoveryTitle: 'Configura la recuperación de la cuenta',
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
    // Conversational Hindi; trading terms as Indian traders say them (SCRUM-90).
    hi: {
      subject: `Zenlot में आपका स्वागत है, ${plainName} — चलिए आपकी ट्रेडिंग में अनुशासन लाते हैं`,
      heading: `Zenlot में आपका स्वागत है, ${htmlName}`,
      planTitle: 'अपने ट्रेडिंग प्लान से शुरुआत करें',
      recoveryTitle: 'अकाउंट रिकवरी सेट करें',
      intro:
        'Zenlot आपको ट्रेडिंग का रिस्क मैनेज करने और अनुशासन बनाने में मदद करता है। यह देखता है कि आपने अपना तरीका फ़ॉलो किया या नहीं, सिर्फ़ यह नहीं कि ट्रेड में पैसा बना या नहीं।',
      milestoneIntro: 'Zenlot में आप ये कर सकते हैं:',
      bulletOne:
        'पोज़िशन साइज़ कैलकुलेट करें और एक्सपोज़र व ड्रॉडाउन की चेतावनियाँ देखें। हर ट्रेड का फ़ैसला आपके हाथ में रहता है।',
      bulletTwo: 'एंट्री से पहले अपने प्लान के हिसाब से सेटअप जाँचें।',
      bulletThree: 'नतीजा कुछ भी हो, देखें कि आपका तरीका सही था या नहीं।',
      bulletFour:
        'कुछ ट्रेड दर्ज करने के बाद अपनी बार-बार दोहराई जाने वाली आदतें पहचानें।',
      ctaIntro:
        'पोज़िशन लेने से पहले अपनी रिस्क लिमिट सेट करें और तय करें कि अच्छा ट्रेड कैसा दिखता है।',
      ctaLabel: 'Zenlot खोलें',
      recoveryTip:
        'जब तक आप अपना साइन-इन ईमेल खोल सकते हैं, <strong>प्रोफ़ाइल → सिक्योरिटी → रिकवरी कोड</strong> पर जाएँ। अपना कोड किसी सुरक्षित जगह सेव करें।',
      instagramMessage: 'ट्रेडिंग अनुशासन की टिप्स के लिए Instagram पर देखें',
      instagramSafety: 'हम कभी भी पैसों के लिए DM नहीं करते।',
      supportMessage: 'कोई सवाल या सुझाव? इस ईमेल का जवाब दें या संपर्क करें:',
      footer:
        'नतीजे से पहले तरीका — चलिए वह अनुशासन बनाते हैं जो समय के साथ बढ़ता है।',
    },
  } satisfies Record<SupportedEmailLanguage, Record<string, string>>;

  const copy = copyByLanguage[supportedLanguage];

  const safeSupport = escapeHtml(supportEmail);
  const heroUrl = resolveHeroImageUrl(heroImageUrl);
  const html = renderCustomerEmail(
    supportedLanguage,
    'welcome',
    escapeHtml(copy.subject),
    copy.heading,
    [
      emailParagraph(copy.intro),
      heroUrl
        ? `<p style="margin:0 0 17px;"><img src="${escapeHtml(heroUrl)}" alt="${escapeHtml(heroAlt[supportedLanguage])}" width="100%" style="display:block;width:100%;max-width:514px;height:auto;border:0;border-radius:10px;"></p>`
        : '',
      emailPanel(copy.planTitle, copy.ctaIntro),
      emailButton(copy.ctaLabel, escapeHtml(ctaUrl)),
      emailParagraph(copy.milestoneIntro),
      emailList([
        copy.bulletOne,
        copy.bulletTwo,
        copy.bulletThree,
        copy.bulletFour,
      ]),
      mentionRecovery ? emailPanel(copy.recoveryTitle, copy.recoveryTip) : '',
      emailParagraph(
        `${copy.instagramMessage} <a href="${INSTAGRAM_URL}" style="color:#1857a7;">@zenlot_app</a>${supportedLanguage === 'en' ? ' on Instagram.' : supportedLanguage === 'hi' ? '।' : '.'} ${copy.instagramSafety}`,
      ),
      emailParagraph(
        `${copy.supportMessage} <a href="mailto:${safeSupport}" style="color:#1857a7;">${safeSupport}</a>.`,
      ),
    ].join(''),
  );

  return {
    subject: copy.subject,
    html,
    replyTo: supportEmail,
  };
};
