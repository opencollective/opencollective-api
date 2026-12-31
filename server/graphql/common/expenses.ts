import assert from 'assert';

import * as LibTaxes from '@opencollective/taxes';
import { Mutex } from 'async-mutex';
import config from 'config';
import type express from 'express';
import {
  cloneDeep,
  compact,
  find,
  first,
  flatten,
  get,
  isBoolean,
  isEmpty,
  isEqual,
  isNil,
  isNumber,
  isUndefined,
  matches,
  min,
  omit,
  omitBy,
  pick,
  set,
  size,
  sortBy,
  uniq,
} from 'lodash';
import moment from 'moment';
import type { Transaction as SequelizeTransaction } from 'sequelize';
import { v4 as uuid } from 'uuid';

import { activities, expenseStatus, roles } from '../../constants';
import ActivityTypes from '../../constants/activities';
import { CollectiveType } from '../../constants/collectives';
import { Service } from '../../constants/connected-account';
import { SupportedCurrency } from '../../constants/currencies';
import { ExpenseFeesPayer } from '../../constants/expense-fees-payer';
import { ExpenseRoles } from '../../constants/expense-roles';
import FEATURE from '../../constants/feature';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../constants/paymentMethods';
import { EXPENSE_PERMISSION_ERROR_CODES } from '../../constants/permissions';
import PlatformConstants from '../../constants/platform';
import POLICIES from '../../constants/policies';
import { TransactionKind } from '../../constants/transaction-kind';
import {
  applyBalanceAccountingCategoryFromConnectedAccount,
  getBalanceAccountingCategoryIdForImportRow,
} from '../../lib/accounting/categorization/balance-accounts';
import { checkFeatureAccess, hasFeature } from '../../lib/allowed-features';
import cache from '../../lib/cache';
import {
  convertToCurrency,
  floatAmountToCents,
  getDate,
  getFxRate,
  loadFxRatesMap,
  roundCentsAmount,
} from '../../lib/currency';
import { simulateDBEntriesDiff } from '../../lib/data';
import { getExpenseUrl } from '../../lib/email-urls';
import { getApprovedHost, getExpenseHost } from '../../lib/expenses';
import { formatAddress } from '../../lib/format-address';
import { handleExpensePayoutMethodChange } from '../../lib/kyc/expenses/kyc-expenses-check';
import logger from '../../lib/logger';
import { fetchExpenseCategoryPredictions } from '../../lib/ml-service';
import { assertNotBlockedByHost, assertNotBlockedByHostForRequester } from '../../lib/moderation/blocked-accounts';
import { lockUntilResolved } from '../../lib/mutex';
import { areNamesMatching } from '../../lib/name-matching';
import { createRefundTransaction } from '../../lib/payments';
import { isBlockedForUnpaidPlatformBilling } from '../../lib/platform-subscriptions';
import { getPolicy } from '../../lib/policies';
import { assertCanSeeAccount, canSeeAllPrivateAccounts } from '../../lib/private-accounts';
import { reportErrorToSentry } from '../../lib/sentry';
import { type QueueSideEffect, transactionWithSideEffects } from '../../lib/sequelize-transactions';
import { notifyTeamAboutSpamExpense } from '../../lib/spam';
import { deepJSONBSet } from '../../lib/sql';
import { createTransactionsForManuallyPaidExpense, createTransactionsFromPaidExpense } from '../../lib/transactions';
import { CreateTransfer } from '../../lib/transferwise';
import twoFactorAuthLib from '../../lib/two-factor-authentication';
import { canUseFeature } from '../../lib/user-permissions';
import { formatCurrency } from '../../lib/utils';
import { canUserUseVendor } from '../../lib/vendor-visibility';
import models, { Collective, sequelize, TransactionsImportRow, UploadedFile } from '../../models';
import AccountingCategory, { AccountingCategoryAppliesTo } from '../../models/AccountingCategory';
import Expense, {
  ExpenseDataValuesByRole,
  ExpenseLockableFields,
  ExpenseStatus,
  ExpenseTaxDefinition,
  ExpenseType,
} from '../../models/Expense';
import ExpenseAttachedFile from '../../models/ExpenseAttachedFile';
import ExpenseItem, { ExpenseItemsDiff, sanitizeExpenseItemDescription } from '../../models/ExpenseItem';
import PayoutMethod, { PayoutMethodTypes } from '../../models/PayoutMethod';
import User from '../../models/User';
import paymentProviders from '../../paymentProviders';
import {
  estimatePaypalPayoutFeeInExpenseCurrency,
  PAYOUT_BATCH_DATA_KEYS,
} from '../../paymentProviders/paypal/payouts';
import { Location } from '../../types/Location';
import { RecipientAccount as BankAccountPayoutMethodData } from '../../types/transferwise';
import { createUser, sendLoginEmail } from '../common/user';
import {
  BadRequest,
  FeatureNotAllowedForUser,
  FeatureNotSupportedForCollective,
  Forbidden,
  NotFound,
  Unauthorized,
  ValidationFailed,
} from '../errors';
import collectiveLoaders from '../loaders/collective';
import { CurrencyExchangeRateSourceTypeEnum } from '../v2/enum/CurrencyExchangeRateSourceType';
import { fetchAccountingCategoryWithReference } from '../v2/input/AccountingCategoryInput';
import { fetchAccountWithReference } from '../v2/input/AccountReferenceInput';
import { AmountInputType, getValueInCentsFromAmountInput } from '../v2/input/AmountInput';
import { GraphQLCurrencyExchangeRateInputType } from '../v2/input/CurrencyExchangeRateInput';

import { checkIsValidBalanceAccountingCategory } from './balance-accounting-categories';
import { allowContextPermission, getContextPermission, PERMISSION_TYPE } from './context-permissions';
import { checkRemoteUserCanRoot, checkScope } from './scope-check';
import { canSeeTransactionsImportRow } from './transactions-import';
import { hasProtectedUrlPermission } from './uploaded-file';

/**
 * Returns the fiscal host that manages this expense.
 *
 * `Expenses.HostCollectiveId` is the source of truth once set: when an account moves to another host, the new
 * host must not see the expenses managed by the previous one. It's only written when an expense gets paid
 * though, so we otherwise look at the account's own host and, for accounts with a parent and for archived
 * accounts (`changeHost(null)` wipes the host reference), at its parent's host. Both are only used once
 * approved, so that accounts still applying for fiscal sponsorship don't grant host permissions.
 */
const loadHostForExpense = async (req: express.Request, expense: Expense): Promise<Collective | null> => {
  const loadCollectiveById = (id: number): Promise<Collective | null> =>
    req.loaders ? req.loaders.Collective.byId.load(id) : Collective.findByPk(id);

  if (expense.host) {
    return expense.host;
  }

  // The account is required to detect stale host references and to fall back on the parent
  if (!expense.collective) {
    expense.collective = await loadCollectiveById(expense.CollectiveId);
    if (!expense.collective) {
      return null;
    }
  }

  expense.host = await getExpenseHost(expense, {
    getCollectiveById: loadCollectiveById,
    isApproved: id => req.loaders.Collective.isApproved.load(id),
  });

  return expense.host;
};

/**
 * Returns the host that pays the expense, which is the one the permissions are checked on (`loadHostForExpense`).
 */
const getPayingHost = async (req: express.Request, expense: Expense): Promise<Collective> => {
  const host = await expense.collective!.getHostCollective({ loaders: req.loaders });
  if (!host || host.id !== (await loadHostForExpense(req, expense))?.id) {
    throw new Forbidden('This expense can only be paid by the current host of the account');
  }

  return host;
};

/**
 * Whether the host that paid the expense is still the approved host of its account. Without a recorded host,
 * `loadHostForExpense` already resolves the current host.
 */
const isPaidByCurrentHost = async (req: express.Request, expense: Expense): Promise<boolean> => {
  if (!expense.HostCollectiveId) {
    return true;
  }

  const loadCollectiveById = (id: number): Promise<Collective | null> =>
    req.loaders ? req.loaders.Collective.byId.load(id) : Collective.findByPk(id);

  expense.collective = expense.collective || (await loadCollectiveById(expense.CollectiveId));
  if (!expense.collective) {
    return false;
  }

  const isApprovedLoader = req.loaders ? req.loaders.Collective.isApproved : collectiveLoaders.isApproved();
  const currentHost = await getApprovedHost(expense.collective, {
    getCollectiveById: loadCollectiveById,
    isApproved: id => isApprovedLoader.load(id),
  });

  return currentHost?.id === expense.HostCollectiveId;
};

const isOwner = async (req: express.Request, expense: Expense): Promise<boolean> => {
  expense.fromCollective = expense.fromCollective || (await req.loaders.Collective.byId.load(expense.FromCollectiveId));
  if (!req.remoteUser || !expense.fromCollective) {
    return false;
  } else if (req.remoteUser.id === expense.UserId && expense.fromCollective.type !== CollectiveType.VENDOR) {
    return true;
  }

  return req.remoteUser.isAdminOfCollective(expense.fromCollective);
};

/**
 * Whether the remote user submitted the expense. Unlike `isOwner`, this is true even when the payee is a vendor,
 * so it must only be used for permissions that don't touch the payee's data (e.g. comments).
 */
const isSubmitter = async (req: express.Request, expense: Expense): Promise<boolean> => {
  return Boolean(req.remoteUser) && req.remoteUser!.id === expense.UserId;
};

const isOwnerAccountant = async (req: express.Request, expense: Expense): Promise<boolean> => {
  if (!req.remoteUser) {
    return false;
  }

  return req.remoteUser.hasRole(roles.ACCOUNTANT, expense.FromCollectiveId);
};

export const isDraftPayee = async (req: express.Request, expense: Expense): Promise<boolean> => {
  if (!req.remoteUser) {
    return false;
  }

  const payeeReference = pick(expense.data?.payee, ['id', 'legacyId', 'slug']);

  if (isEmpty(payeeReference)) {
    if (expense.data?.payee?.email) {
      return req.remoteUser.email === expense.data.payee.email.toLowerCase();
    }

    return false;
  }

  const payee = await fetchAccountWithReference(payeeReference);
  if (!payee) {
    return false;
  }

  return req.remoteUser.isAdmin(payee.id);
};

const hasCorrectDraftKey =
  (draftKey?: string) =>
  async (req: express.Request, expense: Expense): Promise<boolean> => {
    return draftKey === expense.data.draftKey;
  };

const isHostAccountant = async (req: express.Request, expense: Expense): Promise<boolean> => {
  if (!req.remoteUser) {
    return false;
  }

  const host = await loadHostForExpense(req, expense);
  return host ? req.remoteUser.hasRole(roles.ACCOUNTANT, host.id) : false;
};

const isCollectiveOrHostAccountant = async (req: express.Request, expense: Expense): Promise<boolean> => {
  if (!req.remoteUser) {
    return false;
  } else if (req.remoteUser.hasRole(roles.ACCOUNTANT, expense.CollectiveId)) {
    return true;
  } else if (await isHostAccountant(req, expense)) {
    return true;
  }

  expense.collective = expense.collective || (await req.loaders.Collective.byId.load(expense.CollectiveId));
  if (!expense.collective) {
    return false;
  } else if (expense.collective.ParentCollectiveId) {
    return req.remoteUser.hasRole(roles.ACCOUNTANT, expense.collective.ParentCollectiveId);
  } else {
    return false;
  }
};

const isPlatformAdmin = async (req: express.Request): Promise<boolean> => {
  if (!req.remoteUser) {
    return false;
  }

  return req.remoteUser.isAdminOfPlatform();
};

/** Platform invoices (subscription bills, host settlements). The billed host must not mutate amounts. */
const isPlatformGeneratedExpense = (expense: Expense): boolean => {
  return [ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING].includes(expense.type);
};

const isPlatformGeneratedExpenseEditableStatus = (status: ExpenseStatus | string): boolean => {
  return [ExpenseStatus.PENDING, ExpenseStatus.APPROVED, ExpenseStatus.INCOMPLETE, ExpenseStatus.DRAFT].includes(
    status as ExpenseStatus,
  );
};

const isCollectiveAdmin = async (req: express.Request, expense: Expense): Promise<boolean> => {
  if (!req.remoteUser) {
    return false;
  }

  if (!expense.collective) {
    expense.collective = await req.loaders.Collective.byId.load(expense.CollectiveId);
  }

  return req.remoteUser.isAdminOfCollective(expense.collective);
};

export const isHostAdmin = async (req: express.Request, expense: Expense): Promise<boolean> => {
  if (!req.remoteUser) {
    return false;
  }

  const host = await loadHostForExpense(req, expense);
  return host ? req.remoteUser.isAdmin(host.id) : false;
};

const isAdminOrAccountantOfHostWhoPaidExpense = async (req: express.Request, expense: Expense): Promise<boolean> => {
  if (!req.remoteUser || !expense.HostCollectiveId) {
    return false;
  }

  return (
    req.remoteUser.isAdmin(expense.HostCollectiveId) ||
    req.remoteUser.hasRole(roles.ACCOUNTANT, expense.HostCollectiveId)
  );
};

const isAdminOfCollectiveWithPermissivePayoutMethodPermissions = async (
  req: express.Request,
  expense: Expense,
): Promise<boolean> => {
  if (!req.remoteUser || !(await isCollectiveAdmin(req, expense))) {
    return false;
  }

  // Make sure collective is loaded
  if (!expense.collective) {
    expense.collective = await req.loaders.Collective.byId.load(expense.CollectiveId);
    if (!expense.collective) {
      return false;
    }
  }

  const loosePermissionsPolicy = await getPolicy(
    expense.collective,
    POLICIES.COLLECTIVE_ADMINS_CAN_SEE_PAYOUT_METHODS,
    { loaders: req.loaders },
  );

  if (!loosePermissionsPolicy) {
    return false;
  }

  // The policy is set by the host that approved the account (or its parent, where the policy is read from): it
  // only applies to expenses managed by that host.
  const policyAccount = expense.collective.ParentCollectiveId
    ? await req.loaders.Collective.byId.load(expense.collective.ParentCollectiveId)
    : expense.collective;
  if (!policyAccount?.HostCollectiveId || !(await req.loaders.Collective.isApproved.load(policyAccount.id))) {
    return false;
  }

  const host = await loadHostForExpense(req, expense);
  return Boolean(host && host.id === policyAccount.HostCollectiveId);
};

const isAdminOfCollectiveAndExpenseIsAVirtualCardButNotManuallyCreated = async (
  req: express.Request,
  expense: Expense,
): Promise<boolean> => {
  if (!req.remoteUser) {
    return false;
  } else if (expense.type !== ExpenseType.CHARGE || !expense.VirtualCardId || isManuallyCreatedCharge(expense)) {
    return false;
  } else {
    return isCollectiveAdmin(req, expense);
  }
};

export type ExpensePermissionEvaluator = (
  req: express.Request,
  expense: Expense,
  options?: { throw?: boolean; payoutMethodId?: number },
) => Promise<boolean>;

/**
 * Returns true if the expense meets at least one condition.
 * Always returns false for unauthenticated requests.
 */
const remoteUserMeetsOneCondition = async (
  req: express.Request,
  expense: Expense,
  conditions: ExpensePermissionEvaluator[],
  options: { throw?: boolean } = { throw: false },
): Promise<boolean> => {
  if (!req.remoteUser) {
    if (options?.throw) {
      throw new Forbidden('User is required', EXPENSE_PERMISSION_ERROR_CODES.MINIMAL_CONDITION_NOT_MET);
    }
    return false;
  }

  for (const condition of conditions) {
    if (await condition(req, expense)) {
      return true;
    }
  }

  if (options?.throw) {
    throw new Forbidden(
      'You do not have the necessary permissions to perform this action',
      EXPENSE_PERMISSION_ERROR_CODES.MINIMAL_CONDITION_NOT_MET,
    );
  }
  return false;
};

const validateExpenseScope = (req: express.Request, options: { throw?: boolean } = { throw: false }) => {
  if (!checkScope(req, 'expenses')) {
    if (options.throw) {
      throw new Forbidden(
        'You do not have the necessary scope to perform this action',
        EXPENSE_PERMISSION_ERROR_CODES.INVALID_SCOPE,
      );
    } else {
      return false;
    }
  }

  return true;
};

// ---- Permissions ----
// Read permissions

/** Checks if the user can see expense's attachments (items URLs, attached files) */
export const canSeeExpenseAttachments: ExpensePermissionEvaluator = async (req, expense) => {
  if (!validateExpenseScope(req)) {
    return false;
  }

  return remoteUserMeetsOneCondition(req, expense, [
    isOwner,
    isOwnerAccountant,
    isCollectiveAdmin, // Collective admins need to be able to check private notes, to verify that the receipt is for something legit to approve the expense; and they need to be able to upload documentation for virtual cards
    isCollectiveOrHostAccountant,
    isHostAdmin,
    isHostAccountant,
    isAdminOrAccountantOfHostWhoPaidExpense,
  ]);
};

/**
 * Whether the remote user manages the expense on the side of the account that pays it: the admins and accountants of
 * this account, of its parent and of its fiscal host. They review and pay the expense, so they can open it and see
 * who the payee is even when the payee is a private account they have no other access to.
 */
export const isManagedByRemoteUser = async (req: express.Request, expense: Expense): Promise<boolean> => {
  if (!req.remoteUser) {
    return false;
  }

  for (const hasRole of [isCollectiveAdmin, isCollectiveOrHostAccountant, isHostAdmin]) {
    if (await hasRole(req, expense)) {
      return true;
    }
  }

  return false;
};

/**
 * Throws when the expense's account is private and the viewer cannot access it, unless they have an
 * expense-level role (submitter, host, draft invitee, etc.).
 */
export async function assertExpenseAccessibleForPrivateCollective(
  req: express.Request,
  expense: Expense,
  options: { draftKey?: string; allowPayee?: boolean } = {},
): Promise<void> {
  const loaderResults = await req.loaders.Collective.byId.loadMany([expense.CollectiveId, expense.FromCollectiveId]);
  const collectives = loaderResults.filter((result): result is Collective => result instanceof Collective);
  if (!collectives.some(collective => collective.isPrivate)) {
    return;
  } else if (await canSeeAllPrivateAccounts(req, collectives)) {
    return;
  } else if (await isManagedByRemoteUser(req, expense)) {
    return;
  } else if (
    expense.status === expenseStatus.DRAFT &&
    options.draftKey &&
    expense.data?.draftKey === options.draftKey
  ) {
    return;
  } else if (options.allowPayee && ((await isOwner(req, expense)) || (await isDraftPayee(req, expense)))) {
    return;
  }

  throw new Forbidden('You are not allowed to see this expense.');
}

/** Returns the vendor (even deleted) if the payout method was saved by a host for one of its vendors */
export const getVendorOfPayoutMethod = async (
  req: express.Request,
  payoutMethod: PayoutMethod | null | undefined,
): Promise<Collective | null> => {
  if (!payoutMethod) {
    return null;
  }

  const owner =
    (await req.loaders.Collective.byId.load(payoutMethod.CollectiveId)) ||
    (await Collective.findByPk(payoutMethod.CollectiveId, { paranoid: false })); // The loader ignores deleted accounts
  return owner?.type === CollectiveType.VENDOR ? owner : null;
};

/** Checks if the user can see expense's payout method private details (account number, PayPal email, ...etc) */
export const canSeeExpensePayoutMethodPrivateDetails: ExpensePermissionEvaluator = async (
  req,
  expense,
  options: { throw?: boolean; payoutMethodId?: number } = {},
) => {
  if (!validateExpenseScope(req)) {
    return false;
  }

  // Authorize against the given payout method, so historical snapshots embedded in
  // activities are each evaluated by their own method identity (see #8702).
  const payoutMethodId = options.payoutMethodId ?? expense.PayoutMethodId;
  if (payoutMethodId && getContextPermission(req, PERMISSION_TYPE.SEE_PAYOUT_METHOD_DETAILS, payoutMethodId)) {
    return true;
  }

  let allowedRoles = [
    isOwner,
    isOwnerAccountant,
    isHostAdmin,
    isHostAccountant,
    isAdminOrAccountantOfHostWhoPaidExpense,
    isAdminOfCollectiveWithPermissivePayoutMethodPermissions, // Some fiscal hosts rely on the collective admins to do some verifications on the payout method
    isAdminOfCollectiveAndExpenseIsAVirtualCardButNotManuallyCreated, // Virtual cards are created by the collective admins, but manually created ones are managed by host admins
  ];

  const payoutMethod = payoutMethodId ? await req.loaders.PayoutMethod.byId.load(payoutMethodId) : null;
  const vendor = await getVendorOfPayoutMethod(req, payoutMethod);
  if (vendor) {
    const host = await loadHostForExpense(req, expense);
    if (vendor.ParentCollectiveId !== host?.id) {
      return false; // Managed by another host
    }

    // The host manages the payout methods of its vendors: the roles of the payee and of the card holder don't apply
    const rolesOfPayee = [isOwner, isOwnerAccountant, isAdminOfCollectiveAndExpenseIsAVirtualCardButNotManuallyCreated];
    allowedRoles = allowedRoles.filter(role => !rolesOfPayee.includes(role));
  } else if (expense.status === expenseStatus.PAID && payoutMethod && !payoutMethod.isSaved) {
    // Submitter can see own information until the expense is paid
    allowedRoles = allowedRoles.filter(role => role !== isOwner && role !== isOwnerAccountant);
  }

  return remoteUserMeetsOneCondition(req, expense, allowedRoles);
};

/** Checks if the user can see expense's invoice information (the generated PDF) */
export const canSeeExpenseInvoiceInfo: ExpensePermissionEvaluator = async (
  req,
  expense,
  options = { throw: false },
) => {
  if (!validateExpenseScope(req)) {
    return false;
  } else if (getContextPermission(req, PERMISSION_TYPE.SEE_EXPENSE_DRAFT_PRIVATE_DETAILS, expense.id)) {
    return true;
  }

  return remoteUserMeetsOneCondition(
    req,
    expense,
    [
      isOwner,
      isOwnerAccountant,
      isCollectiveAdmin,
      isCollectiveOrHostAccountant,
      isHostAdmin,
      isAdminOrAccountantOfHostWhoPaidExpense,
    ],
    options,
  );
};

/** Checks if the user can see expense's payout method */
export const canSeeExpensePayeeLocation: ExpensePermissionEvaluator = async (req, expense) => {
  if (!validateExpenseScope(req)) {
    return false;
  }

  return remoteUserMeetsOneCondition(req, expense, [
    isOwner,
    isOwnerAccountant,
    isCollectiveAdmin,
    isCollectiveOrHostAccountant,
    isHostAdmin,
    isAdminOrAccountantOfHostWhoPaidExpense,
  ]);
};

export const canSeeExpenseSecurityChecks: ExpensePermissionEvaluator = async (req, expense) => {
  if (!validateExpenseScope(req)) {
    return false;
  }

  // Preload host and collective, we'll need them for permissions checks
  expense.collective = expense.collective || (await req.loaders.Collective.byId.load(expense.CollectiveId));
  if (!expense.collective) {
    return false;
  } else if (expense.collective.HostCollectiveId && !expense.collective.host) {
    expense.collective.host = await req.loaders.Collective.byId.load(expense.collective.HostCollectiveId);
  }

  // Check if the feature is available for the host
  const host = await loadHostForExpense(req, expense);
  if (!(await hasFeature(host, FEATURE.EXPENSE_SECURITY_CHECKS, { loaders: req.loaders }))) {
    return false;
  }

  // Only trusted hosts can use security checks
  if (!get(expense.collective, 'host.data.isTrustedHost')) {
    return false;
  }

  return remoteUserMeetsOneCondition(req, expense, [isHostAdmin]);
};

export const canSeeDraftKey: ExpensePermissionEvaluator = async (req, expense) => {
  if (expense.status !== expenseStatus.DRAFT) {
    return false;
  }

  if (!validateExpenseScope(req)) {
    return false;
  }

  // Preload host and collective, we'll need them for permissions checks
  expense.collective = expense.collective || (await req.loaders.Collective.byId.load(expense.CollectiveId));
  if (expense.collective?.HostCollectiveId && !expense.collective.host) {
    expense.collective.host = await req.loaders.Collective.byId.load(expense.collective.HostCollectiveId);
  }

  return remoteUserMeetsOneCondition(req, expense, [isHostAdmin]);
};

export const canSeeExpenseCustomData: ExpensePermissionEvaluator = async (req, expense) => {
  if (!validateExpenseScope(req)) {
    return false;
  }

  return remoteUserMeetsOneCondition(req, expense, [
    isOwner,
    isCollectiveOrHostAccountant,
    isCollectiveAdmin,
    isHostAdmin,
    isAdminOrAccountantOfHostWhoPaidExpense,
  ]);
};

export const canUsePrivateNotes = async (req: express.Request, expense: Expense): Promise<boolean> => {
  if (!validateExpenseScope(req)) {
    return false;
  }

  return isHostAdmin(req, expense);
};

export const canSeeExpenseDraftPrivateDetails: ExpensePermissionEvaluator = async (req, expense) => {
  if (!validateExpenseScope(req)) {
    return false;
  } else if (getContextPermission(req, PERMISSION_TYPE.SEE_EXPENSE_DRAFT_PRIVATE_DETAILS, expense.id)) {
    // We allow a context permission for unauthenticated users who provide the correct draft key
    return true;
  } else {
    return remoteUserMeetsOneCondition(req, expense, [
      isCollectiveAdmin,
      isHostAdmin,
      isCollectiveOrHostAccountant,
      isAdminOrAccountantOfHostWhoPaidExpense,
      isDraftPayee,
      isOwner,
      isOwnerAccountant,
    ]);
  }
};

/** The payout details pre-filled in a draft follow the rules of a submitted expense, plus the invited payee */
export const canSeeExpenseDraftPayoutMethod: ExpensePermissionEvaluator = async (req, expense) => {
  return (
    getContextPermission(req, PERMISSION_TYPE.SEE_EXPENSE_DRAFT_PRIVATE_DETAILS, expense.id) || // Correct draft key
    (await canSeeExpensePayoutMethodPrivateDetails(req, expense)) ||
    (await isDraftPayee(req, expense))
  );
};

export const canSeeExpenseTransactionImportRow: ExpensePermissionEvaluator = async (req: express.Request, expense) => {
  if (!validateExpenseScope(req) || !req.remoteUser) {
    return false;
  } else {
    // Mirrors canSeeOrderTransactionImportRow: only admins and accountants of the account that owns
    // the transactions import can see the linked row, regardless of the expense's current host.
    const row = await req.loaders.TransactionsImportRow.byExpenseId.load(expense.id);
    return canSeeTransactionsImportRow(req, row);
  }
};

/**
 * Checks if an expense is a manually created virtual card charge
 * (created through the bank transactions import tool)
 */
export const isManuallyCreatedCharge = (expense: Expense): boolean => {
  return expense.type === ExpenseType.CHARGE && expense.data?.isManualVirtualCardCharge === true;
};

/** Checks if the user can verify or resend a draft */
export const canVerifyDraftExpense: ExpensePermissionEvaluator = async (req, expense): Promise<boolean> => {
  if (!validateExpenseScope(req)) {
    return false;
  } else if (!['DRAFT', 'UNVERIFIED'].includes(expense.status)) {
    return false;
  } else {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isCollectiveAdmin, isHostAdmin]);
  }
};

// Write permissions

/**
 * Only the author or an admin of the collective or collective.host can edit an expense when it hasn't been paid yet.
 * @deprecated Use the granular permissions instead.
 */
export const canEditExpense: ExpensePermissionEvaluator = async (
  req: express.Request,
  expense: Expense,
  options = { throw: false },
) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  }

  const nonEditableStatuses = ['PAID', 'PROCESSING', 'SCHEDULED_FOR_PAYMENT', 'CANCELED', 'INVITE_DECLINED'];

  // Host and expense owner can attach receipts to paid charge expenses
  if (expense.type === ExpenseType.CHARGE && ['PAID', 'PROCESSING'].includes(expense.status)) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isHostAdmin, isCollectiveAdmin], options);
  } else if (nonEditableStatuses.includes(expense.status)) {
    if (options?.throw) {
      throw new Forbidden('Can not edit expense in current status', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS);
    }
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden('User cannot edit expenses', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE);
    }
    return false;
  } else if (isPlatformGeneratedExpense(expense)) {
    return remoteUserMeetsOneCondition(req, expense, [isPlatformAdmin], options);
  } else if (expense.status === 'DRAFT') {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isHostAdmin, isDraftPayee], options);
  } else {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isHostAdmin, isCollectiveAdmin], options);
  }
};

