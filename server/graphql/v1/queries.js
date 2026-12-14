import { GraphQLBoolean, GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLString } from 'graphql';

import { roles } from '../../constants';
import { getConsolidatedInvoicesData } from '../../lib/pdf';
import { assertCanSeeAccount } from '../../lib/private-accounts';
import models from '../../models';
import { BadRequest, NotFound, Unauthorized } from '../errors';

import { CollectiveInterfaceType } from './CollectiveInterface';
import { TransactionInterfaceType } from './TransactionInterface';
import { InvoiceType, TierType, UserType } from './types';

const queries = {
  // Still used by the collective page
  Collective: {
    type: CollectiveInterfaceType,
    deprecationReason: '2025-07-10: Please use GraphQL V2',
    args: {
      slug: { type: GraphQLString },
      id: { type: GraphQLInt },
      throwIfMissing: {
        type: GraphQLBoolean,
        defaultValue: true,
        description: 'If false, will return null instead of an error if collective is not found',
      },
    },
    async resolve(_, args, req) {
      let collective;
      if (args.slug) {
        collective = await models.Collective.findBySlug(args.slug.toLowerCase(), null, args.throwIfMissing);
      } else if (args.id) {
        collective = await req.loaders.Collective.byId.load(args.id);
      } else {
        return new Error('Please provide a slug or an id');
      }
      if (!collective && args.throwIfMissing) {
        throw new NotFound('Collective not found');
      }
      if (collective) {
        await assertCanSeeAccount(req, collective);
      }
      return collective;
    },
  },

  // Still used by the tier page
  Tier: {
    type: TierType,
    deprecationReason: '2023-05-04: Please use GraphQL V2',
    args: {
      id: { type: new GraphQLNonNull(GraphQLInt) },
    },
    async resolve(_, args, req) {
      const tier = await models.Tier.findByPk(args.id);
      if (tier) {
        const collective = await req.loaders.Collective.byId.load(tier.CollectiveId);
        if (!collective) {
          // The tier's collective was deleted: treat the tier as not found
          return null;
        }
        await assertCanSeeAccount(req, collective);
      }
      return tier;
    },
  },

  // The user menu & main LoggedInUser query in the frontend is still based on this
  LoggedInUser: {
    type: UserType,
    deprecationReason: '2025-07-10: Please use GraphQL V2',
    resolve(_, args, req) {
      return req.remoteUser;
    },
  },

  // Still used by Dashboard > "Payment Receipts"
  allInvoices: {
    type: new GraphQLList(InvoiceType),
    deprecationReason: '2025-07-10: Please use GraphQL V2',
    args: {
      fromCollectiveSlug: { type: new GraphQLNonNull(GraphQLString) },
    },
    async resolve(_, args, req) {
      const fromCollective = await models.Collective.findOne({
        where: { slug: args.fromCollectiveSlug },
      });
      if (!fromCollective) {
        throw new NotFound('User or organization not found');
      }
      await assertCanSeeAccount(req, fromCollective);
      if (
        !req.remoteUser ||
        (!req.remoteUser.isAdminOfCollective(fromCollective) &&
          !req.remoteUser.hasRole(roles.ACCOUNTANT, fromCollective.id))
      ) {
        throw new Unauthorized("You don't have permission to access invoices for this user");
      }

      const invoices = await getConsolidatedInvoicesData(fromCollective);

      return invoices;
    },
  },

  /*
   * Given a collective slug or id, returns all its transactions
   * Still used by the REST API v1 endpoints.
   */
  allTransactions: {
    type: new GraphQLList(TransactionInterfaceType),
    deprecationReason: '2025-07-10: Please use GraphQL V2',
    description: `
    Given a collective, returns all its transactions:
    - Debit transactions made by collective without using a gift card
    - Debit transactions made using a gift card from collective
    - Credit transactions made to collective
    `,
    args: {
      CollectiveId: { type: GraphQLInt },
      collectiveSlug: { type: GraphQLString },
      type: { type: GraphQLString },
      limit: { type: GraphQLInt },
      offset: { type: GraphQLInt },
      dateFrom: { type: GraphQLString },
      dateTo: { type: GraphQLString },
      kinds: { type: new GraphQLList(GraphQLString) },
      includeExpenseTransactions: {
        type: GraphQLBoolean,
        default: { value: true },
        description: 'If false, only the transactions not linked to an expense (orders/refunds) will be returned',
      },
      includeHostedCollectivesTransactions: {
        type: GraphQLBoolean,
      } /** flag to determine
        whether we should include the transactions of the collectives of that host(if it's a host collective) */,
    },
    async resolve(_, args, req) {
      // Load collective
      const { CollectiveId, collectiveSlug } = args;
      if (!CollectiveId && !collectiveSlug) {
        throw new BadRequest('You must specify a collective ID or a Slug');
      }
      const where = CollectiveId ? { id: CollectiveId } : { slug: collectiveSlug };
      const collective = await models.Collective.findOne({ where });
      if (!collective) {
        throw new NotFound('This collective does not exist');
      }

      await assertCanSeeAccount(req, collective);

      return collective.getTransactions({
        order: [['createdAt', 'DESC'], ['kind'], ['type']],
        type: args.type,
        limit: args.limit,
        offset: args.offset,
        startDate: args.dateFrom,
        endDate: args.dateTo,
        includeExpenseTransactions: args.includeExpenseTransactions,
        kinds: args.kinds,
        excludePrivateAccounts: true,
      });
    },
  },
};

export default queries;
