import config from 'config';
import { get, isNil, pick, truncate } from 'lodash';
import moment from 'moment';

import { SupportedCurrency } from '../../constants/currencies';
import FEATURE from '../../constants/feature';
import INTERVALS from '../../constants/intervals';
import ORDER_STATUS from '../../constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../constants/paymentMethods';
import { RefundKind } from '../../constants/refund-kind';
import TierType from '../../constants/tiers';
import logger from '../../lib/logger';
import { createRefundTransaction } from '../../lib/payments';
import { reportErrorToSentry, reportMessageToSentry } from '../../lib/sentry';
import {
  mapErrorToType,
  MetricEvent,
  MetricFlow,
  MetricProvider,
  recordPaymentOutcome,
} from '../../lib/sentry/metrics';
import models, { Collective } from '../../models';
import Order from '../../models/Order';
import PaymentMethod from '../../models/PaymentMethod';
import PaypalPlan from '../../models/PaypalPlan';
import Subscription from '../../models/Subscription';
import Tier from '../../models/Tier';
import Transaction from '../../models/Transaction';
import User from '../../models/User';
import { PayPalSubscription, SubscriptionTransactions } from '../../types/paypal';
import type { PaymentMethodServiceWithExternalRecurringManagement } from '../types';

import { paypalRequest } from './api';
import { getCaptureIdFromPaypalTransaction, refundPaypalCapture } from './payment';

/**
 * Careful if changing this: `server/paymentProviders/paypal/webhook.ts` checks this message to know whether it should mark the contribution as CANCELLED
 */
export const CONTRIBUTION_PAUSED_MSG = `Your contribution to the Collective was paused. We'll inform you when it will be ready for re-activation.`;
export const CANCEL_PAYPAL_EDITED_SUBSCRIPTION_REASON = 'Updated subscription';

export const PAYPAL_SUSPEND_MAX_REASON_LENGTH = 128; // See https://developer.paypal.com/docs/api/subscriptions/v1/

enum PayPalSubscriptionStatus {
  APPROVAL_PENDING = 'APPROVAL_PENDING',
  APPROVED = 'APPROVED',
  ACTIVE = 'ACTIVE',
  SUSPENDED = 'SUSPENDED',
  CANCELLED = 'CANCELLED',
  EXPIRED = 'EXPIRED',
}

export const cancelPaypalSubscription = async (
  order: Order,
  reason: string | undefined = undefined,
  host: Collective | null | undefined = undefined,
): Promise<void> => {
  const collective = order.collective || (await order.getCollective());
  const hostCollective = host || (await collective.getHostCollective());
  const subscription = order.Subscription || (await order.getSubscription());

  try {
    await paypalRequest(
      `billing/subscriptions/${subscription.paypalSubscriptionId}/cancel`,
      { reason },
      hostCollective,
      'POST',
      { shouldReportErrors: false },
    );
  } catch (e) {
    const paypalIssue = get(e, 'metadata.error.details.0.issue');
    if (paypalIssue === 'SUBSCRIPTION_STATUS_INVALID') {
      // Subscription is already cancelled, we can ignore this error
      return;
    }

    logger.error(`PayPal cancel subscription error: ${(e as Error).message}`);
    throw e;
  }
};

/**
 * Marks an order and its subscription as cancelled in the database. Used when PayPal is the source
 * of truth for the cancellation (a `BILLING.SUBSCRIPTION.CANCELLED` webhook or a reconciliation with
 * the PayPal API): the subscription is therefore **not** cancelled on PayPal and the contributor is
 * **not** notified.
 */
