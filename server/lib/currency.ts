import config from 'config';
import debugLib from 'debug';
import {
  difference,
  get,
  groupBy,
  has,
  isNaN,
  isNil,
  keys,
  mapValues,
  merge,
  round,
  set,
  uniq,
  zipObject,
} from 'lodash';
import moment from 'moment';

import {
  currencyFormats,
  SUPPORTED_CURRENCIES,
  SupportedCurrency,
  ZERO_DECIMAL_CURRENCIES,
} from '../constants/currencies';
import models, { Op } from '../models';

import cache from './cache';
import logger from './logger';
import { reportErrorToSentry, reportMessageToSentry } from './sentry';
import { parseToBoolean } from './utils';

const debug = debugLib('currency');

/**
 * An helper to get a date key for the FX rate map
 */
export function getDate(date?: string | Date): string;
export function getDate(date: string | Date = 'latest'): string | undefined {
  if (typeof date === 'string') {
    return date;
  } else if ((date as Partial<Date>).getFullYear) {
    return moment(date).utc().format('YYYY-MM-DD');
  }
}

export function formatCurrency(currency: string, value: number): string {
  const _currency = currency.toUpperCase();
  const currencyStr = currencyFormats[_currency as keyof typeof currencyFormats];

  if (!currencyStr) {
    return `${value} ${_currency}`;
  }
  return currencyStr.concat(value as unknown as string);
}

const showFixerWarning = () => {
  if (!get(config, 'fixer.accessKey')) {
    if (['staging', 'production'].includes(config.env as string) || parseToBoolean(get(config, 'fixer.disableMock'))) {
      const logFn = config.env === 'production' ? logger.warn : logger.info; // In prod, having no Fixer API would be problematic as our FX rates would quickly become outdated
      logFn('Fixer API is not configured, lib/currency will fallback to DB values');
    } else {
      logger.info('Fixer API is not configured, lib/currency will always return 1.1');
    }
  }
};

// Show fixer warning when booting the APP
showFixerWarning();

type ResultCurrencyMap = { [currency in SupportedCurrency]?: number };

export const getRatesFromDb = async (
  fromCurrency: SupportedCurrency,
  toCurrencies: SupportedCurrency[],
  date: string | Date = 'latest',
): Promise<ResultCurrencyMap> => {
  // TODO: This function is a bit messy, refactor it

  const hasOnlyOneCurrency = toCurrencies.length === 1;
  let isInverted = false;
  if (!isSupportedCurrency(fromCurrency)) {
    isInverted = true;
    if (!hasOnlyOneCurrency || !isSupportedCurrency(toCurrencies[0])) {
      // Can only convert *currency* -> *one of the supported currency* at the moment (so we don't support multiple targets)
      logger.warn(
        `getRatesFromDb: Tried to convert ${fromCurrency} to ${toCurrencies.join(', ')}, which is not supported `,
      );
      throw new Error(
        'We are not able to fetch some currencies FX rate at the moment, some statistics may be unavailable',
      );
    }
  }

  // Fetch rates
  const [from, to] = isInverted ? [toCurrencies[0], [fromCurrency]] : [fromCurrency, toCurrencies];
  const allRates = await models.UsdExchangeRate.getMany(from, to, date);
  const result: ResultCurrencyMap = {};
  let missingCurrencies: SupportedCurrency[];
  if (isInverted) {
    allRates.forEach(rate => (result[from] = 1 / rate.rate));
  } else {
    allRates.forEach(rate => (result[rate.to as SupportedCurrency] = rate.rate));
  }

  // Make sure we got all currencies
  missingCurrencies = toCurrencies.filter(currency => !has(result, currency));
  if (missingCurrencies.length > 0) {
    // When doing 1 on 1 conversion with supported currencies, try to fetch the opposite if it fails
    if (
      !isInverted &&
      hasOnlyOneCurrency &&
      isSupportedCurrency(toCurrencies[0]) &&
      isSupportedCurrency(fromCurrency)
    ) {
      const usdRates = await models.UsdExchangeRate.getMany(toCurrencies[0], [fromCurrency], date);
      if (usdRates[0]) {
        result[toCurrencies[0]] = 1 / usdRates[0].rate;
        missingCurrencies = [];
      }
    }

    // If some currencies are still missing, we have no choice but to throw an error
    if (missingCurrencies.length > 0) {
      logger.error(`FX rate error: missing currencies in UsdExchangeRate: ${missingCurrencies.join(', ')}`);
      reportMessageToSentry('FX rate error: missing currencies in UsdExchangeRate', {
        extra: { fromCurrency, toCurrencies, missingCurrencies },
      });
      throw new Error(
        'We are not able to fetch the currency FX rates for some currencies at the moment, some statistics may be unavailable',
      );
    }
  }

  return result;
};