export const canEditTitle: ExpensePermissionEvaluator = async (req, expense, options) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden('User cannot use expenses', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE);
    }
    return false;
  } else if (isPlatformGeneratedExpense(expense)) {
    if (!isPlatformGeneratedExpenseEditableStatus(expense.status)) {
      if (options?.throw) {
        throw new Forbidden('Can not edit title in current status', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS);
      }
      return false;
    }
    return remoteUserMeetsOneCondition(req, expense, [isPlatformAdmin], options);
  } else if (expense.status === ExpenseStatus.DRAFT) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isCollectiveAdmin], options);
  } else if (expense.status === ExpenseStatus.PENDING) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isCollectiveAdmin], options);
  } else if (expense.status === ExpenseStatus.APPROVED) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isCollectiveAdmin, isHostAdmin], options);
  } else if (expense.status === ExpenseStatus.INCOMPLETE) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isCollectiveAdmin, isHostAdmin], options);
  }

  if (options?.throw) {
    throw new Forbidden('Can not edit title in current status', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS);
  }
  return false;
};

export const canEditType: ExpensePermissionEvaluator = async (req, expense, options) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden('User cannot use expenses', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE);
    }
    return false;
  } else if (expense.type !== ExpenseType.RECEIPT && expense.type !== ExpenseType.INVOICE) {
    if (options?.throw) {
      throw new Forbidden(
        `Can not edit type for this type of expense (${expense.type})`,
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_TYPE,
      );
    }
    return false;
  } else if (expense.status === ExpenseStatus.DRAFT) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isCollectiveAdmin], options);
  } else if (expense.status === ExpenseStatus.PENDING) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isCollectiveAdmin], options);
  } else if (expense.status === ExpenseStatus.APPROVED) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isHostAdmin], options);
  } else if (expense.status === ExpenseStatus.INCOMPLETE) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isHostAdmin], options);
  }

  if (options?.throw) {
    throw new Forbidden('Can not edit type in current status', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS);
  }
  return false;
};

export const canEditPaidBy: ExpensePermissionEvaluator = async (req, expense, options) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden('User cannot use expenses', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE);
    }
    return false;
  } else if ([ExpenseType.CHARGE, ExpenseType.PLATFORM_BILLING, ExpenseType.SETTLEMENT].includes(expense.type)) {
    if (options?.throw) {
      throw new Forbidden(
        `Can not edit paid by for ${expense.type} expenses`,
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_TYPE,
      );
    }
    return false;
  } else if (expense.status === ExpenseStatus.DRAFT) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isCollectiveAdmin], options);
  } else if (expense.status === ExpenseStatus.PENDING) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isCollectiveAdmin], options);
  } else if (expense.status === ExpenseStatus.APPROVED) {
    return remoteUserMeetsOneCondition(req, expense, [isHostAdmin], options);
  } else if (expense.status === ExpenseStatus.INCOMPLETE) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isHostAdmin], options);
  }

  if (options?.throw) {
    throw new Forbidden('Can not edit paid by in current status', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS);
  }
  return false;
};

export const canEditPayee: ExpensePermissionEvaluator = async (req, expense, options) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden('User cannot use expenses', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE);
    }
    return false;
  } else if (expense.status === ExpenseStatus.DRAFT) {
    if (expense.RecurringExpenseId) {
      if (options?.throw) {
        throw new Forbidden(
          'Can not edit payee for a recurring draft',
          EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
        );
      }
      return false;
    }
    return remoteUserMeetsOneCondition(req, expense, [isOwner], options);
  } else if (
    [ExpenseStatus.PENDING, ExpenseStatus.APPROVED, ExpenseStatus.INCOMPLETE].includes(expense.status as ExpenseStatus)
  ) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner], options);
  }

  if (options?.throw) {
    throw new Forbidden('Can not edit payee in current status', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS);
  }
  return false;
};

export const canEditPayoutMethod: ExpensePermissionEvaluator = async (req, expense, options) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden('User cannot use expenses', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE);
    }
    return false;
  } else if (expense.status === ExpenseStatus.DRAFT) {
    // Mirror `canEditExpense` for drafts: the invited payee (and host admin) must be able to
    // set the payout method when completing a "submit on behalf" invitation, not just the owner.
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isHostAdmin, isDraftPayee], options);
  } else if (
    [ExpenseStatus.PENDING, ExpenseStatus.INCOMPLETE, ExpenseStatus.APPROVED].includes(expense.status as ExpenseStatus)
  ) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner], options);
  }

  if (options?.throw) {
    throw new Forbidden(
      'Can not edit payout method in current status',
      EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
    );
  }
  return false;
};

/**
 * Whether the current user can edit expense items (and thus the amount).
 * Platform-generated invoices (PLATFORM_BILLING, SETTLEMENT) can only be edited by platform admins.
 */
export const canEditItems: ExpensePermissionEvaluator = async (req, expense, options) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden('User cannot use expenses', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE);
    }
    return false;
  } else if (isPlatformGeneratedExpense(expense)) {
    if (!isPlatformGeneratedExpenseEditableStatus(expense.status)) {
      if (options?.throw) {
        throw new Forbidden(
          'Can not edit expense items in current status',
          EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
        );
      }
      return false;
    }
    return remoteUserMeetsOneCondition(req, expense, [isPlatformAdmin], options);
  } else if (expense.status === ExpenseStatus.DRAFT) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isCollectiveAdmin], options);
  } else if (expense.status === ExpenseStatus.PENDING) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isCollectiveAdmin], options);
  } else if (expense.status === ExpenseStatus.APPROVED) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isHostAdmin], options);
  } else if (expense.status === ExpenseStatus.INCOMPLETE) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isHostAdmin], options);
  }

  if (options?.throw) {
    throw new Forbidden(
      'Can not edit expense items in current status',
      EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
    );
  }
  return false;
};

export const canAttachReceipts: ExpensePermissionEvaluator = async (req, expense, options) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden('User cannot use expenses', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE);
    }
    return false;
  } else if (
    [ExpenseStatus.PAID, ExpenseStatus.PROCESSING].includes(expense.status as ExpenseStatus) &&
    expense.type === ExpenseType.CHARGE
  ) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isHostAdmin, isCollectiveAdmin], options);
  }

  if (options?.throw) {
    throw new Forbidden('Can not attach receipts in current status', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS);
  }
  return false;
};

export const canEditItemDescription: ExpensePermissionEvaluator = async (req, expense, options) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden('User cannot use expenses', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE);
    }
    return false;
  } else if (
    [ExpenseStatus.PAID, ExpenseStatus.PROCESSING].includes(expense.status as ExpenseStatus) &&
    expense.type === ExpenseType.CHARGE
  ) {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isHostAdmin, isCollectiveAdmin], options);
  }

  if (options?.throw) {
    throw new Forbidden(
      'Can not edit item description in current status',
      EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
    );
  }
  return false;
};

export const canEditExpenseTags: ExpensePermissionEvaluator = async (
  req: express.Request,
  expense: Expense,
  options = { throw: false },
) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden('User cannot edit expense tags', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE);
    }
    return false;
  } else if (expense.status === 'PAID') {
    // Only collective/host admins can edit tags after the expense is paid
    return remoteUserMeetsOneCondition(req, expense, [isHostAdmin, isCollectiveAdmin], options);
  } else {
    return remoteUserMeetsOneCondition(
      req,
      expense,
      [isOwner, isOwnerAccountant, isHostAdmin, isCollectiveAdmin],
      options,
    );
  }
};

/**
 * Only the author or an admin of the collective or collective.host can delete an expense,
 * and only when its status is REJECTED.
 */
export const canDeleteExpense: ExpensePermissionEvaluator = async (
  req: express.Request,
  expense: Expense,
  options = { throw: false },
) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (
    ['DRAFT', 'PENDING', 'INVITE_DECLINED'].includes(expense.status) &&
    // Don't forward `options`: non-owners must fall through to the admin checks below instead of throwing here
    (await remoteUserMeetsOneCondition(req, expense, [isOwner]))
  ) {
    return true;
  } else if (!['REJECTED', 'SPAM', 'DRAFT', 'CANCELED'].includes(expense.status)) {
    if (options?.throw) {
      throw new Forbidden(
        'Can not delete expense in current status',
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
      );
    }
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden('User cannot delete expenses', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE);
    }
    return false;
  } else {
    return remoteUserMeetsOneCondition(req, expense, [isOwner, isCollectiveAdmin, isHostAdmin], options);
  }
};

/**
 * Returns true if expense can be paid by user
 */
export const canPayExpense: ExpensePermissionEvaluator = async (
  req: express.Request,
  expense: Expense,
  options = { throw: false },
) => {
  if (!(await canMarkAsPaid(req, expense, options))) {
    return false;
  } else if (expense.type === ExpenseType.CHARGE) {
    // Can never pay charges, even manually created ones. Charges are meant to represent a payment that happened elsewhere
    // already, so it makes no sense to pay them again.
    return false;
  }

  // Only the host that manages a vendor can send payments to its payout methods
  const payoutMethod = expense.PayoutMethodId ? await req.loaders.PayoutMethod.byId.load(expense.PayoutMethodId) : null;
  const vendor = await getVendorOfPayoutMethod(req, payoutMethod);
  return !vendor || vendor.ParentCollectiveId === (await loadHostForExpense(req, expense))?.id;
};

/**
 * Whether use can mark the expense as paid, adding a transaction in the ledger WITHOUT triggering
 * and actual payment on 3rd party provider. This matches canPayExpense's permissions, with two exceptions:
 * host admins can mark as paid manually created virtual card charges, and expenses to a vendor of another host.
 */
export const canMarkAsPaid: ExpensePermissionEvaluator = async (
  req: express.Request,
  expense: Expense,
  options = { throw: false },
) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (expense.type === ExpenseType.CHARGE && !isManuallyCreatedCharge(expense)) {
    return false;
  } else if (!['APPROVED', 'ERROR'].includes(expense.status)) {
    if (options?.throw) {
      throw new Forbidden('Can not pay expense in current status', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS);
    }
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden('User cannot pay expenses', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE);
    }
    return false;
  } else {
    const host = await loadHostForExpense(req, expense);
    if (
      isBlockedForUnpaidPlatformBilling(host) &&
      ![ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING].includes(expense.type)
    ) {
      if (options?.throw) {
        throw new Forbidden('Host cannot pay expenses', EXPENSE_PERMISSION_ERROR_CODES.MINIMAL_CONDITION_NOT_MET);
      }
      return false;
    }
    return remoteUserMeetsOneCondition(req, expense, [isHostAdmin], options);
  }
};

/**
 * Events and projects inherit their admins from their parent (see `User.isAdminOfCollective`),
 * so their admins are counted together with the parent's.
 */
const countAdminsOfAccount = async (req: express.Request, account: Collective): Promise<number> => {
  const isChildAccount = [CollectiveType.EVENT, CollectiveType.PROJECT].includes(account.type as CollectiveType);
  if (!isChildAccount || !account.ParentCollectiveId) {
    return req.loaders.Member.countAdminMembersOfCollective.load(account.id);
  }

  const [childAdminIds, parentAdminIds] = await Promise.all([
    req.loaders.Member.adminMemberCollectiveIdsOfCollective.load(account.id),
    req.loaders.Member.adminMemberCollectiveIdsOfCollective.load(account.ParentCollectiveId),
  ]);
  return new Set([...childAdminIds, ...parentAdminIds]).size;
};

/**
 * Returns true if expense can be approved by user.
 * SETTLEMENT expenses are created by the platform but approved by the billed fiscal host (or a platform admin).
 * PLATFORM_BILLING can only be approved by platform admins.
 */
export const canApprove: ExpensePermissionEvaluator = async (
  req: express.Request,
  expense: Expense,
  options = { throw: false },
) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (expense.type === ExpenseType.CHARGE) {
    // Allow host admins to approve manually created virtual card charges
    if (isManuallyCreatedCharge(expense) && (await isHostAdmin(req, expense))) {
      // Continue with normal approval flow for manually created charges
    } else {
      return false;
    }
  }

  if (!['PENDING', 'REJECTED', 'INCOMPLETE'].includes(expense.status)) {
    if (options?.throw) {
      throw new Forbidden(
        `Can not approve expense in current status (${expense.status})`,
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
      );
    }
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden('User cannot approve expenses', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE);
    }
    return false;
  } else if (isPlatformGeneratedExpense(expense)) {
    const approvers = expense.type === ExpenseType.SETTLEMENT ? [isHostAdmin, isPlatformAdmin] : [isPlatformAdmin];
    return remoteUserMeetsOneCondition(req, expense, approvers, options);
  } else {
    expense.collective = expense.collective || (await req.loaders.Collective.byId.load(expense.CollectiveId));

    if (!expense.collective.isActive) {
      if (options?.throw) {
        throw new Forbidden(
          'Cannot approve an expense for an archived account',
          EXPENSE_PERMISSION_ERROR_CODES.MINIMAL_CONDITION_NOT_MET,
        );
      }
      return false;
    }

    let collectiveIsHost = false;
    if (expense.collective.HostCollectiveId && expense.collective.approvedAt) {
      expense.collective.host =
        expense.collective.host || (await req.loaders.Collective.byId.load(expense.collective.HostCollectiveId));
      collectiveIsHost = expense.collective.id === expense.collective.host?.id;
    }

    const currency = expense.collective.host?.currency || expense.collective.currency;
    const requesterIsHostAdmin = await isHostAdmin(req, expense);
    const userIsCollectiveAdmin = await isCollectiveAdmin(req, expense);
    const hostPolicy = await getPolicy(expense.collective.host, POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE);
    const collectivePolicy = await getPolicy(expense.collective, POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE);
    const numberOfAdmins = await countAdminsOfAccount(req, expense.collective);
    const isExpenseAuthor = req.remoteUser!.id === expense.UserId;

    const hostPolicyApplies =
      hostPolicy!.enabled &&
      (collectiveIsHost ||
        (hostPolicy!.appliesToHostedCollectives &&
          (numberOfAdmins > 1 || hostPolicy!.appliesToSingleAdminCollectives)));
    const collectivePolicyApplies =
      collectivePolicy!.enabled && (!hostPolicyApplies || hostPolicy!.amountInCents >= collectivePolicy!.amountInCents);

    let usedPolicy;
    if (requesterIsHostAdmin) {
      // Edge-case: Users who are admins of both the host and a collective that has a single admin are subject to collective policy.
      if (
        userIsCollectiveAdmin &&
        numberOfAdmins === 1 &&
        collectivePolicy?.enabled &&
        !hostPolicy?.appliesToSingleAdminCollectives
      ) {
        usedPolicy = collectivePolicy;
      } else {
        usedPolicy = hostPolicyApplies && hostPolicy;
      }
    } else {
      usedPolicy = (collectivePolicyApplies && collectivePolicy) || (hostPolicyApplies && hostPolicy);
    }

    let authorCannotApprove = false;
    if (usedPolicy && isExpenseAuthor) {
      // The policy limit is expressed in the host (or collective) currency
      let amountInPolicyCurrency = expense.amount;
      if (expense.currency && expense.currency !== currency) {
        try {
          amountInPolicyCurrency = await req.loaders.CurrencyExchangeRate.convert.load({
            amount: expense.amount,
            fromCurrency: expense.currency as SupportedCurrency,
            toCurrency: currency as SupportedCurrency,
          });
        } catch (e) {
          reportErrorToSentry(e as Error, { req, user: req.remoteUser, feature: FEATURE.USE_EXPENSES });
          amountInPolicyCurrency = NaN;
        }
      }

      // Treat a failed conversion as above the limit
      authorCannotApprove =
        !Number.isFinite(amountInPolicyCurrency) || amountInPolicyCurrency >= usedPolicy.amountInCents;
    }

    if (authorCannotApprove) {
      if (options?.throw) {
        throw new Forbidden(
          'User cannot approve their own expenses',
          EXPENSE_PERMISSION_ERROR_CODES.AUTHOR_CANNOT_APPROVE,
          {
            reasonDetails: {
              amount: (usedPolicy as Exclude<typeof usedPolicy, false | undefined>).amountInCents / 100,
              currency,
            },
          },
        );
      }
      return false;
    }
    if (expense.status === 'INCOMPLETE') {
      if (await isHostAdmin(req, expense)) {
        return true;
      } else {
        if (options?.throw) {
          throw new Forbidden(
            'Only host admins can approve incomplete expenses',
            EXPENSE_PERMISSION_ERROR_CODES.MINIMAL_CONDITION_NOT_MET,
          );
        }
        return false;
      }
    }
    return remoteUserMeetsOneCondition(req, expense, [isCollectiveAdmin, isHostAdmin], options);
  }
};

/**
 * Returns true if expense can be rejected by user
 */
export const canReject: ExpensePermissionEvaluator = async (
  req: express.Request,
  expense: Expense,
  options = { throw: false },
) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (!['PENDING', 'UNVERIFIED', 'INCOMPLETE'].includes(expense.status)) {
    if (options?.throw) {
      throw new Forbidden(
        `Can not reject expense in current status (${expense.status})`,
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
      );
    }
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden('User cannot reject expenses', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE);
    }
    return false;
  } else if (expense.type === ExpenseType.CHARGE && !isManuallyCreatedCharge(expense)) {
    if (options?.throw) {
      throw new Forbidden('User cannot reject charge expenses', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_TYPE);
    }
    return false;
  } else {
    if ([ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING].includes(expense.type)) {
      return remoteUserMeetsOneCondition(req, expense, [isPlatformAdmin], options);
    }

    return remoteUserMeetsOneCondition(req, expense, [isCollectiveAdmin, isHostAdmin], options);
  }
};

/**
 * Creates an evaluator for an optional draftKey input that returns true if expense invite can be declined by this request
 */
export const buildCanDeclineExpenseInviteEvaluator: (draftKey?: string) => ExpensePermissionEvaluator =
  draftKey =>
  async (req: express.Request, expense: Expense, options = { throw: false }) => {
    if (req.remoteUser && !validateExpenseScope(req, options)) {
      if (options?.throw) {
        throw new Forbidden(
          'Your current token is missing the necessary scope',
          EXPENSE_PERMISSION_ERROR_CODES.INVALID_SCOPE,
        );
      }
      return false;
    } else if ('DRAFT' !== expense.status) {
      if (options?.throw) {
        throw new Forbidden(
          `Can not decline expense invite in current status (${expense.status})`,
          EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
        );
      }
      return false;
    } else if (req.remoteUser && !canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
      if (options?.throw) {
        throw new Forbidden(
          'User cannot decline expenses invites',
          EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE,
        );
      }
      return false;
    } else if (req.remoteUser) {
      if (await isDraftPayee(req, expense)) {
        return true;
      } else {
        if (options?.throw) {
          throw new Forbidden(
            'Only the invitee can decline the expense invite',
            EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE,
          );
        }
        return false;
      }
    } else if (!(await hasCorrectDraftKey(draftKey)(req, expense))) {
      if (options?.throw) {
        throw new Forbidden('Incorrect draft key', EXPENSE_PERMISSION_ERROR_CODES.MINIMAL_CONDITION_NOT_MET);
      }
      return false;
    }

    return true;
  };

/**
 * Returns true if expense can be rejected by user
 */
export const canMarkAsSpam: ExpensePermissionEvaluator = async (
  req: express.Request,
  expense: Expense,
  options = { throw: false },
) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (!['REJECTED'].includes(expense.status)) {
    if (options?.throw) {
      throw new Forbidden(
        `Can not mark expense as spam in current status (${expense.status})`,
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
      );
    }
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden('User cannot mark expenses as spam', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE);
    }
    return false;
  } else if (expense.UserId === PlatformConstants.PlatformUserId) {
    if (options?.throw) {
      throw new Forbidden(
        'Cannot mark platform expenses as spam',
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE,
      );
    }
    return false;
  } else {
    return remoteUserMeetsOneCondition(req, expense, [isCollectiveAdmin, isHostAdmin], options);
  }
};

/**
 * Returns true if expense can be unapproved by user
 */
export const canUnapprove: ExpensePermissionEvaluator = async (
  req: express.Request,
  expense: Expense,
  options = { throw: false },
) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if ([ExpenseType.CHARGE, ExpenseType.PLATFORM_BILLING, ExpenseType.SETTLEMENT].includes(expense.type)) {
    return false;
  } else if (
    ![ExpenseStatus.INCOMPLETE, ExpenseStatus.APPROVED, ExpenseStatus.ERROR].includes(expense.status as ExpenseStatus)
  ) {
    if (options?.throw) {
      throw new Forbidden(
        `Can not unapprove expense in current status (${expense.status})`,
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
      );
    }
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden('User cannot unapprove expenses', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE);
    }
    return false;
  } else if (expense.status === ExpenseStatus.INCOMPLETE) {
    return remoteUserMeetsOneCondition(req, expense, [isHostAdmin], options);
  } else {
    return remoteUserMeetsOneCondition(req, expense, [isCollectiveAdmin, isHostAdmin], options);
  }
};

export const canMarkAsIncomplete: ExpensePermissionEvaluator = async (
  req: express.Request,
  expense: Expense,
  options = { throw: false },
) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (!['APPROVED', 'ERROR'].includes(expense.status)) {
    if (options?.throw) {
      throw new Forbidden(
        `Can not mark expense as incomplete in current status (${expense.status})`,
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
      );
    }
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden(
        'User cannot mark expense as incomplete',
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE,
      );
    }
    return false;
  } else if (!(await isHostAdmin(req, expense))) {
    if (options?.throw) {
      throw new Forbidden(
        'Only host admins can mark expenses as incomplete',
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE,
      );
    }
    return false;
  } else if ([ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING].includes(expense.type)) {
    if (options?.throw) {
      throw new Forbidden(
        `Can not mark platform expense as incomplete`,
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
      );
    }
    return false;
  }

  return true;
};

/**
 * Returns true if user is allowed to change the accounting category of the expense
 */
export const canEditExpenseAccountingCategory = async (
  req: express.Request,
  expense: Expense,
  options: { throw?: boolean } = { throw: false },
): Promise<boolean> => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden(
        'User cannot edit accounting categories for expenses',
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE,
      );
    }
    return false;
  }

  const host = await loadHostForExpense(req, expense);
  if (!host) {
    if (options?.throw) {
      throw new Forbidden('Collective does not have a host', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE);
    }
    return false;
  }

  // If the collective has changed hosts, only the original host can categorize past expenses
  if (expense.HostCollectiveId) {
    expense.collective = expense.collective ?? (await req.loaders.Collective.byId.load(expense.CollectiveId));
    if (
      expense.HostCollectiveId &&
      expense.collective.HostCollectiveId !== expense.HostCollectiveId &&
      req.remoteUser!.isAdmin(expense.collective.HostCollectiveId) && // Admin of the current host
      !req.remoteUser!.isAdmin(expense.HostCollectiveId) // but not the original host
    ) {
      if (options?.throw) {
        throw new Forbidden(
          'This expense was processed by a different host',
          EXPENSE_PERMISSION_ERROR_CODES.EXPENSE_BELONGS_TO_DIFFERENT_HOST,
        );
      }
      return false;
    }
  }

  if (!(await hasFeature(host, FEATURE.CHART_OF_ACCOUNTS, { loaders: req.loaders }))) {
    if (options?.throw) {
      throw new Forbidden(
        'Collective does not have accounting categories enabled',
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE,
      );
    }
    return false;
  }

  // Host admins and accountants can always change the accounting category.
  if (await remoteUserMeetsOneCondition(req, expense, [isHostAdmin, isHostAccountant])) {
    return true;
  }

  // Other roles can only change the accounting category if the expense is not paid yet
  const nonEditableStatuses = ['PAID', 'PROCESSING', 'SCHEDULED_FOR_PAYMENT', 'CANCELED'];
  if (nonEditableStatuses.includes(expense.status)) {
    if (options?.throw) {
      throw new Forbidden(
        `Can not change accounting category in current status (${expense.status})`,
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
      );
    }
    return false;
  }

  // Always allow for collective admins
  if (await isCollectiveAdmin(req, expense)) {
    return true;
  }

  // Otherwise, fallback to the default edit expense permissions
  return canEditExpense(req, expense, options);
};

/**
 * Returns true if expense can be marked as unpaid by user
 */
export const canMarkAsUnpaid: ExpensePermissionEvaluator = async (
  req: express.Request,
  expense: Expense,
  options = { throw: false },
) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (expense.status !== 'PAID') {
    if (options?.throw) {
      throw new Forbidden(
        `Can not mark expense as unpaid in current status (${expense.status})`,
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
      );
    }
    return false;
  } else if (expense.type === ExpenseType.CHARGE) {
    // Allow host admins to mark manually created virtual card charges as unpaid
    if (isManuallyCreatedCharge(expense)) {
      // Continue with normal flow - host admins will be checked below
    } else if (!(req.remoteUser?.isRoot() && checkScope(req, 'root'))) {
      if (options?.throw) {
        throw new Forbidden(
          'Can not mark this type of expense as unpaid',
          EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_TYPE,
        );
      }
      return false;
    }
  }

  if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden(
        'User cannot mark expenses as unpaid',
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE,
      );
    }
    return false;
  } else if ([ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING].includes(expense.type)) {
    return remoteUserMeetsOneCondition(req, expense, [isPlatformAdmin], options);
  }

  if (!(await remoteUserMeetsOneCondition(req, expense, [isHostAdmin], options))) {
    return false;
  }

  // Marking as unpaid refunds the account: only its current host can do it for the expenses it paid
  if (!(await isPaidByCurrentHost(req, expense)) && !(req.remoteUser?.isRoot() && checkScope(req, 'root'))) {
    if (options?.throw) {
      throw new Forbidden(
        'Only the current host of the account can mark this expense as unpaid',
        EXPENSE_PERMISSION_ERROR_CODES.EXPENSE_BELONGS_TO_DIFFERENT_HOST,
      );
    }
    return false;
  }

  // Marking as unpaid also debits the payee: only root can do it for a payee hosted by another fiscal host
  if (!(req.remoteUser?.isRoot() && checkScope(req, 'root'))) {
    const host = await loadHostForExpense(req, expense);
    const payee =
      expense.fromCollective ||
      (await (req.loaders
        ? req.loaders.Collective.byId.load(expense.FromCollectiveId)
        : Collective.findByPk(expense.FromCollectiveId)));
    const payeeHost = payee ? await payee.getHostCollective({ loaders: req.loaders }) : null;
    if (payeeHost && payeeHost.id !== payee!.id && payeeHost.id !== host?.id) {
      if (options?.throw) {
        throw new Forbidden(
          'This payee is hosted by another fiscal host: contact support to mark this expense as unpaid.',
          EXPENSE_PERMISSION_ERROR_CODES.EXPENSE_BELONGS_TO_DIFFERENT_HOST,
        );
      }
      return false;
    }
  }

  return true;
};

/**
 * Returns true if user can comment and see others comments for this expense
 */
export const canComment: ExpensePermissionEvaluator = async (
  req: express.Request,
  expense: Expense,
  options = { throw: false },
) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    if (options?.throw) {
      throw new Forbidden('User cannot pay expenses', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE);
    }
    return false;
  } else {
    return remoteUserMeetsOneCondition(
      req,
      expense,
      [isCollectiveAdmin, isHostAdmin, isOwner, isSubmitter, isOwnerAccountant, isCollectiveOrHostAccountant],
      options,
    );
  }
};

export const canViewRequiredLegalDocuments: ExpensePermissionEvaluator = async (req, expense) => {
  if (!validateExpenseScope(req)) {
    return false;
  }
  return remoteUserMeetsOneCondition(req, expense, [
    isHostAdmin,
    isHostAccountant,
    isOwner,
    isOwnerAccountant,
    isAdminOrAccountantOfHostWhoPaidExpense,
  ]);
};

export const canDownloadTaxForm: ExpensePermissionEvaluator = async (req, expense) => {
  if (!validateExpenseScope(req)) {
    return false;
  }
  return remoteUserMeetsOneCondition(req, expense, [isHostAdmin, isHostAccountant]);
};

export const canUnschedulePayment: ExpensePermissionEvaluator = async (
  req: express.Request,
  expense: Expense,
  options = { throw: false },
) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (expense.status !== 'SCHEDULED_FOR_PAYMENT') {
    if (options?.throw) {
      throw new Forbidden(
        `Can not unschedule expense for payment in current status (${expense.status})`,
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
      );
    }
    return false;
  }
  return remoteUserMeetsOneCondition(req, expense, [isHostAdmin], options);
};

export const canPutOnHold: ExpensePermissionEvaluator = async (
  req: express.Request,
  expense: Expense,
  options = { throw: false },
) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (expense.status !== 'APPROVED' || expense.onHold === true) {
    if (options?.throw) {
      throw new Forbidden(
        'Only approved expenses that are not on hold can be put on hold',
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
      );
    }
    return false;
  } else if ([ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING].includes(expense.type)) {
    if (options?.throw) {
      throw new Forbidden(`Can not put platform expense on hold`, EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS);
    }
    return false;
  }
  return remoteUserMeetsOneCondition(req, expense, [isHostAdmin], options);
};