export const markPaypalSubscriptionAsCancelledInDb = async (
  order: Order,
  {
    statusChangeNote = undefined,
    statusUpdateTime = undefined,
    orderData = undefined,
    subscriptionData = undefined,
  }: {
    /** The reason provided by PayPal when the subscription was cancelled (`status_change_note`) */
    statusChangeNote?: string;
    /** When the subscription was cancelled on PayPal. Defaults to now. */
    statusUpdateTime?: Date | string;
    /** Extra fields to store in `Order.data` */
    orderData?: Record<string, unknown>;
    /** Extra fields to store in `Subscription.data` */
    subscriptionData?: Record<string, unknown>;
  } = {},
): Promise<void> => {
  const subscription = order.Subscription || (await order.getSubscription());

  if (order.status !== ORDER_STATUS.CANCELLED) {
    // A contribution that was paused before being cancelled stays paused (see CONTRIBUTION_PAUSED_MSG)
    const shouldKeepPaused = statusChangeNote === CONTRIBUTION_PAUSED_MSG;
    await order.update({
      status: order.status === ORDER_STATUS.PAUSED && shouldKeepPaused ? ORDER_STATUS.PAUSED : ORDER_STATUS.CANCELLED,
      data: {
        ...order.data,
        ...(statusChangeNote ? { paypalStatusChangeNote: statusChangeNote } : null),
        ...orderData,
      },
    });
  }

  if (subscription && (subscription.isActive || !subscription.deactivatedAt)) {
    await subscription.update({
      isActive: false,
      deactivatedAt: statusUpdateTime ? new Date(statusUpdateTime) : new Date(),
      nextChargeDate: null,
      data: { ...subscription.data, ...subscriptionData },
    });
  }
};

const createPaypalPaymentMethodForSubscription = async (
  order: Order,
  user: User,
  paypalSubscriptionId: string,
): Promise<PaymentMethod> => {
  const hostCollective = await order.collective!.getHostCollective();
  return models.PaymentMethod.create({
    service: PAYMENT_METHOD_SERVICE.PAYPAL,
    type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
    CreatedByUserId: user.id,
    CollectiveId: order.FromCollectiveId,
    currency: order.currency,
    saved: false,
    token: paypalSubscriptionId,
    data: {
      HostCollectiveId: hostCollective?.id,
    },
  });
};

type PaypalProductType = 'DIGITAL' | 'SERVICE';
type PaypalProductCategory = 'MERCHANDISE' | 'MEMBERSHIP_CLUBS_AND_ORGANIZATIONS' | 'NONPROFIT';

/**
 * See https://developer.paypal.com/docs/api/catalog-products/v1/#products-create-response
 */
export const getProductTypeAndCategory = (tier: Tier | null): [PaypalProductType, PaypalProductCategory?] => {
  switch (tier?.type) {
    case TierType.TICKET:
      return ['DIGITAL'];
    case TierType.PRODUCT:
      return ['DIGITAL', 'MERCHANDISE'];
    case TierType.SERVICE:
      return ['SERVICE'];
    case TierType.MEMBERSHIP:
      return ['DIGITAL', 'MEMBERSHIP_CLUBS_AND_ORGANIZATIONS'];
    default:
      return ['DIGITAL', 'NONPROFIT'];
  }
};

/**
 * PayPal crashes if imageUrl is from http://localhost, which can happen when developing with
 * a local images service.
 */
const getImageUrlForPaypal = (collective: Collective) => {
  if (config.host.images.startsWith('http://localhost')) {
    return 'https://images.opencollective.com/opencollective/logo/256.png';
  } else {
    return collective.getImageUrl();
  }
};

async function createPaypalProduct(host: Collective, collective: Collective, tier: Tier | null) {
  const [type, category] = getProductTypeAndCategory(tier);

  return paypalRequest(
    `catalogs/products`,
    {
      /* eslint-disable camelcase */
      name: `Financial contribution to ${collective.name}`,
      description: `Financial contribution to ${collective.name}`,
      type,
      category,
      image_url: getImageUrlForPaypal(collective),
      home_url: `https://opencollective.com/${collective.slug}`,
      /* eslint-enable camelcase */
    },
    host,
  );
}

async function createPaypalPlan(
  host: Collective,
  collective: Collective,
  productId: string,
  interval: INTERVALS,
  amount: number,
  currency: SupportedCurrency,
  tier: Tier | null,
) {
  const description = models.Order.generateDescription(collective, amount, interval, tier);
  return paypalRequest(
    `billing/plans`,
    {
      /* eslint-disable camelcase */
      product_id: productId,
      name: description,
      description: description,
      billing_cycles: [
        {
          tenure_type: 'REGULAR',
          sequence: 1,
          total_cycles: 0, // This tells PayPal this recurring payment never ends (INFINITE)
          frequency: {
            interval_count: 1,
            interval_unit: interval.toUpperCase(), // month -> MONTH
          },
          pricing_scheme: {
            fixed_price: {
              value: (amount / 100).toString(), // 1667 -> '16.67'
              currency_code: currency,
            },
          },
        },
      ],
      payment_preferences: {
        // Never bill the outstanding balance in the next cycle: bundled charges surprise contributors (leading to
        // cancellations and disputes) and break fees accounting. Existing plans and subscriptions are updated by
        // `scripts/paypal/disable-auto-bill-outstanding.ts`. See https://github.com/opencollective/opencollective/issues/6600
        auto_bill_outstanding: false,
        payment_failure_threshold: 4, // Will fail up to 4 times, after that the subscription gets cancelled
      },
      /* eslint-enable camelcase */
    },
    host,
  );
}

