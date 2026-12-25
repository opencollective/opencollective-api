/* eslint-disable camelcase */
import assert from 'assert';

import { isMemberOfTheEuropeanUnion } from '@opencollective/taxes';
import config from 'config';
import express from 'express';
import {
  cloneDeep,
  compact,
  difference,
  find,
  get,
  has,
  isEqual,
  isUndefined,
  omit,
  omitBy,
  pick,
  random,
  round,
  set,
  sortBy,
  split,
  toLower,
  uniq,
} from 'lodash';
import moment from 'moment';
import { v4 as uuid } from 'uuid';

import activities from '../../constants/activities';
import { Service } from '../../constants/connected-account';
import { SupportedCurrency } from '../../constants/currencies';
import status from '../../constants/expense-status';
import FEATURE from '../../constants/feature';
import { Forbidden, TransferwiseError, ValidationFailed } from '../../graphql/errors';
import { applyBalanceAccountingCategoryFromConnectedAccount } from '../../lib/accounting/categorization/balance-accounts';
import cache, { sessionCache } from '../../lib/cache';
import { centsAmountToFloat, getFxRate } from '../../lib/currency';
import logger from '../../lib/logger';
import { safeJsonStringify, sanitizeObjectForJSON } from '../../lib/safe-json-stringify';
import { reportErrorToSentry } from '../../lib/sentry';
import {
  mapErrorToType,
  MetricEvent,
  MetricFlow,
  MetricProvider,
  recordPaymentOutcome,
} from '../../lib/sentry/metrics';
import * as transferwise from '../../lib/transferwise';
import {
  normalizeWiseId,
  normalizeWiseIdList,
  safeLegacyNumericWiseId,
  type WiseId,
  wiseIdListIncludes,
  wiseIdsEqual,
} from '../../lib/wise-id';
import { Collective, ConnectedAccount, Expense, Op, PayoutMethod, sequelize, User } from '../../models';
import {
  BalanceV4,
  BatchGroup,
  ExpenseDataQuoteV2,
  ExpenseDataQuoteV3,
  QuoteV2PaymentOption,
  QuoteV3,
  QuoteV3PaymentOption,
  RecipientAccount,
  TransactionRequiredFieldsGroup,
  TransactionRequirementsType,
  Transfer,
  TransferwiseErrorObject,
  Webhook,
} from '../../types/transferwise';
import { hashObject, validateRedirectUrl } from '../utils';

import { handleTransferStateChange } from './webhook';

const PROVIDER_NAME = Service.TRANSFERWISE;

const splitCSV = (string: string) => compact(split(string, /,\s*/));

const blockedCountries = splitCSV(config.transferwise.blockedCountries);
const blockedCurrencies = splitCSV(config.transferwise.blockedCurrencies);
const blockedCurrenciesForBusinessProfiles = splitCSV(config.transferwise.blockedCurrenciesForBusinessProfiles);
const blockedCurrenciesForNonProfits = splitCSV(config.transferwise.blockedCurrenciesForNonProfits);
const recipientTypesBlockedForBusinessProfiles = splitCSV(config.transferwise.recipientTypesBlockedForBusinessProfiles);

/**
 * Rebuilds the legacy connected-account hash (computed from JavaScript numbers) for rows created
 * before identifiers were carried as exact strings.
 *
 * `numericFields` lists the identifier keys that used to be numbers; every other key is passed
 * through unchanged. Returns `undefined` unless all identifier values can be represented as safe
 * integers, so rounding can never make adjacent Int64 ids collide. The resulting object preserves
 * the original key order so the fingerprint matches the historical `hashObject` call.
 */
function buildLegacyNumericHash(fields: Record<string, unknown>, numericFields: string[]): string | undefined {
  const legacyFields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (numericFields.includes(key)) {
      const numeric = safeLegacyNumericWiseId(value);
      if (numeric === undefined) {
        return undefined;
      }
      legacyFields[key] = numeric;
    } else {
      legacyFields[key] = value;
    }
  }
  return hashObject(legacyFields);
}

async function populateProfileId(connectedAccount: ConnectedAccount, profileId: WiseId): Promise<void> {
  if (!connectedAccount.data?.id) {
    const profiles = await transferwise.getProfiles(connectedAccount);
    const personalProfile = profiles.find(p => p.type === 'PERSONAL');
    // Wise does not guarantee that an account has a personal profile (e.g. a business-only
    // account): fail with a clear error rather than crashing on `personalProfile.userId`.
    assert(personalProfile, `Could not find a personal Wise profile for connected account ${connectedAccount.id}`);
    const businessProfile = profiles.find(p => wiseIdsEqual(p.id, profileId));
    if (businessProfile) {
      // Use the exact canonical identifiers so adjacent ids above `Number.MAX_SAFE_INTEGER` never
      // collide through a rounded JavaScript number.
      const hash = hashObject({
        profileId: normalizeWiseId(businessProfile.id),
        service: PROVIDER_NAME,
        userId: normalizeWiseId(personalProfile.userId),
      });
      const isOwner = businessProfile.type === 'BUSINESS' && businessProfile.companyRole === 'OWNER';
      await connectedAccount.update({
        data: { ...connectedAccount.data, ...businessProfile, personalProfile },
        hash,
        settings: { isOwner, userId: personalProfile.userId },
      });
    } else {
      throw new Error(`Could not find a Wise profile for connected account ${connectedAccount.id}`);
    }
  }
}

async function getTemporaryQuote(
  connectedAccount: ConnectedAccount,
  payoutMethod: PayoutMethod,
  expense: Expense,
): Promise<QuoteV3> {
  expense.collective = expense.collective || (await Collective.findByPk(expense.CollectiveId))!;
  expense.host = expense.host || (await expense.collective.getHostCollective())!;
  const rate = await getFxRate(expense.currency, expense.host.currency);
  return await transferwise.getTemporaryQuote(connectedAccount, {
    sourceCurrency: expense.host.currency,
    targetCurrency: (<RecipientAccount>payoutMethod.data).currency,
    sourceAmount: centsAmountToFloat(expense.amount * rate),
  });
}