export const canReleaseHold: ExpensePermissionEvaluator = async (
  req: express.Request,
  expense: Expense,
  options = { throw: false },
) => {
  if (!validateExpenseScope(req, options)) {
    return false;
  } else if (!expense.onHold) {
    if (options?.throw) {
      throw new Forbidden('Only expenses on hold can be released', EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS);
    }
    return false;
  }
  return remoteUserMeetsOneCondition(req, expense, [isHostAdmin], options);
};

export const canSeeExpenseOnHoldFlag = async (req: express.Request, expense: Expense): Promise<boolean> => {
  if (!validateExpenseScope(req)) {
    return false;
  }
  return isHostAdmin(req, expense);
};

// ---- Expense actions ----

const assertExpenseStatusUnchanged = (
  currentExpense: Expense | null,
  expectedStatus: Expense['status'],
  { ownsSoftLock = false } = {},
): void => {
  if (!currentExpense) {
    throw new NotFound('Expense not found');
  } else if (currentExpense.data?.isLocked && !ownsSoftLock) {
    throw new ValidationFailed('This expense is currently being processed, please try again later');
  } else if (currentExpense.status !== expectedStatus) {
    throw new ValidationFailed(
      `The status of this expense changed (${currentExpense.status}) while processing the request, please refresh and try again`,
    );
  }
};

/** Refuses if the accounts, the payout method or the amount changed since `expense` was loaded */
const assertExpenseContentUnchanged = (currentExpense: Expense, expense: Expense): void => {
  const fields = ['CollectiveId', 'FromCollectiveId', 'PayoutMethodId', 'amount', 'currency'] as const;
  if (fields.some(field => currentExpense[field] !== expense[field])) {
    throw new ValidationFailed('This expense changed while processing the request, please refresh and try again');
  }
};

/**
 * For transitions that call a payment provider before writing the new status (scheduling, unscheduling): hold the
 * processing soft lock (see `lockExpense`) for the whole operation, so that no other status transition or payment can
 * change the expense while the provider side effects (Wise transfer or batch cancellation, PayPal 2FA rolling limit)
 * are made, and check that the expense did not change since it was loaded before making them.
 */
const withExpenseLockedForProviderCall = async <T>(expense: Expense, callback: () => Promise<T>): Promise<T> => {
  const expectedStatus = expense.status;
  const result = await lockExpense(expense.id, async () => {
    // Reload so that `expense.data` includes the `isLocked` flag: payment providers write `{ ...expense.data, ... }`
    // from this instance, which would otherwise release the lock while they are still running.
    await expense.reload();
    assertExpenseStatusUnchanged(expense, expectedStatus, { ownsSoftLock: true });
    return callback();
  });

  // `lockExpense` released the lock through another instance
  await expense.reload();
  return result;
};

/**
 * Updates an expense's status while holding a row lock, making sure that neither the status nor the
 * processing soft lock (see `lockExpense`) changed since `expense` was loaded. Without this, a status
 * transition computed from a stale snapshot (e.g. `APPROVED -> PENDING`) could overwrite a concurrent
 * payment (`PAID`), allowing the expense to be approved and paid a second time.
 *
 * If a concurrent request already moved the expense to the target status (double click, client retry), nothing is
 * written and `updated` is `false`, so that callers don't record the transition twice.
 */
const updateExpenseStatusWithLock = async (
  expense: Expense,
  values: Parameters<Expense['update']>[0] & { status: Expense['status'] },
  {
    // Pass this explicitly when `expense` may have been reloaded since the permission checks (e.g. by a payment
    // provider), otherwise a status changed concurrently in the meantime would be silently accepted.
    expectedStatus = expense.status,
    // Set when called from `withExpenseLockedForProviderCall`, which holds the processing soft lock itself
    ownsSoftLock = false,
    // Keys to add to `data`, merged into the row read under the lock rather than into `expense.data`, which may be
    // stale: another request can change `data` while a payment provider is called
    mergeData = undefined,
  }: { expectedStatus?: Expense['status']; ownsSoftLock?: boolean; mergeData?: Record<string, unknown> } = {},
): Promise<{ expense: Expense; updated: boolean }> => {
  return sequelize.transaction(async transaction => {
    const lockedExpense = await models.Expense.findByPk(expense.id, { lock: true, transaction });
    if (
      lockedExpense &&
      (!lockedExpense.data?.isLocked || ownsSoftLock) &&
      expectedStatus !== values.status &&
      lockedExpense.status === values.status
    ) {
      return { expense: lockedExpense, updated: false };
    }

    assertExpenseStatusUnchanged(lockedExpense, expectedStatus, { ownsSoftLock });
    assertExpenseContentUnchanged(lockedExpense!, expense);
    const valuesToWrite = mergeData ? { ...values, data: { ...lockedExpense!.data, ...mergeData } } : values;
    return { expense: await expense.update(valuesToWrite, { transaction }), updated: true };
  });
};

export const approveExpense = async (req: express.Request, expense: Expense): Promise<Expense> => {
  if (expense.status === 'APPROVED') {
    return expense;
  } else if (!(await canApprove(req, expense, { throw: true }))) {
    throw new Forbidden();
  }

  const { expense: updatedExpense, updated } = await updateExpenseStatusWithLock(expense, {
    status: 'APPROVED',
    lastEditedById: req.remoteUser!.id,
  });
  if (updated) {
    await expense.createActivity(activities.COLLECTIVE_EXPENSE_APPROVED, req.remoteUser);
  }
  return updatedExpense;
};

export const unapproveExpense = async (req: express.Request, expense: Expense): Promise<Expense> => {
  if (expense.status === 'PENDING') {
    return expense;
  } else if (!(await canUnapprove(req, expense, { throw: true }))) {
    throw new Forbidden();
  }

  const { expense: updatedExpense, updated } = await updateExpenseStatusWithLock(expense, {
    status: 'PENDING',
    lastEditedById: req.remoteUser!.id,
  });
  if (updated) {
    await expense.createActivity(activities.COLLECTIVE_EXPENSE_UNAPPROVED, req.remoteUser);
  }
  return updatedExpense;
};

export const requestExpenseReApproval = async (req: express.Request, expense: Expense): Promise<Expense> => {
  if (expense.status === 'PENDING') {
    return expense;
  } else if (!(await canUnapprove(req, expense, { throw: true }))) {
    throw new Forbidden();
  }

  const { expense: updatedExpense, updated } = await updateExpenseStatusWithLock(expense, {
    status: 'PENDING',
    lastEditedById: req.remoteUser!.id,
  });
  if (updated) {
    await expense.createActivity(activities.COLLECTIVE_EXPENSE_RE_APPROVAL_REQUESTED, req.remoteUser);
  }
  return updatedExpense;
};

export const markExpenseAsIncomplete = async (req: express.Request, expense: Expense): Promise<Expense> => {
  if (expense.status === 'INCOMPLETE') {
    return expense;
  } else if (!(await canMarkAsIncomplete(req, expense, { throw: true }))) {
    throw new Forbidden();
  }

  const { expense: updatedExpense, updated } = await updateExpenseStatusWithLock(expense, {
    status: 'INCOMPLETE',
    lastEditedById: req.remoteUser!.id,
    onHold: false,
  });
  if (updated) {
    await expense.createActivity(activities.COLLECTIVE_EXPENSE_MARKED_AS_INCOMPLETE, req.remoteUser);
  }
  return updatedExpense;
};

export const rejectExpense = async (req: express.Request, expense: Expense): Promise<Expense> => {
  if (expense.status === 'REJECTED') {
    return expense;
  } else if (!(await canReject(req, expense, { throw: true }))) {
    throw new Forbidden();
  }

  const { expense: updatedExpense, updated } = await updateExpenseStatusWithLock(expense, {
    status: 'REJECTED',
    lastEditedById: req.remoteUser!.id,
    onHold: false,
  });
  if (updated) {
    await expense.createActivity(activities.COLLECTIVE_EXPENSE_REJECTED, req.remoteUser);
  }
  return updatedExpense;
};

export const markAsPaidWithStripe = async (req: express.Request, expense: Expense): Promise<Expense> => {
  if (!(await canMarkAsPaid(req, expense))) {
    throw new Forbidden("You don't have permission to pay this expense");
  }

  return await expense.update({ lastEditedById: req.remoteUser?.id });
};

export const declineInvitedExpense = async (
  req: express.Request,
  expense: Expense,
  draftKey?: string,
  message?: string,
): Promise<Expense> => {
  if (expense.status === 'INVITE_DECLINED') {
    return expense;
  }

  if (!(await buildCanDeclineExpenseInviteEvaluator(draftKey)(req, expense))) {
    throw new Forbidden();
  }

  const updatedExpense = await expense.update({ status: 'INVITE_DECLINED', lastEditedById: req.remoteUser?.id });
  await expense.createActivity(
    activities.COLLECTIVE_EXPENSE_INVITE_DECLINED,
    req.remoteUser,
    message ? { message } : null,
  );

  return updatedExpense;
};

export const markExpenseAsSpam = async (req: express.Request, expense: Expense): Promise<Expense> => {
  if (expense.status === 'SPAM') {
    return expense;
  } else if (!(await canMarkAsSpam(req, expense, { throw: true }))) {
    throw new Forbidden();
  }

  const { expense: updatedExpense, updated } = await updateExpenseStatusWithLock(expense, {
    status: 'SPAM',
    lastEditedById: req.remoteUser!.id,
    onHold: false,
  });
  if (!updated) {
    return updatedExpense;
  }

  // Limit the user so they can't submit expenses in the future
  // This is intentional moderation behavior: USE_EXPENSES is limited platform-wide for the submitter
  // until Open Collective staff review and undo it. The frontend confirmation modal warns the admin
  // about this effect and a Slack abuse notification is emitted; it is not an accidental side effect.
  const submittedByUser = await updatedExpense.getSubmitterUser();
  await submittedByUser!.limitFeature(FEATURE.USE_EXPENSES, `Expense #${expense.id} marked as SPAM`);

  // Cancel recurring expense
  const recurringExpense = await expense.getRecurringExpense();
  if (recurringExpense) {
    await recurringExpense.destroy();
  }

  // We create the activity as a good practice but there is no email sent right now
  const activity = await expense.createActivity(activities.COLLECTIVE_EXPENSE_MARKED_AS_SPAM, req.remoteUser);

  // For now, we send the Slack notification directly from here as there is no framework in activities/notifications
  notifyTeamAboutSpamExpense(activity);

  return updatedExpense;
};

const ROLLING_LIMIT_CACHE_VALIDITY = 3600; // 1h in secs for cache to expire

const getExpensePayout2FALimitCacheKey = (userId: number, hostId: number) => `${userId}_2fa_payment_limit_${hostId}`;

/** A payout that was added to a count of the amount paid, and what it must take back if it does not go through */
type ExpensePayout2FALimitCount = { countKey: string; amount: number };

/** The amount leaving the host's account in one payout: an expense, or the total of a batch of expenses */
type PayoutAmount = { amount: number; currency: SupportedCurrency };

/** Locks for the checks of the rolling limit running on this server, by cache key of the admin and host */
const expensePayout2FALimitLocks = new Map<string, Mutex>();

/**
 * Hosts can require 2FA for payouts. A 2FA token opens a session: the admin can then pay without a token until the
 * payouts add up to more than the host's rolling limit, at which point a new token is required and the count
 * restarts.
 *
 * The amount paid is remembered in the cache, per admin and host, for an hour like the session:
 * - The count has a key of its own, which changes each time a token restarts it. The cache key of the admin and
 *   host holds the key of the current count.
 * - Payouts can be made at the same time, so a payout never writes a total it computed from a value read earlier:
 *   it adds its amount first, atomically, and is checked against the total that comes back.
 * - A payout only adds to a count that exists. Without one (first payout, expired, not valid) a token is required.
 * - A payout takes its amount back if it is refused here, or if the payment fails later on. It takes it back from
 *   the count it was added to: a payout that fails after a new token restarted the count leaves the new one alone.
 * - Only one payout of an admin on a host is checked at a time, here and across servers. A payout is then counted
 *   in the count that goes with the 2FA session that authorizes it, and two tokens presented at the same time
 *   restart the count one after the other.
 *
 * @returns what was counted for this payout, to pass to `releaseExpensePayout2FALimit` if the payment fails
 */
async function validateExpensePayout2FALimit(
  req: express.Request,
  host: Collective,
  payout: PayoutAmount,
): Promise<ExpensePayout2FALimitCount | null> {
  const lockKey = getExpensePayout2FALimitCacheKey(req.remoteUser!.id, host.id);
  const expenseAmountInHostCurrency = Number(await convertToCurrency(payout.amount, payout.currency, host.currency));

  // The mutex orders the checks of this server without polling. The Redis lock coordinates them across servers:
  // it expires by itself if a server dies while holding it, well after the time a check can take.
  const mutex = expensePayout2FALimitLocks.get(lockKey) || new Mutex();
  expensePayout2FALimitLocks.set(lockKey, mutex);
  try {
    return await mutex.runExclusive(() =>
      lockUntilResolved(lockKey, () => checkExpensePayout2FALimit(req, host, payout, expenseAmountInHostCurrency), {
        unlockTimeoutMs: 60 * 1000,
      }),
    );
  } finally {
    if (!mutex.isLocked()) {
      expensePayout2FALimitLocks.delete(lockKey);
    }
  }
}

async function checkExpensePayout2FALimit(
  req: express.Request,
  host: Collective,
  payout: PayoutAmount,
  expenseAmountInHostCurrency: number,
): Promise<ExpensePayout2FALimitCount | null> {
  const expensePaidAmountKey = getExpensePayout2FALimitCacheKey(req.remoteUser!.id, host.id);
  const hostPayoutTwoFactorAuthenticationRollingLimit = Number(
    get(host, 'settings.payoutsTwoFactorAuth.rollingLimit', 10_000_00),
  );

  const twoFactorSession =
    req.jwtPayload?.sessionId || (req.personalToken?.id && `personalToken_${req.personalToken.id}`);

  // Add this payout to the current count, if there is one. Anything else than the key of a count is ignored, which
  // includes the amounts that used to be stored under this key.
  let counted: ExpensePayout2FALimitCount | null = null;
  let newPaidExpenseAmount: number | undefined;
  const countKey = await cache.get(expensePaidAmountKey);
  if (typeof countKey === 'string' && countKey.startsWith(`${expensePaidAmountKey}:`)) {
    newPaidExpenseAmount = await cache.incrementIfExists(countKey, expenseAmountInHostCurrency);
    if (!isNil(newPaidExpenseAmount)) {
      counted = { countKey, amount: expenseAmountInHostCurrency };
    }
  }

  // Requires a 2FA token to be present if there is no count (first payout by user, expired session) or if this
  // payout puts the user over the rolling limit. This is also the answer when the two cannot be compared, as with
  // a limit that is not a number.
  const use2FAToken = !counted || !(newPaidExpenseAmount! <= hostPayoutTwoFactorAuthenticationRollingLimit);

  try {
    if (!(await twoFactorAuthLib.userHasTwoFactorAuthEnabled(req.remoteUser!))) {
      throw new Forbidden('Host has two-factor authentication enabled for large payouts.');
    }

    await twoFactorAuthLib.validateRequest(req, {
      requireTwoFactorAuthEnabled: true, // requires user to have 2FA configured
      alwaysAskForToken: use2FAToken,
      sessionDuration: ROLLING_LIMIT_CACHE_VALIDITY, // duration of a auth session after a token is presented
      sessionKey: `2fa_expense_payout_${host.id}_${twoFactorSession}`, // key of the 2fa session where the 2fa will be valid for the duration
      FromCollectiveId: host.id,
      customData: {
        rollingLimit: {
          expenseAmount: payout.amount,
          expenseCurrency: payout.currency,
          expenseAmountInHostCurrency,
          currentPaidExpenseAmount: counted ? newPaidExpenseAmount! - expenseAmountInHostCurrency : 0,
          hostPayoutTwoFactorAuthenticationRollingLimit,
        },
      },
    });
  } catch (error) {
    // The payout is refused: it must not weigh on the next ones
    await releaseExpensePayout2FALimit(req, counted);
    throw error;
  }

  if (use2FAToken) {
    // A 2FA token was used: the count restarts, under a new key. The count is stored before the key that points to
    // it, so that it never expires after it.
    const newCountKey = `${expensePaidAmountKey}:${uuid()}`;
    await cache.set(newCountKey, 0, ROLLING_LIMIT_CACHE_VALIDITY);
    await cache.set(expensePaidAmountKey, newCountKey, ROLLING_LIMIT_CACHE_VALIDITY);
    return null;
  }

  return counted;
}

/**
 * Takes back what `validateExpensePayout2FALimit` counted for a payout that did not go through. The count it was
 * added to can only go down by what that same payout added to it, and never below zero.
 */
async function releaseExpensePayout2FALimit(
  req: express.Request,
  counted: ExpensePayout2FALimitCount | null,
): Promise<void> {
  if (!counted) {
    return;
  }

  try {
    await cache.decrement(counted.countKey, counted.amount);
  } catch (e) {
    // The amount stays counted, which only means that a 2FA token will be required sooner
    reportErrorToSentry(e as Error, { req, user: req.remoteUser, feature: FEATURE.USE_EXPENSES });
  }
}

/**
 * The 2FA check for every step that sends money out of the host's account: paying an expense, scheduling a PayPal
 * payout (the hourly cron pays it without anyone else involved) and paying a Wise batch.
 *
 * - Automated payouts (PayPal, Wise) use the host's rolling limit when it has `payoutsTwoFactorAuth` turned on: a
 *   fresh token is asked for once the amount paid in the 2FA session goes over the limit.
 * - Otherwise, the host's `REQUIRE_2FA_FOR_ADMINS` policy applies. `onlyAskOnLogin` is intentional: the second factor
 *   was already checked at sign-in.
 *
 * Keep all payout steps on this helper, so they don't drift apart.
 *
 * @returns what was counted towards the rolling limit, to pass to `releaseExpensePayout2FALimit` if the payment fails
 */
export async function enforcePayout2FA(
  req: express.Request,
  host: Collective,
  payout: PayoutAmount,
  { isAutomatedPayout }: { isAutomatedPayout: boolean },
): Promise<ExpensePayout2FALimitCount | null> {
  if (isAutomatedPayout && get(host, 'settings.payoutsTwoFactorAuth.enabled', false)) {
    return validateExpensePayout2FALimit(req, host, payout);
  }

  await twoFactorAuthLib.enforceForAccount(req, host, { onlyAskOnLogin: true });
  return null;
}

export const validateExpenseCustomData = (value: Record<string, unknown> | null): void => {
  if (!value) {
    return;
  }

  // Validate type: must be a JSON object
  if (typeof value !== 'object') {
    throw new ValidationFailed('Expense custom data must be an object');
  }

  // Validate size
  const payloadSize = Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (payloadSize > 10e3) {
    throw new ValidationFailed(`Expense custom data cannot exceed 10kB. Current size: ${payloadSize / 1000}kB`);
  }
};

/**
 * Paying an expense credits a hosted payee's balance on its host (see `Transaction.createDoubleEntry`), so the money
 * must stay with that host: on the payee's balance when it is on the same host, or sent to a payout method of the
 * payee's host otherwise. Payees without a host (or with only a pending host application) and hosts paying
 * themselves are not affected.
 */
const checkPayoutMethodForHostedPayee = async (
  req: express.Request,
  host: Collective | null | undefined,
  payee: Collective | null | undefined,
  payoutMethod: PayoutMethod | null | undefined,
): Promise<void> => {
  const payeeHost = payee ? await payee.getHostCollective({ loaders: req.loaders }) : null;
  if (!payeeHost || payeeHost.id === payee!.id) {
    return;
  } else if (payeeHost.id === host?.id) {
    if (payoutMethod?.type !== PayoutMethodTypes.ACCOUNT_BALANCE) {
      throw new ValidationFailed('This payee is on the same fiscal host: the expense must be paid on its balance.');
    }
  } else if (payoutMethod?.CollectiveId !== payeeHost.id) {
    throw new ValidationFailed(
      'This payee is hosted by another fiscal host: the expense must use a payout method of that host.',
    );
  }
};

/** Only trusted hosts can record a manual payment to a payee hosted by another fiscal host */
const checkCanRecordManualPaymentToPayee = async (
  req: express.Request,
  host: Collective,
  payee: Collective | null | undefined,
): Promise<void> => {
  if (
    (req.remoteUser?.isRoot() && checkScope(req, 'root')) ||
    host.data?.isFirstPartyHost ||
    host.data?.isTrustedHost ||
    PlatformConstants.FirstPartyHostCollectiveIds.includes(host.id)
  ) {
    return;
  }

  // Archived projects and events have no host until they're unarchived
  if (payee?.deactivatedAt && [CollectiveType.PROJECT, CollectiveType.EVENT].includes(payee.type)) {
    throw new Forbidden('This payee is archived: unarchive it before recording a payment.');
  }

  const payeeHost = payee ? await payee.getHostCollective({ loaders: req.loaders }) : null;
  if (payeeHost && payeeHost.id !== payee!.id && payeeHost.id !== host.id) {
    throw new Forbidden(
      'This payee is hosted by another fiscal host: pay it through Wise or PayPal, or contact support.',
    );
  }
};

/** If an expense could not be marked as paid after its transactions were created, it was already paid */
const checkHasNoRecordedPayment = async (expense: Expense): Promise<void> => {
  const existingPayment = await models.Transaction.findOne({
    where: { ExpenseId: expense.id, kind: TransactionKind.EXPENSE, isRefund: false, RefundTransactionId: null },
  });
  if (existingPayment) {
    throw new Forbidden('A payment is already recorded for this expense. Please contact support to fix its status.');
  }
};

export const scheduleExpenseForPayment = async (
  req: express.Request,
  expense: Expense,
  options: { feesPayer?: 'COLLECTIVE' | 'PAYEE'; transferDetails?: CreateTransfer['details'] } = {},
): Promise<Expense> => {
  if (expense.status === 'SCHEDULED_FOR_PAYMENT') {
    throw new BadRequest('Expense is already scheduled for payment');
  } else if (!(await canPayExpense(req, expense))) {
    throw new Forbidden("You're authenticated but you can't schedule this expense for payment");
  }

  // The Wise provider reloads `expense`, so keep the status the permission checks above were made against
  const statusBeforeScheduling = expense.status;
  return withExpenseLockedForProviderCall(expense, async () => {
    await checkHasNoRecordedPayment(expense);
    const host = await getPayingHost(req, expense);
    if (expense.currency !== expense.collective!.currency && !hasMultiCurrency(expense.collective!, host)) {
      throw new Forbidden('Multi-currency expenses are not enabled for this collective');
    }

    // Update the feesPayer right away because the rest of the process (i.e create transactions) depends on this
    if (options.feesPayer && options.feesPayer !== expense.feesPayer) {
      await expense.update({ feesPayer: options.feesPayer });
    }

    expense.PayoutMethod = await req.loaders.PayoutMethod.byId.load(expense.PayoutMethodId);
    await checkHasBalanceToPayExpense(host, expense, expense.PayoutMethod);
    const payee = expense.fromCollective || (await req.loaders.Collective.byId.load(expense.FromCollectiveId));
    await checkPayoutMethodForHostedPayee(req, host, payee, expense.PayoutMethod);
    // Scheduling a PayPal payout is what authorizes it: the hourly cron pays it without anyone else involved. A Wise
    // payout only moves money when the batch is paid, which counts it towards the rolling limit at that point.
    const countedTowards2FARollingLimit = await enforcePayout2FA(req, host, expense, {
      isAutomatedPayout: expense.PayoutMethod.type === PayoutMethodTypes.PAYPAL,
    });

    let result: Awaited<ReturnType<typeof updateExpenseStatusWithLock>>;
    try {
      // If Wise, add expense to a new batch group
      if (expense.PayoutMethod.type === PayoutMethodTypes.BANK_ACCOUNT) {
        await checkFeatureAccess(host, FEATURE.TRANSFERWISE, { loaders: req.loaders });
        await paymentProviders.transferwise.scheduleExpenseForPayment(expense, options.transferDetails, req.remoteUser);
      }
      // If PayPal, check if host is connected to PayPal
      else if (expense.PayoutMethod.type === PayoutMethodTypes.PAYPAL) {
        await checkFeatureAccess(host, FEATURE.PAYPAL_PAYOUTS, { loaders: req.loaders });
        await host!.getAccountForPaymentProvider(Service.PAYPAL);
      }

      result = await updateExpenseStatusWithLock(
        expense,
        {
          status: 'SCHEDULED_FOR_PAYMENT',
          lastEditedById: req.remoteUser!.id,
          onHold: false,
        },
        {
          expectedStatus: statusBeforeScheduling,
          ownsSoftLock: true,
          // Recorded in the same write as the status: the PayPal payout cron checks that this admin can still pay
          mergeData: { scheduledForPaymentByUserId: req.remoteUser!.id },
        },
      );
    } catch (error) {
      // Nothing was scheduled: the amount does not count towards the rolling limit
      await releaseExpensePayout2FALimit(req, countedTowards2FARollingLimit);
      throw error;
    }

    if (result.updated) {
      await expense.createActivity(activities.COLLECTIVE_EXPENSE_SCHEDULED_FOR_PAYMENT, req.remoteUser);
    } else {
      // The status changed in the meantime: this request did not schedule anything
      await releaseExpensePayout2FALimit(req, countedTowards2FARollingLimit);
    }
    return result.expense;
  });
};

export const unscheduleExpensePayment = async (req: express.Request, expense: Expense): Promise<Expense> => {
  if (!(await canUnschedulePayment(req, expense))) {
    throw new BadRequest("Expense is not scheduled for payment or you don't have authorization to unschedule it");
  }

  return withExpenseLockedForProviderCall(expense, async () => {
    // If Wise, add expense to a new batch group
    let expectedStatus = expense.status;
    const payoutMethod = await expense.getPayoutMethod();
    if (payoutMethod.type === PayoutMethodTypes.BANK_ACCOUNT) {
      const host = await loadHostForExpense(req, expense);
      await checkFeatureAccess(host, FEATURE.TRANSFERWISE, { loaders: req.loaders });
      await paymentProviders.transferwise.unscheduleExpenseForPayment(expense);
      // The Wise provider moves every expense of the canceled batch (including this one) back to APPROVED
      // through other instances: refresh ours, and expect the status the provider committed.
      await expense.reload();
      expectedStatus = ExpenseStatus.APPROVED;
    }

    const { expense: updatedExpense, updated } = await updateExpenseStatusWithLock(
      expense,
      { status: 'APPROVED', lastEditedById: req.remoteUser!.id },
      { expectedStatus, ownsSoftLock: true },
    );

    if (updated) {
      await expense.createActivity(activities.COLLECTIVE_EXPENSE_UNSCHEDULED_FOR_PAYMENT, req.remoteUser);
    }

    return updatedExpense;
  });
};

const checkReceiptItemsHaveFiles = (items: ExpenseItem[] | Record<string, unknown>[]) => {
  if (items.some(item => !item.url)) {
    throw new ValidationFailed('Some items are missing a file');
  }
};

/** Check expense's items values, throw if something's wrong */
const checkExpenseItems = (
  expenseType: ExpenseType,
  items: ExpenseItem[] | Record<string, unknown>[],
  taxes: ExpenseTaxDefinition[],
  { isDraft = false }: { isDraft?: boolean } = {},
) => {
  // Check the number of items
  if (!items || items.length === 0) {
    throw new ValidationFailed('Your expense needs to have at least one item');
  } else if (items.length > 300) {
    throw new ValidationFailed('Expenses cannot have more than 300 items');
  }

  // Check amounts and dates
  items.forEach((item, idx) => {
    const itemLabel = item.description ? `"${item.description}"` : `number ${idx}`;
    if (isNil(item.amount)) {
      throw new ValidationFailed(`Amount not set for item ${itemLabel}`);
    } else if (item.incurredAt === null) {
      // `undefined` is fine: it keeps the current date on update and defaults to now on create
      throw new ValidationFailed(`Date not set for item ${itemLabel}`);
    }
  });

  const sumItems = models.Expense.computeTotalAmountForExpense(items, taxes);
  if (!sumItems) {
    throw new ValidationFailed(`The sum of all items must be above 0`);
  }

  // If expense is a receipt (not an invoice) then files must be attached. A draft can miss them until it's submitted:
  // the invitee attaches them.
  if (expenseType === ExpenseType.RECEIPT) {
    if (!isDraft) {
      checkReceiptItemsHaveFiles(items);
    }
  } else if (expenseType === ExpenseType.INVOICE) {
    if (items.some(a => a.url)) {
      throw new ValidationFailed(
        'Invoice items cannot have a file attached. To attach documentation. please use `attachedFiles` on the expense instead.',
      );
    }
  }
};

