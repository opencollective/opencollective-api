/* eslint-disable camelcase */
import * as Sentry from '@sentry/node';
import { expect } from 'chai';
import config from 'config';
import moment from 'moment';
import { createSandbox, SinonSandbox, SinonSpy, SinonStub, useFakeTimers } from 'sinon';

import activities from '../../../server/constants/activities';
import { SupportedCurrency } from '../../../server/constants/currencies';
import status from '../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../server/constants/paymentMethods';
import emailLib from '../../../server/lib/email';
import * as paymentsLib from '../../../server/lib/payments';
import {
  findCancelledOrdersWithActiveSubscriptions,
  getChargeRetryCount,
  getNextChargeAndPeriodStartDates,
  groupProcessedOrders,
  handleRetryStatus,
  MAX_RETRIES,
  ordersWithPendingCharges,
  processOrderWithSubscription,
} from '../../../server/lib/recurring-contributions';
import type { Order, Subscription, Tier, User } from '../../../server/models';
import models, { Collective, sequelize } from '../../../server/models';
import collective from '../../../server/paymentProviders/opencollective/collective';
import { randEmail } from '../../stores';
import { fakeCollective, fakeOrder, fakePaymentMethod, fakeTransaction } from '../../test-helpers/fake-data';
import { waitForBackgroundQueries } from '../../test-helpers/wait-for-background-queries';
import * as utils from '../../utils';

type OrderFixture = Partial<Omit<Order, 'Subscription'>> & {
  Subscription?: {
    interval?: string;
    chargeRetryCount?: number;
    nextPeriodStart?: Date;
    nextChargeDate?: Date;
    createdAt?: Date;
  };
};

/** These tests only exercise a subset of the order/subscription fields. */
const mockOrder = (order: OrderFixture): Order => order as Order;

async function createOrderWithSubscription(interval: Subscription['interval'], date: string) {
  const payment = { amount: 1000, currency: 'USD' as SupportedCurrency, interval };
  const user = await models.User.createUserWithCollective({ email: randEmail(), name: 'Test McTesterson' });
  const fromCollective = user.collective;
  const collective = await models.Collective.create({ name: 'Parcel' });
  const tier = await models.Tier.create({ name: 'backer', amount: 0, CollectiveId: collective.id });
  const subscription = await models.Subscription.create({
    ...payment,
    isActive: true,
    activatedAt: new Date('2018-01-27 0:0'),
    nextChargeDate: new Date(`${date} 0:0`),
    nextPeriodStart: new Date(`${date} 0:0`),
    chargeNumber: 0,
  });
  const order = await models.Order.create({
    CreatedByUserId: user.id,
    FromCollectiveId: user.CollectiveId,
    CollectiveId: collective.id,
    TierId: tier.id,
    SubscriptionId: subscription.id,
    totalAmount: payment.amount,
    currency: payment.currency,
    interval: payment.interval,
  });
  order.Subscription = subscription;
  order.fromCollective = fromCollective;
  order.collective = collective;
  order.createdByUser = user;
  return { order, subscription, user, collective };
}

