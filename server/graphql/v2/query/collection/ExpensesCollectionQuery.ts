import assert from 'assert';

import express from 'express';
import {
  GraphQLBoolean,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLString,
} from 'graphql';
import { GraphQLDateTime, GraphQLJSON } from 'graphql-scalars';
import { sql, type SqlBool } from 'kysely';
import { isEmpty, isNil, sum, uniq } from 'lodash';
import {
  type IncludeOptions,
  OrderItem,
  QueryTypes,
  Sequelize,
  Utils as SequelizeUtils,
  WhereOptions,
} from 'sequelize';

import { expenseStatus, roles } from '../../../../constants';
import ActivityTypes from '../../../../constants/activities';
import { CollectiveType } from '../../../../constants/collectives';
import { SupportedCurrency } from '../../../../constants/currencies';
import { MemberRolesForPrivateAccounts } from '../../../../constants/roles';
import { getBalancesWithVersionPerCollective } from '../../../../lib/budget';
import { loadFxRatesMap } from '../../../../lib/currency';
import { compileToInlineSQL } from '../../../../lib/kysely';
import { EntityShortIdPrefix } from '../../../../lib/permalink/entity-map';
import { assertCanSeeAllAccounts } from '../../../../lib/private-accounts';
import {
  buildSearchArms,
  buildSearchConditions,
  getSearchTermSQLConditions,
  parseSearchTerm,
  type SearchArmsQuery,
} from '../../../../lib/sql-search';
import { expenseMightBeSubjectToTaxForm } from '../../../../lib/tax-forms';
import { AccountingCategory, Collective, Op, sequelize } from '../../../../models';
import Expense, { ExpenseType } from '../../../../models/Expense';
import { PayoutMethodTypes } from '../../../../models/PayoutMethod';
import { validateExpenseCustomData } from '../../../common/expenses';
import { isRemoteUserRoot } from '../../../common/scope-check';
import { searchCollectionWeight } from '../../../cost/argument-costs';
import { BadRequest, Forbidden, NotFound, Unauthorized } from '../../../errors';
import { GraphQLExpenseCollection } from '../../collection/ExpenseCollection';
import { GraphQLActivityType } from '../../enum/ActivityType';
import GraphQLExpenseKYCStatusFilter from '../../enum/ExpenseKYCStatusFilter';
import GraphQLExpenseStatusFilter from '../../enum/ExpenseStatusFilter';
import { GraphQLExpenseType } from '../../enum/ExpenseType';
import GraphQLHostContext from '../../enum/HostContext';
import { GraphQLLastCommentBy } from '../../enum/LastCommentByType';
import { GraphQLPayoutMethodType } from '../../enum/PayoutMethodType';
import {
  type AccountReferenceInput,
  fetchAccountsWithReferences,
  fetchAccountWithReference,
  GraphQLAccountReferenceInput,
} from '../../input/AccountReferenceInput';
import { getValueInCentsFromAmountInput } from '../../input/AmountInput';
import { AmountRangeInputType, GraphQLAmountRangeInput } from '../../input/AmountRangeInput';
import {
  CHRONOLOGICAL_ORDER_INPUT_DEFAULT_VALUE,
  GraphQLChronologicalOrderInput,
} from '../../input/ChronologicalOrderInput';
import {
  fetchPayoutMethodWithReference,
  GraphQLPayoutMethodReferenceInput,
} from '../../input/PayoutMethodReferenceInput';
import { GraphQLVirtualCardReferenceInput } from '../../input/VirtualCardReferenceInput';
import { CollectionArgs, CollectionReturnType } from '../../interface/Collection';
import { UncategorizedValue } from '../../object/AccountingCategory';

type ExpensesWhere = {
  [Op.and]: WhereOptions[];
  [Op.or]?: ReturnType<typeof buildSearchConditions>;
  status?: string | string[] | { [Op.notIn]: string[] };
  onHold?: boolean;
  FromCollectiveId?: number[];
  CollectiveId?: number[];
  UserId?: number;
  type?: string | { [Op.in]: string[] };
  tags?: { [Op.contains]: string[] } | { [Op.is]: null };
  createdAt?: { [Op.gte]?: Date; [Op.lte]?: Date };
  amount?: { [Op.gte]?: number; [Op.lte]?: number };
  PayoutMethodId?: number;
  data?: { [Op.contains]: { customData: unknown } };
};

const updateFilterConditionsForReadyToPay = async (
  where: ExpensesWhere,
  include: IncludeOptions[],
  host: Collective | undefined,
  loaders: express.Request['loaders'],
): Promise<void> => {
  where['status'] = expenseStatus.APPROVED;
  where['onHold'] = false;

  // Get all collectives matching the search that have APPROVED expenses
  const expenses = await Expense.findAll({
    where,
    include,
    attributes: [
      'Expense.id',
      'Expense.type',
      'FromCollectiveId',
      'CollectiveId',
      'Expense.currency',
      'Expense.amount',
    ],
    group: ['Expense.id', 'Expense.FromCollectiveId', 'Expense.CollectiveId'],
    raw: true,
  });

  // Check tax forms
  const expensesIdsPendingTaxForms = new Set();
  let checkTaxForms = true;

  // No need to trigger the full query if the host doesn't have any tax forms requirement
  if (host) {
    const legalDocsCount = await host.countRequiredLegalDocuments({ where: { documentType: 'US_TAX_FORM' } });
    checkTaxForms = legalDocsCount > 0;
  }

  if (checkTaxForms) {
    const expensesSubjectToTaxForm = expenses.filter(expenseMightBeSubjectToTaxForm);
    if (expensesSubjectToTaxForm.length > 0) {
      const expenseIds = expensesSubjectToTaxForm.map(expense => expense.id);
      const requiredLegalDocs = await loaders.Expense.taxFormRequiredBeforePayment.loadMany(expenseIds);
      requiredLegalDocs.forEach((required, i) => {
        if (required) {
          expensesIdsPendingTaxForms.add(expenseIds[i]);
        }
      });

      where[Op.and].push({ id: { [Op.notIn]: Array.from(expensesIdsPendingTaxForms) } });
    }
  }

  // Tiny optimization: don't compute the balance for expenses that are pending tax forms
  const hasPendingTaxForm = (expense: Expense) => !expensesIdsPendingTaxForms.has(expense.id);
  const expensesWithoutPendingTaxForm = expensesIdsPendingTaxForms.size ? expenses.filter(hasPendingTaxForm) : expenses;
  if (!isEmpty(expensesWithoutPendingTaxForm)) {
    // Check the balances for these collectives. The following will emit an SQL like:
    // AND ((CollectiveId = 1 AND amount < 5000) OR (CollectiveId = 2 AND amount < 3000))
    const collectiveIds = uniq(expensesWithoutPendingTaxForm.map(e => e.CollectiveId));
    const balances = await getBalancesWithVersionPerCollective(collectiveIds, {
      withBlockedFunds: true,
      loaders,
    });
    const expensesWithBalance = expensesWithoutPendingTaxForm.filter(e => balances[e.CollectiveId]);
    const fxRates = await loadFxRatesMap(
      uniq(
        expensesWithBalance.map(expense => {
          const collectiveBalance = balances[expense.CollectiveId];
          return { fromCurrency: expense.currency, toCurrency: collectiveBalance.currency as SupportedCurrency };
        }),
      ),
    );

    const expenseIdsWithoutBalance = expensesWithoutPendingTaxForm
      .filter(expense => {
        // Platform settlements and platform billing are not paid out of the collective's balance,
        // so they must not be balance-gated (mirrors the frontend's getDisabledMessage exemption).
        if ([ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING].includes(expense.type)) {
          return false;
        }
        const collectiveBalance = balances[expense.CollectiveId];
        const hasBalance =
          collectiveBalance &&
          expense.amount * fxRates['latest'][expense.currency][collectiveBalance.currency] <= collectiveBalance.value;

        return !hasBalance;
      })
      .map(({ id }) => id);

    where[Op.and].push({ id: { [Op.notIn]: expenseIdsWithoutBalance } });
  }
};

/** When filtering by explicit accounts together with `host` or `fromHost`, ensure they belong to that fiscal host and match `hostContext`. */
const assertCollectivesMatchFiscalHostFilter = (
  collectives: Collective[],
  fiscalHost: Collective,
  hostContext: string | undefined,
) => {
  // Check host and accounts match
  if (collectives.some(c => c.HostCollectiveId !== fiscalHost.id || !c.isActive)) {
    throw new Error('Each selected account must be active and fiscally hosted by the given host.');
  }
  if (!hostContext || hostContext === 'ALL') {
    return;
  }

  // Check accounts match given host context filter.
  for (const account of collectives) {
    const isHostAccount = account.id === fiscalHost.id;
    const isHostChildAccount = account.ParentCollectiveId === fiscalHost.id;
    if (hostContext === 'INTERNAL' && !isHostAccount && !isHostChildAccount) {
      throw new Error(
        'When hostContext is INTERNAL, each account must be the fiscal host or a direct child collective.',
      );
    }
    if (hostContext === 'HOSTED' && (isHostAccount || isHostChildAccount)) {
      throw new Error('When hostContext is HOSTED, accounts cannot be the fiscal host or its direct children.');
    }
  }
};