export const checkExpenseType = async (
  newType: ExpenseType,
  fromAccount: Collective | null,
  account: Collective,
  parent: Collective | null,
  host: Collective | null,
  existingExpense: Expense | null = null,
  remoteUser: User | null = null,
  req: express.Request,
): Promise<void> => {
  // Prevent changing the type in certain cases
  if (existingExpense && newType && existingExpense.type !== newType) {
    if (existingExpense.type === ExpenseType.CHARGE) {
      throw new ValidationFailed('Cannot change the type for this expense');
    } else if (newType === ExpenseType.CHARGE) {
      throw new ValidationFailed('Cannot manually change the type of an expense to "Charge"');
    } else if (newType === ExpenseType.SETTLEMENT) {
      throw new ValidationFailed('Cannot manually change the type of an expense to "Settlement"');
    } else if (newType === ExpenseType.PLATFORM_BILLING) {
      throw new ValidationFailed('Cannot manually change the type of an expense to "Platform billing"');
    }
  }

  // Settlements are only allowed for platform admins
  if (!existingExpense && [ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING].includes(newType)) {
    if (!remoteUser?.isAdminOfPlatform()) {
      throw new ValidationFailed('Only platform admins can create platform expenses');
    } else if (fromAccount?.id !== PlatformConstants.PlatformCollectiveId) {
      throw new ValidationFailed('Platform expenses can only be created for the platform account');
    }
  }

  // Check flag in settings in the priority order of collective > parent > host
  const accounts = { account, parent, host };
  for (const level of ['account', 'parent', 'host'] as const) {
    const account = accounts[level];
    const value = account?.settings?.expenseTypes?.[newType];
    if (isBoolean(value)) {
      if (value) {
        return; // Flag is explicitly set to true, we're good
      } else {
        throw new ValidationFailed(`Expenses of type ${newType.toLowerCase()} are not allowed by the ${level}`);
      }
    }
  }

  // Only allow virtual card charges to be manually created by host admins
  if (!existingExpense && newType === ExpenseType.CHARGE && !remoteUser?.isAdmin(host?.id)) {
    throw new ValidationFailed('Only host admins can manually create virtual card charges');
  }

  // Fallback on default values
  if (newType === ExpenseType.GRANT) {
    await checkFeatureAccess(host, FEATURE.FUNDS_GRANTS_MANAGEMENT, { loaders: req.loaders });
    // TODO: enforce a check based on supportedExpenseTypes to resolve https://github.com/opencollective/opencollective/issues/5395
  }
};

/**
 * Payout method of the payee's host, for "Expense Across Hosts". Only once the host has approved the payee: a pending
 * host application sets `HostCollectiveId` but must not grant access to the host's payout methods.
 */
const isApprovedHostPayoutMethod = (fromCollective: Collective, payoutMethod: PayoutMethod): boolean =>
  fromCollective.hasActiveHost() &&
  payoutMethod.CollectiveId === fromCollective.HostCollectiveId &&
  [PayoutMethodTypes.BANK_ACCOUNT, PayoutMethodTypes.PAYPAL].includes(payoutMethod.type as PayoutMethodTypes);

export const getPayoutMethodFromExpenseData = async (
  expenseData: Pick<ExpenseData, 'payoutMethod'>,
  remoteUser: User,
  fromCollective: Collective,
  toCollective: Collective,
  dbTransaction?: SequelizeTransaction | null,
) => {
  if (expenseData.payoutMethod) {
    if (expenseData.payoutMethod.id) {
      const pm = await models.PayoutMethod.findByPk(expenseData.payoutMethod.id as number);
      if (!pm) {
        throw new Error('This payout method does not exist.');
      }
      if (isApprovedHostPayoutMethod(fromCollective, pm)) {
        return pm;
      }
      if (!remoteUser.isAdmin(pm.CollectiveId)) {
        throw new Error("You don't have the permission to use this payout method.");
      }
      if (pm.CollectiveId !== fromCollective.id) {
        throw new Error('This payout method cannot be used for this collective');
      }
      return pm;
    } else {
      // New payout method: created on the payee by default. For cross-host expenses, when the
      // submitter is an admin of the payee's host (but not of the payee itself, e.g. a host admin
      // completing an invited draft), create the payout method on the payee's host so they can
      // add their own payment method.
      const isCrossHostExpense = Boolean(
        toCollective?.HostCollectiveId && fromCollective.HostCollectiveId !== toCollective.HostCollectiveId,
      );
      let payoutMethodCollective: Collective | null = fromCollective;
      if (
        isCrossHostExpense &&
        fromCollective.HostCollectiveId &&
        fromCollective.HostCollectiveId !== fromCollective.id &&
        !remoteUser.isAdmin(fromCollective.id) &&
        remoteUser.isAdmin(fromCollective.HostCollectiveId)
      ) {
        payoutMethodCollective =
          fromCollective.host || (await models.Collective.findByPk(fromCollective.HostCollectiveId));
      }
      return models.PayoutMethod.getOrCreateFromUserData(
        expenseData.payoutMethod as Parameters<typeof PayoutMethod.getOrCreateFromUserData>[0],
        remoteUser,
        payoutMethodCollective!,
        dbTransaction,
      );
    }
  } else {
    return null;
  }
};

/** Creates attached files for the given expense */
const createAttachedFiles = async (
  expense: Expense,
  attachedFilesData: Record<string, unknown>[] | null | undefined,
  remoteUser: User,
  transaction: SequelizeTransaction,
) => {
  if (size(attachedFilesData) > 0) {
    return Promise.all(
      attachedFilesData!.map(attachedFile => {
        return models.ExpenseAttachedFile.createFromData(
          attachedFile as Parameters<typeof ExpenseAttachedFile.createFromData>[0],
          remoteUser,
          expense,
          transaction,
        );
      }),
    );
  } else {
    return [];
  }
};

export const hasMultiCurrency = (
  collective: Pick<Collective, 'currency'>,
  host: Pick<Collective, 'currency'> | null | undefined,
): boolean => {
  return collective.currency === host?.currency; // Only support multi-currency when collective/host have the same currency
};

type ExpenseData = {
  id?: number;
  payoutMethod?: Record<string, unknown>;
  payeeLocation?: Location;
  items?: { url?: string; amount?: number; amountV2?: AmountInputType; description?: string; incurredAt?: Date }[];
  attachedFiles?: (Record<string, unknown> & { url: string })[];
  invoiceFile?: { url: string };
  collective?: Collective;
  fromCollective?: Collective;
  tags?: string[];
  incurredAt?: Date;
  type?: ExpenseType;
  description?: string;
  privateMessage?: string;
  invoiceInfo?: string;
  longDescription?: string;
  amount?: number;
  currency?: SupportedCurrency;
  tax?: ExpenseTaxDefinition[];
  customData: Record<string, unknown>;
  accountingCategory?: AccountingCategory | null;
  balanceAccountingCategory?: AccountingCategory;
  transactionsImportRow?: TransactionsImportRow;
  reference?: string;
};

/**
 * The subset of the `editExpense` GraphQL arguments that the draft flows (`editExpenseDraft` /
 * `submitExpenseDraft`) rely on.
 */
type ExpenseDraftArgs = {
  draftKey?: string;
  expense: {
    payee?: {
      email: string;
      name?: string;
      legalName?: string;
      newsletterOptIn?: boolean;
      organization?: Record<string, unknown>;
      id?: string;
      legacyId?: number;
      slug?: string;
    };
  };
};

const EXPENSE_EDITABLE_FIELDS = [
  'currency',
  'description',
  'longDescription',
  'type',
  'tags',
  'privateMessage',
  'invoiceInfo',
  'payeeLocation',
  'reference',
] as const;

type ExpenseEditableFieldsUnion = (typeof EXPENSE_EDITABLE_FIELDS)[number];

const EXPENSE_PAID_CHARGE_EDITABLE_FIELDS = ['description', 'tags', 'privateMessage', 'invoiceInfo'];

const checkTaxes = (
  account: Collective,
  host: Collective | undefined,
  expenseType: string,
  taxes: ExpenseTaxDefinition[] | undefined,
): void => {
  if (!taxes?.length) {
    return;
  } else if (taxes.length > 1) {
    throw new ValidationFailed('Only one tax is allowed per expense');
  } else if (expenseType !== ExpenseType.INVOICE) {
    throw new ValidationFailed('Only invoices can have taxes');
  } else {
    return taxes.forEach(({ type, rate }) => {
      if (rate < 0 || rate > 1) {
        throw new ValidationFailed(`Tax rate for ${type} must be between 0% and 100%`);
      } else if (
        type === LibTaxes.TaxType.VAT &&
        !LibTaxes.accountHasVAT(
          account as Parameters<typeof LibTaxes.accountHasVAT>[0],
          host as Parameters<typeof LibTaxes.accountHasVAT>[1],
        )
      ) {
        throw new ValidationFailed(`This account does not have VAT enabled`);
      } else if (
        type === LibTaxes.TaxType.GST &&
        !LibTaxes.accountHasGST(host as Parameters<typeof LibTaxes.accountHasGST>[0])
      ) {
        throw new ValidationFailed(`This host does not have GST enabled`);
      }
    });
  }
};

/**
 * Throws if the accounting category is not allowed for this expense/host
 */
const checkCanUseAccountingCategory = (
  remoteUser: User | null,
  expenseType: ExpenseType,
  accountingCategory: AccountingCategory | undefined | null,
  host: Collective | undefined,
  account: Collective,
): void => {
  if (!host) {
    throw new ValidationFailed('Cannot use accounting categories without a host');
  } else if (!accountingCategory) {
    return;
  } else if (accountingCategory.CollectiveId !== host.id) {
    throw new ValidationFailed('This accounting category is not allowed for this host');
  } else if (accountingCategory.kind && accountingCategory.kind !== 'EXPENSE') {
    throw new ValidationFailed('This accounting category is not allowed for expenses');
  } else if (!accountingCategory.isCompatibleWithExpenseType(expenseType)) {
    throw new ValidationFailed(`This accounting category is not allowed for expense type: ${expenseType}`);
  } else if (accountingCategory.hostOnly && !remoteUser?.isAdmin(host.id)) {
    throw new ValidationFailed('This accounting category can only be used by the host admin');
  } else if (
    host.type === CollectiveType.COLLECTIVE && // Independent Collective
    accountingCategory.appliesTo === AccountingCategoryAppliesTo.HOSTED_COLLECTIVES
  ) {
    throw new ValidationFailed(`This accounting category is not applicable to this account`);
  } else if (
    (accountingCategory.appliesTo === AccountingCategoryAppliesTo.HOST &&
      ![account.id, account.ParentCollectiveId].includes(host.id)) ||
    (accountingCategory.appliesTo === AccountingCategoryAppliesTo.HOSTED_COLLECTIVES &&
      [account.id, account.ParentCollectiveId].includes(host.id))
  ) {
    throw new ValidationFailed(`This accounting category is not applicable to this account`);
  }
};

/** The FX rates of the items stored in a draft are relative to its currency */
export const DRAFT_CURRENCY_CHANGE_WITHOUT_ITEMS_MESSAGE =
  'The items must be provided when changing the currency of a draft';

const MIXED_PRIVACY_EXPENSE_MESSAGE = 'Expenses between a private account and a public account are not allowed.';

/**
 * Private and public accounts don't exchange expenses: a private account is only paid by private accounts, and a
 * public account by public ones. Individuals can be paid by any account, and the platform bills private accounts.
 */
export const assertPayeeHasSamePrivacyAsAccount = (
  fromCollective: Collective,
  collective: Collective,
  expenseType: ExpenseType | `${ExpenseType}`,
): void => {
  const isPlatformBilling =
    expenseType === ExpenseType.PLATFORM_BILLING && fromCollective.id === PlatformConstants.PlatformCollectiveId;
  if (fromCollective.type === CollectiveType.USER || isPlatformBilling) {
    return;
  } else if (Boolean(fromCollective.isPrivate) !== Boolean(collective.isPrivate)) {
    throw new ValidationFailed(MIXED_PRIVACY_EXPENSE_MESSAGE);
  }
};

const assertCanBeUsedAsPayoutProfile = (account: Collective): void => {
  if (!account.canBeUsedAsPayoutProfile()) {
    throw new ValidationFailed('This account cannot be used for payouts');
  }
};

/**
 * An existing account set as the payee of a draft must be usable for payouts, and visible to the user. The only other
 * accepted payee is a vendor of the account's fiscal host that the user is allowed to use on this account.
 *
 * @param collective - the account that pays the expense, with its `host` loaded
 */
export const assertCanUseAsDraftPayee = async (
  req: express.Request,
  payeeAccount: Collective,
  collective: Collective,
  expenseType: ExpenseType | `${ExpenseType}`,
): Promise<void> => {
  assertCanBeUsedAsPayoutProfile(payeeAccount);

  const host = collective.host;
  const isHostVendorUsableByUser =
    payeeAccount.isPrivate &&
    payeeAccount.type === CollectiveType.VENDOR &&
    Boolean(host) &&
    payeeAccount.ParentCollectiveId === host!.id &&
    (await canUserUseVendor({
      remoteUser: req.remoteUser!,
      vendor: payeeAccount,
      collective,
      host: host!,
      loaders: req.loaders,
    }));
  if (!isHostVendorUsableByUser) {
    await assertCanSeeAccount(req, payeeAccount);
  }

  assertPayeeHasSamePrivacyAsAccount(payeeAccount, collective, expenseType);
};

/** Private fiscal profiles cannot submit expenses where the payee's fiscal host differs from the collective's host. */
const assertPrivateOrganizationNoCrossHostExpense = (fromCollective: Collective, collective: Collective): void => {
  const collectiveHostId = collective.HostCollectiveId;
  const payeeHostId = fromCollective.HostCollectiveId;
  const hasPrivate = fromCollective.isPrivate || collective.isPrivate;
  if (hasPrivate && collectiveHostId && payeeHostId && collectiveHostId !== payeeHostId) {
    throw new ValidationFailed('Cross-host expenses are not allowed for private accounts.');
  }
};

const checkFromCollective = async (
  fromCollective: Collective,
  remoteUser: User,
  collective: Collective,
  { skipPermissionCheck = false } = {},
) => {
  assertCanBeUsedAsPayoutProfile(fromCollective);

  if (fromCollective.type === CollectiveType.VENDOR) {
    const host = await collective.getHostCollective();
    assert(
      fromCollective.ParentCollectiveId === collective.HostCollectiveId,
      new ValidationFailed('Vendor must belong to the same Fiscal Host as the Collective'),
    );

    if (!skipPermissionCheck) {
      const permitted = await canUserUseVendor({
        remoteUser,
        vendor: fromCollective,
        collective,
        host,
      });
      assert(permitted, new ValidationFailed('User cannot submit expenses on behalf of this vendor'));
    }
  } else if (!skipPermissionCheck && !remoteUser.isAdminOfCollective(fromCollective)) {
    throw new ValidationFailed('You must be an admin of the account to submit an expense in its name');
  }
};

export async function prepareAttachedFiles(req: express.Request, attachedFiles: ExpenseData['attachedFiles']) {
  if (!attachedFiles) {
    return null;
  } else if (!attachedFiles.length) {
    return [];
  }

  const mapItemUrlToUploadedFile: Record<string, string> = {};
  for (const item of attachedFiles) {
    if (!item.url) {
      continue;
    }

    if (!UploadedFile.isUploadedFileURL(item.url)) {
      mapItemUrlToUploadedFile[item.url] = item.url;
      continue;
    }

    if (!(await hasProtectedUrlPermission(req, item.url))) {
      throw new ValidationFailed('Invalid expense attached file url');
    }

    const uploadedFile = await UploadedFile.getFromURL(item.url);

    mapItemUrlToUploadedFile[item.url] = uploadedFile.getDataValue('url');
  }

  return attachedFiles.map(file => ({
    ...file,
    url: mapItemUrlToUploadedFile[file.url],
  }));
}

export async function prepareInvoiceFile(
  req: express.Request,
  invoiceFile: ExpenseData['invoiceFile'],
): Promise<UploadedFile | null> {
  if (!invoiceFile) {
    return null;
  }

  if (!UploadedFile.isUploadedFileURL(invoiceFile.url)) {
    throw new ValidationFailed('Invalid expense invoice file url');
  }

  if (!(await hasProtectedUrlPermission(req, invoiceFile.url))) {
    throw new ValidationFailed('Invalid expense invoice file url');
  }

  return await UploadedFile.getFromURL(invoiceFile.url);
}

type ExpenseItemInput = (ExpenseItem | (Record<string, unknown> & { url?: string })) & {
  amountV2?: AmountInputType & { exchangeRate?: GraphQLCurrencyExchangeRateInputType };
};

export const prepareExpenseItemInputs = async (
  req: express.Request,
  expenseCurrency: SupportedCurrency,
  itemsInput: ExpenseItemInput[] | null | undefined,
  { isEditing = false, expenseType }: { isEditing?: boolean; expenseType?: string } = {},
): Promise<Array<Partial<ExpenseItem>>> => {
  if (!itemsInput) {
    return null;
  } else if (!itemsInput.length) {
    return [];
  }

  // Get all FX rates for items
  const getDateKeyForItem = (item: ExpenseItemInput) => {
    const date = getDate(item['amountV2']!.exchangeRate?.date || (item.incurredAt as Date) || (item.createdAt as Date));
    if (!date || moment(date).isAfter(moment(), 'day')) {
      return 'latest';
    } else {
      return date;
    }
  };

  let fxRates: Awaited<ReturnType<typeof loadFxRatesMap>> | undefined;
  const itemsThatNeedFXRates = itemsInput.filter(item => item['amountV2']);
  if (itemsThatNeedFXRates.length) {
    fxRates = await loadFxRatesMap(
      itemsThatNeedFXRates.map(item => ({
        fromCurrency: item['amountV2']!.currency as SupportedCurrency,
        toCurrency: expenseCurrency as SupportedCurrency,
        date: getDateKeyForItem(item),
      })),
    );
  }

  const mapItemUrlToUploadedFile: Record<string, string> = {};
  for (const item of itemsInput) {
    if (!item.url) {
      continue;
    }

    if (!UploadedFile.isUploadedFileURL(item.url)) {
      mapItemUrlToUploadedFile[item.url] = item.url;
      continue;
    }

    if (!(await hasProtectedUrlPermission(req, item.url))) {
      throw new ValidationFailed('Invalid expense item url');
    }

    const uploadedFile = await UploadedFile.getFromURL(item.url);
    mapItemUrlToUploadedFile[item.url] = uploadedFile.getDataValue('url');
  }

  // Prepare items
  return itemsInput.map((itemInput, index) => {
    const fieldsToPick = [...ExpenseItem.editableFields, ...(isEditing ? ['id'] : [])];
    const values: Partial<ExpenseItem> = pick(itemInput, fieldsToPick);
    values.order = index;

    if (values.url) {
      values.url = mapItemUrlToUploadedFile[values.url];
    }

    if (itemInput['amount'] && itemInput['amountV2']) {
      throw new ValidationFailed('`amount` and `amountV2` are mutually exclusive. Please use `amountV2` only.');
    } else if (itemInput['amountV2']) {
      values.amount = getValueInCentsFromAmountInput(itemInput['amountV2']);
      values.currency = itemInput['amountV2'].currency as SupportedCurrency;
      if (values.currency !== expenseCurrency) {
        const exchangeRate = itemInput['amountV2'].exchangeRate as GraphQLCurrencyExchangeRateInputType;
        if (!exchangeRate) {
          throw new ValidationFailed(
            'An exchange rate is required when the currency of the item is different from the expense currency.',
          );
        }

        values.expenseCurrencyFxRate = exchangeRate.value;
        values.expenseCurrencyFxRateSource = exchangeRate.source;

        // Other FX rate sources (PayPal, Wise) cannot be set by expense submitters
        if (!['USER', 'OPENCOLLECTIVE'].includes(values.expenseCurrencyFxRateSource)) {
          throw new ValidationFailed('Invalid exchange rate source: Must be USER or OPENCOLLECTIVE.');
        } else if (exchangeRate.fromCurrency !== values.currency || exchangeRate.toCurrency !== expenseCurrency) {
          throw new ValidationFailed(
            `Invalid exchange rate: Expected ${values.currency} to ${expenseCurrency} but got ${exchangeRate.fromCurrency} to ${exchangeRate.toCurrency}.`,
          );
        }

        // Get FX rate from our own system (fixer or DB)
        const fxRatePath = [getDateKeyForItem(itemInput), values.currency, expenseCurrency];
        const internalFxRate = get(fxRates, fxRatePath);

        // Add some checks to make sure the FX rate is acceptable
        if (values.expenseCurrencyFxRateSource === 'OPENCOLLECTIVE') {
          if (!internalFxRate) {
            throw new ValidationFailed(
              `No exchange rate found for this currency pair (${
                values.currency
              } to ${expenseCurrency}) for ${getDateKeyForItem(itemInput)}.`,
            );
          } else if (Math.abs(values.expenseCurrencyFxRate - internalFxRate) / internalFxRate > 0.01) {
            throw new ValidationFailed(
              `Invalid exchange rate: Expected ~${internalFxRate} but got ${values.expenseCurrencyFxRate}.`,
            );
          }
        } else if (values.expenseCurrencyFxRateSource === 'USER' && internalFxRate) {
          // Make sure to update `FX_RATE_ERROR_THRESHOLD` in `components/expenses/lib/utils.ts` when changing the value below
          if (Math.abs(values.expenseCurrencyFxRate - internalFxRate) / internalFxRate > 0.1) {
            throw new ValidationFailed(
              `Invalid exchange rate: The value for ${values.currency} to ${expenseCurrency} (${values.expenseCurrencyFxRate}) is too different from the one in our records (${internalFxRate}).`,
            );
          }
        }
      } else {
        values.expenseCurrencyFxRate = 1;
        values.expenseCurrencyFxRateSource = null;
      }
    } else if (itemInput['amount']) {
      // For backwards compatibility, we force expense currency if not provided
      values.amount = itemInput['amount'] as number;
      values.currency = expenseCurrency;
      values.expenseCurrencyFxRate = 1;
      values.expenseCurrencyFxRateSource = null;
    }

    if (expenseType && values.description) {
      values.description = sanitizeExpenseItemDescription(values.description, expenseType);
    }

    return values;
  });
};

/**
 * Returns the value to store in `Expense.data.valuesByRole` for the given user.
 */
const getUserRole = (user: User, collective: Collective): keyof ExpenseDataValuesByRole => {
  return user.isAdmin(collective.HostCollectiveId)
    ? ExpenseRoles.hostAdmin
    : user.isAdminOfCollective(collective)
      ? ExpenseRoles.collectiveAdmin
      : ExpenseRoles.submitter;
};

const tryToPredictExpenseCategory = async (
  collective: Collective,
  host: Collective,
  expenseData: ExpenseData,
  req: express.Request,
): Promise<AccountingCategory | null | undefined> => {
  try {
    const isHostExpense = host && [collective.id, collective.ParentCollectiveId].includes(host.id);
    const includeHostOnly = host && Boolean(req.remoteUser?.isAdmin(host.id));

    const predictions = await fetchExpenseCategoryPredictions({
      hostSlug: host.slug,
      accountSlug: collective.slug,
      type: expenseData.type!,
      description: expenseData.description!,
      items: expenseData.items,
      isHostExpense,
      includeHostOnly,
    });

    for (const prediction of predictions) {
      if (prediction.confidence >= 0.1) {
        const predictedCategory = await models.AccountingCategory.findOne({
          where: { CollectiveId: collective.HostCollectiveId, code: prediction.code },
        });

        try {
          checkCanUseAccountingCategory(
            req.remoteUser!,
            expenseData.type!,
            predictedCategory,
            collective.host,
            collective,
          );
          return predictedCategory;
        } catch {
          continue;
        }
      }
    }
  } catch (e) {
    reportErrorToSentry(e as Error, {
      req,
      user: req.remoteUser,
      feature: FEATURE.USE_EXPENSES,
      extra: { expenseData },
    });
  }
};

/**
 * Checks that `account` can receive expenses:
 * - archived accounts (`isActive === false`) are rejected;
 * - only Collectives, Events, Funds and Projects (when active) or active Hosts (organizations) are
 *   allowed.
 * Shared by `createExpense`, `submitExpenseDraft` and `draftExpenseAndInviteUser` to keep the
 * guards in sync.
 */
export const checkCanReceiveExpense = (account: Collective): void => {
  if (account.deactivatedAt) {
    throw new ValidationFailed('Expenses cannot be submitted to archived accounts.');
  } else if (!account.isActive) {
    throw new ValidationFailed('Expenses can only be submitted to active entities.');
  }
  const isAllowedType = [
    CollectiveType.COLLECTIVE,
    CollectiveType.EVENT,
    CollectiveType.FUND,
    CollectiveType.PROJECT,
  ].includes(account.type);
  const isActiveHost = account.type === CollectiveType.ORGANIZATION && account.isActive;
  if (!isAllowedType && !isActiveHost) {
    throw new ValidationFailed(
      'Expenses can only be submitted to Collectives, Events, Funds, Projects and active Hosts.',
    );
  }
};

/**
 * Enforces the `disablePublicExpenseSubmission` collective setting for expense creation.
 * When public submission is disabled, only members of the collective, collective/host admins
 * and root users may create expenses (including drafts).
 * Shared by `createExpense` and `draftExpenseAndInviteUser` to keep the guards in sync.
 */
export const checkCanCreateExpenseForCollective = (collective: Collective, req: express.Request): void => {
  const { remoteUser } = req;
  // If the collective has public expense submission disabled, only members can create expenses
  const isMember = Boolean(remoteUser!.rolesByCollectiveId![String(collective.id)]);
  if (
    collective.settings?.['disablePublicExpenseSubmission'] &&
    !isMember &&
    !remoteUser!.isAdminOfCollectiveOrHost(collective)
  ) {
    checkRemoteUserCanRoot(req, { rootOnlyMessage: 'You must be a member of the collective to create new expense' });
  }
};