async function createRecipient(
  connectedAccount: ConnectedAccount,
  payoutMethod: PayoutMethod,
): Promise<RecipientAccount & { payoutMethodId: number; payoutMethodUpdatedAt: string }> {
  const recipient = await transferwise.createRecipientAccount(connectedAccount, {
    ...(<RecipientAccount>payoutMethod.data),
  });

  return { ...recipient, payoutMethodId: payoutMethod.id, payoutMethodUpdatedAt: payoutMethod.updatedAt.toISOString() };
}

/** Uses the recipient saved on the expense, unless its payout method was replaced or edited since then */
async function getOrCreateRecipient(
  connectedAccount: ConnectedAccount,
  payoutMethod: PayoutMethod,
  expense: Expense,
): Promise<RecipientAccount> {
  return get(expense.data, 'recipient.payoutMethodId') === payoutMethod.id &&
    get(expense.data, 'recipient.payoutMethodUpdatedAt') === payoutMethod.updatedAt.toISOString()
    ? (expense.data.recipient as RecipientAccount)
    : createRecipient(connectedAccount, payoutMethod);
}

async function quoteExpense(
  connectedAccount: ConnectedAccount,
  payoutMethod: PayoutMethod,
  expense: Expense,
  targetAccount?: WiseId,
  transferNature?: string,
): Promise<ExpenseDataQuoteV3 | ExpenseDataQuoteV2> {
  const existingQuote = expense.data?.quote;
  const isExistingQuoteValid =
    expense.feesPayer !== 'PAYEE' &&
    transferNature === undefined &&
    existingQuote &&
    // We want a paymentOption to be there
    existingQuote['paymentOption'] &&
    // We cannot use quotes that don't have a valid paymentOption
    existingQuote['paymentOption'].disabled === false &&
    // Make sure this is not a temporoary quote and it points to the correct Target Account
    'targetAccount' in existingQuote &&
    wiseIdsEqual(existingQuote.targetAccount, expense.data.recipient?.id) &&
    (targetAccount === undefined || wiseIdsEqual(existingQuote.targetAccount, targetAccount)) &&
    // The expense may have changed since the quote
    existingQuote.expenseAmount === expense.amount &&
    existingQuote.expenseCurrency === expense.currency &&
    // We can not reuse quotes if a Transfer was already created
    !expense.data.transfer &&
    // Only reuse quotes that remain valid for at least another 60 seconds
    moment.utc().add(60, 'seconds').isBefore(existingQuote['expirationTime']);
  if (isExistingQuoteValid) {
    logger.debug(`quoteExpense(): reusing existing quote...`);
    return <ExpenseDataQuoteV3 | ExpenseDataQuoteV2>existingQuote;
  }

  expense.collective = expense.collective || (await Collective.findByPk(expense.CollectiveId))!;
  expense.host = expense.host || (await expense.collective.getHostCollective())!;
  const targetCurrency = (<RecipientAccount>payoutMethod.data).currency;
  const quoteParams = {
    profileId: normalizeWiseId(connectedAccount.data.id),
    // Attention: sourceCurrency must always be the host currency, we count with this when persisting the Processor Payment Fee
    sourceCurrency: expense.host.currency,
    targetCurrency,
    ...omitBy<Partial<Parameters<typeof transferwise.createQuote>[1]>>(
      {
        targetAccount,
        paymentMetadata: transferNature ? { transferNature } : undefined,
      },
      isUndefined,
    ),
  };

  let expenseToPayoutMethodExchangeRate: number | null = null;
  if (expense.feesPayer === 'PAYEE') {
    // Customizing the fee payer is not allowed for multi-currency expenses. See `getCanCustomizeFeesPayer`.
    assert(
      expense.host.currency === expense.currency,
      'For expenses where fees are covered by the payee, the host currency must be the same as the expense currency',
    );
    quoteParams['sourceAmount'] = expense.amount / 100;
  } else {
    assert(
      expense.collective.currency === expense.host.currency || expense.currency === expense.collective.currency,
      'The host currency must be the same as the collective currency, or the expense currency must match the collective currency',
    );
    const targetAmount = expense.amount;
    // Convert Expense amount to targetCurrency
    if (targetCurrency !== expense.currency) {
      const [wiseRate] = await transferwise.getExchangeRates(connectedAccount, expense.currency, targetCurrency);
      expenseToPayoutMethodExchangeRate = wiseRate.rate;
      quoteParams['targetAmount'] = centsAmountToFloat(targetAmount * expenseToPayoutMethodExchangeRate);
    } else {
      expenseToPayoutMethodExchangeRate = 1;
      quoteParams['targetAmount'] = centsAmountToFloat(targetAmount)!;
    }
  }

  const quote = await transferwise.createQuote(connectedAccount, quoteParams);
  const paymentOption = quote.paymentOptions.find(p => p.payIn === 'BALANCE' && p.payOut === quote.payOut);
  const expenseDataQuote = {
    ...omit(quote, ['paymentOptions']),
    paymentOption,
    expenseAmount: expense.amount,
    expenseCurrency: expense.currency,
  };
  await expense.update({ data: { ...expense.data, quote: expenseDataQuote, expenseToPayoutMethodExchangeRate } });
  return expenseDataQuote;
}

async function validateTransferRequirements(
  connectedAccount: ConnectedAccount,
  payoutMethod: PayoutMethod,
  expense: Expense,
  details: transferwise.CreateTransfer['details'],
): Promise<TransactionRequirementsType[]> {
  if (!payoutMethod) {
    payoutMethod = await expense.getPayoutMethod();
  }
  const recipient = await getOrCreateRecipient(connectedAccount, payoutMethod, expense);
  await expense.update({ data: { ...expense.data, recipient } });
  const quote = await quoteExpense(connectedAccount, payoutMethod, expense, recipient.id);
  return await transferwise.validateTransferRequirements(connectedAccount, {
    accountId: recipient.id,
    quoteUuid: quote.id,
    details,
  });
}

/**
 * Asserts the connected Wise account holds at least `amountNeeded` in `currency`, throwing a
 * descriptive error otherwise. Used to fail fast with a clear message instead of relying on Wise's
 * API to reject the funding request for insufficient balance.
 */
