import assert from 'assert';

import express from 'express';
import { GraphQLBoolean, GraphQLEnumType, GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLString } from 'graphql';
import { GraphQLDateTime } from 'graphql-scalars';
import {
  Expression,
  ExpressionBuilder,
  expressionBuilder,
  OrderByExpression,
  OrderByModifiers,
  type RawBuilder,
  sql,
  SqlBool,
} from 'kysely';
import { KyselifyModel } from 'kysely-sequelize';
import { compact, isEmpty, isNil, isNumber, memoize, uniq } from 'lodash';
import moment from 'moment';
import { Includeable, WhereOptions } from 'sequelize';

import { CollectiveType } from '../../../../constants/collectives';
import { SupportedCurrency } from '../../../../constants/currencies';
import OrderStatuses from '../../../../constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../constants/paymentMethods';
import MemberRoles, { MemberRolesForPrivateAccounts } from '../../../../constants/roles';
import { TransactionKind } from '../../../../constants/transaction-kind';
import { DatabaseWithViews, getKysely, kyselyToSequelizeModels } from '../../../../lib/kysely';
import { EntityShortIdPrefix } from '../../../../lib/permalink/entity-map';
import { assertCanSeeAllAccounts } from '../../../../lib/private-accounts';
import {
  buildKyselySearchConditions,
  buildSearchArms,
  buildSearchConditions,
  parseSearchTerm,
} from '../../../../lib/sql-search';
import models, { Collective, ManualPaymentProvider, Op, PaymentMethod, Tier, User } from '../../../../models';
import { checkScope, enforceScope, isRemoteUserRoot } from '../../../common/scope-check';
import { searchCollectionWeight } from '../../../cost/argument-costs';
import { BadRequest, Forbidden, NotFound, Unauthorized, ValidationFailed } from '../../../errors';
import { GraphQLOrderCollection } from '../../collection/OrderCollection';
import { GraphQLAccountOrdersFilter, GraphQLAccountOrdersFilterValues } from '../../enum/AccountOrdersFilter';
import { GraphQLContributionFrequency } from '../../enum/ContributionFrequency';
import GraphQLHostContext from '../../enum/HostContext';
import GraphQLOppositeAccountScope from '../../enum/OppositeAccountScope';
import { GraphQLOrderPausedBy } from '../../enum/OrderPausedBy';
import { GraphQLOrderStatus } from '../../enum/OrderStatus';
import { GraphQLPaymentMethodService } from '../../enum/PaymentMethodService';
import { GraphQLPaymentMethodType } from '../../enum/PaymentMethodType';
import {
  type AccountReferenceInput,
  fetchAccountsWithReferences,
  fetchAccountWithReference,
  GraphQLAccountReferenceInput,
} from '../../input/AccountReferenceInput';
import { getValueInCentsFromAmountInput } from '../../input/AmountInput';
import { GraphQLAmountRangeInput } from '../../input/AmountRangeInput';
import {
  CHRONOLOGICAL_ORDER_INPUT_DEFAULT_VALUE,
  GraphQLChronologicalOrderInput,
} from '../../input/ChronologicalOrderInput';
import {
  fetchManualPaymentProvidersWithReferences,
  GraphQLManualPaymentProviderReferenceInput,
} from '../../input/ManualPaymentProviderInput';
import {
  fetchPaymentMethodWithReferences,
  GraphQLPaymentMethodReferenceInput,
} from '../../input/PaymentMethodReferenceInput';
import { getDatabaseIdFromTierReference, GraphQLTierReferenceInput } from '../../input/TierReferenceInput';
import { CollectionArgs, collectionLimitArg, CollectionReturnType } from '../../interface/Collection';
import { UncategorizedValue } from '../../object/AccountingCategory';

/**
 * Builds WHERE conditions for Collective filtering
 * Works for both direct table queries and association-based joins.
 */
const buildCollectivesConditions = ({
  account,
  limitToHostedAccountsIds,
  allTopAccountIds,
  includeChildrenAccounts,
  hostContext,
  getField = field => field,
}: {
  account: Collective;
  limitToHostedAccountsIds: number[];
  allTopAccountIds: number[];
  includeChildrenAccounts: boolean;
  hostContext?: 'ALL' | 'INTERNAL' | 'HOSTED';
  getField?: (fieldName: string) => string;
}): WhereOptions => {
  let conditions: WhereOptions[] = [{ [getField('id')]: { [Op.in]: allTopAccountIds } }];
  let shouldQueryForChildAccounts = includeChildrenAccounts;

  if (hostContext && account.hasMoneyManagement) {
    // Skip specifically querying for children when using host context unless you specify specific account ids
    if (!limitToHostedAccountsIds.length) {
      shouldQueryForChildAccounts = false;
    }

    // Hosted accounts are always approved and have a HostCollectiveId
    const hostedAccountCondition: WhereOptions = {
      [getField('HostCollectiveId')]: account.id,
      [getField('approvedAt')]: { [Op.not]: null },
    };

    // Handle id filtering: either limit to specific hosted accounts, or exclude host accounts
    if (limitToHostedAccountsIds.length) {
      conditions = [{ ...hostedAccountCondition, [getField('id')]: { [Op.in]: limitToHostedAccountsIds } }];
    } else if (hostContext === 'ALL') {
      conditions = [hostedAccountCondition];
    } else if (hostContext === 'HOSTED') {
      // Exclude the host account and its children
      conditions = [
        {
          ...hostedAccountCondition,
          [getField('id')]: { [Op.ne]: account.id },
          [getField('ParentCollectiveId')]: { [Op.or]: [{ [Op.is]: null }, { [Op.ne]: account.id }] },
        },
      ];
    } else if (hostContext === 'INTERNAL') {
      // Only get internal accounts (account itself + non-vendor children, matching main order query)
      conditions = [
        {
          [Op.or]: [
            { [getField('id')]: account.id },
            {
              [Op.and]: [
                { [getField('ParentCollectiveId')]: account.id },
                { [getField('type')]: { [Op.ne]: CollectiveType.VENDOR } },
              ],
            },
          ],
        },
      ];
    }
  }

  if (shouldQueryForChildAccounts) {
    const parentIds = limitToHostedAccountsIds.length ? limitToHostedAccountsIds : allTopAccountIds;
    conditions.push({
      [Op.and]: [
        { [getField('ParentCollectiveId')]: { [Op.in]: parentIds } },
        { [getField('type')]: { [Op.ne]: CollectiveType.VENDOR } },
      ],
    });
  }

  return conditions.length === 1 ? conditions[0] : { [Op.or]: conditions };
};

const getCollectivesCondition = (
  account: Collective,
  includeChildrenAccounts = false,
  hostContext?: 'ALL' | 'INTERNAL' | 'HOSTED',
  limitToHostedAccounts?: Collective[],
): WhereOptions => {
  const limitToHostedAccountsIds = limitToHostedAccounts?.map(a => a.id).filter(id => id !== account.id) || [];
  const allTopAccountIds = uniq([account.id, ...limitToHostedAccountsIds]);

  return buildCollectivesConditions({
    account,
    limitToHostedAccountsIds,
    allTopAccountIds,
    includeChildrenAccounts,
    hostContext,
  });
};

