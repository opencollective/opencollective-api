import { randAmount, randNumber } from './fake-data';

const fakeGraphQLExchangeRateInput = (values = {}) => {
  return {
    source: 'WISE',
    fromCurrency: 'EUR',
    toCurrency: 'USD',
    value: randNumber(0.01, 2),
    date: '2020-01-01T00:00:00Z',
    ...values,
  };
};

export const fakeGraphQLAmountInput = (
  values: { exchangeRate?: Record<string, unknown>; [key: string]: unknown } = {},
) => {
  return {
    value: randAmount(),
    currency: 'USD',
    ...values,
    exchangeRate: values['exchangeRate'] ? fakeGraphQLExchangeRateInput(values['exchangeRate']) : null,
  };
};