export async function createExpense(req: express.Request, expenseData: ExpenseData): Promise<Expense> {
  const { remoteUser } = req;

  // Check permissions
  if (!remoteUser) {
    throw new Unauthorized('You need to be logged in to create an expense');
  } else if (!canUseFeature(remoteUser, FEATURE.USE_EXPENSES)) {
    throw new FeatureNotAllowedForUser();
  }

  const collective = await models.Collective.findByPk(expenseData.collective!.id, {
    include: [
      { association: 'host', required: false },
      { association: 'parent', required: false },
    ],
  });
  if (!collective) {
    throw new ValidationFailed('Collective not found');
  }

  // Load the payee profile
  const fromCollective = expenseData.fromCollective || (await remoteUser.getCollective());
  if (!fromCollective) {
    throw new ValidationFailed('Payee not found');
  }

  checkCanCreateExpenseForCollective(collective, req);

  // Validate description length
  if (expenseData.description && expenseData.description.length > 255) {
    throw new ValidationFailed(
      'Expense description is too long (max 255 characters). Use the "Long description" field for additional details.',
    );
  }

  // Let submitter customize the currency
  let expenseCurrency = collective.currency;
  if (expenseData.currency && expenseData.currency !== expenseCurrency) {
    if (!hasMultiCurrency(collective, collective.host)) {
      throw new FeatureNotSupportedForCollective('Multi-currency expenses are not enabled for this account');
    } else {
      expenseCurrency = expenseData.currency;
    }
  }

  const itemsData: Partial<ExpenseItem>[] = await prepareExpenseItemInputs(req, expenseCurrency, expenseData.items);
  const taxes = expenseData.tax || [];

  checkTaxes(collective, collective.host, expenseData.type!, taxes);
  checkExpenseItems(expenseData.type!, itemsData, taxes);
  await checkExpenseType(
    expenseData.type!,
    fromCollective,
    collective,
    collective.parent,
    collective.host,
    null,
    remoteUser,
    req,
  );

  let accountingCategorySource: 'submitter' | 'prediction' = 'submitter';
  if (expenseData.accountingCategory) {
    checkCanUseAccountingCategory(
      remoteUser,
      expenseData.type!,
      expenseData.accountingCategory,
      collective.host,
      collective,
    );
  } else if (collective.host?.settings?.autoAssignExpenseCategoryPredictions) {
    expenseData.accountingCategory = await tryToPredictExpenseCategory(collective, collective.host, expenseData, req);
    accountingCategorySource = 'prediction';
  }

  if (size(expenseData.attachedFiles) > 15) {
    throw new ValidationFailed('The number of files that you can attach to an expense is limited to 15');
  }

  checkCanReceiveExpense(collective);

  // Check payee
  await checkFromCollective(fromCollective, remoteUser, collective);
  assertPrivateOrganizationNoCrossHostExpense(fromCollective, collective);
  assertPayeeHasSamePrivacyAsAccount(fromCollective, collective, expenseData.type!);
  await assertNotBlockedByHostForRequester(
    collective.HostCollectiveId,
    { user: remoteUser, accounts: [fromCollective] },
    req,
  );

  // Update payee's location
  const existingLocation = await fromCollective.getLocation();
  if (!(expenseData.payeeLocation?.address || expenseData.payeeLocation?.structured) && existingLocation) {
    expenseData.payeeLocation = pick(existingLocation, ['address', 'country', 'structured']);
  } else if (
    (expenseData.payeeLocation?.address || expenseData.payeeLocation?.structured) &&
    (!existingLocation?.address || !existingLocation?.structured)
  ) {
    // Some submitters can use a vendor without being an admin of it
    if (remoteUser.isAdminOfCollective(fromCollective)) {
      await fromCollective.setLocation(expenseData.payeeLocation);
    }

    // Create formatted address if it does not exist
    const address =
      expenseData.payeeLocation?.address || (await formatAddress(expenseData.payeeLocation, { lineDivider: '\n' }));

    expenseData.payeeLocation = {
      address,
      ...expenseData.payeeLocation,
    };
  }

  // Get or create payout method
  const payoutMethod =
    fromCollective.type === CollectiveType.VENDOR
      ? await fromCollective.getPayoutMethods({ where: { isSaved: true } }).then(payoutMethods => first(payoutMethods))
      : await getPayoutMethodFromExpenseData(expenseData, remoteUser, fromCollective, collective, null);

  if (payoutMethod) {
    await checkPayoutMethodForHostedPayee(req, collective.host, fromCollective, payoutMethod);
  }

  if (
    payoutMethod?.type === PayoutMethodTypes.STRIPE &&
    ![ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING].includes(expenseData.type!)
  ) {
    throw new ValidationFailed('Stripe payout method can only be used with settlement expenses.');
  }

  // Create and validate TransferWise recipient
  let recipient;
  if (payoutMethod?.type === PayoutMethodTypes.BANK_ACCOUNT) {
    const payoutMethodData = <BankAccountPayoutMethodData>payoutMethod.data;
    const accountHolderName = payoutMethodData?.accountHolderName;
    const legalName = <string>expenseData.fromCollective!.legalName;
    if (accountHolderName && legalName && !isAccountHolderNameAndLegalNameMatch(accountHolderName, legalName)) {
      logger.warn('The legal name should match the bank account holder name');
    }

    const connectedAccount =
      collective.host &&
      (await collective.host.getAccountForPaymentProvider(Service.TRANSFERWISE, { throwIfMissing: false }));
    if (connectedAccount) {
      paymentProviders.transferwise.validatePayoutMethod(connectedAccount, payoutMethod);
      recipient = await paymentProviders.transferwise.createRecipient(connectedAccount, payoutMethod);
    }
  }

  let balanceAccountingCategoryId: number | null = null;
  if (expenseData.balanceAccountingCategory) {
    if (!collective.host || !remoteUser.isAdminOfCollective(collective.host)) {
      throw new Forbidden('Only host admins can set the balance accounting category');
    }
    checkIsValidBalanceAccountingCategory(expenseData.balanceAccountingCategory, collective.host);
    balanceAccountingCategoryId = expenseData.balanceAccountingCategory.id;
  }

  // Check Transactions import
  if (expenseData.transactionsImportRow) {
    if (!collective.host) {
      throw new ValidationFailed('The collective must have a host to import expenses');
    } else if (!remoteUser.isAdminOfCollective(collective.host)) {
      throw new Forbidden('You need to be an admin of the collective to import expenses');
    } else if (isBlockedForUnpaidPlatformBilling(collective.host)) {
      throw new Forbidden('Host cannot pay expenses');
    } else if (expenseData.transactionsImportRow.isProcessed()) {
      throw new ValidationFailed('This transaction has already been processed');
    } else if (expenseCurrency !== collective.host.currency) {
      // The expense is marked as paid with `expense.amount` booked as a host-currency amount
      throw new ValidationFailed('Expenses created from a transactions import must be in the host currency');
    }

    const transactionsImport = await expenseData.transactionsImportRow.getImport();
    if (!transactionsImport) {
      throw new NotFound('TransactionsImport not found');
    } else if (transactionsImport.CollectiveId !== collective.host.id) {
      throw new ValidationFailed('This import does not belong to the host');
    }

    // The expense is marked as paid right away
    await checkPayoutMethodForHostedPayee(req, collective.host, fromCollective, payoutMethod);
    await checkCanRecordManualPaymentToPayee(req, collective.host, fromCollective);

    if (!balanceAccountingCategoryId) {
      balanceAccountingCategoryId = getBalanceAccountingCategoryIdForImportRow(
        expenseData.transactionsImportRow,
        transactionsImport,
      );
    }
  }

  // Expense data
  const data: Expense['data'] = { recipient, taxes };

  // Set flag for manually created virtual card charges
  if (expenseData.type === ExpenseType.CHARGE) {
    data['isManualVirtualCardCharge'] = true;
  }
  if (expenseData.customData) {
    validateExpenseCustomData(expenseData.customData);
    data['customData'] = expenseData.customData;
  }
  if (expenseData.accountingCategory) {
    const key = accountingCategorySource === 'submitter' ? getUserRole(remoteUser, collective) : 'prediction';
    data['valuesByRole'] = {
      [key]: { accountingCategory: expenseData.accountingCategory.publicInfo },
    };
  }

  const expense = await sequelize.transaction(async t => {
    let invoiceFileId: number | undefined;
    if (expenseData.type === ExpenseType.INVOICE && expenseData.invoiceFile) {
      const invoiceFile = await prepareInvoiceFile(req, expenseData.invoiceFile);
      invoiceFileId = invoiceFile!.id;
    }

    // Create expense
    const createdExpense = await models.Expense.create(
      {
        ...(<Pick<ExpenseData, ExpenseEditableFieldsUnion>>pick(expenseData, EXPENSE_EDITABLE_FIELDS)),
        currency: expenseCurrency,
        tags: expenseData.tags,
        status: ExpenseStatus.PENDING,
        CollectiveId: collective.id,
        FromCollectiveId: fromCollective.id,
        lastEditedById: remoteUser.id,
        UserId: remoteUser.id,
        incurredAt: expenseData.incurredAt || min(itemsData.map(item => item.incurredAt)) || new Date(),
        PayoutMethodId: payoutMethod && payoutMethod.id,
        legacyPayoutMethod: models.Expense.getLegacyPayoutMethodTypeFromPayoutMethod(payoutMethod),
        amount: models.Expense.computeTotalAmountForExpense(itemsData, taxes),
        AccountingCategoryId: expenseData.accountingCategory?.id,
        BalanceAccountingCategoryId: balanceAccountingCategoryId,
        InvoiceFileId: invoiceFileId,
        data,
      },
      { transaction: t },
    );

    // Create items
    createdExpense.items = await Promise.all(
      itemsData!.map(itemData => {
        return models.ExpenseItem.createFromData(itemData, remoteUser, createdExpense, t);
      }),
    );

    // Create attached files
    const attachedFiles = await prepareAttachedFiles(req, expenseData.attachedFiles);
    createdExpense.attachedFiles = await createAttachedFiles(createdExpense, attachedFiles, remoteUser, t);

    // Link to transactions import
    if (expenseData.transactionsImportRow) {
      await expenseData.transactionsImportRow.update(
        { ExpenseId: createdExpense.id, status: 'LINKED' },
        { transaction: t },
      );
    }

    return createdExpense;
  });

  expense.user = remoteUser;
  expense.collective = collective;
  await expense.createActivity(activities.COLLECTIVE_EXPENSE_CREATED, remoteUser);

  if (expenseData.transactionsImportRow) {
    await createTransactionsForManuallyPaidExpense(collective.host!, expense, 0, expense.amount, null);
    await expense.markAsPaid({
      user: remoteUser,
      isManualPayout: true,
      paidAt: expenseData.transactionsImportRow.date,
    });
  }

  try {
    await expense.updateTaxFormStatus(collective.host, fromCollective, remoteUser, { UserTokenId: req.userToken?.id });
  } catch (e) {
    // We don't want to block the expense creation if the tax form fails
    reportErrorToSentry(e as Error, { req, user: remoteUser, feature: FEATURE.USE_EXPENSES, extra: { expense } });
  }

  return expense;
}

const isPaidCharge = (expense: Expense): boolean =>
  expense.type === ExpenseType.CHARGE && ['PAID', 'PROCESSING'].includes(expense.status);

/** Returns true if the expense should by put back to PENDING after this update */
export const changesRequireStatusUpdate = (
  expense: Expense,
  newExpenseData: ExpenseData,
  hasItemsChanges: boolean,
  hasPayoutChanges = false,
): boolean => {
  const updatedValues = { ...expense.dataValues, ...newExpenseData };
  const hasAmountChanges = typeof updatedValues.amount !== 'undefined' && updatedValues.amount !== expense.amount;
  const hasCurrencyChanges = Boolean(newExpenseData.currency && newExpenseData.currency !== expense.currency);
  if (isPaidCharge(expense)) {
    // Receipts are attached to card charges after the money moved, so those edits never need a new review
    return false;
  }
  // On platform settlements and bills, the payee is the platform and the payout method only says how the payer pays
  // it (Stripe, bank transfer...): switching it is not a change the payer has to approve again
  const isPlatformExpense = [ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING].includes(expense.type);
  const hasPayoutChangesToReview = hasPayoutChanges && !isPlatformExpense;
  const { fromCollective, type } = newExpenseData;
  const hasPayeeChanges = Boolean(fromCollective && fromCollective.id !== expense.FromCollectiveId);
  const hasTypeChanges = Boolean(type && type !== expense.type);
  return (
    hasItemsChanges ||
    hasAmountChanges ||
    hasPayoutChangesToReview ||
    hasCurrencyChanges ||
    hasPayeeChanges ||
    hasTypeChanges
  );
};

/** Returns infos about the changes made to items */
export const getItemsChanges = async (
  existingItems: ExpenseItem[],
  items: ExpenseData['items'],
): Promise<[boolean, ExpenseItemsDiff]> => {
  if (items) {
    const itemsDiff = models.ExpenseItem.diffDBEntries(existingItems, items);
    const hasItemChanges = flatten(<unknown[]>itemsDiff).length > 0;
    return [hasItemChanges, itemsDiff];
  } else {
    return [false, [[], [], []]];
  }
};

/**
 * Validate the account holder name against the legal name. Partial matches are accepted
 * (e.g. a missing middle name), see `areNamesMatching` for the exact rules.
 */
export const isAccountHolderNameAndLegalNameMatch = (accountHolderName: string, legalName: string): boolean => {
  return areNamesMatching(accountHolderName, legalName);
};

/**
 * Clients that only change part of a draft (e.g. the inline payout method dialog) don't resend the invoice
 * and attached files the inviter provided. Fall back to the draft's files so that submitting doesn't drop
 * them: only an explicit `invoiceFile: null` or `attachedFiles: []` removes them. Files are passed as protected
 * URLs scoped to the draft, so they go through the same permission checks as the ones sent by the form.
 */
const SHARED_DRAFT_INVOICE_FILE_ERROR =
  'The invoice file provided with this invitation is already used by another expense. Please upload the invoice again.';

async function withDraftFilesFallback(
  draft: Expense,
  expenseData: ExpenseData,
): Promise<{ expenseData: ExpenseData; recoveredInvoiceFile: boolean }> {
  const getDraftFileUrl = (uploadedFile: UploadedFile) =>
    UploadedFile.getProtectedURLFromOpenCollectiveS3Bucket(uploadedFile, {
      expenseId: draft.id,
      draftKey: draft.data?.draftKey as string,
    });

  const toDraftFileInput = async <T extends { url: string }>(file: T): Promise<T | null> => {
    if (!file?.url || !UploadedFile.isUploadedFileURL(file.url)) {
      return file?.url ? file : null;
    }

    const uploadedFile = await UploadedFile.getFromURL(file.url);
    return uploadedFile ? { ...file, url: getDraftFileUrl(uploadedFile) } : null;
  };

  const draftInvoiceFile = draft.data?.invoiceFile as { url: string } | null | undefined;
  const draftAttachedFiles = draft.data?.attachedFiles as ExpenseData['attachedFiles'] | null | undefined;
  const result = { ...expenseData };
  let recoveredInvoiceFile = false;
  if (
    isUndefined(expenseData.invoiceFile) &&
    draftInvoiceFile?.url &&
    UploadedFile.isUploadedFileURL(draftInvoiceFile.url)
  ) {
    const uploadedFile = await UploadedFile.getFromURL(draftInvoiceFile.url);
    if (uploadedFile) {
      // Replacing or deleting the invoice of an expense destroys its file: never link one file to two expenses
      // (e.g. when the inviter attached the same uploaded file to several invites)
      if (await models.Expense.count({ where: { InvoiceFileId: uploadedFile.id } })) {
        throw new ValidationFailed(SHARED_DRAFT_INVOICE_FILE_ERROR);
      }

      result.invoiceFile = { url: getDraftFileUrl(uploadedFile) };
      recoveredInvoiceFile = true;
    }
  }
  if (isNil(expenseData.attachedFiles) && size(draftAttachedFiles) > 0) {
    result.attachedFiles = compact(await Promise.all(draftAttachedFiles!.map(toDraftFileInput)));
  }

  return { expenseData: result, recoveredInvoiceFile };
}

export async function submitExpenseDraft(
  req: express.Request,
  expenseData: ExpenseData,
  {
    args,
    requestedPayee,
    originalPayee,
  }: {
    args?: ExpenseDraftArgs;
    originalPayee?: Collective;
    requestedPayee?: Collective;
  } = {},
) {
  // It is a submit on behalf being completed
  let existingExpense = await models.Expense.findByPk(expenseData.id, {
    include: [
      {
        model: models.Collective,
        as: 'collective',
        include: [
          { association: 'host', required: false },
          { association: 'parent', required: false },
        ],
      },
      { model: models.Collective, as: 'fromCollective' },
    ],
  });

  if (!existingExpense) {
    throw new NotFound('Expense not found.');
  }
  if (existingExpense.status !== ExpenseStatus.DRAFT) {
    throw new Forbidden('Expense can not be edited.');
  }

  const userIsOriginalPayee = originalPayee
    ? req.remoteUser?.isAdminOfCollective(originalPayee)
    : await isDraftPayee(req, existingExpense);
  const userIsAuthor = Boolean(req.remoteUser) && req.remoteUser!.id === existingExpense.UserId;
  if (existingExpense.data?.draftKey !== args!.draftKey && !userIsOriginalPayee && !userIsAuthor) {
    throw new Unauthorized('You need to submit the right draft key to edit this expense');
  } else if (existingExpense.data?.draftKey && existingExpense.data.draftKey === args!.draftKey) {
    allowContextPermission(req, PERMISSION_TYPE.SEE_EXPENSE_DRAFT_PRIVATE_DETAILS, existingExpense.id);
  }

  // Without a payee there is no one to submit the expense for: the payee of the draft is only a suggestion
  if (!requestedPayee && !args?.expense?.payee) {
    throw new ValidationFailed('A payee is required to submit this draft expense');
  }

  // Items are handled in `editExpense`, which falls back to the ones stored in the draft. Their FX rates are relative
  // to the current currency of the draft.
  if (!expenseData.items && expenseData.currency && expenseData.currency !== existingExpense.currency) {
    throw new ValidationFailed(DRAFT_CURRENCY_CHANGE_WITHOUT_ITEMS_MESSAGE);
  }

  // Use the location entered when the draft was created if the submitter doesn't send one and the payee doesn't have
  // its own (`editExpense` prefers a submitted location over the one saved on the payee)
  if (expenseData.payeeLocation === undefined && existingExpense.data?.payeeLocation) {
    const payeeLocation = requestedPayee ? await requestedPayee.getLocation() : null;
    if (!payeeLocation?.address && !payeeLocation?.structured && !payeeLocation?.country) {
      expenseData = {
        ...expenseData,
        payeeLocation: existingExpense.data.payeeLocation as ExpenseData['payeeLocation'],
      };
    }
  }

  await checkLockedFields(existingExpense, { ...expenseData, payee: requestedPayee || args!.expense.payee });

  const collective = await models.Collective.findByPk(existingExpense.CollectiveId, {
    include: [
      { association: 'host', required: false },
      { association: 'parent', required: false },
    ],
  });
  checkCanReceiveExpense(collective!);
  const fromCollective = expenseData.fromCollective || requestedPayee || existingExpense.fromCollective;
  if (fromCollective) {
    assertPayeeHasSamePrivacyAsAccount(fromCollective, collective!, expenseData.type || existingExpense.type);
  }

  await checkExpenseType(
    expenseData.type || existingExpense.type,
    fromCollective!,
    collective!,
    collective!.parent,
    collective!.host,
    existingExpense,
    req.remoteUser,
    req,
  );

  // Only the payee given: without one, the draft's own payee is a placeholder that `editExpense` replaces and checks
  const givenPayee = expenseData.fromCollective || requestedPayee;
  if (givenPayee) {
    assertCanBeUsedAsPayoutProfile(givenPayee);
  }
  await assertNotBlockedByHostForRequester(
    collective.HostCollectiveId,
    { user: req.remoteUser, accounts: [givenPayee] },
    req,
  );

  const options: {
    overrideRemoteUser: User | undefined;
    skipPermissionCheck: boolean;
    skipActivity: boolean;
    isSubmittingDraft: true;
  } = {
    overrideRemoteUser: undefined,
    skipPermissionCheck: true,
    skipActivity: true,
    isSubmittingDraft: true,
  };

  const getSubmittedStatus = (draft: Expense) => {
    if (
      options.overrideRemoteUser &&
      draft.data?.draftKey === args!.draftKey &&
      draft.data?.payee?.email === options.overrideRemoteUser.email
    ) {
      return ExpenseStatus.PENDING;
    } else if (options.overrideRemoteUser?.id) {
      return ExpenseStatus.UNVERIFIED;
    } else {
      // Submitted by a signed-in admin of the requested payee
      return ExpenseStatus.PENDING;
    }
  };

  /**
   * The checks above ran on a read made without a lock: lock the expense and check that it's still the same
   * draft, so that concurrent submissions of the same draft fail here instead of overwriting the first one, and
   * so that we never submit a revision of the draft (e.g. a new draft key or files) that was not authorized above.
   */
  const authorizedDraftUpdatedAt = existingExpense.updatedAt?.getTime();
  const lockDraft = async (transaction: SequelizeTransaction): Promise<Expense> => {
    const draft = await models.Expense.findByPk(existingExpense!.id, { lock: true, transaction });
    if (!draft || draft.status !== ExpenseStatus.DRAFT) {
      throw new Forbidden('Expense can not be edited.');
    } else if (draft.updatedAt?.getTime() !== authorizedDraftUpdatedAt) {
      throw new Forbidden(
        'This draft was modified while you were submitting it. Please reload the page and try again.',
      );
    }
    return draft;
  };

  const updateSubmittedExpense = async (
    draft: Expense,
    transaction: SequelizeTransaction,
    queueSideEffect: QueueSideEffect,
  ) => {
    const status = getSubmittedStatus(draft);
    const fallback = await withDraftFilesFallback(draft, expenseData);
    const updatedExpense = await editExpense(req, fallback.expenseData, {
      ...options,
      requireExclusiveInvoiceFile: fallback.recoveredInvoiceFile,
      transaction,
      queueSideEffect,
    });
    return updatedExpense.update(
      {
        status,
        lastEditedById: options.overrideRemoteUser?.id || req.remoteUser?.id,
        UserId: options.overrideRemoteUser?.id || req.remoteUser?.id,
      },
      { transaction },
    );
  };

  if (requestedPayee) {
    if (!req.remoteUser) {
      // Logged-out visitors can't see private accounts, so don't leak their name
      const payeeName = requestedPayee.isPrivate ? 'the payee account' : requestedPayee.name;
      const signInAs = requestedPayee.type === CollectiveType.USER ? payeeName : `an admin of ${payeeName}`;
      throw new Unauthorized(`Please sign in as ${signInAs} to submit this expense`);
    } else if (!req.remoteUser.isAdminOfCollectiveOrHost(requestedPayee)) {
      // Also allow admins of the payee's fiscal host (e.g. a host admin completing a cross-host
      // draft invite on behalf of one of their hosted collectives)
      throw new Forbidden(
        'User needs to be an admin of the payee (or its fiscal host) to submit an expense on their behalf',
      );
    }

    existingExpense = await transactionWithSideEffects(async (transaction, queueSideEffect) => {
      const draft = await lockDraft(transaction);
      return updateSubmittedExpense(draft, transaction, queueSideEffect);
    });
  } else {
    const { organization: organizationData, ...payee } = args!.expense.payee!;
    if (organizationData && collective!.isPrivate) {
      // Organizations are created with a public profile
      throw new ValidationFailed(MIXED_PRIVACY_EXPENSE_MESSAGE);
    }

    // The payee account is created in the same transaction as the expense update: if the expense can't be
    // submitted, no account is left behind (which would make every retry fail with "email already exists").
    let invitee: User;
    existingExpense = await transactionWithSideEffects(async (transaction, queueSideEffect) => {
      const draft = await lockDraft(transaction);
      const { user, organization } = await createUser(
        {
          ...pick(payee, ['email', 'name', 'legalName', 'newsletterOptIn']),
          location: expenseData.payeeLocation,
        },
        {
          organizationData,
          throwIfExists: true,
          sendSignInLink: false, // Sent below, once the transaction is committed
          creationRequest: {
            ip: req.ip,
            userAgent: req.get('user-agent'),
          },
          transaction,
        },
      );

      invitee = user;
      expenseData.fromCollective = organization || user.collective;
      // The account is new: use the payout method for this expense only, without saving it for the next ones
      if (expenseData.payoutMethod) {
        expenseData.payoutMethod = { ...expenseData.payoutMethod, isSaved: false };
      }
      options.overrideRemoteUser = user;
      options.skipPermissionCheck = true;
      return updateSubmittedExpense(draft, transaction, queueSideEffect);
    });

    // The expense is submitted at this point, so a failure to send the email must not fail the request.
    // The payee can still request a new sign-in link from the sign-in page.
    try {
      await sendLoginEmail(invitee!, {
        redirect: `/${collective!.slug}/expenses/${expenseData.id}`,
      });
    } catch (e) {
      reportErrorToSentry(e as Error, {
        req,
        user: invitee!,
        feature: FEATURE.USE_EXPENSES,
        extra: { expenseId: expenseData.id },
      });
    }
  }

  await existingExpense.createActivity(
    activities.COLLECTIVE_EXPENSE_CREATED,
    options.overrideRemoteUser ?? req.remoteUser,
  );

  return existingExpense;
}

export const DRAFT_EXPENSE_FIELDS = [
  'description',
  'longDescription',
  'tags',
  'type',
  'privateMessage',
  'invoiceInfo',
  'reference',
] as const;

/**
 * Returns true if the value has changed.
 *
 * /!\ We have no 1-to-1 field mapping between `Expense` and `ExpenseData`, but since we used to only
 * check `isNil` this won't introduce any regression. Ideally, this helper should do a mapping between the two.
 */
const isValueChanging = (
  expense: Expense,
  expenseData: Partial<ExpenseData>,
  key: keyof ExpenseData & keyof Expense,
): boolean => {
  const value = expenseData[key];
  if (key === 'accountingCategory') {
    return (
      !isUndefined(value) && ((value as ExpenseData['accountingCategory'])?.id ?? null) !== expense.AccountingCategoryId
    );
  } else if (key === 'invoiceFile') {
    return !isUndefined(value) && !isEqual(value, expense[key]);
  } else {
    return !isNil(value) && !isEqual(value, expense[key]);
  }
};

/** Returns the payee of a draft when it's an existing account */
const getDraftPayeeAccount = async (expense: Expense): Promise<Collective | null> => {
  const payeeReference = pick(expense.data?.payee, ['id', 'legacyId', 'slug']);
  return isEmpty(payeeReference) ? null : (await fetchAccountWithReference(payeeReference)) || null;
};

const isDifferentInvitedPayee = (
  expense: Expense,
  currentPayeeAccount: Collective | null,
  payee: ExpenseDraftArgs['expense']['payee'],
  requestedPayeeAccount: Collective | null,
): boolean => {
  if (currentPayeeAccount) {
    return requestedPayeeAccount?.id !== currentPayeeAccount.id;
  } else if (expense.data?.payee?.email) {
    return !matches(expense.data.payee)(payee);
  }
  return false;
};

const checkLockedFields = async (
  existing: Expense,
  updated: ExpenseData & {
    payee?: Collective | { legacyId?: number; id?: string } | { email: string; name: string };
  },
  { transaction }: { transaction?: SequelizeTransaction } = {},
): Promise<void> => {
  const lockedFields = existing?.data?.lockedFields;
  if (!lockedFields) {
    return;
  }

  if (lockedFields.includes(ExpenseLockableFields.DESCRIPTION) && isValueChanging(existing, updated, 'description')) {
    throw new Forbidden('Description cannot be edited');
  }

  if (lockedFields.includes(ExpenseLockableFields.TYPE) && isValueChanging(existing, updated, 'type')) {
    throw new Forbidden('Type cannot be edited');
  }

  if (lockedFields.includes(ExpenseLockableFields.PAYEE) && updated.payee) {
    const updatedPayeeId =
      'legacyId' in updated.payee
        ? updated.payee.legacyId
        : typeof (updated.payee as { id?: unknown })['id'] === 'number'
          ? (updated.payee as { id: number })['id']
          : await fetchAccountWithReference(updated.payee as { id: string }, { throwIfMissing: true })
              .then(collective => collective?.id)
              .catch(() => null);

    const expectedPayee = existing.data.payee;
    if ('id' in expectedPayee!) {
      assert(updatedPayeeId && expectedPayee.id === updatedPayeeId, new Forbidden('Payee cannot be edited'));
    } else if ('email' in expectedPayee!) {
      if ('email' in updated.payee) {
        assert(expectedPayee.email === updated.payee.email, new Forbidden('Payee cannot be edited'));
      } else {
        const updatedId = updatedPayeeId;
        const user = await models.User.findOne({ where: { CollectiveId: updatedId }, transaction });
        assert(user && expectedPayee.email === user.email, new Forbidden('Payee cannot be edited'));
      }
    } else {
      // Older invitations only have the slug of the payee
      const payee = await models.Collective.findBySlug(expectedPayee!.slug!, { transaction }, false);
      assert(payee && payee.id === updatedPayeeId, new Forbidden('Payee cannot be edited'));
    }
  }

  if (lockedFields.includes(ExpenseLockableFields.AMOUNT)) {
    assert(!isValueChanging(existing, updated, 'amount'), new Forbidden('Amount cannot be edited'));
    assert(!isValueChanging(existing, updated, 'currency'), new Forbidden('Currency cannot be edited'));
  }
};

export async function sendDraftExpenseInvite(
  req: express.Request,
  expense: Expense,
  collective: Collective,
  draftKey: string,
): Promise<void> {
  const inviteUrl = getExpenseUrl(expense, collective, { key: draftKey });
  expense
    .createActivity(activities.COLLECTIVE_EXPENSE_INVITE_DRAFTED, req.remoteUser, {
      ...expense.data,
      inviteUrl,
    })
    .catch(e => {
      logger.error('An error happened when creating the COLLECTIVE_EXPENSE_INVITE_DRAFTED activity', e);
      reportErrorToSentry(e);
    });
  if (config.env === 'development') {
    logger.info(`Expense Invite Link: ${inviteUrl}`);
  }
}

type DraftExpenseInput = Pick<ExpenseData, 'currency' | 'accountingCategory' | 'payoutMethod' | 'payeeLocation'> & {
  customData?: ExpenseData['customData'];
};

type DraftExpenseValues = {
  values: { currency?: SupportedCurrency; AccountingCategoryId?: number | null; PayoutMethodId?: number | null };
  data: {
    payoutMethod?: Record<string, unknown> | null;
    payeeLocation?: Location;
    customData?: Record<string, unknown>;
    valuesByRole?: ExpenseDataValuesByRole;
  };
};

/**
 * Maps the expense input to the values a draft stores: `values` for the columns, `data` for the entries of
 * `Expense.data`. Shared by `draftExpenseAndInviteUser` and `editExpenseDraft` so that creating and editing a
 * draft store the same fields, where `submitExpenseDraft` and the frontend read them. Fields that are
 * `undefined` in the input are left out, to keep their current value.
 */
