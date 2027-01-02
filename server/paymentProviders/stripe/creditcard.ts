import config from 'config';
import { omit, pick, toUpper } from 'lodash';
import type Stripe from 'stripe';

import { BadRequest } from '../../graphql/errors';
import logger from '../../lib/logger';
import { lockUntilResolved } from '../../lib/mutex';
import { getApplicationFee } from '../../lib/payments';
import { reportErrorToSentry, reportMessageToSentry } from '../../lib/sentry';
import stripe, { convertToStripeAmount, getStripeErrorMessage } from '../../lib/stripe';
import models, { Collective, ConnectedAccount } from '../../models';
import Order from '../../models/Order';
import PaymentMethod from '../../models/PaymentMethod';
import User from '../../models/User';
import { PaymentProviderServiceWithInternalRecurringManagement } from '../types';

import {
  APPLICATION_FEE_INCOMPATIBLE_CURRENCIES,
  attachCardToPlatformCustomer,
  createChargeTransactions,
  getPaymentIntentCharge,
  paymentIntentLockKey,
  refundTransaction,
  refundTransactionOnlyInDatabase,
  resolvePaymentMethodForOrder,
  UNKNOWN_ERROR_MSG,
  userFriendlyErrorMessage,
} from './common';

/**
 * Returns a Promise with the transaction created
 * Creates and confirms a payment intent, on success creates associated transactions
 */
const createChargeAndTransactions = async (
  hostStripeAccount: ConnectedAccount,
  { order, stripePaymentMethod }: { order: Order; stripePaymentMethod: { id: string; customer: string } },
) => {
  const host = await order.collective!.getHostCollective();
  const isPlatformRevenueDirectlyCollected =
    host && APPLICATION_FEE_INCOMPATIBLE_CURRENCIES.includes(toUpper(host.currency))
      ? false
      : (host?.data?.isPlatformRevenueDirectlyCollected ?? true);

  // Compute Application Fee (Shared Revenue + Platform Tip)
  const applicationFee = await getApplicationFee(order);

  // Make sure data is available (breaking in some old tests)
  order.data = order.data || {};

  /* eslint-disable camelcase */

  let stripePaymentIntent: Stripe.PaymentIntent | undefined = order.data.stripePaymentIntent;
  if (
    stripePaymentIntent &&
    (stripePaymentIntent.amount !== convertToStripeAmount(order.currency, order.totalAmount) ||
      stripePaymentIntent.currency?.toLowerCase() !== order.currency.toLowerCase())
  ) {
    stripePaymentIntent = undefined;
  }
  let shouldConfirmOnCreate = false;
  if (!stripePaymentIntent || stripePaymentIntent.status === 'succeeded') {
    shouldConfirmOnCreate = Boolean(order.processedAt && order.interval);
    const createPayload: Stripe.PaymentIntentCreateParams = {
      amount: convertToStripeAmount(order.currency, order.totalAmount),
      currency: order.currency,
      customer: stripePaymentMethod.customer,
      description: order.description,
      confirm: shouldConfirmOnCreate,
      confirmation_method: 'manual',
      metadata: {
        from: `${config.host.website}/${order.fromCollective!.slug}`,
        to: `${config.host.website}/${order.collective!.slug}`,
        orderId: order.id,
      },
    };
    // We don't add a platform fee if the host is the root account
    if (
      applicationFee &&
      isPlatformRevenueDirectlyCollected &&
      hostStripeAccount.username !== config.stripe.accountId
    ) {
      createPayload.application_fee_amount = convertToStripeAmount(order.currency, applicationFee);
    }
    if (order.interval) {
      if (shouldConfirmOnCreate) {
        createPayload.off_session = true;
      } else {
        createPayload.setup_future_usage = 'off_session';
      }
    } else if (!order.processedAt && order.data.savePaymentMethod) {
      createPayload.setup_future_usage = 'on_session';
    }

    const stripePaymentMethodId = stripePaymentMethod.id;
    if (stripePaymentMethodId) {
      createPayload.payment_method = stripePaymentMethodId;
    } else {
      logger.info('paymentMethod is missing in paymentMethod to pass to Payment Intent.');
      logger.info(JSON.stringify(stripePaymentMethod));
    }
    stripePaymentIntent = await stripe.paymentIntents.create(createPayload, {
      stripeAccount: hostStripeAccount.username,
    });
  }

  if (!shouldConfirmOnCreate) {
    stripePaymentIntent = await stripe.paymentIntents.confirm(
      stripePaymentIntent.id,
      { payment_method: stripePaymentMethod.id, expand: ['latest_charge'] },
      { stripeAccount: hostStripeAccount.username },
    );
  }

  /* eslint-enable camelcase */

  if (stripePaymentIntent.next_action) {
    await order.update({ data: { ...order.data, stripePaymentIntent: stripePaymentIntent } }); // Store the payment intent to make sure it will be re-used after the 3D secure confirmation
    const paymentIntentError = new Error('Payment Intent require action') as Error & {
      stripeAccount?: string;
      stripeResponse?: { paymentIntent: Stripe.PaymentIntent };
    };
    paymentIntentError['stripeAccount'] = hostStripeAccount.username;
    paymentIntentError['stripeResponse'] = { paymentIntent: stripePaymentIntent };
    throw paymentIntentError;
  }

  if (stripePaymentIntent.status !== 'succeeded') {
    logger.error('Unknown error with Stripe Payment Intent.');
    logger.error(stripePaymentIntent);
    reportMessageToSentry('Unknown error with Stripe Payment Intent', {
      extra: { stripePaymentIntent },
    });
    throw new Error(UNKNOWN_ERROR_MSG);
  }

  // The payment intent stays on the order until the charge is recorded: if this fails, the webhook can still do it
  const charge = getPaymentIntentCharge(stripePaymentIntent);
  const transaction = await createChargeTransactions(charge, { order });

  const previousStripePaymentIntents = [...(order.data.previousStripePaymentIntents ?? []), stripePaymentIntent];
  await order.update({
    data: {
      ...omit(order.data, ['stripePaymentIntent']),
      previousStripePaymentIntents,
    },
  });
  if (order.SubscriptionId) {
    const subscription = await models.Subscription.findByPk(order.SubscriptionId);
    await subscription.update({ lastChargedAt: transaction.clearedAt });
  }
  return transaction;
};