export async function getOrCreatePlan(
  host: Collective,
  collective: Collective,
  interval: INTERVALS,
  amount: number,
  currency: SupportedCurrency,
  tier: Tier | null = null,
): Promise<PaypalPlan> {
  if (!host) {
    throw new Error('A fiscal host is required to create a PayPal plan');
  }

  const product = await models.PaypalProduct.findOne({
    where: { CollectiveId: collective.id, HostCollectiveId: host.id, TierId: tier?.id || null },
    include: [
      {
        association: 'plans',
        required: false,
        where: { currency, interval, amount },
      },
    ],
  });

  if (product) {
    const plans = (product as typeof product & { plans: PaypalPlan[] })['plans'];
    if (plans[0]) {
      // If we found a product and a plan matching these parameters, we can directly return them
      logger.debug(`PayPal: Returning existing plan ${plans[0].id}`);
      return plans[0];
    } else {
      // Otherwise we can create a new plan based on this product
      logger.debug(`PayPal: Re-using existing product ${product.id} and creating new plan`);
      const paypalPlan = await createPaypalPlan(host, collective, product.id, interval, amount, currency, tier);
      return models.PaypalPlan.create({
        id: <string>paypalPlan.id,
        ProductId: product.id,
        amount,
        currency,
        interval,
      });
    }
  } else {
    // If neither the plan or the product exist, we create both in one go
    logger.debug(`PayPal: Creating a new plan`);
    const paypalProduct = await createPaypalProduct(host, collective, tier);
    const paypalPlan = await createPaypalPlan(
      host,
      collective,
      <string>paypalProduct.id,
      interval,
      amount,
      currency,
      tier,
    );
    return models.PaypalPlan.create(
      {
        id: <string>paypalPlan.id,
        amount,
        currency,
        interval,
        product: {
          id: <string>paypalProduct.id,
          CollectiveId: collective.id,
          HostCollectiveId: host.id,
          TierId: tier?.id,
        },
      },
      {
        // Passing include for Sequelize to understand what `product` is
        include: [{ association: 'product' }],
      },
    );
  }
}

