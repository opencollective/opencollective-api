import type express from 'express';
import { GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLObjectType } from 'graphql';

import type { BlockedAccountOutcome } from '../../../lib/moderation/blocked-accounts';
import { canSeePrivateAccount } from '../../../lib/private-accounts';
import { GraphQLAccount } from '../interface/Account';

const count = (description: string) => ({ type: new GraphQLNonNull(GraphQLInt), description });

const GraphQLBlockedAccountOutcome = new GraphQLObjectType<BlockedAccountOutcome, express.Request>({
  name: 'BlockedAccountOutcome',
  description: 'What blocking did to the contributions and cards of one blocked account',
  fields: () => ({
    account: { type: new GraphQLNonNull(GraphQLAccount) },
    pausedPaypalSubscriptionsCount: count('PayPal subscriptions of the account that were paused'),
    failedPaypalSubscriptionsCount: count('PayPal subscriptions of the account that could not be paused, still active'),
    frozenVirtualCardsCount: count('Virtual cards of the account that were frozen'),
    failedVirtualCardsCount: count('Virtual cards of the account that could not be frozen'),
  }),
});

const sum = (outcomes: BlockedAccountOutcome[], key: Exclude<keyof BlockedAccountOutcome, 'account'>) =>
  outcomes.reduce((total, outcome) => total + outcome[key], 0);

export const GraphQLBlockAccountForHostResult = new GraphQLObjectType<BlockedAccountOutcome[], express.Request>({
  name: 'BlockAccountForHostResult',
  description: 'The result of blocking an account for a fiscal host',
  fields: () => ({
    accounts: {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLBlockedAccountOutcome))),
      description: 'The blocked accounts that the user can see',
      extensions: { cost: { listSize: 50 } },
      async resolve(outcomes, _, req) {
        const visible = await Promise.all(outcomes.map(outcome => canSeePrivateAccount(req, outcome.account)));
        return outcomes.filter((_, index) => visible[index]);
      },
    },
    pausedPaypalSubscriptionsCount: {
      ...count('PayPal subscriptions that were paused, among all the blocked accounts'),
      resolve: outcomes => sum(outcomes, 'pausedPaypalSubscriptionsCount'),
    },
    failedPaypalSubscriptionsCount: {
      ...count('PayPal subscriptions that could not be paused, among all the blocked accounts. They are still active.'),
      resolve: outcomes => sum(outcomes, 'failedPaypalSubscriptionsCount'),
    },
    frozenVirtualCardsCount: {
      ...count('Virtual cards that were frozen, among all the blocked accounts'),
      resolve: outcomes => sum(outcomes, 'frozenVirtualCardsCount'),
    },
    failedVirtualCardsCount: {
      ...count('Virtual cards that could not be frozen, among all the blocked accounts'),
      resolve: outcomes => sum(outcomes, 'failedVirtualCardsCount'),
    },
  }),
});