export const getDraftExpenseValues = async (
  req: express.Request,
  expenseData: DraftExpenseInput,
  {
    collective,
    expenseType,
    payeeAccount,
    existingExpense,
  }: {
    /** The account that pays the expense, with its `host` loaded */
    collective: Collective;
    expenseType: ExpenseType | `${ExpenseType}`;
    /** The payee of the draft, when it's an existing account */
    payeeAccount: Collective | null;
    /** The draft being edited, if any */
    existingExpense?: Expense;
  },
): Promise<DraftExpenseValues> => {
  const remoteUser = req.remoteUser!;
  const values: DraftExpenseValues['values'] = {};
  const data: DraftExpenseValues['data'] = {};

  const currentCurrency = existingExpense?.currency || collective.currency;
  if (expenseData.currency && expenseData.currency !== currentCurrency) {
    if (expenseData.currency !== collective.currency && !hasMultiCurrency(collective, collective.host)) {
      throw new FeatureNotSupportedForCollective('Multi-currency expenses are not enabled for this account');
    }
    values.currency = expenseData.currency;
  }

  const { accountingCategory } = expenseData;
  if (accountingCategory || (accountingCategory === null && existingExpense?.AccountingCategoryId)) {
    if (accountingCategory) {
      checkCanUseAccountingCategory(
        remoteUser,
        expenseType as ExpenseType,
        accountingCategory,
        collective.host,
        collective,
      );
    }
    values.AccountingCategoryId = accountingCategory?.id ?? null;
    data.valuesByRole = set(
      cloneDeep(existingExpense?.data?.valuesByRole) || {},
      [getUserRole(remoteUser, collective), 'accountingCategory'],
      accountingCategory?.publicInfo ?? null,
    );
  }

  if (!isUndefined(expenseData.payeeLocation)) {
    data.payeeLocation = expenseData.payeeLocation;
  }

  if (!isUndefined(expenseData.customData)) {
    validateExpenseCustomData(expenseData.customData);
    data.customData = expenseData.customData;
  }

  // Last, as it can create a payout method: everything that can be rejected must be checked before
  const assertCanUsePayoutMethodType = (type: unknown) => {
    if (
      type === PayoutMethodTypes.STRIPE &&
      ![ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING].includes(expenseType as ExpenseType)
    ) {
      throw new ValidationFailed('Stripe payout method can only be used with settlement expenses.');
    }
  };

  if (expenseData.payoutMethod === null) {
    values.PayoutMethodId = null;
    data.payoutMethod = null;
  } else if (expenseData.payoutMethod && payeeAccount?.type === CollectiveType.VENDOR) {
    // Like `createExpense`, vendors are paid with their saved payout method
    const canUseVendor =
      payeeAccount.ParentCollectiveId === collective.HostCollectiveId &&
      Boolean(collective.host) &&
      (await canUserUseVendor({
        remoteUser,
        vendor: payeeAccount,
        collective,
        host: collective.host!,
        loaders: req.loaders,
      }));
    if (!canUseVendor) {
      throw new Forbidden("You don't have the permission to use this payout method.");
    }
    const payoutMethod = first(await payeeAccount.getPayoutMethods({ where: { isSaved: true } }));
    assert(payoutMethod, new ValidationFailed('The vendor payee must have a saved payout method'));
    assertCanUsePayoutMethodType(payoutMethod.type);
    values.PayoutMethodId = payoutMethod.id;
    data.payoutMethod = null;
  } else if (expenseData.payoutMethod && payeeAccount && remoteUser.isAdminOfCollective(payeeAccount)) {
    // Same rules as when submitting an expense for this payee. A new payout method is checked before it's created.
    if (!expenseData.payoutMethod.id) {
      assertCanUsePayoutMethodType(expenseData.payoutMethod.type);
    }
    const payoutMethod = await getPayoutMethodFromExpenseData(expenseData, remoteUser, payeeAccount, collective);
    assertCanUsePayoutMethodType(payoutMethod!.type);
    values.PayoutMethodId = payoutMethod!.id;
    data.payoutMethod = null;
  } else if (expenseData.payoutMethod?.id) {
    throw new Forbidden("You don't have the permission to use this payout method.");
  } else if (expenseData.payoutMethod) {
    // The details of a payout method for a payee the user can't act for, for the invited payee to confirm
    values.PayoutMethodId = null;
    data.payoutMethod = expenseData.payoutMethod;
  }

  return { values, data };
};

export async function editExpenseDraft(req: express.Request, expenseData: ExpenseData, args: ExpenseDraftArgs) {
  const existingExpense = await models.Expense.findByPk(expenseData.id, {
    include: [
      { model: models.ExpenseItem, as: 'items' },
      {
        model: models.Collective,
        as: 'collective',
        required: true,
        include: [
          { association: 'parent', required: false },
          { association: 'host', required: false },
        ],
      },
    ],
  });
  if (!existingExpense) {
    throw new NotFound('Expense not found.');
  }

  if (existingExpense.status !== ExpenseStatus.DRAFT) {
    throw new Unauthorized('Expense can not be edited.');
  }
  if (!req.remoteUser || req.remoteUser?.id !== existingExpense.UserId) {
    throw new Unauthorized('Only the author of the draft can edit it');
  }

  if (expenseData.type && existingExpense.type !== expenseData.type) {
    await checkExpenseType(
      expenseData.type,
      null,
      existingExpense.collective!,
      existingExpense.collective!.parent,
      existingExpense.collective!.host,
      existingExpense,
      req.remoteUser,
      req,
    );
  }

  const currency = expenseData.currency || existingExpense.currency;
  if (currency !== existingExpense.currency && !expenseData.items) {
    // The stored items and their exchange rates are in the previous currency
    throw new ValidationFailed('The items must be provided when changing the currency of a draft');
  }

  // Items stored in `data.items` are already prepared. Running them through `prepareExpenseItemInputs` again
  // would treat them as legacy `amount` inputs and reset their currency and FX rate.
  const items = expenseData.items
    ? await prepareExpenseItemInputs(req, currency, expenseData.items, {
        isEditing: true,
        expenseType: expenseData.type || existingExpense.type,
      })
    : (existingExpense.data.items as Array<Partial<ExpenseItem>>) || existingExpense.items;
  const taxes = expenseData.tax !== undefined ? expenseData.tax : existingExpense.data?.taxes;

  const attachedFiles =
    (await prepareAttachedFiles(req, expenseData.attachedFiles)) || existingExpense.data.attachedFiles;

  if (
    existingExpense.type !== ExpenseType.CHARGE &&
    !req.remoteUser?.isAdmin(existingExpense.collective!.HostCollectiveId!)
  ) {
    await assertNotBlockedByHost(existingExpense.collective!.HostCollectiveId, {
      user: req.remoteUser,
      accounts: [await existingExpense.getFromCollective()],
    });
  }

  const existingInvoiceFileUrl = (existingExpense.data.invoiceFile as { url?: string } | undefined)?.['url'];

  let invoiceFileUrl: string | null | undefined =
    (expenseData.type || existingExpense.type) === ExpenseType.INVOICE ? existingInvoiceFileUrl : null;
  if (expenseData.invoiceFile !== undefined) {
    const newInvoiceFile =
      (expenseData.type || existingExpense.type) === ExpenseType.INVOICE
        ? await prepareInvoiceFile(req, expenseData.invoiceFile)
        : null;

    if (newInvoiceFile) {
      invoiceFileUrl = newInvoiceFile.getDataValue('url');
    }
  }

  const newExpenseValues = {
    ...pick(expenseData, DRAFT_EXPENSE_FIELDS),
    amount: models.Expense.computeTotalAmountForExpense(items, taxes),
    lastEditedById: req.remoteUser.id,
    UserId: req.remoteUser.id,
    data: {
      items,
      taxes,
      attachedFiles: attachedFiles,
      invoiceFile: invoiceFileUrl ? { url: invoiceFileUrl } : null,
    } as {
      items: typeof items;
      taxes: typeof taxes;
      attachedFiles: typeof attachedFiles;
      invoiceFile: { url: string } | null;
      payee?: Expense['data']['payee'];
      draftKey?: string;
    },
  };

  // The total is computed from the items and taxes, which the AMOUNT lock covers like the submission does
  const isChangingAmount = Boolean(expenseData.items) || expenseData.tax !== undefined;
  await checkLockedFields(existingExpense, {
    ...expenseData,
    ...(isChangingAmount ? { amount: newExpenseValues.amount } : {}),
  });

  const requestedPayee = args.expense.payee;
  const hasRequestedPayee = Boolean(requestedPayee) && Object.values(requestedPayee).some(value => !isNil(value));
  const hasPayeeAccountReference = Boolean(requestedPayee?.id || requestedPayee?.legacyId || requestedPayee?.slug);
  // The payee can be an existing account, given by reference or by slug
  const requestedPayeeAccount =
    (hasRequestedPayee &&
      (expenseData.fromCollective ||
        (requestedPayee.slug ? await req.loaders.Collective.bySlug.load(requestedPayee.slug.toLowerCase()) : null))) ||
    null;
  const currentPayeeAccount = await getDraftPayeeAccount(existingExpense);

  let isChangingPayee = false;
  if (hasRequestedPayee && existingExpense.RecurringExpenseId) {
    // Recurring drafts always go to the payee of the recurring expense
    const currentPayeeId = currentPayeeAccount?.id ?? existingExpense.FromCollectiveId;
    if (requestedPayeeAccount?.id !== currentPayeeId) {
      throw new ValidationFailed('The payee of a recurring expense cannot be changed');
    }
  } else if (hasRequestedPayee) {
    isChangingPayee = isDifferentInvitedPayee(
      existingExpense,
      currentPayeeAccount,
      requestedPayee,
      requestedPayeeAccount,
    );
  }

  let payeeAccount = currentPayeeAccount;
  if (isChangingPayee) {
    if (hasPayeeAccountReference && !requestedPayeeAccount) {
      throw new NotFound('Payee not found');
    } else if (requestedPayeeAccount) {
      await assertCanUseAsDraftPayee(
        req,
        requestedPayeeAccount,
        existingExpense.collective!,
        expenseData.type || existingExpense.type,
      );
      newExpenseValues.data['payee'] = requestedPayeeAccount.minimal;
    } else if (!requestedPayee.email) {
      throw new ValidationFailed('An email is required to invite a payee');
    } else {
      // Not an existing account (no reference): an email invite
      requestedPayee.email = requestedPayee.email.toLowerCase();
      newExpenseValues.data['payee'] = requestedPayee as { email: string; name?: string };
    }

    newExpenseValues.data['draftKey'] = uuid();
    payeeAccount = requestedPayeeAccount;
  }

  const draftValues = await getDraftExpenseValues(req, expenseData, {
    collective: existingExpense.collective!,
    expenseType: expenseData.type || existingExpense.type,
    payeeAccount,
    existingExpense,
  });

  // A payout method picked or entered for the previous payee can't be used for the new one
  if (isChangingPayee && isUndefined(expenseData.payoutMethod)) {
    draftValues.values.PayoutMethodId = null;
    draftValues.data.payoutMethod = null;
  }

  // Lock the draft and check that it's still the same as above, like in `submitExpenseDraft`
  const authorizedDraftUpdatedAt = existingExpense.updatedAt?.getTime();
  await sequelize.transaction(async transaction => {
    const draft = await models.Expense.findByPk(existingExpense.id, { lock: true, transaction });
    if (!draft || draft.status !== ExpenseStatus.DRAFT || draft.updatedAt?.getTime() !== authorizedDraftUpdatedAt) {
      throw new Forbidden('This draft was modified while you were editing it. Please reload the page and try again.');
    }
    await existingExpense.update(
      {
        ...newExpenseValues,
        ...draftValues.values,
        data: { ...existingExpense.data, ...newExpenseValues.data, ...draftValues.data },
      },
      { transaction },
    );
  });
  existingExpense.createActivity(activities.COLLECTIVE_EXPENSE_UPDATED, req.remoteUser);

  if (newExpenseValues.data['draftKey']) {
    const collective = await req.loaders.Collective.byId.load(existingExpense.CollectiveId);
    await sendDraftExpenseInvite(req, existingExpense, collective, newExpenseValues.data['draftKey']);
  }

  return existingExpense;
}

/**
 * A simple helper to handle the case when editing only the tags and/or accounting category of an expense.
 * Permissions for these fields (especially regarding the status of the expense) are more relaxed than for other fields.
 */
const editOnlyTagsAndAccountingCategory = async (
  expense: Expense,
  expenseData: Pick<ExpenseData, 'tags' | 'accountingCategory'>,
  req: express.Request,
  { transaction, queueSideEffect }: Pick<EditExpenseOptions, 'transaction' | 'queueSideEffect'> = {},
): Promise<Expense> => {
  const updateClauses = [];

  // Tags
  if (!isUndefined(expenseData.tags)) {
    if (!(await canEditExpenseTags(req, expense))) {
      throw new Forbidden("You don't have permission to edit tags for this expense");
    }

    updateClauses.push(`"tags" = Array[:tags]::VARCHAR(255)[]`);
  }

  // Accounting category
  if (isValueChanging(expense, expenseData, 'accountingCategory')) {
    if (!(await canEditExpenseAccountingCategory(req, expense))) {
      throw new Forbidden("You don't have permission to edit the accounting category for this expense");
    }

    const userRole = getUserRole(req.remoteUser!, expense.collective!);
    updateClauses.push(`"AccountingCategoryId" = :AccountingCategoryId`);
    updateClauses.push(
      `"data" = ${deepJSONBSet('data', ['valuesByRole', userRole, 'accountingCategory'], ':accountingCategory')}`,
    );
  }

  if (isEmpty(updateClauses)) {
    return expense;
  }

  // Use a raw query to unlock the ability of using `JSONB_SET`, which will prevent concurrency issues on the `data` field
  const updatedExpense = await sequelize.query(
    `UPDATE "Expenses" SET ${updateClauses.join(', ')} WHERE id = :id RETURNING *`,
    {
      model: models.Expense,
      plain: true,
      mapToModel: true,
      transaction,
      replacements: {
        id: expense.id,
        tags: expenseData.tags || [],
        AccountingCategoryId: expenseData.accountingCategory?.id || null,
        accountingCategory: JSON.stringify(expenseData.accountingCategory?.publicInfo || null),
      },
    },
  );

  const createActivity = () => updatedExpense!.createActivity(activities.COLLECTIVE_EXPENSE_UPDATED, req.remoteUser);
  if (queueSideEffect) {
    queueSideEffect(async () => {
      await createActivity();
    });
  } else {
    createActivity();
  }

  return updatedExpense!;
};

// ---- Edit change detection ----

const hasAttachedFilesChanges = (expense: Expense, expenseData: ExpenseData): boolean => {
  if (isUndefined(expenseData.attachedFiles)) {
    return false;
  }

  try {
    const [toCreate, toRemove, toUpdate] = models.ExpenseAttachedFile.diffDBEntries(
      expense.attachedFiles || [],
      expenseData.attachedFiles,
    );
    return toCreate.length + toRemove.length + toUpdate.length > 0;
  } catch {
    return true;
  }
};

const haveItemAmountsChanged = (existingItems: ExpenseItem[], updatedItems: Partial<ExpenseItem>[]): boolean => {
  const existingById = new Map(existingItems.map(item => [item.id, item]));
  return updatedItems.some(item => {
    if (isNil(item.amount)) {
      return false;
    }
    if (!item.id) {
      return item.amount !== 0;
    }
    const existing = existingById.get(item.id);
    return Boolean(existing) && existing!.amount !== item.amount;
  });
};

const hasItemFieldChanges = (expense: Expense, itemsDiff: ExpenseItemsDiff, field: 'url' | 'description'): boolean => {
  const [itemsToCreate, , itemsToUpdate] = itemsDiff;
  return (
    itemsToCreate.some(item => Boolean(item[field])) ||
    itemsToUpdate.some(item => {
      const existing = expense.items!.find(existingItem => existingItem.id === item.id);
      return existing && !isUndefined(item[field]) && existing[field] !== item[field];
    })
  );
};

type ExpenseEditChanges = {
  items: boolean; // any item create/remove/update (from itemsDiff)
  itemAmounts: boolean; // an individual item amount changed
  itemDescriptions: boolean; // item.description changed
  itemUrls: boolean; // item.url changed (receipt)
  amount: boolean; // total (items+tax), tax definition, or currency changed
  attachments: boolean; // attachedFiles diff or invoiceFile provided
  title: boolean; // expense description
  type: boolean;
  payee: boolean; // fromCollective changed to a non-vendor
  payoutMethod: boolean; // new inline method or different id
};

const getExpenseEditChanges = (
  expense: Expense,
  expenseData: ExpenseData,
  {
    updatedItems,
    itemsDiff,
    taxes,
  }: {
    updatedItems: Partial<ExpenseItem>[];
    itemsDiff: ExpenseItemsDiff;
    taxes: ExpenseTaxDefinition[];
  },
): ExpenseEditChanges => {
  const newAmount = models.Expense.computeTotalAmountForExpense(updatedItems, taxes);
  const hasAmountChanges = Number.isFinite(newAmount) && newAmount !== expense.amount;
  const hasTaxChanges = !isUndefined(expenseData.tax) && !isEqual(expense.data?.taxes || [], taxes || []);
  const isChangingCurrency = Boolean(expenseData.currency && expenseData.currency !== expense.currency);

  return {
    items: itemsDiff.some(list => list.length > 0),
    itemAmounts: haveItemAmountsChanged(expense.items!, updatedItems),
    itemDescriptions: hasItemFieldChanges(expense, itemsDiff, 'description'),
    itemUrls: hasItemFieldChanges(expense, itemsDiff, 'url'),
    amount: hasAmountChanges || isChangingCurrency || hasTaxChanges,
    attachments: hasAttachedFilesChanges(expense, expenseData) || !isUndefined(expenseData.invoiceFile),
    title: isValueChanging(expense, expenseData, 'description'),
    type: isValueChanging(expense, expenseData, 'type'),
    // Host/collective admins can still reassign the payee to a vendor; `checkFromCollective` enforces that separately.
    payee: Boolean(
      expenseData.fromCollective?.id &&
      expenseData.fromCollective.id !== expense.fromCollective!.id &&
      expenseData.fromCollective.type !== CollectiveType.VENDOR,
    ),
    payoutMethod: Boolean(
      expenseData.payoutMethod !== undefined &&
      (!expenseData.payoutMethod?.id || expenseData.payoutMethod.id !== expense.PayoutMethodId),
    ),
  };
};

/**
 * Enforce field-level edit helpers when the payload actually changes those fields.
 * `canEditExpense` is the coarse gate; these checks match the GraphQL permission fields
 * the UI already uses (especially `canEditItems` for amount).
 */
const assertRegularExpenseEditPermissions = async (
  req: express.Request,
  expense: Expense,
  changes: ExpenseEditChanges,
): Promise<void> => {
  if (changes.items || changes.amount || changes.attachments) {
    await canEditItems(req, expense, { throw: true });
  }
  if (changes.title) {
    await canEditTitle(req, expense, { throw: true });
  }
  if (changes.type) {
    await canEditType(req, expense, { throw: true });
  }
  if (changes.payee) {
    await canEditPayee(req, expense, { throw: true });
  }
  if (changes.payoutMethod) {
    await canEditPayoutMethod(req, expense, { throw: true });
  }
};

const assertPaidChargeEditPermissions = async (
  req: express.Request,
  expense: Expense,
  changes: ExpenseEditChanges,
): Promise<void> => {
  if (changes.amount || changes.itemAmounts) {
    throw new Forbidden('Cannot change the amount of a paid card charge');
  }
  if (changes.itemDescriptions) {
    await canEditItemDescription(req, expense, { throw: true });
  }
  // Anything else touching items/files on a posted charge is treated as attaching receipts
  const isAttachingReceipts = changes.itemUrls || changes.attachments || (changes.items && !changes.itemDescriptions);
  if (isAttachingReceipts) {
    await canAttachReceipts(req, expense, { throw: true });
  }
};

const assertExpenseFieldEditPermissions = async (
  req: express.Request,
  expense: Expense,
  changes: ExpenseEditChanges,
): Promise<void> => {
  if (isPaidCharge(expense)) {
    await assertPaidChargeEditPermissions(req, expense, changes);
  } else {
    await assertRegularExpenseEditPermissions(req, expense, changes);
  }
};

/**
 * Drafts keep their items in `data.items` until they are submitted (invitations, recurring drafts, author edits),
 * often without any item row. Returns them, or null if the expense is not a draft or has none.
 *
 * They are already prepared: running them through `prepareExpenseItemInputs` again would treat them as legacy
 * `amount` inputs and reset their currency and FX rate. Ids that don't match one of the expense's item rows are dropped,
 * so the items get created instead of failing the diff.
 */
const getPreparedDraftItems = (expense: Expense): Array<Partial<ExpenseItem>> | null => {
  const draftItems = expense.data?.items as Array<Partial<ExpenseItem>> | undefined;
  if (expense.status !== ExpenseStatus.DRAFT || !draftItems?.length) {
    return null;
  }

  const existingItemIds = new Set((expense.items || []).map(item => item.id));
  return draftItems.map((item, index) => ({
    ...pick(item, ExpenseItem.editableFields),
    ...(item.id && existingItemIds.has(item.id) ? { id: item.id } : {}),
    order: index,
  }));
};

type EditExpenseOptions = {
  skipActivity?: boolean;
  overrideRemoteUser?: User;
  skipPermissionCheck?: boolean;
  draftKey?: string;
  /** Refuse to link an invoice file that another expense already uses (set when recovering a draft's file) */
  requireExclusiveInvoiceFile?: boolean;
  /**
   * Runs the edit in this transaction instead of a new one, for callers that must commit the edit together
   * with their own changes (e.g. `submitExpenseDraft` creating the payee account). Requires `queueSideEffect`:
   * the side effects that happen after the update (activities, tax forms, payout method change hooks...) are
   * passed to it, and the caller must run them once the transaction is committed (see `transactionWithSideEffects`).
   *
   * /!\ Only the writes and the lookups that must see the caller's rows use it. The checks that run before
   * the update (loading the expense, `checkExpenseType`, `checkFromCollective`, 2FA, items preparation...) still
   * run on other connections, so they can't see rows created in this transaction (e.g. a new payee): pass the
   * transaction to any of them that starts reading such rows. The transaction also stays open while they run.
   */
  transaction?: SequelizeTransaction;
  queueSideEffect?: QueueSideEffect;
  /** Set by `submitExpenseDraft`. Without it, editing a draft keeps it as a draft. */
  isSubmittingDraft?: boolean;
};