async function assertHasSufficientWiseBalance(
  host: Collective,
  connectedAccount: ConnectedAccount,
  { currency, amountNeeded }: { currency: string; amountNeeded: number },
): Promise<void> {
  const balances = await getAccountBalances(host, { connectedAccount });
  const balance = balances.find(b => b.currency === currency);
  assert(balance, `No balance found for currency ${currency}`);
  const roundedAmountNeeded = round(amountNeeded, 2); // To prevent floating point errors
  assert(
    balance.amount.value >= roundedAmountNeeded,
    new TransferwiseError(
      `Insufficient balance in ${currency} to cover this expense amount, you need ${roundedAmountNeeded} ${currency} and you currently have ${balance.amount.value} ${balance.amount.currency}. Please add funds to your Wise ${currency} account.`,
      'INSUFFICIENT_BALANCE',
    ),
  );
}

async function createTransfer(
  connectedAccount: ConnectedAccount,
  payoutMethod: PayoutMethod,
  expense: Expense,
  options?: {
    token?: string;
    batchGroupId?: string;
    details?: transferwise.CreateTransfer['details'];
    skipBalanceCheck?: boolean;
  },
): Promise<{
  quote: ExpenseDataQuoteV2 | ExpenseDataQuoteV3;
  recipient: RecipientAccount;
  transfer: Transfer;
  paymentOption: QuoteV2PaymentOption | QuoteV3PaymentOption;
}> {
  if (!payoutMethod) {
    payoutMethod = await expense.getPayoutMethod();
  }

  const recipient = await getOrCreateRecipient(connectedAccount, payoutMethod, expense);
  const transferNature = options?.details?.transferNature;
  const quote = await quoteExpense(connectedAccount, payoutMethod, expense, recipient.id, transferNature);
  const paymentOption = quote['paymentOption'];
  if (!paymentOption || paymentOption.disabled) {
    const message =
      paymentOption?.disabledReason?.message ||
      `We can't find a compatible wise payment method for this transaction. Please re-connecte Wise or contact support at support@opencollective.com`;
    throw new TransferwiseError(message, null, { quote });
  }

  try {
    if (!options?.skipBalanceCheck) {
      expense.collective = expense.collective || (await expense.getCollective());
      expense.host = expense.host || (await expense.collective.getHostCollective())!;
      // Make sure the Wise account has the funds before creating anything on Wise's side, so we fail with a
      // clear message instead of relying on Wise's API to reject the transfer for insufficient balance.
      await assertHasSufficientWiseBalance(expense.host, connectedAccount, {
        currency: quote.sourceCurrency,
        amountNeeded: paymentOption.sourceAmount,
      });
    }

    const transferOptions: transferwise.CreateTransfer = {
      accountId: recipient.id,
      quoteUuid: quote.id,
      customerTransactionId: uuid(),
      details: {
        reference: `${expense.id}`,
        ...options?.details,
      },
    };

    const transfer = options?.batchGroupId
      ? await transferwise.createBatchGroupTransfer(connectedAccount, options.batchGroupId, transferOptions)
      : await transferwise.createTransfer(connectedAccount, transferOptions);

    await expense.update({
      data: {
        ...expense.data,
        quote: omit(quote, ['paymentOptions']) as ExpenseDataQuoteV3,
        recipient,
        transfer,
        paymentOption,
      },
    });

    return { quote, recipient, transfer, paymentOption };
  } catch (e) {
    logger.error(`Wise: Error creating transaction for expense: ${expense.id}`, e);
    if (e instanceof TransferwiseError && e.extensions?.code !== 'INSUFFICIENT_BALANCE') {
      await expense.update({ status: status.ERROR });
    }
    const user = await User.findByPk(expense.lastEditedById);
    let error: TransferwiseErrorObject | { message: string; details: string };
    try {
      error = { ...sanitizeObjectForJSON(e), message: (e as Error).message } as TransferwiseErrorObject;
    } catch {
      error = { message: (e as Error).message, details: safeJsonStringify(e) };
    }
    await expense.createActivity(activities.COLLECTIVE_EXPENSE_PAYMENT_ERROR, user, {
      error,
      isSystem: true,
    });

    // Terminal failure of the payout attempt (submit phase), including `INSUFFICIENT_BALANCE`
    // which is counted with its own error type even though it does not set the expense to ERROR.
    recordPaymentOutcome({
      provider: MetricProvider.WISE,
      flow: MetricFlow.PAYOUT,
      method: payoutMethod.type,
      outcome: MetricEvent.FAILED,
      errorType: mapErrorToType(e),
    });

    throw e;
  }
}

async function payExpense(
  connectedAccount: ConnectedAccount,
  payoutMethod: PayoutMethod,
  expense: Expense,
  batchGroupId?: string,
  transferDetails?: transferwise.CreateTransfer['details'],
): Promise<{
  quote: ExpenseDataQuoteV2 | ExpenseDataQuoteV3;
  recipient: RecipientAccount;
  fund: { status: string; errorCode: string };
  transfer: Transfer;
  paymentOption: QuoteV2PaymentOption | QuoteV3PaymentOption;
}> {
  const token = await transferwise.getToken(connectedAccount);
  const { quote, recipient, transfer, paymentOption } = await createTransfer(connectedAccount, payoutMethod, expense, {
    batchGroupId,
    token,
    details: transferDetails,
  });

  let fund;
  try {
    fund = await transferwise.fundTransfer(connectedAccount, {
      transferId: transfer.id,
    });

    // Wise answers with a success HTTP status and `status: 'REJECTED'` when it refuses to fund the transfer
    if (fund?.status === 'REJECTED') {
      throw new TransferwiseError(
        `The transfer could not be funded (${fund.errorCode || 'unknown error'})`,
        fund.errorCode ? `transferwise.error.${fund.errorCode}` : null,
      );
    }

    // Simulate transfer success in other environments so transactions don't get stuck.
    if (['development', 'staging'].includes(config.env as string)) {
      const response = await transferwise.simulateTransferSuccess(connectedAccount, transfer.id);
      await expense.update({ data: { ...expense.data, transfer: response } });

      // In development mode we don't have webhooks set up, so we need to manually trigger the event handler.
      if (config.env === 'development') {
        await handleTransferStateChange({
          subscription_id: '',
          event_type: 'transfers#state-change',
          schema_version: '2.0.0',
          sent_at: new Date().toISOString(),
          data: {
            // `handleTransferStateChange` only reads `resource.id`, but we fill the event shape from the transfer we
            // just fetched so this stays a faithful simulation of Wise's webhook payload.
            resource: {
              id: response.id,
              profile_id: response.user,
              account_id: response.targetAccount,
              type: 'transfer',
            },
            current_state: 'outgoing_payment_sent',
            previous_state: 'funds_converted',
            occurred_at: new Date().toISOString(),
          },
        });
      }
    }
  } catch (e) {
    logger.error(`Wise: Error paying expense ${expense.id}`, e);

    // Terminal failure of the payout attempt (funding phase). Recorded before cancelling the transfer,
    // which can itself throw and would otherwise skip the metric.
    recordPaymentOutcome({
      provider: MetricProvider.WISE,
      flow: MetricFlow.PAYOUT,
      method: payoutMethod.type,
      outcome: MetricEvent.FAILED,
      errorType: mapErrorToType(e),
    });

    // Cancel the unfunded transfer, without letting a cancel failure mask the original funding error
    try {
      await transferwise.cancelTransfer(connectedAccount, transfer.id);
    } catch (cancelError) {
      logger.error(`Wise: Error cancelling transfer ${transfer.id} for expense ${expense.id}`, cancelError);
      reportErrorToSentry(cancelError as Error, {
        feature: FEATURE.TRANSFERWISE,
        extra: { expenseId: expense.id, transferId: transfer.id, originalError: (e as Error)?.message },
      });
    }

    throw e;
  }

  return { quote, recipient, transfer, fund, paymentOption };
}