export const setupPaypalSubscriptionForOrder = async (order: Order, paymentMethod: PaymentMethod): Promise<Order> => {
  const hostCollective = await order.collective!.getHostCollective();
  const existingSubscription = (order.SubscriptionId && (await order.getSubscription())) as
    Subscription | null | undefined;
  const paypalSubscriptionId = paymentMethod.token;
  const initialSubscriptionParams = pick(existingSubscription?.dataValues, [
    'isManagedExternally',
    'stripeSubscriptionId',
    'paypalSubscriptionId',
  ]);

  // A late payment on the replaced subscription is not matched by the PayPal webhook. The daily PayPal ledger sync
  // finds its order through `SubscriptionHistories`.
  // TODO refactor payment method to PayPal<>Subscription
  // Prepare the subscription in DB, cancel the existing one if necessary
  try {
    const newPaypalSubscription = await fetchPaypalSubscription(hostCollective, paypalSubscriptionId);
    await verifySubscription(order, newPaypalSubscription);
    await paymentMethod.update({ name: newPaypalSubscription.subscriber['email_address'] });

    if (existingSubscription) {
      // Cancel existing PayPal subscription
      if (existingSubscription.paypalSubscriptionId && existingSubscription.isActive) {
        await existingSubscription.deactivate(CANCEL_PAYPAL_EDITED_SUBSCRIPTION_REASON, hostCollective);
      }

      // Update the subscription with the new params
      await existingSubscription.update({
        isManagedExternally: true,
        stripeSubscriptionId: null,
        paypalSubscriptionId,
      });
    } else {
      await createSubscription(order, paypalSubscriptionId);
      await order.markSimilarPausedOrdersAsCancelled();
    }
  } catch (e) {
    logger.error(`[PayPal] Error while creating subscription: ${e}`);
    reportErrorToSentry(e as Error);

    // Restore the initial subscription
    if (existingSubscription) {
      await existingSubscription.update(initialSubscriptionParams);
    }

    const error: Error & { rootException?: unknown } = new Error('Failed to configure PayPal subscription');
    error['rootException'] = e;
    throw error;
  }

  // Activate the subscription and update the order
  try {
    await paypalRequest(`billing/subscriptions/${paypalSubscriptionId}/activate`, null, hostCollective, 'POST');
    if (order.PaymentMethodId !== paymentMethod.id) {
      order = await order.update({ PaymentMethodId: paymentMethod.id, status: ORDER_STATUS.PROCESSING }); // Will be marked as active by the webhook
    }
  } catch (e) {
    logger.error(`[PayPal] Error while activating subscription: ${e}`);
    reportErrorToSentry(e as Error);

    // Restore the initial subscription, as the new PayPal subscription was never activated
    if (existingSubscription) {
      await existingSubscription.update(initialSubscriptionParams);
    }

    const error: Error & { rootException?: unknown } = new Error('Failed to activate PayPal subscription');
    error['rootException'] = e;
    order.update({ status: ORDER_STATUS.ERROR });

    // Terminal failure of the payment attempt (the order lands in ERROR here)
    recordPaymentOutcome({
      provider: MetricProvider.PAYPAL,
      flow: MetricFlow.CONTRIBUTION,
      method: paymentMethod.type,
      outcome: MetricEvent.FAILED,
      errorType: mapErrorToType(e),
    });

    throw error;
  }

  // We don't await as this doesn't block the order from being activated
  setPaypalSubscriptionOrderId(hostCollective, paypalSubscriptionId, order);

  return order;
};

export const setPaypalSubscriptionOrderId = async (
  hostCollective: Collective,
  paypalSubscriptionId: string,
  order: Order,
) => {
  // Set custom_id so our order reference appears on the PayPal dashboard
  const customId = `Contribution #${order.id}`;
  const customIdMaxLength = 127; // PayPal custom_id limit
  try {
    await paypalRequest(
      `billing/subscriptions/${paypalSubscriptionId}`,
      [{ op: 'replace', path: '/custom_id', value: customId.slice(0, customIdMaxLength) }],
      hostCollective,
      'PATCH',
      { shouldReportErrors: false },
    );
  } catch (e) {
    reportErrorToSentry(e as Error, { extra: { paypalSubscriptionId, customId } });
  }
};

export const updateSubscriptionWithPaypal = async (
  user: User,
  order: Order,
  paypalSubscriptionId: string,
): Promise<Order> => {
  const paymentMethod = await createPaypalPaymentMethodForSubscription(order, user, paypalSubscriptionId);
  return setupPaypalSubscriptionForOrder(order, paymentMethod);
};

const createSubscription = async (order: Order, paypalSubscriptionId: string) => {
  return order.createSubscription({
    paypalSubscriptionId,
    currency: order.currency,
    interval: order.interval,
    isActive: false, // Will be activated when the payment hits
    isManagedExternally: true,
    nextChargeDate: new Date(), // It's supposed to be charged now
    nextPeriodStart: new Date(),
    chargeNumber: 0,
  });
};

export const fetchPaypalSubscription = async (
  hostCollective,
  subscriptionId: string,
  { shouldReportErrors = true } = {},
): Promise<PayPalSubscription> => {
  return paypalRequest(`billing/subscriptions/${subscriptionId}`, null, hostCollective, 'GET', {
    shouldReportErrors,
  }) as Promise<PayPalSubscription>;
};

export const fetchPaypalTransactionsForSubscription = async (
  host: Collective,
  subscriptionId: string,
): Promise<SubscriptionTransactions> => {
  const urlParams = new URLSearchParams();
  urlParams.append('start_time', moment('2020-01-01').toISOString());
  urlParams.append('end_time', moment().toISOString());
  const apiUrl = `billing/subscriptions/${subscriptionId}/transactions?${urlParams.toString()}`;
  return paypalRequest(apiUrl, null, host, 'GET') as Promise<SubscriptionTransactions>;
};

