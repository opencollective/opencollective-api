/* eslint-disable camelcase */
import { groupBy, isNil, omit, partition, round, sortBy, sum, toNumber, truncate } from 'lodash';
import assert from 'node:assert';
import { v4 as uuid } from 'uuid';

import activities from '../../constants/activities';
import { Service } from '../../constants/connected-account';
import { SupportedCurrency } from '../../constants/currencies';
import status from '../../constants/expense-status';
import ExpenseType from '../../constants/expense-type';
import FEATURE from '../../constants/feature';
import { TransactionKind } from '../../constants/transaction-kind';
import { applyBalanceAccountingCategoryFromConnectedAccount } from '../../lib/accounting/categorization/balance-accounts';
import { floatAmountToCents, getFxRate, roundCentsAmount } from '../../lib/currency';
import logger from '../../lib/logger';
import { createRefundTransaction } from '../../lib/payments';
import * as paypal from '../../lib/paypal';
import { safeJsonStringify } from '../../lib/safe-json-stringify';
import { reportErrorToSentry, reportMessageToSentry } from '../../lib/sentry';
import {
  ErrorType,
  mapErrorToType,
  MetricEvent,
  MetricFlow,
  MetricProvider,
  recordPaymentOutcome,
} from '../../lib/sentry/metrics';
import { createTransactionsFromPaidExpense } from '../../lib/transactions';
import models, { Collective } from '../../models';
import Expense from '../../models/Expense';
import { PayoutMethodTypes } from '../../models/PayoutMethod';
import { PayoutError, PayoutItemDetails, PayoutRequestResult } from '../../types/paypal';

const PROVIDER_NAME = Service.PAYPAL;

/**
 * As per https://developer.paypal.com/docs/api/payments.payouts-batch/v1/#payouts_post!path=items/note&t=request,
 * the note field supports "up to 4000 ASCII characters and 1000 non-ASCII characters"
 */
const getPayoutItemNote = (expense: Expense): string => {
  let result = `Expense #${expense.id}: ${truncate(expense.description, { length: 1000 })}`; // `expense.description` is a string field (max 255 chars), we only truncate it to be safe if something changes in the future.
  if (expense.reference) {
    result += ` (${truncate(expense.reference, { length: 1000 })})`;
  }

  return result;
};

/** A payout scheduled less than this long ago may not have its `COLLECTIVE_EXPENSE_SCHEDULED_FOR_PAYMENT` activity yet */
const SCHEDULING_GRACE_PERIOD_MS = 60 * 1000;

/**
 * Puts a scheduled payout back to APPROVED, so that another admin can schedule it again, and says why in its
 * activity. Does nothing if the expense is not scheduled for payment anymore.
 */
const unschedulePayout = async (expense: Expense, reason: string): Promise<void> => {
  // The expense was loaded a while ago: only a status that is still SCHEDULED_FOR_PAYMENT is replaced
  const [nbUpdated] = await models.Expense.update(
    { status: status.APPROVED },
    { where: { id: expense.id, status: status.SCHEDULED_FOR_PAYMENT } },
  );
  if (!nbUpdated) {
    return;
  }

  logger.warn(`PayPal: not paying scheduled expense #${expense.id}: ${reason}`);
  await expense.reload();
  await expense.createActivity(activities.COLLECTIVE_EXPENSE_UNSCHEDULED_FOR_PAYMENT, null, {
    isSystem: true,
    message: reason,
  });
};

/**
 * The hourly cron pays the PayPal payouts that are scheduled for payment, without anyone else involved. Right before
 * paying, it checks again that each of them is still authorized:
 * - The admin who scheduled it (the user of its last `COLLECTIVE_EXPENSE_SCHEDULED_FOR_PAYMENT` activity) is still
 *   an admin of the host. Removing a compromised admin also stops the payouts they scheduled.
 * - The collective can still cover it. The balance can go down after scheduling, with a refund or a dispute.
 *   Settlements and platform bills are not checked, like when scheduling (see `checkHasBalanceToPayExpense`).
 *
 * The payouts that are not authorized anymore go back to APPROVED. The expenses that are not scheduled for payment
 * anymore are left out, and so are the ones scheduled seconds ago that have no record yet of who scheduled them: the
 * next run handles them.
 *
 * @returns the expenses to pay
 */
