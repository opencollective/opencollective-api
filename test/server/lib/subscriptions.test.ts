import { expect } from 'chai';
import moment from 'moment';
import sinon, { SinonFakeTimers, SinonSandbox } from 'sinon';

import INTERVALS from '../../../server/constants/intervals';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../server/constants/paymentMethods';
import { updatePaymentMethodForSubscription } from '../../../server/lib/subscriptions';
import * as PaypalSubscriptionAPI from '../../../server/paymentProviders/paypal/subscription';
import { fakeConnectedAccount, fakeOrder, fakePaymentMethod } from '../../test-helpers/fake-data';
import { resetTestDB } from '../../utils';

describe('server/lib/subscriptions', () => {
  let sandbox: SinonSandbox;

  beforeEach(async () => {
    await resetTestDB();
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('updatePaymentMethodForSubscription', () => {
    describe('when changing payment methods managed internally', () => {
      describe('sets the next charge date', () => {
        let clock: null | SinonFakeTimers;

        afterEach(() => {
          if (clock) {
            clock.restore();
            clock = null;
          }
        });

        describe('with an order that has a pending payment', () => {
          it('to what it was before, keep the past due date', async () => {
            const today = moment(new Date(2022, 0, 1)); // 1st of January 2022
            clock = sinon.useFakeTimers({ now: today.toDate(), toFake: ['Date'] }); // Manually setting today's date
            const stripePm = await fakePaymentMethod({
              service: PAYMENT_METHOD_SERVICE.STRIPE,
              type: PAYMENT_METHOD_TYPE.CREDITCARD,
            });
            const subscription = {
              nextChargeDate: moment(today).subtract(1, 'days'),
              nextPeriodStart: moment(today).startOf('month'),
            }; // Past payment: 2021-12-31
            const order = await fakeOrder(
              { PaymentMethodId: stripePm.id, interval: INTERVALS.MONTH, subscription },
              { withSubscription: true },
            );
            const host = order.collective.host;
            await fakeConnectedAccount({
              service: 'stripe',
              username: 'host_stripe_account',
              CollectiveId: host.id,
            });

            const user = order.createdByUser;
            const newPaymentMethod = await fakePaymentMethod({
              CollectiveId: user.CollectiveId,
              service: PAYMENT_METHOD_SERVICE.STRIPE,
              type: PAYMENT_METHOD_TYPE.CREDITCARD,
            });

            const updatedOrder = await updatePaymentMethodForSubscription(user, order, newPaymentMethod);
            const expectedNextChargeDate = subscription.nextChargeDate.toISOString();
            const expectedNextPeriodStart = subscription.nextPeriodStart.toISOString();
            expect(updatedOrder.Subscription.nextChargeDate.toISOString()).to.equal(expectedNextChargeDate);
            expect(updatedOrder.Subscription.nextPeriodStart.toISOString()).to.equal(expectedNextPeriodStart);
          });
        });

        describe('with an order that has a future payment', () => {
          it('before the 15th of the month => keep dates', async () => {
            const today = moment(new Date(2022, 0, 1)); // 1st of January 2022
            clock = sinon.useFakeTimers({ now: today.toDate(), toFake: ['Date'] }); // Manually setting today's date
            const stripePm = await fakePaymentMethod({
              service: PAYMENT_METHOD_SERVICE.STRIPE,
              type: PAYMENT_METHOD_TYPE.CREDITCARD,
            });
            const subscription = {
              nextChargeDate: moment(today).add(5, 'days'),
              nextPeriodStart: moment(today).startOf('month'),
            }; // Future payment: 2022-01-06
            const order = await fakeOrder(
              { PaymentMethodId: stripePm.id, interval: INTERVALS.MONTH, subscription },
              { withSubscription: true },
            );
            const host = order.collective.host;
            await fakeConnectedAccount({
              service: 'stripe',
              username: 'host_stripe_account',
              CollectiveId: host.id,
            });

            const user = order.createdByUser;
            const newPaymentMethod = await fakePaymentMethod({
              CollectiveId: user.CollectiveId,
              service: PAYMENT_METHOD_SERVICE.STRIPE,
              type: PAYMENT_METHOD_TYPE.CREDITCARD,
            });

            const updatedOrder = await updatePaymentMethodForSubscription(user, order, newPaymentMethod);
            expect(updatedOrder.Subscription.nextChargeDate.toISOString()).to.equal('2022-01-06T00:00:00.000Z');
            expect(updatedOrder.Subscription.nextPeriodStart.toISOString()).to.equal('2022-01-01T00:00:00.000Z');
          });

          it('after the 15th of the month => keep dates', async () => {
            const today = moment(new Date(2022, 0, 18)); // 18th of January 2022
            clock = sinon.useFakeTimers({ now: today.toDate(), toFake: ['Date'] }); // Manually setting today's date
            const stripePm = await fakePaymentMethod({
              service: PAYMENT_METHOD_SERVICE.STRIPE,
              type: PAYMENT_METHOD_TYPE.CREDITCARD,
            });
            const subscription = {
              nextChargeDate: moment(today).add(5, 'days'),
              nextPeriodStart: moment(today).startOf('month'),
            }; // Future payment: 2022-01-23
            const order = await fakeOrder(
              { PaymentMethodId: stripePm.id, interval: INTERVALS.MONTH, subscription },
              { withSubscription: true },
            );
            const host = order.collective.host;
            await fakeConnectedAccount({
              service: 'stripe',
              username: 'host_stripe_account',
              CollectiveId: host.id,
            });

            const user = order.createdByUser;
            const newPaymentMethod = await fakePaymentMethod({
              CollectiveId: user.CollectiveId,
              service: PAYMENT_METHOD_SERVICE.STRIPE,
              type: PAYMENT_METHOD_TYPE.CREDITCARD,
            });

            const updatedOrder = await updatePaymentMethodForSubscription(user, order, newPaymentMethod);
            expect(updatedOrder.Subscription.nextChargeDate.toISOString()).to.equal('2022-01-23T00:00:00.000Z');
            expect(updatedOrder.Subscription.nextPeriodStart.toISOString()).to.equal('2022-01-01T00:00:00.000Z');
          });
        });
      });
    });
    describe('when going from managed externally to managed internally', () => {
      describe('sets the next charge date', () => {
        let clock: null | SinonFakeTimers;

        afterEach(() => {
          if (clock) {
            clock.restore();
            clock = null;
          }
        });

        describe('with an order that has a pending payment', () => {
          it('to what it was before, keep the past due date', async () => {
            const today = moment(new Date(2022, 0, 1)); // 1st of January 2022
            clock = sinon.useFakeTimers({ now: today.toDate(), toFake: ['Date'] }); // Manually setting today's date
            const paypalPm = await fakePaymentMethod({
              service: PAYMENT_METHOD_SERVICE.PAYPAL,
              type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
            });
            const subscription = {
              nextChargeDate: moment(today).subtract(1, 'days'),
              nextPeriodStart: moment(today).startOf('month'),
              isManagedExternally: true,
            }; // Past payment: 2021-12-31
            const order = await fakeOrder(
              { PaymentMethodId: paypalPm.id, interval: INTERVALS.MONTH, subscription },
              { withSubscription: true },
            );
            const host = order.collective.host;
            await fakeConnectedAccount({
              service: 'stripe',
              username: 'host_stripe_account',
              CollectiveId: host.id,
            });

            const user = order.createdByUser;
            const newPaymentMethod = await fakePaymentMethod({
              CollectiveId: user.CollectiveId,
              service: PAYMENT_METHOD_SERVICE.STRIPE,
              type: PAYMENT_METHOD_TYPE.CREDITCARD,
            });

            sandbox.stub(PaypalSubscriptionAPI, 'cancelPaypalSubscription').resolves();
            const updatedOrder = await updatePaymentMethodForSubscription(user, order, newPaymentMethod);
            const expectedNextChargeDate = subscription.nextChargeDate.toISOString();
            const expectedNextPeriodStart = subscription.nextPeriodStart.toISOString();
            expect(updatedOrder.Subscription.nextChargeDate.toISOString()).to.equal(expectedNextChargeDate);
            expect(updatedOrder.Subscription.nextPeriodStart.toISOString()).to.equal(expectedNextPeriodStart);
          });
        });

        describe('with an order that has a future payment', () => {
          it('before the 15th of the month => 1st of next month', async () => {
            const today = moment(new Date(2022, 0, 1)); // 1st of January 2022
            clock = sinon.useFakeTimers({ now: today.toDate(), toFake: ['Date'] }); // Manually setting today's date
            const paypalPm = await fakePaymentMethod({
              service: PAYMENT_METHOD_SERVICE.PAYPAL,
              type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
            });
            const subscription = {
              nextChargeDate: moment(today).add(5, 'days'),
              nextPeriodStart: moment(today).startOf('month'),
              isManagedExternally: true,
            }; // Future payment: 2022-01-06
            const order = await fakeOrder(
              { PaymentMethodId: paypalPm.id, interval: INTERVALS.MONTH, subscription },
              { withSubscription: true },
            );
            const host = order.collective.host;
            await fakeConnectedAccount({
              service: 'stripe',
              username: 'host_stripe_account',
              CollectiveId: host.id,
            });

            const user = order.createdByUser;
            const newPaymentMethod = await fakePaymentMethod({
              CollectiveId: user.CollectiveId,
              service: PAYMENT_METHOD_SERVICE.STRIPE,
              type: PAYMENT_METHOD_TYPE.CREDITCARD,
            });

            sandbox.stub(PaypalSubscriptionAPI, 'cancelPaypalSubscription').resolves();
            const updatedOrder = await updatePaymentMethodForSubscription(user, order, newPaymentMethod);
            expect(updatedOrder.Subscription.nextChargeDate.toISOString()).to.equal('2022-02-01T00:00:00.000Z');
            expect(updatedOrder.Subscription.nextPeriodStart.toISOString()).to.equal('2022-02-01T00:00:00.000Z');
          });

          it('after the 15th of the month => skip next month', async () => {
            const today = moment(new Date(2022, 0, 18)); // 18th of January 2022
            clock = sinon.useFakeTimers({ now: today.toDate(), toFake: ['Date'] }); // Manually setting today's date
            const paypalPm = await fakePaymentMethod({
              service: PAYMENT_METHOD_SERVICE.PAYPAL,
              type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
            });
            const subscription = {
              nextChargeDate: moment(today).add(5, 'days'),
              nextPeriodStart: moment(today).startOf('month'),
              isManagedExternally: true,
            }; // Future payment: 2022-01-23
            const order = await fakeOrder(
              { PaymentMethodId: paypalPm.id, interval: INTERVALS.MONTH, subscription },
              { withSubscription: true },
            );
            const host = order.collective.host;
            await fakeConnectedAccount({
              service: 'stripe',
              username: 'host_stripe_account',
              CollectiveId: host.id,
            });

            const user = order.createdByUser;
            const newPaymentMethod = await fakePaymentMethod({
              CollectiveId: user.CollectiveId,
              service: PAYMENT_METHOD_SERVICE.STRIPE,
              type: PAYMENT_METHOD_TYPE.CREDITCARD,
            });

            sandbox.stub(PaypalSubscriptionAPI, 'cancelPaypalSubscription').resolves();
            const updatedOrder = await updatePaymentMethodForSubscription(user, order, newPaymentMethod);
            expect(updatedOrder.Subscription.nextChargeDate.toISOString()).to.equal('2022-03-01T00:00:00.000Z');
            expect(updatedOrder.Subscription.nextPeriodStart.toISOString()).to.equal('2022-03-01T00:00:00.000Z');
          });

          it('yearly => keep dates, so the year already paid is not charged early', async () => {
            const today = moment.utc('2026-11-26T12:00:00Z');
            clock = sinon.useFakeTimers({ now: today.toDate(), toFake: ['Date'] }); // Manually setting today's date
            const paypalPm = await fakePaymentMethod({
              service: PAYMENT_METHOD_SERVICE.PAYPAL,
              type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
            });
            const subscription = {
              nextChargeDate: moment.utc('2027-06-15'),
              nextPeriodStart: moment.utc('2027-06-15'),
              isManagedExternally: true,
            }; // Paid through PayPal on 2026-06-15, next payment: 2027-06-15
            const order = await fakeOrder(
              { PaymentMethodId: paypalPm.id, interval: INTERVALS.YEAR, subscription },
              { withSubscription: true },
            );
            const host = order.collective.host;
            await fakeConnectedAccount({
              service: 'stripe',
              username: 'host_stripe_account',
              CollectiveId: host.id,
            });

            const user = order.createdByUser;
            const newPaymentMethod = await fakePaymentMethod({
              CollectiveId: user.CollectiveId,
              service: PAYMENT_METHOD_SERVICE.STRIPE,
              type: PAYMENT_METHOD_TYPE.CREDITCARD,
            });

            sandbox.stub(PaypalSubscriptionAPI, 'cancelPaypalSubscription').resolves();
            const updatedOrder = await updatePaymentMethodForSubscription(user, order, newPaymentMethod);
            expect(updatedOrder.Subscription.nextChargeDate.toISOString()).to.equal('2027-06-15T00:00:00.000Z');
            expect(updatedOrder.Subscription.nextPeriodStart.toISOString()).to.equal('2027-06-15T00:00:00.000Z');
          });
        });
      });

      it('resets the flags for contributions managed externally', async () => {
        const paypalPm = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.PAYPAL,
          type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
        });
        const order = await fakeOrder(
          { PaymentMethodId: paypalPm.id, interval: INTERVALS.MONTH },
          { withSubscription: true },
        );
        await order.Subscription.update({ isManagedExternally: true });
        const host = order.collective.host;
        await fakeConnectedAccount({
          service: 'stripe',
          username: 'host_stripe_account',
          CollectiveId: host.id,
        });

        const user = order.createdByUser;
        const newPaymentMethod = await fakePaymentMethod({
          CollectiveId: user.CollectiveId,
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
        });

        sandbox.stub(PaypalSubscriptionAPI, 'cancelPaypalSubscription').resolves();
        const updatedOrder = await updatePaymentMethodForSubscription(user, order, newPaymentMethod);
        expect(updatedOrder.Subscription.isManagedExternally).to.be.false;
        expect(updatedOrder.Subscription.paypalSubscriptionId).to.be.null;
      });

      it('deactivates the previous subscription', async () => {
        const cancelPaypalSubscriptionStub = sandbox.stub(PaypalSubscriptionAPI, 'cancelPaypalSubscription').resolves();
        const paypalPm = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.PAYPAL,
          type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
        });
        const order = await fakeOrder(
          { PaymentMethodId: paypalPm.id, interval: INTERVALS.MONTH, subscription: { paypalSubscriptionId: 'XXXXXX' } },
          { withSubscription: true },
        );
        await order.Subscription.update({ isManagedExternally: true });

        const host = order.collective.host;
        await fakeConnectedAccount({
          service: 'stripe',
          username: 'host_stripe_account',
          CollectiveId: host.id,
        });

        const user = order.createdByUser;
        const newPaymentMethod = await fakePaymentMethod({
          CollectiveId: user.CollectiveId,
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
        });

        await updatePaymentMethodForSubscription(user, order, newPaymentMethod);
        expect(cancelPaypalSubscriptionStub.calledOnce).to.be.true;
      });
    });

    describe('when the Stripe payment method is not a card and has no data', () => {
      it('refuses it as not valid for the order host', async () => {
        const order = await fakeOrder({ interval: INTERVALS.MONTH }, { withSubscription: true });
        await fakeConnectedAccount({
          service: 'stripe',
          username: 'host_stripe_account',
          CollectiveId: order.collective!.host!.id,
        });
        const user = order.createdByUser!;
        const newPaymentMethod = await fakePaymentMethod({
          CollectiveId: user.CollectiveId,
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.US_BANK_ACCOUNT,
          data: null,
        });
        expect(newPaymentMethod.data).to.not.exist;

        await expect(updatePaymentMethodForSubscription(user, order, newPaymentMethod)).to.be.rejectedWith(
          'This payment method is not valid for the order host',
        );
      });
    });

    describe('when changing to a payment method managed externally', () => {
      it('refuses a PayPal subscription payment method and leaves the subscription untouched', async () => {
        const cancelPaypalSubscriptionStub = sandbox.stub(PaypalSubscriptionAPI, 'cancelPaypalSubscription').resolves();
        const stripePm = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
        });
        const order = await fakeOrder(
          { PaymentMethodId: stripePm.id, interval: INTERVALS.MONTH },
          { withSubscription: true },
        );
        const user = order.createdByUser;
        // The user's PayPal subscription payment method, coming from another order
        const paypalPm = await fakePaymentMethod({
          CollectiveId: user.CollectiveId,
          service: PAYMENT_METHOD_SERVICE.PAYPAL,
          type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
          token: 'I-OTHER-ORDER-SUBSCRIPTION',
        });

        await expect(updatePaymentMethodForSubscription(user, order, paypalPm)).to.be.rejectedWith(
          'This payment method cannot be used to update a recurring contribution',
        );

        await order.reload();
        await order.Subscription.reload();
        expect(order.PaymentMethodId).to.eq(stripePm.id);
        expect(order.Subscription.isActive).to.be.true;
        expect(cancelPaypalSubscriptionStub.called).to.be.false;
      });
    });
  });
});
