import { GraphQLEnumType } from 'graphql';

import { PAYMENT_METHOD_SERVICE } from '../../../constants/paymentMethods';

export const GraphQLPaymentMethodService = new GraphQLEnumType({
  name: 'PaymentMethodService',
  values: (Object.keys(PAYMENT_METHOD_SERVICE) as Array<keyof typeof PAYMENT_METHOD_SERVICE>).reduce(
    (values, key) => ({ ...values, [key]: { value: PAYMENT_METHOD_SERVICE[key] } }),
    {},
  ),
});