export const checkScheduledPayoutsBeforePaying = async (
  host: Collective | null,
  expenses: Expense[],
): Promise<Expense[]> => {
  // The expenses were loaded when the cron started: the status of some may have changed since, and an expense may
  // have been unscheduled and scheduled again by another admin. The status and who scheduled the payout are read
  // again together.
  const stillScheduled = await models.Expense.findAll({
    attributes: ['id', 'data', 'updatedAt'],
    where: { id: expenses.map(e => e.id), status: status.SCHEDULED_FOR_PAYMENT },
  });
  const stillScheduledIds = new Set(stillScheduled.map(e => e.id));
  const current = new Map(stillScheduled.map(e => [e.id, e]));

  // The collective left its host after the payouts were scheduled: no host can pay them, and they would otherwise
  // stay scheduled, keeping their amounts in blocked funds
  if (!host) {
    for (const expense of expenses.filter(e => stillScheduledIds.has(e.id))) {
      await unschedulePayout(expense, 'The collective is not hosted anymore');
    }
    return [];
  }

  const stillAuthorized: Expense[] = [];
  for (const expense of expenses.filter(e => stillScheduledIds.has(e.id))) {
    // Scheduling records who scheduled the payout in the same write as the status. Payouts scheduled before that
    // was recorded fall back to the last scheduling activity, which is written right after the status.
    const { data: currentData, updatedAt } = current.get(expense.id)!;
    const isBeingScheduled = Date.now() - new Date(updatedAt).getTime() < SCHEDULING_GRACE_PERIOD_MS;
    let scheduledByUserId = currentData?.scheduledForPaymentByUserId as number | undefined;
    if (!scheduledByUserId) {
      const scheduledActivity = await models.Activity.findOne({
        where: { ExpenseId: expense.id, type: activities.COLLECTIVE_EXPENSE_SCHEDULED_FOR_PAYMENT },
        order: [
          ['createdAt', 'DESC'],
          ['id', 'DESC'],
        ],
      });
      scheduledByUserId = scheduledActivity?.UserId;
    }
    const scheduledBy = scheduledByUserId && (await models.User.findByPk(scheduledByUserId));
    if (!scheduledBy) {
      if (!isBeingScheduled) {
        await unschedulePayout(expense, 'Could not find the admin who scheduled this payout');
      }
      continue;
    }

    await scheduledBy.populateRoles();
    if (!scheduledBy.isAdmin(host.id)) {
      if (!isBeingScheduled) {
        await unschedulePayout(expense, 'The admin who scheduled this payout is no longer an admin of the host');
      }
      continue;
    }

    stillAuthorized.push(expense);
  }

  // Settlements and platform bills are paid whatever the balance, like when scheduling
  const [withoutBalanceCheck, withBalanceCheck] = partition(stillAuthorized, e =>
    [ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING].includes(e.type),
  );

  // The balance with blocked funds already sets aside every expense scheduled for payment, these ones included, but
  // only their amounts: what is available for them is that balance plus their own amounts. Each one needs its amount
  // plus the PayPal fee when the collective pays it, like when scheduling (see `checkHasBalanceToPayExpense`). They
  // are paid in the order they were created.
  const toPay: Expense[] = [...withoutBalanceCheck];
  const byCollective = Object.values(groupBy(withBalanceCheck, 'CollectiveId'));
  for (const collectiveExpenses of byCollective) {
    const collective = collectiveExpenses[0].collective || (await collectiveExpenses[0].getCollective());
    const amountsInCollectiveCurrency = new Map<number, number>();
    const neededInCollectiveCurrency = new Map<number, number>();
    for (const expense of collectiveExpenses) {
      const fxRate = await getFxRate(expense.currency, collective.currency);
      const fee = expense.feesPayer === 'PAYEE' ? 0 : await estimatePaypalPayoutFeeInExpenseCurrency(host, expense);
      amountsInCollectiveCurrency.set(expense.id, roundCentsAmount(expense.amount * fxRate, collective.currency));
      neededInCollectiveCurrency.set(
        expense.id,
        roundCentsAmount((expense.amount + fee) * fxRate, collective.currency),
      );
    }

    const balanceWithBlockedFunds = await collective.getBalanceWithBlockedFunds();
    let available = balanceWithBlockedFunds + sum([...amountsInCollectiveCurrency.values()]);
    for (const expense of sortBy(collectiveExpenses, 'id')) {
      const amount = neededInCollectiveCurrency.get(expense.id)!;
      if (amount > available) {
        await unschedulePayout(expense, 'The collective does not have enough funds to pay this expense anymore');
      } else {
        available -= amount;
        toPay.push(expense);
      }
    }
  }

  return toPay;
};