const LATEST_USD_RATES_CACHE_KEY = 'fx-latest-usd-rates';
const LATEST_USD_RATES_TTL = 60 * 60; // 1 hour
// After a failed USD request, callers go straight to the request for their pair for a while: during a Fixer outage,
// trying the USD request first on every lookup would double the requests
const LATEST_USD_RATES_FAILED_CACHE_KEY = 'fx-latest-usd-rates-failed';
const LATEST_USD_RATES_FAILED_TTL = 5 * 60; // 5 minutes
// A stored rate older than this before the requested date is stale: the daily job (about 05:00 UTC) missed a day.
// For a bare date (end of that day), only a rate recorded on that day passes; the 2 extra hours allow for a late job.
const PAST_RATE_MAX_AGE_HOURS = 26;

/**
 * One request to Fixer. Throws when Fixer answers with an error: the caller decides on the fallback.
 * The access key is part of searchParams: it must never be logged or sent to Sentry.
 */
const requestFixerRates = async (
  fromCurrency: string,
  toCurrencies: readonly string[],
  date: string,
): Promise<Record<string, number>> => {
  const searchParams = new URLSearchParams();
  searchParams.append('access_key', config.fixer!.accessKey!);
  searchParams.append('base', fromCurrency);
  searchParams.append('symbols', toCurrencies.join(','));

  // Fixer doesn't support time
  const simplifiedDate = date === 'latest' ? date : date.split('T')[0];
  logger.info(`Fixer request: base=${fromCurrency} date=${simplifiedDate} symbols=${toCurrencies.length}`);
  const res = await fetch(`https://data.fixer.io/${simplifiedDate}?${searchParams.toString()}`);
  const json = await res.json();
  if (json.error) {
    // Fixer is often briefly unavailable and the caller falls back to the DB: a warning, not an error.
    reportMessageToSentry(`FX Rate query issue: ${json.error.info}`, {
      severity: 'warning',
      extra: { fromCurrency, toCurrencies, date: simplifiedDate },
    });
    throw new Error('We are unable to fetch some currencies FX rate at the moment');
  }

  const rates: Record<string, number> = {};
  keys(json.rates).forEach(to => {
    rates[to] = parseFloat(json.rates[to]);
  });
  return rates;
};

let latestUsdRatesRequest: Promise<Record<string, number>> | null = null;

/**
 * The latest rates from USD to every supported currency, shared by all the "latest" lookups: one Fixer
 * request per hour whatever the currency pairs asked. Concurrent callers share the same request.
 */
const getLatestUsdRates = (): Promise<Record<string, number>> => {
  // The whole lookup is shared, cache reads included: a caller that missed the cache while another request was in
  // flight would otherwise start a second one
  if (!latestUsdRatesRequest) {
    latestUsdRatesRequest = (async () => {
      const fromCache = await cache.get(LATEST_USD_RATES_CACHE_KEY);
      if (fromCache) {
        return fromCache;
      } else if (await cache.get(LATEST_USD_RATES_FAILED_CACHE_KEY)) {
        throw new Error('The latest USD rates request failed recently');
      }

      try {
        const rates = await requestFixerRates('USD', SUPPORTED_CURRENCIES, 'latest');
        if (keys(rates).length === 0) {
          throw new Error('Fixer returned no rates');
        }
        rates.USD = 1;
        await cache.set(LATEST_USD_RATES_CACHE_KEY, rates, LATEST_USD_RATES_TTL);
        return rates;
      } catch (error) {
        await cache.set(LATEST_USD_RATES_FAILED_CACHE_KEY, true, LATEST_USD_RATES_FAILED_TTL);
        throw error;
      }
    })().finally(() => {
      latestUsdRatesRequest = null;
    });
  }
  return latestUsdRatesRequest;
};

