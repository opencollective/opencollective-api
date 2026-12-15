import { GraphQLInt, GraphQLNonNull, GraphQLObjectType } from 'graphql';

import { GraphQLAccount } from '../interface/Account';

import { GraphQLHost } from './Host';

export const GraphQLPaymentReceipt = new GraphQLObjectType({
  name: 'PaymentReceipt',
  description: 'A monthly payment receipt, consolidating the contributions of an account to a host',
  fields: () => ({
    year: { type: new GraphQLNonNull(GraphQLInt) },
    month: { type: new GraphQLNonNull(GraphQLInt) },
    totalTransactions: { type: new GraphQLNonNull(GraphQLInt) },
    fromAccount: {
      type: new GraphQLNonNull(GraphQLAccount),
      resolve: (receipt, _, req) => req.loaders.Collective.byId.load(receipt.FromCollectiveId),
    },
    host: {
      type: new GraphQLNonNull(GraphQLHost),
      resolve: (receipt, _, req) => req.loaders.Collective.byId.load(receipt.HostCollectiveId),
    },
  }),
});
