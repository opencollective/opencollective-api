import { expect } from 'chai';
import moment from 'moment';
import { createSandbox, SinonSandbox } from 'sinon';

import { run as runBatchSubscriptionsUpdate } from '../../../cron/10mn/00-handle-batch-subscriptions-update';
import { run as runChargeRecurringContributions } from '../../../cron/hourly/00-charge-recurring-contributions';
import OrderStatuses from '../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../server/constants/paymentMethods';
import * as PaymentsLib from '../../../server/lib/payments';
import { fakeCollective, fakeHost, fakeOrder, fakePaymentMethod, fakeTransaction } from '../../test-helpers/fake-data';
import { resetTestDB } from '../../utils';

const CHARGE_CRON_OPTIONS = { dryRun: false, limit: 500, concurrency: 1, simulate: false, orderIds: undefined };

describe('cron/hourly/00-charge-recurring-contributions (after unfreeze)', () => {
  let sandbox: SinonSandbox;

  beforeEach(async () => {
    await resetTestDB();
    sandbox = createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('does not charge once per missed month after a collective is unfrozen', async () => {
    const host = await fakeHost();
    const collective = await fakeCollective({ HostCollectiveId: host.id });
    const paymentMethod = await fakePaymentMethod({
      service: PAYMENT_METHOD_SERVICE.STRIPE,
      type: PAYMENT_METHOD_TYPE.CREDITCARD,
    });

    // A monthly contribution whose last 5 due dates went by while the collective was frozen
    const missedDueDate = moment().subtract(5, 'months').startOf('month').toDate();
    const order = await fakeOrder(
      {
        CollectiveId: collective.id,
        PaymentMethodId: paymentMethod.id,
        status: OrderStatuses.ACTIVE,
        interval: 'month',
        subscription: {
          interval: 'month',
          isActive: true,
          isManagedExternally: false,
          activatedAt: moment().subtract(1, 'year').toDate(),
          nextChargeDate: missedDueDate,
          nextPeriodStart: missedDueDate,
        },
      },
      { withSubscription: true },
    );

    const processOrderStub = sandbox
      .stub(PaymentsLib, 'processOrder')
      .callsFake(() => fakeTransaction({ OrderId: order.id, CollectiveId: collective.id }));

    await collective.freeze('Frozen', true);
    await runBatchSubscriptionsUpdate();
    await order.reload();
    await order.Subscription.reload();
    expect(order.status).to.equal(OrderStatuses.PAUSED);
    expect(order.Subscription.isActive).to.be.false;

    // Nothing is charged while frozen
    await runChargeRecurringContributions({ ...CHARGE_CRON_OPTIONS });
    expect(processOrderStub.callCount).to.equal(0);

    await collective.unfreeze('Unfrozen', '');
    await runBatchSubscriptionsUpdate();
    await order.reload();
    await order.Subscription.reload();
    expect(order.status).to.equal(OrderStatuses.ACTIVE);
    expect(order.Subscription.isActive).to.be.true;

    // Eight consecutive hourly runs: the contributor should be charged at most once
    for (let i = 0; i < 8; i++) {
      await runChargeRecurringContributions({ ...CHARGE_CRON_OPTIONS });
    }

    expect(processOrderStub.callCount).to.be.at.most(1);
  });
});