export async function editExpense(
  req: express.Request,
  expenseData: ExpenseData,
  options: EditExpenseOptions = {},
): Promise<Expense> {
  assert(
    Boolean(options.transaction) === Boolean(options.queueSideEffect),
    '`transaction` and `queueSideEffect` must be used together',
  );
  const remoteUser = options?.overrideRemoteUser || req.remoteUser;
  if (!remoteUser) {
    throw new Unauthorized('You need to be logged in to edit an expense');
  } else if (!canUseFeature(remoteUser, FEATURE.USE_EXPENSES)) {
    throw new FeatureNotAllowedForUser();
  }

  const expense = await models.Expense.findByPk(expenseData.id, {
    include: [
      {
        model: models.Collective,
        as: 'collective',
        required: true,
        include: [
          { association: 'host', required: false },
          { association: 'parent', required: false },
        ],
      },
      { model: models.Collective, as: 'fromCollective' },
      { model: models.ExpenseAttachedFile, as: 'attachedFiles' },
      { model: models.PayoutMethod },
      { association: 'items' },
      { association: 'accountingCategory' },
      { association: 'host', required: false },
    ],
  });

  if (!expense) {
    throw new NotFound('Expense not found');
  } else if (expense.data?.isLocked) {
    throw new ValidationFailed('This expense is currently being processed, please try again later');
  }

  const { collective } = expense;
  const { host } = collective!;
  // The host of an unpaid expense is the current host of its account
  if (expense.status !== ExpenseStatus.PAID && host && host.id !== expense.HostCollectiveId) {
    expense.host = null;
  }

  const expenseType = expenseData.type || expense.type;
  const isPaidChargeExpense = isPaidCharge(expense);

  // Validate description length
  if (expenseData.description && expenseData.description.length > 255) {
    throw new ValidationFailed(
      'Expense description is too long (max 255 characters). Use the "Long description" field for additional details.',
    );
  }

  // Check category only if it's changing
  if (expenseData.accountingCategory) {
    checkCanUseAccountingCategory(
      remoteUser,
      expenseType,
      expenseData.accountingCategory,
      expense.host ?? expense.collective!.host,
      expense.collective!,
    );
  }

  if (expenseData.fromCollective && expenseData.fromCollective.id !== expense.fromCollective?.id) {
    assertCanBeUsedAsPayoutProfile(expenseData.fromCollective);
  }

  // Host admins keep processing expenses of blocked accounts, and whoever made a card charge can still document it.
  // A draft's current payee is only a placeholder.
  const editor = options?.overrideRemoteUser ?? remoteUser;
  const hostId = expense.collective.HostCollectiveId;
  if (expense.type !== ExpenseType.CHARGE && !remoteUser?.isAdmin(hostId)) {
    const isNewDraftPayee = expense.status === ExpenseStatus.DRAFT && expenseData.fromCollective;
    await assertNotBlockedByHost(hostId, {
      user: editor,
      accounts: [!isNewDraftPayee && expense.fromCollective, expenseData.fromCollective],
    });
  }

  // Edit directly the expense when touching only tags and/or accounting category. It's ok to do that here,
  // before the `canEditExpense` permissions check, because `editOnlyTagsAndAccountingCategory` has its
  // own permissions checks that are more permissive (e.g. tags can be edited even if the expense is paid)
  const modifiedFields = omitBy(
    expenseData,
    (_, key) => key === 'id' || !isValueChanging(expense, expenseData, key as keyof ExpenseData & keyof Expense),
  );
  if (Object.keys(modifiedFields).every(field => ['tags', 'accountingCategory'].includes(field))) {
    return editOnlyTagsAndAccountingCategory(expense, modifiedFields, req, options);
  }

  // Check if 2FA is enforced on any of the account remote user is admin of. It is skipped only for charges that
  // came from a real card transaction (see #8601), where the record is system-created and we strictly limit the
  // fields that can be updated. Manually created charges have no such anchor, so they keep the normal 2FA policy.
  if (req.remoteUser && !(isPaidChargeExpense && expense.VirtualCardId)) {
    const accountsFor2FA = [expenseData.fromCollective, expense.fromCollective, collective, host].filter(
      Boolean,
    ) as Collective[];
    await twoFactorAuthLib.enforceForAccountsUserIsAdminOf(req, accountsFor2FA);
  }

  // Load the payee profile
  const fromCollective = expenseData.fromCollective || expense.fromCollective;

  // When changing the type, we must make sure that the new type is allowed
  if (expenseData.type && expenseData.type !== expense.type) {
    await checkExpenseType(
      expenseData.type,
      fromCollective,
      collective,
      collective!.parent,
      collective!.host,
      expense,
      remoteUser,
      req,
    );
  }

  // Let submitter customize the currency
  const isChangingCurrency = expenseData.currency && expenseData.currency !== expense.currency;
  if (isChangingCurrency && expenseData.currency !== collective!.currency && !hasMultiCurrency(collective!, host)) {
    throw new FeatureNotSupportedForCollective('Multi-currency expenses are not enabled for this account');
  }

  const expenseCurrency = expenseData.currency || expense.currency;
  const preparedItemInputs = await prepareExpenseItemInputs(req, expenseCurrency, expenseData.items, {
    isEditing: true,
  });
  const draftItems = !preparedItemInputs ? getPreparedDraftItems(expense) : null;
  const updatedItemsData: Partial<ExpenseItem>[] = preparedItemInputs || draftItems || expense.items!;
  const [hasItemChanges, itemsDiff] = await getItemsChanges(expense.items!, updatedItemsData);
  const taxes = expenseData.tax || (expense.data?.taxes as ExpenseTaxDefinition[]) || [];
  checkTaxes(expense.collective!, expense.collective!.host, expenseType, taxes);

  if (!options?.skipPermissionCheck) {
    // Legacy permission check
    if (!(await canEditExpense(req, expense))) {
      throw new Forbidden("You don't have permission to edit this expense");
    }

    const changes = getExpenseEditChanges(expense, expenseData, {
      updatedItems: updatedItemsData,
      // When the edit doesn't send items, the items of a draft come from its `data.items` and replace its item rows
      // (on every edit that keeps it a draft, see below). They are not changed by this edit: they are the values the
      // author saved (or a previous edit synced), so they don't need the item and amount permissions.
      itemsDiff: draftItems ? [[], [], []] : itemsDiff,
      taxes,
    });
    await assertExpenseFieldEditPermissions(req, expense, changes);
  }

  if (draftItems && isChangingCurrency) {
    // The FX rates of the stored items are relative to the current currency of the draft
    throw new ValidationFailed(DRAFT_CURRENCY_CHANGE_WITHOUT_ITEMS_MESSAGE);
  }

  // The premise is "adding missing information": only charges that came in as a stub (`missingDetails`)
  // require the real items to be supplied. A charge created manually already has its items, so editing
  // its metadata must not demand item changes.
  if (isPaidChargeExpense && expense.data?.missingDetails && !hasItemChanges) {
    throw new ValidationFailed(
      'You need to include Expense Items when adding missing information to card charge expenses',
    );
  }

  if (size(expenseData.attachedFiles) > 15) {
    throw new ValidationFailed('The number of files that you can attach to an expense is limited to 15');
  }

  // Check payee
  if (expenseData.fromCollective && expenseData.fromCollective.id !== expense.fromCollective!.id) {
    await checkFromCollective(expenseData.fromCollective, remoteUser, collective!, {
      skipPermissionCheck: options?.skipPermissionCheck,
    });
    assertPrivateOrganizationNoCrossHostExpense(expenseData.fromCollective, collective!);
    assertPayeeHasSamePrivacyAsAccount(expenseData.fromCollective, collective!, expenseType);
  }

  await checkLockedFields(
    expense,
    {
      ...expenseData,
      items: updatedItemsData,
      amount: models.Expense.computeTotalAmountForExpense(updatedItemsData, taxes),
      payee: options?.overrideRemoteUser?.collective || expenseData.fromCollective,
    },
    { transaction: options.transaction },
  );

  // Let's take the opportunity to update collective's location
  const existingLocation = await fromCollective!.getLocation({ transaction: options.transaction });
  if (
    (options?.skipPermissionCheck || remoteUser.isAdminOfCollective(fromCollective!)) &&
    (expenseData.payeeLocation?.address || expenseData.payeeLocation?.structured) &&
    (!existingLocation?.address || !existingLocation?.structured)
  ) {
    await fromCollective!.setLocation(expenseData.payeeLocation, options.transaction);
  }

  // Only `submitExpenseDraft` can take an expense out of DRAFT. Other edits (e.g. by host admins, or by invitees passing
  // `isDraftEdit` who can edit the expense) keep it as a draft.
  const isKeepingDraft = expense.status === ExpenseStatus.DRAFT && !options?.isSubmittingDraft;
  const cleanExpenseData: Pick<ExpenseData, ExpenseEditableFieldsUnion> & {
    data: Expense['data'] | null;
    AccountingCategoryId?: number | null;
    InvoiceFileId?: number | null;
  } = {
    ...(<Pick<ExpenseData, ExpenseEditableFieldsUnion>>(
      pick(expenseData, isPaidChargeExpense ? EXPENSE_PAID_CHARGE_EDITABLE_FIELDS : EXPENSE_EDITABLE_FIELDS)
    )),
    // Make sure we omit draft key and items. A draft that stays a draft keeps its key, so the invitation link still works.
    data: !expense.data
      ? null
      : cloneDeep(omit(expense.data, ['items', 'recipient', 'quote', ...(isKeepingDraft ? [] : ['draftKey'])])),
  };

  // Keep the address saved on the expense in sync with its payee
  const isChangingPayee = fromCollective!.id !== expense.FromCollectiveId;
  if (isChangingPayee) {
    const { address, structured, country } = expenseData.payeeLocation || {};
    if (address || structured || country) {
      // Set explicitly: `payeeLocation` is not in the editable fields of paid card charges
      cleanExpenseData.payeeLocation = expenseData.payeeLocation;
    } else {
      cleanExpenseData.payeeLocation = existingLocation
        ? pick(existingLocation, ['address', 'country', 'structured'])
        : null;
    }
  }

  // Update the accounting category
  if (!isUndefined(modifiedFields['accountingCategory'])) {
    if (!(await canEditExpenseAccountingCategory(req, expense))) {
      throw new Forbidden("You don't have permission to edit the accounting category for this expense");
    } else {
      checkCanUseAccountingCategory(
        remoteUser,
        expenseType,
        expenseData.accountingCategory,
        expense.host ?? expense.collective!.host,
        expense.collective!,
      );
      cleanExpenseData['AccountingCategoryId'] = expenseData.accountingCategory?.id || null;
      const dataValuePath = `data.valuesByRole.${getUserRole(remoteUser, collective!)}.accountingCategory`;
      set(cleanExpenseData, dataValuePath, expenseData.accountingCategory?.publicInfo || null);
    }
  }

  let payoutMethod: PayoutMethod | null | undefined = await expense.getPayoutMethod();
  // A draft can be edited (e.g. by a host admin) without being submitted, so it may hold a payout method of its
  // author. Never submit it for another payee with a payout method that payee could not pick.
  if (
    options?.isSubmittingDraft &&
    isChangingPayee &&
    expenseData.payoutMethod === undefined &&
    payoutMethod &&
    payoutMethod.CollectiveId !== fromCollective!.id &&
    !isApprovedHostPayoutMethod(fromCollective!, payoutMethod)
  ) {
    payoutMethod = null;
  }
  // As in `createExpense`, vendors are only paid with their own payout method: don't keep the one of the previous payee
  if (isChangingPayee && !isPaidChargeExpense && fromCollective!.type === CollectiveType.VENDOR) {
    payoutMethod = first(await fromCollective!.getPayoutMethods({ where: { isSaved: true } }));
  }
  let feesPayer = expense.feesPayer;
  const previousStatus = expense.status;

  // Validate bank account payout method
  if (payoutMethod?.type === PayoutMethodTypes.BANK_ACCOUNT) {
    if (![ExpenseStatus.PAID, ExpenseStatus.PROCESSING].includes(expense.status as ExpenseStatus)) {
      cleanExpenseData.data = omit(cleanExpenseData.data, ['recipient', 'quote']);
    }
    const payoutMethodData = <BankAccountPayoutMethodData>payoutMethod.data;
    const accountHolderName = payoutMethodData?.accountHolderName;
    const legalName = <string>fromCollective!.legalName;
    if (accountHolderName && legalName && !isAccountHolderNameAndLegalNameMatch(accountHolderName, legalName)) {
      logger.warn('The legal name should match the bank account holder name');
    }
  }

  let hasPayoutMethodChanges = false;
  let newPayoutMethodId = null;
  let oldPayoutMethodId = null;

  const runInTransaction = <T>(callback: (transaction: SequelizeTransaction) => Promise<T>): Promise<T> =>
    options.transaction ? callback(options.transaction) : sequelize.transaction(callback);

  const updatedExpense: Expense = await runInTransaction(async transaction => {
    // The lock/status checks above run before this transaction opens, so a payout that starts in
    // between would be overwritten by this edit. Take the row lock and re-read to serialize with
    // `lockExpense`, which holds the same lock while flagging the expense as being processed.
    const lockedExpense = await models.Expense.findByPk(expense.id, { lock: true, transaction });
    if (!lockedExpense) {
      throw new NotFound('Expense not found');
    } else if (lockedExpense.data?.isLocked || lockedExpense.status !== expense.status) {
      throw new ValidationFailed('This expense is currently being processed, please try again later');
    }

    // Update payout method if we get new data from one of the param for it
    if (
      !isPaidChargeExpense &&
      expenseData.payoutMethod !== undefined &&
      (!expenseData.payoutMethod?.id || // This represents a new payout method without an id
        expenseData.payoutMethod?.id !== expense.PayoutMethodId)
    ) {
      if (fromCollective!.type === CollectiveType.VENDOR) {
        payoutMethod = await fromCollective!
          .getPayoutMethods({ where: { isSaved: true } })
          .then(payoutMethods => first(payoutMethods));
        assert(payoutMethod, 'The vendor payee must have a saved payout method');
      } else {
        // The submitter or a host admin may edit this expense without being an admin of the payee
        const canEditPayee = options?.skipPermissionCheck || remoteUser.isAdminOfCollectiveOrHost(fromCollective!);
        if (expenseData.payoutMethod && !expenseData.payoutMethod.id && !canEditPayee) {
          throw new Forbidden("You don't have permission to add a payout method to this account");
        }
        payoutMethod = await getPayoutMethodFromExpenseData(
          expenseData,
          remoteUser,
          fromCollective!,
          collective!,
          transaction,
        );
      }

      if (payoutMethod) {
        await checkPayoutMethodForHostedPayee(req, host, fromCollective, payoutMethod);
      }

      if (
        payoutMethod?.type === PayoutMethodTypes.STRIPE &&
        ![ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING].includes(expenseType)
      ) {
        throw new ValidationFailed('Stripe payout method can only be used with settlement expenses.');
      }
    }

    // Update items
    if (hasItemChanges) {
      const simulatedItemsUpdate = simulateDBEntriesDiff(expense.items!, itemsDiff);
      checkExpenseItems(expenseType, simulatedItemsUpdate, taxes, { isDraft: isKeepingDraft });
      const [newItemsData, itemsToRemove, itemsToUpdate] = itemsDiff;
      await Promise.all(<Promise<void>[]>[
        // Delete
        ...itemsToRemove.map(item => {
          return item.destroy({ transaction });
        }),
        // Create
        ...newItemsData.map(itemData => {
          return models.ExpenseItem.createFromData(
            { ...itemData, currency: itemData.currency || expenseData.currency || expense.currency },
            remoteUser,
            expense,
            transaction,
          );
        }),
        // Update
        ...itemsToUpdate.map(itemData => {
          return models.ExpenseItem.updateFromData(
            { ...itemData, currency: itemData.currency || expenseData.currency || expense.currency },
            transaction,
          );
        }),
      ]);

      // Reload items
      expense.items = await expense.getItems({ transaction, order: [['id', 'ASC']] });
    } else if (options?.isSubmittingDraft && expenseType === ExpenseType.RECEIPT) {
      // Edits that keep a draft can save receipt items without files (see `checkExpenseItems`): submitting the same
      // items unchanged must still require them
      checkReceiptItemsHaveFiles(expense.items!);
    }

    // Update expense
    // When updating amount, attachment or payoutMethod, we reset its status to PENDING
    const PayoutMethodId = payoutMethod ? payoutMethod.id : null;
    hasPayoutMethodChanges = PayoutMethodId !== expense.PayoutMethodId;
    newPayoutMethodId = PayoutMethodId;
    oldPayoutMethodId = expense.PayoutMethodId;

    // Reset fees payer when changing the payout method and the new one doesn't support it
    if (
      payoutMethod &&
      hasPayoutMethodChanges &&
      feesPayer === ExpenseFeesPayer.PAYEE &&
      !models.PayoutMethod.typeSupportsFeesPayer(payoutMethod.type)
    ) {
      feesPayer = ExpenseFeesPayer.COLLECTIVE;
    }

    const newAmount = models.Expense.computeTotalAmountForExpense(expense.items!, taxes);
    const expenseDataForStatusUpdate = { ...expenseData, amount: newAmount };
    const shouldUpdateStatus = changesRequireStatusUpdate(
      expense,
      expenseDataForStatusUpdate,
      hasItemChanges,
      hasPayoutMethodChanges,
    );

    const isChangingPayee =
      expenseData.fromCollective?.id && expenseData.fromCollective.id !== expense.FromCollectiveId;
    if (
      cleanExpenseData.data?.stripePaymentIntent &&
      (shouldUpdateStatus || hasPayoutMethodChanges || isChangingCurrency || isChangingPayee)
    ) {
      cleanExpenseData.data = omit(cleanExpenseData.data, ['stripePaymentIntent']);
    }

    // Update attached files
    if (expenseData.attachedFiles) {
      const attachedFiles = await prepareAttachedFiles(req, expenseData.attachedFiles);
      const [newAttachedFiles, removedAttachedFiles, updatedAttachedFiles] = models.ExpenseAttachedFile.diffDBEntries(
        expense.attachedFiles!,
        attachedFiles,
      );

      await createAttachedFiles(expense, newAttachedFiles, remoteUser, transaction);
      await Promise.all(removedAttachedFiles.map((file: ExpenseAttachedFile) => file.destroy({ transaction })));
      await Promise.all(
        updatedAttachedFiles.map((file: Record<string, unknown>) =>
          models.ExpenseAttachedFile.update(
            { url: file.url as string },
            { where: { id: file.id as number, ExpenseId: expense.id }, transaction },
          ),
        ),
      );
    }

    if (!isUndefined(expenseData.invoiceFile) && (expenseData.type || expense.type) === ExpenseType.INVOICE) {
      const newInvoiceUploadedFile = expenseData.invoiceFile
        ? await prepareInvoiceFile(req, expenseData.invoiceFile)
        : null;

      if (expense.InvoiceFileId && (!newInvoiceUploadedFile || expense.InvoiceFileId !== newInvoiceUploadedFile.id)) {
        const oldInvoiceUploadedFile = await UploadedFile.findByPk(expense.InvoiceFileId, { transaction });
        await oldInvoiceUploadedFile!.destroy({ transaction });
        cleanExpenseData['InvoiceFileId'] = null;
      }

      if (newInvoiceUploadedFile) {
        if (options.requireExclusiveInvoiceFile && newInvoiceUploadedFile.id !== expense.InvoiceFileId) {
          // Lock the file so that a concurrent submission linking it waits for this transaction, then re-check
          await UploadedFile.findByPk(newInvoiceUploadedFile.id, { lock: transaction.LOCK.UPDATE, transaction });
          const expensesWithFile = await models.Expense.count({
            where: { InvoiceFileId: newInvoiceUploadedFile.id },
            transaction,
          });
          if (expensesWithFile > 0) {
            throw new ValidationFailed(SHARED_DRAFT_INVOICE_FILE_ERROR);
          }
        }

        cleanExpenseData['InvoiceFileId'] = newInvoiceUploadedFile.id;
      }
    }

    let status = expense.status;
    if (status === 'INCOMPLETE') {
      // When dealing with expenses marked as INCOMPLETE, only return to PENDING if the expense change requires Collective review
      // Payout method changes are left out on purpose: hosts mark expenses INCOMPLETE mostly to ask the payee to fix
      // their payout details. `getPayoutMethodFromExpenseData` only accepts the payee's own payout methods or a bank
      // account or PayPal owned by the payee's own approved fiscal host (`fromCollective.HostCollectiveId`, for expenses
      // across hosts). Either way the money goes to the payee or to the host that holds the payee's funds, so the expense can go
      // back to APPROVED without a new review.
      status = changesRequireStatusUpdate(expense, expenseDataForStatusUpdate, hasItemChanges) ? 'PENDING' : 'APPROVED';
    } else if (status === ExpenseStatus.DRAFT) {
      // Submitting a draft always makes it PENDING (`submitExpenseDraft` may then mark it UNVERIFIED), even without
      // item or payout method changes. Any other edit keeps it as a draft.
      status = options?.isSubmittingDraft ? ExpenseStatus.PENDING : ExpenseStatus.DRAFT;
    } else if (shouldUpdateStatus) {
      status = 'PENDING';
    }

    const updatedExpenseProps = {
      ...cleanExpenseData,
      amount: newAmount, // We've reloaded the items above
      lastEditedById: remoteUser.id,
      incurredAt: expenseData.incurredAt || min(expense.items!.map(item => item.incurredAt)) || new Date(),
      status,
      FromCollectiveId: fromCollective!.id,
      PayoutMethodId: PayoutMethodId,
      feesPayer,
      legacyPayoutMethod: models.Expense.getLegacyPayoutMethodTypeFromPayoutMethod(payoutMethod as PayoutMethod | null),
      tags: cleanExpenseData.tags,
    };

    if (isPaidChargeExpense && expense.data?.missingDetails) {
      set(updatedExpenseProps, 'data.missingDetails', false);
    }
    if (isKeepingDraft) {
      // `data.items` stays the source of truth of a draft (the website builds the draft form from it): keep it in sync
      // with the item rows. Without ids: `Expense.draft` exposes them and clients send them back as item ids, so the
      // next edit or submit replaces the rows instead.
      set(
        updatedExpenseProps,
        'data.items',
        sortBy(expense.items!, 'order').map(item => pick(item.dataValues, ExpenseItem.editableFields)),
      );
    }
    if (!isEqual(expense.data?.taxes, taxes)) {
      set(updatedExpenseProps, 'data.taxes', taxes);
    }
    if (!isUndefined(expenseData.customData) && !isEqual(expense.data?.customData, expenseData.customData)) {
      validateExpenseCustomData(expenseData.customData);
      set(updatedExpenseProps, 'data.customData', expenseData.customData);
    }

    await expense.update(updatedExpenseProps, { transaction });
    expense.fromCollective = fromCollective; // The payee may have changed
    return expense;
  });

  const runSideEffects = async () => {
    if (isPaidChargeExpense) {
      if (cleanExpenseData.description) {
        await models.Transaction.update(
          { description: cleanExpenseData.description },
          { where: { ExpenseId: updatedExpense.id } },
        );
      }

      // Auto Resume Virtual Card (only when pause was automatic, e.g. missing receipts - not host manual pause)
      if (host?.settings?.virtualcards?.autopause) {
        const virtualCard = await expense.getVirtualCard();
        if (virtualCard) {
          const expensesMissingReceipts = await virtualCard.getExpensesMissingDetails();
          if (
            virtualCard.isPaused() &&
            virtualCard.data?.pauseReason !== 'MANUAL' &&
            expensesMissingReceipts.length === 0
          ) {
            await virtualCard.resume();
          }
        }
      }
    }

    if (!options?.skipActivity) {
      const notifyCollective = previousStatus === 'INCOMPLETE' && updatedExpense.status === 'PENDING';
      await updatedExpense.createActivity(activities.COLLECTIVE_EXPENSE_UPDATED, remoteUser, {
        notifyCollective,
        previousData: { status: previousStatus },
      });
    }

    try {
      if (hasPayoutMethodChanges) {
        await handleExpensePayoutMethodChange(
          updatedExpense,
          await models.PayoutMethod.findByPk(oldPayoutMethodId),
          await models.PayoutMethod.findByPk(newPayoutMethodId),
        );
      }
    } catch (e) {
      reportErrorToSentry(e as Error, { req, user: remoteUser, feature: FEATURE.USE_EXPENSES, extra: { expense } });
    }

    try {
      await expense.updateTaxFormStatus(host, fromCollective, remoteUser, { UserTokenId: req.userToken?.id });
    } catch (e) {
      // We don't want to block the expense creation if the tax form fails
      reportErrorToSentry(e as Error, { req, user: remoteUser, feature: FEATURE.USE_EXPENSES, extra: { expense } });
    }
  };

  if (options.queueSideEffect) {
    // Failures here must not be reported to the caller as the changes are already committed
    options.queueSideEffect(() =>
      runSideEffects().catch(e =>
        reportErrorToSentry(e as Error, { req, user: remoteUser, feature: FEATURE.USE_EXPENSES, extra: { expense } }),
      ),
    );
  } else {
    await runSideEffects();
  }

  return updatedExpense;
}

export async function deleteExpense(req: express.Request, expenseId: number): Promise<Expense> {
  const { remoteUser } = req;
  if (!remoteUser) {
    throw new Unauthorized('You need to be logged in to delete an expense');
  } else if (!canUseFeature(remoteUser, FEATURE.USE_EXPENSES)) {
    throw new FeatureNotAllowedForUser();
  }

  const expense = await models.Expense.findByPk(expenseId, {
    include: [{ model: models.Collective, as: 'collective' }],
  });

  if (!expense) {
    throw new NotFound('Expense not found');
  }

  if (!(await canDeleteExpense(req, expense))) {
    throw new Forbidden(
      "You don't have permission to delete this expense or it needs to be rejected before being deleted",
    );
  }

  await expense.destroy();
  return expense.reload({ paranoid: false });
}

const matchFxRateWithCurrency = (
  expectedSourceCurrency: string,
  expectedTargetCurrency: string,
  rateSourceCurrency: string,
  rateTargetCurrency: string,
  rate: number | null | undefined,
) => {
  if (!rate) {
    return null;
  } else if (expectedSourceCurrency === rateSourceCurrency && expectedTargetCurrency === rateTargetCurrency) {
    return rate;
  } else if (expectedSourceCurrency === rateTargetCurrency && expectedTargetCurrency === rateSourceCurrency) {
    return 1 / rate;
  }
};

export const getWiseFxRateInfoFromExpenseData = (
  expense: Expense,
  expectedSourceCurrency: string,
  expectedTargetCurrency: string,
) => {
  if (expectedSourceCurrency === expectedTargetCurrency) {
    return { value: 1 };
  }

  const wiseInfo = (expense.data?.transfer || expense.data?.quote) as unknown as
    | {
        rate?: number;
        source: string;
        target: string;
        sourceCurrency: string;
        targetCurrency: string;
        created: string;
        createdTime: string;
      }
    | undefined;
  if (wiseInfo?.rate) {
    // In this context, the source currency is always the Host currency and the target currency is the Payee currency
    const wiseSourceCurrency = wiseInfo['sourceCurrency'] || wiseInfo['source'];
    const wiseTargetCurrency = wiseInfo['targetCurrency'] || wiseInfo['target'];
    // This makes the fxRate be the rate for Host -> Payee
    const fxRate = matchFxRateWithCurrency(
      expectedSourceCurrency,
      expectedTargetCurrency,
      wiseSourceCurrency,
      wiseTargetCurrency,
      wiseInfo.rate,
    );
    if (fxRate) {
      return {
        value: fxRate,
        date: new Date(wiseInfo['created'] || wiseInfo['createdTime']), // "created" for transfers, "createdTime" for quotes
        isFinal: Boolean(expense.data?.transfer),
      };
    }
  }
};

export async function setTransferWiseExpenseAsProcessing({ host, expense, data, feesInHostCurrency, remoteUser }) {
  await expense.update({
    HostCollectiveId: host.id,
    data: { ...expense.data, ...data, feesInHostCurrency },
    onHold: false,
  });
  await expense.setProcessing(remoteUser.id);
  await expense.createActivity(activities.COLLECTIVE_EXPENSE_PROCESSING, remoteUser, {
    message: expense.data?.paymentOption?.formattedEstimatedDelivery
      ? `ETA: ${expense.data.paymentOption.formattedEstimatedDelivery}`
      : undefined,
    reference: expense.data?.transfer?.details?.reference,
    estimatedDelivery: expense.data?.quote?.paymentOption?.estimatedDelivery,
  });
  return expense;
}

/**
 * A soft lock on expenses, that works by adding a `isLocked` flag on expense's data
 */
const lockExpense = async <T>(id: number, callback: () => Promise<T>) => {
  // Lock expense
  await sequelize.transaction(async sqlTransaction => {
    const expense = await models.Expense.findByPk(id, { lock: true, transaction: sqlTransaction });

    if (!expense) {
      throw new NotFound('Expense not found');
    } else if (expense.data?.isLocked) {
      throw new Error('This expense is already been processed, please try again later');
    } else {
      return expense.update({ data: { ...expense.data, isLocked: true } }, { transaction: sqlTransaction });
    }
  });

  try {
    return await callback();
  } finally {
    // Unlock expense
    const expense = await models.Expense.findByPk(id);
    await expense!.update({ data: { ...expense!.data, isLocked: false } });
  }
};

type FeesArgs = {
  paymentProcessorFeeInCollectiveCurrency?: number;
  hostFeeInCollectiveCurrency?: number;
  platformFeeInCollectiveCurrency?: number;
};

/**
 * Estimates the fees for an expense
 */
export const getExpenseFees = async (
  expense: Expense,
  host: Collective,
  {
    fees = {},
    payoutMethod,
    useExistingWiseData = false,
  }: { fees?: FeesArgs; payoutMethod?: PayoutMethod | null; useExistingWiseData?: boolean },
): Promise<{
  feesInHostCurrency: {
    paymentProcessorFeeInHostCurrency: number;
    hostFeeInHostCurrency: number;
    platformFeeInHostCurrency: number;
  };
  feesInExpenseCurrency: {
    paymentProcessorFee?: number;
    hostFee?: number;
    platformFee?: number;
  };
  feesInCollectiveCurrency: FeesArgs;
}> => {
  const resultFees: FeesArgs = { ...fees };
  const feesInHostCurrency = {
    paymentProcessorFeeInHostCurrency: undefined as number,
    hostFeeInHostCurrency: undefined as number,
    platformFeeInHostCurrency: undefined as number,
  };

  if (!expense.collective) {
    expense.collective = (await models.Collective.findByPk(expense.CollectiveId))!;
  }

  const collectiveToHostFxRate = await getFxRate(expense.collective.currency, host.currency);
  const payoutMethodType = payoutMethod ? payoutMethod.type : expense.getPayoutMethodTypeFromLegacy();
  const collectiveToExpenseFxRate = await getFxRate(expense.collective.currency, expense.currency);

  if (payoutMethodType === PayoutMethodTypes.BANK_ACCOUNT) {
    const existingQuote = expense.data?.quote;
    const existingPaymentOption = existingQuote?.paymentOption;
    if (
      useExistingWiseData &&
      existingQuote &&
      existingQuote.sourceCurrency === host.currency &&
      existingQuote.targetCurrency === (payoutMethod!.data as BankAccountPayoutMethodData).currency &&
      existingPaymentOption
    ) {
      resultFees['paymentProcessorFeeInCollectiveCurrency'] = floatAmountToCents(
        existingPaymentOption.fee.total / collectiveToHostFxRate,
      );
    } else {
      const quote = await quoteExpense(expense);
      const paymentOption = quote!.paymentOption;
      if (!paymentOption) {
        throw new BadRequest(`Could not find available payment option for this transaction.`, null, quote);
      }
      // Quote is always in host currency
      resultFees['paymentProcessorFeeInCollectiveCurrency'] = floatAmountToCents(
        paymentOption.fee.total / collectiveToHostFxRate,
      );
    }
  } else if (payoutMethodType === PayoutMethodTypes.PAYPAL) {
    const paypalFeesInExpenseCurrency = await estimatePaypalPayoutFeeInExpenseCurrency(host, expense);
    resultFees['paymentProcessorFeeInCollectiveCurrency'] = roundCentsAmount(
      paypalFeesInExpenseCurrency / collectiveToExpenseFxRate,
      expense.collective.currency,
    );
  }

  // Build fees in host currency
  feesInHostCurrency.paymentProcessorFeeInHostCurrency = roundCentsAmount(
    collectiveToHostFxRate * (<number>resultFees['paymentProcessorFeeInCollectiveCurrency'] || 0),
    host.currency,
  );
  feesInHostCurrency.hostFeeInHostCurrency = roundCentsAmount(
    collectiveToHostFxRate * (<number>resultFees['hostFeeInCollectiveCurrency'] || 0),
    host.currency,
  );
  feesInHostCurrency.platformFeeInHostCurrency = roundCentsAmount(
    collectiveToHostFxRate * (<number>resultFees['platformFeeInCollectiveCurrency'] || 0),
    host.currency,
  );

  if (!resultFees['paymentProcessorFeeInCollectiveCurrency']) {
    resultFees['paymentProcessorFeeInCollectiveCurrency'] = 0;
  }

  // Build fees in expense currency
  let feesInExpenseCurrency;
  if (expense.currency === expense.collective.currency) {
    feesInExpenseCurrency = {
      paymentProcessorFee: resultFees['paymentProcessorFeeInCollectiveCurrency'],
      hostFee: resultFees['hostFeeInCollectiveCurrency'],
      platformFee: resultFees['platformFeeInCollectiveCurrency'],
    };
  } else {
    const applyCollectiveToExpenseFxRate = (amount: number | undefined) =>
      roundCentsAmount((amount || 0) * collectiveToExpenseFxRate, expense.currency);
    feesInExpenseCurrency = {
      paymentProcessorFee: applyCollectiveToExpenseFxRate(resultFees['paymentProcessorFeeInCollectiveCurrency']),
      hostFee: applyCollectiveToExpenseFxRate(resultFees['hostFeeInCollectiveCurrency']),
      platformFee: applyCollectiveToExpenseFxRate(resultFees['platformFeeInCollectiveCurrency']),
    };
  }

  return { feesInCollectiveCurrency: resultFees, feesInHostCurrency, feesInExpenseCurrency };
};

/**
 * Check if the collective balance is enough to pay the expense. Throws if not.
 */