/** Sequelize where fragment for INTERNAL / HOSTED on joined payer (`collective`) or payee (`fromCollective`). Undefined for ALL or unknown. */
const getHostContextConditions = (
  side: 'collective' | 'fromCollective',
  fiscalHost: Collective,
  hostContext: string,
): WhereOptions | undefined => {
  if (hostContext === 'INTERNAL') {
    return {
      [Op.or]: [{ [`$${side}.id$`]: fiscalHost.id }, { [`$${side}.ParentCollectiveId$`]: fiscalHost.id }],
    };
  }
  if (hostContext === 'HOSTED') {
    return {
      [`$${side}.id$`]: { [Op.ne]: fiscalHost.id },
      [Op.or]: [
        { [`$${side}.ParentCollectiveId$`]: { [Op.is]: null } },
        { [`$${side}.ParentCollectiveId$`]: { [Op.ne]: fiscalHost.id } },
      ],
    };
  }
  return undefined;
};

const buildExpenseCanCommentRoleSqlLiteral = (req: express.Request): ReturnType<typeof sequelize.literal> | null => {
  if (!req.remoteUser) {
    return sequelize.literal('FALSE'); // This will return an empty result set for all expenses
  } else if (isRemoteUserRoot(req)) {
    return null; // No restrictions for root users
  }

  const userCollectiveId = req.remoteUser.CollectiveId;
  const privilegedCollectiveIds = req.remoteUser.getCollectiveIdsForRoles([roles.ADMIN, roles.HOST, roles.ACCOUNTANT]);
  privilegedCollectiveIds.add(userCollectiveId);

  const replacements: Record<string, number | number[]> = {
    userId: req.remoteUser.id,
    privilegedCollectiveIds: Array.from(privilegedCollectiveIds),
  };

  const buildIsAdminOfCollectiveSql = (alias: string): string => {
    const idExpr = `"${alias}"."id"`;
    const parentExpr = `"${alias}"."ParentCollectiveId"`;
    return `(
      ${idExpr} IN (:privilegedCollectiveIds)
      OR (${parentExpr} IS NOT NULL AND ${parentExpr} IN (:privilegedCollectiveIds))
    )`;
  };

  const buildHostAdminRoleSql = (): string => {
    return `(
      CASE
        WHEN "Expense"."HostCollectiveId" IS NOT NULL THEN "Expense"."HostCollectiveId" IN (:privilegedCollectiveIds)
        WHEN "collective"."HostCollectiveId" IS NOT NULL THEN "collective"."HostCollectiveId" IN (:privilegedCollectiveIds)
        ELSE FALSE
      END
    )`;
  };

  const sql = `(
    ${buildIsAdminOfCollectiveSql('collective')}
    OR ${buildHostAdminRoleSql()}
    OR "Expense"."UserId" = :userId
    OR ${buildIsAdminOfCollectiveSql('fromCollective')}
  )`;

  return sequelize.literal(
    SequelizeUtils.formatNamedParameters(sql, replacements as { [key: string]: string | number | boolean }, 'postgres'),
  );
};

let hasSeenPrivateAccounts = false;

/**
 * Whether there are private accounts on the platform. Without any, the condition on private payees is left out of the
 * queries: the planner assumes that it removes half of the expenses, which changes the plan of some lists (measured on
 * a host with 500k expenses: 33 ms to 42 ms for its pending expenses, 36 ms to 90 ms to count the pending expenses of
 * the platform). Looking for a private account is a single index probe. Once there is one we stop looking: assuming
 * that there are private accounts is always safe.
 */
