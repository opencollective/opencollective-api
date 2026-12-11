import type express from 'express';
import { GraphQLBoolean, GraphQLList, GraphQLNonNull, GraphQLString } from 'graphql';
import { GraphQLDateTime } from 'graphql-scalars';
import isEmail from 'validator/lib/isEmail';

import { assertCanSeeAllAccounts } from '../../../../lib/private-accounts';
import { searchCollectivesByEmail, searchCollectivesInDBWithLazyTotal } from '../../../../lib/sql-search';
import type { Collective } from '../../../../models';
import { isRemoteUserRoot } from '../../../common/scope-check';
import { searchCollectionWeight } from '../../../cost/argument-costs';
import { GraphQLAccountCollection } from '../../collection/AccountCollection';
import { AccountTypeToModelMapping, GraphQLAccountType, GraphQLCountryISO } from '../../enum';
import { GraphQLTagSearchOperator } from '../../enum/TagSearchOperator';
import {
  type AccountReferenceInput,
  fetchAccountsIdsWithReference,
  fetchAccountsWithReferences,
  fetchAccountWithReference,
  GraphQLAccountReferenceInput,
} from '../../input/AccountReferenceInput';
import { type AmountRangeInputType, GraphQLAmountRangeInput } from '../../input/AmountRangeInput';
import { GraphQLOrderByInput } from '../../input/OrderByInput';
import { CollectionArgs, CollectionReturnType } from '../../interface/Collection';

export const CommonAccountsCollectionQueryArgs = {
  searchTerm: {
    type: GraphQLString,
    description: 'Search accounts related to this term based on name, description, tags, slug, and location',
  },
  tag: {
    type: new GraphQLList(GraphQLString),
    description: 'Only accounts that match these tags',
  },
  tagSearchOperator: {
    type: new GraphQLNonNull(GraphQLTagSearchOperator),
    defaultValue: 'AND',
    description: "Operator to use when searching with tags. Defaults to 'AND'",
  },
  includeArchived: {
    type: GraphQLBoolean,
    description: 'Included collectives which are archived',
  },
  skipGuests: {
    type: GraphQLBoolean,
    description: 'Ignore individual accounts used to make contributions as guests',
    defaultValue: true,
  },
  isActive: {
    type: GraphQLBoolean,
    description: 'Only return "active" accounts with Financial Contributions enabled if true.',
  },
  skipRecentAccounts: {
    type: GraphQLBoolean,
    description: 'Whether to skip recent suspicious accounts (48h)',
    defaultValue: false,
  },
  country: {
    type: new GraphQLList(GraphQLCountryISO),
    description: 'Limit the search to collectives belonging to these countries',
  },
};

export type CommonAccountsCollectionArgs = {
  limit: number;
  offset: number;
  searchTerm?: string;
  tag?: string[];
  tagSearchOperator: 'AND' | 'OR';
  includeArchived?: boolean;
  skipGuests?: boolean;
  isActive?: boolean;
  skipRecentAccounts?: boolean;
  country?: string[];
};

type AccountsCollectionArgs = CommonAccountsCollectionArgs & {
  host?: AccountReferenceInput[];
  parent?: AccountReferenceInput[];
  type?: (keyof typeof AccountTypeToModelMapping)[];
  isHost?: boolean;
  onlyOpenToApplications?: boolean;
  hasCustomContributionsEnabled?: boolean;
  orderBy?: { field: string; direction: 'ASC' | 'DESC' };
  includeVendorsForHost?: AccountReferenceInput;
  consolidatedBalance?: AmountRangeInputType;
  plan?: string[];
  isPlatformSubscriber?: boolean;
  isVerified?: boolean;
  isFirstPartyHost?: boolean;
  lastTransactionFrom?: Date;
  lastTransactionTo?: Date;
};

