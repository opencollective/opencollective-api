/**
 * This file binds the provider-independent search orchestration to the GraphQL API.
 */

import express from 'express';
import {
  GraphQLBoolean,
  GraphQLFieldConfigArgumentMap,
  GraphQLFloat,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLString,
} from 'graphql';
import { GraphQLJSONObject } from 'graphql-scalars';
import { keyBy, mapValues } from 'lodash';

import OAuthScopes from '../../constants/oauth-scopes';
import { checkScope } from '../../graphql/common/scope-check';
import { FieldsToGraphQLFieldConfigArgumentMap } from '../../graphql/common/typescript-helpers';
import { CostTier, PARENT_LIMIT } from '../../graphql/cost/extensions';
import { GraphQLAccountCollection } from '../../graphql/v2/collection/AccountCollection';
import { CommentCollection } from '../../graphql/v2/collection/CommentCollection';
import { GraphQLExpenseCollection } from '../../graphql/v2/collection/ExpenseCollection';
import { GraphQLHostApplicationCollection } from '../../graphql/v2/collection/HostApplicationCollection';
import { GraphQLOrderCollection } from '../../graphql/v2/collection/OrderCollection';
import { GraphQLTierCollection } from '../../graphql/v2/collection/TierCollection';
import { GraphQLTransactionCollection } from '../../graphql/v2/collection/TransactionCollection';
import { GraphQLUpdateCollection } from '../../graphql/v2/collection/UpdateCollection';
import { AccountTypeToModelMapping, GraphQLAccountType } from '../../graphql/v2/enum';
import { idEncode } from '../../graphql/v2/identifiers';
import { getCollectionArgs } from '../../graphql/v2/interface/Collection';
import type { SearchQueryAccountsResolverArgs } from '../../graphql/v2/object/SearchResponse';
import { GraphQLSearchResultScore } from '../../graphql/v2/object/SearchResultScore';

import { PostgresSearchLimits } from './providers/postgres/input';
import { SearchEntity, SearchEntityParams, SearchHit, SearchRequest } from './types';

/**
 * The value returned by `Query.search`, consumed by the entity fields of `SearchResults`.
 */
export type GraphQLSearchParams = {
  request: SearchRequest;
  defaultLimit: number;
};

type GraphQLSearchIndexStrategy = {
  // A loader to use for loading entities from the (optionally encoded) ID
  loadMany: (req: express.Request, ids: number[]) => Promise<Array<unknown>>;
  // A function to encode the ID for use in the GraphQL API
  getGraphQLId: (hit: SearchHit) => string;
  // A function to get entity-specific parameters from the GraphQL arguments. By default, there are none.
  prepareArguments?(args: Record<string, unknown>): Record<string, unknown>;
  // Scopes to enforce to access private fields/entries
  oauthScopeForPrivateFields?: OAuthScopes;
  // Scopes required by some rows only (e.g. Comments on Expenses), passed to the provider when the request lacks them
  oauthScopesForRestrictedRows?: OAuthScopes[];
  // Definition of the GraphQL arguments for the search query
  args?: GraphQLFieldConfigArgumentMap;
};

const GraphQLSearchResultsStrategy: Record<SearchEntity, GraphQLSearchIndexStrategy> = {
  [SearchEntity.ACCOUNTS]: {
    getGraphQLId: (hit: SearchHit) => idEncode(hit.id, 'account'),
    loadMany: (req, ids) => req.loaders.Collective.byId.loadMany(ids),
    oauthScopeForPrivateFields: OAuthScopes.account,
    args: {
      type: {
        type: GraphQLAccountType,
        description: 'Type of account',
      },
      isHost: {
        type: GraphQLBoolean,
        description: 'Whether the account is a host or not',
      },
      tags: {
        type: new GraphQLList(GraphQLString),
        description: 'Tags to filter the accounts',
      },
    } satisfies FieldsToGraphQLFieldConfigArgumentMap<SearchQueryAccountsResolverArgs>,
    prepareArguments: (args: SearchQueryAccountsResolverArgs): SearchEntityParams[SearchEntity.ACCOUNTS] => {
      // Convert from GraphQL enum to SQL value (INDIVIDUAL -> USER)
      return { type: AccountTypeToModelMapping[args.type], isHost: args.isHost, tags: args.tags };
    },
  },
  [SearchEntity.COMMENTS]: {
    getGraphQLId: (hit: SearchHit) => idEncode(hit.id, 'comment'),
    loadMany: (req, ids) => req.loaders.Comment.byId.loadMany(ids),
    oauthScopesForRestrictedRows: [OAuthScopes.expenses, OAuthScopes.orders, OAuthScopes.updates],
  },
  [SearchEntity.EXPENSES]: {
    getGraphQLId: (hit: SearchHit) => idEncode(hit.id, 'expense'),
    loadMany: (req, ids) => req.loaders.Expense.byId.loadMany(ids),
    oauthScopeForPrivateFields: OAuthScopes.expenses,
  },
  [SearchEntity.HOST_APPLICATIONS]: {
    getGraphQLId: (hit: SearchHit) => idEncode(hit.id, 'host-application'),
    loadMany: (req, ids) => req.loaders.HostApplication.byId.loadMany(ids),
    oauthScopeForPrivateFields: OAuthScopes.applications,
  },
  [SearchEntity.ORDERS]: {
    getGraphQLId: (hit: SearchHit) => idEncode(hit.id, 'order'),
    loadMany: (req, ids) => req.loaders.Order.byId.loadMany(ids),
    oauthScopeForPrivateFields: OAuthScopes.orders,
  },
  [SearchEntity.TIERS]: {
    getGraphQLId: (hit: SearchHit) => idEncode(hit.id, 'tier'),
    loadMany: (req, ids) => req.loaders.Tier.byId.loadMany(ids),
  },
  [SearchEntity.TRANSACTIONS]: {
    getGraphQLId: (hit: SearchHit) => hit.uuid,
    loadMany: (req, ids) => req.loaders.Transaction.byId.loadMany(ids),
    oauthScopeForPrivateFields: OAuthScopes.transactions,
  },
  [SearchEntity.UPDATES]: {
    getGraphQLId: (hit: SearchHit) => idEncode(hit.id, 'update'),
    loadMany: (req, ids) => req.loaders.Update.byId.loadMany(ids),
    oauthScopeForPrivateFields: OAuthScopes.updates,
  },
} as const;

