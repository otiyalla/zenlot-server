interface CalculatedRate {
  /** Pairs to fetch instead, in order. */
  legs: { base: string; quote: string }[];
  combine: (prices: number[]) => number;
}

/** Oldest price worth calculating with, or closing a trade on. */
const MAX_PRICE_AGE_MS = 5 * 60_000;
/** How far a provider's clock may run ahead of ours. */
const CLOCK_TOLERANCE_MS = 5_000;
/** Prices combined into one rate must be from about the same moment. */
const MAX_LEG_SKEW_MS = 2 * 60_000;

export function isRecentPrice(
  observedAt: number | undefined,
  now: number = Date.now(),
): observedAt is number {
  if (observedAt === undefined || !Number.isFinite(observedAt)) return false;
  const age = now - observedAt;
  return age >= -CLOCK_TOLERANCE_MS && age <= MAX_PRICE_AGE_MS;
}

export function areTogether(times: number[]): boolean {
  return Math.max(...times) - Math.min(...times) <= MAX_LEG_SKEW_MS;
}

/** Pairs our Twelve Data plan won't quote, worked out from ones it does. */
const CALCULATED_RATES = new Map<string, CalculatedRate>([
  [
    'XAUJPY',
    {
      legs: [
        { base: 'XAU', quote: 'USD' },
        { base: 'USD', quote: 'JPY' },
      ],
      combine: ([goldInUsd, usdInJpy]) => goldInUsd * usdInJpy,
    },
  ],
  [
    'CNHUSD',
    {
      legs: [{ base: 'USD', quote: 'CNH' }],
      combine: ([usdInCnh]) => 1 / usdInCnh,
    },
  ],
]);

/** How to work out a pair such as "XAUJPY", or undefined if it is quoted. */
export function calculatedRate(pair: string): CalculatedRate | undefined {
  return CALCULATED_RATES.get(pair.toUpperCase());
}
