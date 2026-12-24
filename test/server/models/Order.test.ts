import { expect } from 'chai';
import { get } from 'lodash';
import moment from 'moment';
import sinon from 'sinon';

import status from '../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../server/constants/paymentMethods';
import PlatformConstants from '../../../server/constants/platform';
import roles from '../../../server/constants/roles';
import models, { Collective, Tier, User } from '../../../server/models';
import { randEmail } from '../../stores';
import {
  fakeActiveHost,
  fakeCollective,
  fakeHost,
  fakeOrder,
  fakePaymentMethod,
  fakeTier,
  randStr,
} from '../../test-helpers/fake-data';
import * as utils from '../../utils';

describe('server/models/Order', () => {
  const sandbox = sinon.createSandbox();
  let user: User, collective: Collective, tier: Tier, order;

  afterEach(() => {
    sandbox.restore();
  });

  before(() => utils.resetTestDB());
  before('create a user', () =>
    models.User.createUserWithCollective({
      email: randEmail(),
      name: 'Xavier',
    }).then(u => (user = u)),
  );
  before('create a collective', () => models.Collective.create({ name: 'Webpack' }).then(c => (collective = c)));
  before('create a tier', () =>
    models.Tier.create({ name: 'backer', amount: 0, CollectiveId: collective.id }).then(t => (tier = t)),
  );
  before('create an order', () =>
    models.Order.create({
      CreatedByUserId: user.id,
      FromCollectiveId: user.CollectiveId,
      CollectiveId: collective.id,
      TierId: tier.id,
      totalAmount: 1000,
      currency: 'USD',
    }).then(o => (order = o)),
  );

  it('populates the foreign keys', done => {
    order.populate().then(order => {
      expect(order.createdByUser.id).to.equal(user.id);
      expect(order.fromCollective.id).to.equal(user.CollectiveId);
      expect(order.collective.id).to.equal(collective.id);
      expect(order.tier.id).to.equal(tier.id);
      expect(order.paymentMethod).to.not.exist;
      done();
    });
  });

  describe('lock', () => {
    it('sets the date of the lock', async () => {
      // Lock the order
      await order.lock(async () => {
        await order.reload();
        expect(order.data.lockedAt).to.exist;
        expect(moment(order.lockedAt).isSameOrAfter(moment().subtract(30, 'second'))).to.be.true;
        expect(order.isLocked()).to.be.true;
      });

      // Unlocks the order
      await order.reload();
      expect(order.data.lockedAt).to.not.exist;
      expect(order.isLocked()).to.be.false;
    });

    it('removes the lock flag from the instance when releasing the lock', async () => {
      await order.lock(async () => {
        await order.reload();
        order.set('data', { ...order.data, memo: 'updated while locked' });
      });

      // Unsaved changes made while locked are kept, without the lock flag
      expect(order.data.lockedAt).to.not.exist;
      expect(order.data.memo).to.eq('updated while locked');
      expect(order.changed('data')).to.be.true;

      // Saving the instance afterwards does not lock the order again
      await order.save();
      await order.reload();
      expect(order.data.lockedAt).to.not.exist;
      expect(order.data.memo).to.eq('updated while locked');
      expect(order.isLocked()).to.be.false;
    });

    it('throws if the order is already locked', async () => {
      await expect(order.lock(() => order.lock())).to.be.rejectedWith(
        'This order is already been processed, please try again later',
      );
    });

    it('retries the lock if it fails', async () => {
      const lockSpy = sandbox.spy(order, 'lock');

      let firstCallResult, secondCallResult;
      let markFirstLockAcquired;
      const firstLockAcquired = new Promise(resolve => {
        markFirstLockAcquired = resolve;
      });
      const firstCall = order.lock(
        () =>
          new Promise<void>(resolve => {
            markFirstLockAcquired();
            setTimeout(() => {
              resolve();
              firstCallResult = 1;
            }, 100);
          }),
      );
      expect(firstCallResult).to.be.undefined;

      // Only start the second call once the first one holds the lock, otherwise the two `SELECT ... FOR UPDATE`
      // race for the row and the first call (which has no retries) can be the one that finds the order locked
      await firstLockAcquired;
      const secondCall = order.lock(
        () => {
          secondCallResult = 2;
        },
        { retries: 1000, retryDelay: 10 },
      );
      expect(secondCallResult).to.be.undefined;

      await firstCall;
      await secondCall;

      expect(firstCallResult).to.equal(1);
      expect(secondCallResult).to.equal(2);

      expect(lockSpy.callCount).to.be.above(2); // Function is a recursive, we make sure it called itself at least once
      expect(lockSpy.firstCall.args[1]).to.not.exist; // We haven't passed any options to the first call
      expect(lockSpy.secondCall.args[1].retries).to.equal(1000);
      expect(lockSpy.secondCall.args[1].retryDelay).to.equal(10);
      expect(lockSpy.thirdCall.args[1].retries).to.equal(999);
      expect(lockSpy.thirdCall.args[1].retryDelay).to.equal(10);
    });

    it('can clear all expired locks using Order.clearExpiredLocks', async () => {
      const expiredOrderLockDate = moment().subtract(1, 'hour').toDate();
      const orderWithExpiredLock = await fakeOrder({ data: { lockedAt: expiredOrderLockDate } });
      const orderWithValidLock = await fakeOrder({ data: { lockedAt: new Date() } });
      const orderWithNoLock = await fakeOrder();

      const [, nbUnlocked] = await models.Order.clearExpiredLocks();
      expect(nbUnlocked).to.equal(1);

      await orderWithNoLock.reload();
      expect(orderWithNoLock.isLocked()).to.be.false;

      await orderWithValidLock.reload();
      expect(orderWithValidLock.isLocked()).to.be.true;

      await orderWithExpiredLock.reload();
      expect(orderWithExpiredLock.isLocked()).to.be.false;
      expect(get(orderWithExpiredLock.data, 'deadlocks')).to.deep.equal([expiredOrderLockDate.toISOString()]);

      // Calling it a second time should happen the second deadlock
      const secondLockDate = moment().subtract(45, 'minutes').toDate();
      await orderWithExpiredLock.update({ data: { ...orderWithExpiredLock.data, lockedAt: secondLockDate } });

      const [, nbUnlocked2] = await models.Order.clearExpiredLocks();
      expect(nbUnlocked2).to.equal(1);
      await orderWithExpiredLock.reload();
      expect(orderWithExpiredLock.isLocked()).to.be.false;
      expect(get(orderWithExpiredLock.data, 'deadlocks')).to.deep.equal([
        expiredOrderLockDate.toISOString(),
        secondLockDate.toISOString(),
      ]);
    });
  });

  describe('getOrCreateMembers', () => {
    let platform: Collective;

    before(async () => {
      platform =
        (await models.Collective.findByPk(PlatformConstants.PlatformCollectiveId)) ||
        (await fakeHost({ id: PlatformConstants.PlatformCollectiveId, name: 'Open Collective' }));
    });

    const getPlatformBackerMember = order =>
      models.Member.findOne({
        where: { CollectiveId: platform.id, MemberCollectiveId: order.FromCollectiveId, role: roles.BACKER },
      });

    it('registers the contributor as a backer of the platform when there is a platform tip', async () => {
      const host = await fakeActiveHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await fakeOrder({ CollectiveId: collective.id, platformTipAmount: 500 });

      const [member, platformTipMember] = await order.getOrCreateMembers();
      expect(member.CollectiveId).to.eq(collective.id);
      expect(platformTipMember.CollectiveId).to.eq(platform.id);
      expect(await getPlatformBackerMember(order)).to.exist;
    });

    it('does not register the contributor as a backer of the platform when the host uses the new platform tips ledger', async () => {
      const host = await fakeActiveHost({ data: { newPlatformTipsLedger: true } });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await fakeOrder({ CollectiveId: collective.id, platformTipAmount: 500 });

      const [member, platformTipMember] = await order.getOrCreateMembers();
      expect(member.CollectiveId).to.eq(collective.id);
      expect(platformTipMember).to.not.exist;
      expect(await getPlatformBackerMember(order)).to.not.exist;
    });
  });

  describe('stopActiveSubscriptions', () => {
    it('pauses all active orders', async () => {
      const collective = await fakeCollective();

      // Payment methods
      const paypalPm = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.PAYPAL,
        type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
      });
      const stripePm = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
      });
      const stripeGiftCardPm = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.GIFTCARD,
        SourcePaymentMethodId: stripePm.id,
      });
      const stripeConnectPm = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        data: { stripeAccount: randStr() },
      });
      const stripeConnectGiftCardPm = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.GIFTCARD,
        SourcePaymentMethodId: stripeConnectPm.id,
      });

      // Orders
      const fakeActiveOrder = async PaymentMethodId => {
        return fakeOrder(
          {
            CollectiveId: collective.id,
            status: status.ACTIVE,
            PaymentMethodId,
          },
          {
            withSubscription: true,
          },
        );
      };

      const activePaypalOrder = await fakeActiveOrder(paypalPm.id);
      const activeStripeOrder = await fakeActiveOrder(stripePm.id);
      const activeStripeGiftCardOrder = await fakeActiveOrder(stripeGiftCardPm.id);
      const activeStripeConnectOrder = await fakeActiveOrder(stripeConnectPm.id);
      const activeStripeConnectGiftCardOrder = await fakeActiveOrder(stripeConnectGiftCardPm.id);
      const inactiveOrder = await fakeOrder({
        CollectiveId: collective.id,
        status: status.PAID,
        PaymentMethodId: paypalPm.id,
      });

      // Trigger the update
      await models.Order.stopActiveSubscriptions(collective.id, status.PAUSED, { messageForContributors: 'Testing' });

      // Check the results
      await activePaypalOrder.reload({ include: [models.Subscription] });
      await activeStripeOrder.reload({ include: [models.Subscription] });
      await activeStripeGiftCardOrder.reload({ include: [models.Subscription] });
      await activeStripeConnectOrder.reload({ include: [models.Subscription] });
      await activeStripeConnectGiftCardOrder.reload({ include: [models.Subscription] });
      await inactiveOrder.reload({ include: [models.Subscription] });

      expect(activePaypalOrder.status).to.equal('PAUSED');
      expect(activeStripeOrder.status).to.equal('PAUSED');
      expect(activeStripeGiftCardOrder.status).to.equal('PAUSED');
      expect(activeStripeConnectOrder.status).to.equal('PAUSED');
      expect(activeStripeConnectGiftCardOrder.status).to.equal('PAUSED');
      expect(inactiveOrder.status).to.equal('PAID');

      expect(activePaypalOrder.data.messageForContributors).to.equal('Testing');
      expect(activeStripeOrder.data?.messageForContributors).to.equal('Testing');
      expect(activeStripeGiftCardOrder.data?.messageForContributors).to.equal('Testing');
      expect(activeStripeConnectOrder.data.messageForContributors).to.equal('Testing');
      expect(activeStripeConnectGiftCardOrder.data.messageForContributors).to.equal('Testing');
      expect(inactiveOrder.data?.messageForContributors).to.not.exist;

      expect(activePaypalOrder.data.needsAsyncDeactivation).to.be.true;
      expect(activeStripeOrder.data.needsAsyncDeactivation).to.be.true;
      expect(activeStripeGiftCardOrder.data.needsAsyncDeactivation).to.be.true;
      expect(activeStripeConnectOrder.data.needsAsyncDeactivation).to.be.true;
      expect(activeStripeConnectGiftCardOrder.data.needsAsyncDeactivation).to.be.true;
      expect(inactiveOrder.data?.needsAsyncDeactivation).to.not.exist;
    });

    it('stops only the orders of the given tier', async () => {
      const host = await fakeHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const tier = await fakeTier({ CollectiveId: collective.id });
      const otherTier = await fakeTier({ CollectiveId: collective.id });
      const fakeRecurringOrder = (orderData = {}) =>
        fakeOrder({ CollectiveId: collective.id, status: status.ACTIVE, ...orderData }, { withSubscription: true });

      const tierOrder = await fakeRecurringOrder({ TierId: tier.id });
      const pausedTierOrder = await fakeOrder(
        {
          CollectiveId: collective.id,
          TierId: tier.id,
          status: status.PAUSED,
          subscription: { isActive: false, deactivatedAt: new Date() },
        },
        { withSubscription: true },
      );
      const otherTierOrder = await fakeRecurringOrder({ TierId: otherTier.id });
      const flexibleOrder = await fakeRecurringOrder({ TierId: null });

      await models.Order.stopActiveSubscriptionsForTier(tier.id);

      await tierOrder.reload();
      await pausedTierOrder.reload();
      await otherTierOrder.reload();
      await flexibleOrder.reload();

      expect(tierOrder.status).to.equal('CANCELLED');
      expect(tierOrder.data.needsAsyncDeactivation).to.be.true;

      // A paused contribution to a deleted tier must not stay resumable, but its subscription is already inactive
      // so there is nothing to deactivate: flagging it would leave a flag the async job can never clear.
      expect(pausedTierOrder.status).to.equal('CANCELLED');
      expect(pausedTierOrder.data?.needsAsyncDeactivation).to.not.be.true;

      // The other tier and the flexible contribution are not part of the deletion
      expect(otherTierOrder.status).to.equal('ACTIVE');
      expect(flexibleOrder.status).to.equal('ACTIVE');
    });

    it('stops the orders of the given tier even when the collective is not approved', async () => {
      const host = await fakeHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id, approvedAt: null });
      const tier = await fakeTier({ CollectiveId: collective.id });
      const tierOrder = await fakeOrder(
        { CollectiveId: collective.id, TierId: tier.id, status: status.ACTIVE },
        { withSubscription: true },
      );
      const flexibleOrder = await fakeOrder(
        { CollectiveId: collective.id, TierId: null, status: status.ACTIVE },
        { withSubscription: true },
      );

      // Without a tier, the approval guard still applies
      await models.Order.stopActiveSubscriptions(collective.id, status.PAUSED);
      await tierOrder.reload();
      expect(tierOrder.status).to.equal('ACTIVE');

      await models.Order.stopActiveSubscriptionsForTier(tier.id);
      await tierOrder.reload();
      await flexibleOrder.reload();
      expect(tierOrder.status).to.equal('CANCELLED');
      expect(tierOrder.data.needsAsyncDeactivation).to.be.true;
      expect(flexibleOrder.status).to.equal('ACTIVE');
    });

    it('stops the contributions made by the given accounts', async () => {
      const host = await fakeHost();
      const recipient = await fakeCollective({ HostCollectiveId: host.id });
      const archivedAccount = await fakeCollective();
      const otherAccount = await fakeCollective();
      const order = await fakeOrder(
        { CollectiveId: recipient.id, FromCollectiveId: archivedAccount.id, status: status.ACTIVE },
        { withSubscription: true },
      );
      const otherOrder = await fakeOrder(
        { CollectiveId: recipient.id, FromCollectiveId: otherAccount.id, status: status.ACTIVE },
        { withSubscription: true },
      );

      await models.Order.stopActiveSubscriptionsFromAccounts(archivedAccount.id, status.CANCELLED);

      await order.reload();
      await otherOrder.reload();

      expect(order.status).to.equal('CANCELLED');
      expect(order.data.needsAsyncDeactivation).to.be.true;
      expect(otherOrder.status).to.equal('ACTIVE');
    });

    it('keeps paused orders resumable when stopping the contributions to an account', async () => {
      const host = await fakeHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const pausedOrder = await fakeOrder(
        {
          CollectiveId: collective.id,
          status: status.PAUSED,
          data: { pausedBy: 'USER' },
          subscription: { isActive: false, deactivatedAt: new Date() },
        },
        { withSubscription: true },
      );

      // e.g. un-hosting without pausing the contributions
      await models.Order.stopActiveSubscriptions(collective.id, status.CANCELLED, { includeChildren: false });

      await pausedOrder.reload();
      expect(pausedOrder.status).to.equal('PAUSED');
      expect(pausedOrder.data.pausedBy).to.equal('USER');
    });

    it('stops the recurring contributions that are in review, whose subscription is already inactive', async () => {
      const host = await fakeHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const contributor = await fakeCollective();
      const tier = await fakeTier({ CollectiveId: collective.id });
      const fakeOrderInReview = () =>
        fakeOrder(
          {
            CollectiveId: collective.id,
            FromCollectiveId: contributor.id,
            TierId: tier.id,
            status: status.IN_REVIEW,
            subscription: { isActive: false, deactivatedAt: new Date() },
          },
          { withSubscription: true },
        );
      const oneTimeOrder = await fakeOrder({ CollectiveId: collective.id, status: status.IN_REVIEW });

      const pausedOrder = await fakeOrderInReview();
      await models.Order.stopActiveSubscriptions(collective.id, status.PAUSED);
      await pausedOrder.reload();
      expect(pausedOrder.status).to.equal('PAUSED');
      // Nothing to deactivate: the async job could never clear the flag
      expect(pausedOrder.data.needsAsyncDeactivation).to.be.false;

      const orderOfTier = await fakeOrderInReview();
      await models.Order.stopActiveSubscriptionsForTier(tier.id);
      await orderOfTier.reload();
      expect(orderOfTier.status).to.equal('CANCELLED');

      const orderOfContributor = await fakeOrderInReview();
      await models.Order.stopActiveSubscriptionsFromAccounts(contributor.id, status.CANCELLED);
      await orderOfContributor.reload();
      expect(orderOfContributor.status).to.equal('CANCELLED');

      // One-time contributions have nothing to stop
      await oneTimeOrder.reload();
      expect(oneTimeOrder.status).to.equal('IN_REVIEW');
    });

    it('never pauses an order that is already cancelled', async () => {
      const host = await fakeHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const tier = await fakeTier({ CollectiveId: collective.id });
      const order = await fakeOrder(
        { CollectiveId: collective.id, TierId: tier.id, status: status.ACTIVE },
        { withSubscription: true },
      );

      await models.Order.stopActiveSubscriptionsForTier(tier.id);
      // e.g. freezing the collective before the 10-minute job deactivated the subscription
      await models.Order.stopActiveSubscriptions(collective.id, status.PAUSED, { paymentProviderAction: 'PAUSE' });

      await order.reload();
      expect(order.status).to.equal('CANCELLED');
      expect(order.data.needsAsyncDeactivation).to.be.true;
      expect(order.data.needsAsyncPause).to.be.false;
    });

    it('does not touch terminal orders', async () => {
      const collective = await fakeCollective();
      const paidOrder = await fakeOrder(
        { CollectiveId: collective.id, status: status.PAID },
        { withSubscription: true },
      );

      await models.Order.stopActiveSubscriptions(collective.id, status.PAUSED);

      await paidOrder.reload();
      expect(paidOrder.status).to.equal('PAID');
      expect(paidOrder.data?.needsAsyncDeactivation).to.not.exist;
    });
  });
});
