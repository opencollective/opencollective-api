/* eslint-disable camelcase */

import { expect } from 'chai';
import type { SinonStub } from 'sinon';
import { assert, createSandbox } from 'sinon';
import Stripe from 'stripe';

import { Service } from '../../../../server/constants/connected-account';
import OrderStatuses from '../../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../server/constants/paymentMethods';
import PlatformConstants from '../../../../server/constants/platform';
import { BadRequest } from '../../../../server/graphql/errors';
import cache from '../../../../server/lib/cache';
import { executeOrder } from '../../../../server/lib/payments';
import * as SentryLib from '../../../../server/lib/sentry';
import { ErrorType, mapErrorToType } from '../../../../server/lib/sentry/metrics';
import stripe from '../../../../server/lib/stripe';
import type { Transaction } from '../../../../server/models';
import { Collective } from '../../../../server/models';
import * as common from '../../../../server/paymentProviders/stripe/common';
import creditcard from '../../../../server/paymentProviders/stripe/creditcard';
import {
  fakeCollective,
  fakeConnectedAccount,
  FakeOrder,
  fakeOrder,
  fakePaymentMethod,
  randStr,
} from '../../../test-helpers/fake-data';
import * as utils from '../../../utils';
/** `sandbox.stub(obj, key)` replaces the method: cast it back to the sinon stub for chaining. */
const stubOf = (fn: (...args: never[]) => unknown) => fn as SinonStub;