export const setupCreditCard = async (
  paymentMethod: PaymentMethod,
  { user, collective }: { user?: User; collective?: Collective } = {},
) => {
  paymentMethod = await attachCardToPlatformCustomer(paymentMethod, collective!, user);

  let setupIntent;
  if (paymentMethod.data.setupIntent) {
    setupIntent = await stripe.setupIntents.retrieve(paymentMethod.data.setupIntent.id);
    // TO CHECK: what happens if the setupIntent is not found
  }
  if (!setupIntent) {
    setupIntent = await stripe.setupIntents.create({
      customer: paymentMethod.customerId,
      payment_method: paymentMethod.data?.stripePaymentMethodId, // eslint-disable-line camelcase
      confirm: true,
    });
  }

  if (
    !paymentMethod.data.setupIntent ||
    paymentMethod.data.setupIntent.id !== setupIntent.id ||
    paymentMethod.data.setupIntent.status !== setupIntent.status
  ) {
    paymentMethod.data.setupIntent = { id: setupIntent.id, status: setupIntent.status };
    await paymentMethod.update({ data: paymentMethod.data });
  }

  if (setupIntent.next_action) {
    const setupIntentError = new Error('Setup Intent require action') as Error & {
      stripeResponse?: { setupIntent: Stripe.SetupIntent };
    };
    setupIntentError['stripeResponse'] = { setupIntent };
    throw setupIntentError;
  }

  return paymentMethod;
};

export default {
  features: {
    recurring: true,
    isRecurringManagedExternally: false,
    waitToCharge: false,
  },

  processOrder: async order => {
    const hostStripeAccount = await order.collective!.getHostStripeAccount();

    let transactions;
    try {
      const stripePaymentMethod = await resolvePaymentMethodForOrder(hostStripeAccount.username, order);
      const charge = () => createChargeAndTransactions(hostStripeAccount, { order, stripePaymentMethod });
      // The webhook also records the charge of the payment intent stored on the order: only one of us must do it
      const storedPaymentIntent = order.data?.stripePaymentIntent;
      transactions = await (storedPaymentIntent
        ? lockUntilResolved(paymentIntentLockKey(storedPaymentIntent), charge)
        : charge());
    } catch (error) {
      const stripeError = error as { type?: string; decline_code?: string; code?: string; requestId?: string };
      // Here, we check strictly the error message, as Stripe returned it (without the request id prefix)
      const stripeErrorMessage = getStripeErrorMessage(error as Error);
      const knownErrors = [
        'Your card has insufficient funds.',
        'Your card was declined.',
        'Your card does not support this type of purchase.',
        'Your card has expired.',
        'Your card is not supported.',
        "Your card's security code is incorrect.",
        "Your card's security code is invalid.",
        'Your card number is incorrect.',
        'The zip code you supplied failed validation.',
        'Invalid amount.',
        'Payment Intent require action',
        'Invalid account.',
        /^Amount must convert to at least 50 cents\./,
      ];

      if (
        knownErrors.some(knownError =>
          typeof knownError === 'string' ? knownError === stripeErrorMessage : knownError.test(stripeErrorMessage),
        )
      ) {
        logger.error(
          `Stripe Error (handled): ${stripeError.type}, Message: ${stripeErrorMessage}, Decline Code: ${stripeError.decline_code}, Code: ${stripeError.code}, Request: ${stripeError.requestId}`,
        );
        // Shown to the contributor and stored on the order (payment failed emails)
        (error as Error).message = stripeErrorMessage;
        throw error;
      }

      const userFriendlyError = userFriendlyErrorMessage(error as Error);
      if (userFriendlyError) {
        throw new Error(userFriendlyError);
      }

      // Any other card error (decline, limit exceeded, etc.) is an expected outcome on the payer's side, not a bug.
      // Stripe writes these messages to be shown to the payer, so we forward them instead of reporting them. We throw
      // a typed error so that the GraphQL Sentry plugin does not report it either, and keep the Stripe codes on it
      // for the payment metrics (`mapErrorToType`).
      if (stripeError.type === 'StripeCardError') {
        logger.warn(
          `Stripe Card Error: ${stripeErrorMessage}, Decline Code: ${stripeError.decline_code}, Code: ${stripeError.code}`,
        );
        // eslint-disable-next-line custom-errors/no-unthrown-errors -- thrown below, after copying the Stripe codes
        const cardError = new BadRequest(stripeErrorMessage || 'Your card was declined.');
        Object.assign(cardError, pick(stripeError, ['type', 'code', 'decline_code']));
        throw cardError;
      }

      logger.error(`Unknown Stripe Payment Error: ${(error as Error).message}`);
      logger.error(error);
      logger.error((error as Error).stack);
      reportErrorToSentry(error as Error);

      throw new Error(UNKNOWN_ERROR_MSG);
    }

    await order.paymentMethod!.update({
      confirmedAt: new Date(),
      saved: order.paymentMethod!.saved || Boolean(order.data?.savePaymentMethod),
    });

    return transactions;
  },

  refundTransaction,
  refundTransactionOnlyInDatabase,
} as PaymentProviderServiceWithInternalRecurringManagement;
