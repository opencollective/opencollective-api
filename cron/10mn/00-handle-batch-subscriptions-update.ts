import '../../server/env';

import { groupBy, omit, size, sortBy } from 'lodash';
import moment from 'moment';

import { activities } from '../../server/constants';
import FEATURE from '../../server/constants/feature';
import OrderStatuses from '../../server/constants/order-status';
import logger from '../../server/lib/logger';
import { findPaymentMethodProvider } from '../../server/lib/payments';
import { getHostPaypalAccount } from '../../server/lib/paypal';
import { reportErrorToSentry, reportMessageToSentry } from '../../server/lib/sentry';
import { getNextChargeDateForUpdateContribution } from '../../server/lib/subscriptions';
import { parseToBoolean, sleep } from '../../server/lib/utils';
import models, { Collective, Op } from '../../server/models';
import Order from '../../server/models/Order';
import { CONTRIBUTION_PAUSED_MSG } from '../../server/paymentProviders/paypal/subscription';
import { getPaypalHostForOrder } from '../../server/paymentProviders/paypal/subscription-host';
import { isPaymentProviderWithExternalRecurring } from '../../server/paymentProviders/types';
import { runCronJob } from '../utils';

const HostsCache: Record<number, Collective> = {};

/**
 * If the collective has been archived, its HostCollectiveId has been set to null.
 * We need some more logic to make sure we're loading the right host.
 */
const getHostFromOrder = (order: Order): Promise<Collective | null> =>
  getPaypalHostForOrder(order, { hostsCache: HostsCache });

type StatusChangeReason = {
  code:
    | 'PAUSED'
    | 'DELETED_TIER'
    | 'ARCHIVED_ACCOUNT'
    | 'ARCHIVED_CONTRIBUTOR'
    | 'UNHOSTED_COLLECTIVE'
    | 'CHANGED_HOST'
    | 'CANCELLED_ORDER';
  message: string;
};

const getStatusChangeReason = (collective: Collective, order: Order, orderHost: Collective): StatusChangeReason => {
  if (order.status === 'PAUSED') {
    return { code: 'PAUSED', message: CONTRIBUTION_PAUSED_MSG };
  } else if (order.TierId && !order.Tier) {
    return { code: 'DELETED_TIER', message: `Order tier deleted` };
  } else if (collective.deactivatedAt) {
    return { code: 'ARCHIVED_ACCOUNT', message: `@${collective.slug} archived their account` };
  } else if (order.fromCollective?.deactivatedAt) {
    return { code: 'ARCHIVED_CONTRIBUTOR', message: `@${order.fromCollective.slug} archived their account` };
  } else if (!collective.HostCollectiveId) {
    return { code: 'UNHOSTED_COLLECTIVE', message: `@${collective.slug} was un-hosted` };
  } else if (collective.HostCollectiveId !== orderHost.id) {
    return { code: 'CHANGED_HOST', message: `@${collective.slug} changed host` };
  } else {
    return { code: 'CANCELLED_ORDER', message: `Order cancelled` };
  }
};

/**
 * Charge dates to use when a paused subscription is reactivated. Dates that went by while it was paused must not
 * be charged one period at a time: we apply the same rules as when a contributor updates the payment method of a
 * paused contribution (a recent due date is kept, an older one moves to the next period).
 * Externally managed subscriptions (PayPal) are billed by the provider, their dates are left untouched.
 */
const getNextChargeDatesOnReactivation = (order: Order): { nextChargeDate?: Date; nextPeriodStart?: Date } => {
  const subscription = order.Subscription!;
  if (subscription.isManagedExternally || !subscription.nextChargeDate || !subscription.interval) {
    return {};
  }

  const [nextChargeDate, nextPeriodStart] = getNextChargeDateForUpdateContribution(
    subscription.nextChargeDate,
    subscription.nextPeriodStart || subscription.nextChargeDate,
    subscription.interval,
    subscription.interval,
    false,
  );
  return { nextChargeDate: nextChargeDate.toDate(), nextPeriodStart: nextPeriodStart.toDate() };
};