export const OrdersCollectionArgs = {
  limit: collectionLimitArg(100),
  offset: CollectionArgs.offset,
  accountingCategory: {
    type: new GraphQLList(GraphQLString),
    description: 'Only return orders that match these accounting categories',
  },
  includeHostedAccounts: {
    type: GraphQLBoolean,
    description: 'If account is a host, also include hosted accounts orders',
    deprecationReason: '2025-11-20: Please use hostContext instead',
  },
  hostContext: {
    type: GraphQLHostContext,
    description:
      'If account is a host, select whether to include ALL, INTERNAL or HOSTED accounts. When set (and `hostedAccounts` is not provided), this will automatically include children accounts (events/projects) of the selected accounts. If `hostedAccounts` is also provided, use `includeChildrenAccounts` to control children account inclusion.',
  },
  includeChildrenAccounts: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description:
      'Include orders from children events/projects. Only relevant when `hostedAccounts` is provided. When `hostContext` is set without `hostedAccounts`, children accounts are automatically included regardless of this parameter.',
    defaultValue: false,
  },
  pausedBy: {
    type: new GraphQLList(GraphQLOrderPausedBy),
    description: 'Only return orders that were paused by these roles. status must be set to PAUSED.',
  },
  paymentMethod: {
    type: new GraphQLList(GraphQLPaymentMethodReferenceInput),
    description:
      'Only return orders that were paid with this payment method. Must be an admin of the account owning the payment method.',
  },
  paymentMethodService: {
    type: new GraphQLList(GraphQLPaymentMethodService),
    description: 'Only return orders that match these payment method services',
  },
  paymentMethodType: {
    type: new GraphQLList(GraphQLPaymentMethodType),
    description: 'Only return orders that match these payment method types',
  },
  manualPaymentProvider: {
    type: new GraphQLList(new GraphQLNonNull(GraphQLManualPaymentProviderReferenceInput)),
    description: 'Only return orders that used this manual payment provider.',
  },
  includeIncognito: {
    type: GraphQLBoolean,
    description: 'Whether to include incognito orders. Must be admin or root. Only with filter null or OUTGOING.',
    defaultValue: false,
  },
  filter: {
    type: GraphQLAccountOrdersFilter,
    description: 'Account orders filter (INCOMING or OUTGOING)',
  },
  frequency: {
    type: new GraphQLList(GraphQLContributionFrequency),
    description: 'Use this field to filter orders on their frequency (ONETIME, MONTHLY or YEARLY)',
  },
  status: {
    type: new GraphQLList(GraphQLOrderStatus),
    description: 'Use this field to filter orders on their statuses',
  },
  orderBy: {
    type: new GraphQLNonNull(GraphQLChronologicalOrderInput),
    description: 'The order of results',
    defaultValue: CHRONOLOGICAL_ORDER_INPUT_DEFAULT_VALUE,
  },
  amount: {
    type: GraphQLAmountRangeInput,
    description: 'Only return expenses that match this amount range',
  },
  minAmount: {
    type: GraphQLInt,
    description: 'Only return orders where the amount is greater than or equal to this value (in cents)',
    deprecate: '2025-05-26: Please use amount instead',
  },
  maxAmount: {
    type: GraphQLInt,
    description: 'Only return orders where the amount is lower than or equal to this value (in cents)',
    deprecate: '2025-05-26: Please use amount instead',
  },
  dateFrom: {
    type: GraphQLDateTime,
    description: 'Only return orders that were created after this date',
  },
  dateTo: {
    type: GraphQLDateTime,
    description: 'Only return orders that were created before this date',
  },
  expectedDateFrom: {
    type: GraphQLDateTime,
    description: 'Only return pending orders that were expected after this date',
  },
  expectedDateTo: {
    type: GraphQLDateTime,
    description: 'Only return pending orders that were expected before this date',
  },
  chargedDateFrom: {
    type: GraphQLDateTime,
    description: 'Return orders that were charged after this date',
  },
  chargedDateTo: {
    type: GraphQLDateTime,
    description: 'Return orders that were charged before this date',
  },
  searchTerm: {
    type: GraphQLString,
    description: 'The term to search',
  },
  maxTotalCount: {
    type: GraphQLInt,
    description:
      'If set, `totalCount` stops counting at this number: it is then a lower bound and `totalCountIsCapped` is true. Much faster than an exact total when there are many orders, e.g. to paginate with `offset + <a few pages>`.',
  },
  tierSlug: {
    type: GraphQLString,
    deprecationReason: '2022-02-25: Should be replaced by a tier reference.',
  },
  tier: {
    type: new GraphQLList(GraphQLTierReferenceInput),
  },
  onlySubscriptions: {
    type: GraphQLBoolean,
    description: `Only returns orders that have a subscription (monthly/yearly). Don't use together with frequency.`,
  },
  onlyActiveSubscriptions: {
    type: GraphQLBoolean,
    description: `Same as onlySubscriptions, but returns only orders with active subscriptions`,
  },
  expectedFundsFilter: {
    type: new GraphQLEnumType({
      name: 'ExpectedFundsFilter',
      description: 'Expected funds filter (ALL_EXPECTED_FUNDS, ONLY_PENDING, ONLY_MANUAL)',
      values: {
        ALL_EXPECTED_FUNDS: {},
        ONLY_PENDING: {},
        ONLY_MANUAL: {},
      },
    }),
  },
  oppositeAccount: {
    type: GraphQLAccountReferenceInput,
    description:
      'Return only orders made from/to that opposite account (only works when orders are already filtered with a main account)',
  },
  hostedAccounts: {
    type: new GraphQLList(GraphQLAccountReferenceInput),
    description: 'Return only orders made from/to these hosted accounts',
  },
  host: {
    type: GraphQLAccountReferenceInput,
    description: 'Return orders only for this host',
  },
  oppositeAccountScope: {
    type: GraphQLOppositeAccountScope,
    description:
      'Filter orders by whether the opposite account is INTERNAL or EXTERNAL. For fiscal hosts, internal means within the same host. For regular accounts, internal means within the account and its children. When combined with `filter` (INCOMING/OUTGOING), the opposite account is the other side of the order.',
  },
  createdBy: {
    type: new GraphQLList(GraphQLAccountReferenceInput),
    description: 'Return only orders created by these users. Limited to 1000 users at a time.',
  },
};