const hasPrivateAccounts = async (): Promise<boolean> => {
  if (!hasSeenPrivateAccounts) {
    const [result] = await sequelize.query<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM "Collectives" WHERE "isPrivate" = TRUE AND "deletedAt" IS NULL) AS "exists"`,
      { type: QueryTypes.SELECT },
    );
    hasSeenPrivateAccounts = result.exists;
  }

  return hasSeenPrivateAccounts;
};

/** The rules on private accounts that apply to a query, for `payees` to list the payees of the same expenses */
type PrivateAccountsFilters = {
  /** Expenses paid by a private account are only listed to the viewers who have access to it, or who submitted them */
  payers: boolean;
  /** With `payers`: whether all the expenses received by the accounts of the query are listed */
  includeReceivedSide: boolean;
  /** Expenses with a private payee are only listed to the viewers who have access to the payee or to the paying account */
  payees: boolean;
  /** The profile of the viewer and the accounts they are an admin or accountant of */
  viewerAccountIds: number[];
  /** The accounts the viewer is an admin or accountant of */
  directAccess: number[];
};

/**
 * SQL condition to only list the expenses with a private payee to the viewers who have access to the payee (it is their
 * own profile, or they are an admin or accountant of the payee, its host or its parent) or to the paying account (admin
 * or accountant of the collective, its parent or its host).
 *
 * Very few accounts are private. Looking them up once per query (with the "collectives_is_private" index) costs less
 * than joining the payee of every expense: on a collective with 28k expenses, counting takes the same time with this
 * condition and twice as long with the join.
 *
 * @param expense - alias of the expenses table in the query
 * @param collective - alias of the paying account, when the query joins it
 * @param scopedAccountIds - the paying accounts of the query, when it is on specific accounts and does not join them
 */
const getPrivatePayeesSqlCondition = (
  { viewerAccountIds, directAccess }: PrivateAccountsFilters,
  { expense, collective, scopedAccountIds }: { expense: string; collective?: string; scopedAccountIds?: number[] },
): string => {
  const viewerHasAccess = `"id" IN (:viewerAccountIds) OR "HostCollectiveId" IN (:viewerAccountIds) OR "ParentCollectiveId" IN (:viewerAccountIds)`;
  const orConditions = [
    `${expense}."FromCollectiveId" NOT IN (
      SELECT "id" FROM "Collectives" WHERE "isPrivate" = TRUE AND "deletedAt" IS NULL
      ${viewerAccountIds.length > 0 ? `AND (${viewerHasAccess}) IS NOT TRUE` : ''}
    )`,
  ];

  const payerAccess = `"id" IN (:directAccess) OR "ParentCollectiveId" IN (:directAccess) OR "HostCollectiveId" IN (:directAccess)`;
  if (directAccess.length > 0 && collective) {
    orConditions.push(
      `${expense}."CollectiveId" IN (:directAccess)`,
      `${collective}."ParentCollectiveId" IN (:directAccess)`,
      `${collective}."HostCollectiveId" IN (:directAccess)`,
    );
  } else if (directAccess.length > 0 && scopedAccountIds?.length) {
    orConditions.push(
      `${expense}."CollectiveId" IN (SELECT "id" FROM "Collectives" WHERE "id" IN (:scopedAccountIds) AND (${payerAccess}))`,
    );
  }

  return SequelizeUtils.formatNamedParameters(
    `(${orConditions.join(' OR ')})`.replace(/\s+/g, ' '),
    { viewerAccountIds, directAccess, scopedAccountIds } as unknown as { [key: string]: string | number | boolean },
    'postgres',
  );
};

export const ExpensesCollectionQueryArgs = {
  ...CollectionArgs,
  fromAccount: {
    type: GraphQLAccountReferenceInput,
    description: 'Reference of an account that is the payee of an expense',
  },
  fromAccounts: {
    type: new GraphQLList(GraphQLAccountReferenceInput),
    description: 'An alternative to filter by fromAccount (singular), both cannot be used together',
  },
  account: {
    type: GraphQLAccountReferenceInput,
    description: 'Reference of an account that is the payer of an expense',
  },
  accounts: {
    type: new GraphQLList(GraphQLAccountReferenceInput),
    description: 'An alternative to filter by accounts, both cannot be used together',
  },
  host: {
    type: GraphQLAccountReferenceInput,
    description: 'Return expenses only for this host (payer / collective side)',
  },
  fromHost: {
    type: GraphQLAccountReferenceInput,
    description:
      'Return expenses only for payees (fromCollective) hosted by this host. Cannot be used together with `host`.',
  },
  hostContext: {
    type: GraphQLHostContext,
    description:
      'If `host` or `fromHost` is provided, select whether to include ALL, INTERNAL or HOSTED accounts (payer when using `host`, payee when using `fromHost`).',
  },
  createdByAccount: {
    type: GraphQLAccountReferenceInput,
    description: 'Return expenses only created by this INDIVIDUAL account',
  },
  paidByAccount: {
    type: GraphQLAccountReferenceInput,
    description: 'Return expenses only paid by this INDIVIDUAL account',
  },
  approvedByAccount: {
    type: GraphQLAccountReferenceInput,
    description: 'Return expenses only approved by this INDIVIDUAL account',
  },
  rejectedByAccount: {
    type: GraphQLAccountReferenceInput,
    description: 'Return expenses only rejected by this INDIVIDUAL account',
  },
  invitedByAccount: {
    type: GraphQLAccountReferenceInput,
    description: 'Return expenses only invited by this INDIVIDUAL account',
  },
  status: {
    type: new GraphQLList(GraphQLExpenseStatusFilter),
    description: 'Use this field to filter expenses on their statuses',
  },
  type: {
    type: GraphQLExpenseType,
    description: 'Use this field to filter expenses on their type (RECEIPT/INVOICE)',
  },
  types: {
    type: new GraphQLList(GraphQLExpenseType),
  },
  tags: {
    type: new GraphQLList(GraphQLString),
    description: 'Only expenses that match these tags',
    deprecationReason: '2020-06-30: Please use tag (singular)',
  },
  tag: {
    type: new GraphQLList(GraphQLString),
    description: 'Only expenses that match these tags',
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
    description: 'Only return expenses where the amount is greater than or equal to this value (in cents)',
    deprecate: '2025-05-26: Please use amount instead',
  },
  maxAmount: {
    type: GraphQLInt,
    description: 'Only return expenses where the amount is lower than or equal to this value (in cents)',
    deprecate: '2025-05-26: Please use amount instead',
  },
  payoutMethodType: {
    type: GraphQLPayoutMethodType,
    description: 'Only return expenses that use the given type as payout method',
  },
  dateFrom: {
    type: GraphQLDateTime,
    description: 'Only return expenses that were created after this date',
  },
  dateTo: {
    type: GraphQLDateTime,
    description: 'Only return expenses that were created after this date',
  },
  searchTerm: {
    type: GraphQLString,
    description: 'The term to search',
  },
  includeChildrenExpenses: {
    type: new GraphQLNonNull(GraphQLBoolean),
    defaultValue: false,
    description: 'Whether to include expenses from children of the account (Events and Projects)',
  },
  customData: {
    type: GraphQLJSON,
    description:
      'Only return expenses that contains this custom data. Requires being an admin of the collective, payee or host.',
  },
  chargeHasReceipts: {
    type: GraphQLBoolean,
    description: 'Filter expenses of type charges based on presence of receipts',
  },
  virtualCards: {
    type: new GraphQLList(GraphQLVirtualCardReferenceInput),
    description: 'Filter expenses of type charges using these virtual cards',
  },
  lastCommentBy: {
    type: new GraphQLList(GraphQLLastCommentBy),
    description:
      'Filter expenses by the last user-role who replied to them. Requires some admin permissions on expenses.',
  },
  accountingCategory: {
    type: new GraphQLList(GraphQLString),
    description: 'Only return expenses that match these accounting categories',
  },
  payoutMethod: {
    type: GraphQLPayoutMethodReferenceInput,
    description: 'Only return transactions that are associated with this payout method',
  },
  activity: {
    description: 'Filter expenses by activities',
    type: new GraphQLInputObjectType({
      name: 'ExpenseActivityFilter',
      fields: () => ({
        individual: {
          type: GraphQLAccountReferenceInput,
          description: 'Activities triggered by this individual',
        },
        type: {
          type: new GraphQLList(new GraphQLNonNull(GraphQLActivityType)),
          description: 'The type(s) of activities to filter by',
        },
      }),
    }),
  },
  kycStatus: {
    type: GraphQLExpenseKYCStatusFilter,
    description: 'Filter expenses by KYC status',
  },
};

/**
 * A search uses the search arms (see `buildSearchArms`) when it is in all the expenses of a host that paid at least
 * this number of expenses. Measured with a rare term on hosts of 2.6k, 6k, 11k, 20k, 43k and 297k expenses: the
 * regular conditions take 0.24 s, 0.30 s, 0.48 s, 0.56 s, 0.75 s and 3.1 s, against 0.01 s to 0.12 s for the search
 * arms. Below this size, a search costs about the same as the page without a search (0.23 s to 0.25 s).
 */
const SEARCH_ARMS_MIN_HOST_EXPENSES = 5_000;

/**
 * Arguments with which a search still covers all the expenses of a host, or all the ones it paid. Any other argument
 * is a filter: the regular conditions then only have to visit a part of the expenses of the host.
 */
const HOST_WIDE_SEARCH_ARGS = new Set([
  'host',
  'hostContext',
  'searchTerm',
  'status',
  'orderBy',
  'limit',
  'offset',
  'includeChildrenExpenses',
]);

const isHostWideSearch = (args: Record<string, unknown>): boolean => {
  const isSet = (value: unknown) => value !== undefined && !(Array.isArray(value) && !value.length);
  const status = args.status as string[] | null | undefined;
  return (
    Object.entries(args).every(([name, value]) => HOST_WIDE_SEARCH_ARGS.has(name) || !isSet(value)) &&
    args.hostContext !== 'INTERNAL' &&
    (!status?.length || status.includes(expenseStatus.PAID))
  );
};

/**
 * Index-friendly version of the search conditions of `ExpensesCollectionQueryResolver` (see `buildSearchArms`), for a
 * search in all the expenses of a large host. Returns `null` when the regular conditions should be used:
 * - with another filter, or on a host that paid few expenses: the regular conditions only visit the expenses that
 *   pass the other filters, where the search arms first look for the matches of the term in all the expenses of the
 *   platform. Measured on a host with 297k expenses, for a name that matches 6,400 accounts: 0.19 s with the regular
 *   conditions and 0.38 s with the search arms among its 7.8k pending expenses, 0.72 s and 0.41 s among all of them.
 * - for a public ID: the regular conditions also match it as text (description, names, tags), where the search arms
 *   only match it exactly.
 */
const buildExpensesSearchArms = async (
  args: Record<string, unknown> & { searchTerm?: string },
  { host, isHostAdmin }: { host?: Collective; isHostAdmin: boolean },
): Promise<SearchArmsQuery | null> => {
  if (!host || !isHostWideSearch(args) || parseSearchTerm(args.searchTerm!).type === 'publicId') {
    return null;
  }

  return buildSearchArms(args.searchTerm!, {
    table: 'Expenses',
    // The expenses paid by the host, the only ones that reference it: they are counted with `expenses__host_paid_at`,
    // hence the condition on the status, which is the predicate of this index.
    minScope: {
      conditions: [
        sql<SqlBool>`"Expenses"."HostCollectiveId" = ${host.id}`,
        sql<SqlBool>`"Expenses"."status" NOT IN ('DRAFT', 'SPAM')`,
      ],
      rows: SEARCH_ARMS_MIN_HOST_EXPENSES,
    },
    // No `scope`: the arms have no index to use on the host of an expense (unpaid expenses don't reference it), and
    // the limit on the number of matches then applies to all the rows that the arms read.
    accountIdFields: ['Expenses.FromCollectiveId', 'Expenses.CollectiveId'],
    userAccountIdFields: ['Expenses.UserId'],
    userIdFields: isHostAdmin ? ['Expenses.UserId'] : [],
    idFields: ['Expenses.id'],
    textFields: ['Expenses.description'],
    dataFields: [
      sql`("Expenses"."data"#>>'{transactionId}')`,
      sql`("Expenses"."data"#>>'{transfer,id}')`,
      sql`("Expenses"."data"#>>'{transaction_id}')`,
      sql`("Expenses"."data"#>>'{batchGroup,id}')`,
      'Expenses.reference',
    ],
    amountFields: ['Expenses.amount'],
    stringArrayFields: ['Expenses.tags'],
    stringArrayTransformFn: (str: string) => str.toLowerCase(), // expense tags are stored lowercase
  });
};

type ExpensesAccountsArgs = {
  account?: AccountReferenceInput;
  accounts?: AccountReferenceInput[];
  fromAccount?: AccountReferenceInput;
  fromAccounts?: AccountReferenceInput[];
  host?: AccountReferenceInput;
  fromHost?: AccountReferenceInput;
  createdByAccount?: AccountReferenceInput;
  paidByAccount?: AccountReferenceInput;
  approvedByAccount?: AccountReferenceInput;
  rejectedByAccount?: AccountReferenceInput;
  invitedByAccount?: AccountReferenceInput;
};

