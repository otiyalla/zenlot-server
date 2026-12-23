import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance } from 'axios';
import { providerError, providerResponseError } from '../provider-error';
import {
  Currencies,
  FxMarketQuote,
  FxMarketQuoteSnapshot,
  FxQuote,
  FxRate,
} from '../interface/quote.interface';
import { areTogether, calculatedRate, isRecentPrice } from '../calculated-rate';
import { ProviderBudget } from '../../candle/util/provider-budget';

const MARKET_FX_BASE_URL = 'https://api.twelvedata.com';

type ParsedCurrencies = {
  base: string;
  quote: string;
};

type MarketFxErrorResponse = {
  code?: number;
  status?: string;
};

type MarketFxPriceResponse = {
  /** From /price. */
  price?: number | string;
  /** From /exchange_rate, with the time of the rate in seconds. */
  rate?: number | string;
  timestamp?: number;
} & MarketFxErrorResponse;

type MarketFxQuoteResponse = {
  symbol?: string;
  name?: string;
  exchange?: string;
  currency?: string;
  datetime?: string;
  timestamp?: number;
  open?: number | string;
  high?: number | string;
  low?: number | string;
  close?: number | string;
  volume?: number | string;
  previous_close?: number | string;
  change?: number | string;
  percent_change?: number | string;
  is_market_open?: boolean;
} & MarketFxErrorResponse;

