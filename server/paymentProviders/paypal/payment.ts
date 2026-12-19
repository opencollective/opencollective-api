import { get, isUndefined, omit, pickBy, truncate } from 'lodash';

import { SupportedCurrency } from '../../constants/currencies';
import FEATURE from '../../constants/feature';
import { RefundKind } from '../../constants/refund-kind';
import * as constants from '../../constants/transactions';
import { BadRequest } from '../../graphql/errors';
import { floatAmountToCents, getFxRate, roundCentsAmount } from '../../lib/currency';
import {
  createRefundTransaction,
  getHostFee,
  getHostFeeSharePercent,
  getPlatformTip,
  isPlatformTipEligible,
} from '../../lib/payments';
import { getHostPaypalAccount, paypalAmountToCents } from '../../lib/paypal';
import { reportErrorToSentry, reportMessageToSentry } from '../../lib/sentry';
import { MetricEvent, MetricFlow, MetricProvider, recordPaymentOutcome } from '../../lib/sentry/metrics';
import { formatCurrency } from '../../lib/utils';
import models from '../../models';
import Collective from '../../models/Collective';
import Order from '../../models/Order';
import Transaction, { TransactionData } from '../../models/Transaction';
import User from '../../models/User';
import { PaypalCapture, PaypalRefund, PaypalSale, PaypalTransaction } from '../../types/paypal';
import { BasePaymentProviderService, PaymentProviderServiceWithoutRecurring } from '../types';

import { paypalRequest, paypalRequestV2, retrieveGrantedScopes } from './api';

/** Create transaction in our database to reflect a PayPal charge */
const recordTransaction = async (
  order: Order,
  amount: number,
  currency: SupportedCurrency,
  paypalFee: number,
  {
    data = undefined,
    createdAt = undefined,
    clearedAt = undefined,
  }: { data?: object; createdAt?: Date; clearedAt?: Date } = {},
): Promise<Transaction> => {
  order.collective = order.collective || (await order.getCollective());
  const host = await order.collective.getHostCollective();
  if (!host) {
    throw new Error(`Cannot create transaction: collective id ${order.collective.id} doesn't have a host`);
  }

  // Fees below are computed on the order amounts, so they will be off if PayPal charged something else. This
  // happens when a subscription bills its outstanding balance with the next cycle (see `auto_bill_outstanding`
  // and https://github.com/opencollective/opencollective/issues/6600).
  if (amount !== order.totalAmount || currency !== order.currency) {
    reportMessageToSentry('PayPal charged amount does not match the order amount', {
      feature: FEATURE.PAYPAL_DONATIONS,
      severity: 'warning',
      extra: {
        orderId: order.id,
        amount,
        currency,
        orderTotalAmount: order.totalAmount,
        orderCurrency: order.currency,
      },
    });
  }

  const hostCurrency = host.currency;
  const hostFeeSharePercent = await getHostFeeSharePercent(order);
  const isSharedRevenue = !!hostFeeSharePercent;

  const hostCurrencyFxRate = await getFxRate(currency, hostCurrency);
  const amountInHostCurrency = roundCentsAmount(amount * hostCurrencyFxRate, hostCurrency);
  const paymentProcessorFeeInHostCurrency = roundCentsAmount(hostCurrencyFxRate * paypalFee, hostCurrency);

  const hostFee = await getHostFee(order);
  const hostFeeInHostCurrency = roundCentsAmount(hostFee * hostCurrencyFxRate, hostCurrency);

  const platformTipEligible = await isPlatformTipEligible(order);
  const platformTip = getPlatformTip(order);
  const platformTipInHostCurrency = roundCentsAmount(platformTip * hostCurrencyFxRate, hostCurrency);

  const transactionData = {
    CreatedByUserId: order.CreatedByUserId,
    FromCollectiveId: order.FromCollectiveId,
    CollectiveId: order.CollectiveId,
    PaymentMethodId: order.PaymentMethodId,
    type: constants.TransactionTypes.CREDIT,
    OrderId: order.id,
    amount,
    currency,
    amountInHostCurrency,
    hostCurrency,
    hostCurrencyFxRate,
    hostFeeInHostCurrency,
    paymentProcessorFeeInHostCurrency,
    taxAmount: order.taxAmount,
    description: order.description,
    clearedAt,
    createdAt,
    data: {
      ...data,
      hasPlatformTip: platformTip ? true : false,
      isSharedRevenue,
      platformTipEligible,
      platformTip,
      platformTipInHostCurrency,
      hostFeeSharePercent,
      tax: order.data?.tax,
    },
  };

  return models.Transaction.createFromContributionPayload(transactionData);
};