/**
 * Ensures that subscription can be used for this contribution. This is to prevent malicious users
 * from manually creating a subscription that would not match the minimum imposed by a tier.
 */
const verifySubscription = async (order: Order, paypalSubscription: PayPalSubscription) => {
  if (paypalSubscription.status !== 'APPROVED') {
    throw new Error('Subscription must be approved to be activated');
  } else if (paypalSubscription.plan_overridden) {
    // Overridden plan attributes (e.g. pricing) mean PayPal would not charge `plan.amount`
    throw new Error('PayPal subscriptions with a customized plan are not supported');
  } else if (!isNil(paypalSubscription.quantity) && Number(paypalSubscription.quantity) !== 1) {
    // A missing quantity defaults to 1 on PayPal's side; anything else (including "" or a non-numeric value) is rejected
    throw new Error('PayPal subscription quantity must be 1');
  } else if (Number(paypalSubscription.shipping_amount?.value ?? 0) !== 0) {
    // PayPal charges it in addition to `plan.amount`
    throw new Error('PayPal subscriptions with a shipping amount are not supported');
  }

  // The plan is created for the tier the contributor is moving to, which stays pending until PayPal charges it
  // (see `server/lib/order-tier-change.ts`).
  // If the tier has been deleted, let's make sure we switch to a plan that matches the order
  let tierId: number | null | undefined = order.data?.pendingTierChange?.TierId ?? order.TierId;
  if (tierId && order.Tier?.id !== tierId) {
    const tier = await models.Tier.findByPk(tierId);
    if (!tier) {
      tierId = null;
    }
  }

  const plan = await models.PaypalPlan.findOne({
    where: { id: paypalSubscription.plan_id },
    include: [
      {
        association: 'product',
        where: { CollectiveId: order.CollectiveId, TierId: tierId },
        required: true,
      },
    ],
  });

  if (!plan) {
    throw new Error(`PayPal plan does not match the subscription (#${paypalSubscription.id})`);
  } else if (plan.amount !== order.totalAmount) {
    throw new Error('The plan amount does not match the order amount');
  } else if (plan.currency !== order.currency) {
    throw new Error('The plan currency does not match the order currency');
  } else if (plan.interval !== order.interval) {
    throw new Error('The plan interval does not match the order interval');
  }
};

export const isPaypalSubscriptionPaymentMethod = (paymentMethod: PaymentMethod): boolean => {
  return (
    paymentMethod?.service === PAYMENT_METHOD_SERVICE.PAYPAL && paymentMethod.type === PAYMENT_METHOD_TYPE.SUBSCRIPTION
  );
};

