import type express from 'express';
import { GraphQLInterfaceType, GraphQLNonNull } from 'graphql';

import { Collective, PlatformSubscription } from '../../../models';
import type { BillingPeriod } from '../../../models/PlatformSubscription';
import { checkRemoteUserCanUseAccount, isRemoteUserRoot } from '../../common/scope-check';
import { GraphQLHostPlan } from '../object/HostPlan';
import {
  GraphQLPlatformBilling,
  GraphQLPlatformBillingPeriodInput,
  GraphQLPlatformSubscription,
} from '../object/PlatformSubscription';

export const AccountWithPlatformSubscriptionFields = {
  platformSubscription: {
    type: GraphQLPlatformSubscription,
    description: 'Returns the current platform subscription',
    async resolve(host: Collective, _: unknown, req: express.Request) {
      if (!req.remoteUser) {
        return null;
      }

      checkRemoteUserCanUseAccount(req);
      if (!req.remoteUser.isAdmin(host.id) && !isRemoteUserRoot(req)) {
        return null;
      }

      return req.loaders.PlatformSubscription.currentByCollectiveId.load(host.id);
    },
  },
  platformBilling: {
    type: GraphQLPlatformBilling,
    args: {
      billingPeriod: {
        type: GraphQLPlatformBillingPeriodInput,
      },
    },
    async resolve(host: Collective, args: { billingPeriod?: BillingPeriod }, req: express.Request) {
      if (!req.remoteUser) {
        return null;
      }

      checkRemoteUserCanUseAccount(req);
      if (!req.remoteUser.isAdmin(host.id) && !isRemoteUserRoot(req)) {
        return null;
      }

      const billingPeriod = PlatformSubscription.currentBillingPeriod();

      if (args.billingPeriod) {
        billingPeriod.year = args.billingPeriod.year;
        billingPeriod.month = args.billingPeriod.month;
      }

      return PlatformSubscription.calculateBilling(host.id, billingPeriod);
    },
  },
  legacyPlan: {
    type: new GraphQLNonNull(GraphQLHostPlan),
    resolve(account: Collective) {
      return account.getLegacyPlan();
    },
  },
};

export const GraphQLAccountWithPlatformSubscription = new GraphQLInterfaceType({
  name: 'AccountWithPlatformSubscription',
  description: 'An account that can have a Platform Subscription',
  fields: () => AccountWithPlatformSubscriptionFields,
});