interface OrdersCollectionArgsType {
  limit: number;
  offset: number;
  accountingCategory?: string[];
  includeHostedAccounts?: boolean;
  hostContext?: 'ALL' | 'INTERNAL' | 'HOSTED';
  includeChildrenAccounts: boolean;
  pausedBy?: string[];
  paymentMethod?: Array<{ id: string; legacyId?: number }>;
  paymentMethodService?: string[];
  paymentMethodType?: string[];
  manualPaymentProvider?: Array<{ id: string }>;
  includeIncognito?: boolean;
  filter?: GraphQLAccountOrdersFilterValues;
  frequency?: string[];
  status?: string[];
  orderBy: { field: string; direction: 'ASC' | 'DESC' };
  amount?: {
    gte?: { valueInCents: number; currency: string };
    lte?: { valueInCents: number; currency: string };
  } | null;
  minAmount?: number;
  maxAmount?: number;
  dateFrom?: Date;
  dateTo?: Date;
  expectedDateFrom?: Date;
  expectedDateTo?: Date;
  chargedDateFrom?: Date;
  chargedDateTo?: Date;
  searchTerm?: string;
  maxTotalCount?: number;
  tierSlug?: string;
  tier?: Array<{ id?: string; legacyId?: number; slug?: string }>;
  onlySubscriptions?: boolean;
  onlyActiveSubscriptions?: boolean;
  expectedFundsFilter?: 'ALL_EXPECTED_FUNDS' | 'ONLY_PENDING' | 'ONLY_MANUAL';
  oppositeAccount?: AccountReferenceInput;
  hostedAccounts?: AccountReferenceInput[];
  host?: AccountReferenceInput;
  oppositeAccountScope?: 'INTERNAL' | 'EXTERNAL';
  account?: AccountReferenceInput;
  createdBy?: AccountReferenceInput[];
}

/**
 * `"approvedAt" IS NOT NULL` for the account of a contribution, written the way the `collectives__host_approved`
 * statistics define it (see the migration that creates them): PostgreSQL only uses statistics on an expression for
 * conditions that are written like it. Both forms select the same accounts.
 *
 * Without the statistics, the planner multiplies the share of accounts that have this host by the share of accounts
 * that are approved, as if they were unrelated, when nearly all accounts are individuals with neither. It then expects
 * about a hundred times fewer hosted accounts than a large host has, and reads all their contributions to sort them
 * instead of reading the most recent contributions first.
 */
const isApproved = (join: 'collective' | 'fromCollective') =>
  sql<SqlBool>`(${sql.ref(`${join}.approvedAt`)} IS NOT NULL) IS TRUE`;

