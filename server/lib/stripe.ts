import config from 'config';
import { get, pick, round } from 'lodash';
import moment from 'moment';
import Stripe from 'stripe';

import { VirtualCardLimitIntervals } from '../constants/virtual-cards';

import { isZeroDecimalCurrency } from './currency';

// Starting on stripe@v12, the default API version is set by the stripe package.
// We need to hardcode the API version that we are compatible with.
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore stripe-version 2015-04-07

const passthroughFetch = (...args: Parameters<typeof fetch>) => fetch(...args);
const httpClient = process.env.NODE_ENV === 'test' ? Stripe.createFetchHttpClient(passthroughFetch) : undefined;

// @ts-expect-error stripe-version 2015-04-07
const stripe = new Stripe(config.stripe.secret, { apiVersion: '2015-04-07', maxNetworkRetries: 2, httpClient });

export default stripe;

/**
 * PaymentIntent statuses from which the intent can still be confirmed, and that `paymentIntents.cancel` accepts.
 *
 * Our client is pinned to API version 2015-04-07 (above), which returns the legacy names `requires_source`
 * and `requires_source_action` (renamed `requires_payment_method` and `requires_action` in 2019-02-11).
 * The current names are kept for objects rendered with a newer API version.
 */
export const CANCELLABLE_PAYMENT_INTENT_STATUSES: readonly string[] = [
  'requires_payment_method',
  'requires_source', // legacy name of `requires_payment_method`
  'requires_confirmation',
  'requires_action',
  'requires_source_action', // legacy name of `requires_action`
  'requires_capture',
];

/**
 * stripe-node types follow the latest Stripe API version: since stripe-node 23 (API `2026-09-30.endive`),
 * `payment_method_types` is `allowed_payment_method_types`. We call the API with `2015-04-07` (see above),
 * which still expects `payment_method_types`, so we keep sending that.
 */
export type PaymentIntentCreateParams = Stripe.PaymentIntentCreateParams & {
  payment_method_types?: string[];
};

/**
 * The message of an error as Stripe returned it. Since stripe-node 23.2, `StripeError#message` starts with
 * the request id (`[req_…] Your card was declined.`), which stays available as `error.requestId`.
 */
export const getStripeErrorMessage = (error: { message?: string; raw?: { message?: string } }): string =>
  error?.raw?.message ?? error?.message ?? '';

export const StripeCustomToken = (token: string) => {
  // Starting on stripe@v12, the default API version is set by the stripe package.
  // We need to hardcode the API version that we are compatible with.
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore stripe-version 2015-04-07
  const stripe = new Stripe(token, { apiVersion: '2015-04-07', maxNetworkRetries: 2, httpClient });
  return stripe;
};

export const extractFees = (
  balance: { fee: number; fee_details: Array<{ type: string; amount: number }> },
  currency: string,
) => {
  const fees = {
    total: convertFromStripeAmount(currency, balance.fee),
    stripeFee: 0,
    applicationFee: 0,
    other: 0,
  };

  balance.fee_details.forEach(fee => {
    if (fee.type === 'stripe_fee') {
      fees.stripeFee += convertFromStripeAmount(currency, fee.amount);
    } else if (fee.type === 'application_fee') {
      fees.applicationFee += convertFromStripeAmount(currency, fee.amount);
    } else {
      fees.other += convertFromStripeAmount(currency, fee.amount);
    }
  });
  return fees;
};

/**
 * Returns true if token is a valid stripe test token.
 * See https://stripe.com/docs/testing#cards
 */
export const isTestToken = (token: string) => {
  return (
    [
      'tok_visa',
      'tok_bypassPending',
      'tok_chargeDeclined',
      'tok_chargeDeclinedExpiredCard',
      'tok_chargeDeclinedProcessingError',
    ].includes(token) || token.startsWith('stripe-payment-method-id-')
  );
};

/**
 * Handles the zero-decimal currencies for Stripe; https://stripe.com/docs/currencies#zero-decimal
 */
export const convertToStripeAmount = (currency: string, amount: number) => {
  if (isZeroDecimalCurrency(currency?.toUpperCase())) {
    return Math.floor(amount / 100);
  } else {
    return amount;
  }
};

/**
 * Stripe uses cents (like us), but handle zero decimal currencies differently.
 * For Stripe, ¥1 = 1, while we keep considering ¥1 as 100, just ensuring accross the codebase that the two last digits are always 00.
 *
 * This helper handles this complexity and returns a number that is safe to use in our codebase.
 */