export const payExpensesBatch = async (expenses: Expense[]): Promise<Expense[]> => {
  const [firstExpense] = expenses;
  const isSameHost = expenses.every(
    e =>
      !isNil(e.collective?.HostCollectiveId) &&
      e.collective.HostCollectiveId === firstExpense.collective!.HostCollectiveId,
  );
  if (!isSameHost) {
    throw new Error('All expenses should have collective prop populated and belong to the same Host.');
  }

  const host = await firstExpense.collective!.getHostCollective();
  if (!host) {
    throw new Error(`Could not find the host reimbursing the expense.`);
  }

  const connectedAccount = await host.getAccountForPaymentProvider(PROVIDER_NAME);
  await Promise.all(
    expenses.map(expense => applyBalanceAccountingCategoryFromConnectedAccount(expense, connectedAccount)),
  );

  const getExpenseItem = expense => ({
    note: getPayoutItemNote(expense),
    amount: {
      currency: expense.currency,
      value: round(expense.amount / 100, 2).toString(),
    },
    receiver: expense.PayoutMethod.data.email,
    sender_item_id: expense.id,
  });

  // Map expense items...
  const items = expenses.map(getExpenseItem);
  const sender_batch_id = uuid();

  const requestBody = {
    sender_batch_header: {
      recipient_type: 'EMAIL',
      email_message: 'Good news, your expense was paid!',
      email_subject: `Expense Payout for ${firstExpense.collective!.name}`,
      sender_batch_id,
    },
    items,
  };

  let response: PayoutRequestResult | PayoutError;
  let parsedErrorResponse: PayoutError | undefined;
  try {
    response = await paypal.executePayouts(connectedAccount!, requestBody);
    // Detect and throw parsed PayoutError
    if (!('batch_header' in response) && 'name' in response) {
      parsedErrorResponse = response;
      throw response;
    }
    // Safeguard against unexpected responses.
    assert(
      'batch_header' in response && response.batch_header.payout_batch_id,
      'PayPal Payouts response failed to return batch_header',
    );
  } catch (error) {
    reportErrorToSentry(error as Error, { feature: FEATURE.PAYPAL_PAYOUTS });
    // Parsed PayPal error responses are persisted as-is so their structured `details` items reach
    // host admins. Anything else is stringified.
    const activityError = parsedErrorResponse ?? {
      message: (error as Error).message,
      details: safeJsonStringify(error),
    };
    const updateExpenses = expenses.map(async e => {
      await e.update({ status: status.ERROR, data: { ...e.data, error } });
      const user = await models.User.findByPk(e.lastEditedById);
      await e.createActivity(activities.COLLECTIVE_EXPENSE_ERROR, user, {
        error: activityError,
        isSystem: true,
      });

      // Terminal failure of each payout attempt (batch submit)
      recordPaymentOutcome({
        provider: MetricProvider.PAYPAL,
        flow: MetricFlow.PAYOUT,
        method: e.PayoutMethod?.type ?? PayoutMethodTypes.PAYPAL,
        outcome: MetricEvent.FAILED,
        errorType: mapErrorToType(error),
      });

      return e;
    });
    return Promise.all(updateExpenses);
  }

  const updateExpenses = expenses.map(async e => {
    await e.update({ data: { ...e.data, ...response.batch_header }, status: status.PROCESSING });
    const user = await models.User.findByPk(e.lastEditedById);
    await e.createActivity(activities.COLLECTIVE_EXPENSE_PROCESSING, user, {
      payoutResponse: response.batch_header,
    });
    return e;
  });
  return Promise.all(updateExpenses);
};

type PayoutItemError = NonNullable<PayoutItemDetails['errors']> | { message: string };

/** Stored when the provider reports a failed item without any error payload. */
const getStatusDerivedError = (item: PayoutItemDetails): PayoutItemError => ({
  message: `PayPal payout item ${item.transaction_status}`,
});

/**
 * PayPal omits `errors` from some failed batch items, and the webhook that used to fetch them is
 * disabled (see opencollective/opencollective#8789). Ask the payout item endpoint instead and fall
 * back to a status-derived message so the stored error is never empty.
 *
 * Provider payloads are stored as-is: `sanitizeErrorData` (`server/graphql/common/activities.ts`)
 * is what filters them before they reach clients, so keeping the raw item and error preserves
 * debugging data (`debug_id`, error `details`, links, transaction ids).
 */
