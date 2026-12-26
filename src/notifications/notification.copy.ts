import { resolveSupportedLanguage } from '../utils/locale.util';

import {
  NotificationCategory,
  NotificationContent,
  NotificationLocale,
} from './notification.types';

/**
 * Notification copy (en + fr + es + hi).
 *
 * Hindi is conversational, with trading terms as Indian traders say them
 * (SCRUM-90).
 *
 * Tone guide — this is a trading-psychology product, not a casino. The trader's
 * money and discipline are on the line, so:
 *  - Wins are acknowledged calmly (no confetti, no "🚀 to the moon"), because
 *    over-celebrating wins trains the same dopamine loop that hurts traders.
 *  - Losses, drawdown and governance breaches are framed as protective and
 *    supportive — "your risk system did its job" — never punitive or shaming.
 *  - Reminders are gentle invitations, not nags.
 *  - Emoji are used sparingly and inclusively (no gendered/skin-toned emoji);
 *    a single calm marker at most, and never on loss/breach copy.
 *
 * Every string is provided in all supported locales. `localize` falls back to
 * 'en' for unknown locales (mirrors the app's i18n enableFallback behaviour).
 */

// Shared with the email templates so both surfaces resolve a language tag the
// same way: primary subtag only, so 'es-419' is Spanish but 'est' is not.
const resolveLocale = (locale?: string): NotificationLocale =>
  resolveSupportedLanguage(locale);

// Notification body shown in the tray; kept short so it reads well collapsed.
const COACHING_BODY_MAX = 220;
// Full coaching carried in the data payload (re-surfaced on tap). Capped in
// UTF-8 bytes, not characters, to stay well under the ~4KB APNs/FCM push payload
// limit: a Devanagari character takes 3 bytes, so 2,500 Hindi characters would
// overflow it (SCRUM-90). ASCII text keeps its 2,500-character cap.
const COACHING_DATA_MAX_BYTES = 2500;
// Budget for the whole serialized title + body + data that Expo turns into the
// APNs/FCM message. APNs allows 4,096 bytes in total, so about 1KB is left for
// Expo's own envelope (aps, sound, channel and project ids). JSON escaping of
// quotes, backslashes and control characters counts against this too, which is
// why the raw coaching byte cap alone is not enough.
export const PUSH_CONTENT_MAX_BYTES = 3000;

/**
 * Lightweight markdown/whitespace cleanup for notification surfaces. The coach
 * model is prompted for plain text but output is non-deterministic, so we strip
 * the tokens it actually emits (mirrors the client's stripMarkdown) and collapse
 * whitespace into a single line suitable for a notification.
 */