const getForbidPrivate = (req: express.Request, strategy: GraphQLSearchIndexStrategy) => {
  if (!req.remoteUser) {
    return true;
  } else if (strategy.oauthScopeForPrivateFields) {
    return !checkScope(req, strategy.oauthScopeForPrivateFields);
  } else {
    return false;
  }
};

const buildSearchResultsType = (entity: SearchEntity, name: string, collectionType: GraphQLObjectType) => {
  const strategy = GraphQLSearchResultsStrategy[entity];
  return {
    description: `Search results for ${name}`,
    // A full-text search across the platform, or a whole host
    extensions: { cost: { weight: CostTier.Report, maxLimit: PostgresSearchLimits.MAX_RESULTS_PER_PAGE } },
    args: {
      ...getCollectionArgs({ offset: 0, limit: 0 }),
      ...strategy.args,
    },
    type: new GraphQLObjectType({
      name: `SearchResults${name}`,
      fields: {
        // Holds the page of results of the parent
        collection: { type: new GraphQLNonNull(collectionType), extensions: { cost: { listSize: PARENT_LIMIT } } },
        totalCountIsCapped: {
          type: new GraphQLNonNull(GraphQLBoolean),
          description:
            'Whether `collection.totalCount` was capped: there are more matching results than the total, which is a lower bound',
        },
        maxScore: {
          type: new GraphQLNonNull(GraphQLFloat),
          description: 'Highest score among all the matching results, regardless of the requested page',
        },
        scores: {
          type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLSearchResultScore))),
          // One per result of the page
          extensions: { cost: { listSize: PARENT_LIMIT } },
          description: 'Score of each result of the page, in the same order as the collection nodes',
        },
        highlights: {
          type: GraphQLJSONObject,
          description:
            'Details about the matches typed as: { [id]: { score: number, fields: { [field]: [highlight] } } }',
        },
      },
    }),
    resolve: async ({ request, defaultLimit }: GraphQLSearchParams, args, req: express.Request) => {
      if (args.offset !== 0 && request.useTopHits) {
        throw new Error('Paginating with `offset` is not supported when `useTopHits` is true');
      }

      const limit = args.limit || defaultLimit;
      const offset = args.offset;
      const result = await req.loaders.search.load({
        request,
        entityRequest: {
          entity,
          params: strategy.prepareArguments ? strategy.prepareArguments(args) : {},
          forbidPrivate: getForbidPrivate(req, strategy),
          deniedOAuthScopes: strategy.oauthScopesForRestrictedRows?.filter(scope => !checkScope(req, scope)),
          offset,
          limit,
        },
      });

      if (!result || result.totalCount === 0) {
        return {
          totalCountIsCapped: false,
          maxScore: 0,
          scores: [],
          collection: { totalCount: 0, offset, limit, nodes: () => [] },
          highlights: {},
        };
      }

      const hitsGroupedByGraphQLKey = keyBy(result.hits, strategy.getGraphQLId);
      const highlights = mapValues(hitsGroupedByGraphQLKey, hit => ({
        score: hit.score,
        fields: hit.highlight,
      }));

      return {
        totalCountIsCapped: Boolean(result.totalCountIsCapped),
        maxScore: result.maxScore,
        scores: result.hits.map(hit => ({ id: strategy.getGraphQLId(hit), score: hit.score })),
        highlights,
        collection: {
          totalCount: result.totalCount,
          offset,
          limit,
          nodes: async () => {
            const entries = await strategy.loadMany(
              req,
              result.hits.map(hit => hit.id),
            );
            return entries.filter(Boolean); // Entries in the search index may have been deleted in the DB
          },
        },
      };
    },
  };
};

export const getSearchResultFields = () => {
  return {
    accounts: buildSearchResultsType(SearchEntity.ACCOUNTS, 'Accounts', GraphQLAccountCollection),
    comments: buildSearchResultsType(SearchEntity.COMMENTS, 'Comments', CommentCollection),
    expenses: buildSearchResultsType(SearchEntity.EXPENSES, 'Expenses', GraphQLExpenseCollection),
    hostApplications: buildSearchResultsType(
      SearchEntity.HOST_APPLICATIONS,
      'HostApplications',
      GraphQLHostApplicationCollection,
    ),
    orders: buildSearchResultsType(SearchEntity.ORDERS, 'Orders', GraphQLOrderCollection),
    tiers: buildSearchResultsType(SearchEntity.TIERS, 'Tiers', GraphQLTierCollection),
    transactions: buildSearchResultsType(SearchEntity.TRANSACTIONS, 'Transactions', GraphQLTransactionCollection),
    updates: buildSearchResultsType(SearchEntity.UPDATES, 'Updates', GraphQLUpdateCollection),
  };
};