const loadAllAccountsFromArgs = async (
  args: ExpensesAccountsArgs & Record<string, unknown>,
  req: express.Request,
): Promise<{
  fromAccounts: Collective[];
  accounts: Collective[];
  host?: Collective;
  fromHost?: Collective;
  createdByAccount?: Collective;
  paidByAccount?: Collective;
  approvedByAccount?: Collective;
  rejectedByAccount?: Collective;
  invitedByAccount?: Collective;
}> => {
  if (args.accounts && args.account) {
    throw new Error('accounts and account cannot be used together');
  }
  if (args.host && args.fromHost) {
    throw new Error('host and fromHost cannot be used together');
  }

  const fetchAccountParams = { loaders: req.loaders, throwIfMissing: true };
  const getAccountsPromise = async (): Promise<Collective[]> => {
    if (args.account) {
      return [await fetchAccountWithReference(args.account, fetchAccountParams)];
    } else if (args.accounts && args.accounts.length > 0) {
      return fetchAccountsWithReferences(args.accounts, fetchAccountParams);
    } else {
      return [];
    }
  };

  const getFromAccountPromise = async (): Promise<Collective[]> => {
    if (args.fromAccount) {
      return [await fetchAccountWithReference(args.fromAccount, fetchAccountParams)];
    } else if (args.fromAccounts && args.fromAccounts.length > 0) {
      return fetchAccountsWithReferences(args.fromAccounts, fetchAccountParams);
    } else {
      return [];
    }
  };

  const [
    accounts,
    fromAccounts,
    host,
    fromHost,
    createdByAccount,
    paidByAccount,
    approvedByAccount,
    rejectedByAccount,
    invitedByAccount,
  ] = await Promise.all([
    getAccountsPromise(),
    getFromAccountPromise(),
    args.host && fetchAccountWithReference(args.host, fetchAccountParams),
    args.fromHost && fetchAccountWithReference(args.fromHost, fetchAccountParams),
    args.createdByAccount && fetchAccountWithReference(args.createdByAccount, fetchAccountParams),
    args.paidByAccount && fetchAccountWithReference(args.paidByAccount, fetchAccountParams),
    args.approvedByAccount && fetchAccountWithReference(args.approvedByAccount, fetchAccountParams),
    args.rejectedByAccount && fetchAccountWithReference(args.rejectedByAccount, fetchAccountParams),
    args.invitedByAccount && fetchAccountWithReference(args.invitedByAccount, fetchAccountParams),
  ]);

  return {
    fromAccounts,
    accounts,
    host,
    fromHost,
    createdByAccount,
    paidByAccount,
    approvedByAccount,
    rejectedByAccount,
    invitedByAccount,
  };
};

