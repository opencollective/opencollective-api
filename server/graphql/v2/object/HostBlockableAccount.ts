import type express from 'express';
import { GraphQLInt, GraphQLNonNull, GraphQLObjectType } from 'graphql';

import { findPaypalSubscriptions } from '../../../lib/moderation/blocked-subscriptions';
import { findFreezableVirtualCards } from '../../../lib/moderation/blocked-virtual-cards';
import type { Collective } from '../../../models';
import { CostTier } from '../../cost/extensions';
import { GraphQLAccount } from '../interface/Account';

type HostBlockableAccount = { host: Collective; account: Collective };

export const GraphQLHostBlockableAccount = new GraphQLObjectType<HostBlockableAccount, express.Request>({
  name: 'HostBlockableAccount',
  description: 'An account that a fiscal host can block, with what blocking it can pause. Only for the host admins.',
  fields: () => ({
    account: { type: new GraphQLNonNull(GraphQLAccount) },
    activePaypalSubscriptionsCount: {
      type: new GraphQLNonNull(GraphQLInt),
      description: 'Active PayPal subscriptions of the account to the host, that blocking it can pause',
      extensions: { cost: { weight: CostTier.Query } },
      async resolve({ host, account }) {
        return account.isIncognito ? 0 : (await findPaypalSubscriptions(host.id, [account])).length;
      },
    },
    activeVirtualCardsCount: {
      type: new GraphQLNonNull(GraphQLInt),
      description: 'Virtual cards of the account issued by the host, that blocking it can freeze',
      extensions: { cost: { weight: CostTier.Query } },
      async resolve({ host, account }) {
        return (await findFreezableVirtualCards(host.id, [account])).length;
      },
    },
  }),
});
