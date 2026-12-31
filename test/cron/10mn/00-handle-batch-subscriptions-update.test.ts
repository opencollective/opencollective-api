import { expect } from 'chai';
import { assert, createSandbox, SinonSandbox } from 'sinon';

import { run as runCronJob } from '../../../cron/10mn/00-handle-batch-subscriptions-update';
import { activities } from '../../../server/constants';
import OrderStatuses from '../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../server/constants/paymentMethods';
import * as SentryLib from '../../../server/lib/sentry';
import models, { Collective, Order } from '../../../server/models';
import * as PaypalAPI from '../../../server/paymentProviders/paypal/api';
import {
  fakeCollective,
  fakeConnectedAccount,
  fakeHost,
  fakeOrder,
  fakePaymentMethod,
  fakeTier,
  fakeTransaction,
  fakeUser,
  randStr,
} from '../../test-helpers/fake-data';
import { resetTestDB } from '../../utils';

const fakePayPalSubscriptionOrder = async (collective: Collective, orderData: Order['data'] = {}) => {
  const paypalSubscriptionId = randStr();
  const paymentMethod = await fakePaymentMethod({
    service: PAYMENT_METHOD_SERVICE.PAYPAL,
    type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
    token: paypalSubscriptionId,
  });
  return fakeOrder(
    {
      CollectiveId: collective.id,
      interval: 'month',
      status: OrderStatuses.ACTIVE,
      totalAmount: 1000,
      subscription: { paypalSubscriptionId, isActive: true, isManagedExternally: true },
      PaymentMethodId: paymentMethod.id,
      data: orderData,
    },
    {
      withTier: true,
      withSubscription: true,
      withTransactions: true,
    },
  );
};

const fakeStripeSubscriptionOrder = async (collective: Collective, orderData: Order['data'] = {}) => {
  const paymentMethod = await fakePaymentMethod({
    service: PAYMENT_METHOD_SERVICE.STRIPE,
    type: PAYMENT_METHOD_TYPE.CREDITCARD,
  });
  return fakeOrder(
    {
      CollectiveId: collective.id,
      interval: 'month',
      status: OrderStatuses.ACTIVE,
      totalAmount: 1000,
      subscription: { isActive: true, isManagedExternally: false },
      PaymentMethodId: paymentMethod.id,
      data: orderData,
    },
    {
      withTier: true,
      withSubscription: true,
      withTransactions: true,
    },
  );
};

