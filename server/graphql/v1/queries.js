import { GraphQLBoolean, GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLString } from 'graphql';
import { isEmail } from 'validator';

import { roles } from '../../constants';
import { CollectiveType } from '../../constants/collectives';
import logger from '../../lib/logger';
import { getConsolidatedInvoicesData } from '../../lib/pdf';
import { assertCanSeeAccount } from '../../lib/private-accounts';
import { searchCollectivesByEmail, searchCollectivesInDBWithLazyTotal } from '../../lib/sql-search';
import models from '../../models';
import { isRemoteUserRoot } from '../common/scope-check';
import { BadRequest, NotFound, Unauthorized } from '../errors';

import { CollectiveInterfaceType, CollectiveSearchResultsType, TypeOfCollectiveType } from './CollectiveInterface';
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

  /*
   * Given a search term, return a list of related Collectives
   * Still used by the collective picker.
   */
  search: {
    type: CollectiveSearchResultsType,
    deprecationReason: '2025-07-10: Please use GraphQL V2',
    description: `Search for collectives. Results are returned with best matches first.`,
    args: {
      term: {
        type: GraphQLString,
        description: 'Fetch collectives related to this term based on name, description, tags, slug, and location',
      },
      hostCollectiveIds: {
        type: new GraphQLList(GraphQLInt),
        description: 'Limit the search to collectives under these hosts',
      },
      parentCollectiveIds: {
        type: new GraphQLList(GraphQLInt),
        description: 'Limit the search to collectives under these parent collectives',
      },
      types: {
        type: new GraphQLList(TypeOfCollectiveType),
        description: 'Only return collectives of this type',
      },
      isHost: {
        type: GraphQLBoolean,
        description: 'Filter on whether account is a host',
      },
      includeArchived: {
        type: GraphQLBoolean,
        description: 'Included collectives which are archived',
      },
      includeVendorsForHostId: {
        type: GraphQLInt,
        description: 'Included vendors for specific host ID',
      },
      vendorVisibleToAccountIds: {
        type: new GraphQLList(GraphQLInt),
        description: 'Only return vendors visible to given account ids',
      },
      includeAllVendors: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description: 'Include all vendors. Cannot be used together with includeVendorsForHostId. Must be root.',
        defaultValue: false,
      },
      skipRecentAccounts: {
        type: GraphQLBoolean,
        description: 'Whether to skip recent accounts (48h)',
        defaultValue: false,
      },
      skipGuests: {
        type: GraphQLBoolean,
        description: 'Whether to skip guest accounts',
        defaultValue: true,
      },
      limit: {
        type: GraphQLInt,
        description: 'Limit the amount of results. Defaults to 20',
        defaultValue: 20,
      },
      offset: {
        type: GraphQLInt,
        defaultValue: 0,
      },
    },
    async resolve(_, args, req) {
      const {
        limit,
        offset,
        term,
        types,
        isHost,
        hostCollectiveIds,
        parentCollectiveIds,
        skipRecentAccounts,
        skipGuests,
        includeArchived,
        includeVendorsForHostId,
        includeAllVendors,
      } = args;

      if (includeAllVendors && !isRemoteUserRoot(req)) {
        throw new Unauthorized('You must be root to include all vendors');
      }

      // Host admins bypass the vendor WHERE-scope, drop `vendorVisibleToAccountIds` so they see
      // every vendor regardless of scope.
      const isHostAdminForVendors = Boolean(
        includeVendorsForHostId && req.remoteUser?.isAdmin(includeVendorsForHostId),
      );
      const vendorVisibleToAccountIds = isHostAdminForVendors ? undefined : args.vendorVisibleToAccountIds;

      const cleanTerm = term ? term.trim() : '';
      logger.info(`Search Query: ${cleanTerm}`);
      const listToStr = list => (list ? list.join('_') : '');
      const generateResults = (collectives, total) => {
        const optionalParamsKey = `${listToStr(types)}-${listToStr(hostCollectiveIds)}-${listToStr(
          parentCollectiveIds,
        )}`;
        const skipRecentKey = skipRecentAccounts ? 'skipRecent' : 'all';
        const skipGuestsKey = skipGuests ? '-withGuests-' : '';
        return {
          id: `search-${optionalParamsKey}-${cleanTerm}${skipGuestsKey}-${skipRecentKey}-${offset}-${limit}`,
          total,
          collectives,
          limit,
          offset,
        };
      };

      if (isEmail(cleanTerm) && req.remoteUser && (!types || types.includes(CollectiveType.USER))) {
        // If an email is provided, search in the user table. Users must be authenticated
        // because we limit the rate of queries for this feature.
        const [collectives, total] = await searchCollectivesByEmail(cleanTerm, req.remoteUser);
        return generateResults(collectives, total);
      } else {
        // `total` is resolved by calling `getTotal`, so the count only runs when the field is requested
        const { collectives, getTotal } = await searchCollectivesInDBWithLazyTotal(req, cleanTerm, offset, limit, {
          types,
          hostCollectiveIds,
          parentCollectiveIds,
          isHost,
          skipRecentAccounts,
          skipGuests,
          includeArchived,
          includeVendorsForHostId,
          includeAllVendors,
          vendorVisibleToAccountIds,
        });
        return generateResults(collectives, getTotal);
      }
    },
  },
};

export default queries;