const toPlainText = (input: string): string =>
  input
    .replace(/```[^\n]*\n?/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

const truncate = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

const utf8Length = (text: string): number => Buffer.byteLength(text, 'utf8');

/** Like truncate, but the result (with its ellipsis) fits in `maxBytes` of UTF-8. */
export const truncateUtf8 = (text: string, maxBytes: number): string => {
  if (utf8Length(text) <= maxBytes) return text;
  const ellipsis = '…';
  const budget = maxBytes - utf8Length(ellipsis);
  let end = 0;
  let used = 0;
  // Walk whole code points so a surrogate pair is never split.
  for (const char of text) {
    const size = utf8Length(char);
    if (used + size > budget) break;
    used += size;
    end += char.length;
  }
  return `${text.slice(0, end).trimEnd()}${ellipsis}`;
};

/** UTF-8 size of the push fields as they are serialized onto the wire. */
export const serializedPushBytes = (
  content: Pick<NotificationContent, 'title' | 'body' | 'data'>,
): number =>
  utf8Length(
    JSON.stringify({
      title: content.title,
      body: content.body,
      data: content.data,
    }),
  );

/**
 * Adds the coaching text to `data` so the serialized title, body and data stay
 * within PUSH_CONTENT_MAX_BYTES. Identifiers in `data` are never touched; only
 * the coaching text is shortened, at whole code points, with an ellipsis. If
 * not even an ellipsis fits, the coaching key is left out and the app falls
 * back to loading the coaching on tap.
 */
export const withCoachingWithinBudget = (
  title: string,
  body: string,
  data: Record<string, string>,
  coaching: string,
): Record<string, string> => {
  const withText = (text: string) => ({ ...data, coaching: text });
  const fits = (text: string) =>
    serializedPushBytes({ title, body, data: withText(text) }) <=
    PUSH_CONTENT_MAX_BYTES;

  const capped = truncateUtf8(coaching, COACHING_DATA_MAX_BYTES);
  if (fits(capped)) return withText(capped);

  const chars = Array.from(coaching);
  const cut = (n: number) => `${chars.slice(0, n).join('').trimEnd()}…`;
  if (!fits(cut(0))) return data;

  // Largest prefix that fits; the raw cap above already failed, so search
  // below it.
  let low = 0;
  let high = Array.from(capped).length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(cut(mid))) low = mid;
    else high = mid - 1;
  }
  return withText(cut(low));
};

/** Formats a signed money amount, e.g. +$123.45 / -€80.00. */
export const formatSignedAmount = (
  amount: number,
  currency: string,
  locale: NotificationLocale,
): string => {
  const code = (currency || 'USD').toUpperCase();
  const intlLocale =
    locale === 'fr'
      ? 'fr-FR'
      : locale === 'es'
        ? 'es-ES'
        : locale === 'hi'
          ? // Indian lakh/crore grouping with Western digits, as the app shows it.
            'hi-IN-u-nu-latn'
          : 'en-US';
  try {
    const formatted = new Intl.NumberFormat(intlLocale, {
      style: 'currency',
      currency: code,
      signDisplay: 'always',
    }).format(amount);
    return formatted;
  } catch {
    // Unknown currency code — fall back to a plain signed number with the code.
    const sign = amount >= 0 ? '+' : '-';
    return `${sign}${Math.abs(amount).toFixed(2)} ${code}`;
  }
};

export interface TradeClosedCopyInput {
  symbol: string;
  pnl: number;
  accountCurrency: string;
  /** 'reached_tp' | 'reached_sl' — drives profit/loss framing. */
  closedReason: string;
}

/** "EURUSD closed in profit +$123.45" — calm, factual. */
export function buildTradeClosedContent(
  input: TradeClosedCopyInput,
  rawLocale: string | undefined,
  data: Record<string, string>,
): NotificationContent {
  const locale = resolveLocale(rawLocale);
  const isProfit = input.pnl >= 0;
  const symbol = input.symbol.toUpperCase();
  const amount = formatSignedAmount(input.pnl, input.accountCurrency, locale);

  const copy = {
    en: {
      profitTitle: `${symbol} hit your target`,
      lossTitle: `${symbol} hit your stop`,
      profitBody: `Closed in profit ${amount}. Logged to your journal — note what worked.`,
      lossBody: `Closed at your stop ${amount}. Your plan capped the loss — that's the system working.`,
    },
    fr: {
      profitTitle: `${symbol} a atteint votre objectif`,
      lossTitle: `${symbol} a atteint votre stop`,
      profitBody: `Clôturé en profit ${amount}. Enregistré dans votre journal — notez ce qui a marché.`,
      lossBody: `Clôturé au stop ${amount}. Votre plan a limité la perte — c'est le système qui fonctionne.`,
    },
    es: {
      profitTitle: `${symbol} alcanzó tu objetivo`,
      lossTitle: `${symbol} alcanzó tu stop`,
      profitBody: `Cerrada en ganancia ${amount}. Registrado en tu diario — anota qué funcionó.`,
      lossBody: `Cerrada en tu stop ${amount}. Tu plan limitó la pérdida — eso es el sistema funcionando.`,
    },
    hi: {
      profitTitle: `${symbol} आपके टारगेट तक पहुँचा`,
      lossTitle: `${symbol} आपके स्टॉप तक पहुँचा`,
      profitBody: `प्रॉफ़िट में बंद ${amount}। आपके जर्नल में दर्ज हो गया — लिख लें कि क्या काम आया।`,
      lossBody: `आपके स्टॉप पर बंद ${amount}। आपके प्लान ने नुकसान सीमित रखा — यही सिस्टम का काम है।`,
    },
  }[locale];

  return {
    category: NotificationCategory.TradeClosed,
    urgency: 'urgent',
    title: isProfit ? copy.profitTitle : copy.lossTitle,
    body: isProfit ? copy.profitBody : copy.lossBody,
    data,
  };
}