/** Computes the rates from `fromCurrency` to `toCurrencies` out of rates from USD. Returns null if some are missing. */
const computeRatesFromUsd = (
  usdRates: Record<string, number>,
  fromCurrency: string,
  toCurrencies: readonly string[],
): ResultCurrencyMap | null => {
  const isValid = (rate: number) => Number.isFinite(rate) && rate > 0;
  if (!isValid(usdRates[fromCurrency]) || !toCurrencies.every(to => isValid(usdRates[to]))) {
    return null;
  }
  return zipObject(
    toCurrencies,
    toCurrencies.map(to => usdRates[to] / usdRates[fromCurrency]),
  );
};

/**
 * The rates we recorded for a past date, without logging or reporting anything when some are missing.
 * Returns null when the DB doesn't have all of them.
 */
const getPastRatesFromDb = async (
  fromCurrency: string,
  toCurrencies: string[],
  date: string,
): Promise<ResultCurrencyMap | null> => {
  try {
    // Fixer's rate for a day is the one at the end of it
    const at = date.includes('T') ? new Date(date) : moment.utc(date).endOf('day').toDate();
    // `fx_rate` takes the latest rate before `at`, however old: if the daily job missed some days,
    // ask Fixer rather than use a stale rate
    const currencies = uniq([fromCurrency, ...toCurrencies]).filter(currency => currency !== 'USD');
    const recentCount = await models.UsdExchangeRate.count({
      distinct: true,
      col: 'currency',
      where: {
        currency: currencies,
        createdAt: { [Op.gt]: moment(at).subtract(PAST_RATE_MAX_AGE_HOURS, 'hours').toDate(), [Op.lte]: at },
      },
    });
    if (recentCount < currencies.length) {
      return null;
    }

    const rows = await models.UsdExchangeRate.getMany(fromCurrency, toCurrencies, at);
    const result: Record<string, number> = {};
    rows.forEach(row => (result[row.to] = row.rate));
    return toCurrencies.every(to => has(result, to)) ? result : null;
  } catch (error) {
    debug(`Unable to get past FX rates from the DB: ${(error as Error).message}`);
    return null;
  }
};

/**
 * Fetches the rates from Fixer. Past dates are served from the rates stored in the DB when possible,
 * and latest ones from a USD rates request shared by all pairs. When Fixer fails, falls back to the
 * latest rates stored in the DB, unless `fallbackToDb` is false: the job that records the rates must
 * not save stored rates again as new ones, which would hide the failure.
 */
export async function fetchFxRates(
  fromCurrency: SupportedCurrency,
  toCurrencies: SupportedCurrency[],
  date: string | Date = 'latest',
  { fallbackToDb = true }: { fallbackToDb?: boolean } = {},
): Promise<ResultCurrencyMap> {
  date = getDate(date);

  const isFutureDate = date !== 'latest' && moment(date).isAfter(moment(), 'day'); // Fixer API is not able to fetch future rates. Ideally, this function should return null when requesting a future date.
  const useFixerApi = Boolean(get(config, 'fixer.accessKey')) && !isFutureDate && !process.env.E2E_TEST;
  const isLiveEnv = ['staging', 'production'].includes(config.env as string);
  const useMockRate = !isLiveEnv && !parseToBoolean(get(config, 'fixer.disableMock'));

  if (!useFixerApi) {
    showFixerWarning();
  } else {
    const isLatest = date === 'latest' || moment.utc(date).isSame(moment.utc(), 'day');
    const isPastDate = !isLatest && moment.utc(date).isBefore(moment.utc(), 'day');

    if (isPastDate) {
      const fromDb = await getPastRatesFromDb(fromCurrency, toCurrencies, date);
      if (fromDb) {
        Object.keys(fromDb).forEach(to => {
          // `null` means no expiration: a past rate does not change
          cache.set(`${date}-${fromCurrency}-${to}`, fromDb[to as SupportedCurrency], null as unknown as number);
        });
        return fromDb;
      }
    }

    if (isLatest) {
      try {
        const computed = computeRatesFromUsd(await getLatestUsdRates(), fromCurrency, toCurrencies);
        if (computed) {
          return computed;
        }
      } catch (error) {
        logger.warn(`Unable to fetch the shared USD FX rates with Fixer API: ${(error as Error).message}`);
      }
    }

    // Try to fetch the FX rates of this pair from fixer.io
    try {
      const rates = await requestFixerRates(fromCurrency, toCurrencies, date);
      Object.keys(rates).forEach(to => {
        const cacheTtl = date === 'latest' ? 60 * 60 /* 60 minutes */ : null; /* no expiration */
        // `null` means no expiration
        cache.set(`${date}-${fromCurrency}-${to}`, rates[to], cacheTtl as number | undefined);
      });

      return rates;
    } catch (error) {
      if (useMockRate) {
        logger.info(`Unable to fetch fxRate with Fixer API: ${(error as Error).message}. Returning 1.1`);
      } else {
        logger.warn(`Unable to fetch fxRate with Fixer API: ${(error as Error).message}. Using DB fallback`);
        reportErrorToSentry(error as Error, { severity: 'warning', extra: { fromCurrency, date } });
      }
    }
  }

  if (useMockRate) {
    const ratesValues = toCurrencies.map(() => 1.1);
    return zipObject(toCurrencies, ratesValues);
  }

  if (!fallbackToDb) {
    throw new Error(`Could not fetch the FX rates of ${fromCurrency} from Fixer`);
  }

  // As a fallback, try to fetch the rates from the DB
  return getRatesFromDb(fromCurrency, toCurrencies, date);
}