const fetchPayoutItemError = async (
  item: PayoutItemDetails,
  expense: Expense,
  host: Collective,
): Promise<{ error: PayoutItemError; payoutItem: PayoutItemDetails; retrievalFailed?: boolean }> => {
  if (item.errors) {
    return { error: item.errors, payoutItem: item };
  }

  try {
    const connectedAccount = await host.getAccountForPaymentProvider(PROVIDER_NAME);
    const payoutItem = await paypal.getPayoutItem(connectedAccount!, item.payout_item_id);
    return { error: payoutItem?.errors ?? getStatusDerivedError(item), payoutItem: payoutItem ?? item };
  } catch (e) {
    logger.error(`PayPal: failed to fetch payout item ${item.payout_item_id} for expense #${expense.id}`, e);
    reportErrorToSentry(e as Error, {
      feature: FEATURE.PAYPAL_PAYOUTS,
      extra: { expenseId: expense.id, payoutItemId: item.payout_item_id },
    });
    // Flag the activity so the backfill script retries: the fallback message below is not conclusive
    return { error: getStatusDerivedError(item), payoutItem: item, retrievalFailed: true };
  }
};

/** Fields of `expense.data` that point to the last payout of an expense */
export const PAYOUT_BATCH_DATA_KEYS = ['payout_batch_id', 'batch_status', 'sender_batch_header'];

