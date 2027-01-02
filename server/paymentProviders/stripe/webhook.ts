/* eslint-disable camelcase */
import config from 'config';
import debugLib from 'debug';
import { Request } from 'express';
import { omit } from 'lodash';
import moment from 'moment';
import { FindOptions, Op, QueryTypes, Transaction } from 'sequelize';
import type Stripe from 'stripe';
import { v4 as uuid } from 'uuid';

import ActivityTypes from '../../constants/activities';
import { Service } from '../../constants/connected-account';
import { SupportedCurrency } from '../../constants/currencies';
import FEATURE from '../../constants/feature';
import OrderStatuses from '../../constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE, PAYMENT_METHOD_TYPES } from '../../constants/paymentMethods';
import { RefundKind } from '../../constants/refund-kind';
import { TransactionKind } from '../../constants/transaction-kind';
import { TransactionTypes } from '../../constants/transactions';
import { applyBalanceAccountingCategory } from '../../lib/accounting/categorization/balance-accounts';
import { applyContributionAccountingCategoryRules } from '../../lib/accounting/categorization/contribution-rules';
import { getFxRate, isSupportedCurrency } from '../../lib/currency';
import logger from '../../lib/logger';
import { lockUntilResolved } from '../../lib/mutex';
import { applyPendingTierChangeAfterCharge } from '../../lib/order-tier-change';
import {
  createRefundTransaction,
  createSubscription,
  sendEmailNotifications,
  sendOrderFailedEmail,
} from '../../lib/payments';
import { getChargeRetryCount, getNextChargeAndPeriodStartDates, MAX_RETRIES } from '../../lib/recurring-contributions';
import { cleanOrdersLimitForOrder } from '../../lib/security/limit';
import { reportErrorToSentry, reportMessageToSentry } from '../../lib/sentry';
import {
  mapErrorToType,
  MetricEvent,
  MetricFlow,
  MetricProvider,
  recordPaymentOutcome,
} from '../../lib/sentry/metrics';
import stripe, { convertFromStripeAmount, convertToStripeAmount, getDashboardObjectIdURL } from '../../lib/stripe';
import { createTransactionsFromPaidStripeExpense, getPaymentProcessorFeeVendor } from '../../lib/transactions';
import models, { sequelize } from '../../models';
import type Collective from '../../models/Collective';
import Expense, { ExpenseStatus } from '../../models/Expense';
import Order from '../../models/Order';
import PaymentMethod from '../../models/PaymentMethod';
import { PayoutMethodTypes } from '../../models/PayoutMethod';

import { getVirtualCardForTransaction } from './../utils';
import {
  createChargeTransactions,
  createPaymentMethod,
  getPaymentIntentCharge,
  paymentIntentLockKey,
  UNKNOWN_ERROR_MSG,
  userFriendlyErrorMessage,
} from './common';
import { isExpensePayableByCard } from './platform-billing';
import * as virtualcard from './virtual-cards';

const debug = debugLib('stripe');

/** An order loaded with its `collective` and `fromCollective` associations */
type OrderWithAccounts = Order & { collective: Collective; fromCollective: Collective };

const getWhereStripePaymentIntentId = (id: string) => ({
  data: { stripePaymentIntent: { id } },
});

const getPaymentIntentExpenseIdFromMetadata = (stripePaymentIntent: Stripe.PaymentIntent): number | null => {
  const expenseId = parseInt(stripePaymentIntent.metadata?.expenseId);
  return Number.isSafeInteger(expenseId) && expenseId > 0 ? expenseId : null;
};

const isPlatformStripeAccount = (stripeAccount: string | undefined) =>
  !stripeAccount || stripeAccount === config.stripe.accountId;

/**
 * Returns `previousStripePaymentIntents` with the current intent archived in it, if `stripePaymentIntent` replaces it.
 * Keeps every intent created for the expense traceable, so that a late webhook for one of them can still be resolved.
 */
const getPreviousStripePaymentIntentsWithCurrent = (
  data: Expense['data'],
  stripePaymentIntent: Stripe.PaymentIntent,
): Stripe.PaymentIntent[] => {
  const previous = data?.previousStripePaymentIntents ?? [];
  const current = data?.stripePaymentIntent;
  return current?.id && current.id !== stripePaymentIntent.id ? [...previous, current] : previous;
};

/**
 * Card payments of expenses are only recorded for platform invoices, paid either on the platform Stripe account
 * or on the Stripe account of the payee's current host (the one `createExpenseStripePaymentIntent` uses).
 */
const isExpenseCardPaymentAllowed = async (
  expense: Expense,
  stripeAccount: string | undefined,
  transaction: Transaction,
): Promise<boolean> => {
  if (!(await isExpensePayableByCard(expense, { transaction }))) {
    return false;
  } else if (isPlatformStripeAccount(stripeAccount)) {
    return true;
  }

  const payee = expense.fromCollective || (await expense.getFromCollective({ transaction }));
  const payeeHostId = await payee?.getHostCollectiveId();
  const payeeHostStripeAccount =
    payeeHostId &&
    (await models.ConnectedAccount.findOne({
      where: { service: Service.STRIPE, CollectiveId: payeeHostId },
      order: [['createdAt', 'DESC']],
      transaction,
    }));

  return Boolean(payeeHostStripeAccount) && payeeHostStripeAccount.username === stripeAccount;
};

const isPaymentIntentInExpenseHistory = (expense: Expense, stripePaymentIntentId: string) =>
  expense.data?.stripePaymentIntent?.id === stripePaymentIntentId ||
  Boolean(expense.data?.previousStripePaymentIntents?.some(pi => pi?.id === stripePaymentIntentId));

/**
 * Finds the expense a payment intent belongs to.
 *
 * Expenses only reference their *current* payment intent in `data.stripePaymentIntent`, but an older
 * intent can still succeed: a declined intent goes back to `requires_payment_method` and can be confirmed
 * again by the payer, and platform billing confirms the intent before it gets stored on the expense.
 * We fall back on `metadata.expenseId` for these, but only when we can trust it: either the intent is
 * part of the expense history, or the event comes from the platform Stripe account (connected accounts
 * control the metadata of their own payment intents, so it is not trusted on its own for them).
 */
async function findExpenseForStripePaymentIntent(
  stripePaymentIntent: Stripe.PaymentIntent,
  stripeAccount: string | undefined,
  options: Omit<FindOptions<Expense>, 'where'> = {},
): Promise<Expense | null> {
  const expense = await models.Expense.findOne({
    ...options,
    where: getWhereStripePaymentIntentId(stripePaymentIntent.id),
  });
  if (expense) {
    return expense;
  }

  const expenseId = getPaymentIntentExpenseIdFromMetadata(stripePaymentIntent);
  if (!expenseId) {
    return null;
  }

  const expenseFromMetadata = await models.Expense.findByPk(expenseId, options);
  if (!expenseFromMetadata) {
    return null;
  } else if (
    !isPaymentIntentInExpenseHistory(expenseFromMetadata, stripePaymentIntent.id) &&
    !isPlatformStripeAccount(stripeAccount)
  ) {
    // Not reported to Sentry here: callers report the unmatched intent, with the event's context.
    logger.warn(
      `Stripe Webhook: Payment Intent ${stripePaymentIntent.id} references Expense ${expenseId} in its metadata, but is not part of its history`,
    );
    return null;
  }

  return expenseFromMetadata;
}

/**
 * Whether the payment intent was created by this deployment: all our intents point `metadata.to` at our website.
 * The ones that don't come from somewhere else and can never match our database: another deployment sharing
 * the same Stripe account (e.g. local dev or e2e tests against the test account used by staging), or a third
 * party app using the Stripe account a host connected to us.
 */
const isPaymentIntentFromThisDeployment = (stripePaymentIntent: Stripe.PaymentIntent): boolean => {
  const to = stripePaymentIntent.metadata?.to;
  return typeof to === 'string' && to.startsWith(`${config.host.website}/`);
};

const reportUnmatchedSucceededPaymentIntent = (
  targetType: 'Order' | 'Expense',
  stripePaymentIntent: Stripe.PaymentIntent,
  stripeAccount: string,
) => {
  const message = `Stripe Webhook: Could not find ${targetType} for succeeded Payment Intent ${stripePaymentIntent.id}`;
  if (!isPaymentIntentFromThisDeployment(stripePaymentIntent)) {
    logger.info(`${message} (not created by this deployment, ignoring)`);
    return;
  }

  // A succeeded payment intent means the money moved: never drop it silently, someone needs to look at it.
  logger.warn(message);
  reportMessageToSentry(message, {
    extra: {
      paymentIntentId: stripePaymentIntent.id,
      stripeAccount,
      amount: stripePaymentIntent.amount,
      currency: stripePaymentIntent.currency,
      metadata: stripePaymentIntent.metadata,
    },
  });
};

