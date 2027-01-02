import OrderStatuses from '../../constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../constants/paymentMethods';
import roles from '../../constants/roles';
import { Collective, Member, Op, Order, User } from '../../models';
import paypalSubscriptions from '../../paymentProviders/paypal/subscription';
import { pauseOrderInDb, resumeOrder } from '../payments';
import { reportErrorToSentry } from '../sentry';

// Shared with the contributor, by PayPal too: they must not mention the block
const PAUSE_REASON = 'This contribution was paused by the fiscal host';
const RESUME_REASON = 'This contribution was resumed by the fiscal host';

const orderAssociations = () => [
  { association: 'fromCollective', required: true },
  { association: 'createdByUser' },
  { association: 'paymentMethod', required: true },
  { association: 'Subscription', required: true },
];

const getIncognitoProfileIds = async (accountIds: number[]): Promise<number[]> => {
  const members = await Member.findAll({
    where: { MemberCollectiveId: accountIds, role: roles.ADMIN },
    include: [{ association: 'collective', required: true, where: { isIncognito: true } }],
  });
  return members.map(m => m.CollectiveId);
};

/**
 * The active PayPal subscriptions to the host's accounts that come from these accounts or their incognito profiles, or
 * were set up by these people.
 */
export const findPaypalSubscriptions = async (hostId: number, accounts: Collective[]): Promise<Order[]> => {
  const accountIds = accounts.map(account => account.id);
  const users = await User.findAll({ where: { CollectiveId: accountIds }, attributes: ['id'] });

  return Order.findAll({
    where: {
      status: OrderStatuses.ACTIVE,
      [Op.or]: [
        { FromCollectiveId: [...accountIds, ...(await getIncognitoProfileIds(accountIds))] },
        { '$fromCollective.ParentCollectiveId$': accountIds },
        { CreatedByUserId: users.map(user => user.id) },
      ],
    },
    include: [
      { association: 'collective', required: true, where: { HostCollectiveId: hostId } },
      { association: 'fromCollective', required: true },
      { association: 'createdByUser' },
      {
        association: 'paymentMethod',
        required: true,
        where: { service: PAYMENT_METHOD_SERVICE.PAYPAL, type: PAYMENT_METHOD_TYPE.SUBSCRIPTION },
      },
      { association: 'Subscription', required: true },
    ],
  });
};

/**
 * Pauses the subscription on PayPal and in the database, together: if one fails, the other is put back so they do not
 * disagree.
 */
const pauseOrderEverywhere = async (order: Order): Promise<void> => {
  await paypalSubscriptions.pauseSubscription(order, PAUSE_REASON);
  try {
    await pauseOrderInDb(order, PAUSE_REASON, 'HOST');
  } catch (error) {
    await order.reload();
    if (order.status === OrderStatuses.PAUSED) {
      await resumeOrder(order, RESUME_REASON); // The database was partly written: resumes PayPal too
    } else {
      await paypalSubscriptions.resumeSubscription(order, RESUME_REASON);
    }
    throw error;
  }
};

const isStillPausedByHost = async (order: Order): Promise<boolean> => {
  try {
    await order.reload();
    return order.status === OrderStatuses.PAUSED && order.data?.pausedBy === 'HOST';
  } catch {
    return false;
  }
};

/** Failures are reported and don't stop the others */
export const pausePaypalSubscriptions = async (
  hostId: number,
  accounts: Collective[],
): Promise<{ paused: Order[]; failed: Order[] }> => {
  const paused: Order[] = [];
  const failed: Order[] = [];
  for (const order of await findPaypalSubscriptions(hostId, accounts)) {
    try {
      await pauseOrderEverywhere(order);
      paused.push(order);
    } catch (error) {
      reportErrorToSentry(error as Error, { extra: { OrderId: order.id } });
      // If it could not be put back, it is still paused and has to be tracked to be resumed
      ((await isStillPausedByHost(order)) ? paused : failed).push(order);
    }
  }
  return { paused, failed };
};

/** The orders among these that a block paused and that are still paused by the host */
export const findOrdersPausedByHost = async (hostId: number, orderIds: number[]): Promise<Order[]> => {
  const orders = orderIds.length
    ? await Order.findAll({
        where: { id: orderIds, status: OrderStatuses.PAUSED },
        include: [{ association: 'collective', required: true }, ...orderAssociations()],
      })
    : [];

  // Once an account has left the host, only the contributors can resume their contributions to it (see `changeHost`)
  return orders.filter(order => order.data?.pausedBy === 'HOST' && order.collective!.HostCollectiveId === hostId);
};

/** Returns false if PayPal could not resume it */
export const resumePaypalSubscription = async (order: Order): Promise<boolean> => {
  try {
    await resumeOrder(order, RESUME_REASON);
    return true;
  } catch (error) {
    reportErrorToSentry(error as Error, { extra: { OrderId: order.id } });
    return false;
  }
};