describe('server/paymentProviders/stripe/creditcard', () => {
  describe('#processOrder()', async () => {
    // Each test creates its own collective, host, payment method and order, so the database
    // only needs to be reset once, along with the platform collective that platform tips expect.
    before(async () => {
      await utils.resetTestDB();
      await fakeCollective({ id: PlatformConstants.PlatformCollectiveId });
    });
    let stripePaymentMethodId: string;

    const sandbox = createSandbox();
    afterEach(sandbox.restore);

    let collective: Collective, host, paymentMethod, order: FakeOrder;
    beforeEach(async () => {
      stripePaymentMethodId = randStr('pm_'); // Must be unique across payment methods
      const fromCollective = await fakeCollective();
      collective = await fakeCollective();
      host = collective.host;

      await fakeConnectedAccount({
        CollectiveId: collective.host.id,
        service: Service.STRIPE,
        username: 'acc_test',
        token: 'sk_test',
      });

      paymentMethod = await fakePaymentMethod({
        CollectiveId: fromCollective.id,
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        customerId: 'cus_test',
        token: 'tok_testtoken123456789012345',
        data: {
          stripePaymentMethodId,
        },
      });

      order = await fakeOrder({
        CreatedByUserId: fromCollective.CreatedByUserId,
        CollectiveId: collective.id,
        FromCollectiveId: fromCollective.id,
        PaymentMethodId: paymentMethod.id,
        totalAmount: 1000,
        currency: 'USD',
      });

      sandbox.stub(common, 'resolvePaymentMethodForOrder').resolves({
        id: stripePaymentMethodId,
        customer: 'cus_test',
      });
      sandbox
        .stub(stripe.paymentIntents, 'create')
        .resolves({ id: 'pi_test', status: 'requires_confirmation' } as Stripe.Response<Stripe.PaymentIntent>);
      sandbox.stub(stripe.paymentIntents, 'confirm').resolves({
        id: stripePaymentMethodId,
        status: 'succeeded',
        charges: {
          data: [{ id: 'ch_id', balance_transaction: 'txn_id' }],
        },
      } as unknown as Stripe.Response<Stripe.PaymentIntent>);

      sandbox.stub(stripe.balanceTransactions, 'retrieve').resolves({
        amount: 1100,
        currency: 'usd',
        fee: 0,
        fee_details: [],
      } as Stripe.Response<Stripe.BalanceTransaction>);
    });

    it('should process order correctly', async () => {
      await creditcard.processOrder(order);

      assert.calledWithMatch(
        stubOf(stripe.paymentIntents.create),
        {
          customer: 'cus_test',
          payment_method: stripePaymentMethodId,
        },
        {
          stripeAccount: 'acc_test',
        },
      );

      assert.calledWithMatch(
        stubOf(stripe.paymentIntents.confirm),
        'pi_test',
        { payment_method: stripePaymentMethodId },
        { stripeAccount: 'acc_test' },
      );
    });

    it('has tax information stored in transaction', async () => {
      await order.update({ taxAmount: 100 });

      const transaction = (await creditcard.processOrder(order)) as Transaction;
      expect(transaction.taxAmount).to.be.equal(-100);
    });

    describe('errors', () => {
      it('forwards card errors to the payer without reporting them to Sentry', async () => {
        const sentryStub = sandbox.stub(SentryLib, 'reportErrorToSentry');
        const message =
          "Your card's balance, credit limit, or transaction amount limit was exceeded. Contact your card issuer.";
        stubOf(stripe.paymentIntents.confirm).rejects(
          new Stripe.errors.StripeCardError({ type: 'card_error', message, code: 'card_declined' }),
        );

        await expect(creditcard.processOrder(order)).to.be.rejectedWith(message);
        assert.notCalled(sentryStub);
      });

      it('throws card errors as typed errors that keep the Stripe codes for the payment metrics', async () => {
        const message = 'Your card has insufficient funds. Use a different payment method to complete this purchase.';
        stubOf(stripe.paymentIntents.confirm).rejects(
          new Stripe.errors.StripeCardError({
            type: 'card_error',
            message,
            code: 'card_declined',
            decline_code: 'insufficient_funds',
          }),
        );

        const error = await creditcard.processOrder(order).catch(e => e);
        // The GraphQL Sentry plugin skips errors that have an `extensions.code`
        expect(error).to.be.instanceOf(BadRequest);
        expect(error.message).to.eq(message);
        expect(error.extensions.code).to.eq('BadRequest');
        expect(error).to.include({
          type: 'StripeCardError',
          code: 'card_declined',
          decline_code: 'insufficient_funds',
        });
        expect(mapErrorToType(error)).to.eq(ErrorType.INSUFFICIENT_FUNDS);
      });

      it('reports unknown non-card Stripe errors to Sentry', async () => {
        const sentryStub = sandbox.stub(SentryLib, 'reportErrorToSentry');
        stubOf(stripe.paymentIntents.confirm).rejects(
          new Stripe.errors.StripeAPIError({ type: 'api_error', message: 'Something unexpected happened' }),
        );

        await expect(creditcard.processOrder(order)).to.be.rejectedWith(common.UNKNOWN_ERROR_MSG);
        assert.calledOnce(sentryStub);
      });
    });

    describe('stored paymentIntent reuse', () => {
      it('reuses a stored paymentIntent whose amount and currency still match the order', async () => {
        await order.update({
          data: {
            stripePaymentIntent: { id: 'pi_stored', amount: 1000, currency: 'usd', status: 'requires_action' },
          },
        });
        stubOf(stripe.paymentIntents.confirm).resolves({
          id: 'pi_stored',
          status: 'succeeded',
          charges: { data: [{ id: 'ch_id', balance_transaction: 'txn_id' }] },
        });

        await creditcard.processOrder(order);

        assert.notCalled(stubOf(stripe.paymentIntents.create));
        assert.calledWithMatch(stubOf(stripe.paymentIntents.confirm), 'pi_stored');
      });

      it('finishes the contribution even if the paymentIntent cannot be archived', async () => {
        await order.update({
          data: {
            stripePaymentIntent: { id: 'pi_stored', amount: 1000, currency: 'usd', status: 'requires_action' },
          },
        });
        const sentryStub = sandbox.stub(SentryLib, 'reportErrorToSentry');
        const save = sandbox.stub(order, 'save').callThrough();
        save.onFirstCall().rejects(new Error('Connection error'));

        await executeOrder(order.createdByUser, order);

        assert.calledOnce(sentryStub);
        await order.reload();
        expect(order.status).to.equal(OrderStatuses.PAID);
        expect(order.data.stripePaymentIntent).to.not.exist;
        expect(order.data.previousStripePaymentIntents).to.have.length(1);
      });

      it('discards a stored paymentIntent whose amount no longer matches the order and creates a fresh one', async () => {
        await order.update({
          data: {
            stripePaymentIntent: { id: 'pi_stale', amount: 5000, currency: 'usd', status: 'requires_action' },
          },
        });

        await creditcard.processOrder(order);

        assert.calledWithMatch(
          stubOf(stripe.paymentIntents.create),
          { amount: 1000, currency: 'USD' },
          { stripeAccount: 'acc_test' },
        );
        assert.neverCalledWithMatch(stubOf(stripe.paymentIntents.confirm), 'pi_stale');
      });

      it('discards a stored paymentIntent whose currency no longer matches the order and creates a fresh one', async () => {
        await order.update({
          data: {
            stripePaymentIntent: { id: 'pi_stale', amount: 1000, currency: 'eur', status: 'requires_action' },
          },
        });

        await creditcard.processOrder(order);

        assert.calledWithMatch(
          stubOf(stripe.paymentIntents.create),
          { amount: 1000, currency: 'USD' },
          { stripeAccount: 'acc_test' },
        );
        assert.neverCalledWithMatch(stubOf(stripe.paymentIntents.confirm), 'pi_stale');
      });
    });

    describe('platform tips and host revenue share', () => {
      it('should collect the platform fee as application fee', async () => {
        stubOf(stripe.balanceTransactions.retrieve).resolves({
          amount: 1100,
          currency: 'usd',
          fee: 0,
          fee_details: [
            {
              type: 'application_fee',
              amount: 100,
              currency: 'usd',
              application: 'ca_',
              description: 'OpenCollective application fee',
            },
          ],
        });

        await order.update({ totalAmount: 1100, platformTipAmount: 100 });

        await creditcard.processOrder(order);

        assert.calledWithMatch(stubOf(stripe.paymentIntents.create), {
          amount: 1100,
          application_fee_amount: 100,
        });
      });

      it('should collect the host revenue share', async () => {
        await order.update({ totalAmount: 1000 });
        await collective.update({ hostFeePercent: 10 });
        await host.update({ plan: 'grow-plan-2021' });
        await cache.clear();

        await creditcard.processOrder(order);

        assert.calledWithMatch(stubOf(stripe.paymentIntents.create), {
          amount: 1000,
          application_fee_amount: 1000 * 0.1 * 0.15,
        });
      });

      it('should process orders correctly with zero decimal currencies', async () => {
        await order.update({
          totalAmount: 25000,
          currency: 'JPY',
          platformTipAmount: 5000,
        });

        stubOf(stripe.balanceTransactions.retrieve).resolves({
          amount: 250,
          currency: 'jpy',
          fee: 0,
          fee_details: [
            {
              type: 'application_fee',
              amount: 50,
              currency: 'jpy',
              application: 'ca_',
              description: 'OpenCollective application fee',
            },
          ],
        });

        await creditcard.processOrder(order);

        assert.calledWithMatch(stubOf(stripe.paymentIntents.create), {
          currency: 'JPY',
          amount: 250,
          application_fee_amount: 50,
        });
      });

      it('should work with custom stripeHostFeeSharePercent', async () => {
        await order.update({ totalAmount: 1000 });
        await collective.update({ hostFeePercent: 10 });
        await host.update({ plan: 'grow-plan-2021', data: { plan: { stripeHostFeeSharePercent: 20 } } });
        await cache.clear();

        await creditcard.processOrder(order);

        assert.calledWithMatch(stubOf(stripe.paymentIntents.create), {
          amount: 1000,
          application_fee_amount: 1000 * 0.1 * 0.2,
        });
      });

      it('should work with stripeHostFeeSharePercent = 0', async () => {
        await order.update({ totalAmount: 1000 });
        await collective.update({ hostFeePercent: 10, platformFeePercent: 0 });
        await host.update({ plan: 'grow-plan-2021', data: { plan: { stripeHostFeeSharePercent: 0 } } });
        await cache.clear();

        await creditcard.processOrder(order);

        assert.calledWithMatch(stubOf(stripe.paymentIntents.create), {
          amount: 1000,
          application_fee_amount: undefined,
        });
      });

      it('should collect both', async () => {
        await collective.update({ hostFeePercent: 10 });
        await host.update({ plan: 'grow-plan-2021' });
        await cache.clear();

        await order.update({ totalAmount: 1100, platformTipAmount: 100 });

        stubOf(stripe.balanceTransactions.retrieve).resolves({
          amount: 1100,
          currency: 'usd',
          fee: 0,
          fee_details: [
            {
              type: 'application_fee',
              amount: 115,
              currency: 'usd',
              application: 'ca_',
              description: 'OpenCollective application fee',
            },
          ],
        });

        await creditcard.processOrder(order);

        assert.calledWithMatch(stubOf(stripe.paymentIntents.create), {
          amount: 1100,
          application_fee_amount: 1000 * 0.1 * 0.15 + 100,
        });
      });

      it('should create a debt for platform tip and share if currency does not support application_fee', async () => {
        await order.update({ currency: 'BRL', totalAmount: 1100, platformTipAmount: 100 });
        await collective.update({ hostFeePercent: 10 });
        await host.update({ currency: 'BRL', plan: 'grow-plan-2021' });
        await cache.clear();

        stubOf(stripe.balanceTransactions.retrieve).resolves({
          amount: 1100,
          currency: 'BRL',
          fee_details: [],
        });

        await creditcard.processOrder(order);

        assert.calledWithMatch(stubOf(stripe.paymentIntents.create), {
          amount: 1100,
          application_fee_amount: undefined,
        });

        const transactions = await order.getTransactions();
        expect(transactions.filter(t => t.kind === 'HOST_FEE_SHARE_DEBT')).to.have.lengthOf(2);
        expect(transactions.filter(t => t.kind === 'PLATFORM_TIP_DEBT')).to.have.lengthOf(2);
      });

      it('should consider platform tip eligibility', async () => {
        await order.update({ currency: 'USD', totalAmount: 1000, platformTipAmount: 0, platformTipEligible: true });
        await collective.update({ hostFeePercent: 10 });
        await host.update({ currency: 'USD', plan: 'grow-plan-2021' });
        await cache.clear();

        stubOf(stripe.balanceTransactions.retrieve).resolves({
          amount: 1000,
          currency: 'USD',
          fee_details: [],
        });

        await creditcard.processOrder(order);

        assert.calledWithMatch(stubOf(stripe.paymentIntents.create), {
          amount: 1000,
          application_fee_amount: undefined,
        });

        const transactions = await order.getTransactions();
        expect(transactions.filter(t => t.kind === 'HOST_FEE_SHARE')).to.have.lengthOf(0);
      });
    });
  });
});