const getOrCreateActiveBatch = async (
  host: Collective,
  options?: { connectedAccount?: ConnectedAccount; token?: string },
): Promise<BatchGroup> => {
  const expense = await Expense.findOne({
    where: { status: status.SCHEDULED_FOR_PAYMENT, data: { batchGroup: { status: 'NEW' } } },
    order: [['updatedAt', 'DESC']],
    include: [
      { model: PayoutMethod, as: 'PayoutMethod', required: true },
      {
        model: Collective,
        as: 'collective',
        where: { HostCollectiveId: host.id },
        required: true,
      },
    ],
  });

  const connectedAccount = options?.connectedAccount || (await host.getAccountForPaymentProvider(PROVIDER_NAME))!;
  if (expense) {
    const batchGroup = await transferwise.getBatchGroup(connectedAccount, expense.data.batchGroup!['id']);
    if (batchGroup.status === 'NEW') {
      return batchGroup;
    }
  }

  return transferwise.createBatchGroup(connectedAccount, {
    name: uuid(),
    sourceCurrency: connectedAccount.data.currency || host.currency,
  });
};

async function scheduleExpenseForPayment(
  expense: Expense,
  transferDetails?: transferwise.CreateTransfer['details'],
  remoteUser?: User,
): Promise<Expense> {
  const collective = await expense.getCollective();
  const host = await collective.getHostCollective();
  if (!host) {
    throw new Error(`Can not find Host for expense ${expense.id}`);
  }
  if (host.settings?.transferwise?.ott !== true) {
    throw new Forbidden('Wise batch scheduling requires the host to use Wise SCA (transferwise.ott)');
  }

  if (collective.currency !== host.currency) {
    throw new ValidationFailed('Can not batch an expense with a currency different from its host currency');
  }
  if (!expense.PayoutMethod) {
    expense.PayoutMethod = await expense.getPayoutMethod();
  }

  const transferNature = transferDetails?.transferNature;
  const connectedAccount = await host.getAccountForPaymentProvider(PROVIDER_NAME, {
    CreatedByUserId: remoteUser?.id,
    fallbackToNonUserAccount: true,
  });
  await applyBalanceAccountingCategoryFromConnectedAccount(expense, connectedAccount);
  const token = await transferwise.getToken(connectedAccount);
  const [wiseBalances, quote] = await Promise.all([
    getAccountBalances(host, { connectedAccount }),
    quoteExpense(connectedAccount, expense.PayoutMethod, expense, undefined, transferNature),
  ]);
  const balanceInSourceCurrency = wiseBalances.find(b => b.currency === quote.sourceCurrency);
  assert(balanceInSourceCurrency, `No balance found for currency ${quote.sourceCurrency}`);

  // Check for any existing Batch Group where status = NEW, create a new one if needed
  let batchGroup = await getOrCreateActiveBatch(host, { connectedAccount, token });
  assert(batchGroup?.id, 'Failed to create new batch group');
  let totalAmountToPay = quote.paymentOption.sourceAmount;
  if (batchGroup.transferIds.length > 0) {
    const batchedExpenses = await Expense.findAll({
      where: { data: { batchGroup: { id: batchGroup.id } } },
    });
    totalAmountToPay += batchedExpenses.reduce((total, e) => total + e.data.quote.paymentOption.sourceAmount, 0);
  }

  const roundedTotalAmountToPay = round(totalAmountToPay, 2); // To prevent floating point errors
  assert(
    balanceInSourceCurrency.amount.value >= roundedTotalAmountToPay,
    `Insufficient balance in ${quote.sourceCurrency} to cover the existing batch plus this expense amount, you need ${roundedTotalAmountToPay} ${quote.sourceCurrency} and you currently have ${balanceInSourceCurrency.amount.value} ${balanceInSourceCurrency.amount.currency}. Please add funds to your Wise ${quote.sourceCurrency} account.`,
  );

  const { transfer } = await createTransfer(connectedAccount, expense.PayoutMethod, expense, {
    batchGroupId: batchGroup.id,
    token,
    details: transferDetails,
    skipBalanceCheck: true,
  });

  batchGroup = await transferwise.getBatchGroup(connectedAccount, batchGroup.id);
  assert(
    wiseIdListIncludes(batchGroup.transferIds, transfer.id),
    new Error('Failed to add transfer to existing batch group'),
  );
  await expense.reload();
  await expense.update({ data: { ...expense.data, batchGroup } });
  await updateBatchGroup(batchGroup);
  return expense;
}

