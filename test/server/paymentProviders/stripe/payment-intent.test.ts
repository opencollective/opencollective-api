/* eslint-disable camelcase */

import { expect } from 'chai';
import type { SinonStub } from 'sinon';
import { assert, createSandbox } from 'sinon';
import type Stripe from 'stripe';

import { Service } from '../../../../server/constants/connected-account';
import OrderStatuses from '../../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../server/constants/paymentMethods';
import stripe from '../../../../server/lib/stripe';
import models, { Order } from '../../../../server/models';
import paymentIntent from '../../../../server/paymentProviders/stripe/payment-intent';
import {
  fakeConnectedAccount,
  FakeOrder,
  fakeOrder,
  fakePaymentMethod,
  randStr,
} from '../../../test-helpers/fake-data';
import * as utils from '../../../utils';
/** `sandbox.stub(obj, key)` replaces the method: cast it back to the sinon stub for chaining. */
const stubOf = (fn: (...args: never[]) => unknown) => fn as SinonStub;

describe('stripe/payment-intent', () => {
  before(utils.resetTestDB);

  describe('processOrder', () => {
    describe('new order', () => {
      let order: FakeOrder | null | Order;

      const sandbox = createSandbox();
      beforeEach(() => {
        sandbox
          .stub(stripe.paymentIntents, 'update')
          .callsFake((id, intent) =>
            Promise.resolve({ id, ...intent } as unknown as Stripe.Response<Stripe.PaymentIntent>),
          );
        sandbox
          .stub(stripe.customers, 'create')
          .callsFake(() => Promise.resolve({ id: randStr('cus_fake') } as Stripe.Response<Stripe.Customer>));
      });
      afterEach(sandbox.restore);

      beforeEach(async () => {
        const paymentMethod = await fakePaymentMethod({
          type: PAYMENT_METHOD_TYPE.PAYMENT_INTENT,
          service: PAYMENT_METHOD_SERVICE.STRIPE,
        });
        order = await fakeOrder({
          PaymentMethodId: paymentMethod.id,
          FromCollectiveId: paymentMethod.CollectiveId,
          status: OrderStatuses.NEW,
          totalAmount: 100e2,
          description: 'Do you even donate, brah?!',

          data: { stripePaymentIntent: { id: randStr('pi_fake') } },
        });
        const hostId = order.collective.HostCollectiveId;
        await fakeConnectedAccount({
          CollectiveId: hostId,
          service: 'stripe',
          username: 'testUserName',
          token: 'faketoken',
        });
      });

      it('updates paymentIntent with correct amount and currency', async () => {
        await paymentIntent.processOrder(order);

        assert.calledWithMatch(
          stubOf(stripe.paymentIntents.update),
          order.data.stripePaymentIntent.id,
          { currency: order.currency, amount: order.totalAmount, description: order.description },
          { stripeAccount: 'testUserName' },
        );
      });

      it('updates paymentIntent applicationFee if there is platform tips', async () => {
        await order.update({ platformTipAmount: 100 });
        await paymentIntent.processOrder(order);

        assert.calledWithMatch(
          stubOf(stripe.paymentIntents.update),
          order.data.stripePaymentIntent.id,
          {
            currency: order.currency,
            amount: order.totalAmount,
            description: order.description,
            application_fee_amount: 100,
          },
          { stripeAccount: 'testUserName' },
        );
      });

      // oficonsortium/opencollective-security#457
      describe('isPlatformRevenueDirectlyCollected', () => {
        const getUpdateParams = () => stubOf(stripe.paymentIntents.update).firstCall.args[1];
        const setHostFlag = async (column: 'settings' | 'data', value: boolean) => {
          // Raw SQL: the settings setter would drop the key, as it does for every user write
          await models.Collective.sequelize.query(
            `UPDATE "Collectives" SET "${column}" = COALESCE("${column}", '{}') || jsonb_build_object('isPlatformRevenueDirectlyCollected', :value::boolean) WHERE id = :id`,
            { replacements: { id: order.collective.HostCollectiveId, value } },
          );
        };

        beforeEach(() => order.update({ platformTipAmount: 100 }));

        it('ignores the flag in the host settings', async () => {
          await setHostFlag('settings', false);
          await paymentIntent.processOrder(order);
          expect(getUpdateParams()).to.have.property('application_fee_amount', 100);
        });

        it('reads the flag from the host data', async () => {
          await setHostFlag('data', false);
          await paymentIntent.processOrder(order);
          expect(getUpdateParams()).to.not.have.property('application_fee_amount');
        });
      });

      it('set order status to NEW and update data.stripePaymentIntent', async () => {
        await paymentIntent.processOrder(order);

        await order.reload();
        const orderJSON = order.toJSON();
        expect(orderJSON).to.have.nested.property('data.stripePaymentIntent');
        expect(orderJSON).to.have.nested.property('data.stripePaymentIntent.amount');
        expect(orderJSON).to.have.nested.property('data.stripePaymentIntent.description');
        expect(orderJSON).to.have.property('status', OrderStatuses.NEW);
      });

      it('destroys the order if the paymentIntent has the applicationFee of another order', async () => {
        stubOf(stripe.paymentIntents.update).callsFake((id, intent) =>
          Promise.resolve({ id, application_fee_amount: 100, ...intent }),
        );
        const processOrder = paymentIntent.processOrder(order);
        await expect(processOrder).to.be.rejectedWith('Payment intent already used for another order');
        expect(await models.Order.findByPk(order.id, { paranoid: false })).to.be.null;
      });

      it('destroys the order if something goes wrong', async () => {
        (stripe.paymentIntents.update as any).throws();
        const processOrder = paymentIntent.processOrder(order);
        await expect(processOrder).to.be.eventually.rejectedWith(Error);

        order = await models.Order.findByPk(order.id);
        expect(order).to.be.null;
      });
    });

    describe('recurring orders', () => {
      let order: FakeOrder;
      let stripePaymentMethodId: string;

      const sandbox = createSandbox();
      afterEach(sandbox.restore);

      beforeEach(async () => {
        stripePaymentMethodId = randStr('pm_');
        const paymentMethod = await fakePaymentMethod({
          type: PAYMENT_METHOD_TYPE.US_BANK_ACCOUNT,
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          customerId: 'cus_test',
          data: {
            stripePaymentMethodId,
          },
        });
        order = await fakeOrder(
          {
            PaymentMethodId: paymentMethod.id,
            FromCollectiveId: paymentMethod.CollectiveId,
            status: OrderStatuses.ACTIVE,
            totalAmount: 100e2,
            description: 'Recurring contribution',
          },
          { withSubscription: true },
        );
        const hostId = order.collective.HostCollectiveId;
        await fakeConnectedAccount({
          CollectiveId: hostId,
          service: Service.STRIPE,
          username: 'testUserName',
          token: 'faketoken',
        });
      });

      it('creates and confirms a payment intent', async () => {
        const paymentIntentId = 'pi_test';
        sandbox
          .stub(stripe.paymentIntents, 'create')
          .resolves({ id: paymentIntentId } as Stripe.Response<Stripe.PaymentIntent>);
        sandbox
          .stub(stripe.paymentIntents, 'confirm')
          .resolves({ id: paymentIntentId, status: 'processing' } as Stripe.Response<Stripe.PaymentIntent>);

        await paymentIntent.processOrder(order);

        expect(order.data.stripePaymentIntent).to.eql({ id: paymentIntentId, status: 'processing' });

        assert.calledWithMatch(
          stubOf(stripe.paymentIntents.create),
          {
            currency: 'USD',
            amount: 10000,
            description: 'Recurring contribution',
            payment_method_types: ['us_bank_account'],
            payment_method: stripePaymentMethodId,
            customer: 'cus_test',
          },
          { stripeAccount: 'testUserName' },
        );

        assert.calledWithMatch(stubOf(stripe.paymentIntents.confirm), paymentIntentId, {
          stripeAccount: 'testUserName',
        });
      });

      it('throws error if create payment intent fails', async () => {
        const paymentIntentId = 'pi_test';
        sandbox.stub(stripe.paymentIntents, 'create').rejects(new Error('failed to create payment intent'));
        sandbox
          .stub(stripe.paymentIntents, 'confirm')
          .resolves({ id: paymentIntentId, status: 'processing' } as Stripe.Response<Stripe.PaymentIntent>);

        await expect(paymentIntent.processOrder(order)).to.eventually.rejectedWith(
          Error,
          'failed to create payment intent',
        );

        assert.calledWithMatch(
          stubOf(stripe.paymentIntents.create),
          {
            currency: 'USD',
            amount: 10000,
            description: 'Recurring contribution',
            payment_method_types: ['us_bank_account'],
            payment_method: stripePaymentMethodId,
            customer: 'cus_test',
          },
          { stripeAccount: 'testUserName' },
        );

        assert.notCalled(stubOf(stripe.paymentIntents.confirm));
      });

      it('throws error if confirm payment intent fails', async () => {
        const paymentIntentId = 'pi_test';
        sandbox
          .stub(stripe.paymentIntents, 'create')
          .resolves({ id: paymentIntentId } as Stripe.Response<Stripe.PaymentIntent>);
        sandbox.stub(stripe.paymentIntents, 'confirm').rejects(new Error('failed to confirm payment intent'));

        await expect(paymentIntent.processOrder(order)).to.eventually.rejectedWith(
          Error,
          'failed to confirm payment intent',
        );

        assert.calledWithMatch(
          stubOf(stripe.paymentIntents.create),
          {
            currency: 'USD',
            amount: 10000,
            description: 'Recurring contribution',
            payment_method_types: ['us_bank_account'],
            payment_method: stripePaymentMethodId,
            customer: 'cus_test',
          },
          { stripeAccount: 'testUserName' },
        );

        assert.calledWithMatch(stubOf(stripe.paymentIntents.confirm), paymentIntentId);
      });

      it('throws error if payment intent requires action after confirm', async () => {
        const paymentIntentId = 'pi_test';
        sandbox
          .stub(stripe.paymentIntents, 'create')
          .resolves({ id: paymentIntentId } as Stripe.Response<Stripe.PaymentIntent>);
        sandbox
          .stub(stripe.paymentIntents, 'confirm')
          .resolves({ id: paymentIntentId, status: 'requires_action' } as Stripe.Response<Stripe.PaymentIntent>);

        await expect(paymentIntent.processOrder(order)).to.eventually.rejectedWith(
          Error,
          'Error processing Stripe Payment Intent: Something went wrong with the payment, please contact support@opencollective.com.',
        );

        expect(order.data.stripePaymentIntent).to.eql({ id: paymentIntentId, status: 'requires_action' });

        assert.calledWithMatch(
          stubOf(stripe.paymentIntents.create),
          {
            currency: 'USD',
            amount: 10000,
            description: 'Recurring contribution',
            payment_method_types: ['us_bank_account'],
            payment_method: stripePaymentMethodId,
            customer: 'cus_test',
          },
          { stripeAccount: 'testUserName' },
        );

        assert.calledWithMatch(stubOf(stripe.paymentIntents.confirm), paymentIntentId);
      });
    });
  });
});