export const OrdersCollectionResolver = async (args: OrdersCollectionArgsType, req: express.Request) => {
  enforceScope(req, 'orders');

  if (args.limit > 1000 && !isRemoteUserRoot(req)) {
    throw new BadRequest('Cannot fetch more than 1,000 orders at the same time, please adjust the limit');
  }

  if (args.searchTerm && args.searchTerm.trim().length < 3) {
    throw new BadRequest('Search term must be at least 3 characters long');
  }

  // A search with no account scope tests every public contribution: only logged-in users can run it
  const hasAccountScope = [
    args.account,
    args.host,
    args.paymentMethod,
    args.manualPaymentProvider,
    args.createdBy,
    args.tier,
  ].some(scope => !isEmpty(scope));
  if (args.searchTerm?.trim() && !hasAccountScope && !req.remoteUser) {
    throw new Unauthorized(
      'You must be logged in to search contributions across all accounts. Pass `account` or `host` to search the contributions of specific accounts.',
    );
  }

  if (!isNil(args.maxTotalCount) && args.maxTotalCount < 1) {
    throw new ValidationFailed('maxTotalCount must be at least 1');
  }

  const fetchAccountParams = { loaders: req.loaders, throwIfMissing: true };
  const host = args.host && (await fetchAccountWithReference(args.host, fetchAccountParams));
  let account: Collective | undefined,
    oppositeAccount: Collective | undefined,
    hostedAccounts: Collective[] | undefined,
    hostContext: OrdersCollectionArgsType['hostContext'];

  // Use deprecated includeHostedAccounts argument
  if (args.includeHostedAccounts === true && isNil(args.hostContext)) {
    hostContext = 'ALL';
  } else {
    hostContext = args.hostContext;
  }

  if (args.account) {
    account = await fetchAccountWithReference(args.account, fetchAccountParams);
  }

  // Load opposite account
  if (account && args.oppositeAccount) {
    oppositeAccount = await fetchAccountWithReference(args.oppositeAccount, fetchAccountParams);
  }

  if (account && args.hostedAccounts) {
    hostedAccounts = await fetchAccountsWithReferences(args.hostedAccounts, fetchAccountParams);
    hostedAccounts.forEach(hostedAccount => {
      if (hostedAccount.HostCollectiveId !== account.id || !account.isActive) {
        throw new Forbidden('You can only fetch orders from hosted accounts of the specified account');
      }

      if (args.hostContext === 'INTERNAL') {
        const isHostAccount = hostedAccount.id === account.id;
        const isHostChildAccount = hostedAccount.ParentCollectiveId === account.id;
        if (!isHostAccount && !isHostChildAccount) {
          throw new Forbidden(
            'You can only fetch orders from the host account or its children with host context set to INTERNAL',
          );
        }
      }
    });
  }

  // No need to check `hostedAccounts`, becauser we already check host and there's a check above to make sure all `hostedAccounts`
  // do belong to the host.
  const allAccounts = [host, account, oppositeAccount].filter(Boolean) as Collective[];
  if (allAccounts.length > 0) {
    await assertCanSeeAllAccounts(req, allAccounts);
  }

  // Seeing a private host does not give access to the orders of all the accounts it hosts
  if (
    account?.isPrivate &&
    account.hasMoneyManagement &&
    (hostContext === 'ALL' || hostContext === 'HOSTED' || !isEmpty(hostedAccounts)) &&
    !isRemoteUserRoot(req) &&
    !req.remoteUser?.hasRole(MemberRolesForPrivateAccounts, account.id)
  ) {
    throw new Forbidden(
      'You need to be an admin or an accountant of the host to list the orders of its hosted accounts',
    );
  }

  // Resolve scope for oppositeAccountScope filtering.
  // For fiscal host accounts: scope is all accounts under the host (HostCollectiveId check).
  // For regular accounts: scope is the account + its children (parent/child check).
  let oppositeAccountScopeHostId: number | null = null;
  let oppositeAccountScopeAccountId: number | null = null;
  if (args.oppositeAccountScope) {
    if (host && !account) {
      throw new ValidationFailed(
        'oppositeAccountScope is not supported with the `host` argument. Use `account` with `hostContext` instead.',
      );
    } else if (account?.hasMoneyManagement) {
      oppositeAccountScopeHostId = account.id;
    } else if (account) {
      oppositeAccountScopeAccountId = account.id;
    } else {
      throw new ValidationFailed('oppositeAccountScope requires an `account` argument to determine the scope.');
    }
  }

  let incognitoProfile: Collective | null = null;
  if (account && args.includeIncognito) {
    // Needs to be root or admin of the profile to see incognito orders
    if ((req.remoteUser?.isAdminOfCollective(account) && checkScope(req, 'incognito')) || isRemoteUserRoot(req)) {
      incognitoProfile = await account.getIncognitoProfile();
    } else {
      // Is this desirable? Some current tests don't like it.
      // throw new Error('Only admins and root can fetch incognito orders');
    }
  }

  let paymentMethods: PaymentMethod[] = [];
  if (args.paymentMethod) {
    paymentMethods = await fetchPaymentMethodWithReferences(args.paymentMethod, {
      loaders: req.loaders,
      sequelizeOpts: { attributes: ['id'], include: [{ model: models.Collective }] },
    });
    if (!paymentMethods.every(paymentMethod => req.remoteUser?.isAdminOfCollective(paymentMethod.Collective))) {
      throw new Unauthorized('You must be an admin of the payment method to fetch its orders');
    }
  }

  let manualPaymentProviders: ManualPaymentProvider[] = [];
  if (args.manualPaymentProvider) {
    manualPaymentProviders = await fetchManualPaymentProvidersWithReferences(args.manualPaymentProvider, {
      loaders: req.loaders,
      throwIfMissing: true,
    });

    manualPaymentProviders.forEach(provider => {
      assert(
        req.remoteUser?.isAdmin(provider.CollectiveId),
        new Forbidden('You need to be an admin of the host that owns this payment provider to filter by it'),
      );
    });
  }

  let tier: Tier | null = null;
  if (args.tierSlug) {
    if (!account) {
      throw new NotFound('tierSlug can only be used when an account is specified');
    }
    const tierSlug = args.tierSlug.toLowerCase();
    tier = await models.Tier.findOne({ where: { CollectiveId: account.id, slug: tierSlug } });
    if (!tier) {
      throw new NotFound('tierSlug Not Found');
    }
  }

  let tierIds: (number | null)[] | null = null;
  if ((args.tier?.length as number) > 0) {
    tierIds = await Promise.all(
      args.tier!.map(input => getDatabaseIdFromTierReference(input, { loaders: req.loaders })),
    );
  }

  let createdByUsers: User[] = [];
  if (!isEmpty(args.createdBy)) {
    assert(args.createdBy!.length <= 1000, '"Created by" is limited to 1000 users');
    const createdByAccounts = await fetchAccountsWithReferences(args.createdBy!, fetchAccountParams);
    createdByUsers = await models.User.findAll({
      attributes: ['id'],
      where: { CollectiveId: { [Op.in]: uniq(createdByAccounts.map(a => a.id)) } },
      raw: true,
    });
    if (createdByUsers.length === 0) {
      throw new NotFound('No users found for the specified createdBy accounts');
    }
  }

  // The user behind an incognito contribution (`Orders.CreatedByUserId`) must stay hidden. Mirroring `Order.createdByAccount`,
  // it can only be revealed to root, the admins of the incognito profile (the contributor themselves) and the admins or
  // accountants of the recipient's fiscal host. Filtering by creator (`createdBy`, `createdByUsers`) must apply the same rule.
  const restrictIncognitoCreators = !isRemoteUserRoot(req);
  const incognitoCreatorAccess = {
    fromCollectiveIds: req.remoteUser ? Array.from(req.remoteUser.getCollectiveIdsForRoles([MemberRoles.ADMIN])) : [],
    hostCollectiveIds: req.remoteUser
      ? Array.from(req.remoteUser.getCollectiveIdsForRoles([MemberRoles.ADMIN, MemberRoles.ACCOUNTANT]))
      : [],
  };

  const isCollectiveAdmin = req.remoteUser?.isAdminOfCollective(account);
  const isHostAdmin = account?.hasMoneyManagement && isCollectiveAdmin;
  const parsedSearchTerm = parseSearchTerm(args.searchTerm);
  const isHostAdminEmailSearch = isHostAdmin && parsedSearchTerm.type === 'email';
  const hasSearchTerm = !!parsedSearchTerm.term;

  // Fields searched on the contribution itself. Its accounts (and its author, for emails) are searched through joins
  // by `buildKyselySearchConditions`, or resolved first by `buildSearchArms`.
  const searchIdFields = ['Orders.id'];
  const searchTextFields = [
    'Orders.description',
    ...(isCollectiveAdmin
      ? [
          sql`"Orders".data->>'ponumber'`,
          sql`"Orders".data#>>'{fromAccountInfo,name}'`,
          sql`"Orders".data->>'paymentReference'`,
        ]
      : []),
  ];
  const searchEmailFields = isCollectiveAdmin ? [sql<string>`lower("Orders".data#>>'{fromAccountInfo,email}')`] : [];
  const searchStringArrayFields = ['Orders.tags'];
  const searchStringArrayTransformFn = (str: string) => str.toLowerCase();

  // On large hosts, searching through the joined accounts has to visit every contribution of the host. When the term
  // is selective, look for the matching contributions first, then apply the other filters to them.
  const searchArms = !hasSearchTerm
    ? null
    : await buildSearchArms(args.searchTerm!, {
        table: 'Orders',
        accountIdFields: ['Orders.CollectiveId', 'Orders.FromCollectiveId'],
        userIdFields: isHostAdminEmailSearch ? ['Orders.CreatedByUserId'] : [],
        idFields: searchIdFields,
        textFields: searchTextFields,
        emailFields: searchEmailFields.map(field => ({
          field,
          // Predicate of "Orders_data_fromAccountInfo_email_search_idx"
          indexPredicate: sql<SqlBool>`COALESCE("Orders".data#>>'{fromAccountInfo,email}', '') <> ''`,
        })),
        stringArrayFields: searchStringArrayFields,
        stringArrayTransformFn: searchStringArrayTransformFn,
        publicIdFields: [{ field: 'Orders.publicId', prefix: EntityShortIdPrefix.Order }],
      });

  // Passing `host` only skips this filter for the admins and accountants of that host
  const shouldApplyPrivateRecipientVisibilityFilter =
    !isRemoteUserRoot(req) && !(host && req.remoteUser?.hasRole(MemberRolesForPrivateAccounts, host.id));
  const kysely = getKysely();
  const query = kysely
    .with('filterByAccounts', db => {
      return db
        .selectFrom('Collectives')
        .select('id')
        .where('Collectives.deletedAt', 'is', null)
        .$if((account && !isEmpty(hostedAccounts)) as boolean, qb => {
          return qb.where(({ or, eb }) => {
            const ors: Expression<SqlBool>[] = [];
            ors.push(eb('id', 'in', uniq(hostedAccounts!.map(h => h.id))));
            if (args.includeChildrenAccounts) {
              ors.push(
                eb('ParentCollectiveId', 'in', uniq(hostedAccounts!.map(h => h.id))).and(
                  eb('type', '!=', CollectiveType.VENDOR),
                ),
              );
            }

            if (
              !args.includeChildrenAccounts &&
              hostContext === 'INTERNAL' &&
              hostedAccounts!.some(h => h.id === account!.id)
            ) {
              ors.push(eb('ParentCollectiveId', '=', account!.id).and(eb('type', '!=', CollectiveType.VENDOR)));
            }

            return or(ors);
          });
        });
    })
    .selectFrom('Orders')
    .innerJoin('Collectives as collective', join =>
      join.onRef('collective.id', '=', 'Orders.CollectiveId').on('collective.deletedAt', 'is', null),
    )
    .innerJoin('Collectives as fromCollective', join =>
      join.onRef('fromCollective.id', '=', 'Orders.FromCollectiveId').on('fromCollective.deletedAt', 'is', null),
    )
    .where('Orders.deletedAt', 'is', null)
    .$if(shouldApplyPrivateRecipientVisibilityFilter, qb => {
      return qb.where(({ or, eb }) => {
        const ors: Expression<SqlBool>[] = [eb('collective.isPrivate', '=', false)];

        if (req.remoteUser) {
          const directAccess = Array.from(req.remoteUser.getCollectiveIdsForRoles(MemberRolesForPrivateAccounts));
          ors.push(eb('Orders.FromCollectiveId', 'in', [req.remoteUser.CollectiveId, ...directAccess]));
          if (directAccess.length > 0) {
            ors.push(eb('Orders.CollectiveId', 'in', directAccess));
            ors.push(eb('collective.ParentCollectiveId', 'in', directAccess));
            ors.push(eb('collective.HostCollectiveId', 'in', directAccess));
          }
        }

        return or(ors);
      });
    })
    .$if((account && !isEmpty(hostedAccounts)) as boolean, qb => {
      return qb.where(({ or, eb }) => {
        const ors: Expression<SqlBool>[] = [];
        ors.push(eb('Orders.CollectiveId', 'in', eb.selectFrom('filterByAccounts').select('id')));
        ors.push(eb('Orders.FromCollectiveId', 'in', eb.selectFrom('filterByAccounts').select('id')));
        return or(ors);
      });
    })
    .$if(!isEmpty(args.accountingCategory), qb => {
      return qb
        .leftJoin('AccountingCategories', 'AccountingCategories.id', 'Orders.AccountingCategoryId')
        .where(({ or, eb }) => {
          const ors: Expression<SqlBool>[] = [];
          if (uniq(args.accountingCategory).some(c => c !== UncategorizedValue)) {
            ors.push(
              eb(
                'AccountingCategories.code',
                'in',
                uniq(args.accountingCategory).filter(c => c !== UncategorizedValue),
              ),
            );
          }
          if (args.accountingCategory!.includes(UncategorizedValue)) {
            ors.push(eb('Orders.AccountingCategoryId', 'is', null));
          }
          return or(ors);
        });
    })
    .$if(!!account && !!oppositeAccount, qb => {
      return qb.where(({ eb, or }) => {
        const ors: Expression<SqlBool>[] = [];
        ors.push(eb('Orders.CollectiveId', '=', oppositeAccount!.id));
        ors.push(eb('Orders.FromCollectiveId', '=', oppositeAccount!.id));
        return or(ors);
      });
    })
    .$if(!!host, qb => {
      return qb.where('collective.HostCollectiveId', '=', host!.id).where(isApproved('collective'));
    })
    .$if(!!account, qb => {
      function accountConditionOrs(
        join: 'collective' | 'fromCollective',
        eb: ExpressionBuilder<
          DatabaseWithViews & { collective: KyselifyModel<Collective>; fromCollective: KyselifyModel<Collective> },
          'collective' | 'fromCollective' | 'Orders'
        >,
      ) {
        const ors: Expression<SqlBool>[] = [];

        switch (hostContext) {
          case 'ALL':
            if (account!.hasMoneyManagement) {
              ors.push(eb(`${join}.HostCollectiveId`, '=', account!.id).and(isApproved(join)));
            } else {
              ors.push(eb(`${join}.id`, '=', account!.id));
            }
            break;
          case 'INTERNAL':
            ors.push(eb(join === 'collective' ? 'Orders.CollectiveId' : 'Orders.FromCollectiveId', '=', account!.id));
            ors.push(
              eb(`${join}.ParentCollectiveId`, '=', account!.id).and(eb(`${join}.type`, '!=', CollectiveType.VENDOR)),
            );
            break;
          case 'HOSTED':
            ors.push(
              eb(`${join}.HostCollectiveId`, '=', account!.id)
                .and(eb(join === 'collective' ? 'Orders.CollectiveId' : 'Orders.FromCollectiveId', '!=', account!.id))
                .and(isApproved(join))
                .and(
                  eb(`${join}.ParentCollectiveId`, '!=', account!.id).or(eb(`${join}.ParentCollectiveId`, 'is', null)),
                ),
            );
            break;
          default:
            ors.push(eb(join === 'collective' ? 'Orders.CollectiveId' : 'Orders.FromCollectiveId', '=', account!.id));
            if (args.includeChildrenAccounts) {
              ors.push(
                eb(`${join}.ParentCollectiveId`, '=', account!.id).and(eb(`${join}.type`, '!=', CollectiveType.VENDOR)),
              );
            }

            if (incognitoProfile) {
              ors.push(
                eb(join === 'collective' ? 'Orders.CollectiveId' : 'Orders.FromCollectiveId', '=', incognitoProfile.id),
              );
            }
            break;
        }

        return ors;
      }

      return qb.where(({ eb, or }) => {
        const ors: Expression<SqlBool>[] = [];
        if (!args.filter || args.filter === 'INCOMING') {
          ors.push(...accountConditionOrs('collective', eb));
        }
        if (!args.filter || args.filter === 'OUTGOING') {
          ors.push(...accountConditionOrs('fromCollective', eb));
        }

        return or(ors);
      });
    })
    .$if(!!searchArms, qb => qb.where('Orders.id', 'in', searchArms))
    .$if((isHostAdminEmailSearch && hasSearchTerm && !searchArms) as boolean, qb =>
      qb.leftJoin('Users', join =>
        join.onRef('Users.id', '=', 'Orders.CreatedByUserId').on('Users.deletedAt', 'is', null),
      ),
    )
    .$if(hasSearchTerm && !searchArms, qb =>
      buildKyselySearchConditions(args.searchTerm!, {
        idFields: searchIdFields,
        slugFields: ['collective.slug', 'fromCollective.slug'],
        textFields: ['collective.name', 'fromCollective.name', ...searchTextFields],
        emailFields: [...searchEmailFields, isHostAdminEmailSearch && 'Users.email'].filter(Boolean) as (
          string | RawBuilder<string>
        )[],
        stringArrayFields: searchStringArrayFields,
        stringArrayTransformFn: searchStringArrayTransformFn,
        publicIdFields: [
          { field: 'Orders.publicId', prefix: EntityShortIdPrefix.Order },
          {
            field: ['collective.publicId', 'fromCollective.publicId'],
            prefix: EntityShortIdPrefix.Collective,
          },
        ],
      })(qb),
    )
    .$if(!!args.oppositeAccountScope, qb => {
      const isInternalScope = args.oppositeAccountScope === 'INTERNAL';
      return qb.where(({ eb, not, and, or }) => {
        type JoinAlias = 'collective' | 'fromCollective';
        const orderIdField = (join: JoinAlias) =>
          join === 'collective' ? ('Orders.CollectiveId' as const) : ('Orders.FromCollectiveId' as const);

        // Host-level scoping: "internal" means hosted by the same fiscal host.
        // The HostCollectiveId IS NOT NULL guard ensures null-safe negation via not().
        const isWithinHost = (join: JoinAlias) =>
          eb(`${join}.HostCollectiveId`, 'is not', null)
            .and(eb(`${join}.HostCollectiveId`, '=', oppositeAccountScopeHostId))
            .and(isApproved(join));
        const isOutsideHost = (join: JoinAlias) => not(isWithinHost(join));

        // Account-level scoping: "internal" means the account itself or a non-vendor child.
        // The ParentCollectiveId IS NOT NULL guard ensures null-safe negation via not().
        const isWithinHierarchy = (join: JoinAlias) =>
          or([
            eb(orderIdField(join), '=', oppositeAccountScopeAccountId),
            eb(`${join}.ParentCollectiveId`, 'is not', null)
              .and(eb(`${join}.ParentCollectiveId`, '=', oppositeAccountScopeAccountId))
              .and(eb(`${join}.type`, '!=', CollectiveType.VENDOR)),
          ]);
        const isOutsideHierarchy = (join: JoinAlias) => not(isWithinHierarchy(join));

        const isWithinScope = oppositeAccountScopeHostId ? isWithinHost : isWithinHierarchy;
        const isOutsideScope = oppositeAccountScopeHostId ? isOutsideHost : isOutsideHierarchy;

        const oppositeJoins: JoinAlias[] =
          args.filter === 'INCOMING'
            ? ['fromCollective']
            : args.filter === 'OUTGOING'
              ? ['collective']
              : ['collective', 'fromCollective'];

        if (isInternalScope) {
          return and(oppositeJoins.map(join => isWithinScope(join)));
        } else {
          return or(oppositeJoins.map(join => isOutsideScope(join)));
        }
      });
    })
    .$if(paymentMethods.length > 0, qb => qb.where('PaymentMethodId', 'in', uniq(paymentMethods.map(pm => pm.id))))
    .$if(manualPaymentProviders.length > 0, qb =>
      qb.where('ManualPaymentProviderId', 'in', uniq(manualPaymentProviders.map(mp => mp.id))),
    )
    .$if(!isEmpty(args.paymentMethodService) || !isEmpty(args.paymentMethodType), qb => {
      const services = uniq(args.paymentMethodService);
      const hasOpenCollective = !services?.length || services.includes(PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE);
      const types = uniq(args.paymentMethodType?.map(type => type || PAYMENT_METHOD_TYPE.MANUAL)); // We historically used 'null' to fetch for manual payments
      const hasManual = hasOpenCollective && (!types?.length || types.includes(PAYMENT_METHOD_TYPE.MANUAL));
      const hasOnlyManual = hasManual && services?.length <= 1 && types?.length === 1;

      return qb
        .$if(hasOnlyManual, qb => {
          return qb.where('PaymentMethodId', 'is', null);
        })
        .$if(!hasOnlyManual, qb => {
          const joined = hasManual
            ? qb.leftJoin('PaymentMethods', 'PaymentMethods.id', 'Orders.PaymentMethodId')
            : qb.innerJoin('PaymentMethods', 'PaymentMethods.id', 'Orders.PaymentMethodId');
          return joined
            .$if(!isEmpty(services), qb => {
              return qb.where('PaymentMethods.service', 'in', services as PAYMENT_METHOD_SERVICE[]);
            })
            .$if(!isEmpty(types), qb => {
              return qb.where('PaymentMethods.type', 'in', types as PAYMENT_METHOD_TYPE[]);
            })
            .$if(hasManual, qb => {
              return qb.where('PaymentMethodId', 'is not', null);
            });
        });
    })
    .$if(!!(args.amount?.gte || args.amount?.lte), qb => {
      if (args.amount!.gte && args.amount!.lte) {
        assert(args.amount!.gte.currency === args.amount!.lte.currency, 'Amount range must have the same currency');
      }

      const currency = args.amount!.gte?.currency || args.amount!.lte?.currency;
      const gte = args.amount!.gte && getValueInCentsFromAmountInput(args.amount!.gte);
      const lte = args.amount!.lte && getValueInCentsFromAmountInput(args.amount!.lte);

      return qb.where(({ eb }) => {
        const converted = eb
          .case()
          .when(eb('Orders.currency', '=', currency as SupportedCurrency))
          .then(eb.ref('Orders.totalAmount'))
          .else(
            eb.fn.coalesce(
              sql<number>`fx_rate(${eb.ref('Orders.currency')}, ${currency}, COALESCE(${eb.ref('Orders.processedAt')}, ${eb.ref('Orders.createdAt')})) * ${eb.ref('Orders.totalAmount')}`,
              eb.ref('Orders.totalAmount'),
            ),
          )
          .end();

        if (gte === lte) {
          return eb(converted, '=', gte!);
        }
        if (isNumber(gte) && isNumber(lte)) {
          return sql`${converted} between ${gte} and ${lte}`;
        }
        if (isNumber(gte)) {
          return eb(converted, '>=', gte);
        }

        return eb(converted, '<=', lte!);
      });
    })
    .$if(!(args.amount?.gte || args.amount?.lte), qb =>
      qb
        .$if(!!args.minAmount, qb => qb.where('totalAmount', '>=', args.minAmount!))
        .$if(!!args.maxAmount, qb => qb.where('totalAmount', '<=', args.maxAmount!)),
    )
    .$if(!!args.dateFrom, qb => qb.where('Orders.createdAt', '>=', args.dateFrom!))
    .$if(!!args.dateTo, qb => qb.where('Orders.createdAt', '<=', args.dateTo!))
    .$if(!!args.expectedDateFrom, qb => qb.where(sql`"Orders".data->>'expectedAt'"`, '>=', args.expectedDateFrom))
    .$if(!!args.expectedDateTo, qb => qb.where(sql`"Orders".data->>'expectedAt'"`, '<=', args.expectedDateTo))

    .$if(!!args.chargedDateFrom || !!args.chargedDateTo, qb => {
      if (args.chargedDateFrom && args.chargedDateTo) {
        assert(
          Math.abs(moment(args.chargedDateFrom).diff(args.chargedDateTo, 'days')) <= 366,
          new Forbidden('Cannot query more than 366 days at a time for charged date range'),
        );
      } else if (args.chargedDateFrom) {
        assert(
          Math.abs(moment(args.chargedDateFrom).diff(moment().utc(), 'days')) <= 366,
          new Forbidden('Cannot query more than 366 days at a time for charged date range'),
        );
      } else if (args.chargedDateTo) {
        assert(
          Math.abs(moment('2015-01-01').diff(args.chargedDateTo, 'days')) <= 366,
          new Forbidden('Cannot query more than 366 days at a time for charged date range'),
        );
      }

      const isChargedTransaction = ({ and, eb }: ExpressionBuilder<DatabaseWithViews, 'Transactions'>) => {
        const ands: Expression<SqlBool>[] = [];
        if (args.chargedDateFrom) {
          ands.push(
            eb(
              eb.fn.coalesce(eb.ref('Transactions.clearedAt'), eb.ref('Transactions.createdAt')),
              '>=',
              args.chargedDateFrom,
            ),
          );
        }
        if (args.chargedDateTo) {
          ands.push(
            eb(
              eb.fn.coalesce(eb.ref('Transactions.clearedAt'), eb.ref('Transactions.createdAt')),
              '<=',
              args.chargedDateTo,
            ),
          );
        }

        ands.push(eb('Transactions.deletedAt', 'is', null));
        ands.push(eb('Transactions.type', '=', 'CREDIT'));
        ands.push(eb('Transactions.isRefund', 'is', false));
        ands.push(eb('Transactions.RefundTransactionId', 'is', null));
        ands.push(eb('Transactions.kind', 'in', [TransactionKind.CONTRIBUTION, TransactionKind.ADDED_FUNDS]));

        return and(ands);
      };

      // Orders scoped to a few accounts (an account's own contributions, or the ones between two accounts): check each
      // order's transactions with a semi-join. Joining the list of all orders charged in the period would read every
      // contribution of the platform for that period (24 s in production for 7 orders).
      // Host-wide or unscoped queries keep the join, which is faster when most of the period's orders match.
      const isScopedToAccounts =
        !!account && !host && hostContext !== 'HOSTED' && !(hostContext === 'ALL' && account.hasMoneyManagement);
      if (isScopedToAccounts) {
        return qb.where(({ exists, selectFrom }) =>
          exists(
            selectFrom('Transactions')
              .select(sql`1`.as('one'))
              .whereRef('Transactions.OrderId', '=', 'Orders.id')
              .where(isChargedTransaction),
          ),
        );
      }

      return qb.innerJoin(
        expressionBuilder<DatabaseWithViews, 'Transactions'>()
          .selectFrom('Transactions')
          .distinctOn('Transactions.OrderId')
          .select('OrderId')
          .where(isChargedTransaction)
          .as('ChargedTransactions'),
        join => join.onRef('Orders.id', '=', 'ChargedTransactions.OrderId'),
      );
    })

    .$if(!isEmpty(args.status), qb => qb.where('status', 'in', args.status as OrderStatuses[]))
    .$if(!isEmpty(args.status) && args.status!.includes(OrderStatuses.PAUSED) && !isEmpty(args.pausedBy), qb =>
      qb.where(sql`"Orders".data->>'pausedBy'`, 'in', args.pausedBy),
    )
    .$if(!isEmpty(tierIds), qb => {
      return qb
        .innerJoin('Tiers', 'Orders.TierId', 'Tiers.id')
        .where('Tiers.id', 'in', tierIds)
        .where('Tiers.deletedAt', 'is', null);
    })
    .$if(!!tier, qb => qb.where('TierId', '=', tier!.id))
    .leftJoin('Subscriptions', join =>
      join.onRef('Orders.SubscriptionId', '=', 'Subscriptions.id').on('Subscriptions.deletedAt', 'is', null),
    )
    .$if(!isEmpty(args.frequency), qb => {
      return qb.where(({ eb, or }) => {
        const ors: Expression<SqlBool>[] = [];

        if (args.frequency!.includes('ONETIME')) {
          ors.push(eb('SubscriptionId', 'is', null));
        }

        const intervals = compact([
          args.frequency!.includes('MONTHLY') && 'month',
          args.frequency!.includes('YEARLY') && 'year',
        ]);

        if (intervals.length) {
          ors.push(eb('Subscriptions.interval', 'in', intervals));
        }

        return or(ors);
      });
    })
    .$if(args.onlySubscriptions as boolean, qb => {
      return qb.where(({ eb, or }) => {
        const ors: Expression<SqlBool>[] = [];

        ors.push(eb('SubscriptionId', 'is not', null));
        ors.push(eb('Orders.interval', 'in', ['year', 'month']).and(eb('status', '=', OrderStatuses.PROCESSING)));

        return or(ors);
      });
    })
    .$if(args.onlyActiveSubscriptions as boolean, qb => {
      return qb.where('Subscriptions.isActive', '=', true);
    })
    .$if(!!args.expectedFundsFilter, qb => {
      switch (args.expectedFundsFilter) {
        case 'ONLY_MANUAL':
          return qb.where(sql`"Orders".data#>>'{isManualContribution}'`, '=', true);
        case 'ONLY_PENDING':
          return qb.where(sql`"Orders".data#>>'{isPendingContribution}'`, '=', true);
        default:
          return qb.where(({ and, eb }) => {
            const ands: Expression<SqlBool>[] = [];
            ands.push(eb(sql`"Orders".data#>>'{isPendingContribution}'`, '=', true));
            ands.push(eb(sql`"Orders".data#>>'{isManualContribution}'`, '=', true));
            return and(ands);
          });
      }
    })
    .$if(!args.expectedFundsFilter && isEmpty(args.status), qb =>
      qb.where('Orders.status', '!=', OrderStatuses.PENDING),
    )
    .$if(!isEmpty(createdByUsers), qb => qb.where('Orders.CreatedByUserId', 'in', uniq(createdByUsers.map(u => u.id))))
    .$if(!isEmpty(createdByUsers) && restrictIncognitoCreators, qb =>
      qb.where(({ eb, or }) => {
        const ors: Expression<SqlBool>[] = [eb('fromCollective.isIncognito', '=', false)];
        if (incognitoCreatorAccess.fromCollectiveIds.length) {
          ors.push(eb('Orders.FromCollectiveId', 'in', incognitoCreatorAccess.fromCollectiveIds));
        }
        if (incognitoCreatorAccess.hostCollectiveIds.length) {
          ors.push(eb('collective.HostCollectiveId', 'in', incognitoCreatorAccess.hostCollectiveIds));
        }
        return or(ors);
      }),
    );

  // An exact total has to visit every matching order: seconds for a host with more than a million of them. With
  // `maxTotalCount`, the count stops after that many orders (+ 1, to know whether there are more).
  const maxTotalCount = args.maxTotalCount;
  const countUpToMax = memoize(() =>
    kysely
      .selectFrom(
        query
          .select(sql<number>`1`.as('one'))
          .limit(maxTotalCount! + 1)
          .as('countedOrders'),
      )
      .select(kysely.fn.countAll<number>().as('totalCount'))
      .executeTakeFirstOrThrow()
      .then(result => Number(result.totalCount)),
  );

  return {
    nodes: () =>
      query
        .selectAll('Orders')
        .limit(args.limit && args.limit > 0 ? args.limit : 100)
        .offset(args.offset && args.offset > 0 ? args.offset : 0)
        .$if(args.orderBy.field === 'lastChargedAt', qb =>
          qb.orderBy(
            sql<number>`COALESCE("Subscriptions"."lastChargedAt", "Orders"."createdAt")`,
            (args.orderBy.direction?.toLowerCase() as OrderByModifiers) ?? 'desc',
          ),
        )
        .$if(args.orderBy.field !== 'lastChargedAt', qb =>
          qb.orderBy(
            // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- `{}` is Kysely's "no select" output type here
            args.orderBy.field as OrderByExpression<DatabaseWithViews, 'Orders', {}>,
            (args.orderBy.direction?.toLowerCase() as OrderByModifiers) ?? 'desc',
          ),
        )
        .execute()
        .then(kyselyToSequelizeModels(models.Order)),
    totalCount: () =>
      maxTotalCount
        ? countUpToMax().then(count => Math.min(count, maxTotalCount))
        : query
            .select(kysely.fn.countAll<number>().as('totalCount'))
            .executeTakeFirstOrThrow()
            .then(result => result?.totalCount ?? 0),
    totalCountIsCapped: () => (maxTotalCount ? countUpToMax().then(count => count > maxTotalCount) : false),
    limit: args.limit,
    offset: args.offset,
    createdByUsers: async (subArgs: { limit?: number; offset?: number; searchTerm?: string } = {}) => {
      if (!args.filter) {
        throw new Forbidden('The `filter` argument (INCOMING or OUTGOING) is required when querying createdByUsers');
      }
      if (!account) {
        throw new Forbidden(
          'The `account` argument (or using `account.orders`) is required when querying createdByUsers',
        );
      }

      const { limit = 10, offset = 0, searchTerm } = subArgs;

      const searchConditions = buildSearchConditions(searchTerm, {
        slugFields: ['slug'],
        textFields: ['name'],
        publicIdFields: [{ field: 'publicId', prefix: EntityShortIdPrefix.Collective }],
      });

      const ordersInclude: Includeable[] = [];

      const fromCollectiveConditions: WhereOptions[] = [];
      const collectiveConditions: WhereOptions[] = [];

      const accountConditions = getCollectivesCondition(
        account,
        args.includeChildrenAccounts,
        args.hostContext,
        hostedAccounts,
      );

      if (args.filter === 'OUTGOING') {
        fromCollectiveConditions.push(accountConditions);
      } else {
        collectiveConditions.push(accountConditions);
      }

      // Same visibility rule as `nodes` for orders to private accounts. It references both sides of the order, so like
      // `incognitoCreatorsConditions` below, it must go in the top-level WHERE.
      const privateRecipientConditions: WhereOptions[] = [];
      if (shouldApplyPrivateRecipientVisibilityFilter) {
        const privateRecipientOrs: WhereOptions[] = [{ '$user.orders.collective.isPrivate$': false }];
        if (req.remoteUser) {
          const directAccess = Array.from(req.remoteUser.getCollectiveIdsForRoles(MemberRolesForPrivateAccounts));
          privateRecipientOrs.push({
            '$user.orders.FromCollectiveId$': { [Op.in]: [req.remoteUser.CollectiveId, ...directAccess] },
          });
          if (directAccess.length > 0) {
            privateRecipientOrs.push(
              { '$user.orders.CollectiveId$': { [Op.in]: directAccess } },
              { '$user.orders.collective.ParentCollectiveId$': { [Op.in]: directAccess } },
              { '$user.orders.collective.HostCollectiveId$': { [Op.in]: directAccess } },
            );
          }
        }
        privateRecipientConditions.push({ [Op.or]: privateRecipientOrs });
      }

      // Both accounts are always joined, as they're needed to hide the creators of incognito contributions
      ordersInclude.push(
        {
          association: 'fromCollective',
          required: true,
          attributes: [],
          ...(fromCollectiveConditions.length ? { where: { [Op.and]: fromCollectiveConditions } } : {}),
        },
        {
          association: 'collective',
          required: true,
          attributes: [],
          ...(collectiveConditions.length ? { where: { [Op.and]: collectiveConditions } } : {}),
        },
      );

      // Hide the creators of incognito contributions. These conditions reference the nested joins, so they must
      // go in the top-level WHERE (include `where`s are rendered in the JOIN ON clauses, before the nested joins).
      const incognitoCreatorsConditions: WhereOptions[] = [];
      if (restrictIncognitoCreators) {
        const incognitoOrs: WhereOptions[] = [{ '$user.orders.fromCollective.isIncognito$': false }];
        if (incognitoCreatorAccess.fromCollectiveIds.length) {
          incognitoOrs.push({
            '$user.orders.FromCollectiveId$': { [Op.in]: incognitoCreatorAccess.fromCollectiveIds },
          });
        }
        if (incognitoCreatorAccess.hostCollectiveIds.length) {
          incognitoOrs.push({
            '$user.orders.collective.HostCollectiveId$': { [Op.in]: incognitoCreatorAccess.hostCollectiveIds },
          });
        }
        incognitoCreatorsConditions.push({ [Op.or]: incognitoOrs });
      }

      const ordersWhere: WhereOptions = {};

      if (args.expectedFundsFilter) {
        if (args.expectedFundsFilter === 'ONLY_MANUAL') {
          ordersWhere['data.isManualContribution'] = 'true';
        } else if (args.expectedFundsFilter === 'ONLY_PENDING') {
          ordersWhere['data.isPendingContribution'] = 'true';
        } else {
          Object.assign(ordersWhere, {
            [Op.or]: {
              'data.isPendingContribution': 'true',
              'data.isManualContribution': 'true',
            },
          });
        }
      }
      if (args.status && args.status.length > 0) {
        ordersWhere['status'] = { [Op.in]: args.status };
      }

      const queryOptions = {
        where: {
          deletedAt: null,
          ...(searchConditions.length ? { [Op.or]: searchConditions } : {}),
          ...(incognitoCreatorsConditions.length || privateRecipientConditions.length
            ? { [Op.and]: [...incognitoCreatorsConditions, ...privateRecipientConditions] }
            : {}),
        },
        include: [
          {
            association: 'user',
            required: true,
            attributes: [],
            include: [
              {
                association: 'orders',
                required: true,
                attributes: [],
                where: ordersWhere,
                include: ordersInclude,
              },
            ],
          },
        ],
      };

      return {
        nodes: models.Collective.findAll({
          ...queryOptions,
          order: [['name', 'ASC']],
          offset,
          limit,
          subQuery: false,
        }),
        totalCount: models.Collective.count({
          ...queryOptions,
          distinct: true,
          col: 'id',
        }),
        limit,
        offset,
      };
    },
  };
};

// Using a generator to avoid circular dependencies (OrderCollection -> Order -> PaymentMethod -> OrderCollection -> ...)
const getOrdersCollectionQuery = () => ({
  type: new GraphQLNonNull(GraphQLOrderCollection),
  extensions: { cost: { weight: searchCollectionWeight } },
  args: {
    account: {
      type: GraphQLAccountReferenceInput,
      description: 'Return only orders made from/to account',
    },
    ...OrdersCollectionArgs,
  },
  async resolve(_: void, args: OrdersCollectionArgsType, req: express.Request): Promise<CollectionReturnType> {
    return OrdersCollectionResolver(args as OrdersCollectionArgsType, req);
  },
});

export default getOrdersCollectionQuery;