async function unscheduleExpenseForPayment(expense: Expense): Promise<void> {
  if (!expense.data.batchGroup) {
    throw new Error(`Expense does not belong to any batch group`);
  }

  const collective = await expense.getCollective();
  const host = await collective.getHostCollective();
  if (!host) {
    throw new Error(`Can not find Host for expense ${expense.id}`);
  }

  const connectedAccount = (await host.getAccountForPaymentProvider(PROVIDER_NAME))!;

  const batchGroup = await transferwise.getBatchGroup(connectedAccount, expense.data.batchGroup['id']);
  const expensesInBatch = await Expense.findAll({
    where: { data: { batchGroup: { id: batchGroup.id } } },
  });

  logger.warn(`Wise: canceling batchGroup ${batchGroup.id} with ${expensesInBatch.length} for host ${host.slug}`);
  await transferwise.cancelBatchGroup(connectedAccount, batchGroup.id, batchGroup.version);
  // Update the current rows: these expenses can be locked, unlocked or processed while Wise is called above
  await Expense.update(
    {
      data: sequelize.literal(`"data" - 'batchGroup' - 'quote' - 'transfer' - 'paymentOption'`),
      status: status.APPROVED,
    },
    { where: { id: expensesInBatch.map(e => e.id), status: status.SCHEDULED_FOR_PAYMENT } },
  );
}

const updateBatchGroup = async (batchGroup: BatchGroup): Promise<void> => {
  assert(batchGroup.id, 'Batch group id is required');
  await sequelize.query(
    `
        UPDATE "Expenses" SET "data" = JSONB_SET("data", '{batchGroup}', :newBatchGroup::JSONB) WHERE
        "data"#>>'{batchGroup, id}' = :batchGroupId;
      `,
    {
      replacements: {
        newBatchGroup: JSON.stringify(batchGroup),
        batchGroupId: batchGroup.id,
      },
    },
  );
};

/** What is stored, under the Wise approval code, while a batch payment waits for the admin to approve it */
type PendingBatchGroupApproval = {
  batchGroupId: BatchGroup['id'];
  UserId: number;
  /** The expenses of the batch, as checked when it was sent to Wise: the approval must be for these exactly */
  ExpenseIds: number[];
};

const OTT_APPROVAL_CACHE_DURATION = 30 * 60;

const storePendingBatchGroupApproval = (x2faApproval: string, pendingApproval: PendingBatchGroupApproval) =>
  sessionCache.set(`transferwise_ott_${x2faApproval}`, pendingApproval, OTT_APPROVAL_CACHE_DURATION);

async function payExpensesBatchGroup({
  host,
  expenses,
  remoteUser,
}: {
  host: Collective;
  expenses: Expense[];
  remoteUser: User;
}) {
  assert(expenses.length > 0, 'No expenses provided to pay');
  const connectedAccount = await host.getAccountForPaymentProvider(Service.TRANSFERWISE, {
    CreatedByUserId: remoteUser.id,
    fallbackToNonUserAccount: true,
  });
  assert(connectedAccount, `No connected account found for host ${host.id} and user ${remoteUser.id}`);

  const profileId = connectedAccount.data.id;
  const token = await transferwise.getToken(connectedAccount);

  try {
    let batchGroup = await transferwise.getBatchGroup(connectedAccount, expenses[0].data.batchGroup.id);
    // Throw if batch group was already paid
    if (batchGroup.status === 'COMPLETED' && batchGroup.alreadyPaid === true) {
      throw new Error('Can not pay batch group, existing batch group was already paid');
    }
    // Throw if batch group is cancelled
    else if (['MARKED_FOR_CANCELLATION', 'PROCESSING_CANCEL', 'CANCELLED'].includes(batchGroup.status)) {
      throw new Error(`Can not pay batch group, existing batch group was cancelled`);
    }

    // The expenses must be the ones of the batch group, whatever its status: the whole group is funded, and the
    // payout 2FA check was made for the total of these expenses
    const expenseTransferIds = normalizeWiseIdList(expenses.map(e => e.data.transfer.id));
    if (difference(normalizeWiseIdList(batchGroup.transferIds), expenseTransferIds).length > 0) {
      throw new Error(`Expenses requested do not match the transfers added to batch group ${batchGroup.id}`);
    }
    expenses.forEach(expense => {
      if (expense.data.batchGroup.id !== batchGroup.id) {
        throw new Error(
          `All expenses should belong to the same batch group. Unschedule expense ${expense.id} and try again`,
        );
      }
      if (!wiseIdListIncludes(batchGroup.transferIds, expense.data.transfer.id)) {
        throw new Error(`Batch group ${batchGroup.id} does not include expense ${expense.id}`);
      }
    });

    // If it is new, check the quotes and mark it as completed
    if (batchGroup.status === 'NEW') {
      expenses.forEach(expense => {
        if (moment().isSameOrAfter(expense.data.quote.expirationTime)) {
          throw new ValidationFailed(`Expense ${expense.id} quote expired. Unschedule expense and try again`);
        }
      });

      batchGroup = await transferwise.completeBatchGroup(connectedAccount, batchGroup.id, batchGroup.version);
      // Update batchGroup status to make sure we don't try to reuse a completed batchGroup
      await updateBatchGroup(batchGroup);
    }
    // If it is completed, fund it and forward the OTT
    const fundResponse = await transferwise.fundBatchGroup(token, profileId, batchGroup.id);
    if ('status' in fundResponse && 'headers' in fundResponse) {
      // The approval code can only be used by the admin who went through the 2FA check to send the batch, for the
      // expenses that were checked against it
      await storePendingBatchGroupApproval(fundResponse.headers['x-2fa-approval'], {
        batchGroupId: batchGroup.id,
        UserId: remoteUser.id,
        ExpenseIds: expenses.map(e => e.id),
      });
    }
    return fundResponse;
  } catch (e) {
    logger.error('Error paying Wise batch group', e);
    throw e;
  }
}