// Unfortunately, PayPal has 3 different transaction types: sale, capture and transaction. Though they all
// represent the same thing (IDs point toward the same thing), the data structure is different. We thus need
// these 3 functions to handle them all.

export function recordPaypalSale(order: Order, paypalSale: PaypalSale): Promise<Transaction> {
  const currency = paypalSale.amount.currency as SupportedCurrency;
  const amount = paypalAmountToCents(paypalSale.amount.total);
  const fee = paypalAmountToCents(get(paypalSale, 'transaction_fee.value', '0.0'));
  return recordTransaction(order, amount, currency, fee, {
    data: { paypalSale, paypalCaptureId: paypalSale.id },
    clearedAt: (paypalSale.create_time && new Date(paypalSale.create_time)) as Date | undefined,
  });
}

export function recordPaypalTransaction(
  order: Order,
  paypalTransaction: PaypalTransaction,
  { data = undefined, createdAt = undefined }: { data?: object; createdAt?: Date } = {},
): Promise<Transaction> {
  const currency = paypalTransaction.amount_with_breakdown.gross_amount.currency_code as SupportedCurrency;
  const amount = floatAmountToCents(parseFloat(paypalTransaction.amount_with_breakdown.gross_amount.value));
  const fee = floatAmountToCents(parseFloat(get(paypalTransaction.amount_with_breakdown, 'fee_amount.value', '0.0')));
  return recordTransaction(order, amount, currency, fee, {
    data: { ...data, paypalTransaction, paypalCaptureId: paypalTransaction.id },
    createdAt,
    clearedAt: (paypalTransaction.time && new Date(paypalTransaction.time)) as Date | undefined,
  });
}

export const recordPaypalCapture = async (
  order: Order,
  capture: PaypalCapture,
  { data = undefined, createdAt = undefined }: { data?: object; createdAt?: Date } = {},
): Promise<Transaction> => {
  const currency = capture.amount.currency_code as SupportedCurrency;
  const amount = paypalAmountToCents(capture.amount.value);
  const fee = paypalAmountToCents(get(capture, 'seller_receivable_breakdown.paypal_fee.value', '0.0'));

  return recordTransaction(order, amount, currency, fee, {
    data: { ...data, capture, paypalCaptureId: capture.id },
    createdAt,
    clearedAt: (capture.create_time && new Date(capture.create_time)) as Date | undefined,
  });
};

/**
 * Returns the PayPal transaction associated to this ID, if any.
 * `HostCollectiveId`/`OrderId` are optional but make the query way more performant.
 */
export async function findTransactionByPaypalId(
  paypalTransactionId: string,
  {
    type = 'CREDIT',
    HostCollectiveId = undefined,
    OrderId = undefined,
  }: { type?: string; HostCollectiveId?: number; OrderId?: number } = {},
) {
  return models.Transaction.findOne({
    where: {
      ...pickBy({ type, HostCollectiveId, OrderId }, value => !isUndefined(value)),
      data: { paypalCaptureId: paypalTransactionId },
    },
  });
}

const PAYPAL_HOST_MERCHANT_ID_LOOKUP_FAILED = 'paypal-host-merchant-id-lookup-failed';
const PAYPAL_ATTRIBUTES_SCOPE = 'https://uri.paypal.com/services/paypalattributes';

/**
 * `payer_id` is only returned by `userinfo` when the host's PayPal app grants the `paypalattributes` scope
 * ("Log in with PayPal" > "PayPal account ID (payer ID)" in the PayPal developer dashboard). Only used to
 * diagnose a failed merchant ID lookup, so it never throws.
 */
const hasPaypalAttributesScope = async (hostCollective: Collective): Promise<boolean | null> => {
  try {
    const paypal = await getHostPaypalAccount(hostCollective);
    const scopes = paypal ? await retrieveGrantedScopes(paypal.clientId, paypal.token) : [];
    return scopes.some(scope => scope === PAYPAL_ATTRIBUTES_SCOPE);
  } catch {
    return null;
  }
};

type PaypalPurchaseUnit = {
  amount: { value: string; currency_code: string };
  payee?: { merchant_id?: string; email_address?: string };
};

/**
 * Make sure the PayPal order pays the host's own PayPal account (the owner of the API credentials).
 * If the host's merchant ID can't be retrieved, we report it and let the payment go through.
 */
