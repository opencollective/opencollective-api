import { expect } from 'chai';
import config from 'config';
import moment from 'moment';
import nock from 'nock';
import sinon, { SinonSandbox } from 'sinon';

import { SUPPORTED_CURRENCIES, SupportedCurrency } from '../../../server/constants/currencies';
import cache from '../../../server/lib/cache';
import * as CurrencyLib from '../../../server/lib/currency';
import * as SentryLib from '../../../server/lib/sentry';
import models from '../../../server/models';
import { fakeCurrencyExchangeRate } from '../../test-helpers/fake-data';
import { resetCaches, resetTestDB } from '../../utils';

describe('server/lib/currency', () => {
  let sandbox: SinonSandbox;

  before(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => sandbox.restore());

  describe('getRatesFromDb', () => {
    // To remove existing rates
    beforeEach(resetTestDB);

    it('throws if one of the currency is not found', async () => {
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'NGN' });
      await expect(CurrencyLib.getRatesFromDb('USD', ['NGN', 'EUR'])).to.be.rejectedWith(
        'We are not able to fetch the currency FX rates for some currencies at the moment',
      );
    });

    it('returns the latest values available by default', async () => {
      const expectedRates = {
        EUR: await fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR' }),
        NGN: await fakeCurrencyExchangeRate({ from: 'USD', to: 'NGN' }),
      };

      // Create some older rates to try and fool the query
      const yesterday = moment().subtract(1, 'day').toDate();
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR', createdAt: yesterday });
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'NGN', createdAt: yesterday });

      const result = await CurrencyLib.getRatesFromDb('USD', ['NGN', 'EUR']);
      expect(result.NGN).to.eq(expectedRates.NGN.rate);
      expect(result.EUR).to.eq(expectedRates.EUR.rate);
    });

    it('returns the closest values available when a date is provided', async () => {
      const now = moment().toDate();
      const oneMonthAgo = moment().subtract(1, 'month').toDate();
      const twoMonthAgo = moment().subtract(2, 'month').toDate();

      const ratesForNow = {
        EUR: await fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR', createdAt: now }),
        NGN: await fakeCurrencyExchangeRate({ from: 'USD', to: 'NGN', createdAt: now }),
      };

      const ratesFromOneMonthAgo = {
        EUR: await fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR', createdAt: oneMonthAgo }),
        NGN: await fakeCurrencyExchangeRate({ from: 'USD', to: 'NGN', createdAt: oneMonthAgo }),
      };

      // Create some older rates to try and fool the query
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR', createdAt: twoMonthAgo });
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'NGN', createdAt: twoMonthAgo });

      const resultForNow = await CurrencyLib.getRatesFromDb('USD', ['NGN', 'EUR'], now);
      expect(resultForNow.NGN).to.eq(ratesForNow.NGN.rate);
      expect(resultForNow.EUR).to.eq(ratesForNow.EUR.rate);

      const resultFromOneMonthAgo = await CurrencyLib.getRatesFromDb('USD', ['NGN', 'EUR'], oneMonthAgo);
      expect(resultFromOneMonthAgo.NGN).to.eq(ratesFromOneMonthAgo.NGN.rate);
      expect(resultFromOneMonthAgo.EUR).to.eq(ratesFromOneMonthAgo.EUR.rate);
    });

    it('with USD as the target currency', async () => {
      const usdToEurRate = await fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR' });
      const result = await CurrencyLib.getRatesFromDb('EUR', ['USD']);
      expect(result.USD).to.eq(1 / usdToEurRate.rate);
    });

    it('works with other supported currencies, computed from their USD rates', async () => {
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR', rate: 0.8 });
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'NZD', rate: 1.6 });
      const result1 = await CurrencyLib.getRatesFromDb('EUR', ['NZD']);
      expect(result1.NZD).to.be.closeTo(2, 1e-9);

      const result2 = await CurrencyLib.getRatesFromDb('NZD', ['EUR']);
      expect(result2.EUR).to.be.closeTo(0.5, 1e-9);
    });

    it('converts from an unsupported currency to a supported one', async () => {
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'BTC', rate: 2 });
      const result = await CurrencyLib.getRatesFromDb('BTC' as SupportedCurrency, ['USD']);
      expect(result).to.deep.equal({ USD: 0.5 });
    });

    it('rejects storing a rate between two currencies other than USD', async () => {
      await expect(fakeCurrencyExchangeRate({ from: 'EUR', to: 'NZD' })).to.be.rejectedWith(
        'Only rates from or to USD are stored',
      );
    });
  });

  describe('convertToCurrency', () => {
    const startDate = '2017-02-01';
    const endDate = '2017-03-01';

    before(() => {
      nock('https://data.fixer.io')
        .get(`/${startDate}`)
        .query({
          access_key: config.fixer.accessKey, // eslint-disable-line camelcase
          base: 'EUR',
          symbols: 'USD',
        })
        .reply(200, { base: 'EUR', date: startDate, rates: { USD: 1.079 } });

      nock('https://data.fixer.io')
        .get(`/${endDate}`)
        .query({
          access_key: config.fixer.accessKey, // eslint-disable-line camelcase
          base: 'EUR',
          symbols: 'USD',
        })
        .reply(200, { base: 'EUR', date: endDate, rates: { USD: 1.0533 } });

      nock('https://data.fixer.io')
        .get(`/${endDate}`)
        .query({
          access_key: config.fixer.accessKey, // eslint-disable-line camelcase
          base: 'INR',
          symbols: 'USD',
        })
        .reply(200, { base: 'INR', date: endDate, rates: { USD: 0.014962 } });
    });

    after(() => {
      nock.cleanAll();
    });

    it('converts EUR to USD', () =>
      CurrencyLib.convertToCurrency(100, 'EUR', 'USD', new Date(startDate)).then(amount =>
        expect(amount).to.equal(108),
      ));

    it('converts EUR to USD for another date', () =>
      CurrencyLib.convertToCurrency(100, 'EUR', 'USD', new Date(endDate)).then(amount => expect(amount).to.equal(105)));

    it('converts INR to USD', () =>
      CurrencyLib.convertToCurrency(1, 'INR', 'USD', new Date(endDate)).then(
        amount => expect(amount).to.equal(1), // Would be 0.014962, but currency should never be 0
      ));
  });

  describe('fetchFxRates when Fixer fails', () => {
    beforeEach(async () => {
      await resetTestDB();
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR', rate: 0.9 });
      sandbox.stub(config, 'fixer').value({ accessKey: 'fixer-secret-key', disableMock: true });
    });

    afterEach(() => nock.cleanAll());

    it('reports a warning without the access key and falls back to the DB', async () => {
      const reportMessage = sandbox.stub(SentryLib, 'reportMessageToSentry');
      const reportError = sandbox.stub(SentryLib, 'reportErrorToSentry');
      nock('https://data.fixer.io')
        .get('/latest')
        .query(true)
        .twice() // The shared USD request, then the request for the pair
        .reply(200, { success: false, error: { code: 201, info: 'You have supplied an invalid Source Currency.' } });

      const rates = await CurrencyLib.fetchFxRates('USD', ['EUR']);

      expect(rates).to.deep.eq({ EUR: 0.9 });
      expect(reportMessage.calledTwice).to.be.true;
      const [message, params] = reportMessage.firstCall.args;
      expect(message).to.eq('FX Rate query issue: You have supplied an invalid Source Currency.');
      expect(params.severity).to.eq('warning');
      expect(JSON.stringify(reportMessage.firstCall.args)).to.not.include('fixer-secret-key');
      expect(reportError.calledOnce).to.be.true;
      expect(reportError.firstCall.args[1].severity).to.eq('warning');
    });
  });

  describe('loadFxRatesMap', () => {
    before(async () => {
      sandbox.stub(config, 'fixer').value({ disableMock: true });

      await resetTestDB();
      // Old rates
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR', createdAt: '2022-01-01T00:00:00.000Z', rate: 0.9 });
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'NZD', createdAt: '2022-01-01T00:00:00.000Z', rate: 1.5 });
      // Latest rates
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR', createdAt: '2023-01-01T00:00:00.000Z', rate: 0.8 });
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'NZD', createdAt: '2023-01-01T00:00:00.000Z', rate: 1.6 });
    });

    it('returns the rates map for requested conversions', async () => {
      const ratesMap = await CurrencyLib.loadFxRatesMap([
        // Old rates
        { fromCurrency: 'USD', toCurrency: 'EUR', date: '2022-02-01T00:00:00.000Z' },
        { fromCurrency: 'USD', toCurrency: 'NZD', date: '2022-02-01T00:00:00.000Z' },
        // Latest rates
        { fromCurrency: 'USD', toCurrency: 'EUR', date: '2023-02-01T00:00:00.000Z' },
        { fromCurrency: 'USD', toCurrency: 'NZD', date: '2023-02-01T00:00:00.000Z' },
        // No date should return the latest (NOW)
        { fromCurrency: 'USD', toCurrency: 'NZD' },
      ]);

      expect(ratesMap).to.deep.equal({
        '2022-02-01T00:00:00.000Z': { USD: { EUR: 0.9, NZD: 1.5 } }, // Old rates
        '2023-02-01T00:00:00.000Z': { USD: { EUR: 0.8, NZD: 1.6 } }, // Latest rates
        latest: { USD: { NZD: 1.6 } }, // Latest rates (no date provided)
      });
    });
  });

  describe('fetchFxRates requests to Fixer', () => {
    let requests: URL[];

    const nockFixer = (path: string | RegExp, reply: (url: URL) => [number, object], times = 1) =>
      nock('https://data.fixer.io')
        .get(path)
        .query(true)
        .times(times)
        .reply((uri: string | { url: string }) => {
          const url = new URL(typeof uri === 'string' ? uri : uri.url, 'https://data.fixer.io');
          requests.push(url);
          return reply(url);
        });

    const usdRates = { USD: 1, EUR: 0.8, NZD: 1.6, GBP: 0.5 };
    const replyWithUsdRates = (url: URL): [number, object] => [
      200,
      { base: url.searchParams.get('base'), rates: usdRates },
    ];

    beforeEach(async () => {
      requests = [];
      await resetTestDB();
      await resetCaches();
      sandbox.stub(config, 'fixer').value({ accessKey: 'fixer-key', disableMock: true });
    });

    afterEach(() => nock.cleanAll());

    it('serves past dates from the DB without calling Fixer', async () => {
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR', rate: 0.8, createdAt: '2022-03-01T10:00:00.000Z' });
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'NZD', rate: 1.6, createdAt: '2022-03-01T10:00:00.000Z' });
      nockFixer(/.*/, replyWithUsdRates, 10);

      // Bare date: the rate recorded during that day. Full timestamp: the latest rate before it.
      const day = await CurrencyLib.fetchFxRates('EUR', ['NZD'], '2022-03-01');
      expect(day.NZD).to.be.closeTo(2, 1e-9);
      const timestamp = await CurrencyLib.fetchFxRates('USD', ['EUR', 'NZD'], '2022-03-02T08:00:00.000Z');
      expect(timestamp).to.deep.eq({ EUR: 0.8, NZD: 1.6 });
      expect(requests).to.have.length(0);
    });

    it('caches past rates read from the DB', async () => {
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR', rate: 0.8, createdAt: '2022-03-01T10:00:00.000Z' });
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'NZD', rate: 1.6, createdAt: '2022-03-01T10:00:00.000Z' });
      const getMany = sandbox.spy(models.UsdExchangeRate, 'getMany');

      expect(await CurrencyLib.getFxRate('EUR', 'NZD', '2022-03-01')).to.be.closeTo(2, 1e-9);
      expect(await CurrencyLib.getFxRate('EUR', 'NZD', '2022-03-01')).to.be.closeTo(2, 1e-9);
      expect(getMany.callCount).to.eq(1);
    });

    it('falls back to the Fixer historical rates when the DB has no rate for the date', async () => {
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR', rate: 0.8, createdAt: '2022-03-01T10:00:00.000Z' });
      nockFixer('/2019-01-01', url => [200, { base: url.searchParams.get('base'), rates: { NZD: 1.5 } }]);

      const rates = await CurrencyLib.fetchFxRates('EUR', ['NZD'], '2019-01-01');

      expect(rates).to.deep.eq({ NZD: 1.5 });
      expect(requests).to.have.length(1);
      expect(requests[0].searchParams.get('base')).to.eq('EUR');
    });

    it('falls back to the Fixer historical rates when the stored rates are stale', async () => {
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR', rate: 0.8, createdAt: '2022-03-01T10:00:00.000Z' });
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'NZD', rate: 1.6, createdAt: '2022-03-01T10:00:00.000Z' });
      nockFixer('/2022-03-10', url => [200, { base: url.searchParams.get('base'), rates: { NZD: 1.9 } }]);

      const rates = await CurrencyLib.fetchFxRates('EUR', ['NZD'], '2022-03-10');

      expect(rates).to.deep.eq({ NZD: 1.9 });
      expect(requests).to.have.length(1);
    });

    it('falls back to the Fixer historical rates when the daily job missed the requested day', async () => {
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR', rate: 0.8, createdAt: '2022-03-01T05:04:00.000Z' });
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'NZD', rate: 1.6, createdAt: '2022-03-01T05:04:00.000Z' });
      nockFixer('/2022-03-02', url => [200, { base: url.searchParams.get('base'), rates: { NZD: 1.9 } }]);

      const rates = await CurrencyLib.fetchFxRates('EUR', ['NZD'], '2022-03-02');

      expect(rates).to.deep.eq({ NZD: 1.9 });
      expect(requests).to.have.length(1);
    });

    it('makes one request when a lookup misses the cache while the USD request is in flight', async () => {
      nockFixer('/latest', replyWithUsdRates, 5);
      // Hold the second lookup between its cache reads until the first one is done, so it saw the cache empty
      let failureMarkerReads = 0;
      const get = cache.get;
      sandbox.stub(cache, 'get').callsFake(async (key: string) => {
        if (key === 'fx-latest-usd-rates-failed' && ++failureMarkerReads === 2) {
          await first;
        }
        return get(key);
      });

      const first = CurrencyLib.fetchFxRates('EUR', ['NZD']);
      await Promise.all([first, CurrencyLib.fetchFxRates('GBP', ['EUR'])]);

      expect(requests).to.have.length(1);
    });

    it('makes one request for the latest rates of different base currencies', async () => {
      nockFixer('/latest', replyWithUsdRates, 5);

      const eurToNzd = await CurrencyLib.fetchFxRates('EUR', ['NZD', 'GBP']);
      const gbpToEur = await CurrencyLib.fetchFxRates('GBP', ['EUR'], 'latest');
      const usdToEur = await CurrencyLib.fetchFxRates('USD', ['EUR'], moment().format('YYYY-MM-DD'));

      expect(eurToNzd.NZD).to.be.closeTo(2, 1e-9);
      expect(eurToNzd.GBP).to.be.closeTo(0.625, 1e-9);
      expect(gbpToEur.EUR).to.be.closeTo(1.6, 1e-9);
      expect(usdToEur).to.deep.eq({ EUR: 0.8 });
      expect(requests).to.have.length(1);
      expect(requests[0].searchParams.get('base')).to.eq('USD');
      expect(requests[0].searchParams.get('symbols').split(',')).to.have.length(SUPPORTED_CURRENCIES.length);
    });

    it('makes one request for concurrent latest lookups', async () => {
      nockFixer('/latest', replyWithUsdRates, 5);

      const results = await Promise.all([
        CurrencyLib.getFxRates('EUR', ['USD']),
        CurrencyLib.getFxRates('GBP', ['NZD']),
        CurrencyLib.getFxRates('NZD', ['EUR']),
        CurrencyLib.getFxRates('USD', ['GBP']),
      ]);

      expect(results.map(r => Object.values(r)[0])).to.deep.eq([1.25, 3.2, 0.5, 0.5]);
      expect(requests).to.have.length(1);
    });

    it('falls back to the request for the pair when the USD request fails', async () => {
      sandbox.stub(SentryLib, 'reportMessageToSentry');
      nockFixer(
        '/latest',
        url =>
          url.searchParams.get('base') === 'USD'
            ? [200, { success: false, error: { code: 106, info: 'No results' } }]
            : [200, { base: 'EUR', rates: { NZD: 2 } }],
        2,
      );

      const rates = await CurrencyLib.fetchFxRates('EUR', ['NZD']);

      expect(rates).to.deep.eq({ NZD: 2 });
      expect(requests.map(r => r.searchParams.get('base'))).to.deep.eq(['USD', 'EUR']);
    });

    it('skips the USD request for a while after it failed', async () => {
      sandbox.stub(SentryLib, 'reportMessageToSentry');
      nockFixer(
        '/latest',
        url =>
          url.searchParams.get('base') === 'USD'
            ? [200, { success: false, error: { code: 104, info: 'Usage limit reached' } }]
            : [200, { base: 'EUR', rates: url.searchParams.get('symbols') === 'NZD' ? { NZD: 2 } : { GBP: 0.6 } }],
        5,
      );

      expect(await CurrencyLib.fetchFxRates('EUR', ['NZD'])).to.deep.eq({ NZD: 2 });
      expect(await CurrencyLib.fetchFxRates('EUR', ['GBP'])).to.deep.eq({ GBP: 0.6 });
      expect(requests.map(r => r.searchParams.get('base'))).to.deep.eq(['USD', 'EUR', 'EUR']);
    });

    it('falls back to the request for the pair when the USD rates miss a currency', async () => {
      nockFixer(
        '/latest',
        url =>
          url.searchParams.get('base') === 'USD'
            ? [200, { base: 'USD', rates: { EUR: 0.8 } }]
            : [200, { base: 'GBP', rates: { EUR: 1.6 } }],
        2,
      );

      const rates = await CurrencyLib.fetchFxRates('GBP', ['EUR']);

      expect(rates).to.deep.eq({ EUR: 1.6 });
      expect(requests).to.have.length(2);
    });
  });

  describe('fetchFxRates without DB fallback', () => {
    beforeEach(async () => {
      await resetTestDB();
      await resetCaches();
      await fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR', rate: 0.9 });
      sandbox.stub(config, 'fixer').value({ accessKey: 'fixer-key', disableMock: true });
    });

    afterEach(() => nock.cleanAll());

    it('throws instead of returning the stored rates when Fixer fails', async () => {
      nock('https://data.fixer.io')
        .get('/latest')
        .query(true)
        .times(4) // Two lookups, each with the shared USD request then the request for the pair
        .reply(200, { success: false, error: { code: 201, info: 'You have supplied an invalid Source Currency.' } });

      await expect(CurrencyLib.fetchFxRates('USD', ['EUR'], 'latest', { fallbackToDb: false })).to.be.rejectedWith(
        'Could not fetch the FX rates of USD from Fixer',
      );
      // The default still falls back to the DB
      expect(await CurrencyLib.fetchFxRates('USD', ['EUR'])).to.deep.eq({ EUR: 0.9 });
    });
  });

  describe('roundCentsAmount', () => {
    it('leaves amounts unchanged for standard (decimal) currencies', () => {
      expect(CurrencyLib.roundCentsAmount(1234, 'USD')).to.equal(1234);
      expect(CurrencyLib.roundCentsAmount(1650, 'EUR')).to.equal(1650);
      expect(CurrencyLib.roundCentsAmount(99, 'GBP')).to.equal(99);
      expect(CurrencyLib.roundCentsAmount(0, 'USD')).to.equal(0);
    });

    it('rounds to the nearest 100 for zero-decimal currencies', () => {
      // JPY: 1650 → 1700 (rounds up)
      expect(CurrencyLib.roundCentsAmount(1650, 'JPY')).to.equal(1700);
      // JPY: 1049 → 1000 (rounds down)
      expect(CurrencyLib.roundCentsAmount(1049, 'JPY')).to.equal(1000);
      // JPY: 1050 → 1100 (rounds up, half-up behaviour from lodash round)
      expect(CurrencyLib.roundCentsAmount(1050, 'JPY')).to.equal(1100);
      // JPY: already a multiple of 100 – unchanged
      expect(CurrencyLib.roundCentsAmount(1200, 'JPY')).to.equal(1200);
      // KRW behaves the same way
      expect(CurrencyLib.roundCentsAmount(550, 'KRW')).to.equal(600);
    });

    it('rounds to the nearest 100 for all supported zero-decimal currencies', () => {
      const zeroDecimal: SupportedCurrency[] = [
        'BIF',
        'CLP',
        'DJF',
        'GNF',
        'JPY',
        'KMF',
        'KRW',
        'MGA',
        'PYG',
        'RWF',
        'UGX',
        'VND',
        'VUV',
        'XAF',
        'XOF',
        'XPF',
      ];
      for (const currency of zeroDecimal) {
        expect(CurrencyLib.roundCentsAmount(1650, currency) % 100).to.equal(
          0,
          `${currency} result should be a multiple of 100`,
        );
      }
    });
  });

  describe('floatAmountToCents', () => {
    it('multiplies by 100 and rounds to an integer', () => {
      expect(CurrencyLib.floatAmountToCents(15.5)).to.equal(1550);
      expect(CurrencyLib.floatAmountToCents(12.34)).to.equal(1234);
      expect(CurrencyLib.floatAmountToCents(0)).to.equal(0);
    });

    it('avoids float drift for common decimal values', () => {
      expect(CurrencyLib.floatAmountToCents(0.29)).to.equal(29);
      expect(0.29 * 100).to.not.equal(29);
    });

    it('rounds to the nearest cent', () => {
      expect(CurrencyLib.floatAmountToCents(15.555)).to.equal(1556);
      expect(CurrencyLib.floatAmountToCents(-12.34)).to.equal(-1234);
    });
  });

  describe('centsAmountToFloat', () => {
    it('divides by 100 and rounds to two decimal places', () => {
      expect(CurrencyLib.centsAmountToFloat(1500)).to.equal(15);
      expect(CurrencyLib.centsAmountToFloat(1234)).to.equal(12.34);
      expect(CurrencyLib.centsAmountToFloat(99)).to.equal(0.99);
    });

    it('returns null for null, undefined, or NaN', () => {
      expect(CurrencyLib.centsAmountToFloat(null)).to.equal(null);
      expect(CurrencyLib.centsAmountToFloat(undefined)).to.equal(null);
      expect(CurrencyLib.centsAmountToFloat(NaN)).to.equal(null);
    });
  });

  describe('isZeroDecimalCurrency', () => {
    it('is true for known zero-decimal currencies (case-insensitive)', () => {
      expect(CurrencyLib.isZeroDecimalCurrency('JPY')).to.equal(true);
      expect(CurrencyLib.isZeroDecimalCurrency('jpy')).to.equal(true);
      expect(CurrencyLib.isZeroDecimalCurrency('KRW')).to.equal(true);
    });

    it('is false for standard two-decimal currencies', () => {
      expect(CurrencyLib.isZeroDecimalCurrency('USD')).to.equal(false);
      expect(CurrencyLib.isZeroDecimalCurrency('EUR')).to.equal(false);
    });
  });

  describe('getDefaultCurrencyPrecision', () => {
    it('returns 0 for zero-decimal currencies', () => {
      expect(CurrencyLib.getDefaultCurrencyPrecision('JPY')).to.equal(0);
      expect(CurrencyLib.getDefaultCurrencyPrecision('jpy')).to.equal(0);
    });

    it('returns 2 for other currencies', () => {
      expect(CurrencyLib.getDefaultCurrencyPrecision('USD')).to.equal(2);
      expect(CurrencyLib.getDefaultCurrencyPrecision('eur')).to.equal(2);
    });
  });
});