export const ExpensesCollectionQueryResolver = async (
  _: void,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- GraphQL resolver args bag, shaped by graphql-js at runtime
  args: Record<string, any> & { amount?: AmountRangeInputType },
  req: express.Request,
): Promise<CollectionReturnType & { totalAmount?: unknown; payees?: unknown }> => {
  const where: ExpensesWhere = { [Op.and]: [] };
  const include: IncludeOptions[] = [];

  const ensureInclude = (association: string, options: { required?: boolean } = {}) => {
    const existing = include.find(item => item.association === association);
    if (existing) {
      if (options.required) {
        existing.required = true;
      }
    } else {
      include.push({ association, attributes: [], ...options });
    }
  };

  // Check arguments
  if (args.limit > 1000 && !isRemoteUserRoot(req)) {
    throw new BadRequest('Cannot fetch more than 1,000 expenses at the same time, please adjust the limit');
  }

  // A search with no account scope tests every public expense: only logged-in users can run it
  const hasAccountScope = [
    args.account,
    args.accounts,
    args.fromAccount,
    args.fromAccounts,
    args.host,
    args.fromHost,
    args.createdByAccount,
  ].some(scope => !isEmpty(scope));
  if (args.searchTerm?.trim() && !hasAccountScope && !req.remoteUser) {
    throw new Unauthorized(
      'You must be logged in to search expenses across all accounts. Pass `account` or `host` to search the expenses of specific accounts.',
    );
  }

  // Load accounts
  const {
    fromAccounts,
    accounts,
    host,
    fromHost,
    createdByAccount,
    paidByAccount,
    approvedByAccount,
    rejectedByAccount,
    invitedByAccount,
  } = await loadAllAccountsFromArgs(args, req);

  // Block access when explicitly filtering by a private account the viewer cannot see
  await assertCanSeeAllAccounts(req, [...accounts, ...fromAccounts, host, fromHost].filter(Boolean) as Collective[]);

  if (fromAccounts.length > 0) {
    if (fromHost) {
      assertCollectivesMatchFiscalHostFilter(fromAccounts, fromHost, args.hostContext);
    }
    const fromAccountIds = fromAccounts.map(account => account.id);
    if (args.includeChildrenExpenses) {
      const childIds = await req.loaders.Collective.childrenIds.loadMany(fromAccountIds);
      fromAccountIds.push(...childIds.flat().filter(result => typeof result === 'number'));
    }
    where['FromCollectiveId'] = uniq(fromAccountIds);
  }

  let scopedAccountIds: number[] | undefined;
  if (accounts.length > 0) {
    if (host) {
      assertCollectivesMatchFiscalHostFilter(accounts, host, args.hostContext);
    }

    const accountIds = accounts.map(account => account.id);
    if (args.includeChildrenExpenses) {
      const childIds = (await req.loaders.Collective.childrenIds.loadMany(accountIds)).filter(
        id => id instanceof Array,
      );
      accountIds.push(...childIds.flat());
    }
    scopedAccountIds = uniq(accountIds);
    if (args.includeSubmittedByAccount) {
      // Internal flag set by `Account.expenses` when no direction is given: match expenses received OR submitted
      where[Op.and].push({ [Op.or]: [{ CollectiveId: scopedAccountIds }, { FromCollectiveId: scopedAccountIds }] });
    } else {
      where['CollectiveId'] = scopedAccountIds;
    }
  }

  if (host) {
    // Either the expense has its `HostCollectiveId` set to the host (when its paid) or the collective is hosted by the host
    ensureInclude('collective', { required: true });

    // Base condition: the expense belongs to an account hosted by this host
    where[Op.and].push({
      [Op.or]: [
        { HostCollectiveId: host.id },
        {
          HostCollectiveId: { [Op.is]: null },
          '$collective.HostCollectiveId$': host.id,
          '$collective.approvedAt$': { [Op.not]: null },
        },
      ],
    });

    // When specific accounts are provided, skip hostContext-based filtering (accounts are already validated above)
    // hostContext filtering only applies when no specific accounts are selected
    if (args.hostContext && accounts.length === 0) {
      const hostContextWhere = getHostContextConditions('collective', host, args.hostContext);
      if (hostContextWhere) {
        where[Op.and].push(hostContextWhere);
      }
    }
  }

  if (fromHost) {
    ensureInclude('fromCollective', { required: true });
    where[Op.and].push({
      '$fromCollective.HostCollectiveId$': fromHost.id,
      '$fromCollective.approvedAt$': { [Op.not]: null },
    });

    if (args.hostContext && fromAccounts.length === 0) {
      const hostContextWhere = getHostContextConditions('fromCollective', fromHost, args.hostContext);
      if (hostContextWhere) {
        where[Op.and].push(hostContextWhere);
      }
    }
  }

  // Whether the viewer is an admin or accountant of the given account, its parent or its host
  const hasPrivateAccountRole = (account: Collective): boolean =>
    [account.id, account.ParentCollectiveId, account.HostCollectiveId].some(
      id => id && req.remoteUser?.hasRole(MemberRolesForPrivateAccounts, id),
    );
  const isHostAdminOrAccountant = Boolean(host && req.remoteUser?.hasRole(MemberRolesForPrivateAccounts, host.id));
  // Seeing a private account (e.g. the host of an account one administers) does not give access to its expenses
  const hasPrivateAccountWithoutRole = accounts.some(account => account.isPrivate && !hasPrivateAccountRole(account));

  const viewerDirectAccess = req.remoteUser
    ? Array.from(req.remoteUser.getCollectiveIdsForRoles(MemberRolesForPrivateAccounts))
    : [];
  const privateAccountsFilters: PrivateAccountsFilters = {
    // Restrict expenses whose payer collective is private unless the viewer may see that account (or submitted the expense).
    // When `accounts` / `account` is set, visibility was already enforced via assertCanSeeAllAccounts on those collectives.
    // Passing `host` only skips this filter for the admins and accountants of that host.
    // With `includeSubmittedByAccount`, only the received side was checked: submitted expenses still go through this filter,
    // even when `host` is set.
    payers:
      !isRemoteUserRoot(req) &&
      (args.includeSubmittedByAccount ||
        (accounts.length === 0 && !isHostAdminOrAccountant) ||
        hasPrivateAccountWithoutRole),
    includeReceivedSide: Boolean(args.includeSubmittedByAccount && !hasPrivateAccountWithoutRole),
    // Restrict expenses whose payee is private unless the viewer has access to the payee or to the paying account.
    // Admins and accountants of the host, or of all the accounts of the query, have access to every paying account:
    // the filter is skipped for them.
    payees:
      !isRemoteUserRoot(req) &&
      !isHostAdminOrAccountant &&
      !(accounts.length > 0 && accounts.every(hasPrivateAccountRole)) &&
      (await hasPrivateAccounts()),
    viewerAccountIds: req.remoteUser ? uniq([req.remoteUser.CollectiveId, ...viewerDirectAccess]) : [],
    directAccess: viewerDirectAccess,
  };

  if (privateAccountsFilters.payers) {
    ensureInclude('collective', { required: true });

    const orConditions: WhereOptions[] = [{ '$collective.isPrivate$': false }];
    if (privateAccountsFilters.includeReceivedSide) {
      // Received side (account and its children when `includeChildrenExpenses` is set), same as `direction: RECEIVED`
      orConditions.push({ CollectiveId: scopedAccountIds });
    }

    if (req.remoteUser) {
      const directAccess = Array.from(req.remoteUser.getCollectiveIdsForRoles(MemberRolesForPrivateAccounts));

      // Allow user to see all expenses they have submitted through their administrated accounts or own profile
      orConditions.push({ FromCollectiveId: [req.remoteUser.CollectiveId, ...directAccess] });

      // Allow users to see expenses on private profiles they have access to
      if (directAccess.length > 0) {
        orConditions.push(
          { CollectiveId: directAccess },
          { '$collective.ParentCollectiveId$': directAccess },
          { '$collective.HostCollectiveId$': directAccess },
        );
      }
    }

    where[Op.and].push({ [Op.or]: orConditions });
  }

  if (privateAccountsFilters.payees) {
    where[Op.and].push(
      sequelize.literal(
        getPrivatePayeesSqlCondition(privateAccountsFilters, {
          expense: '"Expense"',
          collective: include.some(item => item.association === 'collective') ? '"collective"' : undefined,
          scopedAccountIds,
        }),
      ),
    );
  }

  if (createdByAccount) {
    if (createdByAccount.type !== CollectiveType.USER) {
      throw new Error('createdByAccount only accepts individual accounts');
    } else if (createdByAccount.isIncognito) {
      return { nodes: [], offset: 0, limit: 0, totalCount: 0 }; // Incognito cannot create expenses yet
    }

    const user = await req.loaders.User.byCollectiveId.load(createdByAccount.id);
    if (!user) {
      return { nodes: [], offset: 0, limit: 0, totalCount: 0 }; // Profiles without a user (e.g. guest contributors) can't create expenses
    }

    where['UserId'] = user.id;
  }

  const buildActivitySubquery = async (account: Collective, activityType: ActivityTypes): Promise<void> => {
    const user = await req.loaders.User.byCollectiveId.load(account.id);
    assert(
      user,
      'Account passed to paidByAccount, approvedByAccount, rejectedByAccount or invitedByAccount does not belongs to a user',
    );

    const hostCondition = host
      ? sequelize.literal(
          `EXISTS (SELECT 1 FROM "Activities" AS "act" WHERE "act"."ExpenseId" = "Expense"."id" AND "act"."type" = ${sequelize.escape(activityType)} AND "act"."UserId" = ${sequelize.escape(user.id)} AND "act"."HostCollectiveId" = ${sequelize.escape(host.id)})`,
        )
      : sequelize.literal(
          `EXISTS (SELECT 1 FROM "Activities" AS "act" WHERE "act"."ExpenseId" = "Expense"."id" AND "act"."type" = ${sequelize.escape(activityType)} AND "act"."UserId" = ${sequelize.escape(user.id)})`,
        );

    where[Op.and].push(hostCondition);
  };

  if (paidByAccount) {
    await buildActivitySubquery(paidByAccount, ActivityTypes.COLLECTIVE_EXPENSE_PAID);
  }

  if (approvedByAccount) {
    await buildActivitySubquery(approvedByAccount, ActivityTypes.COLLECTIVE_EXPENSE_APPROVED);
  }

  if (rejectedByAccount) {
    await buildActivitySubquery(rejectedByAccount, ActivityTypes.COLLECTIVE_EXPENSE_REJECTED);
  }

  if (invitedByAccount) {
    await buildActivitySubquery(invitedByAccount, ActivityTypes.COLLECTIVE_EXPENSE_INVITE_DRAFTED);
  }

  const isHostAdmin = host && req.remoteUser?.isAdminOfCollective(host);

  // Add search filter
  // Not searching in items yet because one-to-many relationships with limits are broken in Sequelize. Could be fixed by https://github.com/sequelize/sequelize/issues/4376
  const searchTermConditions = buildSearchConditions(args.searchTerm, {
    idFields: ['id'],
    dataFields: ['data.transactionId', 'data.transfer.id', 'data.transaction_id', 'data.batchGroup.id', 'reference'],
    slugFields: ['$fromCollective.slug$', '$collective.slug$', '$User.collective.slug$'],
    textFields: ['$fromCollective.name$', '$collective.name$', '$User.collective.name$', 'description'],
    emailFields: isHostAdmin ? ['$User.email$'] : [],
    amountFields: ['amount'],
    stringArrayFields: ['tags'],
    stringArrayTransformFn: (str: string) => str.toLowerCase(), // expense tags are stored lowercase
    publicIdFields: [
      { field: 'publicId', prefix: EntityShortIdPrefix.Expense },
      {
        field: ['$fromCollective.publicId$', '$collective.publicId$', '$User.collective.publicId$'],
        prefix: EntityShortIdPrefix.Collective,
      },
      {
        field: ['$User.publicId$'],
        prefix: EntityShortIdPrefix.User,
      },
    ],
  });

  // These conditions are a single `OR` across the expense, its payee, its collective and its submitter, which no index
  // can serve: every expense of the host has to be joined to them and tested. When the search arms apply, the matching
  // expenses are looked up first, and the other conditions of the query apply to them.
  const searchArms = searchTermConditions.length
    ? await buildExpensesSearchArms(args, { host, isHostAdmin: Boolean(isHostAdmin) })
    : null;

  if (searchArms) {
    where[Op.and].push(sequelize.literal(`"Expense"."id" IN (${compileToInlineSQL(searchArms)})`));
  } else if (searchTermConditions.length) {
    where[Op.or] = searchTermConditions;
    ensureInclude('fromCollective');
    ensureInclude('collective');
    include.push({ association: 'User', attributes: [], include: [{ association: 'collective', attributes: [] }] });
  }

  if (!isEmpty(args.virtualCards)) {
    where[Op.and].push({
      [Op.or]: [
        { type: { [Op.ne]: ExpenseType.CHARGE } },
        { VirtualCardId: uniq(args.virtualCards.map((vc: { id?: string }) => vc.id)) },
      ],
    });
  }

  // Add filters
  if (args.type) {
    where['type'] = args.type;
  } else if (args.types && args.types.length > 0) {
    where['type'] = {
      [Op.in]: args.types,
    };
  }

  if (args.tag || args.tags) {
    where['tags'] = { [Op.contains]: args.tag || args.tags };
  } else if (args.tag === null || args.tags === null) {
    where['tags'] = { [Op.is]: null };
  }

  if (args.dateFrom) {
    where['createdAt'] = { [Op.gte]: args.dateFrom };
  }
  if (args.dateTo) {
    where['createdAt'] = where['createdAt'] || {};
    where['createdAt'][Op.lte] = args.dateTo;
  }

  if (args.payoutMethod) {
    const payoutMethod = await fetchPayoutMethodWithReference(args.payoutMethod);
    assert(payoutMethod, new NotFound('Requested payment method not found'));
    assert(
      req.remoteUser?.isAdmin(payoutMethod.CollectiveId),
      new Forbidden("You need to be an admin of the payment method's collective to access this resource"),
    );
    where['PayoutMethodId'] = payoutMethod.id;
  } else if (args.payoutMethodType === 'CREDIT_CARD') {
    where[Op.and].push({ VirtualCardId: { [Op.not]: null } });
  } else if (args.payoutMethodType) {
    include.push({
      association: 'PayoutMethod',
      attributes: [],
      required: args.payoutMethodType !== PayoutMethodTypes.OTHER,
      where: { type: args.payoutMethodType },
    });

    if (args.payoutMethodType === PayoutMethodTypes.OTHER) {
      where[Op.and].push(sequelize.literal(`("PayoutMethodId" IS NULL OR "PayoutMethod".type = 'OTHER')`));
    }
  }

  /*
   * Please notice that updateFilterConditionsForReadyToPay will query the DB with existing conditionals,
   * for performance reasons, we should make sure that complex conditionals are added after this function is called.
   *
   * DRAFT expenses are unlisted by default, not access-controlled: hiding them from listings keeps them
   * out of sight, but they are not private objects. What is private is the sensitive data they hold
   * (payout method details, emails, invoices, tax IDs), and those fields have their own permission checks.
   * Do not treat this collection filter as a privacy boundary.
   */
  if (args.status && args.status.length > 0) {
    if (args.status.includes('ON_HOLD') && args.status.length === 1) {
      where['onHold'] = true;
    } else if (args.status.includes('READY_TO_PAY')) {
      if (args.status.length !== 1) {
        throw new BadRequest('READY_TO_PAY cannot be combined with other statuses');
      }
      await updateFilterConditionsForReadyToPay(where, include, host, req.loaders);
    } else {
      where['status'] = args.status;
      if (!args.status.includes('ON_HOLD')) {
        where['onHold'] = false;
      }
    }
  } else {
    if (req.remoteUser) {
      const userClause: WhereOptions[] = [{ status: { [Op.notIn]: [expenseStatus.DRAFT, expenseStatus.SPAM] } }];

      if (accounts.every(account => req.remoteUser!.isAdminOfCollectiveOrHost(account))) {
        userClause.push({ status: expenseStatus.DRAFT });
      } else {
        userClause.push({ status: expenseStatus.DRAFT, UserId: req.remoteUser.id });
      }

      where[Op.and].push({ [Op.or]: userClause });
    } else {
      where['status'] = { [Op.notIn]: [expenseStatus.DRAFT, expenseStatus.SPAM] };
    }
  }

  if (!isNil(args.chargeHasReceipts)) {
    where[Op.and].push(
      { type: ExpenseType.CHARGE },
      sequelize.where(
        sequelize.literal(
          `NOT EXISTS (SELECT id from "ExpenseItems" ei WHERE ei."ExpenseId" = "Expense".id and ei.url IS NULL AND ei."deletedAt" IS NULL)`,
        ),
        Op.eq,
        args.chargeHasReceipts,
      ),
    );
  }

  if (args.amount?.gte || args.amount?.lte) {
    if (args.amount.gte && args.amount.lte) {
      assert(args.amount.gte.currency === args.amount.lte.currency, 'Amount range must have the same currency');
    }
    const currency = args.amount.gte?.currency || args.amount.lte?.currency;
    assert(currency, 'A currency must be provided when filtering by amount');
    const gte = args.amount.gte && getValueInCentsFromAmountInput(args.amount.gte);
    const lte = args.amount.lte && getValueInCentsFromAmountInput(args.amount.lte);
    const operator =
      args.amount.gte && args.amount.lte
        ? gte === lte
          ? { [Op.eq]: gte }
          : { [Op.between]: [gte, lte] }
        : args.amount.gte
          ? { [Op.gte]: gte }
          : { [Op.lte]: lte };

    where[Op.and].push(
      sequelize.where(
        sequelize.literal(
          SequelizeUtils.formatNamedParameters(
            `
            CASE
              WHEN "Expense".currency = :currency THEN 1.0
              WHEN "Expense"."data" #>> '{quote,sourceCurrency}' = :currency
                AND "Expense"."data" #>> '{quote,targetCurrency}' = "Expense"."currency"
                THEN 1.0 / ("Expense"."data" #> '{quote,rate}')::NUMERIC
              WHEN "Expense"."data" #>> '{quote,sourceCurrency}' = "Expense"."currency"
                AND "Expense"."data" #>> '{quote,targetCurrency}' = :currency
                THEN ("Expense"."data" #> '{quote,rate}')::NUMERIC
              -- Most recent rate that is older than the expense
              ELSE COALESCE(fx_rate("Expense"."currency", :currency, COALESCE("Expense"."incurredAt", "Expense"."createdAt")), 1)
            END * "Expense"."amount"
          `,
            { currency },
            'postgres',
          ),
        ),
        operator,
      ),
    );
  } else {
    if (args.minAmount) {
      where['amount'] = { [Op.gte]: args.minAmount };
    }
    if (args.maxAmount) {
      where['amount'] = { ...where['amount'], [Op.lte]: args.maxAmount };
    }
  }

  if (args.lastCommentBy?.length) {
    // Unauthenticated users cannot filter by lastCommentBy
    if (!req.remoteUser) {
      return { nodes: [], offset: 0, limit: 0, totalCount: 0 };
    }

    // We don't want users to be able to filter by lastCommentBy if they don't have the `canComment` permission on the expenses
    ensureInclude('fromCollective', { required: true });
    ensureInclude('collective', { required: true });

    const canCommentRoleSql = buildExpenseCanCommentRoleSqlLiteral(req);
    if (canCommentRoleSql) {
      where[Op.and].push(canCommentRoleSql);
    }

    // Subquery to retrieve the stored role of the last commenter on this expense
    const lastCommentRoleSubquery = `(
      SELECT "mainCommenterRole"
      FROM "Comments"
      WHERE "Comments"."deletedAt" IS NULL
      AND "Comments"."ExpenseId" = "Expense"."id"
      AND "Comments"."type" = 'COMMENT' -- Ignore private notes
      ORDER BY "createdAt" DESC, "id" DESC
      LIMIT 1
    )`;
    const conditions = [];
    const roleConditions = {
      HOST_ADMIN: "= 'HOST_ADMIN'",
      COLLECTIVE_ADMIN: "= 'COLLECTIVE_ADMIN'",
      USER: "= 'SUBMITTER'",
      NON_HOST_ADMIN: "!= 'HOST_ADMIN'",
      NON_FROM_ACCOUNT_ADMIN: "!= 'FROM_COLLECTIVE_ADMIN'",
    } as const;

    for (const filter of args.lastCommentBy) {
      const condition = roleConditions[filter as keyof typeof roleConditions];
      if (condition) {
        conditions.push(sequelize.literal(`${lastCommentRoleSubquery} ${condition}`));
      }
    }

    where[Op.and].push(conditions.length > 1 ? { [Op.or]: conditions } : conditions[0]);
  }

  if (args.customData) {
    // Check permissions
    if (!req.remoteUser) {
      throw new Unauthorized('You need to be logged in to filter by customData');
    } else if (!fromAccounts.length && !accounts.length && !host && !fromHost) {
      throw new Unauthorized(
        'You need to filter by at least one of fromAccount, account, host or fromHost to filter by customData',
      );
    } else if (
      (host && !req.remoteUser.isAdminOfCollectiveOrHost(host)) ||
      (fromHost && !req.remoteUser.isAdminOfCollectiveOrHost(fromHost)) ||
      (fromAccounts.length && !fromAccounts.every(account => req.remoteUser!.isAdminOfCollectiveOrHost(account))) ||
      (accounts.length && !accounts.every(account => req.remoteUser!.isAdminOfCollectiveOrHost(account)))
    ) {
      throw new Unauthorized(
        'You need to be an admin of the fromAccount, account, host or fromHost to filter by customData',
      );
    }

    validateExpenseCustomData(args.customData); // To ensure we don't get an invalid type or too long string
    where['data'] = { [Op.contains]: { customData: args.customData } };
  }

  if (!isEmpty(args.accountingCategory)) {
    const conditionals = uniq(args.accountingCategory).map(code => [
      { '$accountingCategory.code$': code === UncategorizedValue ? null : code },
    ]);
    where[Op.and].push({ [Op.or]: conditionals });
    include.push({ model: AccountingCategory, as: 'accountingCategory' });
  }

  if (args.activity) {
    // Use EXISTS rather than joining the hasMany `activities` association: a join returns one row per
    // matching activity, which inflates totalCount/totalAmount and breaks pagination.
    const activitiesConditions = ['"act"."ExpenseId" = "Expense"."id"'];
    if (args.activity.individual) {
      const account = await fetchAccountWithReference(args.activity.individual, { throwIfMissing: true });
      const user = await req.loaders.User.byCollectiveId.load(account.id);
      if (!user) {
        throw new NotFound('User not found');
      }
      activitiesConditions.push(`"act"."UserId" = ${sequelize.escape(user.id)}`);
    }
    if (args.activity.type && args.activity.type.length > 0) {
      const allowedActivityTypes = new Set([
        ActivityTypes.COLLECTIVE_EXPENSE_CREATED,
        ActivityTypes.COLLECTIVE_EXPENSE_DELETED,
        ActivityTypes.COLLECTIVE_EXPENSE_UPDATED,
        ActivityTypes.COLLECTIVE_EXPENSE_REJECTED,
        ActivityTypes.COLLECTIVE_EXPENSE_APPROVED,
        ActivityTypes.COLLECTIVE_EXPENSE_RE_APPROVAL_REQUESTED,
        ActivityTypes.COLLECTIVE_EXPENSE_UNAPPROVED,
        ActivityTypes.COLLECTIVE_EXPENSE_MOVED,
        ActivityTypes.COLLECTIVE_EXPENSE_PAID,
        ActivityTypes.COLLECTIVE_EXPENSE_MARKED_AS_UNPAID,
        ActivityTypes.COLLECTIVE_EXPENSE_MARKED_AS_SPAM,
        ActivityTypes.COLLECTIVE_EXPENSE_MARKED_AS_INCOMPLETE,
        ActivityTypes.COLLECTIVE_EXPENSE_PUT_ON_HOLD,
        ActivityTypes.COLLECTIVE_EXPENSE_RELEASED_FROM_HOLD,
        ActivityTypes.COLLECTIVE_EXPENSE_SCHEDULED_FOR_PAYMENT,
        ActivityTypes.COLLECTIVE_EXPENSE_UNSCHEDULED_FOR_PAYMENT,
        ActivityTypes.COLLECTIVE_EXPENSE_ERROR,
        ActivityTypes.COLLECTIVE_EXPENSE_INVITE_DRAFTED,
        ActivityTypes.COLLECTIVE_EXPENSE_INVITE_DECLINED,
        ActivityTypes.COLLECTIVE_EXPENSE_RECURRING_DRAFTED,
        ActivityTypes.COLLECTIVE_EXPENSE_MISSING_RECEIPT,
      ]);

      const invalidActivityTypes = args.activity.type.filter((type: ActivityTypes) => !allowedActivityTypes.has(type));
      if (invalidActivityTypes.length > 0) {
        throw new Forbidden(`Invalid activity type: ${invalidActivityTypes.join(', ')}`);
      }

      activitiesConditions.push(
        `"act"."type" IN (${args.activity.type.map((type: ActivityTypes) => sequelize.escape(type)).join(', ')})`,
      );
    }

    where[Op.and].push(
      sequelize.literal(`EXISTS (SELECT 1 FROM "Activities" AS "act" WHERE ${activitiesConditions.join(' AND ')})`),
    );
  }

  const kycStatusFilter: 'VERIFIED' | 'PENDING' | undefined = args.kycStatus;

  const escapedHostId = sequelize.escape(host?.id ?? 0);
  // READY_TO_PAY keeps per-row checks: `NOT IN (pendingKycPayeeIds)` builds the whole payee set even when the
  // host scope leaves few expenses (+30 ms on a host's INTERNAL tab), while these cost nothing then.
  // Non-correlated: computes the set of collective IDs with pending-only KYC from this host once,
  // then Postgres hashes it and does O(1) probes per expense row. This avoids the correlated
  // EXISTS that previously ran one index seek per expense (67K+ loops in production plans).
  const individualPendingIn = `"Expense"."FromCollectiveId" IN (
    SELECT pend."CollectiveId"
    FROM "KYCVerifications" pend
    WHERE pend."RequestedByCollectiveId" = ${escapedHostId}
      AND pend."status" = 'PENDING'
      AND pend."deletedAt" IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM "KYCVerifications" ver
        WHERE ver."CollectiveId" = pend."CollectiveId"
          AND ver."RequestedByCollectiveId" = ${escapedHostId}
          AND ver."status" = 'VERIFIED'
          AND ver."deletedAt" IS NULL
      )
  )`;
  const adminPendingExists = `EXISTS (
    SELECT 1
    FROM "Members" m
    INNER JOIN "KYCVerifications" pend
      ON pend."CollectiveId" = m."MemberCollectiveId"
     AND pend."RequestedByCollectiveId" = ${escapedHostId}
     AND pend."status" = 'PENDING'
     AND pend."deletedAt" IS NULL
    WHERE m."CollectiveId" = "Expense"."FromCollectiveId"
      AND m."role" = 'ADMIN'
      AND m."deletedAt" IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM "KYCVerifications" ver
        WHERE ver."CollectiveId" = m."MemberCollectiveId"
          AND ver."RequestedByCollectiveId" = ${escapedHostId}
          AND ver."status" = 'VERIFIED'
          AND ver."deletedAt" IS NULL
      )
  )`;
  // Payee accounts whose KYC with this host is pending (and not also verified), or verified: individuals
  // directly, organizations through one of their admins. Sets of account ids that Postgres resolves once.
  const pendingKycPayeeIds = `
    SELECT pend."CollectiveId"
    FROM "KYCVerifications" pend
    WHERE pend."RequestedByCollectiveId" = ${escapedHostId}
      AND pend."status" = 'PENDING'
      AND pend."deletedAt" IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM "KYCVerifications" ver
        WHERE ver."CollectiveId" = pend."CollectiveId"
          AND ver."RequestedByCollectiveId" = ${escapedHostId}
          AND ver."status" = 'VERIFIED'
          AND ver."deletedAt" IS NULL
      )
    UNION
    SELECT m."CollectiveId"
    FROM "Members" m
    INNER JOIN "KYCVerifications" pend
      ON pend."CollectiveId" = m."MemberCollectiveId"
     AND pend."RequestedByCollectiveId" = ${escapedHostId}
     AND pend."status" = 'PENDING'
     AND pend."deletedAt" IS NULL
    WHERE m."role" = 'ADMIN'
      AND m."deletedAt" IS NULL
      AND m."CollectiveId" IS NOT NULL -- keeps the set safe to use with NOT IN
      AND NOT EXISTS (
        SELECT 1 FROM "KYCVerifications" ver
        WHERE ver."CollectiveId" = m."MemberCollectiveId"
          AND ver."RequestedByCollectiveId" = ${escapedHostId}
          AND ver."status" = 'VERIFIED'
          AND ver."deletedAt" IS NULL
      )
  `;

  const verifiedKycPayeeIds = `
    SELECT kyc."CollectiveId"
    FROM "KYCVerifications" kyc
    WHERE kyc."RequestedByCollectiveId" = ${escapedHostId}
      AND kyc."status" = 'VERIFIED'
      AND kyc."deletedAt" IS NULL
    UNION
    SELECT m."CollectiveId"
    FROM "Members" m
    INNER JOIN "KYCVerifications" kyc
      ON kyc."CollectiveId" = m."MemberCollectiveId"
     AND kyc."RequestedByCollectiveId" = ${escapedHostId}
     AND kyc."status" = 'VERIFIED'
     AND kyc."deletedAt" IS NULL
    WHERE m."role" = 'ADMIN'
      AND m."deletedAt" IS NULL
      AND m."CollectiveId" IS NOT NULL
  `;

  if (isHostAdmin && args.status?.includes('READY_TO_PAY')) {
    where[Op.and].push(sequelize.literal(`NOT (${individualPendingIn}) AND NOT ${adminPendingExists}`));
  } else if (isHostAdmin && args.status?.includes('ON_HOLD') && args.status.length === 1) {
    // ON_HOLD is a pseudo-filter (onHold flag and/or KYC pending), not a DB status. Only apply this
    // when it is the sole status; if combined with real statuses (e.g. Unreplied list), ANDing this
    // OR would hide every row that is not on hold / KYC pending.
    //
    // The matching expenses are resolved first (on hold, or submitted by a payee with pending KYC) and
    // applied as an id list. Written as `onHold OR <KYC>` on the main query, the OR could not use an
    // index and Postgres read every expense of the host to evaluate it (1.7s p50 for the dashboard
    // counter of large hosts).
    delete where['onHold'];
    where[Op.and].push(
      sequelize.literal(`"Expense"."id" IN (
        SELECT e."id" FROM "Expenses" e WHERE e."onHold" = TRUE AND e."deletedAt" IS NULL
        UNION
        SELECT e."id" FROM "Expenses" e WHERE e."deletedAt" IS NULL AND e."FromCollectiveId" IN (${pendingKycPayeeIds})
      )`),
    );
  }

  if (isHostAdmin && kycStatusFilter) {
    // A single condition: the literal is ANDed with the other conditions without parentheses
    const payeeIds = kycStatusFilter === 'PENDING' ? pendingKycPayeeIds : verifiedKycPayeeIds;
    where[Op.and].push(sequelize.literal(`"Expense"."FromCollectiveId" IN (${payeeIds})`));
  }

  let order: OrderItem[];
  if (args.orderBy.field === 'paidAt') {
    order = [['paidAt', `${args.orderBy.direction} NULLS LAST`]];
  } else {
    order = [[args.orderBy.field, args.orderBy.direction]];
  }

  const { offset, limit } = args;

  const fetchNodes = () => {
    return Expense.findAll({
      attributes: { exclude: ['$fromCollective.id$'] },
      include,
      where,
      order,
      offset,
      limit,
      subQuery: false,
    });
  };

  const fetchTotalCount = () => {
    return Expense.count({ include, where });
  };

  return {
    nodes: fetchNodes,
    totalCount: fetchTotalCount,
    totalAmount: async () => {
      const query = (await Expense.findAll({
        attributes: [
          [Sequelize.col('"Expense"."currency"'), 'expenseCurrency'],
          [Sequelize.fn('SUM', Sequelize.col('amount')), 'amount'],
        ],
        group: 'expenseCurrency',
        include,
        where,
        raw: true,
      })) as unknown as { expenseCurrency: string; amount: number }[];

      const amountsByCurrency = query.map(result => ({ currency: result.expenseCurrency, value: result.amount }));

      return {
        amountsByCurrency,
        amount: async ({ currency = 'USD' }) => {
          const values = await req.loaders.CurrencyExchangeRate.convert.loadMany(
            amountsByCurrency.map(v => ({
              amount: v.value,
              fromCurrency: v.currency as SupportedCurrency,
              toCurrency: currency as SupportedCurrency,
            })),
          );
          return {
            value: sum(values),
            currency,
          };
        },
      };
    },
    limit: args.limit,
    offset: args.offset,
    payees: (subArgs: { limit?: number; offset?: number; searchTerm?: string } = {}) =>
      fetchExpensesPayees(
        {
          args,
          host,
          fromHost,
          collectiveIds: scopedAccountIds,
          fromCollectiveIds: where.FromCollectiveId,
          createdByUserId: where.UserId,
          privateAccountsFilters,
        },
        subArgs,
      ),
  };
};

