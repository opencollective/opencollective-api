import { GraphQLEnumType } from 'graphql';

import { PayoutMethodTypes } from '../../../models/PayoutMethod';

export const GraphQLPayoutMethodType = new GraphQLEnumType({
  name: 'PayoutMethodType',
  values: (Object.keys(PayoutMethodTypes) as Array<keyof typeof PayoutMethodTypes>).reduce((values, key) => {
    return { ...values, [key]: { value: PayoutMethodTypes[key] } };
  }, {}),
});