/**
 * AI coaching ready — gentle, invites reflection.
 *
 * The coaching text itself is the most useful payload: it becomes the
 * notification body (so the trader can read it straight from the tray, where it
 * persists — unlike the ephemeral in-app toast) and the full text also rides in
 * `data.coaching` so a tap can re-surface all of it. When no coaching text is
 * available we fall back to the generic "your coaching is ready" prompt.
 */
export function buildCoachingReadyContent(
  symbol: string | undefined,
  coaching: string | undefined,
  rawLocale: string | undefined,
  data: Record<string, string>,
): NotificationContent {
  const locale = resolveLocale(rawLocale);
  const sym = symbol?.toUpperCase();
  const plain = coaching ? toPlainText(coaching) : '';
  const copy = {
    en: {
      title: 'Your coaching is ready',
      fallback: sym
        ? `A few reflections on your ${sym} trade are waiting. Take a look when you have a moment.`
        : 'A few reflections on your latest trade are waiting. Take a look when you have a moment.',
    },
    fr: {
      title: 'Votre coaching est prêt',
      fallback: sym
        ? `Quelques réflexions sur votre trade ${sym} vous attendent. Jetez-y un œil dès que possible.`
        : 'Quelques réflexions sur votre dernier trade vous attendent. Jetez-y un œil dès que possible.',
    },
    es: {
      title: 'Tu coaching está listo',
      fallback: sym
        ? `Algunas reflexiones sobre tu operación de ${sym} te esperan. Échales un vistazo cuando tengas un momento.`
        : 'Algunas reflexiones sobre tu última operación te esperan. Échales un vistazo cuando tengas un momento.',
    },
    hi: {
      title: 'आपकी कोचिंग तैयार है',
      fallback: sym
        ? `आपके ${sym} ट्रेड पर कुछ बातें आपका इंतज़ार कर रही हैं। समय मिले तो एक नज़र डालें।`
        : 'आपके पिछले ट्रेड पर कुछ बातें आपका इंतज़ार कर रही हैं। समय मिले तो एक नज़र डालें।',
    },
  }[locale];

  const body = plain ? truncate(plain, COACHING_BODY_MAX) : copy.fallback;
  return {
    category: NotificationCategory.CoachingReady,
    urgency: 'gentle',
    title: copy.title,
    body,
    data: plain
      ? withCoachingWithinBudget(copy.title, body, data, plain)
      : data,
  };
}

export type DrawdownPeriod = 'daily' | 'weekly' | 'monthly';

/** Drawdown circuit breaker tripped — protective framing, never alarmist. */
export function buildDrawdownAlertContent(
  period: DrawdownPeriod,
  rawLocale: string | undefined,
  data: Record<string, string>,
): NotificationContent {
  const locale = resolveLocale(rawLocale);
  const periodWord = {
    en: { daily: 'daily', weekly: 'weekly', monthly: 'monthly' },
    fr: { daily: 'journalière', weekly: 'hebdomadaire', monthly: 'mensuelle' },
    es: { daily: 'diario', weekly: 'semanal', monthly: 'mensual' },
    hi: { daily: 'डेली', weekly: 'वीकली', monthly: 'मंथली' },
  }[locale][period];

  const copy = {
    en: {
      title: `Your ${periodWord} risk limit was reached`,
      body: `Your circuit breaker did its job and flagged the ${periodWord} drawdown. Consider stepping back and reviewing before the next trade.`,
    },
    fr: {
      title: `Votre limite de risque ${periodWord} est atteinte`,
      body: `Votre coupe-circuit a fait son travail et a signalé le drawdown ${periodWord}. Pensez à faire une pause et à revoir votre plan avant le prochain trade.`,
    },
    es: {
      title: `Se alcanzó tu límite de riesgo ${periodWord}`,
      body: `Tu límite automático hizo su trabajo y marcó el drawdown ${periodWord}. Considera hacer una pausa y revisar tu plan antes de la próxima operación.`,
    },
    hi: {
      title: `आपकी ${periodWord} रिस्क लिमिट पूरी हो गई`,
      body: `आपके सर्किट ब्रेकर ने अपना काम किया और ${periodWord} ड्रॉडाउन पर ध्यान दिलाया। अगले ट्रेड से पहले थोड़ा रुककर अपना प्लान देख लें।`,
    },
  }[locale];

  return {
    category: NotificationCategory.DrawdownAlert,
    urgency: 'urgent',
    title: copy.title,
    body: copy.body,
    data,
  };
}