export async function createOrUpdatePaymentMethod(
  PaymentMethodCollectiveId: number,
  CreatedByUserId: number,
  stripeAccount: string,
  stripePaymentIntent: Stripe.PaymentIntent,
  { transaction }: { transaction?: Transaction } = {},
): Promise<PaymentMethod> {
  const stripePaymentMethodId =
    typeof stripePaymentIntent.payment_method === 'string'
      ? stripePaymentIntent.payment_method
      : stripePaymentIntent.payment_method?.id;

  const isPlatformAccount = stripeAccount === config.stripe.accountId;
  const matchingPaymentMethod = await models.PaymentMethod.findOne({
    where: {
      CollectiveId: PaymentMethodCollectiveId,
      data: {
        stripePaymentMethodId,
        stripeAccount: isPlatformAccount ? { [Op.or]: [stripeAccount, null] } : stripeAccount,
      },
    },
    transaction,
  });

  if (matchingPaymentMethod) {
    return matchingPaymentMethod;
  }

  const stripePaymentMethod = await stripe.paymentMethods.retrieve(stripePaymentMethodId, {
    stripeAccount,
  });

  const stripeCustomer = stripePaymentMethod.customer
    ? typeof stripePaymentMethod.customer === 'string'
      ? stripePaymentMethod.customer
      : stripePaymentMethod.customer?.id
    : typeof stripePaymentIntent.customer === 'string'
      ? stripePaymentIntent.customer
      : stripePaymentIntent.customer?.id;

  const pm = await createPaymentMethod(
    {
      stripeAccount,
      stripePaymentMethod,
      stripeCustomer,
      originPaymentIntent: stripePaymentIntent,
      CollectiveId: PaymentMethodCollectiveId,
      CreatedByUserId: CreatedByUserId,
    },
    { transaction },
  );

  return pm;
}

export async function createOrUpdateOrderStripePaymentMethod(
  order: Order,
  stripeAccount: string,
  stripePaymentIntent: Stripe.PaymentIntent,
): Promise<PaymentMethod> {
  const stripePaymentMethodId =
    typeof stripePaymentIntent.payment_method === 'string'
      ? stripePaymentIntent.payment_method
      : stripePaymentIntent.payment_method?.id;

  const orderPaymentMethod = await models.PaymentMethod.findByPk(order.PaymentMethodId);
  // order paymentMethod already saved.
  if (orderPaymentMethod?.data?.stripePaymentMethodId === stripePaymentMethodId) {
    return orderPaymentMethod;
  }

  const pm = await createOrUpdatePaymentMethod(
    order.FromCollectiveId,
    order.CreatedByUserId,
    stripeAccount,
    stripePaymentIntent,
  );
  await order.update({
    PaymentMethodId: pm.id,
  });

  return pm;
}