const checkPaypalOrderPayee = async (purchaseUnit: PaypalPurchaseUnit, hostCollective: Collective): Promise<void> => {
  const payee = purchaseUnit.payee;
  if (!payee?.merchant_id && !payee?.email_address) {
    return; // Defaults to the owner of the API credentials
  }

  let hostMerchantId, userInfo, error;
  try {
    userInfo = await paypalRequest('identity/oauth2/userinfo?schema=paypalv1.1', null, hostCollective, 'GET', {
      shouldReportErrors: false,
    });
    hostMerchantId = userInfo?.['payer_id'];
  } catch (e) {
    error = (e as Error).message;
  }

  if (!hostMerchantId) {
    // Dedicated grouping so that a persistent failure (which disables the check) shows up as one alertable issue
    reportMessageToSentry('Could not retrieve the PayPal merchant ID of the host', {
      feature: FEATURE.PAYPAL_DONATIONS,
      fingerprint: [PAYPAL_HOST_MERCHANT_ID_LOOKUP_FAILED],
      tags: { hostId: String(hostCollective.id) },
      extra: {
        hostId: hostCollective.id,
        ...(error ? { error } : { userInfoFields: Object.keys(userInfo || {}) }),
        hasPaypalAttributesScope: await hasPaypalAttributesScope(hostCollective),
      },
    });
  } else if (payee.merchant_id !== hostMerchantId) {
    throw new Error("The recipient of this PayPal payment doesn't match the host's PayPal account");
  }
};

const processPaypalOrder = async (order: Order, paypalOrderId: string): Promise<Transaction | undefined> => {
  const hostCollective = await order.collective!.getHostCollective();
  const paypalOrderUrl = `checkout/orders/${paypalOrderId}`;

  // Check payment details
  const paypalOrderDetails = await paypalRequestV2(paypalOrderUrl, hostCollective, 'GET');
  // We only create single-unit orders, and the checks below only inspect the first unit while `/authorize` covers all of them
  const purchaseUnits = paypalOrderDetails['purchase_units'] as PaypalPurchaseUnit[];
  if (purchaseUnits?.length !== 1) {
    throw new Error('This PayPal order must contain exactly one purchase unit');
  }

  const purchaseUnit = purchaseUnits[0];
  const paypalAmountInCents = floatAmountToCents(parseFloat(purchaseUnit.amount['value']));
  const paypalCurrency = purchaseUnit.amount['currency_code'];
  if (paypalAmountInCents !== order.totalAmount || paypalCurrency !== order.currency) {
    const expected = formatCurrency(order.totalAmount, order.currency);
    const actual = formatCurrency(paypalAmountInCents, paypalCurrency);
    throw new Error(
      `The amount/currency for this payment doesn't match what's expected for this order (expected: ${expected}, actual: ${actual})`,
    );
  } else if (paypalOrderDetails.status === 'COMPLETED') {
    throw new Error('This PayPal order has already been charged');
  }

  await checkPaypalOrderPayee(purchaseUnit, hostCollective);

  // Confirm the authorization
  const authorizeResult = await paypalRequestV2(`${paypalOrderUrl}/authorize`, hostCollective, 'POST');
  const authorizationId = (
    authorizeResult as { purchase_units: Array<{ payments: { authorizations: Array<{ id: string }> } }> }
  ).purchase_units[0].payments.authorizations[0].id;

  // Trigger the capture
  const captureParams: Record<string, unknown> = {};
  captureParams['final_capture'] = true;
  captureParams['invoice_id'] = `Contribution #${order.id}`;
  const triggerCaptureURL = `payments/authorizations/${authorizationId}/capture`;
  const captureResult = await paypalRequestV2(triggerCaptureURL, hostCollective, 'POST', captureParams);
  const captureId = captureResult.id as string;
  await order.update({ data: { ...order.data, paypalCaptureId: captureId } }); // Store immediately in the order to keep track of it in case anything goes wrong with the next queries

  if (captureResult.status !== 'COMPLETED') {
    // Return nothing, the transactions will be created by the webhook when the charge switches to COMPLETED
    return;
  }

  // Record successfully captured transaction
  const captureUrl = `payments/captures/${captureId}`;
  const captureDetails = (await paypalRequestV2(captureUrl, hostCollective, 'GET')) as PaypalCapture;

  // Prevent double-records in case the webhook event gets processed before the API replies
  let transaction;
  await order.lock(
    async () => {
      transaction = await models.Transaction.findOne({
        where: {
          OrderId: order.id,
          type: 'CREDIT',
          kind: 'CONTRIBUTION',
          data: { paypalCaptureId: captureId },
        },
      });

      if (!transaction) {
        transaction = await recordPaypalCapture(order, captureDetails);

        // Terminal success of the synchronous PayPal capture. Emitted only when this flow records the
        // transaction: if the capture-completed webhook won the race (see the lock above), it created
        // the transaction and already emitted, and we must not count the payment twice.
        recordPaymentOutcome({
          provider: MetricProvider.PAYPAL,
          flow: MetricFlow.CONTRIBUTION,
          method: order.paymentMethod!.type,
          outcome: MetricEvent.SUCCEEDED,
        });
      }
    },
    {
      // Retry for 10 seconds
      retryDelay: 500,
      retries: 20,
    },
  );

  return transaction;
};