describe('server/lib/recurring-contributions', () => {
  describe('#getNextChargeAndPeriodStartDates', () => {
    it("should use the next month's first day for monthly recurring contributions", () => {
      // Given the following order with subscription
      const order = {
        Subscription: {
          interval: 'month',
          nextPeriodStart: new Date('2018-01-01'),
          nextChargeDate: new Date('2018-01-01'),
        },
      };

      // When dates are updated with success
      const updatedDates = getNextChargeAndPeriodStartDates('new', mockOrder(order));

      // Then both dates should be advanced to the first day of the
      // next month
      expect(updatedDates.nextPeriodStart.getTime()).to.equal(new Date('2018-02-01 0:0').getTime());
      expect(updatedDates.nextChargeDate.getTime()).to.equal(new Date('2018-02-01 0:0').getTime());
    });

    it('should use the next 2 months first day for monthly recurring contributions on or after 15th', () => {
      // Given the following order with subscription
      const order = {
        Subscription: {
          interval: 'month',
          nextPeriodStart: new Date('2018-01-30'),
          nextChargeDate: new Date('2018-01-30'),
        },
      };

      // When dates are updated with success
      const updatedDates = getNextChargeAndPeriodStartDates('new', mockOrder(order));

      // The subscription was made after the 15th the next charge should be in 2 months time, first day.
      expect(updatedDates.nextPeriodStart.getTime()).to.equal(new Date('2018-03-01 0:0').getTime());
      expect(updatedDates.nextChargeDate.getTime()).to.equal(new Date('2018-03-01 0:0').getTime());
    });

    it('should use first day of the same month next year for yearly subscriptions', () => {
      // Given the following order & subscription
      const order = {
        Subscription: {
          interval: 'year',
          nextPeriodStart: new Date('2018-01-30'),
          nextChargeDate: new Date('2018-01-30'),
        },
      };

      // When dates are updated with success
      const updatedDates = getNextChargeAndPeriodStartDates('new', mockOrder(order));

      // Then both dates should be advanced
      expect(updatedDates.nextPeriodStart.getTime()).to.equal(new Date('2019-01-01 0:0').getTime());
      expect(updatedDates.nextChargeDate.getTime()).to.equal(new Date('2019-01-01 0:0').getTime());
    });

    it('should bump the nextChargeDate by two days from today on failure', () => {
      // Given the following order & subscription
      const order = {
        Subscription: {
          interval: 'year',
          nextPeriodStart: new Date('2018-01-20 0:0'),
          nextChargeDate: new Date('2018-01-20 0:0'),
        },
      };

      // And given that we freeze time
      const clock = useFakeTimers({ now: new Date('2018-01-28 0:0').getTime(), toFake: ['Date'] });

      // When dates are updated with failure
      const updatedDates = getNextChargeAndPeriodStartDates('failure', mockOrder(order));

      try {
        // Then just the nextCharge date should be updated. The date
        // that saves the last period's start should keep the same value
        expect(updatedDates.nextPeriodStart).to.equal(undefined);
        expect(updatedDates.nextChargeDate.getTime()).to.equal(new Date('2018-01-30 0:0').getTime());
      } finally {
        clock.restore();
      }
    });

    it('should bump nextChargeDate according to nextPeriodStart after success', () => {
      // Given the following order & subscription
      const order = {
        Subscription: {
          interval: 'month',
          nextPeriodStart: new Date('2018-01-20 0:0'),
          nextChargeDate: new Date('2018-01-22 0:0'),
        },
      };

      // And given that we freeze time
      const clock = useFakeTimers({ now: new Date('2018-01-28 0:0').getTime(), toFake: ['Date'] });

      // When dates are updated with success
      const updatedDates = getNextChargeAndPeriodStartDates('success', mockOrder(order));

      try {
        // Then both dates should be updated based on nextPeriodStart
        // rather than nextChargeDate
        expect(updatedDates.nextPeriodStart.getTime()).to.equal(new Date('2018-02-20 0:0').getTime());
        expect(updatedDates.nextChargeDate.getTime()).to.equal(new Date('2018-02-20 0:0').getTime());
      } finally {
        clock.restore();
      }
    });

    it('should skip the periods that went by without a charge after success', () => {
      const clock = useFakeTimers({ now: new Date('2018-06-10 0:0').getTime(), toFake: ['Date'] });
      const getNextDates = (interval: Subscription['interval'], date: string) =>
        getNextChargeAndPeriodStartDates(
          'success',
          mockOrder({ Subscription: { interval, nextPeriodStart: new Date(date), nextChargeDate: new Date(date) } }),
        );

      try {
        const monthlyDates = getNextDates('month', '2018-01-20 0:0');
        expect(monthlyDates.nextPeriodStart).to.deep.equal(new Date('2018-06-20 0:0'));
        expect(monthlyDates.nextChargeDate).to.deep.equal(new Date('2018-06-20 0:0'));

        const yearlyDates = getNextDates('year', '2015-01-20 0:0');
        expect(yearlyDates.nextPeriodStart).to.deep.equal(new Date('2019-01-20 0:0'));
        expect(yearlyDates.nextChargeDate).to.deep.equal(new Date('2019-01-20 0:0'));
      } finally {
        clock.restore();
      }
    });

    it('should use the createdAt field when `nextChargeDate` is null', () => {
      // Given the following order & subscription
      const order = {
        Subscription: {
          interval: 'month',
          nextPeriodStart: null,
          nextChargeDate: null,
          createdAt: new Date('2018-01-01'),
        },
      };

      // When dates are updated with success
      const updatedDates = getNextChargeAndPeriodStartDates('new', mockOrder(order));

      // Then both dates should be updated according to createdAt
      expect(updatedDates.nextPeriodStart.getTime()).to.equal(new Date('2018-02-01 0:0').getTime());
      expect(updatedDates.nextChargeDate.getTime()).to.equal(new Date('2018-02-01 0:0').getTime());
    });

    it("should set the nextChargeDate to today and not modify nextPeriodStart when status is 'updated'", () => {
      // Given the following order & subscription
      const order = {
        Subscription: {
          interval: 'year',
          nextPeriodStart: new Date('2018-01-20 0:0'),
          nextChargeDate: new Date('2018-01-20 0:0'),
        },
      };

      // And given that we freeze time
      const clock = useFakeTimers({ now: new Date('2018-01-28 0:0').getTime(), toFake: ['Date'] });

      // when dates are updated with 'updated' status
      const updatedDates = getNextChargeAndPeriodStartDates('updated', mockOrder(order));

      try {
        // Then only nextChargeDate should be set to today;
        expect(updatedDates.nextChargeDate.getTime()).to.equal(new Date().getTime());
      } finally {
        clock.restore();
      }
    });

    it("should keep dates unchanged when status is 'processing'", () => {
      const order = {
        Subscription: {
          interval: 'month',
          nextPeriodStart: new Date('2018-01-20 0:0'),
          nextChargeDate: new Date('2018-01-22 0:0'),
        },
      };

      const updatedDates = getNextChargeAndPeriodStartDates('processing', mockOrder(order));

      expect(updatedDates.nextPeriodStart.getTime()).to.equal(new Date('2018-01-20 0:0').getTime());
      expect(updatedDates.nextChargeDate.getTime()).to.equal(new Date('2018-01-22 0:0').getTime());
    });
  });

  describe('#getChargeRetryCount', () => {
    it('should increment the counter if status is fail', () => {
      const order = { Subscription: { chargeRetryCount: 0 } };
      const chargeRetryCount = getChargeRetryCount('failure', mockOrder(order));
      expect(chargeRetryCount).to.equal(1);
    });
    it('should reset the counter to zero on success', () => {
      const order = { Subscription: { chargeRetryCount: 5 } };
      const chargeRetryCount = getChargeRetryCount('success', mockOrder(order));
      expect(chargeRetryCount).to.equal(0);
    });
    it('should reset the counter to zero on updated', () => {
      const order = { Subscription: { chargeRetryCount: 5 } };
      const chargeRetryCount = getChargeRetryCount('updated', mockOrder(order));
      expect(chargeRetryCount).to.equal(0);
    });
    it('should keep the counter unchanged when status is processing', () => {
      const order = { Subscription: { chargeRetryCount: 3 } };
      const chargeRetryCount = getChargeRetryCount('processing', mockOrder(order));
      expect(chargeRetryCount).to.equal(3);
    });
  });

  describe('#handleRetryStatus', () => {
    let sandbox: SinonSandbox, sendSpy: SinonSpy;

    beforeEach(() => {
      sandbox = createSandbox();
      sendSpy = sandbox.spy(emailLib, 'send');
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('should send confirmation email when processing is successful', async () => {
      const order = await fakeOrder(
        { subscription: { chargeRetryCount: 0 } },
        { withSubscription: true, withBackerMember: true },
      );

      await handleRetryStatus(order);
      await utils.waitForCondition(() => sendSpy.callCount > 0);

      expect(sendSpy.args[0]).to.containSubset([activities.ORDER_PROCESSED, order.createdByUser.email]);
    });

    it('should send a failure email if retries are > 0 & < MAX_RETRIES', async () => {
      const order = await fakeOrder(
        { subscription: { chargeRetryCount: 1 } },
        { withSubscription: true, withBackerMember: true },
      );

      await handleRetryStatus(order);
      await utils.waitForCondition(() => sendSpy.callCount > 0);

      expect(sendSpy.args[0]).to.containSubset([
        'payment.failed',
        order.createdByUser.email,
        {
          lastAttempt: false,
          subscriptionsLink: `${config.host.website}/dashboard/me/outgoing-contributions?status=ACTIVE&status=ERROR&type=RECURRING`,
        },
        {
          from: `"${order.collective.name}" <no-reply@opencollective.com>`,
        },
      ]);
    });

    it('should send a cancelation email if retries are >= MAX_RETRIES', async () => {
      const order = await fakeOrder(
        { subscription: { chargeRetryCount: MAX_RETRIES } },
        { withSubscription: true, withBackerMember: true },
      );

      await handleRetryStatus(order);
      await utils.waitForCondition(() => sendSpy.callCount > 0);

      expect(sendSpy.args[0]).to.containSubset([
        'payment.failed',
        order.createdByUser.email,
        {
          lastAttempt: true,
          subscriptionsLink: `${config.host.website}/dashboard/me/outgoing-contributions?status=ACTIVE&status=ERROR&type=RECURRING`,
        },
        {
          from: `"${order.collective.name}" <no-reply@opencollective.com>`,
        },
      ]);
    });
  });

  describe('#processOrderWithSubscription', () => {
    let sandbox: SinonSandbox, sendSpy: SinonSpy, processOrderStub: SinonStub;

    beforeEach(() => {
      sandbox = createSandbox();
      sendSpy = sandbox.spy(emailLib, 'send');

      processOrderStub = sandbox.stub(collective, 'processOrder');
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('not do anything if dryRun is true', async () => {
      const order = await fakeOrder({}, { withSubscription: true, withBackerMember: true });
      const saveSpy = sandbox.spy(order.Subscription, 'save');

      const entry = await processOrderWithSubscription(order, { dryRun: true });
      // Wait for potential emails
      await utils.sleep(200);

      // Then nothing was attempted
      expect(entry.status).to.equal('unattempted');
      expect(saveSpy.called).to.equal(false);
      expect(sendSpy.called).to.equal(false);
    });

    it('reports the subscription next charge date as chargeDateBefore', async () => {
      await utils.resetTestDB();
      const { order } = await createOrderWithSubscription('month', '2018-01-27');

      const entry = await processOrderWithSubscription(order, { dryRun: true });

      expect(entry.chargeDateBefore).to.equal(moment(new Date('2018-01-27 0:0')).format());
    });

    describe('payment outcome metrics', () => {
      let metricsCountStub: SinonStub;

      // Each test creates its own order, so the database only needs to be reset once
      before(async () => {
        await utils.resetTestDB();
      });

      // Let the background work (activities, emails) finish so that it doesn't leak into the next test
      afterEach(waitForBackgroundQueries);

      beforeEach(async () => {
        sandbox.stub(config, 'sentry').value({ dsn: 'https://sentry.io/123' });
        metricsCountStub = sandbox.stub(Sentry.metrics, 'count');
      });

      it('records a successful thirdparty payment outcome when a recurring charge succeeds', async () => {
        const { order } = await createOrderWithSubscription('month', '2018-01-27');
        order.paymentMethod = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
        });
        sandbox.stub(paymentsLib, 'processOrder').resolves(await fakeTransaction({ OrderId: order.id }));

        await processOrderWithSubscription(order, { dryRun: false });

        expect(metricsCountStub).to.have.been.calledOnce;
        expect(metricsCountStub.firstCall.args).to.deep.equal([
          'thirdparty.stripe.payment.succeeded',
          1,
          { attributes: { flow: 'contribution', method: 'creditcard' } },
        ]);
      });

      it('records a failed thirdparty payment outcome when a recurring charge fails', async () => {
        const { order } = await createOrderWithSubscription('month', '2018-01-27');
        order.paymentMethod = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
        });
        sandbox.stub(paymentsLib, 'processOrder').rejects(new Error('Your card was declined.'));

        await processOrderWithSubscription(order, { dryRun: false });

        expect(metricsCountStub).to.have.been.calledOnce;
        expect(metricsCountStub.firstCall.args).to.deep.equal([
          'thirdparty.stripe.payment.failed',
          1,
          { attributes: { flow: 'contribution', method: 'creditcard', error_type: 'card_declined' } },
        ]);
      });

      it('does not record metrics when the charge requires 3D Secure confirmation', async () => {
        const { order } = await createOrderWithSubscription('month', '2018-01-27');
        order.paymentMethod = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
        });
        const error = new Error('Payment Intent require action');
        error['stripeResponse'] = { paymentIntent: { id: 'pi_1', status: 'requires_action' } };
        sandbox.stub(paymentsLib, 'processOrder').rejects(error);

        await processOrderWithSubscription(order, { dryRun: false });

        expect(metricsCountStub.called).to.be.false;
      });

      it('does not record thirdparty metrics for internal (opencollective) payment methods', async () => {
        const { order } = await createOrderWithSubscription('month', '2018-01-27');
        processOrderStub.resolves(await fakeTransaction({ OrderId: order.id }));

        await processOrderWithSubscription(order, { dryRun: false });

        expect(metricsCountStub.called).to.be.false;
      });
    });

    describe('Update dates after processing an order @database', () => {
      // Each test creates its own order, so the database only needs to be reset once
      before(async () => {
        await utils.resetTestDB();
      });

      // Let the background work (activities, emails) finish so that it doesn't leak into the next test
      afterEach(waitForBackgroundQueries);

      it('should update dates after successfully processing async order monthly ', async () => {
        // Given an order with a subscription
        const { order } = await createOrderWithSubscription('month', '2018-01-27');

        processOrderStub.resolves(null);

        const entry = await processOrderWithSubscription(order, { dryRun: false });

        // Expect the processOrder function was called
        expect(processOrderStub.called).to.be.true;

        // And then the status of the processing is successful
        expect(entry.status).to.equal('processing');

        expect(order.status).to.equal(status.PROCESSING);

        // And no thank-you email is sent from the cron (the payment_intent.succeeded webhook owns it)
        expect(sendSpy.called).to.be.false;

        // And then the dates are kept the same
        expect(order.Subscription.nextChargeDate.getTime()).to.equal(new Date('2018-01-27 0:0').getTime());
        expect(order.Subscription.nextPeriodStart.getTime()).to.equal(new Date('2018-01-27 0:0').getTime());
      });

      it('should update dates after successfully processing async order yearly', async () => {
        // Given an order with a subscription
        const { order } = await createOrderWithSubscription('year', '2018-01-27');

        processOrderStub.resolves(null);

        const entry = await processOrderWithSubscription(order, { dryRun: false });

        // Expect the processOrder function was called
        expect(processOrderStub.called).to.be.true;

        // And then the status of the processing is successful
        expect(entry.status).to.equal('processing');

        // And then the dates are kept the same
        expect(order.Subscription.nextChargeDate.getTime()).to.equal(new Date('2018-01-27 0:0').getTime());
        expect(order.Subscription.nextPeriodStart.getTime()).to.equal(new Date('2018-01-27 0:0').getTime());
      });

      it('should update dates after successfully processing monthly ', async () => {
        sandbox.useFakeTimers({ now: new Date('2018-01-28 0:0'), toFake: ['Date'] });

        // Given an order with a subscription
        const { order } = await createOrderWithSubscription('month', '2018-01-27');
        const transaction = await fakeTransaction({ OrderId: order.id });

        processOrderStub.resolves(transaction);

        const entry = await processOrderWithSubscription(order, { dryRun: false });

        await utils.waitForCondition(() => sendSpy.callCount > 0);
        // And given that an email should be sent afterwards
        expect(sendSpy.args[0]).to.containSubset([activities.ORDER_PROCESSED, order.createdByUser.email]);

        // Expect the processOrder function was called
        expect(processOrderStub.called).to.be.true;

        // And then the status of the processing is successful
        expect(entry.status).to.equal('success');

        // And then the dates are incremented by one month
        expect(order.Subscription.nextChargeDate.getTime()).to.equal(new Date('2018-02-27 0:0').getTime());
        expect(order.Subscription.nextPeriodStart.getTime()).to.equal(new Date('2018-02-27 0:0').getTime());
      });

      it('keeps a cancellation that happened while the order was being charged', async () => {
        const { order } = await createOrderWithSubscription('month', '2018-01-27');
        const transaction = await fakeTransaction({ OrderId: order.id });
        processOrderStub.callsFake(async () => {
          // e.g. `deleteTier(stopRecurringContributions: true)` running concurrently
          await models.Order.update(
            { status: status.CANCELLED, data: { needsAsyncDeactivation: true } },
            { where: { id: order.id } },
          );
          return transaction;
        });

        const findByPkSpy = sandbox.spy(models.Order, 'findByPk');

        const entry = await processOrderWithSubscription(order, { dryRun: false });

        expect(entry.status).to.equal('success');
        await order.reload();
        expect(order.status).to.equal(status.CANCELLED);
        expect(order.data.needsAsyncDeactivation).to.be.true;

        // The check and the save must be atomic: the order row is read with a lock, inside a transaction
        const lockedRead = findByPkSpy.getCalls().find(call => call.args[0] === order.id && call.args[1]?.lock);
        expect(lockedRead, 'order read with a row lock').to.exist;
        expect(lockedRead.args[1].transaction).to.exist;
      });

      describe('keeps a pause that happened while the order was being charged', () => {
        // e.g. a host pausing contributions with `updateOrdersSubscriptionStatus` running concurrently
        const pauseConcurrently = (order: Order) =>
          models.Order.update(
            { status: status.PAUSED, data: { ...order.data, needsAsyncPause: true } },
            { where: { id: order.id } },
          );

        const previousError = { error: { message: 'Previous error' }, latestError: 'Previous error' };

        it('when the charge fails', async () => {
          const { order } = await createOrderWithSubscription('month', '2018-01-27');
          await order.update({ status: status.ERROR, data: { ...order.data, ...previousError } });
          processOrderStub.callsFake(async () => {
            await pauseConcurrently(order);
            throw new Error('Your card was declined.');
          });

          const entry = await processOrderWithSubscription(order, { dryRun: false });

          expect(entry.status).to.equal('failure');
          await order.reload();
          expect(order.status).to.equal(status.PAUSED);
          expect(order.data.needsAsyncPause).to.be.true;
          expect(order.data).to.deep.include({
            error: { message: 'Your card was declined.' },
            latestError: 'Your card was declined.',
          });
        });

        it('when the charge succeeds', async () => {
          const { order } = await createOrderWithSubscription('month', '2018-01-27');
          await order.update({ status: status.ERROR, data: { ...order.data, ...previousError } });
          const transaction = await fakeTransaction({ OrderId: order.id });
          processOrderStub.callsFake(async () => {
            await pauseConcurrently(order);
            return transaction;
          });

          const entry = await processOrderWithSubscription(order, { dryRun: false });

          expect(entry.status).to.equal('success');
          await order.reload();
          expect(order.status).to.equal(status.PAUSED);
          expect(order.data.needsAsyncPause).to.be.true;
          expect(order.data).to.not.have.property('error');
          expect(order.data).to.not.have.property('latestError');
        });
      });

      it('should update dates after successfully processing yearly', async () => {
        sandbox.useFakeTimers({ now: new Date('2018-01-28 0:0'), toFake: ['Date'] });

        // Given an order with a subscription
        const { order } = await createOrderWithSubscription('year', '2018-01-27');
        const transaction = await fakeTransaction({ OrderId: order.id });

        // And that the payments library will return a transaction (to
        // be included in the email)
        processOrderStub.resolves(transaction);

        // When the order is processed
        const entry = await processOrderWithSubscription(order, { dryRun: false });
        await utils.waitForCondition(() => sendSpy.callCount > 0);

        expect(sendSpy.args[0]).to.containSubset([activities.ORDER_PROCESSED, order.createdByUser.email]);
        // Expect the processOrder function was called
        expect(processOrderStub.called).to.be.true;

        // And then the status of the processing is successful
        expect(entry.status).to.equal('success');

        // And then the dates are incremented by one month
        expect(order.Subscription.nextChargeDate.getTime()).to.equal(new Date('2019-01-27 0:0').getTime());
        expect(order.Subscription.nextPeriodStart.getTime()).to.equal(new Date('2019-01-27 0:0').getTime());
      });

      it('should update nextChargeDate after failed processing yearly', async () => {
        // Given an order with a subscription
        const { order } = await createOrderWithSubscription('year', '2018-01-27');

        // And that the payments library will throw an error
        processOrderStub.rejects('TypeError -- Whatever');

        // When the order is processed
        const entry = await processOrderWithSubscription(order, { dryRun: false });
        await utils.waitForCondition(() => sendSpy.callCount > 0);

        // Expect the processOrder function was called
        expect(processOrderStub.called).to.be.true;

        // And then the status of the processing is successful
        expect(entry.status).to.equal('failure');

        // And then the nextChargeDate is ajusted for two days later
        expect(order.Subscription.nextChargeDate.getTime()).to.equal(moment().startOf('day').add(2, 'days').valueOf());

        // And the nextPeriodStart doesn't change for a failed
        // processing
        expect(order.Subscription.nextPeriodStart.getTime()).to.equal(new Date('2018-01-27 0:0').getTime());
      });

      it('should increment chargeNumber after successfully processing the order', async () => {
        // Given an order with a subscription
        const { order } = await createOrderWithSubscription('month', '2018-04-17');
        const transaction = await fakeTransaction({ OrderId: order.id });

        processOrderStub.resolves(transaction);

        // When the order is processed
        const entry = await processOrderWithSubscription(order, { dryRun: false });

        // Then expect the stub of the payment lib to be called
        expect(processOrderStub.called).to.be.true;

        // And then the status of the processing is successful
        expect(entry.status).to.equal('success');

        // Then charge number (that started with 0) should be 1
        expect(order.Subscription.chargeNumber).to.equal(1);
      });

      it('should NOT increment chargeNumber after failure processing order', async () => {
        // Given an order with a subscription
        const { order } = await createOrderWithSubscription('month', '2018-04-17');

        // And that the payments library will throw an error
        processOrderStub.rejects('TypeError -- Whatever');

        // When the order is processed
        const entry = await processOrderWithSubscription(order, { dryRun: false });

        // Then expect the stub of the payment lib to be called
        expect(processOrderStub.called).to.be.true;

        // And then the status of the processing fails
        expect(entry.status).to.equal('failure');

        // And then charge number continues to be 0
        expect(order.Subscription.chargeNumber).to.equal(0);

        // And the subscription shoult not be canceled
        expect(order.Subscription.deactivatedAt).to.be.null;
      });

      it('should keep charging active subscriptions across multiple renewals', async () => {
        const { order, subscription } = await createOrderWithSubscription('month', '2018-04-17');
        await order.update({ quantity: 1 });
        await subscription.update({ chargeNumber: 1 });
        processOrderStub.resolves(await fakeTransaction({ OrderId: order.id }));

        for (const chargeNumber of [2, 3, 4]) {
          const entry = await processOrderWithSubscription(order, { dryRun: false });

          expect(entry.status).to.equal('success');
          await subscription.reload();
          await order.reload();
          expect(subscription.chargeNumber).to.equal(chargeNumber);
          expect(subscription.isActive).to.be.true;
          expect(subscription.deactivatedAt).to.be.null;
          expect(order.status).to.equal(status.ACTIVE);
        }

        expect(processOrderStub.callCount).to.equal(3);
      });
    });
  });

  describe('#ordersWithPendingCharges @database', () => {
    let user: User, collective: Collective, tier: Tier;

    beforeEach(async () => {
      await utils.resetTestDB();
      user = await models.User.createUserWithCollective({ email: randEmail(), name: 'Test McTesterson' });
      collective = await fakeCollective({ name: 'Parcel' });
      tier = await models.Tier.create({ name: 'backer', amount: 0, CollectiveId: collective.id });
    });

    it('should filter orders with NULL subscription IDs', async () => {
      // Given an order without a subscription
      await models.Order.create({
        CreatedByUserId: user.id,
        FromCollectiveId: user.CollectiveId,
        CollectiveId: collective.id,
        TierId: tier.id,
        totalAmount: 10000,
        currency: 'USD',
      });

      // When the orders with pending charges are listed
      const { rows } = await ordersWithPendingCharges();

      // Then nothing should be returned
      expect(rows.length).to.equal(0);
    });

    it('should return orders with subscription active & due', async () => {
      // Given an order with a subscription
      const payment = {
        amount: 1000,
        currency: 'USD' as SupportedCurrency,
        interval: 'month' as const,
      };
      const subscription = await models.Subscription.create({
        ...payment,
        isActive: true,
        activatedAt: new Date('2018-01-29'),
        nextChargeDate: new Date('2018-01-29'),
      });
      await models.Order.create({
        CreatedByUserId: user.id,
        FromCollectiveId: user.CollectiveId,
        CollectiveId: collective.id,
        TierId: tier.id,
        SubscriptionId: subscription.id,
        totalAmount: payment.amount,
        currency: payment.currency,
        interval: payment.interval,
      });
      // And a one time order
      await models.Order.create({
        CreatedByUserId: user.id,
        FromCollectiveId: user.CollectiveId,
        CollectiveId: collective.id,
        TierId: tier.id,
        totalAmount: 1000,
        currency: 'USD',
      });

      // When the orders with pending charges are listed
      const { rows } = await ordersWithPendingCharges();

      // Then we get just one. The second one doesn't have a
      // subscription id
      expect(rows.length).to.equal(1);
    });

    it('should exclude orders in PROCESSING status', async () => {
      // Given two due subscription orders, one ACTIVE and one PROCESSING
      const payment = {
        amount: 1000,
        currency: 'USD' as SupportedCurrency,
        interval: 'month' as const,
      };
      const activeSubscription = await models.Subscription.create({
        ...payment,
        isActive: true,
        activatedAt: new Date('2018-01-29'),
        nextChargeDate: new Date('2018-01-29'),
      });
      const activeOrder = await models.Order.create({
        CreatedByUserId: user.id,
        FromCollectiveId: user.CollectiveId,
        CollectiveId: collective.id,
        TierId: tier.id,
        SubscriptionId: activeSubscription.id,
        totalAmount: payment.amount,
        currency: payment.currency,
        interval: payment.interval,
        status: status.ACTIVE,
      });

      const processingSubscription = await models.Subscription.create({
        ...payment,
        isActive: true,
        activatedAt: new Date('2018-01-29'),
        nextChargeDate: new Date('2018-01-29'),
      });
      await models.Order.create({
        CreatedByUserId: user.id,
        FromCollectiveId: user.CollectiveId,
        CollectiveId: collective.id,
        TierId: tier.id,
        SubscriptionId: processingSubscription.id,
        totalAmount: payment.amount,
        currency: payment.currency,
        interval: payment.interval,
        status: status.PROCESSING,
      });

      // When the orders with pending charges are listed
      const { rows } = await ordersWithPendingCharges();

      // Then only the ACTIVE order should be returned (PROCESSING is awaiting async confirmation)
      expect(rows.length).to.equal(1);
      expect(rows[0].id).to.equal(activeOrder.id);
    });

    it('should return orders whose subscription was deactivated then activated again', async () => {
      // Given a due subscription that was deactivated (e.g. Stripe fraud review opened) then activated (review approved)
      const payment = { amount: 1000, currency: 'USD' as SupportedCurrency, interval: 'month' as const };
      const subscription = await models.Subscription.create({
        ...payment,
        isActive: true,
        activatedAt: new Date('2018-01-29'),
        nextChargeDate: new Date('2018-01-29'),
      });
      const order = await models.Order.create({
        CreatedByUserId: user.id,
        FromCollectiveId: user.CollectiveId,
        CollectiveId: collective.id,
        TierId: tier.id,
        SubscriptionId: subscription.id,
        totalAmount: payment.amount,
        currency: payment.currency,
        interval: payment.interval,
        status: status.ACTIVE,
      });
      await subscription.deactivate();
      await subscription.activate();

      // When the orders with pending charges are listed
      const { rows } = await ordersWithPendingCharges();

      // Then the reactivated subscription is charged again
      await subscription.reload();
      expect(subscription.deactivatedAt).to.be.null;
      expect(rows.map(o => o.id)).to.deep.equal([order.id]);
    });

    it('should exclude orders in CANCELLED and PAUSED status', async () => {
      const payment = { amount: 1000, currency: 'USD' as SupportedCurrency, interval: 'month' as const };
      const createDueOrder = async orderStatus => {
        const subscription = await models.Subscription.create({
          ...payment,
          isActive: true,
          activatedAt: new Date('2018-01-29'),
          nextChargeDate: new Date('2018-01-29'),
        });

        return models.Order.create({
          CreatedByUserId: user.id,
          FromCollectiveId: user.CollectiveId,
          CollectiveId: collective.id,
          TierId: tier.id,
          SubscriptionId: subscription.id,
          totalAmount: payment.amount,
          currency: payment.currency,
          interval: payment.interval,
          status: orderStatus,
        });
      };

      // Given an active due order, plus due orders that must never be charged
      const activeOrder = await createDueOrder(status.ACTIVE);
      const cancelledOrder = await createDueOrder(status.CANCELLED); // e.g. after a bulk cancellation
      const pausedOrder = await createDueOrder(status.PAUSED);

      // When the orders with pending charges are listed
      const { rows } = await ordersWithPendingCharges();

      // Then only the ACTIVE order is returned: charging a cancelled one would flip it back to ACTIVE
      expect(rows.map(o => o.id)).to.deep.equal([activeOrder.id]);
      expect(rows.map(o => o.id)).to.not.include(cancelledOrder.id);
      expect(rows.map(o => o.id)).to.not.include(pausedOrder.id);
    });
  });

  describe('#findCancelledOrdersWithActiveSubscriptions @database', () => {
    beforeEach(async () => {
      await utils.resetTestDB();
    });

    it('reports cancelled orders whose subscription is still active', async () => {
      const collective = await fakeCollective();
      const brokenOrder = await fakeOrder(
        { CollectiveId: collective.id, status: status.CANCELLED },
        { withSubscription: true },
      );
      const properlyCancelledOrder = await fakeOrder(
        {
          CollectiveId: collective.id,
          status: status.CANCELLED,
          subscription: { isActive: false, deactivatedAt: new Date() },
        },
        { withSubscription: true },
      );
      // A normal transient state: the 10-minute job has not drained it yet
      const pendingDeactivationOrder = await fakeOrder(
        { CollectiveId: collective.id, status: status.CANCELLED, data: { needsAsyncDeactivation: true } },
        { withSubscription: true },
      );
      const activeOrder = await fakeOrder(
        { CollectiveId: collective.id, status: status.ACTIVE },
        {
          withSubscription: true,
        },
      );

      const { count, orderIds } = await findCancelledOrdersWithActiveSubscriptions();

      expect(count).to.equal(1);
      expect(orderIds).to.deep.equal([brokenOrder.id]);
      expect(orderIds).to.not.include(properlyCancelledOrder.id);
      expect(orderIds).to.not.include(pendingDeactivationOrder.id);
      expect(orderIds).to.not.include(activeOrder.id);
    });

    it('reports flagged orders that the 10-minute job no longer looks at', async () => {
      const collective = await fakeCollective();
      const stuckOrder = await fakeOrder(
        { CollectiveId: collective.id, status: status.CANCELLED, data: { needsAsyncDeactivation: true } },
        { withSubscription: true },
      );
      const reactivationOrder = await fakeOrder(
        { CollectiveId: collective.id, status: status.CANCELLED, data: { needsAsyncReactivation: true } },
        { withSubscription: true },
      );
      await sequelize.query(`UPDATE "Orders" SET "updatedAt" = NOW() - INTERVAL '2 months' WHERE id = :id`, {
        replacements: { id: stuckOrder.id },
      });

      const { orderIds } = await findCancelledOrdersWithActiveSubscriptions();

      expect(orderIds).to.have.members([stuckOrder.id, reactivationOrder.id]);
    });
  });

  describe('#groupProcessedOrders', () => {
    it('should group orders by their status charged, past due, and canceled', () => {
      // Given three types of
      const data = [
        { orderId: 1, status: 'success', amount: 1000, retriesAfter: 0 },
        { orderId: 2, status: 'success', amount: 1000, retriesAfter: 0 },
        { orderId: 3, status: 'failure', amount: 2000, retriesAfter: 1 },
        {
          orderId: 4,
          status: 'failure',
          amount: 3000,
          retriesAfter: MAX_RETRIES,
        },
      ] as Parameters<typeof groupProcessedOrders>[0];

      // When the orders are grouped by their different statuses
      const groupedOrders = groupProcessedOrders(data);

      // Then we see 3 groups in the iterator output
      expect([...groupedOrders.keys()]).to.deep.equal(['charged', 'past_due', 'canceled']);

      // And then we see that transaction OrderId=1 was successfully charged
      expect(groupedOrders.get('charged').total).to.equal(2000);
      expect(groupedOrders.get('charged').entries.length).to.equal(2);
      expect(groupedOrders.get('charged').entries[0].orderId).to.equal(1);
      expect(groupedOrders.get('charged').entries[1].orderId).to.equal(2);

      // And then we see that transaction OrderId=2 failed charging
      // but it's still under MAX_RETRIES
      expect(groupedOrders.get('past_due').total).to.equal(2000);
      expect(groupedOrders.get('past_due').entries.length).to.equal(1);
      expect(groupedOrders.get('past_due').entries[0].orderId).to.equal(3);

      // And then we see that transaction OrderId=3 failed charging
      // and it reached the maximum number of retries so it got
      // canceled.
      expect(groupedOrders.get('canceled').total).to.equal(3000);
      expect(groupedOrders.get('canceled').entries.length).to.equal(1);
      expect(groupedOrders.get('canceled').entries[0].orderId).to.equal(4);
    });
  });
});