export const mandateUpdated = async (event: Stripe.Event) => {
  const stripeAccount = event.account ?? config.stripe.accountId;

  const stripeMandate = event.data.object as Stripe.Mandate;

  const stripePaymentMethodId =
    typeof stripeMandate.payment_method === 'string' ? stripeMandate.payment_method : stripeMandate.payment_method.id;

  await sequelize.transaction(async transaction => {
    const paymentMethod = await models.PaymentMethod.findOne({
      where: {
        data: {
          stripePaymentMethodId,
        },
      },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    if (!paymentMethod) {
      const stripePaymentMethod = await stripe.paymentMethods.retrieve(stripePaymentMethodId, {
        stripeAccount,
      });

      if (!PAYMENT_METHOD_TYPES.includes(stripePaymentMethod.type as PAYMENT_METHOD_TYPE)) {
        return;
      }

      await createPaymentMethod(
        {
          stripePaymentMethod,
          stripeCustomer:
            typeof stripePaymentMethod.customer === 'string'
              ? stripePaymentMethod.customer
              : stripePaymentMethod.customer?.id,
          stripeAccount,
          extraData: {
            stripeMandate,
          },
        },
        { transaction },
      );

      return;
    } else {
      await paymentMethod.update(
        {
          saved: stripeMandate.type === 'multi_use' && stripeMandate.status !== 'inactive',
          data: {
            ...paymentMethod.data,
            stripeMandate,
          },
        },
        {
          transaction,
        },
      );
    }
    return;
  });
};

export async function stripePaymentIntentSucceeded(event: Stripe.Event) {
  const stripePaymentIntent = event.data.object as Stripe.PaymentIntent;

  return lockUntilResolved(paymentIntentLockKey(stripePaymentIntent), async () => {
    const target = await paymentIntentTarget(stripePaymentIntent);

    switch (target) {
      case 'EXPENSE': {
        return handleExpensePaymentIntentSucceeded(event);
      }
      case 'ORDER':
      default: {
        return handleOrderPaymentIntentSucceeded(event);
      }
    }
  });
}

const handleOrderPaymentIntentSucceeded = async (event: Stripe.Event) => {
  const stripeAccount = event.account ?? config.stripe.accountId;
  const stripePaymentIntent = event.data.object as Stripe.PaymentIntent;

  let charge = stripePaymentIntent.latest_charge || getPaymentIntentCharge(stripePaymentIntent);
  if (typeof charge === 'string') {
    charge = await stripe.charges.retrieve(charge, { stripeAccount });
  }

  const order = await models.Order.findOne({
    where: getWhereStripePaymentIntentId(stripePaymentIntent.id),
    include: [
      { association: 'collective', required: true },
      { association: 'fromCollective', required: true },
      { association: 'createdByUser', required: true },
    ],
  });

  if (!order) {
    // Hosts connect their own Stripe accounts, so we can receive intents that have nothing to do with us:
    // only report the ones we created, which all carry their order ID.
    if (!stripePaymentIntent.metadata?.orderId) {
      logger.debug(`Stripe Webhook: Could not find Order for Payment Intent ${stripePaymentIntent.id}`);
      return;
    }

    // Synchronous card payments are recorded right away and move their intent to `previousStripePaymentIntents`
    // before this webhook arrives. Only a recorded charge proves the payment is in the ledger: report everything else.
    const existingChargeTransaction =
      charge?.id &&
      (await models.Transaction.findOne({ attributes: ['id'], where: { data: { charge: { id: charge.id } } } }));
    if (!existingChargeTransaction) {
      reportUnmatchedSucceededPaymentIntent('Order', stripePaymentIntent, stripeAccount);
    }
    return;
  }

  // Only the intents that we created pay for an order
  if (!isPaymentIntentFromThisDeployment(stripePaymentIntent)) {
    const message = `Stripe Webhook: PaymentIntent ${stripePaymentIntent.id} of order ${order.id} was not created by this deployment`;
    logger.error(message);
    reportMessageToSentry(message, { extra: { paymentIntentId: stripePaymentIntent.id, orderId: order.id } });
    return;
  }

  const expectedAmount = convertToStripeAmount(order.currency, order.totalAmount);
  const expectedCurrency = order.currency.toLowerCase();
  if (
    stripePaymentIntent.amount !== expectedAmount ||
    stripePaymentIntent.currency?.toLowerCase() !== expectedCurrency
  ) {
    const message = `Stripe Webhook: PaymentIntent ${stripePaymentIntent.id} amount/currency (${stripePaymentIntent.amount} ${stripePaymentIntent.currency}) does not match order ${order.id} (${expectedAmount} ${expectedCurrency})`;
    logger.error(message);
    reportMessageToSentry(message, {
      extra: {
        paymentIntentId: stripePaymentIntent.id,
        paymentIntentAmount: stripePaymentIntent.amount,
        paymentIntentCurrency: stripePaymentIntent.currency,
        paymentIntentStatus: stripePaymentIntent.status,
        orderId: order.id,
        expectedAmount,
        expectedCurrency,
      },
    });
    return;
  }

  // If charge was already processed, ignore event. (Potential edge-case: if the webhook is called while processing a 3DS validation)
  const existingChargeTransaction = await models.Transaction.findOne({
    where: { data: { charge: { id: charge.id } } },
  });
  if (existingChargeTransaction) {
    logger.info(
      `Stripe Webhook: ${existingChargeTransaction.OrderId} already processed charge ${charge.id}, ignoring event ${event.id}`,
    );
    return;
  }

  const paymentMethod = await createOrUpdateOrderStripePaymentMethod(order, stripeAccount, stripePaymentIntent);

  const wasCancelled = order.status === OrderStatuses.CANCELLED;
  // A contribution paused while its payment was in flight (e.g. account frozen) must stay paused once the payment
  // settles. The charge is still recorded, and `cron/10mn/00-handle-batch-subscriptions-update` deactivates the subscription.
  const wasPaused = order.status === OrderStatuses.PAUSED;
  const transaction = await createChargeTransactions(charge, { order });

  // Terminal success of the payment attempt. Emitted after the existing-charge dedupe above and once
  // the ledger records the payment, so redeliveries and settle-twice flows count exactly once.
  recordPaymentOutcome({
    provider: MetricProvider.STRIPE,
    flow: MetricFlow.CONTRIBUTION,
    method: paymentMethod.type,
    outcome: MetricEvent.SUCCEEDED,
  });

  const sideEffects: (() => Promise<unknown>)[] = [
    // Payment is in the ledger: release the orders limit first, so it can't stay locked if a later effect fails
    () => (order.SubscriptionId ? Promise.resolve() : cleanOrdersLimitForOrder(order)),
    () =>
      order.update({
        status: wasCancelled
          ? OrderStatuses.CANCELLED
          : wasPaused
            ? OrderStatuses.PAUSED
            : !order.SubscriptionId
              ? OrderStatuses.PAID
              : OrderStatuses.ACTIVE,
        processedAt: new Date(),
        data: {
          ...omit(order.data, ['stripePaymentIntent']),
          previousStripePaymentIntents: [...(order.data.previousStripePaymentIntents ?? []), stripePaymentIntent],
        },
      }),
    // Apply a tier change waiting for this payment before registering the membership
    () => applyPendingTierChangeAfterCharge(order, transaction),
    () => order.getOrCreateMembers(),
  ];

  // after successful first payment of a recurring subscription where the payment confirmation is async
  // and the subscription is managed by us.
  if (order.interval && !order.SubscriptionId) {
    if (!wasCancelled) {
      sideEffects.push(() =>
        createSubscription(order, { lastChargedAt: transaction.clearedAt || transaction.createdAt }),
      );
    }

    sideEffects.push(() => applyContributionAccountingCategoryRules(order));
  } else if (order.SubscriptionId) {
    const subscription = await models.Subscription.findByPk(order.SubscriptionId);
    order.Subscription = subscription;
    const chargeRetryCount = getChargeRetryCount('success', order);
    const { nextPeriodStart, nextChargeDate } = getNextChargeAndPeriodStartDates('success', order);

    sideEffects.push(() =>
      subscription.update({
        chargeNumber: subscription.chargeNumber + 1,
        lastChargedAt: transaction.clearedAt,
        chargeRetryCount,
        nextPeriodStart,
        nextChargeDate,
      }),
    );
  } else {
    sideEffects.push(() => applyContributionAccountingCategoryRules(order));
  }

  sideEffects.push(() => applyBalanceAccountingCategory(order));

  sendEmailNotifications(order, transaction, { firstPayment: order.interval && !order.SubscriptionId });

  await sideEffects.reduce<Promise<unknown>>(async (promise, effect) => {
    await promise;
    return effect();
  }, Promise.resolve());
};

/** The expense, and whether it has to be marked as paid (in which case the payment date is set) */
type ExpensePaymentResult = [Expense, true, Date] | [Expense | null, false, undefined?];

async function handleExpensePaymentIntentSucceeded(event: Stripe.Event) {
  const stripeAccount = event.account ?? config.stripe.accountId;
  const stripePaymentIntent = event.data.object as Stripe.PaymentIntent;

  let charge = stripePaymentIntent.latest_charge;
  if (typeof charge === 'string') {
    charge = await stripe.charges.retrieve(charge, { expand: ['balance_transaction'] }, { stripeAccount });
  }

  const [expense, shouldMarkPaid, paidAt] = await sequelize.transaction<ExpensePaymentResult>(async transaction => {
    const expense = await findExpenseForStripePaymentIntent(stripePaymentIntent, event.account, {
      lock: transaction.LOCK.UPDATE,
      transaction,
      include: [
        { association: 'collective', required: true },
        {
          association: 'fromCollective',
          required: true,
          include: [
            {
              association: 'host',
              required: true,
            },
          ],
        },
      ],
    });

    if (!expense) {
      reportUnmatchedSucceededPaymentIntent('Expense', stripePaymentIntent, stripeAccount);
      return [expense, false];
    }

    if (!(await isExpenseCardPaymentAllowed(expense, event.account, transaction))) {
      const message = `Stripe Webhook: Payment Intent ${stripePaymentIntent.id} succeeded for Expense ${expense.id}, which cannot be paid by card. The payment probably needs to be refunded.`;
      logger.error(message);
      reportMessageToSentry(message, {
        extra: { paymentIntentId: stripePaymentIntent.id, expenseId: expense.id, chargeId: charge.id, stripeAccount },
      });
      return [expense, false];
    }

    const expectedAmount = convertToStripeAmount(expense.currency, expense.amount);
    const expectedCurrency = expense.currency.toLowerCase();
    if (
      stripePaymentIntent.amount !== expectedAmount ||
      stripePaymentIntent.currency?.toLowerCase() !== expectedCurrency
    ) {
      const message = `Stripe Webhook: PaymentIntent ${stripePaymentIntent.id} amount/currency (${stripePaymentIntent.amount} ${stripePaymentIntent.currency}) does not match expense ${expense.id} (${expectedAmount} ${expectedCurrency})`;
      logger.error(message);
      reportMessageToSentry(message, {
        extra: {
          paymentIntentId: stripePaymentIntent.id,
          paymentIntentAmount: stripePaymentIntent.amount,
          paymentIntentCurrency: stripePaymentIntent.currency,
          paymentIntentStatus: stripePaymentIntent.status,
          expenseId: expense.id,
          expectedAmount,
          expectedCurrency,
        },
      });
      return [expense, false];
    }

    const existingChargeTransaction = await models.Transaction.findOne({
      where: { data: { charge: { id: charge.id } } },
      transaction,
    });
    if (existingChargeTransaction) {
      logger.info(
        `Stripe Webhook: Expense ${existingChargeTransaction.ExpenseId} already processed charge ${charge.id}, ignoring event ${event.id}`,
      );
      return [expense, false];
    }

    // `markAsPaid` runs after this transaction commits: under the expense lock, the ledger is what tells
    // whether a concurrent delivery for another intent of the same expense already recorded the payment.
    const existingExpenseCredit = await models.Transaction.findOne({
      attributes: ['id'],
      where: {
        ExpenseId: expense.id,
        kind: TransactionKind.EXPENSE,
        type: TransactionTypes.CREDIT,
        isRefund: false,
        RefundTransactionId: null,
      },
      transaction,
    });

    if (expense.status === ExpenseStatus.PAID || existingExpenseCredit) {
      // The expense was already paid by another payment intent (e.g. payer retried with two intents
      // still open): do not record it twice, but make sure the extra payment gets refunded.
      const message = `Stripe Webhook: Payment Intent ${stripePaymentIntent.id} succeeded for Expense ${expense.id}, which is already paid. The payment probably needs to be refunded.`;
      logger.error(message);
      reportMessageToSentry(message, {
        extra: { paymentIntentId: stripePaymentIntent.id, expenseId: expense.id, chargeId: charge.id, stripeAccount },
      });
      return [expense, false];
    }

    const pm = await createOrUpdatePaymentMethod(
      expense.CollectiveId,
      expense.lastEditedById,
      stripeAccount,
      stripePaymentIntent,
      { transaction },
    );

    const balanceTransaction = charge.balance_transaction as Stripe.BalanceTransaction;
    await expense.update(
      {
        data: {
          ...omit(expense.data, ['stripePaymentIntent']),
          previousStripePaymentIntents: [
            ...getPreviousStripePaymentIntentsWithCurrent(expense.data, stripePaymentIntent),
            stripePaymentIntent,
          ],
        },
        PaymentMethodId: pm.id,
        feesPayer: 'PAYEE',
      },
      { transaction },
    );
    await createTransactionsFromPaidStripeExpense(expense, balanceTransaction, charge, {
      sequelizeTransaction: transaction,
    });

    const paidAtField = (charge as Stripe.Charge).created;
    const paidAt = paidAtField ? moment.unix(paidAtField).toDate() : new Date();
    return [expense, true, paidAt];
  });

  if (shouldMarkPaid) {
    await expense.markAsPaid({ paidAt });

    // Terminal success of the payout attempt. Emitted only when this delivery records the payment
    // (redeliveries are deduped on the charge transaction and never reach this line).
    // The payout method is not necessarily Stripe: platform billing uses a STRIPE payout method,
    // but card-funded expense payments carry the payee's method, so load the real one.
    const payoutMethod = await expense.getPayoutMethod();
    recordPaymentOutcome({
      provider: MetricProvider.STRIPE,
      flow: MetricFlow.PAYOUT,
      method: payoutMethod?.type ?? PayoutMethodTypes.STRIPE,
      outcome: MetricEvent.SUCCEEDED,
    });
  }
}

async function paymentIntentTarget(stripePaymentIntent: Stripe.PaymentIntent): Promise<'ORDER' | 'EXPENSE'> {
  const result = await sequelize.query<{ target: 'ORDER' | 'EXPENSE' }>(
    `
    (
      SELECT 'ORDER' as "target"
      FROM "Orders" WHERE "data"#>>'{stripePaymentIntent,id}' = :stripePaymentIntentId
      AND "deletedAt" IS NULL LIMIT 1
    )
    UNION ALL
    (
      SELECT 'EXPENSE' as "target"
      FROM "Expenses" WHERE "data"#>>'{stripePaymentIntent,id}' = :stripePaymentIntentId
      AND "deletedAt" IS NULL LIMIT 1
    )
  `,
    {
      type: QueryTypes.SELECT,
      raw: true,
      replacements: { stripePaymentIntentId: stripePaymentIntent.id },
    },
  );

  if (result?.length) {
    return result[0].target;
  }

  // The intent is not the current one of any order/expense (e.g. retried after a decline). Expense payment
  // intents carry their expense ID in their metadata: let the expense handler resolve (and validate) it.
  if (getPaymentIntentExpenseIdFromMetadata(stripePaymentIntent)) {
    return 'EXPENSE';
  }

  return 'ORDER';
}

export const stripePaymentIntentProcessing = async (event: Stripe.Event) => {
  const stripePaymentIntent = event.data.object as Stripe.PaymentIntent;

  return lockUntilResolved(paymentIntentLockKey(stripePaymentIntent), async () => {
    const target = await paymentIntentTarget(stripePaymentIntent);

    switch (target) {
      case 'EXPENSE': {
        return handleExpensePaymentIntentProcessing(event);
      }
      case 'ORDER':
      default: {
        return handleOrderPaymentIntentProcessing(event);
      }
    }
  });
};

async function handleOrderPaymentIntentProcessing(event: Stripe.Event) {
  const stripePaymentIntent = event.data.object as Stripe.PaymentIntent;

  const stripeAccount = event.account ?? config.stripe.accountId;

  await sequelize.transaction(async transaction => {
    const order = await models.Order.findOne({
      where: {
        status: [OrderStatuses.NEW, OrderStatuses.PROCESSING, OrderStatuses.ERROR, OrderStatuses.ACTIVE],
        ...getWhereStripePaymentIntentId(stripePaymentIntent.id),
      },
      transaction,
      lock: transaction.LOCK.UPDATE,
      include: [
        { association: 'collective', required: true },
        { association: 'fromCollective', required: true },
        { association: 'createdByUser', required: true },
      ],
    });

    if (!order) {
      logger.debug(`Stripe Webhook: Could not find Order for Payment Intent ${stripePaymentIntent.id}`);
      return;
    }

    let pm = await models.PaymentMethod.findOne({
      where: {
        data: {
          stripePaymentMethodId: stripePaymentIntent.payment_method,
          stripeAccount,
        },
      },
      transaction,
    });

    if (!pm) {
      const stripePaymentMethod = await stripe.paymentMethods.retrieve(stripePaymentIntent.payment_method as string, {
        stripeAccount,
      });

      const stripeCustomer = stripePaymentMethod.customer
        ? typeof stripePaymentMethod.customer === 'string'
          ? stripePaymentMethod.customer
          : stripePaymentMethod.customer?.id
        : typeof stripePaymentIntent.customer === 'string'
          ? stripePaymentIntent.customer
          : stripePaymentIntent.customer?.id;

      pm = await createPaymentMethod(
        {
          stripePaymentMethod,
          stripeAccount,
          stripeCustomer,
          originPaymentIntent: stripePaymentIntent,
          CollectiveId: order.FromCollectiveId,
          CreatedByUserId: order.CreatedByUserId,
        },
        { transaction },
      );
    }

    await order.update(
      {
        status: OrderStatuses.PROCESSING,
        PaymentMethodId: pm.id,
        data: { ...order.data, stripePaymentIntent: stripePaymentIntent },
      },
      { transaction },
    );

    sendEmailNotifications(order);
  });
}

async function handleExpensePaymentIntentProcessing(event: Stripe.Event) {
  const stripePaymentIntent = event.data.object as Stripe.PaymentIntent;

  const stripeAccount = event.account ?? config.stripe.accountId;

  await sequelize.transaction(async transaction => {
    const expense = await findExpenseForStripePaymentIntent(stripePaymentIntent, stripeAccount, {
      transaction,
      lock: transaction.LOCK.UPDATE,
      include: [
        { association: 'collective', required: true },
        { association: 'fromCollective', required: true },
      ],
    });

    if (!expense) {
      reportMessageToSentry(`Stripe Webhook: Could not find Expense for Payment Intent ${stripePaymentIntent.id}`, {
        extra: { event },
      });
      return;
    } else if (expense.status === ExpenseStatus.PAID) {
      // Late or out-of-order event: the payment was already recorded, don't move the expense back to PROCESSING
      logger.info(
        `Stripe Webhook: Expense ${expense.id} is already paid, ignoring processing event for Payment Intent ${stripePaymentIntent.id}`,
      );
      return;
    }

    if (!(await isExpenseCardPaymentAllowed(expense, stripeAccount, transaction))) {
      reportMessageToSentry(
        `Stripe Webhook: Payment Intent ${stripePaymentIntent.id} is processing for Expense ${expense.id}, which cannot be paid by card`,
        { extra: { paymentIntentId: stripePaymentIntent.id, expenseId: expense.id, stripeAccount } },
      );
      return;
    }

    let pm = await models.PaymentMethod.findOne({
      where: {
        data: {
          stripePaymentMethodId: stripePaymentIntent.payment_method,
          stripeAccount,
        },
      },
      transaction,
    });

    if (!pm) {
      const stripePaymentMethod = await stripe.paymentMethods.retrieve(stripePaymentIntent.payment_method as string, {
        stripeAccount,
      });

      const stripeCustomer = stripePaymentMethod.customer
        ? typeof stripePaymentMethod.customer === 'string'
          ? stripePaymentMethod.customer
          : stripePaymentMethod.customer?.id
        : typeof stripePaymentIntent.customer === 'string'
          ? stripePaymentIntent.customer
          : stripePaymentIntent.customer?.id;

      pm = await createPaymentMethod(
        {
          stripePaymentMethod,
          stripeAccount,
          stripeCustomer,
          originPaymentIntent: stripePaymentIntent,
          CollectiveId: expense.CollectiveId,
          CreatedByUserId: expense.lastEditedById,
        },
        { transaction },
      );
    }

    await expense.update(
      {
        status: ExpenseStatus.PROCESSING,
        feesPayer: 'PAYEE',
        PaymentMethodId: pm.id,
        data: {
          ...expense.data,
          previousStripePaymentIntents: getPreviousStripePaymentIntentsWithCurrent(expense.data, stripePaymentIntent),
          stripePaymentIntent: stripePaymentIntent,
        },
      },
      { transaction },
    );
  });
}

export async function stripePaymentIntentFailed(event: Stripe.Event) {
  const stripePaymentIntent = event.data.object as Stripe.PaymentIntent;

  return lockUntilResolved(paymentIntentLockKey(stripePaymentIntent), async () => {
    const target = await paymentIntentTarget(stripePaymentIntent);

    switch (target) {
      case 'EXPENSE': {
        return handleExpensePaymentIntentFailed(event);
      }
      case 'ORDER':
      default: {
        return handleOrderPaymentIntentFailed(event);
      }
    }
  });
}

const handleOrderPaymentIntentFailed = async (event: Stripe.Event) => {
  const stripePaymentIntent = event.data.object as Stripe.PaymentIntent;
  const order = await models.Order.findOne({
    where: getWhereStripePaymentIntentId(stripePaymentIntent.id),
    include: [
      { association: 'collective', required: true },
      { association: 'fromCollective', required: true },
      { association: 'createdByUser', required: true },
      { association: 'paymentMethod', required: false },
    ],
  });

  if (!order) {
    logger.debug(`Stripe Webhook: Could not find Order for Payment Intent ${stripePaymentIntent.id}`);
    return;
  }

  const charge = getPaymentIntentCharge(stripePaymentIntent);
  const reason = stripePaymentIntent.last_payment_error?.message || charge?.failure_message || 'unknown';
  const errorCode = stripePaymentIntent.last_payment_error?.code;
  logger.info(
    `Stripe Webook: Payment Intent failed for Order #${order.id}. Reason: ${reason}${errorCode ? ` (${errorCode})` : ''}`,
  );

  const wasCancelled = order.status === OrderStatuses.CANCELLED;
  const wasPaused = order.status === OrderStatuses.PAUSED;
  const wasAlreadyFailed = order.status === OrderStatuses.ERROR;
  await order.update({
    status: wasCancelled ? OrderStatuses.CANCELLED : wasPaused ? OrderStatuses.PAUSED : OrderStatuses.ERROR,
    data: { ...order.data, stripePaymentIntent: stripePaymentIntent },
  });

  // Terminal failure of the payment attempt. Counted only when the order transitions to ERROR, which
  // keeps redeliveries of the same event from double-counting. `REQUIRE_CLIENT_CONFIRMATION` (3DS)
  // failures still land here once the attempt is terminally declined.
  if (!wasCancelled && !wasAlreadyFailed) {
    recordPaymentOutcome({
      provider: MetricProvider.STRIPE,
      flow: MetricFlow.CONTRIBUTION,
      method: order.paymentMethod?.type ?? 'unknown',
      outcome: MetricEvent.FAILED,
      errorType: mapErrorToType(stripePaymentIntent.last_payment_error || reason),
    });
  }

  const userFriendlyError =
    userFriendlyErrorMessage({ message: reason, code: stripePaymentIntent.last_payment_error?.code }) ||
    UNKNOWN_ERROR_MSG;

  // A paused contribution is not retried (nor cancelled after too many failures): it stays paused until resumed
  if (order.SubscriptionId && !wasPaused) {
    const subscription = await models.Subscription.findByPk(order.SubscriptionId);
    order.Subscription = subscription;
    const chargeRetryCount = getChargeRetryCount('failure', order);

    const exceededAttempts = chargeRetryCount >= MAX_RETRIES;

    if (exceededAttempts) {
      await subscription.update({
        isActive: false,
        deactivatedAt: new Date(),
      });
      await order.update({ status: OrderStatuses.CANCELLED });
    } else {
      const { nextPeriodStart, nextChargeDate } = getNextChargeAndPeriodStartDates('failure', order);
      await subscription.update({
        chargeRetryCount,
        nextPeriodStart,
        nextChargeDate,
      });
    }
  }

  sendOrderFailedEmail(order, userFriendlyError);
};

/** The expense, and whether it transitioned to ERROR */
type ExpenseFailureResult = [Expense, true] | [Expense | null, false];

async function handleExpensePaymentIntentFailed(event: Stripe.Event) {
  const stripePaymentIntent = event.data.object as Stripe.PaymentIntent;
  const charge = getPaymentIntentCharge(stripePaymentIntent);
  const reason = stripePaymentIntent.last_payment_error?.message || charge?.failure_message || 'unknown';

  // Lock the expense: the webhook lock is per payment intent, so a success for another intent of the same
  // expense can be handled concurrently, and a failure must never overwrite a recorded payment.
  const [expense, isTerminalFailure] = await sequelize.transaction<ExpenseFailureResult>(async transaction => {
    const expense = await findExpenseForStripePaymentIntent(stripePaymentIntent, event.account, {
      transaction,
      lock: transaction.LOCK.UPDATE,
      include: [
        { association: 'collective', required: true },
        { association: 'fromCollective', required: true },
      ],
    });

    if (!expense) {
      reportMessageToSentry(`Stripe Webhook: Could not find Expense for Payment Intent ${stripePaymentIntent.id}`, {
        extra: { event },
      });
      return [null, false];
    }

    if (!(await isExpenseCardPaymentAllowed(expense, event.account, transaction))) {
      reportMessageToSentry(
        `Stripe Webhook: Payment Intent ${stripePaymentIntent.id} failed for Expense ${expense.id}, which cannot be paid by card`,
        { extra: { paymentIntentId: stripePaymentIntent.id, expenseId: expense.id, stripeAccount: event.account } },
      );
      return [null, false];
    }

    logger.info(`Stripe Webook: Payment Intent failed for Expense #${expense.id}. Reason: ${reason}`);

    const isCurrentPaymentIntent = expense.data?.stripePaymentIntent?.id === stripePaymentIntent.id;
    if (!isCurrentPaymentIntent || expense.status === ExpenseStatus.PAID) {
      return [expense, false];
    } else if (expense.status === ExpenseStatus.PROCESSING) {
      await expense.update(
        {
          status: ExpenseStatus.ERROR,
          data: {
            ...omit(expense.data, ['stripePaymentIntent']),
            previousStripePaymentIntents: [...(expense.data.previousStripePaymentIntents ?? []), stripePaymentIntent],
          },
        },
        { transaction },
      );
      return [expense, true];
    } else {
      // The payment failed straight away (e.g. card declined): the intent goes back to `requires_payment_method`
      // and the payer can retry it with another card. Keep it as the current intent so the retry is recorded
      // and `createExpenseStripePaymentIntent` reuses it instead of opening a second live intent.
      await expense.update({ data: { ...expense.data, stripePaymentIntent } }, { transaction });
      return [expense, false];
    }
  });

  // Terminal failure of the payout attempt: counted only when the expense transitions to ERROR, so
  // redeliveries and failures arriving for already-settled expenses are not counted twice.
  // The payout method is not necessarily Stripe (card-funded expense payments carry the payee's
  // method), so load the real one rather than assuming STRIPE.
  if (isTerminalFailure) {
    const payoutMethod = await expense.getPayoutMethod();
    recordPaymentOutcome({
      provider: MetricProvider.STRIPE,
      flow: MetricFlow.PAYOUT,
      method: payoutMethod?.type ?? PayoutMethodTypes.STRIPE,
      outcome: MetricEvent.FAILED,
      errorType: mapErrorToType(stripePaymentIntent.last_payment_error || reason),
    });
  }
}

// Final statuses an Order returns to when its dispute is won, so it is not revived as PAID
const DISPUTE_WON_RESTORED_ORDER_STATUSES = [
  OrderStatuses.REFUNDED,
  OrderStatuses.CANCELLED,
  OrderStatuses.REJECTED,
  OrderStatuses.EXPIRED,
];

// A lost dispute records a refund, so only statuses that already mean "refunded" are kept
const DISPUTE_LOST_RESTORED_ORDER_STATUSES = [OrderStatuses.REFUNDED, OrderStatuses.REJECTED];

/**
 * Moves a DISPUTED Order out of DISPUTED once its dispute is closed: back to the status it had before the
 * dispute when that is one of `restoredStatuses`, otherwise to `defaultStatus`.
 */
const closeOrderDispute = async (order: Order, defaultStatus: OrderStatuses, restoredStatuses: OrderStatuses[]) => {
  if (order.status !== OrderStatuses.DISPUTED) {
    return;
  }

  const statusBeforeDispute = order.data?.statusBeforeDispute;
  const status = restoredStatuses.includes(statusBeforeDispute!) ? statusBeforeDispute : defaultStatus;
  await order.update({ status, data: omit(order.data, 'statusBeforeDispute') });
};

export const chargeDisputeCreated = async (event: Stripe.Event) => {
  const dispute = event.data.object as Stripe.Dispute;
  const chargeTransaction = await models.Transaction.findOne({
    where: { data: { charge: { id: dispute.charge } } },
    include: [
      {
        model: models.Order,
        required: true,
        include: [
          { model: models.Subscription, required: false },
          {
            model: models.Collective,
            as: 'collective',
            include: [{ model: models.Collective, as: 'host', foreignKey: 'HostCollectiveId', required: true }],
          },
          { model: models.Collective, as: 'fromCollective' },
          models.Tier,
        ],
      },
      {
        model: models.User,
        required: true,
        as: 'createdByUser',
      },
    ],
  });

  if (!chargeTransaction) {
    return;
  }

  const user = chargeTransaction.createdByUser!;

  const transactions = await models.Transaction.findAll({
    where: {
      TransactionGroup: chargeTransaction.TransactionGroup,
    },
    include: {
      model: models.Order,
      required: true,
      include: [models.Subscription],
    },
  });

  // Block User from creating any new Orders
  await user.limitFeature(FEATURE.ORDER, `Charge disputed for transaction #${chargeTransaction.id}`);

  await Promise.all(
    transactions.map(async transaction => {
      const order = transaction.Order!;
      // The flag leaves a transaction out of the balance with blocked funds. It's for the amount received, not for what the
      // payer was debited.
      if (transaction.type !== TransactionTypes.DEBIT || transaction.CollectiveId !== order.FromCollectiveId) {
        await transaction.update({ isDisputed: true });
      }
      if (order.status !== OrderStatuses.DISPUTED) {
        // Keep the previous status so `chargeDisputeClosed` can restore it
        await order.update({
          status: OrderStatuses.DISPUTED,
          data: { ...order.data, statusBeforeDispute: order.status },
        });

        if (order.SubscriptionId) {
          await order.Subscription.deactivate();
        }
      }
    }),
  );

  const order = chargeTransaction.Order as OrderWithAccounts;
  await models.Activity.create({
    type: ActivityTypes.ORDER_DISPUTE_CREATED,
    CollectiveId: order.collective.id,
    FromCollectiveId: order.FromCollectiveId,
    OrderId: order.id,
    HostCollectiveId: order.collective.HostCollectiveId,
    data: {
      order: order.info,
      fromAccountInfo: order.data?.fromAccountInfo,
      fromCollective: order.fromCollective.info,
      host: order.collective.host?.info,
      toCollective: order.collective.info,
      tierName: order.Tier?.name,
      reason: dispute.reason,
      paymentProcessorUrl: getDashboardObjectIdURL(dispute.id, event.account),
      dispute,
    },
  });
};

// Charge dispute has been closed on Stripe (with status of: won/lost/closed)
export const chargeDisputeClosed = async (event: Stripe.Event) => {
  const dispute = event.data.object as Stripe.Dispute;
  const chargeTransaction = await models.Transaction.findOne({
    where: { data: { charge: { id: dispute.charge } }, isDisputed: true, type: TransactionTypes.CREDIT },
    include: [
      {
        model: models.Order,
        required: true,
        include: [
          { model: models.Subscription, required: false },
          {
            model: models.Collective,
            as: 'collective',
            include: [{ model: models.Collective, as: 'host', foreignKey: 'HostCollectiveId', required: true }],
          },
          { model: models.Collective, as: 'fromCollective' },
          models.Tier,
        ],
      },
      {
        model: models.User,
        required: true,
        as: 'createdByUser',
      },
    ],
  });
  if (!chargeTransaction) {
    return;
  }

  // Gather the dispute fee details before locking the order, so that it stays locked only while the dispute is recorded
  const disputeFeeDetails = dispute.balance_transactions
    .find(tx => tx.type === 'adjustment' && tx.reporting_category === 'dispute')
    ?.fee_details?.find(feeDetails => feeDetails.description === 'Dispute fee');
  let disputeFee: {
    currency: SupportedCurrency;
    amount: number;
    fiscalHost: Collective;
    hostCurrencyFxRate: number;
    vendor: Collective;
  } | null = null;
  if (disputeFeeDetails) {
    const currency = disputeFeeDetails.currency.toUpperCase() as SupportedCurrency;
    if (!isSupportedCurrency(currency)) {
      reportMessageToSentry(`Unsupported currency ${currency} for dispute fee`, {
        extra: { dispute, chargeTransaction },
      });
    }

    const fiscalHost = await models.Collective.findByPk(chargeTransaction.HostCollectiveId);
    disputeFee = {
      currency,
      amount: convertFromStripeAmount(currency, Math.abs(disputeFeeDetails.amount)),
      fiscalHost,
      hostCurrencyFxRate: await getFxRate(currency, fiscalHost.currency),
      vendor: await getPaymentProcessorFeeVendor(PAYMENT_METHOD_SERVICE.STRIPE),
    };
  }

  // Process the closed dispute only once, even when Stripe delivers the event several times at the same time
  await chargeTransaction.Order!.lock(
    async () => {
      // Reload to see changes made by a delivery that held the lock before this one, and to keep the lock flag in
      // `order.data`, which is written below
      await chargeTransaction.Order!.reload();

      // A delivery that held the lock before this one already settled the dispute. Also re-read whether the charge
      // was refunded while waiting for the lock.
      const lockedChargeTransaction = await models.Transaction.findByPk(chargeTransaction.id, {
        attributes: ['id', 'isDisputed', 'RefundTransactionId'],
      });
      if (!lockedChargeTransaction?.isDisputed) {
        return;
      }

      const disputeTransaction = await models.Transaction.findOne({
        where: { data: { dispute: { id: dispute.id } } },
      });
      if (disputeTransaction) {
        logger.info(
          `Stripe Webhook: Dispute ${dispute.id} already processed in transaction #${disputeTransaction.id}. Skipping...`,
        );
        return;
      }

      const transactions = await models.Transaction.findAll({
        where: {
          TransactionGroup: chargeTransaction.TransactionGroup,
        },
        include: {
          model: models.Order,
          required: true,
          include: [models.Subscription],
        },
      });

      if (transactions.length > 0) {
        const order = chargeTransaction.Order as OrderWithAccounts;

        const disputeTransaction = dispute.balance_transactions.find(
          tx => tx.type === 'adjustment' && tx.reporting_category === 'dispute',
        );
        const clearedAt = (disputeTransaction?.created && moment.unix(disputeTransaction.created).toDate()) as
          Date | undefined;
        const refundTransactionGroup = uuid();
        // A lost dispute means it was decided as fraudulent
        if (dispute.status === 'lost') {
          await closeOrderDispute(
            order,
            order.SubscriptionId ? OrderStatuses.CANCELLED : OrderStatuses.REFUNDED,
            DISPUTE_LOST_RESTORED_ORDER_STATUSES,
          );

          const paymentMethod = await order.getPaymentMethod();
          if (paymentMethod?.type === PAYMENT_METHOD_TYPE.CREDITCARD) {
            await models.SuspendedAsset.suspendCreditCard(
              paymentMethod,
              `CreditCard was disputed in order ${order.id}`,
            );
          }

          // Create refund transaction for the fraudulent charge
          if (!lockedChargeTransaction.RefundTransactionId) {
            await createRefundTransaction(
              chargeTransaction,
              0,
              {
                ...chargeTransaction.data,
                dispute,
                refundTransactionId: chargeTransaction.id,
              },
              null,
              refundTransactionGroup,
              clearedAt,
              RefundKind.DISPUTE,
            );
          }
          // A won dispute means it was decided as not fraudulent, and a closed inquiry (warning_closed) never escalated
        } else if (dispute.status === 'won' || dispute.status === 'warning_closed') {
          // We should not resume the subscription because a dispute is a strong signal the user does not want to pay anymore
          await closeOrderDispute(
            order,
            order.SubscriptionId ? OrderStatuses.CANCELLED : OrderStatuses.PAID,
            DISPUTE_WON_RESTORED_ORDER_STATUSES,
          );
        }

        // Create transaction for dispute fee debiting the fiscal host
        if (disputeFee) {
          const { currency, amount, fiscalHost, hostCurrencyFxRate, vendor } = disputeFee;
          await models.Transaction.createDoubleEntry({
            type: 'CREDIT',
            HostCollectiveId: null,
            CollectiveId: vendor.id,
            FromCollectiveId: fiscalHost.id,
            OrderId: chargeTransaction.OrderId,
            TransactionGroup: refundTransactionGroup,
            amount: amount,
            netAmountInCollectiveCurrency: amount,
            amountInHostCurrency: amount,
            hostCurrency: currency,
            currency: currency,
            description: 'Stripe Transaction Dispute Fee',
            paymentProcessorFeeInHostCurrency: 0,
            hostFeeInHostCurrency: 0,
            platformFeeInHostCurrency: 0,
            hostCurrencyFxRate,
            kind: TransactionKind.PAYMENT_PROCESSOR_DISPUTE_FEE,
            clearedAt,
            data: { dispute },
            refundKind: RefundKind.DISPUTE,
          });
        }

        // The dispute is settled, whether or not Stripe charged a dispute fee
        if (['won', 'lost', 'warning_closed'].includes(dispute.status)) {
          await Promise.all(
            transactions.map(async transaction => {
              await transaction.update({ isDisputed: false });
            }),
          );

          // A recurring order leaves DISPUTED on its first close, so also look for other charges that are still disputed
          const user = chargeTransaction.createdByUser!;
          const userHasDisputedOrders = await user.hasDisputedOrders();
          const userHasDisputedCharges = await models.Transaction.count({
            where: { CreatedByUserId: user.id, isDisputed: true },
          });
          if (!userHasDisputedOrders && !userHasDisputedCharges) {
            await user.unlimitFeature(FEATURE.ORDER);
          }
        }

        await models.Activity.create({
          type: ActivityTypes.ORDER_DISPUTE_CLOSED,
          CollectiveId: order.collective.id,
          FromCollectiveId: order.FromCollectiveId,
          OrderId: order.id,
          HostCollectiveId: order.collective.HostCollectiveId,
          data: {
            order: order.info,
            fromAccountInfo: order.data?.fromAccountInfo,
            fromCollective: order.fromCollective.info,
            host: order.collective.host?.info,
            toCollective: order.collective.info,
            tierName: order.Tier?.name,
            reason: dispute.status,
            paymentProcessorUrl: getDashboardObjectIdURL(dispute.id, event.account),
            dispute,
          },
        });
      }
    },
    { retries: 10, retryDelay: 500 },
  );
};

// ERROR is live: a failed recurring charge keeps the subscription active for retries, which must stop during the review
const REVIEWABLE_ORDER_STATUSES = [
  OrderStatuses.NEW,
  OrderStatuses.PROCESSING,
  OrderStatuses.PAID,
  OrderStatuses.ACTIVE,
  OrderStatuses.ERROR,
];

// Charge on Stripe had a fraud review opened
export const reviewOpened = async (event: Stripe.Event) => {
  const review = event.data.object as Stripe.Review;
  // Without this, the lookup below would match any transaction that has no payment intent
  if (!review.payment_intent) {
    return;
  }

  const paymentIntentTransaction = await models.Transaction.findOne({
    where: { data: { charge: { payment_intent: review.payment_intent } } },
    include: [
      {
        model: models.Order,
        required: true,
        include: [
          { model: models.Subscription, required: false },
          {
            model: models.Collective,
            as: 'collective',
            foreignKey: 'CollectiveId',
            include: [{ model: models.Collective, as: 'host', foreignKey: 'HostCollectiveId', required: false }],
          },
          { model: models.Collective, as: 'fromCollective', foreignKey: 'FromCollectiveId' },
          models.Tier,
        ],
      },
    ],
  });

  if (!paymentIntentTransaction) {
    return;
  }

  const transactions = await models.Transaction.findAll({
    where: {
      TransactionGroup: paymentIntentTransaction.TransactionGroup,
    },
    include: {
      model: models.Order,
      required: true,
      include: [models.Subscription],
    },
  });

  await Promise.all(
    transactions.map(async transaction => {
      await transaction.update({ isInReview: true });
      const order = transaction.Order!;
      // Only put live orders in review: approving the review restores them as ACTIVE/PAID, which must not
      // revive an order that was cancelled, refunded, disputed or paused in the meantime
      if (REVIEWABLE_ORDER_STATUSES.includes(order.status)) {
        await order.update({ status: OrderStatuses.IN_REVIEW });

        if (order.SubscriptionId) {
          await order.Subscription.deactivate();
        }
      }
    }),
  );

  const order = paymentIntentTransaction.Order as OrderWithAccounts;

  await models.Activity.create({
    type: ActivityTypes.ORDER_REVIEW_OPENED,
    CollectiveId: order.collective.id,
    FromCollectiveId: order.FromCollectiveId,
    OrderId: order.id,
    HostCollectiveId: order.collective.HostCollectiveId,
    data: {
      order: order.info,
      fromAccountInfo: order.data?.fromAccountInfo,
      fromCollective: order.fromCollective.info,
      host: order.collective.host?.info,
      toCollective: order.collective.info,
      tierName: order.Tier?.name,
      reason: review.opened_reason,
      paymentProcessorUrl: getDashboardObjectIdURL(
        typeof review.payment_intent === 'string' ? review.payment_intent : review.payment_intent.id,
        event.account,
      ),
    },
  });
};

// Charge on Stripe had a fraud review closed (either approved/refunded)
export const reviewClosed = async (event: Stripe.Event) => {
  const review = event.data.object as Stripe.Review;
  // Without this, the lookup below would match any transaction that has no payment intent
  if (!review.payment_intent) {
    return;
  }

  const stripePaymentIntentId = review.payment_intent;
  const closedReason = review.closed_reason;
  const clearedAt = (event.created && moment.unix(event.created).toDate()) as Date;

  const paymentIntentTransaction = await models.Transaction.findOne({
    // Refund transactions created by OC copy `data.charge`, so skip them to find the original charge
    where: { isRefund: false, data: { charge: { payment_intent: stripePaymentIntentId } } },
    include: [
      {
        model: models.Order,
        required: true,
        include: [
          { model: models.Subscription, required: false },
          {
            model: models.Collective,
            as: 'collective',
            foreignKey: 'CollectiveId',
            include: [{ model: models.Collective, as: 'host', foreignKey: 'HostCollectiveId', required: false }],
          },
          { model: models.Collective, as: 'fromCollective', foreignKey: 'FromCollectiveId' },
          models.Tier,
        ],
      },
      {
        model: models.User,
        required: true,
        as: 'createdByUser',
      },
    ],
  });

  if (!paymentIntentTransaction) {
    return;
  }

  const user = paymentIntentTransaction.createdByUser!;

  const transactions = await models.Transaction.findAll({
    where: {
      TransactionGroup: paymentIntentTransaction.TransactionGroup,
    },
    include: {
      model: models.Order,
      required: true,
      include: [models.Subscription],
    },
  });

  if (transactions.length > 0) {
    const order = paymentIntentTransaction.Order as OrderWithAccounts;

    // closedReasons: approved, refunded, refunded_as_fraud, disputed, redacted
    if (closedReason === 'refunded_as_fraud' || closedReason === 'refunded') {
      // Also close live orders that never went IN_REVIEW, e.g. when review.opened arrived before the charge was recorded.
      // A PAUSED order (e.g. frozen account) is closed too, otherwise it could be resumed later. It is deliberately not
      // part of REVIEWABLE_ORDER_STATUSES: opening or approving a review must not touch it.
      if (
        order.status === OrderStatuses.IN_REVIEW ||
        order.status === OrderStatuses.PAUSED ||
        REVIEWABLE_ORDER_STATUSES.includes(order.status)
      ) {
        if (order.SubscriptionId) {
          // Drop pending async pause/reactivation so the batch cron does not revive the cancelled subscription
          await order.update({
            status: OrderStatuses.CANCELLED,
            data: { ...omit(order.data, ['needsAsyncReactivation', 'needsAsyncPause']), closedReason },
          });
          if (order.Subscription?.isActive) {
            await order.Subscription.deactivate();
          }
        } else {
          await order.update({ status: OrderStatuses.REFUNDED, data: { ...order.data, closedReason } });
        }
      }

      // Create refund transaction for the fraudulent charge, unless it was already refunded in OC
      if (!paymentIntentTransaction.RefundTransactionId) {
        const transactionGroup = uuid();
        await createRefundTransaction(
          paymentIntentTransaction,
          0,
          {
            ...paymentIntentTransaction.data,
            review: event,
            refundTransactionId: paymentIntentTransaction.id,
          },
          null,
          transactionGroup,
          clearedAt,
        );
      }

      // charge review was determined to be fraudulent
      if (closedReason === 'refunded_as_fraud') {
        await user.limitFeature(
          FEATURE.ORDER,
          `Transactions for group #${paymentIntentTransaction.TransactionGroup} refunded as fraud`,
        );
      } else if (closedReason === 'refunded') {
        await Promise.all(
          transactions.map(async transaction => {
            await transaction.update({ isInReview: false });
          }),
        );
      }
    } else {
      if (order.status === OrderStatuses.IN_REVIEW) {
        if (order.SubscriptionId) {
          await order.update({ status: OrderStatuses.ACTIVE });
          await order.Subscription.activate();
        } else {
          await order.update({ status: OrderStatuses.PAID });
        }
      }

      await Promise.all(
        transactions.map(async transaction => {
          await transaction.update({ isInReview: false });
        }),
      );
    }

    await models.Activity.create({
      type: ActivityTypes.ORDER_REVIEW_CLOSED,
      CollectiveId: order.collective.id,
      FromCollectiveId: order.FromCollectiveId,
      OrderId: order.id,
      HostCollectiveId: order.collective.HostCollectiveId,
      data: {
        order: order.info,
        fromAccountInfo: order.data?.fromAccountInfo,
        fromCollective: order.fromCollective.info,
        host: order.collective.host?.info,
        toCollective: order.collective.info,
        tierName: order.Tier?.name,
        reason: review.closed_reason,
        paymentProcessorUrl: getDashboardObjectIdURL(
          typeof review.payment_intent === 'string' ? review.payment_intent : review.payment_intent.id,
          event.account,
        ),
      },
    });
  }
};

export async function paymentMethodAttached(event: Stripe.Event) {
  const stripePaymentMethod = event.data.object as Stripe.PaymentMethod;

  if (!['us_bank_account', 'sepa_debit', 'bacs_debit'].includes(stripePaymentMethod.type)) {
    return;
  }

  const stripeAccount = event.account ?? config.stripe.accountId;

  const stripeCustomerId =
    typeof stripePaymentMethod.customer === 'string' ? stripePaymentMethod.customer : stripePaymentMethod.customer?.id;

  await sequelize.transaction(async transaction => {
    const stripeCustomerAccount = await models.ConnectedAccount.findOne({
      where: {
        clientId: stripeAccount,
        username: stripeCustomerId,
        service: Service.STRIPE_CUSTOMER,
      },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    if (!stripeCustomerAccount) {
      return;
    }

    const pm = await models.PaymentMethod.findOne({
      where: {
        data: {
          stripePaymentMethodId: stripePaymentMethod.id,
          stripeAccount,
        },
      },
      lock: transaction.LOCK.UPDATE,
      transaction,
    });

    if (pm) {
      await pm.update(
        {
          customerId: stripeCustomerId,
          CollectiveId: stripeCustomerAccount.CollectiveId,
        },
        {
          transaction,
        },
      );
      return;
    }

    await createPaymentMethod(
      {
        stripeAccount,
        stripeCustomer: stripeCustomerId,
        stripePaymentMethod,
        attachedToCustomer: true,
        CollectiveId: stripeCustomerAccount.CollectiveId,
      },
      {
        transaction,
      },
    );
  });
}

const getIssuingVirtualCardId = (event: Stripe.Event): string | undefined => {
  if (event.type.startsWith('issuing_authorization')) {
    return (<Stripe.Issuing.Authorization>event.data.object).card?.id;
  } else if (event.type.startsWith('issuing_transaction')) {
    const card = (<Stripe.Issuing.Transaction>event.data.object).card;
    return typeof card === 'string' ? card : card?.id;
  } else if (event.type.startsWith('issuing_card')) {
    return (<Stripe.Issuing.Card>event.data.object).id;
  }
};

/*
 * Stripe issuing events are currently using account webhooks, meaning
 * that each host with virtual card enabled has an account webhook setup to this endpoint.
 * To validate the webhook we first get the virtual card and associated host.
 * This will be deprecated and unified when these events are migrated to the connect webhook.
 */
async function handleIssuingWebhooks(request: Request<unknown, Stripe.Event>) {
  const unverifiedEvent = <Stripe.Event>request.body;

  if (
    !unverifiedEvent.type.startsWith('issuing_authorization') &&
    !unverifiedEvent.type.startsWith('issuing_transaction') &&
    !unverifiedEvent.type.startsWith('issuing_card')
  ) {
    logger.debug(`Stripe: Webhooks: Received an unsupported issuing event type: ${unverifiedEvent.type}`);
    return;
  }

  // The unverified card is only used to select a host's signing secret.
  const virtualCardId = getIssuingVirtualCardId(unverifiedEvent);
  if (!virtualCardId) {
    throw new Error('virtual card id not set in webhook event');
  }

  const virtualCard = await getVirtualCardForTransaction(virtualCardId);
  if (!virtualCard) {
    logger.debug(`Stripe: Webhooks: Received an event for a virtual card that does not exist: ${virtualCardId}`);
    return;
  }

  const secretOwnerHost = virtualCard.host!;
  const stripeClient = await virtualcard.getStripeClient(secretOwnerHost);
  const webhookSigningSecret = await virtualcard.getWebhookSigninSecret(secretOwnerHost);

  let verifiedEvent: Stripe.Event;
  try {
    verifiedEvent = stripeClient.webhooks.constructEvent(
      request.rawBody,
      request.headers['stripe-signature'],
      webhookSigningSecret,
    );
  } catch {
    throw new Error('Source of event not recognized');
  }

  const verifiedCardId = getIssuingVirtualCardId(verifiedEvent);
  const verifiedCard = verifiedCardId && (await getVirtualCardForTransaction(verifiedCardId));
  if (!verifiedCard || verifiedCard.HostCollectiveId !== secretOwnerHost.id) {
    throw new Error('Source of event not recognized');
  }

  if (virtualcard.isCollectiveNoLongerHostedByCardHost(verifiedCard)) {
    reportMessageToSentry(virtualcard.IGNORED_EVENT_FOR_CARD_OF_FORMER_HOST_MESSAGE, {
      tags: { stripeIssuingEventType: verifiedEvent.type },
      extra: {
        virtualCard: verifiedCard.info,
        collectiveHostCollectiveId: verifiedCard.collective.HostCollectiveId,
        eventId: verifiedEvent.id,
        eventType: verifiedEvent.type,
      },
    });
    // Decline explicitly rather than leaving the outcome to the host's Stripe timeout setting
    if (verifiedEvent.type === 'issuing_authorization.request') {
      const authorizationId = (<Stripe.Issuing.Authorization>verifiedEvent.data.object).id;
      try {
        await stripeClient.issuing.authorizations.decline(authorizationId, {
          // eslint-disable-next-line camelcase
          metadata: { oc_decline_code: 'collective_host_changed' },
        });
      } catch (e) {
        reportErrorToSentry(e as Error, {
          extra: { virtualCard: verifiedCard.info, authorizationId, eventId: verifiedEvent.id },
        });
      }
    }
    return;
  }

  switch (verifiedEvent.type) {
    case 'issuing_authorization.request':
      return virtualcard.processAuthorization(verifiedEvent);
    case 'issuing_authorization.created':
      if (!(<Stripe.Issuing.Authorization>verifiedEvent.data.object).approved) {
        return virtualcard.processDeclinedAuthorization(verifiedEvent);
      }
      return;
    case 'issuing_authorization.updated':
      return virtualcard.processUpdatedTransaction(verifiedEvent);
    case 'issuing_transaction.created':
      return virtualcard.processTransaction(<Stripe.Issuing.Transaction>verifiedEvent.data.object);
    case 'issuing_card.updated':
      return virtualcard.processCardUpdate(verifiedEvent);
    default:
      logger.debug(`Stripe: Webhooks: Received an unsupported issuing event type: ${verifiedEvent.type}`);
      return;
  }
}

type WebhookEventGate = (event: Stripe.Event, handle: () => Promise<unknown>) => Promise<unknown>;

let webhookEventGate: WebhookEventGate | null = null;

/**
 * Lets the E2E entry point (`server/e2e/stripe-ownership.ts`) decide whether a received event may reach the
 * mutating handlers below: E2E stacks share one Stripe test account, so a valid signature does not prove that
 * an event belongs to them. Never set outside an owned E2E stack, where every event goes straight to its handler.
 */
export const setWebhookEventGate = (gate: WebhookEventGate | null): void => {
  webhookEventGate = gate;
};

const gated = (event: Stripe.Event, handle: () => Promise<unknown>) =>
  webhookEventGate ? webhookEventGate(event, handle) : handle();

export const webhook = async (request: Request<unknown, Stripe.Event>) => {
  debug(`Stripe webhook event received : ${request.rawBody}`);

  let event = <Stripe.Event>request.body;

  // Requests without a parsable JSON body (e.g. wrong content-type or empty body) leave `request.body` undefined
  if (!event || typeof event !== 'object') {
    throw new Error('Source of event not recognized');
  }

  // Stripe sends test events to production as well
  // don't do anything if the event is not livemode
  // NOTE: not using config.env because of ugly tests
  if (process.env.OC_ENV === 'production' && !event.livemode) {
    return Promise.resolve();
  }

  // Reject payloads that don't look like a Stripe event (e.g. probes, non-Stripe callers)
  if (typeof event.type !== 'string') {
    throw new Error('Source of event not recognized');
  }

  if (event.type.startsWith('issuing')) {
    return gated(event, () => handleIssuingWebhooks(request));
  }

  try {
    event = stripe.webhooks.constructEvent(
      request.rawBody,
      request.headers['stripe-signature'],
      config.stripe.webhookSigningSecret,
    );
  } catch {
    throw new Error('Source of event not recognized');
  }

  return gated(event, () => dispatchWebhookEvent(event));
};

async function dispatchWebhookEvent(event: Stripe.Event) {
  switch (event.type) {
    case 'charge.dispute.created':
      return chargeDisputeCreated(event);
    // Charge dispute has been closed on Stripe (with status of: won/lost/closed)
    case 'charge.dispute.closed':
      return chargeDisputeClosed(event);
    case 'review.opened':
      return reviewOpened(event);
    case 'review.closed':
      return reviewClosed(event);
    case 'payment_intent.succeeded':
      return stripePaymentIntentSucceeded(event);
    case 'payment_intent.processing':
      return stripePaymentIntentProcessing(event);
    case 'payment_intent.payment_failed':
      return stripePaymentIntentFailed(event);
    case 'payment_method.attached':
      return paymentMethodAttached(event);
    case 'mandate.updated':
      return mandateUpdated(event);
    default:
      // console.log(JSON.stringify(event, null, 4));
      logger.debug(`Stripe: Webhooks: Received an unsupported event type: ${event.type}`);
      return;
  }
}
