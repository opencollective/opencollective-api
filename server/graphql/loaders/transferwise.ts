import DataLoader from 'dataloader';

import type { Collective } from '../../models';
import transferwise from '../../paymentProviders/transferwise';

type AvailableCurrency = { code: string; minInvoiceAmount: number };
type AvailableCurrenciesKey = { host: Collective; ignoreBlockedCurrencies: boolean };

/**
 * Wise currencies available for a host, memoized for the request. Lists of expenses resolve `host.transferwise.availableCurrencies`
 * once per expense, usually for the same few hosts: this makes it one lookup per host. Errors resolve to an empty list.
 */
export const generateTransferwiseAvailableCurrenciesLoader = (): DataLoader<
  AvailableCurrenciesKey,
  AvailableCurrency[],
  string
> =>
  new DataLoader(
    async keys =>
      Promise.all(
        keys.map(({ host, ignoreBlockedCurrencies }) =>
          transferwise.getAvailableCurrencies(host, ignoreBlockedCurrencies).catch(() => []),
        ),
      ),
    { cacheKeyFn: ({ host, ignoreBlockedCurrencies }) => `${host.id}-${ignoreBlockedCurrencies}` },
  );
