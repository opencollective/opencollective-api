import { GraphQLBoolean, GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLString } from 'graphql';

import { roles } from '../../constants';
import { getConsolidatedInvoicesData } from '../../lib/pdf';
import { assertCanSeeAccount } from '../../lib/private-accounts';
import models from '../../models';
import { NotFound, Unauthorized } from '../errors';

import { CollectiveInterfaceType } from './CollectiveInterface';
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
};

export default queries;