/**
 * PayPal returns the refunded fee in the capture currency (the transaction currency), but the ledger
 * expects it in the host currency.
 */
export const getRefundedPaypalFeeInHostCurrency = (transaction: Transaction, rawFee: string): number => {
  const feeInTransactionCurrency = floatAmountToCents(parseFloat(rawFee));
  return roundCentsAmount(feeInTransactionCurrency * (transaction.hostCurrencyFxRate || 1), transaction.hostCurrency);
};

export const refundPaypalCapture = async (
  transaction: Transaction,
  captureId: string,
  user: User | undefined,
  reason: string | undefined,
  refundKind?: RefundKind,
): Promise<Transaction> => {
  const host = await transaction.getHostCollective();
  if (!host) {
    throw new Error(`PayPal: Can't find host for transaction #${transaction.id}`);
  }

  // Add a flag on transaction to make sure the `PAYMENT.CAPTURE.REFUNDED` webhook event will be ignored
  // since we're already doing everything here
  await transaction.update({ data: { ...transaction.data, isRefundedFromOurSystem: true } });
  try {
    // eslint-disable-next-line camelcase
    const payload = { note_to_payer: truncate(reason, { length: 255 }) || undefined };
    const result = await paypalRequestV2(`payments/captures/${captureId}/refund`, host, 'POST', payload);
    const refund = (await paypalRequestV2(`payments/refunds/${result.id}`, host, 'GET')) as PaypalRefund;
    const rawRefundedPaypalFee = <string>get(refund, 'seller_payable_breakdown.paypal_fee.value', '0.00');
    const refundedPaypalFee = getRefundedPaypalFeeInHostCurrency(transaction, rawRefundedPaypalFee);
    return createRefundTransaction(
      transaction,
      refundedPaypalFee,
      { ...transaction.data, refundReason: reason, refund, paypalRefundId: refund.id as string },
      user,
      null,
      null,
      refundKind,
    );
  } catch (error) {
    // User-facing errors (e.g. refund time limit exceeded) are expected, no need to report them
    if (!(error instanceof BadRequest)) {
      reportErrorToSentry(error as Error, {
        feature: FEATURE.PAYPAL_DONATIONS,
        user: user,
        extra: { transactionId: transaction.id, captureId, reason },
      });
    }

    const newData = omit(transaction.data, ['isRefundedFromOurSystem']);
    await transaction.update({ data: newData });
    throw error;
  }
};

const refundTransactionOnlyInDatabase = async (
  transaction: Transaction,
  user: User,
  reason: string,
  refundKind?: RefundKind,
): Promise<Transaction> => {
  return createRefundTransaction(
    transaction,
    0,
    { ...transaction.data, refundReason: reason },
    user,
    null,
    null,
    refundKind,
  );
};

/** Process order in paypal and create transactions in our db */
export async function processOrder(order: Order): Promise<Transaction | undefined> {
  if (order.paymentMethod!.data.orderId) {
    return processPaypalOrder(order, order.paymentMethod!.data.orderId);
  } else {
    throw new Error('Must provide an orderId');
  }
}

export const getCaptureIdFromPaypalTransaction = (transaction: {
  data?: (TransactionData & { intent?: string }) | null;
}) => {
  const { data } = transaction;
  if (!data) {
    return null;
  } else if (data.intent === 'sale') {
    return get(data, 'transactions.0.related_resources.0.sale.id');
  } else {
    return data.capture?.id || data.paypalSale?.id || data.paypalTransaction?.id;
  }
};

const refundPaypalPaymentTransaction: BasePaymentProviderService['refundTransaction'] = async (
  transaction: Transaction,
  user: User,
  reason: string,
  refundKind?: RefundKind,
): Promise<Transaction> => {
  const captureId = getCaptureIdFromPaypalTransaction(transaction);
  if (!captureId) {
    throw new Error(`PayPal Payment capture not found for transaction #${transaction.id}`);
  }

  return refundPaypalCapture(transaction, captureId, user, reason, refundKind);
};

/* Interface expected for a payment method */
export default {
  features: { recurring: false },
  processOrder,
  refundTransaction: refundPaypalPaymentTransaction,
  refundTransactionOnlyInDatabase,
} as PaymentProviderServiceWithoutRecurring;
