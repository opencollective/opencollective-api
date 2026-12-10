import DataLoader from 'dataloader';

import { SupportedCurrency } from '../../constants/currencies';
import { getDateKeyForFxRateMap, getFxRate, loadFxRatesMap, roundCentsAmount } from '../../lib/currency';

interface CurrencyFxRateRequest {
  fromCurrency: SupportedCurrency;
  toCurrency: SupportedCurrency;
  date?: string;
}

export const generateFxRateLoader = (): DataLoader<CurrencyFxRateRequest, number> => {
  return new DataLoader(
    async (requestedCurrencies: readonly CurrencyFxRateRequest[]) => {
      const fxRates = await loadFxRatesMap(requestedCurrencies);
      return requestedCurrencies.map(
        request => fxRates[getDateKeyForFxRateMap(request.date)][request.fromCurrency][request.toCurrency],
      );
    },
    {
      // Since the argument is an object, we need a custom serializer to be able to use it in the cache
      cacheKeyFn: arg => {
        return `${arg.fromCurrency}-${arg.toCurrency}-${getDateKeyForFxRateMap(arg.date)}`;
      },
    },
  );
};

/**
 * Request-scoped memoization of `getFxRate` (latest rate, from the cache or the Fixer API), so that
 * resolvers converting the same currency pair several times in a request only look it up once.
 */
export const generateCachedFxRateLoader = (): DataLoader<
  Pick<CurrencyFxRateRequest, 'fromCurrency' | 'toCurrency'>,
  number
> => {
  return new DataLoader(
    async requests => Promise.all(requests.map(request => getFxRate(request.fromCurrency, request.toCurrency))),
    { cacheKeyFn: arg => `${arg.fromCurrency}-${arg.toCurrency}` },
  );
};

export type ConvertToCurrencyArgs = {
  amount: number;
  fromCurrency: SupportedCurrency;
  toCurrency: SupportedCurrency;
};

export const generateConvertToCurrencyLoader = (): DataLoader<ConvertToCurrencyArgs, number> => {
  return new DataLoader(
    async (requestedConversions: readonly ConvertToCurrencyArgs[]) => {
      const fxRates = await loadFxRatesMap(requestedConversions);
      return requestedConversions.map(request => {
        return roundCentsAmount(
          fxRates['latest'][request.fromCurrency][request.toCurrency] * request.amount,
          request.toCurrency,
        );
      });
    },
    {
      // Since the argument is an object, we need a custom serializer to be able to use it in the cache
      cacheKeyFn: arg => `${arg.amount}-${arg.fromCurrency}-${arg.toCurrency}`,
    },
  );
};
