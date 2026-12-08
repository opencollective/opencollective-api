import { GraphQLInt, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';

import INTERVALS from '../../../constants/intervals';
import { EntityShortIdPrefix, isEntityMigratedToPublicId } from '../../../lib/permalink/entity-map';
import { Tier } from '../../../models';
import { CostTier } from '../../cost/extensions';
import { idEncode, IDENTIFIER_TYPES } from '../identifiers';

import { GraphQLAmount } from './Amount';

export const GraphQLTierStats = new GraphQLObjectType({
  name: 'TierStats',
  description: 'Stats about a tier',
  fields: () => {
    return {
      id: {
        type: new GraphQLNonNull(GraphQLString),
        resolve: tier => {
          if (isEntityMigratedToPublicId(EntityShortIdPrefix.Tier, tier.createdAt)) {
            return tier.publicId;
          } else {
            return idEncode(tier.id, IDENTIFIER_TYPES.TIER);
          }
        },
      },
      publicId: {
        type: new GraphQLNonNull(GraphQLString),
        description: `The resource public id (ie: ${Tier.nanoIdPrefix}_xxxxxxxx)`,
      },
      contributorsCount: {
        description:
          'Number of distinct accounts with a non-refunded contribution or added funds on this tier (same transaction kinds as `AccountStats.contributorsCount`), or with a completed free order (free orders have no transaction)',
        type: new GraphQLNonNull(GraphQLInt),
        resolve(tier, args, req) {
          return req.loaders.Tier.contributorsCount.load(tier.id);
        },
      },
      totalAmountReceived: {
        // Batched by a loader
        extensions: { cost: { weight: CostTier.Query } },
        description: 'Total amount donated for this tier, in cents.',
        type: new GraphQLNonNull(GraphQLAmount),
        async resolve(tier, args, req) {
          const totalDonated = await req.loaders.Tier.totalDonated.load(tier.id);
          // TODO: consider making tier.currency explicitely not null in the database
          let currency = tier.currency;
          if (!currency) {
            tier.collective = tier.collective || (await req.loaders.Collective.byId.load(tier.CollectiveId));
            currency = tier.collective?.currency;
          }

          return { value: totalDonated, currency };
        },
      },
      recurringAmount: {
        // Batched by a loader
        extensions: { cost: { weight: CostTier.Query } },
        description:
          'How much money is given for this tier for each tier.interval (monthly/yearly). For flexible tiers, this amount is a monthly average of contributions amount, taking into account both yearly and monthly subscriptions.',
        type: new GraphQLNonNull(GraphQLAmount),
        async resolve(tier, args, req) {
          let value = 0;
          let currency = tier.currency;
          // TODO: consider making tier.currency explicitely not null in the database
          if (!currency) {
            tier.collective = tier.collective || (await req.loaders.Collective.byId.load(tier.CollectiveId));
            currency = tier.collective?.currency;
          }

          if (tier.interval === INTERVALS.MONTH) {
            value = await req.loaders.Tier.totalMonthlyDonations.load(tier.id);
          } else if (tier.interval === INTERVALS.YEAR) {
            value = await req.loaders.Tier.totalYearlyDonations.load(tier.id);
          } else if (tier.interval === INTERVALS.FLEXIBLE) {
            value = await req.loaders.Tier.totalRecurringDonations.load(tier.id);
          }

          return { value, currency };
        },
      },
    };
  },
});
