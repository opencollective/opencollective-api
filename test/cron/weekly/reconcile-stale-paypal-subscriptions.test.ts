/* eslint-disable camelcase */

import { expect } from 'chai';
import moment from 'moment';
import { createSandbox, SinonSandbox, SinonSpy, SinonStub } from 'sinon';

import { run } from '../../../cron/weekly/reconcile-stale-paypal-subscriptions';
import ActivityTypes from '../../../server/constants/activities';
import OrderStatuses from '../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../server/constants/paymentMethods';
import { TransactionKind } from '../../../server/constants/transaction-kind';
import emailLib from '../../../server/lib/email';
import * as SentryLib from '../../../server/lib/sentry';
import models from '../../../server/models';
import * as PaypalAPI from '../../../server/paymentProviders/paypal/api';
import {
  fakeCollective,
  fakeConnectedAccount,
  fakeHost,
  fakeOrder,
  fakePaymentMethod,
  fakeTransaction,
  randStr,
} from '../../test-helpers/fake-data';
import { resetTestDB } from '../../utils';

describe('cron/weekly/reconcile-stale-paypal-subscriptions', () => {
  let sandbox: SinonSandbox;
  let paypalRequestStub: SinonStub;
  let sendEmailSpy: SinonSpy;

  before(async () => {
    await resetTestDB();
  });

  beforeEach(() => {
    sandbox = createSandbox();
    paypalRequestStub = sandbox.stub(PaypalAPI, 'paypalRequest');
    sendEmailSpy = sandbox.spy(emailLib, 'sendMessage');
  });

  afterEach(() => {
    sandbox.restore();
  });

  /** Creates an active contribution managed by PayPal, with a `nextChargeDate` that's overdue by default */
  const createStaleContribution = async ({
    nextChargeDate = moment().subtract(1, 'month').toDate(),
    orderStatus = OrderStatuses.ACTIVE,
    subscriptionParams = {},
  }: { nextChargeDate?: Date; orderStatus?: OrderStatuses; subscriptionParams?: Record<string, unknown> } = {}) => {
    const host = await fakeHost();
    await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'test-paypal-token' });
    const collective = await fakeCollective({ HostCollectiveId: host.id });
    const paymentMethod = await fakePaymentMethod({
      service: PAYMENT_METHOD_SERVICE.PAYPAL,
      type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
      token: randStr(),
    });
    const order = await fakeOrder(
      {
        CollectiveId: collective.id,
        PaymentMethodId: paymentMethod.id,
        status: orderStatus,
        subscription: {
          isManagedExternally: true,
          isActive: true,
          nextChargeDate,
          ...subscriptionParams,
        },
      },
      { withSubscription: true },
    );

    return { host, collective, order, paymentMethod };
  };

  /** Waits for pending activity dispatches (from the fixtures) and only counts the ones from the cron */
  const runAndIsolateEmails = async (...args: Parameters<typeof run>) => {
    await models.Activity.waitAllDispatch();
    sendEmailSpy.resetHistory();
    await run(...args);
    await models.Activity.waitAllDispatch();
    return sendEmailSpy.callCount;
  };

  it('marks the contribution as cancelled and records a silent activity when PayPal cancelled it recently', async () => {
    const { host, order } = await createStaleContribution();
    const statusUpdateTime = moment().subtract(2, 'days');
    paypalRequestStub.resolves({
      id: order.Subscription.paypalSubscriptionId,
      status: 'CANCELLED',
      status_update_time: statusUpdateTime.toISOString(),
    });

    const sentEmails = await runAndIsolateEmails({ limitedToOrderIds: [order.id] });
    expect(sentEmails).to.eq(0);

    await order.reload();
    expect(order.status).to.eq('CANCELLED');
    expect(order.data.previousStatus).to.eq('ACTIVE');
    expect(order.data.cancelledFromPayPalReconciliation).to.be.true;

    const subscription = await models.Subscription.findByPk(order.Subscription.id);
    expect(subscription.isActive).to.be.false;
    expect(subscription.nextChargeDate).to.be.null;
    expect(subscription.deactivatedAt.getTime()).to.be.closeTo(statusUpdateTime.valueOf(), 10000);
    expect(subscription.data.deactivatedFromPayPalReconciliation).to.be.true;

    const activity = await models.Activity.findOne({
      where: { type: ActivityTypes.SUBSCRIPTION_CANCELED, OrderId: order.id },
    });
    expect(activity).to.exist;
    expect(activity.data.notify).to.be.false;
    expect(activity.HostCollectiveId).to.eq(host.id);
    expect(activity.data.previousStatus).to.eq('ACTIVE');
  });

  it('marks the contribution as cancelled without any activity when the cancellation is old', async () => {
    const { order } = await createStaleContribution();
    paypalRequestStub.resolves({
      id: order.Subscription.paypalSubscriptionId,
      status: 'CANCELLED',
      status_update_time: moment().subtract(2, 'months').toISOString(),
    });

    const sentEmails = await runAndIsolateEmails({ limitedToOrderIds: [order.id] });
    expect(sentEmails).to.eq(0);

    await order.reload();
    expect(order.status).to.eq('CANCELLED');
    expect(order.data.cancelledFromPayPalReconciliation).to.be.true;

    const subscription = await models.Subscription.findByPk(order.Subscription.id);
    expect(subscription.isActive).to.be.false;
    expect(subscription.nextChargeDate).to.be.null;

    expect(await models.Activity.count({ where: { OrderId: order.id } })).to.eq(0);
  });

  it('treats an EXPIRED subscription as cancelled', async () => {
    const { order } = await createStaleContribution();
    paypalRequestStub.resolves({
      id: order.Subscription.paypalSubscriptionId,
      status: 'EXPIRED',
      status_update_time: moment().subtract(1, 'day').toISOString(),
    });

    const sentEmails = await runAndIsolateEmails({ limitedToOrderIds: [order.id] });
    expect(sentEmails).to.eq(0);

    await order.reload();
    expect(order.status).to.eq('CANCELLED');

    const subscription = await models.Subscription.findByPk(order.Subscription.id);
    expect(subscription.isActive).to.be.false;
    expect(subscription.nextChargeDate).to.be.null;
  });

  it('leaves the contribution untouched when the subscription is still active on PayPal', async () => {
    const nextChargeDate = moment().subtract(1, 'month').toDate();
    const { order } = await createStaleContribution({ nextChargeDate });
    paypalRequestStub.resolves({
      id: order.Subscription.paypalSubscriptionId,
      status: 'ACTIVE',
      status_update_time: moment().subtract(1, 'month').toISOString(),
      billing_info: { next_billing_time: moment().add(1, 'month').toISOString(), failed_payments_count: 0 },
    });

    const sentEmails = await runAndIsolateEmails({ limitedToOrderIds: [order.id] });
    expect(sentEmails).to.eq(0);

    await order.reload();
    expect(order.status).to.eq('ACTIVE');
    expect(order.data.cancelledFromPayPalReconciliation).to.not.exist;

    const subscription = await models.Subscription.findByPk(order.Subscription.id);
    expect(subscription.isActive).to.be.true;
    expect(subscription.nextChargeDate.getTime()).to.eq(nextChargeDate.getTime());
    expect(await models.Activity.count({ where: { OrderId: order.id } })).to.eq(0);
  });

  it('leaves the contribution untouched when the subscription is suspended on PayPal', async () => {
    const { order } = await createStaleContribution();
    paypalRequestStub.resolves({
      id: order.Subscription.paypalSubscriptionId,
      status: 'SUSPENDED',
      status_update_time: moment().subtract(1, 'month').toISOString(),
    });

    const sentEmails = await runAndIsolateEmails({ limitedToOrderIds: [order.id] });
    expect(sentEmails).to.eq(0);

    await order.reload();
    expect(order.status).to.eq('ACTIVE');

    const subscription = await models.Subscription.findByPk(order.Subscription.id);
    expect(subscription.isActive).to.be.true;
    expect(await models.Activity.count({ where: { OrderId: order.id } })).to.eq(0);
  });

  it('leaves the contribution untouched and only warns when the subscription does not exist on PayPal', async () => {
    const { order } = await createStaleContribution();
    const notFoundError = new Error('PayPal request failed (404): The specified resource does not exist.');
    notFoundError['metadata'] = { status: 404 };
    paypalRequestStub.rejects(notFoundError);
    const reportErrorToSentry = sandbox.stub(SentryLib, 'reportErrorToSentry');
    const reportMessageToSentry = sandbox.stub(SentryLib, 'reportMessageToSentry');

    await runAndIsolateEmails({ limitedToOrderIds: [order.id] });

    expect(paypalRequestStub.firstCall.args[4]).to.deep.eq({ shouldReportErrors: false });
    expect(reportErrorToSentry.called).to.be.false;
    expect(reportMessageToSentry.calledOnce).to.be.true;
    expect(reportMessageToSentry.firstCall.args[1]).to.include({ severity: 'warning' });

    await order.reload();
    expect(order.status).to.eq('ACTIVE');
    const subscription = await models.Subscription.findByPk(order.Subscription.id);
    expect(subscription.isActive).to.be.true;
  });

  it('reports other PayPal errors', async () => {
    const { order } = await createStaleContribution();
    const serverError = new Error('PayPal request failed (500)');
    serverError['metadata'] = { status: 500 };
    paypalRequestStub.rejects(serverError);
    const reportErrorToSentry = sandbox.stub(SentryLib, 'reportErrorToSentry');

    await runAndIsolateEmails({ limitedToOrderIds: [order.id] });

    expect(reportErrorToSentry.calledOnce).to.be.true;
    expect(reportErrorToSentry.firstCall.args[0]).to.eq(serverError);
  });

  it('skips contributions whose payment method points to another PayPal subscription', async () => {
    const { order, paymentMethod } = await createStaleContribution();
    await paymentMethod.update({ token: randStr() }); // The subscription was replaced (edited contribution)

    const sentEmails = await runAndIsolateEmails({ limitedToOrderIds: [order.id] });
    expect(sentEmails).to.eq(0);
    expect(paypalRequestStub.called).to.be.false;

    await order.reload();
    expect(order.status).to.eq('ACTIVE');
    expect(await models.Activity.count({ where: { OrderId: order.id } })).to.eq(0);
  });

  it('does not write anything in dry-run mode', async () => {
    const nextChargeDate = moment().subtract(1, 'month').toDate();
    const { order } = await createStaleContribution({ nextChargeDate });
    paypalRequestStub.resolves({
      id: order.Subscription.paypalSubscriptionId,
      status: 'CANCELLED',
      status_update_time: moment().subtract(1, 'day').toISOString(),
    });

    const sentEmails = await runAndIsolateEmails({ limitedToOrderIds: [order.id], dryRun: true });
    expect(sentEmails).to.eq(0);
    expect(paypalRequestStub.called).to.be.true; // The status is still checked

    await order.reload();
    expect(order.status).to.eq('ACTIVE');
    expect(order.data.cancelledFromPayPalReconciliation).to.not.exist;

    const subscription = await models.Subscription.findByPk(order.Subscription.id);
    expect(subscription.isActive).to.be.true;
    expect(subscription.nextChargeDate.getTime()).to.eq(nextChargeDate.getTime());
    expect(await models.Activity.count({ where: { OrderId: order.id } })).to.eq(0);
  });

  it('does not query PayPal for contributions that are not stale', async () => {
    const { order } = await createStaleContribution({ nextChargeDate: moment().add(1, 'month').toDate() });

    const sentEmails = await runAndIsolateEmails({ limitedToOrderIds: [order.id] });
    expect(sentEmails).to.eq(0);
    expect(paypalRequestStub.called).to.be.false;

    await order.reload();
    expect(order.status).to.eq('ACTIVE');
  });

  it('queries the PayPal account of the host that charges the subscription, not the current host', async () => {
    const { host: chargingHost, collective, order } = await createStaleContribution();
    await fakeTransaction({
      OrderId: order.id,
      CollectiveId: collective.id,
      HostCollectiveId: chargingHost.id,
      kind: TransactionKind.CONTRIBUTION,
      type: 'CREDIT',
      amount: 1000,
    });

    // Collective moved to a new host since the last charge
    const newHost = await fakeHost();
    await fakeConnectedAccount({ CollectiveId: newHost.id, service: 'paypal', token: 'other-paypal-token' });
    await collective.update({ HostCollectiveId: newHost.id });
    paypalRequestStub.resolves({ id: order.Subscription.paypalSubscriptionId, status: 'ACTIVE' });

    await runAndIsolateEmails({ limitedToOrderIds: [order.id] });

    expect(paypalRequestStub.calledOnce).to.be.true;
    expect(paypalRequestStub.firstCall.args[2].id).to.eq(chargingHost.id);
  });

  it('skips contributions whose PayPal host is not connected anymore', async () => {
    const { host, order } = await createStaleContribution();
    await models.ConnectedAccount.destroy({ where: { CollectiveId: host.id } });

    await runAndIsolateEmails({ limitedToOrderIds: [order.id] });

    expect(paypalRequestStub.called).to.be.false;
    await order.reload();
    expect(order.status).to.eq('ACTIVE');
  });

  it('does not run when CRON_DISABLE_RECONCILE_STATE_PAYPAL_SUBSCRIPTIONS is set', async () => {
    const { order } = await createStaleContribution();
    paypalRequestStub.resolves({
      id: order.Subscription.paypalSubscriptionId,
      status: 'CANCELLED',
      status_update_time: moment().subtract(1, 'day').toISOString(),
    });

    process.env.CRON_DISABLE_RECONCILE_STATE_PAYPAL_SUBSCRIPTIONS = 'true';
    try {
      const sentEmails = await runAndIsolateEmails({ limitedToOrderIds: [order.id] });
      expect(sentEmails).to.eq(0);
    } finally {
      delete process.env.CRON_DISABLE_RECONCILE_STATE_PAYPAL_SUBSCRIPTIONS;
    }

    expect(paypalRequestStub.called).to.be.false;

    await order.reload();
    expect(order.status).to.eq('ACTIVE');
    expect(await models.Activity.count({ where: { OrderId: order.id } })).to.eq(0);
  });
});