@Injectable()
export class MarketFxClient implements FxQuote, FxMarketQuote {
  private readonly logger = new Logger(MarketFxClient.name);
  private marketFxClient?: AxiosInstance;
  private apiKey?: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly providerBudget: ProviderBudget,
  ) {
    this.initializeClient();
  }

  private initializeClient(): void {
    const rawApiKey = this.configService.get<string>('TWELVEDATA_API_KEY');
    this.apiKey = this.sanitizeApiKey(rawApiKey);

    if (!this.apiKey) {
      this.logger.warn('Market FX api key is required.');
      return;
    }

    this.marketFxClient = axios.create({
      baseURL: MARKET_FX_BASE_URL,
      method: 'get',
      timeout: 8000,
    });
  }

  private sanitizeApiKey(rawApiKey?: string): string | undefined {
    if (!rawApiKey) {
      return undefined;
    }

    const sanitized = rawApiKey
      .trim()
      .replace(/^['"]|['"]$/g, '')
      .replace(/;+\s*$/g, '')
      .trim();

    return sanitized || undefined;
  }

  private parseSymbols(symbols: Currencies | string): ParsedCurrencies {
    if (typeof symbols !== 'string') {
      return symbols;
    }

    const payload = symbols.trim();
    if (!payload) {
      throw new Error('Symbols payload is empty');
    }

    try {
      return JSON.parse(payload) as ParsedCurrencies;
    } catch {
      const repaired = payload
        .replace(/([{,]\s*)([A-Za-z0-9_]+)\s*:/g, '$1"$2":')
        .replace(/'/g, '"');

      return JSON.parse(repaired) as ParsedCurrencies;
    }
  }

  private formatPairSymbol({ base, quote }: ParsedCurrencies): string {
    return `${base}/${quote}`.toUpperCase();
  }

  private assertApiSuccess(data: unknown, symbol: string): void {
    if (!data || typeof data !== 'object') {
      throw new Error(`Invalid market FX response for ${symbol}`);
    }

    const payload = data as MarketFxErrorResponse;
    if (payload.status === 'error' || payload.code !== undefined) {
      throw providerResponseError(
        'Twelve Data rejected the request',
        payload.code,
      );
    }
  }

  private toNumber(value: unknown): number | undefined {
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : undefined;
    }
    if (typeof value === 'string') {
      const parsed = Number.parseFloat(value);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
  }

  private requireClient(): AxiosInstance {
    if (!this.marketFxClient || !this.apiKey) {
      throw new Error('market fx client is not initialized');
    }
    return this.marketFxClient;
  }

  private assertBudgetAvailable(): void {
    if (!this.providerBudget.canUse('twelvedata')) {
      throw new Error('TwelveData request budget is temporarily unavailable');
    }
  }

  private recordFailure(error: unknown): void {
    const rateLimited =
      axios.isAxiosError(error) && error.response?.status === 429;
    this.providerBudget.recordFailure('twelvedata', rateLimited);
  }

  async fxRate(symbols: Currencies | string): Promise<FxRate> {
    this.requireClient();
    const { base, quote } = this.parseSymbols(symbols);
    if (!base || !quote) {
      throw new Error('Both base and quote currencies are required');
    }

    const calculated = calculatedRate(`${base}${quote}`);
    if (!calculated) {
      const { price } = await this.fetchRate({ base, quote }, '/price');
      return { price };
    }

    // One at a time, so an unusable price doesn't spend a call on the next.
    const prices: number[] = [];
    const times: number[] = [];
    for (const leg of calculated.legs) {
      const { price, observedAt } = await this.fetchRate(leg, '/exchange_rate');
      if (!isRecentPrice(observedAt)) {
        throw new Error(`No recent ${leg.base}/${leg.quote} price`);
      }
      prices.push(price);
      times.push(observedAt);
    }
    if (!areTogether(times)) {
      throw new Error(`Prices for ${base}/${quote} are too far apart in time`);
    }
    // The first price may have grown too old while waiting for the second.
    const observedAt = Math.min(...times);
    if (!isRecentPrice(observedAt)) {
      throw new Error(`Prices for ${base}/${quote} are no longer recent`);
    }
    const price = calculated.combine(prices);
    if (!Number.isFinite(price) || price <= 0) {
      throw new Error(`Could not calculate a price for ${base}/${quote}`);
    }
    return { price, observedAt };
  }

  private async fetchRate(
    { base, quote }: ParsedCurrencies,
    url: '/price' | '/exchange_rate',
  ): Promise<FxRate> {
    const client = this.requireClient();
    this.assertBudgetAvailable();
    const symbol = this.formatPairSymbol({ base, quote });

    try {
      const { data } = await client<MarketFxPriceResponse>({
        url,
        params: {
          symbol,
          apikey: this.apiKey,
        },
      });

      this.assertApiSuccess(data, symbol);

      const price = this.toNumber(url === '/price' ? data.price : data.rate);
      if (price === undefined || price <= 0) {
        throw new Error(`No valid price in market FX response for ${symbol}`);
      }

      this.providerBudget.recordSuccess('twelvedata');
      const seconds = this.toNumber(data.timestamp);
      return {
        price,
        ...(seconds !== undefined ? { observedAt: seconds * 1000 } : {}),
      };
    } catch (error) {
      this.recordFailure(error);
      if (axios.isAxiosError(error) && error.response?.status === 401) {
        this.logger.error(`Market FX returned 401. Verify TWELVEDATA_API_KEY.`);
      }
      const failure = providerError(
        'Twelve Data FX rate request failed',
        error,
      );
      this.logger.error(failure.message);
      throw failure;
    }
  }

  async getMarketQuote(
    symbols: Currencies | string,
  ): Promise<FxMarketQuoteSnapshot> {
    const client = this.requireClient();
    this.assertBudgetAvailable();
    const { base, quote } = this.parseSymbols(symbols);
    if (!base || !quote) {
      throw new Error('Both base and quote currencies are required');
    }

    const pairSymbol = this.formatPairSymbol({ base, quote });

    try {
      const { data } = await client<MarketFxQuoteResponse>({
        url: '/quote',
        params: {
          symbol: pairSymbol,
          apikey: this.apiKey,
        },
      });

      this.assertApiSuccess(data, pairSymbol);

      const close = this.toNumber(data.close);
      const snapshot: FxMarketQuoteSnapshot = {
        symbol: data.symbol ?? pairSymbol,
        name: data.name,
        exchange: data.exchange,
        currency: data.currency,
        datetime: data.datetime,
        timestamp: data.timestamp,
        price: close,
        open: this.toNumber(data.open),
        high: this.toNumber(data.high),
        low: this.toNumber(data.low),
        close,
        volume: this.toNumber(data.volume),
        previousClose: this.toNumber(data.previous_close),
        change: this.toNumber(data.change),
        percentChange: this.toNumber(data.percent_change),
        isMarketOpen: data.is_market_open,
      };

      this.providerBudget.recordSuccess('twelvedata');
      return snapshot;
    } catch (error) {
      this.recordFailure(error);
      if (axios.isAxiosError(error) && error.response?.status === 401) {
        this.logger.error(`Market FX returned 401. Verify TWELVEDATA_API_KEY.`);
      }
      const failure = providerError(
        'Twelve Data market quote request failed',
        error,
      );
      this.logger.error(failure.message);
      throw failure;
    }
  }
}