async function approveExpenseBatchGroupPayment({
  host,
  expenses,
  x2faApproval,
  remoteUser,
}: {
  host: Collective;
  expenses: Expense[];
  x2faApproval: string;
  remoteUser: User;
}) {
  const connectedAccount = await host.getAccountForPaymentProvider(Service.TRANSFERWISE, {
    CreatedByUserId: remoteUser.id,
    fallbackToNonUserAccount: true,
  });
  assert(connectedAccount, `No connected account found for host ${host.id} and user ${remoteUser.id}`);

  const profileId = connectedAccount.data.id;
  const token = await transferwise.getToken(connectedAccount);
  try {
    const cacheKey = `transferwise_ott_${x2faApproval}`;
    const pendingApproval: PendingBatchGroupApproval | string | undefined = await sessionCache.get(cacheKey);
    // Codes stored before the approval was bound to a user (a plain batch group id) are not accepted
    if (!pendingApproval || typeof pendingApproval !== 'object' || !pendingApproval.batchGroupId) {
      throw new Error('Invalid or expired OTT approval code');
    } else if (pendingApproval.UserId !== remoteUser.id) {
      throw new Forbidden('This batch payment can only be approved by the admin who started it');
    }
    // The expenses marked as paid are the ones of the request: they must be the ones of the funded batch
    const requestedIds = sortBy(uniq(expenses.map(e => e.id)));
    if (!isEqual(requestedIds, sortBy(uniq(pendingApproval.ExpenseIds || [])))) {
      throw new ValidationFailed('The expenses do not match the batch payment being approved. Please try again.');
    }

    const { batchGroupId } = pendingApproval;
    const fundResponse = await transferwise.fundBatchGroup(token, profileId, batchGroupId, x2faApproval);
    await sessionCache.delete(cacheKey);
    // Wise asked for another approval: the batch is not paid yet. The new code is bound the same way.
    if ('status' in fundResponse && 'headers' in fundResponse) {
      await storePendingBatchGroupApproval(fundResponse.headers['x-2fa-approval'], pendingApproval);
      return fundResponse;
    }

    await updateBatchGroup(fundResponse);
    return fundResponse;
  } catch (e) {
    logger.error('Error approving Wise batch group payment', e);
    throw e;
  }
}

async function getAvailableCurrencies(
  host: Collective,
  ignoreBlockedCurrencies = true,
): Promise<{ code: string; minInvoiceAmount: number }[]> {
  const connectedAccount = (await host.getAccountForPaymentProvider(PROVIDER_NAME))!;

  let currencyBlockList: string[] = [];
  if (ignoreBlockedCurrencies) {
    currencyBlockList = blockedCurrencies;
    if (toLower(connectedAccount.data?.type) === 'business') {
      currencyBlockList = [...currencyBlockList, ...blockedCurrenciesForBusinessProfiles];
    }
    if (connectedAccount.data?.firstLevelCategory === 'CHARITY_NON_PROFIT') {
      currencyBlockList = [...currencyBlockList, ...blockedCurrenciesForNonProfits];
    }
    if (connectedAccount.data?.blockedCurrencies) {
      currencyBlockList = [...currencyBlockList, ...connectedAccount.data.blockedCurrencies];
    }
  }

  const cacheKey = `transferwise_available_currencies_${host.id}`;
  const fromCache = await cache.get(cacheKey);
  if (fromCache) {
    return fromCache.filter((c: { code: string }) => !currencyBlockList.includes(c.code));
  }

  const pairs = await transferwise.getCurrencyPairs(connectedAccount);
  const source = pairs.sourceCurrencies.find(sc => sc.currencyCode === host.currency);
  const currencies = source.targetCurrencies.map(c => ({ code: c.currencyCode, minInvoiceAmount: c.minInvoiceAmount }));
  cache.set(cacheKey, currencies, 24 * 60 * 60 /* a whole day and we could probably increase */);
  return currencies.filter(c => !currencyBlockList.includes(c.code));
}

function validatePayoutMethod(connectedAccount: ConnectedAccount, payoutMethod: PayoutMethod): void {
  const currency = (<RecipientAccount>payoutMethod.data)?.currency;
  if (toLower(connectedAccount.data?.type) === 'business' && blockedCurrenciesForBusinessProfiles.includes(currency)) {
    throw new ValidationFailed(`Sorry, this host's business profile can not create a transaction to ${currency}`);
  }
  if (
    connectedAccount.data?.firstLevelCategory === 'CHARITY_NON_PROFIT' &&
    blockedCurrenciesForNonProfits.includes(currency)
  ) {
    throw new ValidationFailed(`Sorry, this host's non profit corporation can not create a transaction to ${currency}`);
  }
  if (connectedAccount.data?.blockedCurrencies?.includes(currency)) {
    throw new ValidationFailed(`Sorry, this host's account can not create a transaction to ${currency}`);
  }
}

function injectFieldIntoRecipientType(
  requiredFields: Array<TransactionRequirementsType>,
  recipientType: string,
  field: TransactionRequiredFieldsGroup,
): Array<TransactionRequirementsType> {
  return requiredFields.map(type => {
    if (type.type !== recipientType) {
      return type;
    }
    // Avoid injecting the same field twice (e.g. on repeated calls)
    const alreadyPresent = type.fields?.some(f => f.group?.some(g => g.key === field.key));
    if (alreadyPresent) {
      return type;
    }
    return {
      ...type,
      fields: [...(type.fields || []), { name: field.name, group: [field] }],
    };
  });
}

async function getRequiredBankInformation(
  host: Collective,
  currency: SupportedCurrency,
  accountDetails?: Record<string, unknown>,
): Promise<Array<TransactionRequirementsType>> {
  const cacheKey = accountDetails
    ? `transferwise_required_bank_info_${host.id}_${currency}_${hashObject(
        pick(accountDetails, ['type', 'details.bankCode', 'details.legalType', 'details.address.country']),
      )}`
    : `transferwise_required_bank_info_${host.id}_to_${currency}`;
  const fromCache = await cache.get(cacheKey);
  if (fromCache) {
    return fromCache;
  }

  const connectedAccount = (await host.getAccountForPaymentProvider(PROVIDER_NAME))!;

  const currencyInfo = find(await getAvailableCurrencies(host), { code: currency });
  if (!currencyInfo) {
    throw new TransferwiseError('This currency is not supported', 'transferwise.error.currencyNotSupported');
  }

  const transactionParams = {
    sourceCurrency: host.currency,
    targetCurrency: currency,
    sourceAmount: currencyInfo.minInvoiceAmount * 20,
  };

  let requiredFields =
    accountDetails && has(accountDetails, 'details')
      ? await transferwise.validateAccountRequirements(connectedAccount, transactionParams, accountDetails)
      : await transferwise.getAccountRequirements(connectedAccount, transactionParams);

  const isBusinessProfile = toLower(connectedAccount.data?.type) === 'business';
  const blockedRecipientTypes = ([] as (string | false | undefined)[])
    .concat(
      isBusinessProfile && recipientTypesBlockedForBusinessProfiles,
      host.settings?.transferwise?.blockedPaymentMethodTypes,
    )
    .filter(Boolean);
  // Filter out methods blocked by Host settings
  if (blockedRecipientTypes.length > 0) {
    requiredFields = requiredFields?.filter?.(({ type }) => {
      return !blockedRecipientTypes.includes(type);
    });
  }

  // Filter out countries blocked by sanctions on Wise
  requiredFields?.forEach?.((type, itype) => {
    type.fields?.forEach?.((field, ifield) => {
      field.group?.forEach?.((group, igroup) => {
        if (group?.key === 'address.country') {
          requiredFields[itype].fields[ifield].group[igroup].valuesAllowed = group.valuesAllowed.filter(
            value => !blockedCountries.includes(value.key),
          );
        }
      });
    });
  });

  // Chinese Alipay requires the recipient's date of birth for identity verification.
  // Wise doesn't always surface this field, so we inject it proactively.
  if (Array.isArray(requiredFields)) {
    requiredFields = injectFieldIntoRecipientType(requiredFields, 'chinese_alipay', {
      key: 'dateOfBirth',
      name: 'Date of birth',
      type: 'date',
      required: true,
      example: 'YYYY-MM-DD',
      minLength: 10,
      maxLength: 10,
      validationRegexp: '^\\d{4}-\\d{2}-\\d{2}$',
      refreshRequirementsOnChange: false,
    });
  }

  cache.set(cacheKey, requiredFields, 24 * 60 * 60 /* a whole day and we could probably increase */);
  return requiredFields;
}