export async function getFxRate(
  fromCurrency: SupportedCurrency,
  toCurrency: SupportedCurrency,
  date: string | Date = 'latest',
): Promise<number> {
  debug(`getFxRate for ${date} ${fromCurrency} -> ${toCurrency}`);
  fromCurrency = fromCurrency?.toUpperCase() as SupportedCurrency;
  toCurrency = toCurrency?.toUpperCase() as SupportedCurrency;

  if (fromCurrency === toCurrency) {
    return 1;
  } else if (!fromCurrency || !toCurrency) {
    return 1;
  } else if (!get(config, 'fixer.accessKey')) {
    if (['staging', 'production'].includes(config.env as string)) {
      throw new Error('Unable to fetch fxRate, Fixer API is not configured.');
    } else {
      return 1.1;
    }
  }

  date = getDate(date);

  const fromCache = await cache.get(`${date}-${fromCurrency}-${toCurrency}`);
  if (fromCache) {
    return fromCache;
  }

  const rates = await fetchFxRates(fromCurrency, [toCurrency], date);

  return rates[toCurrency];
}

/**
 * Same as getFxRate, but optimized to handle multiple `toCurrency`
 */
export async function getFxRates(
  fromCurrency: SupportedCurrency,
  toCurrencies: readonly SupportedCurrency[],
  date: string | Date = 'latest',
): Promise<ResultCurrencyMap> {
  fromCurrency = fromCurrency?.toUpperCase() as SupportedCurrency;
  toCurrencies = uniq(toCurrencies.map(c => c.toUpperCase())) as SupportedCurrency[];
  date = getDate(date);

  // Retrieve everything we can from the cache
  const rates: Record<string, number> = {};
  await Promise.all(
    toCurrencies.map(async currency => {
      if (currency === fromCurrency) {
        rates[fromCurrency] = 1;
      } else {
        const fromCache = await cache.get(`${date}-${fromCurrency}-${currency}`);
        if (fromCache) {
          rates[currency] = fromCache;
        }
      }
    }),
  );

  // Return directly if we have everything, fetch additional rates form Fixed/DB otherwise
  if (Object.keys(rates).length === toCurrencies.length) {
    return rates;
  } else {
    const currenciesLeftToFetch = difference(toCurrencies, Object.keys(rates)) as SupportedCurrency[];
    const missingRates = await fetchFxRates(fromCurrency, currenciesLeftToFetch, date);
    return merge(rates, missingRates);
  }
}

/**
 * @param amount in cents
 * @returns amount in cents
 */
export function convertToCurrency(
  amount: number,
  fromCurrency: SupportedCurrency,
  toCurrency: SupportedCurrency,
  date: string | Date = 'latest',
): Promise<number> {
  if (amount === 0) {
    return Promise.resolve(0);
  }
  if (fromCurrency === toCurrency) {
    return Promise.resolve(amount);
  }
  if (!fromCurrency || !toCurrency) {
    return Promise.resolve(amount);
  }

  return getFxRate(fromCurrency, toCurrency, date).then(fxrate => {
    const isNegative = amount < 0;
    const rounded = roundCentsAmount(fxrate * amount, toCurrency);
    const minAmount = isZeroDecimalCurrency(toCurrency) ? 100 : 1; // Converting an amount can never result in 0
    const result = Math.max(minAmount, Math.abs(rounded));
    return isNegative ? -result : result;
  });
}

