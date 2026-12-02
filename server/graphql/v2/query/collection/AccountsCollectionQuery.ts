import { GraphQLBoolean, GraphQLList, GraphQLNonNull, GraphQLString } from 'graphql';
import { GraphQLDateTime } from 'graphql-scalars';

import { assertCanSeeAllAccounts } from '../../../../lib/private-accounts';
import { searchCollectivesInDB } from '../../../../lib/sql-search';
import { expandAccountIdsWithParents } from '../../../../lib/vendor-visibility';
import type { Collective } from '../../../../models';
import { isRemoteUserRoot } from '../../../common/scope-check';
import { searchCollectionWeight } from '../../../cost/argument-costs';
import { GraphQLAccountCollection } from '../../collection/AccountCollection';
import { AccountTypeToModelMapping, GraphQLAccountType, GraphQLCountryISO } from '../../enum';
import { GraphQLTagSearchOperator } from '../../enum/TagSearchOperator';
import {
  fetchAccountsIdsWithReference,
  fetchAccountsWithReferences,
  fetchAccountWithReference,
  GraphQLAccountReferenceInput,
} from '../../input/AccountReferenceInput';
import { GraphQLAmountRangeInput } from '../../input/AmountRangeInput';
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

const AccountsCollectionQuery = {
  type: new GraphQLNonNull(GraphQLAccountCollection),
  extensions: { cost: { weight: searchCollectionWeight } },
  args: {
    ...CollectionArgs,
    ...CommonAccountsCollectionQueryArgs,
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
    vendorVisibleToAccounts: {
      type: new GraphQLList(GraphQLAccountReferenceInput),
      description:
        'Only return vendors that can be used with one of these accounts. Vendors without restriction are always returned. Ignored for admins of `includeVendorsForHost`.',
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
  async resolve(_: void, args, req): Promise<CollectionReturnType> {
    const { offset, limit } = args;
    const cleanTerm = args.searchTerm?.trim();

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

    if (args.vendorVisibleToAccounts) {
      accountsToGate.push(
        ...(await fetchAccountsWithReferences(args.vendorVisibleToAccounts, { throwIfMissing: true })),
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

    // Host admins see all the vendors of their host, regardless of the scope filter
    const isHostAdminForVendors = Boolean(includeVendorsForHostId && req.remoteUser?.isAdmin(includeVendorsForHostId));
    const vendorVisibleToAccountIds =
      args.vendorVisibleToAccounts && !isHostAdminForVendors
        ? // A vendor restricted to a collective can also be used by its events and projects
          await expandAccountIdsWithParents(await fetchAccountsIdsWithReference(args.vendorVisibleToAccounts))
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
      vendorVisibleToAccountIds,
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

    const [accounts, totalCount] = await searchCollectivesInDB(req, cleanTerm, offset, limit, extraParameters);

    return { nodes: accounts, totalCount, limit, offset };
  },
};

export default AccountsCollectionQuery;