describe('cron/10mn/00-handle-batch-subscriptions-update', () => {
  let sandbox: SinonSandbox, host: Collective;

  beforeEach(async () => {
    await resetTestDB();
    host = await fakeHost();
    await fakeConnectedAccount({ service: 'paypal', clientId: randStr(), token: randStr(), CollectiveId: host.id });
    sandbox = createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('cancels paypal subscriptions', async () => {
    const unhostedCollective = await fakeCollective({ HostCollectiveId: host.id, slug: 'test-collective' });
    const paypalOrder = await fakePayPalSubscriptionOrder(unhostedCollective, { needsAsyncDeactivation: true });
    // clear collective balance
    await fakeTransaction({ CollectiveId: unhostedCollective.id, amount: -1000 });
    await unhostedCollective.changeHost(null);

    // PayPal API stubs
    const paypalRequestStub = sandbox.stub(PaypalAPI, 'paypalRequest');
    const subscriptionUrl = `billing/subscriptions/${paypalOrder.paymentMethod.token}`;
    paypalRequestStub.resolves();

    await runCronJob();

    // ... should trigger the cancellation
    assert.calledOnce(paypalRequestStub);
    const paypalRequest = paypalRequestStub.getCall(0);
    expect(paypalRequest.args[0]).to.eq(`${subscriptionUrl}/cancel`);
    expect(paypalRequest.args[1].reason).to.eq(
      `Your contribution to the Collective was paused. We'll inform you when it will be ready for re-activation.`,
    );
    expect(paypalRequest.args[2].id).to.eq(host.id);

    await paypalOrder.reload();
    await paypalOrder.Subscription.reload();
    expect(paypalOrder.status).to.eq(OrderStatuses.PAUSED);
    expect(paypalOrder.Subscription.isActive).to.be.false;

    const activity = await models.Activity.findOne({ where: { type: activities.SUBSCRIPTION_PAUSED } });
    expect(activity).to.exist;
    expect(activity.data.reason).to.equal(
      "Your contribution to the Collective was paused. We'll inform you when it will be ready for re-activation.",
    );
    expect(activity.data.reasonCode).to.equal('PAUSED');
  });

  it('cancels subscriptions from canceled orders', async () => {
    const collective = await fakeCollective({ HostCollectiveId: host.id, slug: 'test-collective' });
    const order = await fakeOrder(
      { CollectiveId: collective.id, data: { needsAsyncDeactivation: true } },
      { withSubscription: true, withTransactions: true, withTier: true },
    );

    await order.update({ status: OrderStatuses.CANCELLED });

    await runCronJob();

    await order.reload();
    await order.Subscription.reload();
    expect(order.status).to.eq(OrderStatuses.CANCELLED);
    expect(order.Subscription.isActive).to.be.false;

    const activity = await models.Activity.findOne({ where: { type: activities.SUBSCRIPTION_CANCELED } });
    expect(activity).to.exist;
    expect(activity.data.reason).to.equal('Order cancelled');
    expect(activity.data.reasonCode).to.equal('CANCELLED_ORDER');
  });

  it('cancels subscriptions from deleted tier', async () => {
    const collective = await fakeCollective({ HostCollectiveId: host.id, slug: 'test-collective' });
    const tier = await fakeTier({ CollectiveId: collective.id });
    const order = await fakeOrder(
      {
        CollectiveId: collective.id,
        TierId: tier.id,
        status: OrderStatuses.ACTIVE,
      },
      { withSubscription: true, withTransactions: true, withTier: true },
    );

    // This is what `deleteTier(stopRecurringContributions: true)` does: the order is cancelled straight away,
    // deactivating the subscription (and cancelling it on the payment provider side) is left to this cron job.
    await Order.stopActiveSubscriptionsForTier(tier.id);
    await tier.destroy();

    // The order is cancelled and flagged before the job runs
    await order.reload();
    expect(order.status).to.eq(OrderStatuses.CANCELLED);
    expect(order.data.needsAsyncDeactivation).to.be.true;

    await runCronJob();

    await order.reload();
    await order.Subscription.reload();
    expect(order.status).to.eq(OrderStatuses.CANCELLED);
    expect(order.Subscription.isActive).to.be.false;
    expect(order.data.needsAsyncDeactivation).to.be.false;

    const activity = await models.Activity.findOne({ where: { type: activities.SUBSCRIPTION_CANCELED } });
    expect(activity).to.exist;
    expect(activity.data.reason).to.equal('Order tier deleted');
    expect(activity.data.reasonCode).to.equal('DELETED_TIER');
  });

  it('cancels subscriptions made by an archived account', async () => {
    const collective = await fakeCollective({ HostCollectiveId: host.id, slug: 'test-collective' });
    const archivedAccount = await fakeCollective({ deactivatedAt: new Date() });
    const order = await fakeOrder(
      {
        CollectiveId: collective.id,
        FromCollectiveId: archivedAccount.id,
        status: OrderStatuses.ACTIVE,
      },
      { withSubscription: true, withTransactions: true, withTier: true },
    );

    // This is what `archiveCollective` does for the outgoing contributions of the archived account
    await Order.stopActiveSubscriptionsFromAccounts([archivedAccount.id], OrderStatuses.CANCELLED);

    await order.reload();
    expect(order.status).to.eq(OrderStatuses.CANCELLED);
    expect(order.data.needsAsyncDeactivation).to.be.true;

    await runCronJob();

    await order.reload();
    await order.Subscription.reload();
    expect(order.status).to.eq(OrderStatuses.CANCELLED);
    expect(order.Subscription.isActive).to.be.false;

    const activity = await models.Activity.findOne({ where: { type: activities.SUBSCRIPTION_CANCELED } });
    expect(activity).to.exist;
    expect(activity.data.reason).to.equal(`@${archivedAccount.slug} archived their account`);
    expect(activity.data.reasonCode).to.equal('ARCHIVED_CONTRIBUTOR');
  });

  it('cancels paused orders without asking for a deactivation', async () => {
    const collective = await fakeCollective({ HostCollectiveId: host.id, slug: 'test-collective' });
    const tier = await fakeTier({ CollectiveId: collective.id });
    const order = await fakeOrder(
      {
        CollectiveId: collective.id,
        TierId: tier.id,
        status: OrderStatuses.PAUSED,
        subscription: { isActive: false, deactivatedAt: new Date() },
      },
      { withSubscription: true, withTransactions: true },
    );

    await Order.stopActiveSubscriptionsForTier(tier.id);

    // A paused contribution to a deleted tier must not stay resumable...
    await order.reload();
    expect(order.status).to.eq(OrderStatuses.CANCELLED);
    // ...but there is nothing to deactivate: flagging it would leave a flag the job below can never clear, which
    // permanently blocks `updateOrder` and `OrderPermissions.canResume`.
    expect(order.data.needsAsyncDeactivation).to.not.be.true;

    await runCronJob();

    await order.reload();
    await order.Subscription.reload();
    expect(order.Subscription.isActive).to.be.false;

    const activity = await models.Activity.findOne({ where: { type: activities.SUBSCRIPTION_CANCELED } });
    expect(activity).to.not.exist;
  });

  it('records the cancellation silently when createStatusChangeActivity is false', async () => {
    const collective = await fakeCollective({ HostCollectiveId: host.id, slug: 'test-collective' });
    const order = await fakeOrder(
      {
        CollectiveId: collective.id,
        status: OrderStatuses.CANCELLED,
        // What `scripts/recurring-contributions/backfill-needs-async-deactivation.ts` writes: these contributions
        // were cancelled a long time ago, the contributor must not hear about it now.
        data: { needsAsyncDeactivation: true, createStatusChangeActivity: false },
      },
      { withSubscription: true, withTransactions: true },
    );

    await runCronJob();

    await order.reload();
    await order.Subscription.reload();
    expect(order.status).to.eq(OrderStatuses.CANCELLED);
    expect(order.Subscription.isActive).to.be.false;

    // The activity is still recorded for the timeline, but `data.notify: false` suppresses every dispatch
    const activity = await models.Activity.findOne({ where: { type: activities.SUBSCRIPTION_CANCELED } });
    expect(activity).to.exist;
    expect(activity.data.notify).to.be.false;
    expect(activity.data.reasonCode).to.equal('CANCELLED_ORDER');
  });

  it('cancels paypal subscriptions from changed host', async () => {
    const collective = await fakeCollective({ HostCollectiveId: host.id, slug: 'test-collective' });
    const paypalOrder = await fakePayPalSubscriptionOrder(collective);
    // clear collective balance
    await fakeTransaction({ CollectiveId: collective.id, amount: -1000 });

    const newHostAdmin = await fakeUser();
    const newHost = await fakeHost({ admin: newHostAdmin });
    await collective.changeHost(newHost.id, newHostAdmin);

    // PayPal API stubs
    const paypalRequestStub = sandbox.stub(PaypalAPI, 'paypalRequest');
    const subscriptionUrl = `billing/subscriptions/${paypalOrder.paymentMethod.token}`;
    paypalRequestStub.resolves();

    await runCronJob();

    // ... should trigger the cancellation
    assert.calledOnce(paypalRequestStub);
    const paypalRequest = paypalRequestStub.getCall(0);
    expect(paypalRequest.args[0]).to.eq(`${subscriptionUrl}/cancel`);
    expect(paypalRequest.args[1].reason).to.eq(
      "Your contribution to the Collective was paused. We'll inform you when it will be ready for re-activation.",
    );
    expect(paypalRequest.args[2].id).to.eq(host.id);

    await paypalOrder.reload();
    await paypalOrder.Subscription.reload();
    expect(paypalOrder.status).to.eq(OrderStatuses.PAUSED);
    expect(paypalOrder.Subscription.isActive).to.be.false;

    const activity = await models.Activity.findOne({ where: { type: activities.SUBSCRIPTION_PAUSED } });
    expect(activity).to.exist;
    expect(activity.data.reason).to.equal(
      "Your contribution to the Collective was paused. We'll inform you when it will be ready for re-activation.",
    );
    expect(activity.data.reasonCode).to.equal('PAUSED');
  });

  it('deactivates paypal subscriptions locally when the PayPal host is not connected anymore', async () => {
    const disconnectedHost = await fakeHost();
    const collective = await fakeCollective({ HostCollectiveId: disconnectedHost.id });
    const paypalOrder = await fakePayPalSubscriptionOrder(collective, { needsAsyncDeactivation: true });
    await paypalOrder.update({ status: OrderStatuses.CANCELLED });
    const paypalRequestStub = sandbox.stub(PaypalAPI, 'paypalRequest').resolves();
    const reportMessageStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
    const reportErrorStub = sandbox.stub(SentryLib, 'reportErrorToSentry');

    await runCronJob();

    assert.notCalled(paypalRequestStub);
    assert.notCalled(reportErrorStub);
    assert.calledOnce(reportMessageStub);
    await paypalOrder.reload();
    await paypalOrder.Subscription.reload();
    expect(paypalOrder.status).to.eq(OrderStatuses.CANCELLED);
    expect(paypalOrder.Subscription.isActive).to.be.false;
    expect(paypalOrder.data.needsAsyncDeactivation).to.be.false;
    expect(paypalOrder.data.paypalNotCancelledHostDisconnected).to.be.true;

    // Not retried
    expect(await runCronJob()).to.be.empty;
  });

  describe('paused orders (from freezing collectives)', () => {
    it('pauses subscriptions from paused orders', async () => {
      const paypalRequestStub = sandbox.stub(PaypalAPI, 'paypalRequest').resolves();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const paypalOrder = await fakePayPalSubscriptionOrder(collective);
      const stripeOrder = await fakeStripeSubscriptionOrder(collective);
      await collective.freeze('We are freezing you', true, 'Sorry contributor, we are freezing the collective');
      await paypalOrder.reload();
      expect(paypalOrder.status).to.eq(OrderStatuses.PAUSED);
      expect(paypalOrder.data.needsAsyncPause).to.be.true;

      // Run CRON job
      const result = await runCronJob();
      expect(result).to.deep.eqInAnyOrder([paypalOrder.id, stripeOrder.id]);

      // Make sure PayPal API was called
      assert.calledOnce(paypalRequestStub);
      const paypalRequest = paypalRequestStub.getCall(0);
      expect(paypalRequest.args[0]).to.eq(`billing/subscriptions/${paypalOrder.paymentMethod.token}/suspend`);
      expect(paypalRequest.args[1].reason).to.eq('Sorry contributor, we are freezing the collective');

      // Check orders statuses
      await paypalOrder.reload();
      await paypalOrder.Subscription.reload();
      expect(paypalOrder.status).to.eq(OrderStatuses.PAUSED);
      expect(paypalOrder.Subscription.isActive).to.be.false;
      expect(paypalOrder.data.needsAsyncPause).to.be.undefined;

      await stripeOrder.reload();
      await stripeOrder.Subscription.reload();
      expect(stripeOrder.status).to.eq(OrderStatuses.PAUSED);
      expect(stripeOrder.Subscription.isActive).to.be.false;
      expect(stripeOrder.data.needsAsyncPause).to.be.undefined;
    });

    it('does not touch the order if PayPal call fails)', async () => {
      const paypalRequestStub = sandbox.stub(PaypalAPI, 'paypalRequest').rejects(new Error('Random PayPal failure'));
      const sentryStub = sandbox.stub(SentryLib, 'reportErrorToSentry');
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const activeOrder = await fakePayPalSubscriptionOrder(collective);
      await collective.freeze('We are freezing you', true, 'Sorry contributor, we are freezing the collective');
      await activeOrder.reload();
      expect(activeOrder.status).to.eq(OrderStatuses.PAUSED);
      expect(activeOrder.data.needsAsyncPause).to.be.true;

      // Run CRON job
      const result = await runCronJob();
      expect(result).to.deep.eq([activeOrder.id]);

      // Make sure PayPal API was called
      assert.calledOnce(paypalRequestStub);
      const paypalRequest = paypalRequestStub.getCall(0);
      expect(paypalRequest.args[0]).to.eq(`billing/subscriptions/${activeOrder.paymentMethod.token}/suspend`);

      // Make sure error gets reported
      assert.calledTwice(sentryStub);
      expect(sentryStub.getCall(0).args[0].message).to.eq('Random PayPal failure');
      expect(sentryStub.getCall(1).args[0].message).to.eq('Failed to pause PayPal subscription');

      // Check order status, should remain the same
      await activeOrder.reload();
      await activeOrder.Subscription.reload();
      expect(activeOrder.status).to.eq(OrderStatuses.PAUSED);
      expect(activeOrder.Subscription.isActive).to.be.true;
      expect(activeOrder.data.needsAsyncPause).to.be.true;
    });

    it('resumes contributions that are pending for reactivation', async () => {
      const paypalRequestStub = sandbox.stub(PaypalAPI, 'paypalRequest').resolves();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const paypalOrder = await fakePayPalSubscriptionOrder(collective);
      const stripeOrder = await fakeStripeSubscriptionOrder(collective);

      // Freeze
      await collective.freeze('We are freezing you', true, 'Sorry contributor, we are freezing the collective');
      const freezeResult = await runCronJob();
      expect(freezeResult).to.deep.eqInAnyOrder([paypalOrder.id, stripeOrder.id]);
      await paypalOrder.reload();
      await paypalOrder.Subscription.reload();
      expect(paypalOrder.Subscription.isActive).to.be.false;
      expect(paypalOrder.status).to.eq(OrderStatuses.PAUSED);
      expect(paypalOrder.data.needsAsyncPause).to.be.undefined;

      // Unfreeze
      await collective.unfreeze('Welcome back!', 'We are resuming the collective');
      await paypalOrder.reload();
      await paypalOrder.Subscription.reload();
      expect(paypalOrder.data.needsAsyncReactivation).to.be.true;
      expect(paypalOrder.Subscription.isActive).to.be.false;
      expect(paypalOrder.status).to.eq(OrderStatuses.PAUSED);

      // Run CRON job
      const unfreezeResult = await runCronJob();
      expect(unfreezeResult).to.deep.eqInAnyOrder([paypalOrder.id, stripeOrder.id]);

      // Make sure PayPal API was called
      assert.calledTwice(paypalRequestStub); // Once for pause, once for resume
      const paypalResumeRequest = paypalRequestStub.getCall(1);
      expect(paypalResumeRequest.args[0]).to.eq(`billing/subscriptions/${paypalOrder.paymentMethod.token}/activate`);
      expect(paypalResumeRequest.args[1].reason).to.eq('We are resuming the collective');

      // Check orders statuses
      await paypalOrder.reload();
      await paypalOrder.Subscription.reload();
      expect(paypalOrder.status).to.eq(OrderStatuses.ACTIVE);
      expect(paypalOrder.Subscription.isActive).to.be.true;
      expect(paypalOrder.data.needsAsyncReactivation).to.be.undefined;

      await stripeOrder.reload();
      await stripeOrder.Subscription.reload();
      expect(stripeOrder.status).to.eq(OrderStatuses.ACTIVE);
      expect(stripeOrder.Subscription.isActive).to.be.true;
      expect(stripeOrder.data.needsAsyncReactivation).to.be.undefined;
    });

    it('resumes a contribution billed by PayPal while a charge of its previous card is in review', async () => {
      sandbox.stub(PaypalAPI, 'paypalRequest').resolves();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await fakePayPalSubscriptionOrder(collective);

      await collective.freeze('We are freezing you', true, '');
      await runCronJob();
      await models.Transaction.update({ isInReview: true }, { where: { OrderId: order.id } });
      await collective.unfreeze('Welcome back!', '');
      await runCronJob();

      // PayPal resumed the subscription, the contribution must follow
      await order.reload();
      await order.Subscription.reload();
      expect(order.status).to.eq(OrderStatuses.ACTIVE);
      expect(order.Subscription.isActive).to.be.true;
    });
  });

  it('does nothing if there is no order to cancel', async () => {
    const collective = await fakeCollective();
    const order = await fakePayPalSubscriptionOrder(collective);

    const result = await runCronJob();
    expect(result.length).to.eq(0);

    await order.reload();
    expect(order.status).to.eq(OrderStatuses.ACTIVE);
    expect(order.Subscription.isActive).to.be.true;
  });
});
