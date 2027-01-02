/* eslint-disable camelcase */
import { expect } from 'chai';
import config from 'config';
import { GraphQLError } from 'graphql';
import { createSandbox } from 'sinon';

import OrderStatuses from '../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../server/constants/paymentMethods';
import PlatformConstants from '../../server/constants/platform';
import { idEncode, IDENTIFIER_TYPES } from '../../server/graphql/v2/identifiers';
import stripe from '../../server/lib/stripe';
import { ConnectedAccount, Order, User } from '../../server/models';
import * as StripeCommon from '../../server/paymentProviders/stripe/common';
import { stripePaymentIntentSucceeded } from '../../server/paymentProviders/stripe/webhook';
import {
  fakeActiveHost,
  fakeCollective,
  fakeOrganization,
  fakePaymentMethod,
  fakeUser,
  randStr,
} from '../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../utils';

describe('stripe', () => {
  describe('payment intent flow', async () => {
    let sandbox, user: User;
    let makeContribution: (
      orderData?: any,
      user?: User,
    ) => Promise<{
      errors?: readonly GraphQLError[];
      data?: { createOrder: { order: { legacyId: number; status: string } } };
    }>;
    let fakePaymentIntentSucceeded: () => void;

    beforeEach(async () => {
      await resetTestDB();
      await fakeOrganization({
        id: PlatformConstants.PlatformCollectiveId,
        slug: randStr('platform-'),
      });
      const host = await fakeActiveHost();
      await ConnectedAccount.create({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        token: 'abc',
        CollectiveId: host.id,
        username: 'stripeAccount',
      });
      const collective = await fakeCollective({
        HostCollectiveId: host.id,
      });
      user = await fakeUser();

      const stripePaymentIntentOrderData = {
        frequency: 'ONETIME',
        paymentMethod: {
          service: 'STRIPE',
          newType: 'PAYMENT_INTENT',
          stripePaymentIntentId: randStr('payment-intent-id-'),
        },
        amount: {
          valueInCents: 5000,
        },
        fromAccount: { legacyId: user.CollectiveId },
        toAccount: { legacyId: collective.id },
      };

      sandbox = createSandbox();

      let paymentIntent;
      sandbox.stub(stripe.paymentIntents, 'update').callsFake((id, params, options) => {
        paymentIntent = { id, ...params, ...options };
        return paymentIntent;
      });
      sandbox.stub(stripe.customers, 'create').callsFake(() => ({ id: randStr('cus_fake') }));

      let paymentMethod;
      sandbox.stub(stripe.paymentMethods, 'retrieve').callsFake((id, options) => {
        paymentMethod = {
          id,
          type: 'card',
          card: {
            brand: 'visa',
            country: 'US',
            exp_year: 2050,
            exp_month: 10,
            fingerprint: randStr('stripe-pm-fingerprint-'),
          },
          ...options,
        };
        return paymentMethod;
      });

      let balanceTransaction;
      sandbox.stub(stripe.balanceTransactions, 'retrieve').callsFake((id, options) => {
        balanceTransaction = { id, currency: 'usd', amount: 5000, fee: 0, fee_details: [], ...options };
        return balanceTransaction;
      });

      makeContribution = (orderData = {}, remoteUser = user) => {
        return graphqlQueryV2(
          `
            mutation CreateOrder($order: OrderCreateInput!) {
                createOrder(order: $order) {
                    order {
                        legacyId
                        status
                        transactions {
                            id
                        }
                    }
                }
            }
            `,
          {
            order: { ...stripePaymentIntentOrderData, ...orderData },
          },
          remoteUser,
        );
      };

      fakePaymentIntentSucceeded = async (stripePaymentIntent = paymentIntent) => {
        const stripeChargeId = randStr('stripe-charge-id-');
        const stripePaymentMethodId = randStr('stripe-payment-method-id-');
        const stripeBalanceTransactionId = randStr('stripe-balance-transaction-id-');
        await stripePaymentIntentSucceeded({
          account: stripePaymentIntent.stripeAccount,
          data: {
            object: {
              ...stripePaymentIntent,
              metadata: { to: `${config.host.website}/${collective.slug}` },
              charges: {
                data: [
                  {
                    id: stripeChargeId,
                    balance_transaction: stripeBalanceTransactionId,
                  },
                ],
              },
              payment_method: {
                id: stripePaymentMethodId,
              },
            },
          },
        } as any);
      };
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('handles credit card payment successfuly', async () => {
      const result = await makeContribution();
      result.errors && console.error(result.errors);
      const orderId = result.data.createOrder.order.legacyId;
      const order = await Order.findByPk(orderId);
      expect(order).to.exist;
      expect(order.status).to.eql(OrderStatuses.NEW);

      await fakePaymentIntentSucceeded();

      await order.reload();
      expect(order.status).to.eql(OrderStatuses.PAID);
      expect(order.getTransactions()).to.eventually.have.length(4);
    });

    it('cannot reuse previously used payment intent id', async () => {
      let result = await makeContribution();
      const orderId = result.data.createOrder.order.legacyId;
      const order = await Order.findByPk(orderId);
      expect(order).to.exist;
      expect(order.status).to.eql(OrderStatuses.NEW);

      // try createOrderAgain
      result = await makeContribution();
      expect(result.errors).to.have.length(1);
      expect(result.errors[0].message).to.eql('Payment intent already used for another order');
    });

    it('also checks the payment intent of the saved bank accounts', async () => {
      const stripePaymentIntentId = randStr('payment-intent-id-');
      const contributeWithBankAccount = async (contributor: User) => {
        const bankAccount = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.US_BANK_ACCOUNT,
          CollectiveId: contributor.CollectiveId,
          saved: true,
        });
        const id = idEncode(bankAccount.id, IDENTIFIER_TYPES.PAYMENT_METHOD);
        return makeContribution(
          { fromAccount: { legacyId: contributor.CollectiveId }, paymentMethod: { id, stripePaymentIntentId } },
          contributor,
        );
      };

      const firstResult = await contributeWithBankAccount(user);
      expect(firstResult.errors).to.not.exist;

      const result = await contributeWithBankAccount(await fakeUser());
      expect(result.errors).to.have.length(1);
      expect(result.errors[0].message).to.eql('Payment intent already used for another order');
    });

    it('does not keep the payment intent id sent with a payment method that makes its own payment intent', async () => {
      sandbox.stub(StripeCommon, 'resolvePaymentMethodForOrder').resolves({ id: randStr('pm_'), customer: 'cus_test' });
      sandbox.stub(stripe.paymentIntents, 'create').rejects(new Error('Payment declined'));
      const stripePaymentIntentId = randStr('payment-intent-id-');

      for (const type of [PAYMENT_METHOD_TYPE.CREDITCARD, PAYMENT_METHOD_TYPE.BACS_DEBIT]) {
        const savedPaymentMethod = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type,
          CollectiveId: user.CollectiveId,
          data: { fingerprint: randStr('fingerprint-') },
          saved: true,
        });
        const paymentMethod = { id: idEncode(savedPaymentMethod.id, IDENTIFIER_TYPES.PAYMENT_METHOD) };
        const result = await makeContribution({ paymentMethod: { ...paymentMethod, stripePaymentIntentId } });
        expect(result.errors).to.have.length(1);

        const order = await Order.findOne({ order: [['id', 'DESC']] });
        expect(order.status).to.equal(OrderStatuses.ERROR);
        expect(order.data.stripePaymentIntent).to.not.exist;
      }
    });
  });
});