/** Governance / rule violation — informative and non-judgemental. */
export function buildGovernanceAlertContent(
  symbol: string | undefined,
  rawLocale: string | undefined,
  data: Record<string, string>,
): NotificationContent {
  const locale = resolveLocale(rawLocale);
  const sym = symbol?.toUpperCase();
  const copy = {
    en: {
      title: 'A trade broke one of your rules',
      body: sym
        ? `Your ${sym} trade went against a rule you set. It's logged so you can reflect on it later — no judgement.`
        : `Your latest trade went against a rule you set. It's logged so you can reflect on it later — no judgement.`,
    },
    fr: {
      title: 'Un trade a enfreint une de vos règles',
      body: sym
        ? `Votre trade ${sym} est allé à l'encontre d'une règle que vous avez définie. C'est enregistré pour que vous puissiez y réfléchir plus tard — sans jugement.`
        : `Votre dernier trade est allé à l'encontre d'une règle que vous avez définie. C'est enregistré pour que vous puissiez y réfléchir plus tard — sans jugement.`,
    },
    es: {
      title: 'Una operación rompió una de tus reglas',
      body: sym
        ? `Tu operación de ${sym} fue en contra de una regla que estableciste. Quedó registrada para que puedas reflexionar sobre ella más tarde — sin juicios.`
        : `Tu última operación fue en contra de una regla que estableciste. Quedó registrada para que puedas reflexionar sobre ella más tarde — sin juicios.`,
    },
    hi: {
      title: 'एक ट्रेड ने आपका एक नियम तोड़ा',
      body: sym
        ? `आपका ${sym} ट्रेड आपके बनाए एक नियम के ख़िलाफ़ गया। यह दर्ज है ताकि आप बाद में इस पर सोच सकें — कोई जजमेंट नहीं।`
        : `आपका पिछला ट्रेड आपके बनाए एक नियम के ख़िलाफ़ गया। यह दर्ज है ताकि आप बाद में इस पर सोच सकें — कोई जजमेंट नहीं।`,
    },
  }[locale];

  return {
    category: NotificationCategory.GovernanceAlert,
    urgency: 'gentle',
    title: copy.title,
    body: copy.body,
    data,
  };
}

/** Journaling / discipline reminder — a gentle invitation, never a nag. */
export function buildJournalReminderContent(
  rawLocale: string | undefined,
  data: Record<string, string>,
): NotificationContent {
  const locale = resolveLocale(rawLocale);
  const copy = {
    en: {
      title: 'A moment for your journal',
      body: 'Two minutes of reflection compounds. How did your trading feel today?',
    },
    fr: {
      title: 'Un instant pour votre journal',
      body: 'Deux minutes de réflexion, ça compte. Comment s’est passé votre trading aujourd’hui ?',
    },
    es: {
      title: 'Un momento para tu diario',
      body: 'Dos minutos de reflexión se acumulan. ¿Cómo se sintió tu trading hoy?',
    },
    hi: {
      title: 'अपने जर्नल के लिए एक पल',
      body: 'दो मिनट सोचने से बड़ा फ़र्क पड़ता है। आज आपकी ट्रेडिंग कैसी रही?',
    },
  }[locale];

  return {
    category: NotificationCategory.JournalReminder,
    urgency: 'gentle',
    title: copy.title,
    body: copy.body,
    data,
  };
}

/**
 * Stable behavioral-pattern keys (mirror the engine's BehavioralPatternType).
 * Kept local so the notification layer does not depend on the evaluation engine.
 */
export type BehavioralPatternKey =
  | 'early_exit'
  | 'stop_widening'
  | 'revenge_trading'
  | 'overtrading'
  | 'rule_breaking_streak'
  | 'inconsistent_sizing'
  | 'lucky_streak'
  | 'chasing_entries'
  | 'weak_setup_bias';

/**
 * Short, calm human label for each behavioral pattern, used inside the weekly
 * review push so the copy is pattern-specific (spec 13.3) rather than generic.
 */
const PATTERN_LABEL: Record<
  NotificationLocale,
  Record<BehavioralPatternKey, string>
