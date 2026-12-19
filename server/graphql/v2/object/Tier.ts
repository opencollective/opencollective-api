import type { Request } from 'express';
import { GraphQLBoolean, GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';
import { GraphQLDateTime, GraphQLJSON } from 'graphql-scalars';
import { WhereOptions } from 'sequelize';

import { filterContributors } from '../../../lib/contributors';
import { EntityShortIdPrefix, isEntityMigratedToPublicId } from '../../../lib/permalink/entity-map';
import { canSeePrivateAccount } from '../../../lib/private-accounts';
import models, { type Collective, Op, type Order, type Tier } from '../../../models';
import { enforceScope } from '../../common/scope-check';
import { GraphQLContributorCollection } from '../collection/ContributorCollection';
import { GraphQLOrderCollection } from '../collection/OrderCollection';
import {
  AccountTypeToModelMapping,
  GraphQLAccountType,
  GraphQLOrderStatus,
  GraphQLTierAmountType,
  GraphQLTierInterval,
  GraphQLTierType,
} from '../enum';
import { getTierFrequencyFromInterval, GraphQLTierFrequency } from '../enum/TierFrequency';
import { idEncode, IDENTIFIER_TYPES } from '../identifiers';
import { GraphQLAccount } from '../interface/Account';
import { getCollectionArgs } from '../interface/Collection';

import { GraphQLAmount } from './Amount';
import { GraphQLTierStats } from './TierStats';

export const GraphQLTier: GraphQLObjectType = new GraphQLObjectType({
  name: 'Tier',
  description: 'Tier model',
  fields: () => {
    return {
      id: {
        type: new GraphQLNonNull(GraphQLString),
        resolve(tier) {
          if (isEntityMigratedToPublicId(EntityShortIdPrefix.Tier, tier.createdAt)) {
            return tier.publicId;
          } else {
            return idEncode(tier.id, IDENTIFIER_TYPES.TIER);
          }
        },
      },
      publicId: {
        type: new GraphQLNonNull(GraphQLString),
        description: `The resource public id (ie: ${EntityShortIdPrefix.Tier}_xxxxxxxx)`,
      },
      legacyId: {
        type: new GraphQLNonNull(GraphQLInt),
        deprecationReason: '2026-02-25: use publicId',
        resolve(tier) {
          return tier.id;
        },
      },
      account: {
        type: GraphQLAccount,
        description: 'The account this tier belongs to. Null if it was deleted or if it is private and not visible',
        async resolve(tier: Tier, _, req: Request): Promise<Collective | null> {
          const account = await req.loaders.Collective.byId.load(tier.CollectiveId);
          return account && (await canSeePrivateAccount(req, account)) ? account : null;
        },
      },
      slug: {
        type: GraphQLString,
      },
      name: {
        type: GraphQLString,
      },
      description: {
        type: GraphQLString,
      },
      longDescription: {
        type: GraphQLString,
        description: 'A long, html-formatted description.',
      },
      videoUrl: {
        type: GraphQLString,
        description: 'Link to a video (YouTube, Vimeo).',
      },
      orders: {
        description: 'Get all orders. Scope: "orders".',
        type: new GraphQLNonNull(GraphQLOrderCollection),
        args: {
          limit: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 100 },
          offset: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 0 },
          status: { type: new GraphQLList(GraphQLOrderStatus) },
        },
        async resolve(tier: Tier, args, req: Request) {
          enforceScope(req, 'orders');
          const where: WhereOptions<Order> = { TierId: tier.id };

          if (args.status && args.status.length > 0) {
            where['status'] = {
              [Op.in]: args.status,
            };
          }

          // Sorted, so that pages read with `offset` don't skip or repeat orders
          const result = await models.Order.findAndCountAll({
            where,
            order: [['id', 'ASC']],
            limit: args.limit,
            offset: args.offset,
          });

          return { nodes: result.rows, totalCount: result.count, limit: args.limit, offset: args.offset };
        },
      },
      amount: {
        type: new GraphQLNonNull(GraphQLAmount),
        resolve(tier) {
          return { value: tier.amount, currency: tier.currency };
        },
      },
      currency: {
        type: GraphQLString,
      },
      button: {
        type: GraphQLString,
      },
      goal: {
        type: new GraphQLNonNull(GraphQLAmount),
        resolve(tier) {
          return { value: tier.goal, currency: tier.currency };
        },
      },
      type: {
        type: new GraphQLNonNull(GraphQLTierType),
      },
      interval: {
        type: GraphQLTierInterval,
        deprecationReason: '2020-08-24: Please use "frequency"',
      },
      frequency: {
        type: new GraphQLNonNull(GraphQLTierFrequency),
        resolve(tier) {
          return getTierFrequencyFromInterval(tier.interval);
        },
      },
      presets: {
        type: new GraphQLList(GraphQLInt),
      },
      maxQuantity: {
        type: GraphQLInt,
      },
      availableQuantity: {
        type: GraphQLInt,
        description: 'Number of tickets available. Returns null if there is no limit.',
        resolve(tier, _, req) {
          if (!tier.maxQuantity) {
            return null;
          } else {
            return req.loaders.Tier.availableQuantity.load(tier.id);
          }
        },
      },
      customFields: {
        type: GraphQLJSON,
      },
      amountType: {
        type: new GraphQLNonNull(GraphQLTierAmountType),
      },
      minimumAmount: {
        type: new GraphQLNonNull(GraphQLAmount),
        resolve(tier) {
          return { value: tier.minimumAmount, currency: tier.currency };
        },
      },
      endsAt: {
        type: GraphQLDateTime,
      },
      invoiceTemplate: {
        type: GraphQLString,
        async resolve(tier) {
          return tier.data?.invoiceTemplate;
        },
      },
      useStandalonePage: {
        type: GraphQLBoolean,
      },
      singleTicket: {
        type: GraphQLBoolean,
        async resolve(tier) {
          return tier.data?.singleTicket;
        },
      },
      requireAddress: {
        type: new GraphQLNonNull(GraphQLBoolean),
        async resolve(tier) {
          return Boolean(tier.data?.requireAddress);
        },
      },
      contributors: {
        type: new GraphQLNonNull(GraphQLContributorCollection),
        description: 'Returns a list of all the contributors for this tier',
        args: {
          ...getCollectionArgs({ limit: 100 }),
          accountType: {
            type: GraphQLAccountType,
            description: 'Only return and count the contributors with this type of account',
          },
        },
        async resolve(tier, args, req) {
          const offset = args.offset || 0;
          const limit = args.limit || 100;
          const contributorsCache = await req.loaders.Contributors.forCollectiveId.load(tier.CollectiveId);
          const allTierContributors = contributorsCache?.tiers?.[tier.id.toString()] || [];
          const tierContributors = args.accountType
            ? allTierContributors.filter(({ type }) => type === AccountTypeToModelMapping[args.accountType])
            : allTierContributors;
          // Only return and count the contributors whose profile can be seen by the user
          const visibleContributors = await filterContributors(req, tierContributors, null);
          return {
            offset,
            limit,
            totalCount: visibleContributors.length,
            nodes: visibleContributors.slice(offset, offset + limit),
          };
        },
      },
      stats: {
        type: GraphQLTierStats,
        resolve(tier) {
          return tier;
        },
      },
    };
  },
});