const fetchExpensesPayees = async (
  {
    args,
    host,
    fromHost,
    collectiveIds,
    fromCollectiveIds,
    createdByUserId,
    privateAccountsFilters,
  }: {
    args: Record<string, unknown>;
    host: Collective | undefined;
    fromHost: Collective | undefined;
    collectiveIds: number[] | undefined;
    fromCollectiveIds: number[] | undefined;
    createdByUserId: number | undefined;
    privateAccountsFilters: PrivateAccountsFilters;
  },
  subArgs: { limit?: number; offset?: number; searchTerm?: string } = {},
) => {
  const { limit = 10, offset = 0, searchTerm } = subArgs;
  if (limit > 1000) {
    throw new Error('Cannot fetch more than 1000 payees at once');
  }
  const replacements: Record<string, unknown> = { limit, offset };

  const expenseConditions: string[] = ['e."FromCollectiveId" = "Collective"."id"', 'e."deletedAt" IS NULL'];
  let collectiveJoin = '';

  // Submitter filter (`createdByAccount`)
  if (createdByUserId) {
    expenseConditions.push('e."UserId" = :createdByUserId');
    replacements.createdByUserId = createdByUserId;
  }

  // Same rules as the main query on private accounts
  const { viewerAccountIds, directAccess } = privateAccountsFilters;
  if (privateAccountsFilters.payers || (privateAccountsFilters.payees && directAccess.length > 0)) {
    collectiveJoin = 'INNER JOIN "Collectives" AS ec ON ec."id" = e."CollectiveId"';
  }

  if (privateAccountsFilters.payers) {
    const orConditions = ['ec."isPrivate" = FALSE'];
    if (privateAccountsFilters.includeReceivedSide) {
      orConditions.push('e."CollectiveId" IN (:collectiveIds)');
    }
    if (viewerAccountIds.length > 0) {
      orConditions.push('e."FromCollectiveId" IN (:viewerAccountIds)');
      replacements.viewerAccountIds = viewerAccountIds;
    }
    if (directAccess.length > 0) {
      orConditions.push(
        'e."CollectiveId" IN (:directAccess)',
        'ec."ParentCollectiveId" IN (:directAccess)',
        'ec."HostCollectiveId" IN (:directAccess)',
      );
      replacements.directAccess = directAccess;
    }
    expenseConditions.push(`(${orConditions.join(' OR ')})`);
  }

  if (privateAccountsFilters.payees) {
    expenseConditions.push(getPrivatePayeesSqlCondition(privateAccountsFilters, { expense: 'e', collective: 'ec' }));
  }

  // Account filter (collectiveIds already includes children when includeChildrenExpenses is set)
  if ((collectiveIds?.length as number) > 0) {
    if (args.includeSubmittedByAccount) {
      // Same received-or-submitted scope as the main query
      expenseConditions.push('(e."CollectiveId" IN (:collectiveIds) OR e."FromCollectiveId" IN (:collectiveIds))');
    } else {
      expenseConditions.push('e."CollectiveId" IN (:collectiveIds)');
    }
    replacements.collectiveIds = collectiveIds;
  }

  // Host filter
  if (host) {
    // Always join the collective table when filtering by host, to handle expenses where HostCollectiveId is NULL
    collectiveJoin = 'INNER JOIN "Collectives" AS ec ON ec."id" = e."CollectiveId"';
    // Match the main query's logic: either HostCollectiveId is set, or the collective's host matches
    expenseConditions.push(
      '(e."HostCollectiveId" = :hostId OR (e."HostCollectiveId" IS NULL AND ec."HostCollectiveId" = :hostId AND ec."approvedAt" IS NOT NULL))',
    );
    replacements.hostId = host.id;

    // Host context: filter on the expense's collective.
    if (args.hostContext && args.hostContext !== 'ALL') {
      if (args.hostContext === 'INTERNAL') {
        // The host account and its children (projects/events)
        expenseConditions.push('(ec."id" = :hostId OR ec."ParentCollectiveId" = :hostId)');
      } else if (args.hostContext === 'HOSTED') {
        // Only hosted accounts, excluding the host account and its children
        expenseConditions.push('ec."id" != :hostId');
        expenseConditions.push('(ec."ParentCollectiveId" IS NULL OR ec."ParentCollectiveId" != :hostId)');
      }
    }
  }

  // fromHost filter (payee side — outer "Collective" is the payee)
  if (fromHost) {
    expenseConditions.push('("Collective"."HostCollectiveId" = :fromHostId AND "Collective"."approvedAt" IS NOT NULL)');
    replacements.fromHostId = fromHost.id;

    const hasExplicitFromAccounts =
      Boolean((args as { fromAccount?: unknown }).fromAccount) ||
      Boolean((args.fromAccounts as unknown[] | undefined)?.length);
    if (args.hostContext && args.hostContext !== 'ALL' && !hasExplicitFromAccounts) {
      if (args.hostContext === 'INTERNAL') {
        expenseConditions.push('("Collective"."id" = :fromHostId OR "Collective"."ParentCollectiveId" = :fromHostId)');
      } else if (args.hostContext === 'HOSTED') {
        expenseConditions.push('"Collective"."id" != :fromHostId');
        expenseConditions.push(
          '("Collective"."ParentCollectiveId" IS NULL OR "Collective"."ParentCollectiveId" != :fromHostId)',
        );
      }
    }
  }

  // Status filter (simplified to use "APPROVED" for "READY_TO_PAY")
  const statuses = (args.status as string[] | undefined)?.map(s => (s === 'READY_TO_PAY' ? 'APPROVED' : s));
  if ((statuses?.length as number) > 0) {
    if (statuses!.includes('ON_HOLD') && statuses!.length === 1) {
      expenseConditions.push('e."onHold" = :onHold');
      replacements.onHold = true;
    } else {
      expenseConditions.push('e."status" IN (:statuses)');
      replacements.statuses = [...new Set(statuses)];
      if (!statuses!.includes('ON_HOLD')) {
        expenseConditions.push('e."onHold" = :onHold');
        replacements.onHold = false;
      }
    }
  }

  // Type filter
  if (args.type) {
    expenseConditions.push('e."type" = :type');
    replacements.type = args.type;
  } else if ((args.types as string[])?.length > 0) {
    expenseConditions.push('e."type" IN (:types)');
    replacements.types = args.types;
  }

  // Date filters
  if (args.dateFrom) {
    expenseConditions.push('e."createdAt" >= :dateFrom');
    replacements.dateFrom = args.dateFrom;
  }
  if (args.dateTo) {
    expenseConditions.push('e."createdAt" <= :dateTo');
    replacements.dateTo = args.dateTo;
  }

  // --- Main WHERE on Collectives ---
  let whereConditions = '"Collective"."deletedAt" IS NULL';

  // Payee filter (`fromAccount` / `fromAccounts`, with their children when includeChildrenExpenses is set)
  if ((fromCollectiveIds?.length as number) > 0) {
    whereConditions += ' AND "Collective"."id" IN (:fromCollectiveIds)';
    replacements.fromCollectiveIds = fromCollectiveIds;
  }

  // Search term (full-text search on Collective)
  const searchTermConditions = getSearchTermSQLConditions(searchTerm, '"Collective"');
  if (searchTermConditions.sqlConditions) {
    whereConditions += ` ${searchTermConditions.sqlConditions}`;
    replacements.sanitizedTerm = searchTermConditions.sanitizedTerm;
    replacements.sanitizedTermNoWhitespaces = searchTermConditions.sanitizedTermNoWhitespaces;
  }

  const existsClause = `EXISTS (SELECT 1 FROM "Expenses" e ${collectiveJoin} WHERE ${expenseConditions.join(' AND ')})`;
  const whereClause = `WHERE ${whereConditions} AND ${existsClause}`;

  return {
    nodes: () =>
      sequelize.query<Collective>(
        `SELECT "Collective".* FROM "Collectives" AS "Collective" ${whereClause} ORDER BY "Collective"."name" ASC LIMIT :limit OFFSET :offset`,
        {
          replacements,
          model: Collective,
          mapToModel: true,
        },
      ),
    totalCount: async () => {
      const countResult = await sequelize.query<{ count: string }>(
        `SELECT COUNT(*) as count FROM "Collectives" AS "Collective" ${whereClause}`,
        {
          replacements,
          type: QueryTypes.SELECT,
          raw: true,
        },
      );
      return parseInt(countResult[0]?.count ?? '0', 10);
    },
    limit,
    offset,
  };
};

const ExpensesCollectionQuery = {
  type: new GraphQLNonNull(GraphQLExpenseCollection),
  extensions: { cost: { weight: searchCollectionWeight } },
  args: ExpensesCollectionQueryArgs,
  resolve: ExpensesCollectionQueryResolver,
};

export default ExpensesCollectionQuery;