async function getAccountBalances(
  host: Collective,
  options?: { connectedAccount: ConnectedAccount },
): Promise<BalanceV4[]> {
  const connectedAccount = options?.connectedAccount ?? (await host.getAccountForPaymentProvider(PROVIDER_NAME));
  assert(connectedAccount, `No connected account found for host ${host.id}`);
  return transferwise.listBalancesAccount(connectedAccount);
}

/**
 * Completes the Wise OAuth flow: exchanges the authorization `code` for an access token, fetches the
 * matching Wise profile and creates (or updates/mirrors) the related ConnectedAccount.
 *
 * This is shared between the legacy REST OAuth callback (`oauth.callback`) and the
 * `connectTransferwiseAccount` GraphQL mutation. Permission checks (the user being an admin of the
 * Collective) are expected to be done by the caller.
 */
async function connectTransferwiseAccount({
  code,
  profileId,
  CollectiveId,
  CreatedByUserId,
}: {
  code: string;
  profileId: string | number | bigint;
  CollectiveId: number;
  CreatedByUserId: number;
}): Promise<ConnectedAccount> {
  const accessToken = await transferwise.getOrRefreshToken({ code: code?.toString() });
  const { access_token: token, refresh_token: refreshToken, ...data } = accessToken;
  const newConnectedAccount = ConnectedAccount.build({
    CollectiveId,
    CreatedByUserId,
    service: PROVIDER_NAME,
    token,
    refreshToken,
    data,
  });
  const profiles = await transferwise.getProfiles(newConnectedAccount);
  const personalProfile = profiles.find(p => p.type === 'PERSONAL');
  // Wise does not guarantee that an account has a personal profile (e.g. a business-only
  // account): fail with a clear error rather than crashing on `personalProfile.userId`.
  assert(personalProfile, 'Could not find a personal Wise profile for this account');
  const profile = profiles.find(p => wiseIdsEqual(p.id, profileId));
  assert(profile, `Could not find Wise profile with id ${profileId}`);
  // Hash the exact canonical identifiers: rounding ids above `Number.MAX_SAFE_INTEGER` through a
  // JavaScript number would conflate adjacent accounts.
  const hash = hashObject({
    profileId: normalizeWiseId(profile.id),
    service: PROVIDER_NAME,
    userId: normalizeWiseId(personalProfile.userId),
  });
  // Pre-refactor rows were hashed from JavaScript numbers. When both ids are safe integers we can
  // rebuild that legacy fingerprint losslessly and use it as a read-only fallback; unsafe ids stay
  // exact-only so adjacent values above `Number.MAX_SAFE_INTEGER` can never be conflated.
  const legacyHash = buildLegacyNumericHash(
    {
      profileId: profile.id,
      service: PROVIDER_NAME,
      userId: personalProfile.userId,
    },
    ['profileId', 'userId'],
  );

  const collective = await Collective.findByPk(CollectiveId);
  assert(collective, `Could not find Collective #${CollectiveId}`);
  const existingConflicts = await ConnectedAccount.findOne({
    where: { service: PROVIDER_NAME, data: { id: { [Op.ne]: profile.id } }, CollectiveId },
  });
  assert(
    !existingConflicts,
    `This Collective is already connected to a different Wise account. Please disconnect it first.`,
  );

  // Check if this account was already connected to another collective, if so, we'll mirror it to that Account so we avoid invalidating tokens.
  const connectedAccountToOtherCollectives = await ConnectedAccount.findAll({
    where: { service: PROVIDER_NAME, data: { id: profile.id }, CollectiveId: { [Op.ne]: collective.id } },
    include: [{ model: Collective, as: 'collective' }],
  });

  let connectedAccount: ConnectedAccount | null;
  // Link to existing connected account if the profileId is already connected to another collective
  if (connectedAccountToOtherCollectives.length > 0) {
    const user = (await User.findByPk(CreatedByUserId))!;
    await user.populateRoles();
    const connectedAccountToMirror = connectedAccountToOtherCollectives.find(
      ca => ca.CreatedByUserId === CreatedByUserId && user.isAdmin(ca.CollectiveId),
    );
    assert(
      connectedAccountToMirror,
      'You can only mirror accounts that were previously connected by your user and you need to be an admmin of both the account to mirror and the account being mirrored.',
    );
    logger.warn(
      `${collective.slug} connected a Wise account that is already connected to another collective, linking to existing account ${connectedAccountToMirror.id}`,
    );

    const mirrorHash = hashObject({
      profileId: normalizeWiseId(profile.id),
      service: 'transferwise',
      userId: normalizeWiseId(profile.userId),
      MirrorConnectedAccountId: connectedAccountToMirror.id,
    });
    // Mirror rows created before the refactor were also hashed from numbers; try that legacy
    // fingerprint (safe ids only) and upgrade the row to the canonical hash when it matches.
    const legacyMirrorHash = buildLegacyNumericHash(
      {
        profileId: profile.id,
        service: 'transferwise',
        userId: profile.userId,
        MirrorConnectedAccountId: connectedAccountToMirror.id,
      },
      ['profileId', 'userId'],
    );
    let existingMirror = await ConnectedAccount.findOne({
      where: { service: PROVIDER_NAME, CollectiveId, hash: mirrorHash },
    });
    if (!existingMirror && legacyMirrorHash) {
      existingMirror = await ConnectedAccount.findOne({
        where: { service: PROVIDER_NAME, CollectiveId, hash: legacyMirrorHash },
      });
    }
    // If mirror account already exists, update it with new tokens
    if (existingMirror) {
      await existingMirror.update({ token, refreshToken, hash: mirrorHash });
      connectedAccount = existingMirror;
    }
    // Create a new empty connected account pointing to the existing one that ports the same credentials
    else {
      connectedAccount = await ConnectedAccount.create({
        CollectiveId,
        CreatedByUserId: CreatedByUserId,
        service: PROVIDER_NAME,
        token: null,
        refreshToken: null,
        hash: mirrorHash,
        data: {
          MirrorConnectedAccountId: connectedAccountToMirror.id,
        },
        settings: { isMirror: true, mirroredCollective: connectedAccountToMirror.collective.minimal },
      });
    }

    // Update the original connected account with the new tokens. `hash` is this account's own
    // canonical fingerprint, so legacy number-derived rows are upgraded here too (populateProfileId
    // is a no-op once `data.id` is set).
    await connectedAccountToMirror.update({
      token,
      refreshToken,
      data: { ...connectedAccountToMirror.data, ...data },
      hash,
    });
    await populateProfileId(connectedAccountToMirror, profile.id);
  }
  // Otherwise update the existing connected account or create a new one
  else {
    connectedAccount = await ConnectedAccount.findOne({
      where: { service: PROVIDER_NAME, CollectiveId, hash },
    });
    // Fall back to the legacy numeric fingerprint so pre-refactor rows stay discoverable, then
    // upgrade the matched row to the canonical hash.
    if (!connectedAccount && legacyHash) {
      connectedAccount = await ConnectedAccount.findOne({
        where: { service: PROVIDER_NAME, CollectiveId, hash: legacyHash },
      });
    }
    if (connectedAccount) {
      await connectedAccount.update({
        token,
        refreshToken,
        data: { ...connectedAccount.data, ...data },
        hash,
      });
    } else {
      connectedAccount = await ConnectedAccount.create({
        CollectiveId,
        CreatedByUserId: CreatedByUserId,
        service: PROVIDER_NAME,
        token,
        refreshToken,
        data,
        hash,
      });
    }
    await populateProfileId(connectedAccount, profile.id);
  }

  // Automatically set OTT flag on for European contries and Australia.
  if (
    (collective.countryISO &&
      (isMemberOfTheEuropeanUnion(collective.countryISO) || ['AU', 'GB'].includes(collective.countryISO))) ||
    ['AUD', 'DKK', 'EUR', 'GBP', 'SEK'].includes(collective.currency) ||
    config.env === 'development'
  ) {
    const settings = collective.settings ? cloneDeep(collective.settings) : {};
    set(settings, 'transferwise.ott', true);
    await collective.update({ settings });
  }

  return connectedAccount;
}

