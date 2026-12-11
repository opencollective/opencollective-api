import OrderStatuses from '../../constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../constants/paymentMethods';
import roles from '../../constants/roles';
import { Collective, Member, Op, Order, User } from '../../models';
import { pauseOrder, resumeOrder } from '../payments';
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

/** Returns the IDs of the orders that were paused. Failures are reported and don't stop the others. */
export const pausePaypalSubscriptions = async (hostId: number, accounts: Collective[]): Promise<number[]> => {
  const pausedIds: number[] = [];
  for (const order of await findPaypalSubscriptions(hostId, accounts)) {
    try {
      await pauseOrder(order, PAUSE_REASON, 'HOST');
      pausedIds.push(order.id);
    } catch (error) {
      reportErrorToSentry(error as Error, { extra: { OrderId: order.id } });
    }
  }
  return pausedIds;
};

/** The orders among these that a block paused and that are still paused by the host */
export const findOrdersPausedByHost = async (orderIds: number[]): Promise<Order[]> => {
  const orders = orderIds.length
    ? await Order.findAll({
        where: { id: orderIds, status: OrderStatuses.PAUSED },
        include: [{ association: 'collective', required: true }, ...orderAssociations()],
      })
    : [];

  return orders.filter(order => order.data?.pausedBy === 'HOST');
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
