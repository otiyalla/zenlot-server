interface CalculatedRate {
  /** Pairs to fetch instead, in order. */
  legs: { base: string; quote: string }[];
  combine: (prices: number[]) => number;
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
