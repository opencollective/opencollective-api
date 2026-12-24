import { expect } from 'chai';
import moment from 'moment';
import { createSandbox, SinonSandbox, SinonStub } from 'sinon';

import { run as runBatchSubscriptionsUpdate } from '../../../cron/10mn/00-handle-batch-subscriptions-update';
import { run as runChargeRecurringContributions } from '../../../cron/hourly/00-charge-recurring-contributions';
import OrderStatuses from '../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../server/constants/paymentMethods';
import { blockAccount, unblockAccount } from '../../../server/lib/moderation/blocked-accounts';
import * as PaymentsLib from '../../../server/lib/payments';
import { Collective, Order } from '../../../server/models';
import {
  fakeCollective,
  fakeHost,
  fakeOrder,
  fakePaymentMethod,
  fakeTransaction,
  fakeUser,
} from '../../test-helpers/fake-data';
import { resetTestDB } from '../../utils';

const CHARGE_CRON_OPTIONS = { dryRun: false, limit: 500, concurrency: 1, simulate: false, orderIds: undefined };

describe('cron/hourly/00-charge-recurring-contributions (freeze and unfreeze)', () => {
  let sandbox: SinonSandbox, host: Collective, collective: Collective, processOrderStub: SinonStub;

  /** A monthly Stripe contribution to `collective`, with the given due date */
  const fakeMonthlyOrder = async (
    dueDate: Date,
    orderData: Partial<Pick<Order, 'status' | 'data'>> = {},
    subscriptionData: Record<string, unknown> = {},
  ) => {
    const paymentMethod = await fakePaymentMethod({
      service: PAYMENT_METHOD_SERVICE.STRIPE,
      type: PAYMENT_METHOD_TYPE.CREDITCARD,
    });
    return fakeOrder(
      {
        CollectiveId: collective.id,
        PaymentMethodId: paymentMethod.id,
        status: OrderStatuses.ACTIVE,
        interval: 'month',
        ...orderData,
        subscription: {
          interval: 'month',
          isActive: true,
          isManagedExternally: false,
          activatedAt: moment().subtract(1, 'year').toDate(),
          nextChargeDate: dueDate,
          nextPeriodStart: dueDate,
          ...subscriptionData,
        },
      },
      { withSubscription: true },
    );
  };

  const reload = async (order: Order) => {
    await order.reload();
    await order.Subscription!.reload();
    return order;
  };

  const runChargeJobHourly = async (times: number) => {
    for (let i = 0; i < times; i++) {
      await runChargeRecurringContributions({ ...CHARGE_CRON_OPTIONS });
    }
  };

  const chargedOrderIds = () => processOrderStub.getCalls().map(call => (call.args[0] as Order).id);

  beforeEach(async () => {
    await resetTestDB();
    sandbox = createSandbox();
    host = await fakeHost();
    collective = await fakeCollective({ HostCollectiveId: host.id });
    processOrderStub = sandbox
      .stub(PaymentsLib, 'processOrder')
      .callsFake((order: Order) => fakeTransaction({ OrderId: order.id, CollectiveId: collective.id }));
  });

  afterEach(() => {
    sandbox.restore();
  });

  /** Only fakes `Date`, so DB queries and timers keep working */
  const setCurrentDate = (date: moment.Moment) => sandbox.useFakeTimers({ now: date.toDate(), toFake: ['Date'] });

  it('does not charge the missed periods after a long freeze', async () => {
    // Mid-month, so that the expected next period doesn't depend on the day the test runs (see the next test)
    setCurrentDate(moment().startOf('month').add(14, 'days').add(12, 'hours'));

    // The last 5 due dates went by while the collective was frozen
    const order = await fakeMonthlyOrder(moment().subtract(5, 'months').startOf('month').toDate());

    await collective.freeze('Frozen', true, 'Paused');
    await runBatchSubscriptionsUpdate();
    await reload(order);
    expect(order.status).to.equal(OrderStatuses.PAUSED);
    expect(order.Subscription!.isActive).to.be.false;

    // Nothing is charged while frozen
    await runChargeJobHourly(1);
    expect(processOrderStub.callCount).to.equal(0);

    await collective.unfreeze('Unfrozen', '');
    await runBatchSubscriptionsUpdate();
    await reload(order);
    expect(order.status).to.equal(OrderStatuses.ACTIVE);
    expect(order.Subscription!.isActive).to.be.true;

    // The next charge is the start of the next period, not one of the missed ones
    expect(moment(order.Subscription!.nextChargeDate).isAfter(moment())).to.be.true;
    expect(moment(order.Subscription!.nextChargeDate).isSame(moment().add(1, 'month').startOf('month'), 'day')).to.be
      .true;
    await runChargeJobHourly(8);
    expect(processOrderStub.callCount).to.equal(0);
  });

  it('charges once on the first day of the month after a long freeze', async () => {
    // On the 1st, the next period is the current month, which is already due
    setCurrentDate(moment().startOf('month').add(12, 'hours'));
    const order = await fakeMonthlyOrder(moment().subtract(5, 'months').startOf('month').toDate());

    await collective.freeze('Frozen', true, 'Paused');
    await runBatchSubscriptionsUpdate();
    await collective.unfreeze('Unfrozen', '');
    await runBatchSubscriptionsUpdate();
    await reload(order);
    expect(moment(order.Subscription!.nextChargeDate).isSame(moment().startOf('month'), 'day')).to.be.true;

    await runChargeJobHourly(8);
    expect(chargedOrderIds()).to.deep.equal([order.id]);
  });

  it('charges once if the freeze was short', async () => {
    const order = await fakeMonthlyOrder(moment().subtract(10, 'days').toDate());

    await collective.freeze('Frozen', true, 'Paused');
    await runBatchSubscriptionsUpdate();
    await collective.unfreeze('Unfrozen', '');
    await runBatchSubscriptionsUpdate();

    await runChargeJobHourly(8);
    expect(chargedOrderIds()).to.deep.equal([order.id]);
  });

  it('charges once after the host blocked the contributor for several months', async () => {
    const hostAdmin = await fakeUser();
    const order = await fakeMonthlyOrder(moment().subtract(5, 'months').startOf('month').toDate());
    const contributor = await Collective.findByPk(order.FromCollectiveId);

    await blockAccount(host, contributor!, 'Reason', hostAdmin);
    await runChargeJobHourly(2);
    expect(processOrderStub.callCount).to.equal(0);

    await unblockAccount(host, contributor!, hostAdmin);
    await runChargeJobHourly(8);
    expect(chargedOrderIds()).to.deep.equal([order.id]);

    await reload(order);
    expect(moment(order.Subscription!.nextChargeDate).isAfter(moment())).to.be.true;
  });

  it('does not resume anything when the freeze did not pause the contributions', async () => {
    const order = await fakeMonthlyOrder(moment().add(10, 'days').toDate());

    await collective.freeze('Frozen', false);
    await collective.unfreeze('Unfrozen', '');
    await runBatchSubscriptionsUpdate();

    await reload(order);
    expect(order.status).to.equal(OrderStatuses.ACTIVE);
    expect(order.data.needsAsyncReactivation).to.not.be.true;
  });

  it('pauses contributions in error while frozen, and charges them again after the unfreeze', async () => {
    const order = await fakeMonthlyOrder(
      moment().subtract(3, 'days').toDate(),
      { status: OrderStatuses.ERROR },
      { chargeRetryCount: 2 },
    );

    await collective.freeze('Frozen', true, 'Paused');
    await runBatchSubscriptionsUpdate();
    await reload(order);
    expect(order.status).to.equal(OrderStatuses.PAUSED);

    await runChargeJobHourly(2);
    expect(processOrderStub.callCount).to.equal(0);

    await collective.unfreeze('Unfrozen', '');
    await runBatchSubscriptionsUpdate();
    await reload(order);
    expect(order.status).to.equal(OrderStatuses.ACTIVE);

    await runChargeJobHourly(2);
    expect(chargedOrderIds()).to.deep.equal([order.id]);
  });

  it('pauses a contribution that is still processing, and does not charge it', async () => {
    const order = await fakeMonthlyOrder(moment().subtract(1, 'day').toDate(), { status: OrderStatuses.PROCESSING });

    await collective.freeze('Frozen', true, 'Paused');
    await reload(order);
    expect(order.status).to.equal(OrderStatuses.PAUSED);
    expect(order.data.needsAsyncPause).to.be.true;

    // The payment settles (see the Stripe webhook tests: the order stays PAUSED), then the job deactivates it
    await runBatchSubscriptionsUpdate();
    await reload(order);
    expect(order.status).to.equal(OrderStatuses.PAUSED);
    expect(order.Subscription!.isActive).to.be.false;

    await runChargeJobHourly(2);
    expect(processOrderStub.callCount).to.equal(0);
  });
});