> = {
  en: {
    early_exit: 'exiting winners early',
    stop_widening: 'widening your stops',
    revenge_trading: 'revenge trading after losses',
    overtrading: 'overtrading',
    rule_breaking_streak: 'a streak of rule-breaking trades',
    inconsistent_sizing: 'inconsistent position sizing',
    lucky_streak: 'wins despite breaking your rules',
    chasing_entries: 'chasing entries',
    weak_setup_bias: 'a bias toward weak setups',
  },
  fr: {
    early_exit: 'la sortie anticipée des trades gagnants',
    stop_widening: "l'élargissement de vos stops",
    revenge_trading: 'le trading de revanche après les pertes',
    overtrading: 'le surtrading',
    rule_breaking_streak: 'une série de trades enfreignant vos règles',
    inconsistent_sizing: 'un dimensionnement de position incohérent',
    lucky_streak: 'des gains malgré le non-respect de vos règles',
    chasing_entries: 'la poursuite des entrées',
    weak_setup_bias: 'un penchant pour les setups faibles',
  },
  es: {
    early_exit: 'salir de las operaciones ganadoras demasiado pronto',
    stop_widening: 'ampliar tus stops',
    revenge_trading: 'operar por revancha después de las pérdidas',
    overtrading: 'sobreoperar',
    rule_breaking_streak: 'una racha de operaciones que rompen tus reglas',
    inconsistent_sizing: 'un dimensionamiento de posición inconsistente',
    lucky_streak: 'ganancias a pesar de romper tus reglas',
    chasing_entries: 'perseguir entradas',
    weak_setup_bias: 'una tendencia hacia configuraciones débiles',
  },
  hi: {
    early_exit: 'जीतते ट्रेड से जल्दी निकलना',
    stop_widening: 'स्टॉप दूर करना',
    revenge_trading: 'लॉस के बाद रिवेंज ट्रेडिंग',
    overtrading: 'ओवरट्रेडिंग',
    rule_breaking_streak: 'लगातार नियम तोड़ने वाले ट्रेड',
    inconsistent_sizing: 'पोज़िशन साइज़ में एकरूपता की कमी',
    lucky_streak: 'नियम तोड़कर भी जीतना',
    chasing_entries: 'एंट्री के पीछे भागना',
    weak_setup_bias: 'कमज़ोर सेटअप की तरफ़ झुकाव',
  },
};

/**
 * Weekly behavioral review push (spec 13.3). Calm, non-judgemental. When a
 * top-priority pattern is known the body names it specifically; otherwise it
 * falls back to the spec's generic "a new behavioral pattern was detected".
 */
export function buildBehavioralReportContent(
  topPriority: BehavioralPatternKey | null | undefined,
  rawLocale: string | undefined,
  data: Record<string, string>,
): NotificationContent {
  const locale = resolveLocale(rawLocale);
  const label =
    topPriority && PATTERN_LABEL[locale][topPriority]
      ? PATTERN_LABEL[locale][topPriority]
      : null;

  const copy = {
    en: {
      title: 'Your weekly trading review is ready',
      labelled: label
        ? `We noticed a pattern around ${label}. A few minutes of reflection now can change next week.`
        : '',
      generic:
        'A new behavioral pattern was detected. A few minutes of reflection now can change next week.',
    },
    fr: {
      title: 'Votre bilan hebdomadaire de trading est prêt',
      labelled: label
        ? `Nous avons remarqué un schéma autour de ${label}. Quelques minutes de réflexion peuvent changer la semaine prochaine.`
        : '',
      generic:
        'Un nouveau schéma comportemental a été détecté. Quelques minutes de réflexion peuvent changer la semaine prochaine.',
    },
    es: {
      title: 'Tu resumen semanal de trading está listo',
      labelled: label
        ? `Notamos un patrón relacionado con ${label}. Unos minutos de reflexión ahora pueden cambiar la próxima semana.`
        : '',
      generic:
        'Se detectó un nuevo patrón conductual. Unos minutos de reflexión ahora pueden cambiar la próxima semana.',
    },
    hi: {
      title: 'आपका हफ़्ते का ट्रेडिंग रिव्यू तैयार है',
      labelled: label
        ? `हमें ${label} से जुड़ा एक पैटर्न दिखा। अभी कुछ मिनट सोचने से अगला हफ़्ता बदल सकता है।`
        : '',
      generic:
        'एक नया बिहेवियरल पैटर्न मिला है। अभी कुछ मिनट सोचने से अगला हफ़्ता बदल सकता है।',
    },
  }[locale];

  return {
    category: NotificationCategory.BehavioralReport,
    urgency: 'gentle',
    title: copy.title,
    body: label ? copy.labelled : copy.generic,
    data,
  };
}