export const checkHasBalanceToPayExpense = async (
  host: Collective | null,
  expense: Expense,
  payoutMethod: PayoutMethod | null | undefined,
  {
    forceManual = false,
    manualFees = {},
    useExistingWiseData = false,
    totalAmountPaidInHostCurrency = undefined,
    paymentProcessorFeeInHostCurrency = undefined,
  }: {
    forceManual?: boolean;
    manualFees?: FeesArgs;
    useExistingWiseData?: boolean;
    totalAmountPaidInHostCurrency?: number;
    paymentProcessorFeeInHostCurrency?: number;
  } = {},
) => {
  const payoutMethodType = payoutMethod ? payoutMethod.type : expense.getPayoutMethodTypeFromLegacy();
  const balanceInCollectiveCurrency = await expense.collective!.getBalanceWithBlockedFunds();
  const isSameCurrency = expense.currency === expense.collective!.currency;

  if (expense.feesPayer === 'PAYEE') {
    assert(
      ![ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING].includes(expense.type),
      'The payee cannot cover the fees on platform settlements',
    );
    assert(
      models.PayoutMethod.typeSupportsFeesPayer(payoutMethodType),
      'Putting the payment processor fees on the payee is only supported for bank accounts, manual payouts and stripe at the moment',
    );

    if (payoutMethodType !== PayoutMethodTypes.STRIPE) {
      assert(
        expense.currency === expense.collective!.currency,
        'Cannot put the payment processor fees on the payee when the expense currency is not the same as the collective currency',
      );
    }
  }

  if (forceManual) {
    assert(totalAmountPaidInHostCurrency! >= 0, 'Total amount paid must be positive');
    const collectiveToHostFxRate = await getFxRate(expense.collective!.currency, host!.currency);
    const balanceInHostCurrency = roundCentsAmount(
      balanceInCollectiveCurrency * collectiveToHostFxRate,
      host!.currency,
    );
    if (
      ![ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING].includes(expense.type) &&
      balanceInHostCurrency < totalAmountPaidInHostCurrency!
    ) {
      throw new Error(
        `Collective does not have enough funds to pay this expense. Current balance: ${formatCurrency(
          balanceInHostCurrency,
          host!.currency,
        )}, Expense amount: ${formatCurrency(totalAmountPaidInHostCurrency!, host!.currency)}`,
      );
    }
    return {
      feesInCollectiveCurrency: {},
      feesInHostCurrency: {
        paymentProcessorFeeInHostCurrency,
      },
      feesInExpenseCurrency: {},
    };
  }

  const exchangeStats =
    !isSameCurrency && (await models.UsdExchangeRate.getPairStats(expense.collective!.currency, expense.currency));

  // Ensure the collective has enough funds to pay the expense, with an error margin of 2σ (standard deviations) the exchange rate of past 5 days
  // to account for fluctuating rates. If no exchange rate is available, fallback to the 20% rule.
  const assertMinExpectedBalance = (amountToPayInExpenseCurrency: number, feesInExpenseCurrency?: number) => {
    let defaultErrorMessage = `Collective does not have enough funds ${
      feesInExpenseCurrency ? 'to cover for the fees of this payment method' : 'to pay this expense'
    }. Current balance: ${formatCurrency(
      balanceInCollectiveCurrency,
      expense.collective!.currency,
    )}, Expense amount: ${formatCurrency(expense.amount, expense.currency)}`;
    if (feesInExpenseCurrency) {
      defaultErrorMessage += `, Estimated ${payoutMethodType} fees: ${formatCurrency(
        feesInExpenseCurrency,
        expense.currency,
      )}`;
    }
    if (isSameCurrency) {
      if (balanceInCollectiveCurrency < amountToPayInExpenseCurrency) {
        throw new ValidationFailed(`${defaultErrorMessage}.`);
      }
    } else if (isNumber((exchangeStats as Exclude<typeof exchangeStats, false>)?.latestRate)) {
      const rate =
        (exchangeStats as Exclude<typeof exchangeStats, false>).latestRate -
        (exchangeStats as Exclude<typeof exchangeStats, false>).stddev * 2;
      const safeAmount = roundCentsAmount(amountToPayInExpenseCurrency / rate, expense.collective!.currency);
      if (balanceInCollectiveCurrency < safeAmount) {
        throw new ValidationFailed(
          `${defaultErrorMessage}. For expenses submitted in a different currency than the collective, an error margin is applied to accommodate for fluctuations. The maximum amount that can be paid is ${formatCurrency(
            roundCentsAmount(balanceInCollectiveCurrency * rate, expense.currency),
            expense.currency,
          )}.`,
        );
      }
    } else {
      const safeAmount = roundCentsAmount(amountToPayInExpenseCurrency * 1.2, expense.collective!.currency);
      if (balanceInCollectiveCurrency < safeAmount) {
        throw new ValidationFailed(
          `${defaultErrorMessage}. For expenses submitted in a different currency than the collective, an error margin is applied to accommodate for fluctuations. The maximum amount that can be paid is ${formatCurrency(
            roundCentsAmount(balanceInCollectiveCurrency / 1.2, expense.collective!.currency),
            expense.collective!.currency,
          )}.`,
        );
      }
    }
  };

  if (![ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING].includes(expense.type)) {
    // Check base balance before fees
    assertMinExpectedBalance(expense.amount);
  }

  const { feesInHostCurrency, feesInCollectiveCurrency, feesInExpenseCurrency } = await getExpenseFees(expense, host!, {
    fees: manualFees,
    payoutMethod,
    useExistingWiseData,
  });

  // Estimate the total amount to pay from the collective, based on who's supposed to pay the fee
  let totalAmountToPay;
  if (expense.feesPayer === 'COLLECTIVE') {
    totalAmountToPay = expense.amount + feesInExpenseCurrency.paymentProcessorFee!;
  } else if (expense.feesPayer === 'PAYEE') {
    totalAmountToPay = expense.amount; // Ignore the fee as it will be deduced from the payee
  } else {
    throw new Error(`Expense fee payer "${expense.feesPayer}" not supported yet`);
  }

  if (![ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING].includes(expense.type)) {
    // Ensure the collective has enough funds to cover the fees for this expense, with an error margin of 20% of the expense amount
    // to account for fluctuating rates. Example: to pay for a $100 expense in euros, the collective needs to have at least $120.
    assertMinExpectedBalance(totalAmountToPay, feesInExpenseCurrency.paymentProcessorFee);
  }

  return { feesInCollectiveCurrency, feesInExpenseCurrency, feesInHostCurrency, totalAmountToPay };
};

type PayExpenseArgs = {
  id: number;
  forceManual?: boolean;
  feesPayer?: 'COLLECTIVE' | 'PAYEE'; // Defaults to COLLECTIVE
  paymentProcessorFeeInHostCurrency?: number; // Defaults to 0
  totalAmountPaidInHostCurrency?: number;
  transferDetails?: CreateTransfer['details'];
  paymentMethodService?: PAYMENT_METHOD_SERVICE;
  clearedAt?: Date;
  balanceAccountingCategory?: { id: string };
};

/**
 * Pay an expense based on the payout method defined in the Expense object
 * @PRE: fees { id, paymentProcessorFeeInCollectiveCurrency, hostFeeInCollectiveCurrency, platformFeeInCollectiveCurrency }
 * Note: some payout methods like PayPal will automatically define `paymentProcessorFeeInCollectiveCurrency`
 */
export async function payExpense(req: express.Request, args: PayExpenseArgs): Promise<Expense> {
  const { remoteUser } = req;
  const expenseId = args.id;
  const forceManual = Boolean(args.forceManual);

  if (!remoteUser) {
    throw new Unauthorized('You need to be logged in to pay an expense');
  } else if (!canUseFeature(remoteUser, FEATURE.USE_EXPENSES)) {
    throw new FeatureNotAllowedForUser();
  }

  const expense = await lockExpense(args.id, async () => {
    const expense = await models.Expense.findByPk(expenseId, {
      include: [
        { model: models.Collective, as: 'collective' },
        { model: models.Collective, as: 'fromCollective' },
      ],
    });
    if (!expense) {
      throw new NotFound('Expense not found');
    }
    if (expense.status === ExpenseStatus.PAID) {
      throw new Forbidden('Expense has already been paid');
    }
    if (expense.status === ExpenseStatus.PROCESSING) {
      throw new Forbidden(
        'Expense is currently being processed, this means someone already started the payment process',
      );
    }
    if (
      expense.status !== ExpenseStatus.APPROVED &&
      // Allow errored expenses to be marked as paid
      expense.status !== ExpenseStatus.ERROR
    ) {
      throw new Forbidden(`Expense needs to be approved. Current status of the expense: ${expense.status}.`);
    }

    const permissionFn = forceManual ? canMarkAsPaid : canPayExpense;
    if (!(await permissionFn(req, expense))) {
      throw new Forbidden("You don't have permission to pay this expense");
    }

    await checkHasNoRecordedPayment(expense);

    const host = await getPayingHost(req, expense);
    if (expense.currency !== expense.collective!.currency && !hasMultiCurrency(expense.collective!, host)) {
      throw new Forbidden('Multi-currency expenses are not enabled for this collective');
    }

    if (expense.legacyPayoutMethod === 'donation') {
      throw new Error('"In kind" donations are not supported anymore');
    }

    // Update the feesPayer right away because the rest of the process (i.e create transactions) depends on this
    if (args.feesPayer && args.feesPayer !== expense.feesPayer) {
      await expense.update({ feesPayer: args.feesPayer });
    }

    const totalAmountPaidInHostCurrency = args.totalAmountPaidInHostCurrency;
    const paymentProcessorFeeInHostCurrency = args.paymentProcessorFeeInHostCurrency || 0;
    const payoutMethod = await expense.getPayoutMethod();
    const payoutMethodType = payoutMethod ? payoutMethod.type : expense.getPayoutMethodTypeFromLegacy();
    const { feesInHostCurrency } = await checkHasBalanceToPayExpense(host, expense, payoutMethod, {
      forceManual,
      totalAmountPaidInHostCurrency,
      paymentProcessorFeeInHostCurrency,
      manualFees: <FeesArgs>(
        pick(args, [
          'paymentProcessorFeeInCollectiveCurrency',
          'hostFeeInCollectiveCurrency',
          'platformFeeInCollectiveCurrency',
        ])
      ),
    });

    // Paying a payee on the Open Collective balance has its own same-host check below
    if (forceManual || payoutMethodType !== PayoutMethodTypes.ACCOUNT_BALANCE) {
      await checkPayoutMethodForHostedPayee(req, host, expense.fromCollective, payoutMethod);
    }
    // Recorded by hand: `forceManual` and the legacy manual/other payouts below
    if (
      forceManual ||
      ![PayoutMethodTypes.PAYPAL, PayoutMethodTypes.BANK_ACCOUNT, PayoutMethodTypes.ACCOUNT_BALANCE].includes(
        payoutMethodType,
      )
    ) {
      await checkCanRecordManualPaymentToPayee(req, host, expense.fromCollective);
    }

    // 2FA for payouts
    const isTwoFactorAuthenticationRequiredForPayoutMethod = [
      PayoutMethodTypes.PAYPAL,
      PayoutMethodTypes.BANK_ACCOUNT,
    ].includes(payoutMethodType);
    const countedTowards2FARollingLimit = await enforcePayout2FA(req, host, expense, {
      isAutomatedPayout: isTwoFactorAuthenticationRequiredForPayoutMethod && !forceManual,
    });

    let balanceAccountingCategory = null;

    try {
      // Checked here rather than before the `try`, so that an invalid category releases the 2FA rolling limit
      if (args.balanceAccountingCategory) {
        balanceAccountingCategory = await fetchAccountingCategoryWithReference(args.balanceAccountingCategory, {
          throwIfMissing: true,
          loaders: req.loaders,
        });
        checkIsValidBalanceAccountingCategory(balanceAccountingCategory, host);
      }

      if (forceManual) {
        const paymentMethod = args.paymentMethodService
          ? await host!.findOrCreatePaymentMethod(args.paymentMethodService, PAYMENT_METHOD_TYPE.MANUAL)
          : null;
        await expense.update({
          PaymentMethodId: paymentMethod?.id || null,
          ...(balanceAccountingCategory ? { BalanceAccountingCategoryId: balanceAccountingCategory.id } : {}),
        });
        await createTransactionsForManuallyPaidExpense(
          host,
          expense,
          paymentProcessorFeeInHostCurrency,
          totalAmountPaidInHostCurrency!,
          { clearedAt: args.clearedAt },
        );
        await expense.update({
          // Remove all fields related to a previous automatic payment
          data: omit(expense.data, ['transfer', 'quote', 'fund', 'recipient', 'paymentOption'], PAYOUT_BATCH_DATA_KEYS),
        });
      } else if (payoutMethodType === PayoutMethodTypes.PAYPAL) {
        await checkFeatureAccess(host, FEATURE.PAYPAL_PAYOUTS, { loaders: req.loaders });

        throw new BadRequest(
          'To pay via PayPal, please use "Schedule for Payment" instead of "Pay". PayPal Adaptive (instant payment) has been discontinued. See: https://documentation.opencollective.com/fiscal-hosts/expense-payment/paying-expenses-with-paypal',
        );
      } else if (payoutMethodType === PayoutMethodTypes.BANK_ACCOUNT) {
        if (host!.settings?.transferwise?.ott === true) {
          throw new Error('You cannot pay this expense directly without Scheduling it for payment first.');
        }
        await checkFeatureAccess(host, FEATURE.TRANSFERWISE, { loaders: req.loaders });

        const connectedAccount = await host!.getAccountForPaymentProvider(Service.TRANSFERWISE, {
          CreatedByUserId: remoteUser.id,
          fallbackToNonUserAccount: true,
        });
        await applyBalanceAccountingCategoryFromConnectedAccount(expense, connectedAccount);

        const data = await paymentProviders.transferwise.payExpense(
          connectedAccount!,
          payoutMethod,
          expense,
          undefined,
          args.transferDetails,
        );

        // Early return, Webhook will mark expense as Paid when the transaction completes. This is not awaited, so an
        // error here does not reach the `catch` below: the transfer is created, its amount must stay counted towards
        // the 2FA rolling limit.
        return setTransferWiseExpenseAsProcessing({
          host,
          expense,
          data,
          feesInHostCurrency,
          remoteUser,
        });
      } else if (payoutMethodType === PayoutMethodTypes.ACCOUNT_BALANCE) {
        const payee = expense.fromCollective;
        const payeeHost = await payee!.getHostCollective({ loaders: req.loaders });
        if (!payeeHost) {
          throw new Error('The payee needs to have an Host to able to be paid on its Open Collective balance.');
        }
        if (host!.id !== payeeHost.id) {
          throw new Error(
            'The payee needs to be on the same Host than the payer to be paid on its Open Collective balance.',
          );
        }
        // This will detect that payoutMethodType=ACCOUNT_BALANCE and set service=opencollective AND type=collective
        await expense.setAndSavePaymentMethodIfMissing();
        await createTransactionsFromPaidExpense(host, expense, feesInHostCurrency, 'auto', {
          clearedAt: args.clearedAt,
        });
      } else if (expense.legacyPayoutMethod === 'manual' || expense.legacyPayoutMethod === 'other') {
        const paymentMethod = args.paymentMethodService
          ? await host!.findOrCreatePaymentMethod(args.paymentMethodService, PAYMENT_METHOD_TYPE.MANUAL)
          : null;
        await expense.update({
          PaymentMethodId: paymentMethod?.id || null,
          ...(balanceAccountingCategory ? { BalanceAccountingCategoryId: balanceAccountingCategory.id } : {}),
        });

        // Hotfix for missing payment processor fees with manual payouts; we should consolidate this with the
        // `forceManual` flag case above, as they end up doing the same thing.
        feesInHostCurrency.paymentProcessorFeeInHostCurrency =
          feesInHostCurrency.paymentProcessorFeeInHostCurrency || args.paymentProcessorFeeInHostCurrency || 0;

        await createTransactionsFromPaidExpense(host, expense, feesInHostCurrency, 'auto', {
          clearedAt: args.clearedAt,
        });
      }
    } catch (error) {
      // The payment failed: its amount does not count towards the rolling limit
      await releaseExpensePayout2FALimit(req, countedTowards2FARollingLimit);

      throw error;
    }

    // Mark Expense as Paid, create activity and send notifications
    await expense.markAsPaid({ user: remoteUser, isManualPayout: true, paidAt: args.clearedAt || new Date() });
    return expense;
  });

  return expense;
}

export async function markExpenseAsUnpaid(
  req: express.Request,
  expenseId: number,
  shouldRefundPaymentProcessorFee: boolean,
  markAsUnPaidStatus: ExpenseStatus.APPROVED | ExpenseStatus.ERROR | ExpenseStatus.INCOMPLETE = ExpenseStatus.APPROVED,
): Promise<Expense> {
  const newExpenseStatus = markAsUnPaidStatus || ExpenseStatus.APPROVED;

  const { remoteUser } = req;
  const { expense, transaction } = await lockExpense(expenseId, async () => {
    if (!remoteUser) {
      throw new Unauthorized('You need to be logged in to unpay an expense');
    } else if (!canUseFeature(remoteUser, FEATURE.USE_EXPENSES)) {
      throw new FeatureNotAllowedForUser();
    }

    const expense = await models.Expense.findByPk(expenseId, {
      include: [
        { model: models.Collective, as: 'collective' },
        { model: models.User, as: 'User' },
        { model: models.PayoutMethod },
      ],
    });

    if (!expense) {
      throw new NotFound('No expense found');
    }

    if (!(await canMarkAsUnpaid(req, expense))) {
      throw new Forbidden("You don't have permission to mark this expense as unpaid");
    }

    if (expense.status !== ExpenseStatus.PAID) {
      throw new Forbidden('Expense has not been paid yet');
    }

    const transaction = await models.Transaction.findOne({
      where: {
        ExpenseId: expenseId,
        RefundTransactionId: null,
        kind: TransactionKind.EXPENSE,
        isRefund: false,
      },
      include: [{ model: models.Expense }],
    });

    // The refund debits the payee on the host recorded on its credit, even if the payee has moved since
    const payeeCredit =
      transaction?.type === 'CREDIT' ? transaction : await transaction?.getRelatedTransaction({ type: 'CREDIT' });
    if (
      payeeCredit?.HostCollectiveId &&
      payeeCredit.HostCollectiveId !== payeeCredit.CollectiveId &&
      !(req.remoteUser?.isRoot() && checkScope(req, 'root')) &&
      payeeCredit.HostCollectiveId !== (await loadHostForExpense(req, expense))?.id
    ) {
      throw new Forbidden(
        'This expense was paid to a payee hosted by another fiscal host: contact support to mark it as unpaid.',
      );
    }

    // Load payment processor fee amount, either from the column or from the related transaction
    let refundedPaymentProcessorFeeAmount = 0;
    if (shouldRefundPaymentProcessorFee) {
      refundedPaymentProcessorFeeAmount = transaction.paymentProcessorFeeInHostCurrency;
      if (!refundedPaymentProcessorFeeAmount) {
        refundedPaymentProcessorFeeAmount = Math.abs(
          (await transaction.getPaymentProcessorFeeTransaction().then(t => t?.amountInHostCurrency)) || 0,
        );
      }
    }

    await createRefundTransaction(transaction, refundedPaymentProcessorFeeAmount, null, expense.User);

    const data = omit(expense.data, PAYOUT_BATCH_DATA_KEYS);
    await expense.update({ status: newExpenseStatus, lastEditedById: remoteUser.id, PaymentMethodId: null, data });
    return { expense, transaction };
  });

  await expense.createActivity(activities.COLLECTIVE_EXPENSE_MARKED_AS_UNPAID, remoteUser, {
    ledgerTransaction: transaction,
  });

  if (newExpenseStatus === ExpenseStatus.INCOMPLETE) {
    await expense.createActivity(activities.COLLECTIVE_EXPENSE_MARKED_AS_INCOMPLETE, req.remoteUser);
  }
  return expense;
}

export async function quoteExpense(expense_: Pick<Expense, 'id'>) {
  const expense = await models.Expense.findByPk(expense_.id, {
    include: [
      { model: models.Collective, as: 'collective' },
      { model: models.Collective, as: 'fromCollective' },
    ],
  });
  const payoutMethod = await expense!.getPayoutMethod();
  const payoutMethodType = payoutMethod ? payoutMethod.type : expense!.getPayoutMethodTypeFromLegacy();

  const host = await expense!.collective!.getHostCollective();
  if (!host) {
    throw new Error(
      expense!.collective!.deactivatedAt
        ? `@${expense!.collective!.slug} has been archived`
        : `Host not found for account @${expense!.collective!.slug}`,
    );
  }

  if (payoutMethodType === PayoutMethodTypes.BANK_ACCOUNT) {
    const connectedAccount = await host.getAccountForPaymentProvider(Service.TRANSFERWISE);

    const recipientId =
      // Check if the recipient is the same as the one in the expense
      get(expense!.data, 'recipient.payoutMethodId') === payoutMethod.id &&
      // Ignore recipient for BRL and NPR to avoid the missing Transfer Nature error
      !['BRL', 'NPR'].includes((payoutMethod.data as BankAccountPayoutMethodData)?.currency)
        ? expense!.data.recipient?.id
        : undefined;

    const quote = await paymentProviders.transferwise.quoteExpense(
      connectedAccount!,
      payoutMethod,
      expense!,
      recipientId,
    );
    return quote;
  }
}

const { WISE, PAYPAL, OPENCOLLECTIVE } = CurrencyExchangeRateSourceTypeEnum;

export const getExpenseAmountInDifferentCurrency = async (
  expense: Expense,
  toCurrency: SupportedCurrency,
  req: Express.Request,
) => {
  // Small helper to quickly generate an Amount object with fxRate
  const buildAmount = (
    fxRatePercentage: number,
    fxRateSource: CurrencyExchangeRateSourceTypeEnum,
    isApproximate: boolean,
    date: Date | null = expense.createdAt,
  ) => ({
    value: roundCentsAmount(expense.amount * fxRatePercentage, toCurrency),
    currency: toCurrency,
    exchangeRate: {
      value: fxRatePercentage,
      source: fxRateSource,
      fromCurrency: expense.currency,
      toCurrency: toCurrency,
      date: date || expense.createdAt,
      isApproximate,
    },
  });

  // Simple case: no conversion needed
  if (toCurrency === expense.currency) {
    return { value: expense.amount, currency: expense.currency, exchangeRate: null };
  }

  // TODO: Can we retrieve something for virtual cards?
  if (expense.status === 'PAID') {
    const transactions = await req.loaders.Transaction.byExpenseId.load(expense.id);
    const transaction = transactions.find(
      t => t.kind === TransactionKind.EXPENSE && t.isRefund === false && t.type === 'CREDIT',
    );
    // If requested currency matches the Host, return the precise amount in which the expense was accounted for.
    if (transaction && transaction.hostCurrency === toCurrency) {
      return {
        value: transaction.amountInHostCurrency,
        currency: transaction.hostCurrency,
        exchangeRate: null,
      };
    }
    const result = await req.loaders.Expense.expenseToHostTransactionFxRateLoader.load(expense.id);
    // If collective changed their currency since the expense was paid, we can't rely on transaction.currency
    if (!isNil(result?.rate) && (!expense.collective || expense.collective.currency === result.currency)) {
      // `result.rate` converts the expense currency to the host currency: use it as-is only for the host currency,
      // and go through the recorded collective -> host rate for the collective currency.
      const debit = transactions.find(
        t => t.kind === TransactionKind.EXPENSE && t.isRefund === false && t.type === 'DEBIT',
      );
      if (debit?.hostCurrency === toCurrency) {
        return buildAmount(result.rate, OPENCOLLECTIVE, false, expense.createdAt);
      } else if (debit?.currency === toCurrency && debit!.hostCurrencyFxRate) {
        return buildAmount(result.rate / debit!.hostCurrencyFxRate, OPENCOLLECTIVE, false, expense.createdAt);
      }
    }
  }

  // Retrieve existing FX rate based from payment provider payload (for already paid or quoted stuff)
  const payoutMethod = expense.PayoutMethodId && (await req.loaders.PayoutMethod.byId.load(expense.PayoutMethodId));
  if (payoutMethod) {
    if (payoutMethod.type === PayoutMethodTypes.BANK_ACCOUNT) {
      const wiseFxRateInfo = getWiseFxRateInfoFromExpenseData(expense, expense.currency, toCurrency);
      if (wiseFxRateInfo) {
        return buildAmount(wiseFxRateInfo.value, WISE, !wiseFxRateInfo.isFinal, wiseFxRateInfo.date);
      }
    } else if (payoutMethod.type === PayoutMethodTypes.PAYPAL) {
      const currencyConversion = expense.data?.['currency_conversion'] as
        { from_amount: { currency: string }; to_amount: { currency: string }; exchange_rate: string } | undefined;
      if (currencyConversion) {
        const fxRate = matchFxRateWithCurrency(
          expense.currency,
          toCurrency,
          currencyConversion['from_amount']['currency'],
          currencyConversion['to_amount']['currency'],
          parseFloat(currencyConversion['exchange_rate']),
        );

        if (fxRate) {
          const date = expense.data?.time_processed ? new Date(expense.data.time_processed) : null;
          return buildAmount(fxRate, PAYPAL, false, date);
        }
      }
    }
  }

  // Fallback on internal system
  const fxRate = await req.loaders.CurrencyExchangeRate.fxRate.load({ fromCurrency: expense.currency, toCurrency });
  return buildAmount(fxRate, OPENCOLLECTIVE, true);
};

/**
 * DANGER: This function needs pre-authorization and permissions checks
 * Move expenses to destination account
 * @param expenses the list of models.Expense, with the collective association preloaded
 */
export const moveExpenses = async (
  req: express.Request,
  expenses: Expense[],
  destinationAccount: Collective,
  { resetApproval = false }: { resetApproval?: boolean } = {},
) => {
  if (!expenses.length) {
    return [];
  } else if (destinationAccount.type === CollectiveType.USER) {
    throw new ValidationFailed('The "destinationAccount" must not be an USER account');
  }

  await assertNotBlockedByHostForRequester(
    destinationAccount.HostCollectiveId,
    { accounts: [destinationAccount] },
    req,
  );

  // -- Move expenses --
  const expenseIds: number[] = uniq(expenses.map(expense => expense.id));
  const recurringExpenseIds: number[] = uniq(expenses.map(expense => expense.RecurringExpenseId).filter(Boolean));
  const result = await sequelize.transaction(async dbTransaction => {
    for (const expense of expenses) {
      const lockedExpense = await models.Expense.findByPk(expense.id, { lock: true, transaction: dbTransaction });
      assertExpenseStatusUnchanged(lockedExpense, expense.status);
      assertExpenseContentUnchanged(lockedExpense!, expense);
    }

    const associatedTransactionsCount = await models.Transaction.count({
      where: { ExpenseId: expenseIds },
      transaction: dbTransaction,
    });

    if (associatedTransactionsCount > 0) {
      throw new ValidationFailed('Cannot move expenses with associated transactions');
    }

    // Moving associated models
    const [, updatedExpenses] = await models.Expense.update(
      { CollectiveId: destinationAccount.id, ...(resetApproval && { status: ExpenseStatus.PENDING }) },
      {
        transaction: dbTransaction,
        returning: true,
        where: { id: expenseIds },
        hooks: false,
      },
    );

    await models.Comment.update(
      { CollectiveId: destinationAccount.id },
      {
        transaction: dbTransaction,
        where: { ExpenseId: expenseIds },
        hooks: false,
      },
    );

    await models.Activity.update(
      { CollectiveId: destinationAccount.id },
      {
        transaction: dbTransaction,
        where: { ExpenseId: expenseIds },
        hooks: false,
      },
    );

    if (recurringExpenseIds.length) {
      await models.RecurringExpense.update(
        { CollectiveId: destinationAccount.id },
        {
          transaction: dbTransaction,
          where: { id: recurringExpenseIds },
          hooks: false,
        },
      );
    }

    // Record the individual activities for moving the expenses
    await models.Activity.bulkCreate(
      updatedExpenses.map(expense => {
        const originalExpense = find(expenses, { id: expense.id });
        return {
          type: ActivityTypes.COLLECTIVE_EXPENSE_MOVED,
          UserId: req.remoteUser!.id,
          UserTokenId: req.userToken?.id,
          FromCollectiveId: originalExpense!.collective!.id,
          CollectiveId: destinationAccount.id,
          HostCollectiveId: destinationAccount.HostCollectiveId,
          ExpenseId: expense.id,
          data: {
            expense: expense.info,
            movedFromCollective: originalExpense!.collective!.info,
            collective: destinationAccount.info,
          },
        };
      }),
      {
        transaction: dbTransaction,
        hooks: false, // Hooks are not playing well with `bulkCreate`, and we don't need to send any email here anyway
      },
    );

    return updatedExpenses;
  });

  return result;
};

export async function holdExpense(req: express.Request, expense: Expense): Promise<Expense> {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to pay an expense');
  } else if (!(await canPutOnHold(req, expense))) {
    throw new FeatureNotAllowedForUser();
  }

  await expense.update({ lastEditedById: req.remoteUser.id, onHold: true });
  await expense.createActivity(activities.COLLECTIVE_EXPENSE_PUT_ON_HOLD, req.remoteUser);
  return expense;
}

export async function releaseExpense(req: express.Request, expense: Expense): Promise<Expense> {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to pay an expense');
  } else if (!(await canReleaseHold(req, expense))) {
    throw new FeatureNotAllowedForUser();
  }

  await expense.update({ lastEditedById: req.remoteUser.id, onHold: false });
  await expense.createActivity(activities.COLLECTIVE_EXPENSE_RELEASED_FROM_HOLD, req.remoteUser);
  return expense;
}