const AccountsCollectionQuery = {
  type: new GraphQLNonNull(GraphQLAccountCollection),
  extensions: { cost: { weight: searchCollectionWeight } },
  args: {
    ...CollectionArgs,
    ...CommonAccountsCollectionQueryArgs,
    searchTerm: {
      ...CommonAccountsCollectionQueryArgs.searchTerm,
      description:
        'Search accounts related to this term based on name, description, tags, slug, and location. Logged-in users can also search individuals by exact email, unless a host, parent, isHost, tag, country or onlyOpenToApplications filter is set.',
    },
    host: {
      type: new GraphQLList(GraphQLAccountReferenceInput),
      description: 'Host hosting the account',
    },
    parent: {
      type: new GraphQLList(GraphQLAccountReferenceInput),
      description: 'Parent Collective hosting the account',
    },
    type: {
      type: new GraphQLList(GraphQLAccountType),
      description:
        'Only return accounts that match these account types (COLLECTIVE, FUND, EVENT, PROJECT, ORGANIZATION or INDIVIDUAL)',
    },
    isHost: {
      type: GraphQLBoolean,
      description: 'Only return Fiscal Hosts accounts if true',
    },
    onlyOpenToApplications: {
      type: GraphQLBoolean,
      description: 'Must be used with `isHost` to filter hosts that can accept applications',
    },
    hasCustomContributionsEnabled: {
      type: GraphQLBoolean,
      description: 'Only accounts with custom contribution (/donate) enabled',
    },
    orderBy: {
      type: GraphQLOrderByInput,
      description:
        'The order of results. Defaults to [RANK, DESC] (or [CREATED_AT, DESC] if `supportedPaymentMethodService` is provided)',
    },
    includeVendorsForHost: {
      type: GraphQLAccountReferenceInput,
      description: 'Include vendors for this host',
    },
    consolidatedBalance: {
      type: GraphQLAmountRangeInput,
      description:
        'Filter by the balance of the account and its children accounts (events and projects), compared in USD: balances and bounds are converted from their currency',
    },
    plan: {
      type: new GraphQLList(GraphQLString),
      description: 'Filter by the plan slug of the account',
    },
    isPlatformSubscriber: {
      type: GraphQLBoolean,
      description: 'Filter accounts that are subscribers to the platform',
    },
    isVerified: {
      type: GraphQLBoolean,
      description: 'Filter accounts that are verified',
    },
    isFirstPartyHost: {
      type: GraphQLBoolean,
      description: 'Filter accounts that are first party hosts',
    },
    lastTransactionFrom: {
      type: GraphQLDateTime,
      description: 'Filter accounts that have a last transaction after this date',
    },
    lastTransactionTo: {
      type: GraphQLDateTime,
      description: 'Filter accounts that have a last transaction before this date',
    },
  },
  async resolve(_: void, args: AccountsCollectionArgs, req: express.Request): Promise<CollectionReturnType> {
    const { offset, limit } = args;
    const cleanTerm = args.searchTerm?.trim();

    // Same rule as v1 `search`: exact email match for logged-in users (not OAuth/personal tokens; root keeps its own matching).
    // Skipped when a restricting filter is set, so scoped searches (host, tag, ...) stay scoped. `includeVendorsForHost` is additive.
    const types = args.type?.length ? args.type : null;
    const hasRestrictingFilter =
      args.host?.length ||
      args.parent?.length ||
      args.isHost ||
      args.tag?.length ||
      args.country?.length ||
      args.onlyOpenToApplications;
    if (
      cleanTerm &&
      isEmail(cleanTerm) &&
      req.remoteUser &&
      !req.userToken &&
      !req.personalToken &&
      !hasRestrictingFilter &&
      !isRemoteUserRoot(req) &&
      (!types || types.includes('INDIVIDUAL'))
    ) {
      const [accounts, totalCount] = await searchCollectivesByEmail(cleanTerm, req.remoteUser, offset, limit);
      return { nodes: [...accounts], totalCount, limit, offset };
    }

    const accountsToGate: Collective[] = [];
    if (args.host) {
      accountsToGate.push(...(await fetchAccountsWithReferences(args.host, { throwIfMissing: true })));
    }
    if (args.parent) {
      accountsToGate.push(...(await fetchAccountsWithReferences(args.parent, { throwIfMissing: true })));
    }
    if (args.includeVendorsForHost) {
      accountsToGate.push(
        await fetchAccountWithReference(args.includeVendorsForHost, { throwIfMissing: true, loaders: req.loaders }),
      );
    }

    if (accountsToGate.length > 0) {
      await assertCanSeeAllAccounts(req, accountsToGate);
    }

    const hostCollectiveIds = args.host && (await fetchAccountsIdsWithReference(args.host));
    const parentCollectiveIds = args.parent && (await fetchAccountsIdsWithReference(args.parent));

    const includeVendorsForHostId = args.includeVendorsForHost
      ? await fetchAccountWithReference(args.includeVendorsForHost).then(({ id }) => id)
      : undefined;

    const extraParameters = {
      orderBy: args.orderBy || { field: 'RANK', direction: 'DESC' },
      types: args.type?.length ? args.type.map(value => AccountTypeToModelMapping[value]) : null,
      hostCollectiveIds,
      parentCollectiveIds,
      isHost: args.isHost ? true : null,
      onlyActive: args.isActive ? true : null,
      skipRecentAccounts: args.skipRecentAccounts,
      skipGuests: args.skipGuests,
      hasCustomContributionsEnabled: args.hasCustomContributionsEnabled,
      countries: args.country,
      tags: args.tag,
      tagSearchOperator: args.tagSearchOperator,
      includeArchived: args.includeArchived,
      includeVendorsForHostId,
      consolidatedBalance: args.consolidatedBalance,
      isRoot: isRemoteUserRoot(req),
      onlyOpenHosts: args.onlyOpenToApplications ? true : null,
      plan: args.plan,
      isPlatformSubscriber: args.isPlatformSubscriber,
      isVerified: args.isVerified,
      isFirstPartyHost: args.isFirstPartyHost,
      lastTransactionFrom: args.lastTransactionFrom,
      lastTransactionTo: args.lastTransactionTo,
    };

    // The count only runs when `totalCount` is requested: pickers never read it
    const { collectives, getTotal } = await searchCollectivesInDBWithLazyTotal(
      req,
      cleanTerm,
      offset,
      limit,
      extraParameters,
    );

    return { nodes: collectives, totalCount: getTotal, limit, offset };
  },
};

export default AccountsCollectionQuery;
