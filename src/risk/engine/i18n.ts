/**
 * Localization for engine-produced, user-facing strings (governance check
 * labels). The platform's supported languages are driven by `user.language`;
 * today that's English, French, Spanish, and Hindi, expandable over time — add a new
 * entry to `Language` and each table below to support another locale.
 *
 * Mirrors the backend's existing email i18n convention (resolve + {en, fr, es}
 * map). `rule` keys stay stable/English for logic and audit; only `message` is
 * localized.
 */

export type Language = 'en' | 'fr' | 'es' | 'hi';

const SUPPORTED_LANGUAGES: Language[] = ['en', 'fr', 'es', 'hi'];
const DEFAULT_LANGUAGE: Language = 'en';

/** Normalizes an arbitrary language string to a supported Language (fallback en). */
export function resolveLanguage(language: string | null | undefined): Language {
  const normalized = String(language ?? '')
    .trim()
    .toLowerCase();
  return (SUPPORTED_LANGUAGES as string[]).includes(normalized)
    ? (normalized as Language)
    : DEFAULT_LANGUAGE;
}

/** Plain-language governance check labels, keyed by the stable `rule` id. */
const GOVERNANCE_MESSAGES: Record<Language, Record<string, string>> = {
  en: {
    maxRiskPerTrade: 'Capital exposure per trade',
    maxPortfolioExposure: 'Total portfolio exposure after this trade',
    maxOpenTrades: 'Open trade count',
    dailyDrawdown: 'Daily drawdown',
    weeklyDrawdown: 'Weekly drawdown',
    monthlyDrawdown: 'Monthly drawdown',
    maxCorrelatedExposure: 'Combined exposure on correlated pairs',
    minRewardToRisk: 'Reward-to-risk ratio',
  },
  fr: {
    maxRiskPerTrade: 'Exposition du capital par trade',
    maxPortfolioExposure: 'Exposition totale du portefeuille après ce trade',
    maxOpenTrades: 'Nombre de trades ouverts',
    dailyDrawdown: 'Drawdown quotidien',
    weeklyDrawdown: 'Drawdown hebdomadaire',
    monthlyDrawdown: 'Drawdown mensuel',
    maxCorrelatedExposure: 'Exposition combinée sur les paires corrélées',
    minRewardToRisk: 'Ratio rendement/risque',
  },
  es: {
    maxRiskPerTrade: 'Exposición de capital por operación',
    maxPortfolioExposure: 'Exposición total de la cartera tras esta operación',
    maxOpenTrades: 'Número de operaciones abiertas',
    dailyDrawdown: 'Drawdown diario',
    weeklyDrawdown: 'Drawdown semanal',
    monthlyDrawdown: 'Drawdown mensual',
    maxCorrelatedExposure: 'Exposición combinada en pares correlacionados',
    minRewardToRisk: 'Relación recompensa-riesgo',
  },
  // Conversational Hindi; trading terms as Indian traders say them (SCRUM-90).
  hi: {
    maxRiskPerTrade: 'हर ट्रेड पर कैपिटल एक्सपोज़र',
    maxPortfolioExposure: 'इस ट्रेड के बाद पोर्टफ़ोलियो का कुल एक्सपोज़र',
    maxOpenTrades: 'खुले ट्रेड की संख्या',
    dailyDrawdown: 'डेली ड्रॉडाउन',
    weeklyDrawdown: 'वीकली ड्रॉडाउन',
    monthlyDrawdown: 'मंथली ड्रॉडाउन',
    maxCorrelatedExposure: 'कोरिलेटेड पेयर्स पर कुल एक्सपोज़र',
    minRewardToRisk: 'रिवॉर्ड-टू-रिस्क रेशियो',
  },
};

/** Localized label for a governance rule, falling back to English then the key. */
export function governanceMessage(rule: string, language: Language): string {
  return (
    GOVERNANCE_MESSAGES[language]?.[rule] ??
    GOVERNANCE_MESSAGES[DEFAULT_LANGUAGE][rule] ??
    rule
  );
}