const oauth = {
  redirectUrl: async function (
    user: User,
    CollectiveId: string | number,
    query?: { redirect: string },
  ): Promise<string> {
    if (!user.rolesByCollectiveId) {
      await user.populateRoles();
    }
    assert(user.isAdmin(CollectiveId), 'User must be an admin of the Collective');

    if (query?.redirect) {
      validateRedirectUrl(query.redirect);
    }
    const state = hashObject({ CollectiveId, userId: user.id, nonce: random(100000) });
    await sessionCache.set(
      `transferwise_oauth_${state}`,
      { CollectiveId, redirect: query?.redirect, UserId: user.id },
      60 * 10,
    );
    return transferwise.getOAuthUrl(state);
  },

  callback: async function (req: express.Request, res: express.Response): Promise<void> {
    res.sendStatus(401);
    return;
  },
};

async function createWebhooksForHost(url = `${config.host.api}/webhooks/transferwise`): Promise<Webhook[]> {
  const existingWebhooks = await transferwise.listApplicationWebhooks();

  const requiredHooks = [
    {
      trigger_on: 'transfers#state-change',
      delivery: {
        version: '2.0.0',
        url,
      },
    },
    {
      trigger_on: 'transfers#refund',
      delivery: {
        version: '1.0.0',
        url,
      },
    },
  ] as const;

  const webhooks = [];
  for (const hook of requiredHooks) {
    const existingWebhook = existingWebhooks?.find(
      existingHook => existingHook.trigger_on === hook.trigger_on && existingHook.delivery.url === hook.delivery.url,
    );
    if (existingWebhook) {
      logger.info(`TransferWise App Webhook already exists for ${url}.`);
      webhooks.push(existingWebhook);
      continue;
    }

    logger.info(`Creating TransferWise App Webhook on ${hook.delivery.url} for ${hook.trigger_on} events...`);
    const webhook = await transferwise.createApplicationWebhook({
      name: 'Open Collective',
      ...hook,
    });
    webhooks.push(webhook);
  }
  return webhooks;
}

async function removeWebhooksForHost() {
  logger.info(`Removing TransferWise Webhooks for ${config.host.api}...`);
  const existingWebhooks = (await transferwise.listApplicationWebhooks()) || [];
  await Promise.all(
    existingWebhooks
      .filter(w => w.delivery.url.includes(config.host.api))
      .map(async w => {
        await transferwise.deleteApplicationWebhook(w.id);
        logger.info(`Removed TransferWise Webhook for event ${w.trigger_on} ${w.delivery.url}`);
      }),
  );
}

export default {
  getAvailableCurrencies,
  getRequiredBankInformation,
  getAccountBalances,
  getTemporaryQuote,
  createRecipient,
  quoteExpense,
  payExpense,
  payExpensesBatchGroup,
  approveExpenseBatchGroupPayment,
  createWebhooksForHost,
  validatePayoutMethod,
  scheduleExpenseForPayment,
  unscheduleExpenseForPayment,
  validateTransferRequirements,
  removeWebhooksForHost,
  oauth,
  connectTransferwiseAccount,
};