const createActivity = (
  order: Order,
  reason: StatusChangeReason,
  type: activities.SUBSCRIPTION_PAUSED | activities.SUBSCRIPTION_CANCELED | activities.SUBSCRIPTION_ACTIVATED,
  additionalData = {},
) => {
  return models.Activity.create({
    type,
    CollectiveId: order.CollectiveId,
    FromCollectiveId: order.FromCollectiveId,
    HostCollectiveId: order.collective!.HostCollectiveId,
    OrderId: order.id,
    UserId: order.CreatedByUserId,
    data: {
      subscription: order.Subscription,
      collective: order.collective!.minimal,
      fromCollective: order.fromCollective.minimal,
      reasonCode: reason.code,
      reason: reason.message,
      messageForContributors: order.data.messageForContributors,
      messageSource: order.data.messageSource,
      order: order.info,
      tier: order.Tier?.info,
      ...additionalData,
    },
  });
};

/**
 * When archiving collectives. we need to make sure subscriptions managed externally are properly cancelled
 * by calling the right service method (PayPal). We do this asynchronously to properly deal with rate limiting and
 * performance constraints.
 */
export async function run() {
  const orphanOrders = await models.Order.findAll<Order>({
    where: {
      status: [OrderStatuses.CANCELLED, OrderStatuses.PAUSED],
      [Op.or]: [
        { data: { needsAsyncDeactivation: true }, '$Subscription.isActive$': true },
        { data: { needsAsyncPause: true }, '$Subscription.isActive$': true },
        { data: { needsAsyncReactivation: true }, '$Subscription.isActive$': false, '$collective.isActive$': true },
      ],
      updatedAt: {
        [Op.gt]: moment().subtract(1, 'month').toDate(), // For performance, only look at orders updated recently
      },
    },
    include: [
      {
        model: models.Tier,
        as: 'Tier',
        required: false,
      },
      { model: models.Subscription, required: true },
      { association: 'collective', required: true },
      { association: 'fromCollective' },
      { association: 'paymentMethod' },
    ],
    order: [['id', 'ASC']],
    limit: parseInt(process.env.LIMIT) || 5000,
  });

  if (!orphanOrders.length) {
    return [];
  }

  const orphanOrdersIds = orphanOrders.map(o => o.id);
  const groupedOrders = groupBy(orphanOrders, 'CollectiveId');
  logger.info(`Found ${orphanOrders.length} recurring contributions to update across ${size(groupedOrders)} accounts`);

  for (const accountOrders of Object.values(groupedOrders)) {
    const sortedAccountOrders = sortBy(accountOrders, ['Subscription.isManagedExternally']);
    const collective = sortedAccountOrders[0].collective!;
    const collectiveHandle = collective.slug;
    logger.info(`Updating ${sortedAccountOrders.length} subscriptions for @${collectiveHandle}`);
    for (const order of sortedAccountOrders) {
      try {
        const host = await getHostFromOrder(order);
        const reason = getStatusChangeReason(collective, order, host);

        if (order.data.needsAsyncDeactivation) {
          logger.debug(
            `Cancelling subscription ${order.Subscription!.id} from order ${order.id} of @${collectiveHandle}`,
          );
          if (!process.env.DRY) {
            const isPaypalHostDisconnected =
              Boolean(order.Subscription!.paypalSubscriptionId) && !(host && (await getHostPaypalAccount(host)));
            if (isPaypalHostDisconnected) {
              // The host that owns the subscription on PayPal is not connected anymore: we can't cancel it there.
              // Deactivate it locally rather than retrying forever, and report it once.
              logger.warn(
                `Order #${order.id}: the PayPal host of subscription ${order.Subscription!.paypalSubscriptionId} is not connected, deactivating locally`,
              );
              reportMessageToSentry('Could not cancel PayPal subscription: host is not connected to PayPal', {
                feature: FEATURE.RECURRING_CONTRIBUTIONS,
                severity: 'warning',
                extra: {
                  orderId: order.id,
                  paypalSubscriptionId: order.Subscription!.paypalSubscriptionId,
                  hostSlug: host?.slug,
                },
              });
              await order.Subscription!.update({ isActive: false, deactivatedAt: new Date() });
            } else {
              logger.debug('Deactivating subscription');
              await order.Subscription!.deactivate(reason.message, host);
            }
            logger.debug('Updating order');
            await order.update({
              data: {
                ...order.data,
                needsAsyncDeactivation: false,
                ...(isPaypalHostDisconnected && { paypalNotCancelledHostDisconnected: true }),
              },
            });
            logger.debug('Creating the activity and sending email');
            const activityType =
              reason.code === 'PAUSED' ? activities.SUBSCRIPTION_PAUSED : activities.SUBSCRIPTION_CANCELED;
            await createActivity(order, reason, activityType, {
              isOCFShutdown: order.data.isOCFShutdown,
              // `createStatusChangeActivity: false` means "keep it invisible" (bulk cancellations applied
              // retroactively, freezes): the activity is still recorded for the timeline, but `data.notify: false`
              // suppresses every dispatch - see `Activity.create`'s `data.notify !== false` guard.
              ...(order.data.createStatusChangeActivity === false && { notify: false }),
            });
          }
        } else if (order.data.needsAsyncReactivation) {
          logger.debug(
            `Reactivating subscription ${order.Subscription!.id} from order ${order.id} of @${collectiveHandle}`,
          );
          if (!process.env.DRY) {
            const paymentMethodProvider = findPaymentMethodProvider(order.paymentMethod);
            if (isPaymentProviderWithExternalRecurring(paymentMethodProvider)) {
              const { resumed, shouldCancel } = await paymentMethodProvider.resumeSubscription!(
                order,
                order.data.messageForContributors,
              );
              if (!resumed) {
                if (shouldCancel) {
                  await order.update({
                    status: OrderStatuses.CANCELLED,
                    data: { ...order.data, needsAsyncReactivation: false },
                  });
                  await order.Subscription!.update({ isActive: false, deactivatedAt: new Date() });
                }

                continue;
              }
            }

            // A contribution with a charge in review stays on hold: the approval of the review resumes it (see `reviewClosed`).
            // Not when PayPal bills it: the charge was made with a previous card, and PayPal already resumed it above.
            const isInReview =
              !order.Subscription!.isManagedExternally &&
              Boolean(await models.Transaction.count({ where: { OrderId: order.id, isInReview: true } }));
            logger.debug('Updating order');
            await order.update({
              status: isInReview ? OrderStatuses.IN_REVIEW : OrderStatuses.ACTIVE,
              data: omit(order.data, [
                'needsAsyncReactivation',
                'createStatusChangeActivity',
                'pausedBy',
                'pausedByFreezeOfHostId',
                'messageForContributors',
                'messageSource',
              ]),
            });
            if (isInReview) {
              continue;
            }

            logger.debug('Updating subscription');
            await order.Subscription!.update({
              isActive: true,
              deactivatedAt: null,
              ...getNextChargeDatesOnReactivation(order),
            });

            if (order.data.createStatusChangeActivity) {
              logger.debug('Creating the activity and sending email');
              await createActivity(order, reason, activities.SUBSCRIPTION_ACTIVATED);
            }
          }
        } else if (order.data.needsAsyncPause) {
          logger.debug(`Pausing subscription ${order.Subscription!.id} from order ${order.id} of @${collectiveHandle}`);
          if (!process.env.DRY) {
            const paymentMethodProvider = findPaymentMethodProvider(order.paymentMethod);
            if (isPaymentProviderWithExternalRecurring(paymentMethodProvider)) {
              await paymentMethodProvider.pauseSubscription!(order, order.data.messageForContributors);
            }

            logger.debug('Updating order');
            await order.update({
              status: OrderStatuses.PAUSED,
              data: omit(order.data, ['needsAsyncPause', 'createStatusChangeActivity']),
            });
            logger.debug('Updating subscription');
            await order.Subscription!.update({ isActive: false, deactivatedAt: new Date() });

            if (order.data.createStatusChangeActivity) {
              logger.debug('Creating the activity and sending email');
              await createActivity(order, reason, activities.SUBSCRIPTION_PAUSED);
            }
          }
        }

        // To prevent rate-limiting issues when calling 3rd party payment processor APIs
        if (order.Subscription!.isManagedExternally) {
          await sleep(500);
        }
      } catch (e) {
        logger.error(`Error while cancelling subscriptions for @${collectiveHandle}: ${(e as Error).message}`);
        reportErrorToSentry(e as Error, {
          feature: FEATURE.RECURRING_CONTRIBUTIONS,
          severity: 'error',
          extra: { collectiveHandle, order: order.info },
        });
      }
    }
  }

  console.log('Done!');
  return orphanOrdersIds;
}

if (require.main === module) {
  if (parseToBoolean(process.env.SKIP_BATCH_SUBSCRIPTION_UPDATE)) {
    console.log('Skipping because SKIP_BATCH_SUBSCRIPTION_UPDATE is set.');
    process.exit();
  }
  runCronJob('handle-batch-subscriptions-update', run, 60 * 60);
}