type AmountWithCurrencyAndDate = {
  currency: SupportedCurrency;
  amount: number;
  date: Date | string;
};

/**
 * The goal of this function is to return the sum of an array of { currency, amount, date }
 * to one total amount in the given currency
 * @param {*} array [ { currency, amount[, date] }]
 */
export function reduceArrayToCurrency(
  array: AmountWithCurrencyAndDate[],
  currency: SupportedCurrency,
): Promise<number> {
  return Promise.all(array.map(entry => convertToCurrency(entry.amount, entry.currency, currency, entry.date))).then(
    arrayInBaseCurrency => {
      return arrayInBaseCurrency.reduce((accumulator, amount) => accumulator + amount, 0);
    },
  );
}

export type LoadFxRateRequest = {
  fromCurrency: SupportedCurrency;
  toCurrency: SupportedCurrency;
  date?: string;
};

type LoadFxRateResultMap = {
  [date: string | 'latest']: { [fromCurrency in SupportedCurrency]: { [toCurrency in SupportedCurrency]: number } };
};

export const getDateKeyForFxRateMap = (date?: string | Date): 'latest' | string => {
  if (!date) {
    return 'latest';
  } else {
    return getDate(date);
  }
};

/**
 * A function to load multiple FX rates at once, optimized to avoid making too many requests.
 *
 * @returns A map of the form `{ [date]: { [fromCurrency]: { [toCurrency]: fxRate } } }`. When `date` is not set, it defaults to `latest`.
 */
export const loadFxRatesMap = async (requests: ReadonlyArray<LoadFxRateRequest>): Promise<LoadFxRateResultMap> => {
  // Group requests by date: { [date]: requests }
  const requestsByDate = groupBy(requests, request => getDateKeyForFxRateMap(request.date));

  // Group each date's requests by fromCurrency: { [date]: { [fromCurrency]: requests } }
  const groupedByDateAndFromCurrency = mapValues(requestsByDate, requests => groupBy(requests, 'fromCurrency'));

  // Fetch FX rates
  const result: LoadFxRateResultMap = {};
  for (const [dateStr, requestsByCurrency] of Object.entries(groupedByDateAndFromCurrency)) {
    for (const [fromCurrency, requests] of Object.entries(requestsByCurrency)) {
      const toCurrencies = uniq(requests.map(request => request.toCurrency));
      const fxRates = await getFxRates(fromCurrency as SupportedCurrency, toCurrencies, dateStr);
      set(result, [dateStr, fromCurrency], fxRates);
    }
  }

  return result;
};

/**
 * Checks if the given currency satisfies the `SUPPORTED_CURRENCIES` list.
 */
export const isSupportedCurrency = (value: string): boolean => {
  return Boolean(value && SUPPORTED_CURRENCIES.includes(value as SupportedCurrency));
};

/**
 * Converts a float amount to cents. Also takes care of rounding the number
 * to avoid floating numbers issues like `0.29 * 100 === 28.999999999999996`
 */
export function floatAmountToCents(floatAmount: number) {
  return Math.round(floatAmount * 100);
}

/**
 * Converts a cents amount to a float amount.
 */
export const centsAmountToFloat = (amount: number) => {
  if (isNaN(amount) || isNil(amount)) {
    return null;
  } else {
    return round(amount / 100, 2);
  }
};

export const isZeroDecimalCurrency = (currency: string) => {
  return (ZERO_DECIMAL_CURRENCIES as readonly string[]).includes(currency?.toUpperCase());
};

export const getDefaultCurrencyPrecision = (currency: string) => {
  if (isZeroDecimalCurrency(currency?.toUpperCase())) {
    return 0;
  } else {
    return 2;
  }
};

/**
 * Rounds a cents amount to the nearest unit. Useful when calculating percentage-based amounts,
 * to make sure that zero-decimal currencies are rounded to the nearest 100.
 *
 * @example roundCentsAmount(1234, 'USD') => 1234
 * @example roundCentsAmount(1234, 'JPY') => 1200
 */
export const roundCentsAmount = (amountInCents: number, currency: SupportedCurrency) => {
  const roundDigits = isZeroDecimalCurrency(currency) ? -2 : 0;
  return round(amountInCents, roundDigits);
};