export const convertFromStripeAmount = (currency: string, amount: number) => {
  if (isZeroDecimalCurrency(currency?.toUpperCase())) {
    return round(amount * 100, -2); // This ensures that the two last digits are always 00.
  } else {
    return amount;
  }
};

/**
 * Stripe's `exchange_rate` applies to amounts in the smallest unit of each currency: from JPY to EUR, it goes from yens
 * to euro cents. This returns the rate between amounts as we store them, where ¥1 is 100.
 */
export const convertFromStripeExchangeRate = (fromCurrency: string, toCurrency: string, exchangeRate: number) => {
  return (exchangeRate * convertFromStripeAmount(toCurrency, 1)) / convertFromStripeAmount(fromCurrency, 1);
};

export const retrieveChargeWithRefund = async (chargeId, stripeAccount: { username: string }) => {
  const charge = await stripe.charges.retrieve(
    chargeId,
    {
      expand: ['dispute', 'refunds'],
    },
    {
      stripeAccount: stripeAccount.username,
    },
  );
  if (!charge) {
    throw Error(`charge id ${chargeId} not found`);
  }

  const refundId = get(charge, 'refunds.data[0].id');
  const refund = refundId
    ? await stripe.refunds.retrieve(refundId, undefined, {
        stripeAccount: stripeAccount.username,
      })
    : null;

  const disputeId = get(charge, 'dispute.id');
  const dispute = disputeId
    ? await stripe.disputes.retrieve(disputeId, undefined, {
        stripeAccount: stripeAccount.username,
      })
    : null;

  return { charge, refund, dispute };
};

export const getSpendingLimitIntervalDates = (spendingLimitInterval: VirtualCardLimitIntervals) => {
  const now = moment.utc();

  // Stripe spending limit intervals start on UTC midnight for daily, Sunday at midnight UTC for weekly and 1st of the month or year
  // https://stripe.com/docs/api/issuing/cards/object#issuing_card_object-spending_controls-spending_limits-interval
  switch (spendingLimitInterval) {
    case VirtualCardLimitIntervals.DAILY:
      return {
        renewedOn: now.startOf('day').toISOString(),
        renewsOn: now.add(1, 'day').startOf('day').toISOString(),
      };
    case VirtualCardLimitIntervals.WEEKLY: {
      // `.day(0)` is Sunday whatever the locale (`startOf('isoWeek')` would be Monday)
      const startOfWeek = now.startOf('day').day(0);
      return {
        renewedOn: startOfWeek.toISOString(),
        renewsOn: startOfWeek.clone().add(1, 'week').toISOString(),
      };
    }
    case VirtualCardLimitIntervals.MONTHLY:
      return {
        renewedOn: now.startOf('month').toISOString(),
        renewsOn: now.add(1, 'month').startOf('month').toISOString(),
      };
    case VirtualCardLimitIntervals.YEARLY:
      return {
        renewedOn: now.startOf('year').toISOString(),
        renewsOn: now.add(1, 'year').startOf('year').toISOString(),
      };
    case VirtualCardLimitIntervals.ALL_TIME:
    case VirtualCardLimitIntervals.PER_AUTHORIZATION:
    default:
      return {};
  }
};

export function getDashboardObjectIdURL(objectId: string, accountId?: string) {
  return getDashboardUrl(`id/${objectId}`, accountId);
}

function getDashboardUrl(path: string, accountId?: string) {
  const url = new URL(
    config.env === 'production' ? `https://dashboard.stripe.com/${path}` : `https://dashboard.stripe.com/test/${path}`,
  );

  if (accountId) {
    url.searchParams.set('account', accountId);
  }

  return url.toString();
}

/**
 * Sanitizes a Stripe error before sending it to the client.
 */
export function sanitizeStripeError(stripeError: object | null | undefined) {
  if (!stripeError) {
    return null;
  }

  const allowedIntentFields = ['id', 'status', 'allowed_source_types', 'last_payment_error.message', 'client_secret'];
  return pick(stripeError, [
    'type',
    'message',
    'account',
    ...['response.setupIntent', 'response.paymentIntent']
      .map(intent => allowedIntentFields.map(field => `${intent}.${field}`))
      .flat(),
  ]);
}