const PaymentMethodServicePayPalSubscription: PaymentMethodServiceWithExternalRecurringManagement = {
  features: {
    recurring: true,
    isRecurringManagedExternally: true,
  },

  async processOrder(order: Order): Promise<void> {
    await setupPaypalSubscriptionForOrder(order, order.paymentMethod!);
  },

  async refundTransaction(transaction, user, reason, refundKind: RefundKind) {
    const captureId = getCaptureIdFromPaypalTransaction(transaction);
    if (!captureId) {
      throw new Error(`PayPal Payment capture not found for transaction #${transaction.id}`);
    }

    return refundPaypalCapture(transaction, captureId, user, reason, refundKind);
  },

  async refundTransactionOnlyInDatabase(
    transaction: Transaction,
    user: User,
    reason: string,
    refundKind: RefundKind,
  ): Promise<Transaction> {
    return createRefundTransaction(
      transaction,
      0,
      { ...transaction.data, refundReason: reason },
      user,
      null,
      null,
      refundKind,
    );
  },

  async pauseSubscription(order: Order, reason: string): Promise<void> {
    const subscription = order.Subscription || (await order.getSubscription());
    if (!subscription) {
      throw new Error('Subscription not found');
    }

    const collective = order.collective || (await order.getCollective());
    if (!collective) {
      throw new Error('Collective not found');
    }

    const host = await collective.getHostCollective();
    if (!host) {
      throw new Error('Host not found');
    }

    const apiUrl = `billing/subscriptions/${order.Subscription.paypalSubscriptionId}/suspend`;
    try {
      await paypalRequest(
        apiUrl,
        { reason: truncate(reason, { length: PAYPAL_SUSPEND_MAX_REASON_LENGTH }) },
        host,
        'POST',
      );
    } catch (e) {
      // Subscription might already be cancelled, let's confirm that
      if (
        (e as { metadata?: { error?: { details?: Array<{ issue?: string }> } } })?.metadata?.error?.details?.[0]
          ?.issue === 'SUBSCRIPTION_STATUS_INVALID'
      ) {
        let subscriptionFromApi;
        try {
          subscriptionFromApi = await fetchPaypalSubscription(host, subscription.paypalSubscriptionId);
          if (
            [
              PayPalSubscriptionStatus.SUSPENDED,
              PayPalSubscriptionStatus.CANCELLED,
              PayPalSubscriptionStatus.EXPIRED,
            ].includes(subscriptionFromApi.status as PayPalSubscriptionStatus)
          ) {
            return;
          } else {
            reportMessageToSentry('PayPal subscription is not cancelled', {
              feature: FEATURE.PAYPAL_DONATIONS,
              extra: { subscriptionId: subscription.id, reason, subscriptionFromApi },
            });
          }
        } catch (e) {
          reportErrorToSentry(e as Error, {
            feature: FEATURE.PAYPAL_DONATIONS,
            extra: { subscriptionId: subscription.id, reason },
          });
        }
      } else {
        logger.error(`[PayPal] Error while pausing subscription: ${e}`);
        reportErrorToSentry(e as Error, {
          feature: FEATURE.PAYPAL_DONATIONS,
          extra: { subscriptionId: subscription.id, reason },
        });
      }

      throw new Error('Failed to pause PayPal subscription');
    }
  },

  /**
   *
   * @returns true if the subscription was resumed, false if it cannot be resumed
   */
  async resumeSubscription(
    order: Order,
    reason: string,
  ): Promise<{
    resumed: boolean;
    shouldCancel: boolean;
  }> {
    const subscription = order.Subscription || (await order.getSubscription());
    if (!subscription) {
      throw new Error('Subscription not found');
    }

    const host = await order.collective!.getHostCollective();
    if (!host) {
      throw new Error('Host not found');
    }

    const apiUrl = `billing/subscriptions/${order.Subscription.paypalSubscriptionId}/activate`;
    try {
      await paypalRequest(
        apiUrl,
        { reason: truncate(reason, { length: PAYPAL_SUSPEND_MAX_REASON_LENGTH }) },
        host,
        'POST',
      );

      return { resumed: true, shouldCancel: false };
    } catch (e) {
      if (
        (e as { metadata?: { error?: { details?: Array<{ issue?: string }> } } })?.metadata?.error?.details?.[0]
          ?.issue === 'SUBSCRIPTION_STATUS_INVALID'
      ) {
        let subscriptionFromApi;
        try {
          subscriptionFromApi = await fetchPaypalSubscription(host, subscription.paypalSubscriptionId);
          if (subscriptionFromApi.status === PayPalSubscriptionStatus.ACTIVE) {
            return { resumed: true, shouldCancel: false }; // Already resumed
          } else if (
            [PayPalSubscriptionStatus.CANCELLED, PayPalSubscriptionStatus.EXPIRED].includes(
              subscriptionFromApi.status as PayPalSubscriptionStatus,
            )
          ) {
            return { resumed: false, shouldCancel: true };
          } else {
            reportMessageToSentry('PayPal subscription is not cancelled', {
              feature: FEATURE.PAYPAL_DONATIONS,
              extra: { subscriptionId: subscription.id, reason, subscriptionFromApi },
            });
            return { resumed: false, shouldCancel: false };
          }
        } catch (e) {
          reportErrorToSentry(e as Error, {
            feature: FEATURE.PAYPAL_DONATIONS,
            extra: { subscriptionId: subscription.id, reason },
          });
        }
      } else {
        reportErrorToSentry(e as Error, {
          feature: FEATURE.PAYPAL_DONATIONS,
          extra: { subscriptionId: subscription.id, reason },
        });
      }
    }

    // Unknown error, let's not cancel the subscription
    return { resumed: false, shouldCancel: false };
  },
};

export default PaymentMethodServicePayPalSubscription;