export const checkBatchItemStatus = async (
  item: PayoutItemDetails,
  expense: Expense,
  host: Collective,
): Promise<Expense> => {
  // Reload up-to-date values to avoid race conditions when processing batches.
  await expense.reload();
  if (expense.data.payout_batch_id !== item.payout_batch_id) {
    throw new Error(`Item does not belongs to expense it claims it does.`);
  }

  // Merged into `expense.data` at the end: it also holds taxes and other keys that must be kept
  let itemData: Partial<PayoutItemDetails> = item;
  // The transactions are created before the status is updated: a previous run may have stopped in between
  const recordedPayment = await models.Transaction.findOne({
    where: { ExpenseId: expense.id, kind: TransactionKind.EXPENSE, isRefund: false, RefundTransactionId: null },
  });
  switch (item.transaction_status) {
    case 'SUCCESS':
      if (expense.status !== status.PAID) {
        const fees: Record<string, number> = {};
        // PayPal picks the balance that funds the payout, which can be in a currency that is neither the host's nor the
        // expense's. Its rate is only the one between the host and the expense when it converted from one to the other.
        const conversion = item.currency_conversion;
        const isHostToExpenseConversion =
          conversion?.from_amount?.currency === host.currency && conversion?.to_amount?.currency === expense.currency;
        const providerExchangeRate = isHostToExpenseConversion ? toNumber(conversion.exchange_rate) : null;
        let fxRate = 1 / (providerExchangeRate || 1);

        // When dealing with multi-currency expenses, if the host has a positive balance in the
        // requested expense currency, PayPal will use that and there will be no currency conversion.
        // It can also convert from a balance in a third currency.
        // But because we record the transactions in the host/collective currency, we need still need to
        // get an FX rate from somewhere. We therefore use our internal system to estimate one.
        const isMultiCurrency = expense.currency !== host.currency;
        if (isMultiCurrency && !providerExchangeRate) {
          try {
            fxRate = await getFxRate(expense.currency, host.currency);
          } catch {
            // We don't want to fail recording the transaction if we can't get an FX rate, but we'll probably
            // want to go back and update it later.
            logger.error(`Could not fetch FX rate when recording expense #${expense.id} payment`);
          }
        }

        if (item.payout_item_fee) {
          const paymentProcessorFeeInExpenseCurrency = floatAmountToCents(toNumber(item.payout_item_fee.value));
          fees['paymentProcessorFeeInHostCurrency'] = roundCentsAmount(
            paymentProcessorFeeInExpenseCurrency * fxRate,
            host.currency,
          );
          if (item.payout_item_fee.currency !== expense.currency) {
            // payout_item_fee is always supposed to be in currency_conversion.to_amount.currency. This is a sanity check just in case
            logger.error(`Payout item fee currency does not match expense #${expense.id} currency`);
            reportMessageToSentry('Payout item fee currency does not match expense currency', {
              extra: { expense: expense.info, item },
            });
          }
        }
        // This will detect that payoutMethodType=PAYPAL and set service=paypal AND type=payout
        await expense.setAndSavePaymentMethodIfMissing();
        const clearedAt = item.time_processed ? new Date(item.time_processed) : new Date();
        if (!recordedPayment) {
          await createTransactionsFromPaidExpense(host, expense, fees, fxRate, { ...item, clearedAt });
        }
        // Mark Expense as Paid, create activity and send notifications
        await expense.markAsPaid({ paidAt: clearedAt, activityData: { payoutItem: item } });

        // Terminal success of the payout attempt (the PAID guard above makes redeliveries no-ops)
        recordPaymentOutcome({
          provider: MetricProvider.PAYPAL,
          flow: MetricFlow.PAYOUT,
          method: expense.PayoutMethod?.type ?? PayoutMethodTypes.PAYPAL,
          outcome: MetricEvent.SUCCEEDED,
        });
      }
      break;
    case 'FAILED':
    case 'BLOCKED':
    case 'REFUNDED':
    case 'RETURNED':
    case 'REVERSED':
      if (expense.status !== status.ERROR) {
        const { error: payoutItemError, payoutItem, retrievalFailed } = await fetchPayoutItemError(item, expense, host);
        // The payee can return the money after a SUCCESS: refund the transactions before the expense is paid again
        if (recordedPayment) {
          await createRefundTransaction(recordedPayment, 0, null, null);
        }
        await expense.setError(expense.lastEditedById);
        // Drop the batch reference so that the expense can be paid again
        itemData = omit(item, PAYOUT_BATCH_DATA_KEYS);
        await expense.update({ data: omit(expense.data, PAYOUT_BATCH_DATA_KEYS) });
        await expense.createActivity(
          activities.COLLECTIVE_EXPENSE_ERROR,
          { id: expense.lastEditedById },
          {
            error: payoutItemError,
            isSystem: true,
            payoutItem,
            ...(retrievalFailed && { errorRetrievalFailed: true }),
          },
        );

        // Terminal failure of the payout attempt (the ERROR guard above makes redeliveries no-ops)
        recordPaymentOutcome({
          provider: MetricProvider.PAYPAL,
          flow: MetricFlow.PAYOUT,
          method: expense.PayoutMethod?.type ?? PayoutMethodTypes.PAYPAL,
          outcome: MetricEvent.FAILED,
          errorType: item.transaction_status === 'REFUNDED' ? ErrorType.FUNDS_REFUNDED : ErrorType.PROVIDER_ERROR,
        });
      }
      break;
    // Ignore cases
    case 'ONHOLD':
    case 'UNCLAIMED': // Link sent to a non-paypal user, waiting for being claimed.
    case 'PENDING':
    default:
      logger.debug(`Expense is still being processed, nothing to do but wait.`);
      break;
  }
  await expense.update({ data: { ...expense.data, ...itemData } });
  return expense;
};

export const checkBatchStatus = async (batch: Expense[]): Promise<Expense[]> => {
  const [firstExpense] = batch;
  const host = await firstExpense.collective!.getHostCollective();
  if (!host) {
    throw new Error(`Could not find the host paying the expense.`);
  }

  const connectedAccount = await host.getAccountForPaymentProvider(PROVIDER_NAME);
  if (!connectedAccount) {
    throw new Error(`Could not find connected account for host ${host.id}`);
  }

  const batchId = firstExpense.data.payout_batch_id as string;
  try {
    const batchInfo = await paypal.getBatchInfo(connectedAccount, batchId);
    const checkExpense = async (expense: Expense): Promise<void> => {
      try {
        const item = batchInfo.items.find(i => i.payout_item.sender_item_id === expense.id.toString());
        if (!item) {
          throw new Error('Could not find expense in payouts batch');
        }
        await checkBatchItemStatus(item, expense, host);
      } catch (e) {
        reportErrorToSentry(e as Error, { feature: FEATURE.PAYPAL_PAYOUTS });
      }
    };

    for (const expense of batch) {
      await checkExpense(expense);
    }
  } catch (error) {
    reportErrorToSentry(error as Error, { feature: FEATURE.PAYPAL_PAYOUTS });
    throw new Error('There was an error fetching the batch info.');
  }
  return batch;
};

// See https://www.paypal.com/lu/business/paypal-business-fees#statement-10
// Amounts are in cents (x100), including for zero-decimal currencies like JPY (¥1,200 => 1200_00).
const PAYPAL_PAYOUT_CAPS_BY_CURRENCY: Partial<
  Record<SupportedCurrency, { domesticMax: number; internationalMax: number }>
> = {
  AUD: { domesticMax: 16_00, internationalMax: 100_00 },
  BRL: { domesticMax: 24_00, internationalMax: 150_00 },
  CAD: { domesticMax: 14_00, internationalMax: 90_00 },
  CZK: { domesticMax: 280_00, internationalMax: 1700_00 },
  DKK: { domesticMax: 84_00, internationalMax: 500_00 },
  EUR: { domesticMax: 12_00, internationalMax: 70_00 },
  HKD: { domesticMax: 110_00, internationalMax: 660_00 },
  HUF: { domesticMax: 3080_00, internationalMax: 18_500_00 },
  ILS: { domesticMax: 50_00, internationalMax: 320_00 },
  JPY: { domesticMax: 1200_00, internationalMax: 8000_00 },
  MYR: { domesticMax: 50_00, internationalMax: 300_00 },
  MXN: { domesticMax: 170_00, internationalMax: 1080_00 },
  TWD: { domesticMax: 440_00, internationalMax: 2700_00 },
  NZD: { domesticMax: 20_00, internationalMax: 120_00 },
  NOK: { domesticMax: 90_00, internationalMax: 540_00 },
  PHP: { domesticMax: 640_00, internationalMax: 3800_00 },
  PLN: { domesticMax: 46_00, internationalMax: 280_00 },
  RUB: { domesticMax: 480_00, internationalMax: 2800_00 },
  SGD: { domesticMax: 20_00, internationalMax: 120_00 },
  SEK: { domesticMax: 100_00, internationalMax: 640_00 },
  CHF: { domesticMax: 16_00, internationalMax: 100_00 },
  THB: { domesticMax: 460_00, internationalMax: 2800_00 },
  GBP: { domesticMax: 10_00, internationalMax: 60_00 },
  USD: { domesticMax: 14_00, internationalMax: 90_00 },
};

/**
 * Tries its best to estimate PayPal payout fees for an expense. The result is an approximate amount that should **NOT**
 * be used for accounting purposes, and should be presented to the user as an estimate.
 *
 * PayPal does not provide a dedicated API endpoint for pre-calculating Payout fees, so this function implements the standard formula based on official documentation:
 * > fee = min(payout_amount * 0.02, fee_cap)
 * where fee_cap varies by currency and whether the transaction is domestic or international.
 *
 * ## Key Considerations:
 * - **No dry-run API**: Fees are only finalized post-transaction, but batch creation responses include a `fees` estimate.
 * - **Factors affecting fees**:
 *   - Sender's country (domestic vs. international caps).
 *   - Recipient currency (conversion fees may apply).
 *   - US API users: Sometimes a flat $0.25 USD per transaction.
 *
 * ## Docs:
 * - Official Payouts Fees: https://developer.paypal.com/docs/payouts/standard/reference/fees/
 * - All fees: https://www.paypal.com/lu/business/paypal-business-fees
 * - Merchant Fees (caps per currency): https://www.paypal.com/us/webapps/mpp/merchant-fees#paypal-payouts
 * - Payouts API Reference: https://developer.paypal.com/docs/api/payments.payouts-batch/v1/
 * - Fee Calculation Details: https://www.paypal.com/us/cshelp/article/how-are-fees-for-payouts-calculated-and-reported-ts2216
 */
export const estimatePaypalPayoutFeeInExpenseCurrency = async (host: Collective, expense: Expense): Promise<number> => {
  const hostCountry = host.countryISO;
  const payee = expense.fromCollective || (await expense.getFromCollective());
  const payeeCountry = payee.countryISO;
  const isDomestic = hostCountry === payeeCountry;
  const baseFee = roundCentsAmount(expense.amount * 0.02, expense.currency);
  // Payouts are sent (and fees charged) in the expense currency, so the cap must be in that currency too
  const caps = PAYPAL_PAYOUT_CAPS_BY_CURRENCY[expense.currency];

  // No known cap for this currency => best-effort: return 2% uncapped (can overestimate for large payouts).
  if (!caps) {
    return baseFee;
  }

  // Return the minimum of the base fee and the cap
  return Math.min(baseFee, isDomestic ? caps.domesticMax : caps.internationalMax);
};
