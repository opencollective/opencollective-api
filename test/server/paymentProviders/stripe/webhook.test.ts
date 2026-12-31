/* eslint-disable camelcase */

import * as Sentry from '@sentry/node';
import { expect } from 'chai';
import config from 'config';
import { cloneDeep, has, set } from 'lodash';
import sinon, { assert, createSandbox, type SinonSandbox, type SinonSpy, type SinonStub } from 'sinon';
import Stripe from 'stripe';

import { run as runBatchSubscriptionsUpdate } from '../../../../cron/10mn/00-handle-batch-subscriptions-update';
import ActivityTypes from '../../../../server/constants/activities';
import { Service } from '../../../../server/constants/connected-account';
import ExpenseStatuses from '../../../../server/constants/expense-status';
import ExpenseType from '../../../../server/constants/expense-type';
import FEATURE from '../../../../server/constants/feature';
import OrderStatuses from '../../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../server/constants/paymentMethods';
import { TransactionKind } from '../../../../server/constants/transaction-kind';
import * as applyContributionAccountingCategoryRules from '../../../../server/lib/accounting/categorization/contribution-rules';
import * as libPayments from '../../../../server/lib/payments';
import { MAX_RETRIES } from '../../../../server/lib/recurring-contributions';
import * as SentryLib from '../../../../server/lib/sentry';
import stripe from '../../../../server/lib/stripe';
import * as transactions from '../../../../server/lib/transactions';
import models, { Collective, Expense, PaymentMethod, Transaction, User } from '../../../../server/models';
import { PayoutMethodTypes } from '../../../../server/models/PayoutMethod';
import * as common from '../../../../server/paymentProviders/stripe/common';
import creditcard from '../../../../server/paymentProviders/stripe/creditcard';
import * as webhook from '../../../../server/paymentProviders/stripe/webhook';
import stripeMocks from '../../../mocks/stripe';
import {
  fakeActiveHost,
  fakeCollective,
  fakeConnectedAccount,
  fakeExpense,
  FakeOrder,
  fakeOrder,
  fakePaymentMethod,
  fakePayoutMethod,
  fakeSubscription,
  fakeTransaction,
  fakeUser,
  randStr,
} from '../../../test-helpers/fake-data';
import * as utils from '../../../utils';
/** `sandbox.stub(obj, key)` replaces the method: cast it back to the sinon stub for chaining. */
type PaymentIntentEvent = Stripe.Event & {
  data: { object: Stripe.PaymentIntent & { charges: { data: Stripe.Charge[] } } };
};

const stubOf = (fn: (...args: never[]) => unknown) => fn as SinonStub;

describe('webhook', () => {
  let sandbox: SinonSandbox, metricsCountStub: SinonStub;

  beforeEach(async function () {
    // `webhook()` tests reject invalid bodies before touching the DB: no need to reset it
    if (this.currentTest?.parent?.title !== 'webhook()') {
      await utils.resetTestDB();
      await utils.seedDefaultVendors();
    }
    sandbox = createSandbox();
    sandbox.stub(config, 'sentry').value({ dsn: 'https://sentry.io/123' });
    metricsCountStub = sandbox.stub(Sentry.metrics, 'count');
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('webhook()', () => {
    for (const body of [undefined, null, {}, 'not-json', { livemode: true }, { type: 123, livemode: true }]) {
      it(`rejects requests with an invalid body (${JSON.stringify(body)})`, async () => {
        let error: Error | undefined;
        try {
          await webhook.webhook({ body, headers: {} } as any); // eslint-disable-line @typescript-eslint/no-explicit-any
        } catch (e) {
          error = e as Error;
        }
        expect(error).to.exist;
        expect(error!.message).to.equal('Source of event not recognized');
      });
    }
  });

  describe('chargeDisputeCreated()', () => {
    let order: FakeOrder, user: User;

    beforeEach(async () => {
      const paymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
      });
      user = await fakeUser();
      order = await fakeOrder(
        {
          CreatedByUserId: user.id,
          totalAmount: 10,
          PaymentMethodId: paymentMethod.id,
        },
        { withSubscription: true },
      );
      const tx = await fakeTransaction(
        {
          CreatedByUserId: user.id,
          FromCollectiveId: order.FromCollectiveId,
          CollectiveId: order.CollectiveId,
          OrderId: order.id,
          amount: 10,
          data: {
            charge: { id: (stripeMocks.webhook_dispute_created.data.object as Stripe.Dispute).charge } as Stripe.Charge,
          },
        },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        {
          CreatedByUserId: user.id,
          OrderId: order.id,
          TransactionGroup: tx.TransactionGroup,
          amount: 5,
        },
        { createDoubleEntry: true },
      );

      await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
    });

    it('limits Orders for User account', async () => {
      await user.reload();
      expect(user.data.features![FEATURE.ORDER]).to.eq(false);
    });

    it('disputes all Transactions connected to the charge, except the debit of the payer', async () => {
      const transactions = await order.getTransactions();
      expect(transactions).to.have.lengthOf(4);
      const undisputed = transactions.filter(tx => !tx.isDisputed);
      expect(undisputed.map(tx => [tx.type, tx.CollectiveId])).to.eql([['DEBIT', order.FromCollectiveId]]);
    });

    it('disputes the Order connected to the charge', async () => {
      await order.reload();
      expect(order.status).to.eql(OrderStatuses.DISPUTED);
    });

    it('deactivates the Subscription connected to the charge', async () => {
      const subscription = await order.getSubscription();
      expect(subscription.isActive).to.eql(false);
    });
  });

  describe('chargeDisputeClosed()', () => {
    let order: FakeOrder, user: User, paymentMethod: PaymentMethod, collective: Collective;

    beforeEach(async () => {
      collective = await fakeCollective({ hasMoneyManagement: true });
      paymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
      });
      user = await fakeUser();
      order = await fakeOrder(
        {
          CreatedByUserId: user.id,
          totalAmount: 10,
          PaymentMethodId: paymentMethod.id,
        },
        { withSubscription: true },
      );
      const tx = await fakeTransaction(
        {
          CreatedByUserId: user.id,
          OrderId: order.id,
          HostCollectiveId: collective.id,
          amount: 10,
          kind: TransactionKind.CONTRIBUTION,
          data: {
            charge: { id: (stripeMocks.webhook_dispute_created.data.object as Stripe.Dispute).charge } as Stripe.Charge,
          },
        },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        {
          CreatedByUserId: user.id,
          OrderId: order.id,
          TransactionGroup: tx.TransactionGroup,
          amount: 5,
        },
        { createDoubleEntry: true },
      );
    });

    describe('the dispute was won and is not fraud', () => {
      it('un-disputes all Transactions connected to the charge', async () => {
        await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
        await webhook.chargeDisputeClosed(stripeMocks.webhook_dispute_won);

        const transactions = await order.getTransactions();
        expect(transactions.map(tx => tx.isDisputed)).to.not.include(true);
      });

      describe('when the Order has a Subscription', () => {
        it('leave Order as CANCELLED', async () => {
          await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
          await webhook.chargeDisputeClosed(stripeMocks.webhook_dispute_won);

          await order.reload();
          expect(order.status).to.eql(OrderStatuses.CANCELLED);
        });

        it('does not reactivates the Subscription', async () => {
          await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
          await webhook.chargeDisputeClosed(stripeMocks.webhook_dispute_won);

          const subscription = await order.getSubscription();
          expect(subscription.isActive).to.eql(false);
        });
      });

      describe('when the Order does not have a Subscription', () => {
        it('resets the Order connected to the charge to PAID', async () => {
          await order.update({ SubscriptionId: null as unknown as number });
          await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
          await webhook.chargeDisputeClosed(stripeMocks.webhook_dispute_won);

          await order.reload();
          expect(order.status).to.eql(OrderStatuses.PAID);
        });

        for (const previousStatus of [
          OrderStatuses.REFUNDED,
          OrderStatuses.CANCELLED,
          OrderStatuses.REJECTED,
          OrderStatuses.EXPIRED,
        ]) {
          it(`restores an Order that was already ${previousStatus} instead of reviving it as PAID`, async () => {
            await order.update({ SubscriptionId: null as unknown as number, status: previousStatus });
            await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
            // A redelivered event must not overwrite the saved status with DISPUTED
            await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);

            // The open dispute stays visible through the DISPUTED status
            await order.reload();
            expect(order.status).to.eql(OrderStatuses.DISPUTED);
            expect(order.data.statusBeforeDispute).to.eql(previousStatus);
            expect(await user.hasDisputedOrders()).to.be.true;

            await webhook.chargeDisputeClosed(stripeMocks.webhook_dispute_won);
            await order.reload();
            expect(order.status).to.eql(previousStatus);
            expect(order.data.statusBeforeDispute).to.be.undefined;
          });
        }
      });

      describe('when the User has other disputed Orders', () => {
        it('does not remove the Order limit from the User', async () => {
          await fakeOrder(
            {
              CreatedByUserId: user.id,
              totalAmount: 20,
              PaymentMethodId: paymentMethod.id,
              status: OrderStatuses.DISPUTED,
            },
            { withSubscription: true },
          );
          await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
          await webhook.chargeDisputeClosed(stripeMocks.webhook_dispute_won);

          await user.reload();
          expect(user.data.features![FEATURE.ORDER]).to.eq(false);
        });
      });

      describe('when the User does not have other disputed Orders', () => {
        it('removes the Order limit from the User', async () => {
          await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
          await webhook.chargeDisputeClosed(stripeMocks.webhook_dispute_won);

          await user.reload();
          expect(user.data.features![FEATURE.ORDER]).to.eq(true);
        });
      });
    });

    describe('the dispute was lost and is fraud', () => {
      it('creates a refund transaction for the fraudulent transaction', async () => {
        await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
        await webhook.chargeDisputeClosed(stripeMocks.webhook_dispute_lost);

        const transactions = await order.getTransactions();
        const refundTransactions = transactions.filter(tx => tx.isRefund === true);
        expect(refundTransactions.length).to.eql(2);
      });

      describe('when the Order has a Subscription', () => {
        it('resets the Order connected to the charge to CANCELLED', async () => {
          await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
          await webhook.chargeDisputeClosed(stripeMocks.webhook_dispute_lost);

          await order.reload();
          expect(order.status).to.eql(OrderStatuses.CANCELLED);
        });
      });

      describe('when the Order does not have a Subscription', () => {
        it('resets the Order connected to the charge to REFUNDED', async () => {
          await order.update({ SubscriptionId: null as unknown as number });
          await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
          await webhook.chargeDisputeClosed(stripeMocks.webhook_dispute_lost);

          await order.reload();
          expect(order.status).to.eql(OrderStatuses.REFUNDED);
        });

        it('restores an Order that was already REJECTED instead of marking it REFUNDED', async () => {
          await order.update({ SubscriptionId: null as unknown as number, status: OrderStatuses.REJECTED });
          await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
          await webhook.chargeDisputeClosed(stripeMocks.webhook_dispute_lost);

          await order.reload();
          expect(order.status).to.eql(OrderStatuses.REJECTED);
        });

        for (const previousStatus of [OrderStatuses.CANCELLED, OrderStatuses.EXPIRED]) {
          it(`marks an Order that was ${previousStatus} as REFUNDED, since the lost dispute refunds it`, async () => {
            await order.update({ SubscriptionId: null as unknown as number, status: previousStatus });
            await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
            await webhook.chargeDisputeClosed(stripeMocks.webhook_dispute_lost);

            await order.reload();
            expect(order.status).to.eql(OrderStatuses.REFUNDED);
            expect(order.data.statusBeforeDispute).to.be.undefined;
            const transactions = await order.getTransactions();
            expect(transactions.filter(tx => tx.isRefund).length).to.eql(2);
          });
        }
      });
    });

    describe('the dispute was an inquiry closed without escalating (warning_closed)', () => {
      const inquiryClosed = () => {
        const event = cloneDeep(stripeMocks.webhook_dispute_created) as Stripe.Event;
        event.type = 'charge.dispute.closed';
        (event.data.object as Stripe.Dispute).status = 'warning_closed';
        return event;
      };

      it('un-disputes the Order and its Transactions, and lifts the Order limit', async () => {
        await order.update({ SubscriptionId: null as unknown as number });
        await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
        await webhook.chargeDisputeClosed(inquiryClosed());

        await order.reload();
        expect(order.status).to.eql(OrderStatuses.PAID);
        const transactions = await order.getTransactions();
        expect(transactions.map(tx => tx.isDisputed)).to.not.include(true);
        await user.reload();
        expect(await user.hasDisputedOrders()).to.be.false;
        expect(user.data.features![FEATURE.ORDER]).to.eq(true);
      });
    });

    describe('when another charge of the same recurring Order is still disputed', () => {
      const forCharge = (event: Stripe.Event, chargeId: string, disputeId: string) => {
        const result = cloneDeep(event);
        (result.data.object as Stripe.Dispute).charge = chargeId;
        (result.data.object as Stripe.Dispute).id = disputeId;
        return result;
      };

      for (const [status, closedEvent] of [
        ['won', stripeMocks.webhook_dispute_won],
        ['lost', stripeMocks.webhook_dispute_lost],
      ] as const) {
        it(`keeps the Order limit when the first dispute is ${status}`, async () => {
          await fakeTransaction(
            {
              CreatedByUserId: user.id,
              OrderId: order.id,
              HostCollectiveId: collective.id,
              amount: 10,
              kind: TransactionKind.CONTRIBUTION,
              data: { charge: { id: 'ch_second_month' } as Stripe.Charge },
            },
            { createDoubleEntry: true },
          );
          const firstCharge = (stripeMocks.webhook_dispute_created.data.object as Stripe.Dispute).charge as string;
          await webhook.chargeDisputeCreated(forCharge(stripeMocks.webhook_dispute_created, firstCharge, 'dp_first'));
          await webhook.chargeDisputeCreated(
            forCharge(stripeMocks.webhook_dispute_created, 'ch_second_month', 'dp_second'),
          );
          await webhook.chargeDisputeClosed(forCharge(closedEvent, firstCharge, 'dp_first'));

          const stillDisputed = await order.getTransactions({ where: { isDisputed: true } });
          expect(stillDisputed).to.have.length(2);
          await user.reload();
          expect(user.data.features![FEATURE.ORDER]).to.eq(false);

          await webhook.chargeDisputeClosed(forCharge(closedEvent, 'ch_second_month', 'dp_second'));
          await user.reload();
          expect(user.data.features![FEATURE.ORDER]).to.eq(true);
        });
      }
    });

    it('creates a dispute fee DEBIT transaction for the host collective whenever a fee is charged', async () => {
      await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
      await webhook.chargeDisputeClosed(stripeMocks.webhook_dispute_lost);

      const transactions = await order.getTransactions();
      const disputeFeeTransaction = transactions.find(
        tx => tx.kind === 'PAYMENT_PROCESSOR_DISPUTE_FEE' && tx.type === 'DEBIT',
      );
      expect(disputeFeeTransaction!.amount).to.eql(-1500);
    });

    describe('when the event is delivered several times at the same time', () => {
      const getDisputeTransactions = async () => {
        const transactions = await order.getTransactions();
        return {
          fees: transactions.filter(
            tx => tx.kind === TransactionKind.PAYMENT_PROCESSOR_DISPUTE_FEE && tx.type === 'DEBIT',
          ),
          refunds: transactions.filter(tx => tx.isRefund && tx.kind === TransactionKind.CONTRIBUTION),
        };
      };

      it('records the dispute fee only once when the dispute was won', async () => {
        await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
        const results = await Promise.allSettled(
          [1, 2, 3].map(() => webhook.chargeDisputeClosed(stripeMocks.webhook_dispute_won)),
        );

        expect(results.map(result => result.status)).to.deep.eq(['fulfilled', 'fulfilled', 'fulfilled']);
        const { fees, refunds } = await getDisputeTransactions();
        expect(fees).to.have.length(1);
        expect(refunds).to.have.length(0);
        await order.reload();
        expect(order.data.lockedAt).to.not.exist;
      });

      it('records the refund and the dispute fee only once when the dispute was lost', async () => {
        await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
        const results = await Promise.allSettled(
          [1, 2, 3].map(() => webhook.chargeDisputeClosed(stripeMocks.webhook_dispute_lost)),
        );

        expect(results.map(result => result.status)).to.deep.eq(['fulfilled', 'fulfilled', 'fulfilled']);
        const { fees, refunds } = await getDisputeTransactions();
        expect(fees).to.have.length(1);
        expect(refunds).to.have.length(2); // One CREDIT/DEBIT pair
        await order.reload();
        expect(order.status).to.eq(OrderStatuses.CANCELLED);
        expect(order.data.lockedAt).to.not.exist;
      });

      it('does not refund again a charge refunded while the event waited for the contribution', async () => {
        await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
        const chargeId = (stripeMocks.webhook_dispute_lost.data.object as Stripe.Dispute).charge as string;
        const chargeTransaction = await models.Transaction.findOne({
          where: { OrderId: order.id, type: 'CREDIT', data: { charge: { id: chargeId } } },
        });

        // Refund the charge after the event loaded it, before it locks the contribution
        const lockSandbox = createSandbox();
        try {
          const originalLock = models.Order.prototype.lock;
          const lock = lockSandbox.stub(models.Order.prototype, 'lock').callsFake(async function (this, ...args) {
            await libPayments.createRefundTransaction(chargeTransaction!, 0, null, null);
            return originalLock.apply(this, args);
          });

          await webhook.chargeDisputeClosed(stripeMocks.webhook_dispute_lost);
          expect(lock.callCount).to.eq(1);
        } finally {
          lockSandbox.restore();
        }

        const { fees, refunds } = await getDisputeTransactions();
        expect(fees).to.have.length(1);
        expect(refunds).to.have.length(2); // Only the refund made while waiting
        await order.reload();
        expect(order.status).to.eq(OrderStatuses.CANCELLED);
        expect(order.data.lockedAt).to.not.exist;
      });

      it('closes an inquiry without a dispute fee only once', async () => {
        await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
        const event = cloneDeep(stripeMocks.webhook_dispute_created) as Stripe.Event;
        event.type = 'charge.dispute.closed';
        (event.data.object as Stripe.Dispute).status = 'warning_closed';

        const results = await Promise.allSettled([1, 2, 3].map(() => webhook.chargeDisputeClosed(event)));

        expect(results.map(result => result.status)).to.deep.eq(['fulfilled', 'fulfilled', 'fulfilled']);
        const activities = await models.Activity.count({
          where: { type: ActivityTypes.ORDER_DISPUTE_CLOSED, OrderId: order.id },
        });
        expect(activities).to.eq(1);
      });
    });

    it('converts the dispute fee from Stripe units for zero-decimal currencies', async () => {
      const chargeId = randStr('ch_');
      const host = await fakeActiveHost({ currency: 'JPY' });
      const collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'JPY' });
      const jpyOrder = await fakeOrder({
        CreatedByUserId: user.id,
        CollectiveId: collective.id,
        totalAmount: 1000000,
        currency: 'JPY',
        PaymentMethodId: paymentMethod.id,
      });
      await fakeTransaction(
        {
          CreatedByUserId: user.id,
          OrderId: jpyOrder.id,
          CollectiveId: collective.id,
          HostCollectiveId: host.id,
          amount: 1000000,
          currency: 'JPY',
          hostCurrency: 'JPY',
          kind: TransactionKind.CONTRIBUTION,
          data: { charge: { id: chargeId } as Stripe.Charge },
        },
        { createDoubleEntry: true },
      );

      const createdEvent = cloneDeep(stripeMocks.webhook_dispute_created);
      (createdEvent.data.object as Stripe.Dispute).charge = chargeId;
      const closedEvent = cloneDeep(stripeMocks.webhook_dispute_lost);
      const dispute = closedEvent.data.object as Stripe.Dispute;
      dispute.charge = chargeId;
      dispute.currency = 'jpy';
      dispute.amount = 10000;
      dispute.balance_transactions[0].fee_details[0].currency = 'jpy';
      dispute.balance_transactions[0].fee_details[0].amount = 1500; // ¥1500: Stripe sends zero-decimal amounts unscaled

      await webhook.chargeDisputeCreated(createdEvent);
      await webhook.chargeDisputeClosed(closedEvent);

      const transactions = await jpyOrder.getTransactions();
      const disputeFeeTransaction = transactions.find(
        tx => tx.kind === 'PAYMENT_PROCESSOR_DISPUTE_FEE' && tx.type === 'DEBIT',
      );
      expect(disputeFeeTransaction!.currency).to.eql('JPY');
      expect(disputeFeeTransaction!.amount).to.eql(-150000);
      expect(disputeFeeTransaction!.amountInHostCurrency).to.eql(-150000);
    });

    describe('when Stripe did not charge a dispute fee', () => {
      const withoutDisputeFee = (event: Stripe.Event, balanceTransactions?: Stripe.BalanceTransaction[]) => {
        const result = cloneDeep(event);
        const dispute = result.data.object as Stripe.Dispute;
        dispute.balance_transactions =
          balanceTransactions ?? dispute.balance_transactions.map(tx => ({ ...tx, fee: 0, fee_details: [] }));
        return result;
      };

      const cases: [string, Stripe.BalanceTransaction[] | undefined][] = [
        ['without a "Dispute fee" entry', undefined],
        ['without balance transactions', []],
      ];
      for (const [label, balanceTransactions] of cases) {
        describe(label, () => {
          it('un-disputes all Transactions and lifts the Order limit when the dispute was won', async () => {
            await order.update({ SubscriptionId: null as unknown as number });
            await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
            await webhook.chargeDisputeClosed(withoutDisputeFee(stripeMocks.webhook_dispute_won, balanceTransactions));

            await order.reload();
            expect(order.status).to.eql(OrderStatuses.PAID);
            const transactions = await order.getTransactions();
            expect(transactions.map(tx => tx.isDisputed)).to.not.include(true);
            expect(transactions.some(tx => tx.kind === TransactionKind.PAYMENT_PROCESSOR_DISPUTE_FEE)).to.be.false;
            await user.reload();
            expect(user.data.features![FEATURE.ORDER]).to.eq(true);
          });

          it('un-disputes all Transactions when the dispute was lost', async () => {
            await order.update({ SubscriptionId: null as unknown as number });
            await webhook.chargeDisputeCreated(stripeMocks.webhook_dispute_created);
            await webhook.chargeDisputeClosed(withoutDisputeFee(stripeMocks.webhook_dispute_lost, balanceTransactions));

            await order.reload();
            expect(order.status).to.eql(OrderStatuses.REFUNDED);
            const transactions = await order.getTransactions();
            expect(transactions.map(tx => tx.isDisputed)).to.not.include(true);
            expect(transactions.some(tx => tx.kind === TransactionKind.PAYMENT_PROCESSOR_DISPUTE_FEE)).to.be.false;
          });
        });
      }
    });
  });

  describe('reviewOpened()', () => {
    let order: FakeOrder, user;

    beforeEach(async () => {
      const paymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
      });
      user = await fakeUser();
      order = await fakeOrder(
        {
          CreatedByUserId: user.id,
          totalAmount: 10,
          PaymentMethodId: paymentMethod.id,
        },
        { withSubscription: true },
      );
      const tx = await fakeTransaction(
        {
          CreatedByUserId: user.id,
          OrderId: order.id,
          amount: 10,
          data: {
            charge: {
              payment_intent: (stripeMocks.webhook_review_opened.data.object as Stripe.Review).payment_intent,
            } as Stripe.Charge,
          },
        },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        {
          CreatedByUserId: user.id,
          OrderId: order.id,
          TransactionGroup: tx.TransactionGroup,
          amount: 5,
        },
        { createDoubleEntry: true },
      );

      await webhook.reviewOpened(stripeMocks.webhook_review_opened);
    });

    it('updates isInReview status of all Transactions connected to the charge', async () => {
      const transactions = await order.getTransactions();
      expect(transactions.map(tx => tx.isInReview)).to.eql([true, true, true, true]);
    });

    it('changes status to IN_REVIEW of the Order connected to the charge', async () => {
      await order.reload();
      expect(order.status).to.eql(OrderStatuses.IN_REVIEW);
    });

    it('deactivates the Subscription connected to the charge', async () => {
      const subscription = await order.getSubscription();
      expect(subscription.isActive).to.eql(false);
    });
  });

  describe('reviewClosed()', () => {
    let order: FakeOrder, user: User, chargeTransaction: Transaction;

    beforeEach(async () => {
      const paymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
      });
      user = await fakeUser();
      order = await fakeOrder(
        {
          CreatedByUserId: user.id,
          totalAmount: 10,
          PaymentMethodId: paymentMethod.id,
        },
        { withSubscription: true },
      );
      chargeTransaction = await fakeTransaction(
        {
          CreatedByUserId: user.id,
          OrderId: order.id,
          amount: 10,
          data: {
            charge: {
              payment_intent: (stripeMocks.webhook_review_opened.data.object as Stripe.Review).payment_intent,
            } as Stripe.Charge,
          },
        },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        {
          CreatedByUserId: user.id,
          OrderId: order.id,
          TransactionGroup: chargeTransaction.TransactionGroup,
          amount: 5,
        },
        { createDoubleEntry: true },
      );
    });

    describe('when review is "approved"', () => {
      it('does not revive a cancelled recurring contribution', async () => {
        await order.update({ status: OrderStatuses.CANCELLED });
        await (await order.getSubscription()).deactivate();

        await webhook.reviewOpened(stripeMocks.webhook_review_opened);
        await order.reload();
        expect(order.status).to.eql(OrderStatuses.CANCELLED);

        await webhook.reviewClosed(stripeMocks.webhook_review_closed_approved);
        await order.reload();
        expect(order.status).to.eql(OrderStatuses.CANCELLED);
        const subscription = await order.getSubscription();
        expect(subscription.isActive).to.eql(false);

        const transactions = await order.getTransactions();
        expect(transactions.map(tx => tx.isInReview)).to.eql([false, false, false, false]);
      });

      it('does not resume a paused recurring contribution', async () => {
        await order.update({ status: OrderStatuses.PAUSED, data: { ...order.data, pausedBy: 'HOST' } });

        await webhook.reviewOpened(stripeMocks.webhook_review_opened);
        await webhook.reviewClosed(stripeMocks.webhook_review_closed_approved);

        await order.reload();
        expect(order.status).to.eql(OrderStatuses.PAUSED);
      });

      it('does not resume a recurring contribution whose collective left its host during the review', async () => {
        await webhook.reviewOpened(stripeMocks.webhook_review_opened);
        await order.collective!.changeHost(null);
        await webhook.reviewClosed(stripeMocks.webhook_review_closed_approved);

        await order.reload();
        expect(order.status).to.eql(OrderStatuses.PAUSED);
        expect((await order.getSubscription()).isActive).to.eql(false);
      });

      it('waits for the end of the review to resume a recurring contribution to an unfrozen account', async () => {
        const getState = async () => {
          await order.reload();
          return { status: order.status, isActive: (await order.getSubscription()).isActive };
        };

        await webhook.reviewOpened(stripeMocks.webhook_review_opened);
        await order.collective!.freeze('Please contact us', true);
        await runBatchSubscriptionsUpdate();
        expect(await getState()).to.eql({ status: OrderStatuses.PAUSED, isActive: false });

        await order.collective!.unfreeze('Thank you', '');
        await runBatchSubscriptionsUpdate();
        expect(await getState()).to.eql({ status: OrderStatuses.IN_REVIEW, isActive: false });

        await webhook.reviewClosed(stripeMocks.webhook_review_closed_approved);
        expect(await getState()).to.eql({ status: OrderStatuses.ACTIVE, isActive: true });
      });

      it('stops retries of a recurring contribution in ERROR during the review, then resumes it', async () => {
        await order.update({ status: OrderStatuses.ERROR });

        await webhook.reviewOpened(stripeMocks.webhook_review_opened);
        await order.reload();
        expect(order.status).to.eql(OrderStatuses.IN_REVIEW);
        expect((await order.getSubscription()).isActive).to.eql(false);

        await webhook.reviewClosed(stripeMocks.webhook_review_closed_approved);
        await order.reload();
        expect(order.status).to.eql(OrderStatuses.ACTIVE);
        expect((await order.getSubscription()).isActive).to.eql(true);
      });

      it('updates isInReview status of all Transactions connected to the charge', async () => {
        await webhook.reviewOpened(stripeMocks.webhook_review_opened);
        await webhook.reviewClosed(stripeMocks.webhook_review_closed_approved);

        const transactions = await order.getTransactions();
        expect(transactions.map(tx => tx.isInReview)).to.eql([false, false, false, false]);
      });

      describe('when the Order has a Subscription', () => {
        it('reactivates the Subscription connected to the charge', async () => {
          await webhook.reviewOpened(stripeMocks.webhook_review_opened);
          await webhook.reviewClosed(stripeMocks.webhook_review_closed_approved);

          const subscription = await order.getSubscription();
          expect(subscription.isActive).to.eql(true);
        });

        it('changes Order status back to ACTIVE', async () => {
          await webhook.reviewOpened(stripeMocks.webhook_review_opened);
          await webhook.reviewClosed(stripeMocks.webhook_review_closed_approved);

          await order.reload();
          expect(order.status).to.eql(OrderStatuses.ACTIVE);
        });
      });

      describe('when the Order does not have a Subscription', () => {
        it('changes Order status back to PAID', async () => {
          await order.update({ SubscriptionId: null as unknown as number });
          await webhook.reviewOpened(stripeMocks.webhook_review_opened);
          await webhook.reviewClosed(stripeMocks.webhook_review_closed_approved);

          await order.reload();
          expect(order.status).to.eql(OrderStatuses.PAID);
        });
      });
    });

    describe('when review is "refunded_as_fraud"', () => {
      describe('when the Order has a Subscription', () => {
        it('changes Order status to CANCELLED', async () => {
          await webhook.reviewOpened(stripeMocks.webhook_review_opened);
          await webhook.reviewClosed(stripeMocks.webhook_review_closed_refunded_as_fraud);

          await order.reload();
          expect(order.status).to.eql(OrderStatuses.CANCELLED);
        });
      });

      describe('when the Order is PAUSED (e.g. frozen account)', () => {
        it('cancels the contribution and deactivates its Subscription so it cannot be resumed', async () => {
          await order.update({ status: OrderStatuses.PAUSED, data: { ...order.data, pausedBy: 'HOST' } });

          await webhook.reviewOpened(stripeMocks.webhook_review_opened);
          await order.reload();
          expect(order.status).to.eql(OrderStatuses.PAUSED);

          await webhook.reviewClosed(stripeMocks.webhook_review_closed_refunded_as_fraud);
          await order.reload();
          expect(order.status).to.eql(OrderStatuses.CANCELLED);
          expect((await order.getSubscription()).isActive).to.eql(false);
        });

        it('drops a pending reactivation so the batch cannot revive the cancelled contribution', async () => {
          await order.update({
            status: OrderStatuses.PAUSED,
            data: { ...order.data, pausedBy: 'HOST', needsAsyncReactivation: true },
          });

          await webhook.reviewClosed(stripeMocks.webhook_review_closed_refunded_as_fraud);
          await order.reload();
          expect(order.status).to.eql(OrderStatuses.CANCELLED);
          expect(order.data).to.not.have.property('needsAsyncReactivation');
          expect(order.data).to.not.have.property('needsAsyncPause');
        });
      });

      describe('when the Order does not have a Subscription', () => {
        it('changes Order status back to REFUNDED', async () => {
          await order.update({ SubscriptionId: null as unknown as number });
          await webhook.reviewOpened(stripeMocks.webhook_review_opened);
          await webhook.reviewClosed(stripeMocks.webhook_review_closed_refunded_as_fraud);

          await order.reload();
          expect(order.status).to.eql(OrderStatuses.REFUNDED);
        });
      });

      describe('when the Order never went IN_REVIEW (review.opened was not processed)', () => {
        it('cancels a recurring contribution and deactivates its Subscription', async () => {
          await order.update({ status: OrderStatuses.ACTIVE });
          await (await order.getSubscription()).activate();

          await webhook.reviewClosed(stripeMocks.webhook_review_closed_refunded_as_fraud);

          await order.reload();
          expect(order.status).to.eql(OrderStatuses.CANCELLED);
          expect((await order.getSubscription()).isActive).to.eql(false);
          const transactions = await order.getTransactions();
          expect(transactions.filter(tx => tx.isRefund)).to.have.length(2);
        });

        it('marks a one-time contribution REFUNDED', async () => {
          await order.update({ SubscriptionId: null as unknown as number, status: OrderStatuses.PAID });

          await webhook.reviewClosed(stripeMocks.webhook_review_closed_refunded_as_fraud);

          await order.reload();
          expect(order.status).to.eql(OrderStatuses.REFUNDED);
        });

        it('does not change a contribution that was already cancelled', async () => {
          await order.update({ status: OrderStatuses.CANCELLED });

          await webhook.reviewClosed(stripeMocks.webhook_review_closed_refunded_as_fraud);

          await order.reload();
          expect(order.status).to.eql(OrderStatuses.CANCELLED);
        });
      });

      it('limits Orders for User account', async () => {
        await webhook.reviewOpened(stripeMocks.webhook_review_opened);
        await webhook.reviewClosed(stripeMocks.webhook_review_closed_refunded_as_fraud);

        await user.reload();
        expect(user.data.features![FEATURE.ORDER]).to.eq(false);
      });

      it('creates a refund transaction for the fraudulent transaction', async () => {
        await webhook.reviewOpened(stripeMocks.webhook_review_opened);
        await webhook.reviewClosed(stripeMocks.webhook_review_closed_refunded_as_fraud);

        const transactions = await order.getTransactions();
        const refundTransactions = transactions.filter(tx => tx.isRefund === true);
        expect(refundTransactions.length).to.eql(2);
      });
    });

    describe('when review is "refunded"', () => {
      describe('when the Order has a Subscription', () => {
        it('changes Order status to CANCELLED', async () => {
          await webhook.reviewOpened(stripeMocks.webhook_review_opened);
          await webhook.reviewClosed(stripeMocks.webhook_review_closed_refunded);

          await order.reload();
          expect(order.status).to.eql(OrderStatuses.CANCELLED);
        });
      });

      describe('when the Order does not have a Subscription', () => {
        it('changes Order status back to REFUNDED', async () => {
          await order.update({ SubscriptionId: null as unknown as number });
          await webhook.reviewOpened(stripeMocks.webhook_review_opened);
          await webhook.reviewClosed(stripeMocks.webhook_review_closed_refunded);

          await order.reload();
          expect(order.status).to.eql(OrderStatuses.REFUNDED);
        });
      });

      it('does not limit Orders for User account', async () => {
        await webhook.reviewOpened(stripeMocks.webhook_review_opened);
        await webhook.reviewClosed(stripeMocks.webhook_review_closed_refunded);

        await user.reload();
        expect(user.data).to.eq(null);
      });

      it('creates a refund transaction for the fraudulent transaction', async () => {
        await webhook.reviewOpened(stripeMocks.webhook_review_opened);
        await webhook.reviewClosed(stripeMocks.webhook_review_closed_refunded);

        const transactions = await order.getTransactions();
        const refundTransactions = transactions.filter(tx => tx.isRefund === true);
        expect(refundTransactions.length).to.eql(2);
      });

      it('updates all related transactions to remove in review status', async () => {
        await webhook.reviewOpened(stripeMocks.webhook_review_opened);
        await webhook.reviewClosed(stripeMocks.webhook_review_closed_refunded);

        const transactions = await order.getTransactions();
        expect(transactions.every(tx => tx.isInReview === false)).to.eql(true);
      });

      it('does not refund again when the charge was already refunded in Open Collective', async () => {
        await webhook.reviewOpened(stripeMocks.webhook_review_opened);
        // Refund through Open Collective first: refund transactions copy `data.charge` from the original
        await libPayments.createRefundTransaction(chargeTransaction, 0, { ...chargeTransaction.data }, null);

        await webhook.reviewClosed(stripeMocks.webhook_review_closed_refunded);

        const transactions = await order.getTransactions();
        expect(transactions.filter(tx => tx.isRefund)).to.have.length(2);
        expect(transactions.every(tx => tx.isInReview === false)).to.eql(true);
        const activity = await models.Activity.findOne({
          where: { type: ActivityTypes.ORDER_REVIEW_CLOSED, OrderId: order.id },
        });
        expect(activity).to.exist;
      });
    });
  });

  describe('reviews without a payment intent', () => {
    let order: FakeOrder, transaction: Transaction;

    beforeEach(async () => {
      const user = await fakeUser();
      order = await fakeOrder({ CreatedByUserId: user.id, status: OrderStatuses.PAID });
      transaction = await fakeTransaction({
        CreatedByUserId: user.id,
        OrderId: order.id,
        data: { charge: { id: randStr('ch_') } as Stripe.Charge },
      });
    });

    const expectUntouched = async () => {
      await transaction.reload();
      await order.reload();
      expect(transaction.isInReview).to.be.false;
      expect(order.status).to.equal(OrderStatuses.PAID);
      expect(await models.Transaction.count({ where: { OrderId: order.id, isRefund: true } })).to.equal(0);
    };

    const withoutPaymentIntent = (event: Stripe.Event) =>
      set(cloneDeep(event), 'data.object.payment_intent', null) as Stripe.Event;

    it('does not put an unrelated transaction in review', async () => {
      await webhook.reviewOpened(withoutPaymentIntent(stripeMocks.webhook_review_opened));
      await expectUntouched();
    });

    it('does not refund an unrelated transaction', async () => {
      await webhook.reviewClosed(withoutPaymentIntent(stripeMocks.webhook_review_closed_refunded_as_fraud));
      await expectUntouched();
    });
  });

  describe('paymentIntent', () => {
    let order: FakeOrder, event: PaymentIntentEvent;

    beforeEach(async () => {
      const paymentMethod = await fakePaymentMethod({
        type: PAYMENT_METHOD_TYPE.PAYMENT_INTENT,
        service: PAYMENT_METHOD_SERVICE.STRIPE,
      });
      order = await fakeOrder({
        PaymentMethodId: paymentMethod.id,
        FromCollectiveId: paymentMethod.CollectiveId,
        status: OrderStatuses.PROCESSING,
        totalAmount: 100e2,
        description: 'Do you even donate, brah?!',
        data: { stripePaymentIntent: { id: randStr('pi_fake') } },
      });
      const hostId = order.collective!.HostCollectiveId;
      await fakeConnectedAccount({
        CollectiveId: hostId,
        service: 'stripe',
        username: 'testUserName',
        token: 'faketoken',
      });

      event = {
        data: {
          object: {
            id: order.data.stripePaymentIntent.id,
            amount: 100e2,
            currency: 'usd',
            metadata: { to: `${config.host.website}/${order.collective!.slug}` },
            charges: {
              data: [
                {
                  amount: 100e2,
                  amount_captured: 100e2,
                  amount_refunded: 0,
                  application_fee: null,
                  application_fee_amount: null,
                },
              ],
            },
          },
        },
      } as unknown as PaymentIntentEvent;
    });

    describe('stripePaymentIntentSucceeded()', () => {
      it('reports succeeded payment intents that match no order to Sentry', async () => {
        const reportStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
        set(event, 'data.object.id', randStr('pi_notfound'));
        set(event, 'data.object.metadata', {
          to: `${config.host.website}/${order.collective!.slug}`,
          orderId: `${order.id}`,
        });
        await webhook.stripePaymentIntentSucceeded(event);

        assert.calledOnceWithMatch(reportStub, sinon.match('Could not find Order for succeeded Payment Intent'));
      });

      for (const [label, metadata] of [
        ['created by another deployment', { to: 'http://localhost:3999/some-collective', orderId: '1' }],
        ['created by a third party app on a connected account', { origin: 'some-app', orderId: 'some-uuid' }],
      ]) {
        it(`does not report unmatched payment intents ${label}`, async () => {
          const reportStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
          set(event, 'data.object.id', randStr('pi_foreign'));
          set(event, 'data.object.metadata', metadata);
          await webhook.stripePaymentIntentSucceeded(event);

          assert.notCalled(reportStub);
        });
      }

      it('does not report unmatched payment intents that were not created by us', async () => {
        const reportStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
        set(event, 'data.object.id', randStr('pi_foreign'));
        set(event, 'data.object.metadata', {});
        await webhook.stripePaymentIntentSucceeded(event);

        assert.notCalled(reportStub);
      });

      it('does not report payment intents already processed synchronously', async () => {
        const reportStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
        sandbox.stub(common, 'createChargeTransactions').throws();
        const paymentIntentId = randStr('pi_sync');
        const chargeId = randStr('ch_sync');
        await order.update({
          status: OrderStatuses.PAID,
          data: { previousStripePaymentIntents: [{ id: paymentIntentId } as Stripe.PaymentIntent] },
        });
        await fakeTransaction({ OrderId: order.id, data: { charge: { id: chargeId } as Stripe.Charge } });
        set(event, 'data.object.id', paymentIntentId);
        set(event, 'data.object.charges.data[0].id', chargeId);
        await webhook.stripePaymentIntentSucceeded(event);

        assert.notCalled(reportStub);
        assert.notCalled(stubOf(common.createChargeTransactions));
      });

      it('reports archived payment intents whose charge was never recorded', async () => {
        const reportStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
        sandbox.stub(common, 'createChargeTransactions').throws();
        const paymentIntentId = randStr('pi_sync');
        await order.update({
          data: { previousStripePaymentIntents: [{ id: paymentIntentId } as Stripe.PaymentIntent] },
        });
        set(event, 'data.object.id', paymentIntentId);
        set(event, 'data.object.charges.data[0].id', randStr('ch_missing'));
        set(event, 'data.object.metadata', {
          to: `${config.host.website}/${order.collective!.slug}`,
          orderId: `${order.id}`,
        });
        await webhook.stripePaymentIntentSucceeded(event);

        assert.calledOnceWithMatch(reportStub, sinon.match('Could not find Order for succeeded Payment Intent'));
      });

      describe('when the event comes before the response to the synchronous confirmation', () => {
        let pWebhook: Promise<unknown> | undefined;

        beforeEach(async function () {
          if (!has(config, 'redis.serverUrl')) {
            this.skip(); // The mutex is held in Redis
          }

          set(event, 'data.object.status', 'succeeded');
          await order.update({
            data: { stripePaymentIntent: { ...event.data.object, status: 'requires_confirmation' } },
          });
          sandbox.stub(common, 'resolvePaymentMethodForOrder').resolves({ id: randStr('pm_'), customer: 'cus_test' });
          sandbox
            .stub(common, 'createChargeTransactions')
            .resolves({ clearedAt: new Date() } as Awaited<ReturnType<typeof common.createChargeTransactions>>);
          sandbox.stub(libPayments, 'sendEmailNotifications').resolves();
          sandbox.stub(stripe.paymentIntents, 'confirm').callsFake((async () => {
            pWebhook = webhook.stripePaymentIntentSucceeded(event);
            await utils.sleep(300);
            return event.data.object;
          }) as unknown as typeof stripe.paymentIntents.confirm);
        });

        it('waits for the confirmation, which records the charge', async () => {
          await creditcard.processOrder(order);
          await pWebhook;

          assert.calledOnce(stubOf(stripe.paymentIntents.confirm));
          assert.calledOnce(stubOf(common.createChargeTransactions));
        });

        it('records the charge if the confirmation could not', async () => {
          stubOf(common.createChargeTransactions).onFirstCall().rejects(new Error('Connection error'));

          await expect(creditcard.processOrder(order)).to.be.rejected;
          await pWebhook;

          assert.calledOnce(stubOf(stripe.paymentIntents.confirm));
          assert.calledTwice(stubOf(common.createChargeTransactions));
          await order.reload();
          expect(order.status).to.equal(OrderStatuses.PAID);
        });
      });

      it('returns if no order is found', async () => {
        sandbox.stub(common, 'createChargeTransactions').throws();
        set(event, 'data.object.id', 'pi_notfound');
        await webhook.stripePaymentIntentSucceeded(event);
        await order.reload();

        expect(order.status).to.equal(OrderStatuses.PROCESSING);
        assert.notCalled(stubOf(common.createChargeTransactions));
      });

      it('create transactions, send notifications, and updates the order', async () => {
        sandbox.stub(common, 'createChargeTransactions').resolves();
        sandbox.stub(libPayments, 'sendEmailNotifications').resolves();
        await webhook.stripePaymentIntentSucceeded(event);

        assert.calledOnceWithMatch(stubOf(common.createChargeTransactions), event.data.object.charges.data[0], {
          order: {
            dataValues: { id: order.id },
          },
        });
        assert.calledOnceWithMatch(stubOf(libPayments.sendEmailNotifications), {
          dataValues: { id: order.id },
        });

        await order.reload();
        expect(order.status).to.equal(OrderStatuses.PAID);
        expect(order.processedAt).to.not.be.null;
      });

      it('records a thirdparty payment outcome metric for the successful payment', async () => {
        sandbox.stub(common, 'createChargeTransactions').resolves();
        sandbox.stub(libPayments, 'sendEmailNotifications').resolves();
        await webhook.stripePaymentIntentSucceeded(event);

        expect(metricsCountStub).to.have.been.calledOnce;
        expect(metricsCountStub.firstCall.args).to.deep.equal([
          'thirdparty.stripe.payment.succeeded',
          1,
          { attributes: { flow: 'contribution', method: 'paymentintent' } },
        ]);
      });

      it('does not process the order when PaymentIntent amount does not match', async () => {
        sandbox.stub(common, 'createChargeTransactions').throws();
        set(event, 'data.object.amount', 50e2);
        await webhook.stripePaymentIntentSucceeded(event);

        await order.reload();
        expect(order.status).to.equal(OrderStatuses.PROCESSING);
        assert.notCalled(stubOf(common.createChargeTransactions));
      });

      it('does not process the order when PaymentIntent currency does not match', async () => {
        sandbox.stub(common, 'createChargeTransactions').throws();
        set(event, 'data.object.currency', 'eur');
        await webhook.stripePaymentIntentSucceeded(event);

        await order.reload();
        expect(order.status).to.equal(OrderStatuses.PROCESSING);
        assert.notCalled(stubOf(common.createChargeTransactions));
      });

      for (const [label, metadata] of [
        ['has other metadata', { to: 'https://shop.example.com/checkout' }],
        ['has no metadata', {}],
      ]) {
        it(`does not process the order when PaymentIntent ${label}`, async () => {
          const reportStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
          sandbox.stub(common, 'createChargeTransactions').throws();
          set(event, 'data.object.metadata', metadata);
          await webhook.stripePaymentIntentSucceeded(event);

          await order.reload();
          expect(order.status).to.equal(OrderStatuses.PROCESSING);
          assert.notCalled(stubOf(common.createChargeTransactions));
          assert.calledOnceWithMatch(reportStub, sinon.match('was not created by this deployment'));
        });
      }

      it('calls applyContributionAccountingCategoryRules after processing stripe order', async () => {
        const applyContributionAccountingCategoryRulesSpy = sandbox.spy(
          applyContributionAccountingCategoryRules,
          'applyContributionAccountingCategoryRules',
        );
        sandbox.stub(common, 'createChargeTransactions').resolves();
        sandbox.stub(libPayments, 'sendEmailNotifications').resolves();
        await webhook.stripePaymentIntentSucceeded(event);

        assert.calledOnceWithMatch(stubOf(common.createChargeTransactions), event.data.object.charges.data[0], {
          order: {
            dataValues: { id: order.id },
          },
        });
        assert.calledOnceWithMatch(stubOf(libPayments.sendEmailNotifications), {
          dataValues: { id: order.id },
        });

        await order.reload();
        expect(order.status).to.equal(OrderStatuses.PAID);
        expect(order.processedAt).to.not.be.null;
        expect(applyContributionAccountingCategoryRulesSpy.calledWithMatch({ id: order.id })).to.be.true;
      });

      it('calls applyContributionAccountingCategoryRules after processing initial subscription order', async () => {
        const applyContributionAccountingCategoryRulesSpy = sandbox.spy(
          applyContributionAccountingCategoryRules,
          'applyContributionAccountingCategoryRules',
        );
        sandbox.stub(common, 'createChargeTransactions').resolves(
          fakeTransaction(
            {
              OrderId: order.id,
              amount: 100e2,
              currency: order.currency,
              type: 'CREDIT',
            },
            {
              createDoubleEntry: true,
            },
          ) as unknown as Transaction,
        );
        sandbox.stub(libPayments, 'sendEmailNotifications').resolves();
        await order.update({ interval: 'month', SubscriptionId: null as unknown as number });
        await webhook.stripePaymentIntentSucceeded(event);

        assert.calledOnceWithMatch(stubOf(common.createChargeTransactions), event.data.object.charges.data[0], {
          order: {
            dataValues: { id: order.id },
          },
        });
        assert.calledOnceWithMatch(stubOf(libPayments.sendEmailNotifications), {
          dataValues: { id: order.id },
        });

        await order.reload();
        expect(order.status).to.equal(OrderStatuses.ACTIVE);
        expect(order.processedAt).to.not.be.null;
        expect(applyContributionAccountingCategoryRulesSpy.calledWithMatch({ id: order.id })).to.be.true;
      });

      it('does not calls applyContributionAccountingCategoryRules on recurring order', async () => {
        const applyContributionAccountingCategoryRulesSpy = sandbox.spy(
          applyContributionAccountingCategoryRules,
          'applyContributionAccountingCategoryRules',
        );
        sandbox.stub(common, 'createChargeTransactions').resolves(
          fakeTransaction(
            {
              OrderId: order.id,
              amount: 100e2,
              currency: order.currency,
              type: 'CREDIT',
            },
            {
              createDoubleEntry: true,
            },
          ) as unknown as Transaction,
        );
        sandbox.stub(libPayments, 'sendEmailNotifications').resolves();
        const subscription = await fakeSubscription({
          CollectiveId: order.collective!.id,
          interval: 'month',
          isActive: true,
        });
        await order.update({ interval: 'month', SubscriptionId: subscription.id });
        await webhook.stripePaymentIntentSucceeded(event);

        assert.calledOnceWithMatch(stubOf(common.createChargeTransactions), event.data.object.charges.data[0], {
          order: {
            dataValues: { id: order.id },
          },
        });
        assert.calledOnceWithMatch(stubOf(libPayments.sendEmailNotifications), {
          dataValues: { id: order.id },
        });

        await order.reload();
        expect(order.status).to.equal(OrderStatuses.ACTIVE);
        expect(order.processedAt).to.not.be.null;
        expect(applyContributionAccountingCategoryRulesSpy).to.not.have.been.called;
      });

      it('updates chargeNumber, resets chargeRetryCount, and bumps next dates on recurring success', async () => {
        sandbox.useFakeTimers({ now: new Date('2026-03-21 0:0'), toFake: ['Date'] });
        sandbox.stub(common, 'createChargeTransactions').resolves(
          fakeTransaction(
            {
              OrderId: order.id,
              amount: 100e2,
              currency: order.currency,
              type: 'CREDIT',
            },
            { createDoubleEntry: true },
          ) as unknown as Transaction,
        );
        sandbox.stub(libPayments, 'sendEmailNotifications').resolves();
        const subscription = await fakeSubscription({
          CollectiveId: order.collective!.id,
          interval: 'month',
          isActive: true,
          chargeNumber: 2,
          chargeRetryCount: 3, // had been failing before this success
          nextPeriodStart: new Date('2026-03-15 0:0'),
          nextChargeDate: new Date('2026-03-20 0:0'),
        });
        await order.update({ interval: 'month', SubscriptionId: subscription.id });

        await webhook.stripePaymentIntentSucceeded(event);

        await subscription.reload();
        // chargeNumber is incremented to record the successful attempt
        expect(subscription.chargeNumber).to.equal(3);
        // chargeRetryCount resets to 0 because we recovered from previous failures
        expect(subscription.chargeRetryCount).to.equal(0);
        // both date fields are advanced one month from nextPeriodStart
        expect(subscription.nextPeriodStart.getTime()).to.equal(new Date('2026-04-15 0:0').getTime());
        expect(subscription.nextChargeDate.getTime()).to.equal(new Date('2026-04-15 0:0').getTime());
        expect(subscription.lastChargedAt).to.not.be.null;
      });

      it('ignores a redelivered succeeded event when the charge was already recorded', async () => {
        const chargeId = randStr('ch_fake');
        set(event, 'data.object.charges.data[0].id', chargeId);
        // Simulate a previous delivery that already recorded the transaction for this charge
        await fakeTransaction({ OrderId: order.id, data: { charge: { id: chargeId } as Stripe.Charge } });

        const createChargeTransactionsStub = sandbox.stub(common, 'createChargeTransactions').resolves();
        const sendEmailNotificationsStub = sandbox.stub(libPayments, 'sendEmailNotifications').resolves();
        const subscription = await fakeSubscription({
          CollectiveId: order.collective!.id,
          interval: 'month',
          isActive: true,
          chargeNumber: 2,
        });
        await order.update({ interval: 'month', SubscriptionId: subscription.id });

        await webhook.stripePaymentIntentSucceeded(event);

        // The existing-charge dedup short-circuits the handler before any side effect
        assert.notCalled(createChargeTransactionsStub);
        assert.notCalled(sendEmailNotificationsStub);
        expect(metricsCountStub.called).to.be.false;
        await subscription.reload();
        expect(subscription.chargeNumber).to.equal(2);
      });

      it('passes firstPayment: false when paying a subscription that already has a SubscriptionId', async () => {
        sandbox
          .stub(common, 'createChargeTransactions')
          .resolves(
            fakeTransaction(
              { OrderId: order.id, amount: 100e2, currency: order.currency, type: 'CREDIT' },
              { createDoubleEntry: true },
            ) as unknown as Transaction,
          );
        sandbox.stub(libPayments, 'sendEmailNotifications').resolves();
        const subscription = await fakeSubscription({
          CollectiveId: order.collective!.id,
          interval: 'month',
          isActive: true,
        });
        await order.update({ interval: 'month', SubscriptionId: subscription.id });

        await webhook.stripePaymentIntentSucceeded(event);

        // Recurring charges (subscription already exists) should never display the "first payment" copy.
        assert.calledOnceWithMatch(
          stubOf(libPayments.sendEmailNotifications),
          sinon.match(v => v.id === order.id),
          sinon.match.any,
          {
            firstPayment: false,
          },
        );
      });

      it('passes firstPayment: true on the initial subscription charge (no SubscriptionId yet)', async () => {
        sandbox
          .stub(common, 'createChargeTransactions')
          .resolves(
            fakeTransaction(
              { OrderId: order.id, amount: 100e2, currency: order.currency, type: 'CREDIT' },
              { createDoubleEntry: true },
            ) as unknown as Transaction,
          );
        sandbox.stub(libPayments, 'sendEmailNotifications').resolves();
        await order.update({ interval: 'month', SubscriptionId: null as unknown as number });

        await webhook.stripePaymentIntentSucceeded(event);

        // First-time async confirmation of a recurring contribution should mark the email as a first payment.
        assert.calledOnceWithMatch(
          stubOf(libPayments.sendEmailNotifications),
          sinon.match(v => v.id === order.id),
          sinon.match.any,
          {
            firstPayment: true,
          },
        );
      });

      describe('when the order was paused while the async charge was in-flight', () => {
        it('records the charge and the subscription dates but keeps the order PAUSED', async () => {
          sandbox
            .stub(common, 'createChargeTransactions')
            .resolves(
              fakeTransaction(
                { OrderId: order.id, amount: 100e2, currency: order.currency, type: 'CREDIT' },
                { createDoubleEntry: true },
              ) as unknown as Transaction,
            );
          sandbox.stub(libPayments, 'sendEmailNotifications').resolves();

          const nextChargeDate = new Date('2020-01-01');
          const subscription = await fakeSubscription({
            CollectiveId: order.collective!.id,
            interval: 'month',
            isActive: true, // the pause is applied asynchronously, the subscription is still active
            lastChargedAt: null,
            nextChargeDate,
            nextPeriodStart: nextChargeDate,
          });
          // Account frozen while the payment was processing
          await order.update({
            interval: 'month',
            SubscriptionId: subscription.id,
            status: OrderStatuses.PAUSED,
            data: { ...order.data, pausedBy: 'HOST', needsAsyncPause: true },
          });

          await webhook.stripePaymentIntentSucceeded(event);

          await order.reload();
          await subscription.reload();

          assert.calledOnce(stubOf(common.createChargeTransactions));
          expect(order.status).to.equal(OrderStatuses.PAUSED);
          expect(order.data.pausedBy).to.equal('HOST');
          expect(order.data.needsAsyncPause).to.be.true; // The 10-minute job still deactivates the subscription
          expect(subscription.lastChargedAt).to.not.be.null;
          expect(subscription.nextChargeDate.getTime()).to.be.greaterThan(nextChargeDate.getTime());
        });
      });

      describe('when the order was cancelled while the async charge was in-flight', () => {
        it('records the transaction and creates the membership but keeps the order CANCELLED', async () => {
          sandbox
            .stub(common, 'createChargeTransactions')
            .resolves(
              fakeTransaction(
                { OrderId: order.id, amount: 100e2, currency: order.currency, type: 'CREDIT' },
                { createDoubleEntry: true },
              ) as unknown as Transaction,
            );
          sandbox.stub(libPayments, 'sendEmailNotifications').resolves();
          const getOrCreateMembersSpy = sandbox.spy(models.Order.prototype, 'getOrCreateMembers');

          // User cancelled while the async charge was still being confirmed
          await order.update({
            status: OrderStatuses.CANCELLED,
          });

          await webhook.stripePaymentIntentSucceeded(event);

          assert.calledOnce(stubOf(common.createChargeTransactions));
          await order.reload();
          expect(order.status).to.equal(OrderStatuses.CANCELLED);
          expect(getOrCreateMembersSpy).to.have.been.called;
        });

        it('records the charge but keeps a recurring order CANCELLED without reactivating the subscription', async () => {
          sandbox
            .stub(common, 'createChargeTransactions')
            .resolves(
              fakeTransaction(
                { OrderId: order.id, amount: 100e2, currency: order.currency, type: 'CREDIT' },
                { createDoubleEntry: true },
              ) as unknown as Transaction,
            );
          sandbox.stub(libPayments, 'sendEmailNotifications').resolves();

          const subscription = await fakeSubscription({
            CollectiveId: order.collective!.id,
            interval: 'month',
            isActive: false, // cancellation deactivated the subscription
            lastChargedAt: null,
          });
          await order.update({
            interval: 'month',
            SubscriptionId: subscription.id,
            status: OrderStatuses.CANCELLED,
          });

          await webhook.stripePaymentIntentSucceeded(event);

          await order.reload();
          await subscription.reload();

          expect(order.status).to.equal(OrderStatuses.CANCELLED);
          expect(subscription.isActive).to.be.false;
          expect(subscription.lastChargedAt).to.not.be.null;
        });
      });
    });

    describe('paymentIntentProcessing()', () => {
      it('returns if no order is found', async () => {
        set(event, 'data.object.id', 'pi_notfound');
        await webhook.stripePaymentIntentProcessing(event);
        await order.reload();

        sandbox.stub(order, 'update').throws();

        expect(order.status).to.equal(OrderStatuses.PROCESSING);
        expect(order.data.stripePaymentIntent).to.have.property('id').not.equal('pi_notfound');
        assert.notCalled(order.update as unknown as SinonSpy);
      });

      it('updates order.data.stripePaymentIntent', async () => {
        sandbox.stub(stripe.paymentMethods, 'retrieve').resolves({
          id: 'pm_123456789abcdef123456789',
          type: 'us_bank_account',
          us_bank_account: {
            name: 'Test Bank',
            last4: '1234',
          },
        } as unknown as Stripe.Response<Stripe.PaymentMethod>);

        await webhook.stripePaymentIntentProcessing(event);
        await order.reload();
        expect(order.status).to.equal(OrderStatuses.PROCESSING);
        expect(order.data.stripePaymentIntent.charges).to.not.be.null;

        const paymentMethod = await order.getPaymentMethod();
        expect(paymentMethod.service).to.equal(PAYMENT_METHOD_SERVICE.STRIPE);
        expect(paymentMethod.type).to.equal(PAYMENT_METHOD_TYPE.US_BANK_ACCOUNT);
      });

      it('stores proper card info in payment method', async () => {
        sandbox.stub(stripe.paymentMethods, 'retrieve').resolves({
          type: 'card',
          id: 'pm_123456789abcdef123456789',
          card: {
            brand: 'Visa',
            last4: '1234',
            country: 'US',
            exp_year: 2024,
            exp_month: 12,
          },
        } as unknown as Stripe.Response<Stripe.PaymentMethod>);

        await webhook.stripePaymentIntentProcessing(event);
        await order.reload();
        expect(order.status).to.equal(OrderStatuses.PROCESSING);
        expect(order.data.stripePaymentIntent.charges).to.not.be.null;

        const paymentMethod = await order.getPaymentMethod();
        expect(paymentMethod.service).to.equal(PAYMENT_METHOD_SERVICE.STRIPE);
        expect(paymentMethod.type).to.equal(PAYMENT_METHOD_TYPE.CREDITCARD);
        expect(paymentMethod.data).to.deep.eq({
          brand: 'Visa',
          country: 'US',
          expYear: 2024,
          expMonth: 12,
          stripeAccount: 'acct_15vekcDjPFcHOcTm',
          stripePaymentMethodId: 'pm_123456789abcdef123456789',
        });
        expect(paymentMethod.name).to.equal('1234');
        expect(paymentMethod.expiryDate).to.not.be.null;
        expect(paymentMethod.expiryDate.getFullYear()).to.equal(2024);
        expect(paymentMethod.expiryDate.getMonth()).to.equal(11);
        expect(paymentMethod.expiryDate.getDate()).to.equal(31);
      });
    });

    describe('paymentIntentFailed()', () => {
      it('returns if no order is found', async () => {
        set(event, 'data.object.id', 'pi_notfound');
        await webhook.stripePaymentIntentFailed(event);
        await order.reload();

        sandbox.stub(order, 'update').throws();

        expect(order.status).to.equal(OrderStatuses.PROCESSING);
        expect(order.data.stripePaymentIntent).to.have.property('id').not.equal('pi_notfound');
        assert.notCalled(order.update as unknown as SinonSpy);
        expect(metricsCountStub.called).to.be.false;
      });

      it('send email notification and updates order.status', async () => {
        sandbox.stub(libPayments, 'sendOrderFailedEmail').resolves();
        set(event, 'data.object.last_payment_error', {
          message: "You invested all your money on FTX and now you don't have anything left",
        });

        await webhook.stripePaymentIntentFailed(event);
        await order.reload();

        expect(order.status).to.equal(OrderStatuses.ERROR);
        expect(order.data.stripePaymentIntent.charges).to.not.be.null;
        assert.calledOnceWithMatch(
          stubOf(libPayments.sendOrderFailedEmail),
          {
            dataValues: { id: order.id },
          },
          'Something went wrong with the payment, please contact support@opencollective.com.',
        );
      });

      it('explains why the payment failed when the bank account was not verified with microdeposits in time', async () => {
        sandbox.stub(libPayments, 'sendOrderFailedEmail').resolves();
        set(event, 'data.object.last_payment_error', {
          code: 'payment_method_microdeposit_verification_timeout',
          message: 'Microdeposit verification timed out.',
        });

        await webhook.stripePaymentIntentFailed(event);
        await order.reload();

        expect(order.status).to.equal(OrderStatuses.ERROR);
        assert.calledOnceWithMatch(
          stubOf(libPayments.sendOrderFailedEmail),
          { dataValues: { id: order.id } },
          sinon.match(/bank account was not verified within 10 days/),
        );
      });

      it('records a thirdparty payment outcome metric for the failed payment', async () => {
        sandbox.stub(libPayments, 'sendOrderFailedEmail').resolves();
        set(event, 'data.object.last_payment_error', {
          code: 'insufficient_funds',
          message: 'Your card has insufficient funds.',
        });

        await webhook.stripePaymentIntentFailed(event);

        expect(metricsCountStub).to.have.been.calledOnce;
        expect(metricsCountStub.firstCall.args).to.deep.equal([
          'thirdparty.stripe.payment.failed',
          1,
          { attributes: { flow: 'contribution', method: 'paymentintent', error_type: 'insufficient_funds' } },
        ]);
      });

      it('does not record the metric again when the failure event is redelivered', async () => {
        sandbox.stub(libPayments, 'sendOrderFailedEmail').resolves();
        set(event, 'data.object.last_payment_error', {
          code: 'card_declined',
          message: 'Your card was declined.',
        });

        await webhook.stripePaymentIntentFailed(event);
        await webhook.stripePaymentIntentFailed(event);

        expect(metricsCountStub).to.have.been.calledOnce;
      });

      describe('when the order has a subscription', () => {
        it('keeps a paused order PAUSED and does not retry or cancel it', async () => {
          sandbox.stub(libPayments, 'sendOrderFailedEmail').resolves();
          set(event, 'data.object.last_payment_error', { message: 'card_declined' });

          const nextChargeDate = new Date('2020-01-01');
          const subscription = await fakeSubscription({
            CollectiveId: order.collective!.id,
            interval: 'month',
            isActive: true,
            chargeRetryCount: MAX_RETRIES - 1,
            nextChargeDate,
          });
          await order.update({ SubscriptionId: subscription.id, status: OrderStatuses.PAUSED });

          await webhook.stripePaymentIntentFailed(event);

          await order.reload();
          await subscription.reload();
          expect(order.status).to.equal(OrderStatuses.PAUSED);
          expect(subscription.isActive).to.be.true;
          expect(subscription.chargeRetryCount).to.equal(MAX_RETRIES - 1);
          expect(subscription.nextChargeDate.getTime()).to.equal(nextChargeDate.getTime());
        });

        it('increments chargeRetryCount and reschedules nextChargeDate when below MAX_RETRIES', async () => {
          sandbox.stub(libPayments, 'sendOrderFailedEmail').resolves();
          set(event, 'data.object.last_payment_error', { message: 'card_declined' });

          const subscription = await fakeSubscription({
            CollectiveId: order.collective!.id,
            interval: 'month',
            isActive: true,
            chargeRetryCount: 0,
            nextPeriodStart: new Date('2026-04-01 0:0'),
            nextChargeDate: new Date('2026-04-01 0:0'),
          });
          await order.update({ interval: 'month', SubscriptionId: subscription.id });

          await webhook.stripePaymentIntentFailed(event);
          await subscription.reload();
          await order.reload();

          // Subscription stays active and the retry count is bumped to schedule a retry attempt
          expect(subscription.isActive).to.equal(true);
          expect(subscription.deactivatedAt).to.be.null;
          expect(subscription.chargeRetryCount).to.equal(1);
          expect(subscription.nextChargeDate.getTime()).to.be.greaterThan(new Date('2026-04-01 0:0').getTime());
          expect(order.status).to.equal(OrderStatuses.ERROR);
        });

        it('cancels the subscription and order when chargeRetryCount reaches MAX_RETRIES', async () => {
          sandbox.stub(libPayments, 'sendOrderFailedEmail').resolves();
          set(event, 'data.object.last_payment_error', { message: 'card_declined' });

          const subscription = await fakeSubscription({
            CollectiveId: order.collective!.id,
            interval: 'month',
            isActive: true,
            chargeRetryCount: MAX_RETRIES - 1,
          });
          await order.update({ interval: 'month', SubscriptionId: subscription.id });

          await webhook.stripePaymentIntentFailed(event);
          await subscription.reload();
          await order.reload();

          expect(subscription.isActive).to.equal(false);
          expect(subscription.deactivatedAt).to.not.be.null;
          expect(order.status).to.equal(OrderStatuses.CANCELLED);
        });

        it('still calls sendOrderFailedEmail for subscription failures', async () => {
          sandbox.stub(libPayments, 'sendOrderFailedEmail').resolves();
          set(event, 'data.object.last_payment_error', { message: 'card_declined' });

          const subscription = await fakeSubscription({
            CollectiveId: order.collective!.id,
            interval: 'month',
            isActive: true,
            chargeRetryCount: 1,
          });
          await order.update({ interval: 'month', SubscriptionId: subscription.id });

          await webhook.stripePaymentIntentFailed(event);

          assert.calledOnceWithMatch(stubOf(libPayments.sendOrderFailedEmail), { dataValues: { id: order.id } });
        });
      });

      it('keeps the order CANCELLED when the user cancelled before the failure webhook arrived', async () => {
        sandbox.stub(libPayments, 'sendOrderFailedEmail').resolves();
        set(event, 'data.object.last_payment_error', { message: 'card_declined' });

        // User cancelled while the async charge was still being processed
        await order.update({
          status: OrderStatuses.CANCELLED,
        });

        await webhook.stripePaymentIntentFailed(event);
        await order.reload();

        expect(order.status).to.equal(OrderStatuses.CANCELLED);
        assert.calledOnceWithMatch(stubOf(libPayments.sendOrderFailedEmail), { dataValues: { id: order.id } });
      });
    });
  });

  describe('mandate.updated', () => {
    it('saves mandate to payment method', async () => {
      const stripePaymentMethodId = randStr('pm_');
      const paymentMethod = await fakePaymentMethod({
        type: PAYMENT_METHOD_TYPE.SEPA_DEBIT,
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        saved: true,
        data: {
          stripePaymentMethodId,
        },
      });

      await webhook.mandateUpdated({
        id: 'evt_id',
        type: 'mandate.updated',
        object: 'event',
        api_version: '',
        livemode: true,
        request: null,
        created: 0,
        pending_webhooks: 0,
        data: {
          object: {
            id: 'mandate_1234',
            type: 'multi_use',
            status: 'active',
            payment_method: stripePaymentMethodId,
          } as Stripe.Mandate,
        },
      });

      await paymentMethod.reload();

      expect(paymentMethod.data.stripeMandate).to.eql({
        id: 'mandate_1234',
        type: 'multi_use',
        status: 'active',
        payment_method: stripePaymentMethodId,
      });
    });

    it('updates mandate to inactive', async () => {
      const stripePaymentMethodId = randStr('pm_');
      const paymentMethod = await fakePaymentMethod({
        type: PAYMENT_METHOD_TYPE.SEPA_DEBIT,
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        saved: true,
        data: {
          stripePaymentMethodId,
          stripeMandate: {
            id: 'mandate_1234',
            type: 'multi_use',
            status: 'active',
            payment_method: stripePaymentMethodId,
          },
        },
      });

      await webhook.mandateUpdated({
        id: 'evt_id',
        type: 'mandate.updated',
        object: 'event',
        api_version: '',
        livemode: true,
        request: null,
        created: 0,
        pending_webhooks: 0,
        data: {
          object: {
            id: 'mandate_1234',
            type: 'multi_use',
            status: 'inactive',
            payment_method: stripePaymentMethodId,
          } as Stripe.Mandate,
        },
      });

      await paymentMethod.reload();

      expect(paymentMethod.data.stripeMandate.status).to.equal('inactive');
      expect(paymentMethod.saved).to.be.false;
    });

    it('create payment method with mandate if not exists', async () => {
      const stripePaymentMethodId = randStr('pm_');

      sandbox.stub(stripe.paymentMethods, 'retrieve').resolves({
        id: stripePaymentMethodId,
        type: 'sepa_debit',
        sepa_debit: {
          bank_code: 'abcd',
          last4: '1234',
        },
      } as unknown as Stripe.Response<Stripe.PaymentMethod>);

      await webhook.mandateUpdated({
        id: 'evt_id',
        type: 'mandate.updated',
        object: 'event',
        api_version: '',
        livemode: true,
        request: null,
        created: 0,
        pending_webhooks: 0,
        data: {
          object: {
            id: 'mandate_1234',
            type: 'multi_use',
            status: 'active',
            payment_method: stripePaymentMethodId,
          } as Stripe.Mandate,
        },
      });

      const paymentMethod = (await models.PaymentMethod.findOne({
        where: {
          data: {
            stripePaymentMethodId,
          },
        },
      }))!;

      expect(paymentMethod).to.exist;
      expect(paymentMethod.data.stripeMandate).to.eql({
        id: 'mandate_1234',
        type: 'multi_use',
        status: 'active',
        payment_method: stripePaymentMethodId,
      });
    });

    it('received before customer is attached to payment method', async () => {
      const stripePaymentMethodId = randStr('pm_');
      const stripeAccount = randStr('acc_');
      const stripeCustomer = randStr('cus_');

      const collective = await fakeCollective();

      await fakeConnectedAccount({
        service: Service.STRIPE_CUSTOMER,
        username: stripeCustomer,
        clientId: stripeAccount,
        CollectiveId: collective.id,
      });

      sandbox.stub(stripe.paymentMethods, 'retrieve').resolves({
        id: stripePaymentMethodId,
        type: 'sepa_debit',
        sepa_debit: {},
      } as unknown as Stripe.Response<Stripe.PaymentMethod>);

      await webhook.mandateUpdated({
        id: 'evt_id',
        account: stripeAccount,
        type: 'mandate.updated',
        object: 'event',
        api_version: '',
        livemode: true,
        request: null,
        created: 0,
        pending_webhooks: 0,
        data: {
          object: {
            id: 'mandate_1234',
            type: 'multi_use',
            status: 'active',
            payment_method: stripePaymentMethodId,
          } as Stripe.Mandate,
        },
      });

      const paymentMethod = (await models.PaymentMethod.findOne({
        where: {
          data: {
            stripePaymentMethodId,
            stripeAccount,
          },
        },
      }))!;

      expect(paymentMethod.customerId).to.be.null;
      expect(paymentMethod.CollectiveId).to.be.null;

      expect(paymentMethod.data.stripeMandate).to.eql({
        id: 'mandate_1234',
        type: 'multi_use',
        status: 'active',
        payment_method: stripePaymentMethodId,
      });

      await webhook.paymentMethodAttached({
        id: 'evt_id',
        account: stripeAccount,
        type: 'payment_method.attached',
        object: 'event',
        api_version: '',
        livemode: true,
        request: null,
        created: 0,
        pending_webhooks: 0,
        data: {
          object: {
            id: stripePaymentMethodId,
            type: 'sepa_debit',
            sepa_debit: {},
            customer: stripeCustomer,
          } as Stripe.PaymentMethod,
        },
      });

      await paymentMethod.reload();

      expect(paymentMethod.customerId).to.eql(stripeCustomer);
      expect(paymentMethod.CollectiveId).to.eql(collective.id);

      expect(paymentMethod.data.stripeMandate).to.eql({
        id: 'mandate_1234',
        type: 'multi_use',
        status: 'active',
        payment_method: stripePaymentMethodId,
      });
    });

    it.skip('ignores unknown Stripe payment method type', async () => {
      const stripePaymentMethodId = randStr('pm_');

      sandbox.stub(stripe.paymentMethods, 'retrieve').resolves({
        id: stripePaymentMethodId,
        type: 'link',
        link: {},
      } as unknown as Stripe.Response<Stripe.PaymentMethod>);

      await webhook.mandateUpdated({
        id: 'evt_id',
        type: 'mandate.updated',
        object: 'event',
        api_version: '',
        livemode: true,
        request: null,
        created: 0,
        pending_webhooks: 0,
        data: {
          object: {
            id: 'mandate_1234',
            type: 'multi_use',
            status: 'active',
            payment_method: stripePaymentMethodId,
          } as Stripe.Mandate,
        },
      });

      const paymentMethod = await models.PaymentMethod.findOne({
        where: {
          data: {
            stripePaymentMethodId,
          },
        },
      });

      expect(paymentMethod).to.not.exist;
    });
  });

  describe('expense', () => {
    let fromCollectiveHost: Collective;
    let fromCollective: Collective;
    let payee: Collective;
    let expense: Expense;
    let event: PaymentIntentEvent;
    beforeEach(async () => {
      fromCollectiveHost = await fakeActiveHost();
      fromCollective = await fakeCollective({
        HostCollectiveId: fromCollectiveHost.id,
      });
      await fakeConnectedAccount({
        CollectiveId: fromCollectiveHost.id,
        service: 'stripe',
        username: 'testUserName',
        token: 'faketoken',
      });

      payee = await fakeCollective();

      // Only platform invoices with a Stripe payout method can be paid by card
      const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.STRIPE });

      expense = await fakeExpense({
        type: ExpenseType.PLATFORM_BILLING,
        status: ExpenseStatuses.APPROVED,
        Collective: payee.id,
        FromCollectiveId: fromCollective.id,
        PayoutMethodId: payoutMethod.id,
        currency: 'USD',
        amount: 100e2,
        description: 'A expense to be paid with stripe',
        data: { stripePaymentIntent: { id: randStr('pi_fake') } },
      });

      sandbox.stub(stripe.paymentMethods, 'retrieve').resolves({
        id: 'pm_123456789abcdef123456789',
        type: 'us_bank_account',
        us_bank_account: {
          name: 'Test Bank',
          last4: '1234',
        },
      } as unknown as Stripe.Response<Stripe.PaymentMethod>);

      sandbox.stub(transactions, 'createTransactionsFromPaidStripeExpense').resolves();

      event = {
        data: {
          object: {
            id: expense.data.stripePaymentIntent!.id,
            amount: 100e2,
            currency: 'usd',
            payment_method: randStr('pm_fake'),
            latest_charge: {
              amount: 100e2,
              amount_captured: 100e2,
              amount_refunded: 0,
              application_fee: null,
              application_fee_amount: null,
            },
          },
        },
      } as unknown as PaymentIntentEvent;
    });

    describe('paymentIntentSucceeded', () => {
      it('marks expense as PAID', async () => {
        await webhook.stripePaymentIntentSucceeded(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.PAID);
      });

      it('records a successful payment outcome metric when the expense payment succeeds', async () => {
        await webhook.stripePaymentIntentSucceeded(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.PAID);
        expect(metricsCountStub).to.have.been.calledOnce;
        expect(metricsCountStub.firstCall.args).to.deep.equal([
          'thirdparty.stripe.payment.succeeded',
          1,
          { attributes: { flow: 'payout', method: 'STRIPE' } },
        ]);
      });

      it('does not mark expense as PAID when PaymentIntent amount does not match the expense', async () => {
        event.data.object.amount = 50e2;
        await webhook.stripePaymentIntentSucceeded(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.APPROVED);
        expect(transactions.createTransactionsFromPaidStripeExpense).to.not.have.been.called;
        expect(metricsCountStub.called).to.be.false;
      });

      it('does not mark expense as PAID when PaymentIntent currency does not match the expense', async () => {
        event.data.object.currency = 'eur';
        await webhook.stripePaymentIntentSucceeded(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.APPROVED);
        expect(transactions.createTransactionsFromPaidStripeExpense).to.not.have.been.called;
      });
    });

    describe('paymentIntentProcessing', () => {
      it('marks expense as PROGRESSING', async () => {
        await webhook.stripePaymentIntentProcessing(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.PROCESSING);
      });

      it('does not move a paid expense back to PROCESSING on a late event', async () => {
        event.data.object.metadata = { expenseId: `${expense.id}` };
        await webhook.stripePaymentIntentSucceeded(event);
        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.PAID);

        await webhook.stripePaymentIntentProcessing(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.PAID);
      });
    });

    describe('paymentIntentFailed', () => {
      it('marks expense as ERROR if expense was processing', async () => {
        await webhook.stripePaymentIntentProcessing(event);
        await webhook.stripePaymentIntentFailed(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.ERROR);
      });

      it('records a failed payment outcome metric when the expense payment fails', async () => {
        event.data.object.last_payment_error = {
          code: 'card_declined',
          message: 'Your card was declined.',
        } as Stripe.PaymentIntent.LastPaymentError;
        await webhook.stripePaymentIntentProcessing(event);
        await webhook.stripePaymentIntentFailed(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.ERROR);
        expect(metricsCountStub).to.have.been.calledOnce;
        expect(metricsCountStub.firstCall.args).to.deep.equal([
          'thirdparty.stripe.payment.failed',
          1,
          { attributes: { flow: 'payout', method: 'STRIPE', error_type: 'card_declined' } },
        ]);
      });

      it('keeps expense status if payment failed immediately', async () => {
        await webhook.stripePaymentIntentFailed(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.APPROVED);
        expect(metricsCountStub.called).to.be.false;
      });

      it('does not move a paid expense to ERROR on a late failure event', async () => {
        await webhook.stripePaymentIntentProcessing(event);
        await expense.reload();
        await expense.update({ status: ExpenseStatuses.PAID });

        await webhook.stripePaymentIntentFailed(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.PAID);
        expect(metricsCountStub.called).to.be.false;
      });

      it('keeps the payment intent as current when payment failed immediately, so it can be retried', async () => {
        await webhook.stripePaymentIntentFailed(event);

        await expense.reload();
        expect(expense.data.stripePaymentIntent!.id).to.eql(event.data.object.id);
      });
    });

    describe('retry after a declined card', () => {
      it('records the payment when the declined intent is retried and succeeds', async () => {
        event.data.object.last_payment_error = {
          code: 'card_declined',
          message: 'Your card was declined.',
        } as Stripe.PaymentIntent.LastPaymentError;
        await webhook.stripePaymentIntentFailed(event);
        delete (event.data.object as Partial<Stripe.PaymentIntent>).last_payment_error;
        await webhook.stripePaymentIntentSucceeded(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.PAID);
        expect(transactions.createTransactionsFromPaidStripeExpense).to.have.been.calledOnce;
      });

      it('records the payment of an older intent of the expense, resolved from its metadata', async () => {
        const previousIntentId = expense.data.stripePaymentIntent!.id;
        await expense.update({
          data: {
            stripePaymentIntent: { id: randStr('pi_fake') } as Stripe.PaymentIntent,
            previousStripePaymentIntents: [{ id: previousIntentId } as Stripe.PaymentIntent],
          },
        });
        event.account = 'testUserName';
        event.data.object.metadata = { expenseId: `${expense.id}` };

        await webhook.stripePaymentIntentSucceeded(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.PAID);
        expect(transactions.createTransactionsFromPaidStripeExpense).to.have.been.calledOnce;
      });

      for (const [label, account] of [
        ['without an account', undefined],
        ['for the platform account', config.stripe.accountId],
      ]) {
        it(`trusts the metadata of an unknown intent coming from the platform (${label})`, async () => {
          await expense.update({ data: { stripePaymentIntent: { id: randStr('pi_fake') } as Stripe.PaymentIntent } });
          event.account = account;
          event.data.object.id = randStr('pi_platform');
          event.data.object.metadata = { expenseId: `${expense.id}` };

          await webhook.stripePaymentIntentSucceeded(event);

          await expense.reload();
          expect(expense.status).to.eql(ExpenseStatuses.PAID);
          expect(transactions.createTransactionsFromPaidStripeExpense).to.have.been.calledOnce;
        });
      }

      it('does not trust the metadata of an unknown intent coming from a connected account', async () => {
        const reportStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
        await expense.update({ data: { stripePaymentIntent: { id: randStr('pi_fake') } as Stripe.PaymentIntent } });
        event.account = 'testUserName';
        event.data.object.id = randStr('pi_unknown');
        event.data.object.metadata = { to: `${config.host.website}/some-payee`, expenseId: `${expense.id}` };

        await webhook.stripePaymentIntentSucceeded(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.APPROVED);
        expect(transactions.createTransactionsFromPaidStripeExpense).to.not.have.been.called;
        assert.calledOnceWithMatch(reportStub, sinon.match('Could not find Expense for succeeded Payment Intent'));
      });

      it('does not report an unmatched expense intent created by another deployment', async () => {
        const reportStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
        await expense.update({ data: { stripePaymentIntent: { id: randStr('pi_fake') } as Stripe.PaymentIntent } });
        event.account = 'testUserName';
        event.data.object.id = randStr('pi_unknown');
        event.data.object.metadata = { to: 'http://localhost:3999/some-payee', expenseId: `${expense.id}` };

        await webhook.stripePaymentIntentSucceeded(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.APPROVED);
        assert.notCalled(reportStub);
      });

      it('does not record a second payment for an expense that is already paid', async () => {
        const previousIntentId = expense.data.stripePaymentIntent!.id;
        await expense.update({
          status: ExpenseStatuses.PAID,
          data: { previousStripePaymentIntents: [{ id: previousIntentId } as Stripe.PaymentIntent] },
        });
        event.data.object.metadata = { expenseId: `${expense.id}` };

        await webhook.stripePaymentIntentSucceeded(event);

        expect(transactions.createTransactionsFromPaidStripeExpense).to.not.have.been.called;
      });

      it('does not record a second payment when another intent was recorded but the expense is not marked paid yet', async () => {
        const previousIntentId = expense.data.stripePaymentIntent!.id;
        await expense.update({
          data: { previousStripePaymentIntents: [{ id: previousIntentId } as Stripe.PaymentIntent] },
        });
        await fakeTransaction({
          ExpenseId: expense.id,
          CollectiveId: payee.id,
          kind: TransactionKind.EXPENSE,
          type: 'CREDIT',
          isRefund: false,
        });
        event.data.object.metadata = { expenseId: `${expense.id}` };

        await webhook.stripePaymentIntentSucceeded(event);

        expect(transactions.createTransactionsFromPaidStripeExpense).to.not.have.been.called;
      });

      it('archives the current intent when an older one starts processing', async () => {
        const olderIntentId = expense.data.stripePaymentIntent!.id;
        const currentIntentId = randStr('pi_current');
        await expense.update({
          data: {
            stripePaymentIntent: { id: currentIntentId } as Stripe.PaymentIntent,
            previousStripePaymentIntents: [{ id: olderIntentId } as Stripe.PaymentIntent],
          },
        });
        event.data.object.metadata = { expenseId: `${expense.id}` };

        await webhook.stripePaymentIntentProcessing(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.PROCESSING);
        expect(expense.data.stripePaymentIntent!.id).to.eql(olderIntentId);
        expect(expense.data.previousStripePaymentIntents!.map(pi => pi.id)).to.include(currentIntentId);
      });
    });

    describe('only platform invoices are paid by card', () => {
      it('records the payment of a settlement paid on the platform account', async () => {
        await expense.update({ type: ExpenseType.SETTLEMENT });
        event.account = config.stripe.accountId;

        await webhook.stripePaymentIntentSucceeded(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.PAID);
        expect(transactions.createTransactionsFromPaidStripeExpense).to.have.been.calledOnce;
      });

      it("records the payment of a platform invoice paid on the Stripe account of its payee's host", async () => {
        event.account = 'testUserName';

        await webhook.stripePaymentIntentSucceeded(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.PAID);
        expect(transactions.createTransactionsFromPaidStripeExpense).to.have.been.calledOnce;
      });

      it("does not record the payment of a platform invoice paid on the Stripe account of a payee's former host", async () => {
        const reportStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
        const otherHost = await fakeActiveHost();
        await fromCollective.update({ HostCollectiveId: otherHost.id });
        event.account = 'testUserName';

        await webhook.stripePaymentIntentSucceeded(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.APPROVED);
        expect(transactions.createTransactionsFromPaidStripeExpense).to.not.have.been.called;
        assert.calledWithMatch(reportStub, sinon.match('cannot be paid by card'));
      });

      it('does not record the payment of a regular expense to a hosted collective', async () => {
        const reportStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
        const formerHost = await fakeActiveHost();
        await fakeConnectedAccount({ CollectiveId: formerHost.id, service: 'stripe', username: 'acct_former' });
        const currentHost = await fakeActiveHost();
        await fakeConnectedAccount({ CollectiveId: currentHost.id, service: 'stripe', username: 'acct_current' });
        const hostedPayee = await fakeCollective({ HostCollectiveId: formerHost.id });
        const regularExpense = await fakeExpense({
          type: ExpenseType.INVOICE,
          status: ExpenseStatuses.APPROVED,
          FromCollectiveId: hostedPayee.id,
          PayoutMethodId: (await fakePayoutMethod({ type: PayoutMethodTypes.BANK_ACCOUNT })).id,
          currency: 'USD',
          amount: 100e2,
          data: { stripePaymentIntent: { id: randStr('pi_fake') } },
        });
        await hostedPayee.update({ HostCollectiveId: currentHost.id });
        event.account = 'acct_former';
        event.data.object.id = regularExpense.data.stripePaymentIntent!.id;

        await webhook.stripePaymentIntentSucceeded(event);

        await regularExpense.reload();
        expect(regularExpense.status).to.eql(ExpenseStatuses.APPROVED);
        expect(transactions.createTransactionsFromPaidStripeExpense).to.not.have.been.called;
        expect(await models.Transaction.count({ where: { CollectiveId: hostedPayee.id } })).to.eql(0);
        assert.calledWithMatch(reportStub, sinon.match('cannot be paid by card'));
      });

      for (const accountLabel of ['the platform account', 'a connected account']) {
        it(`does not record the payment of a regular expense made on ${accountLabel}`, async () => {
          const reportStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
          await expense.update({ type: ExpenseType.INVOICE });
          event.account = accountLabel === 'a connected account' ? 'testUserName' : config.stripe.accountId;

          await webhook.stripePaymentIntentSucceeded(event);

          await expense.reload();
          expect(expense.status).to.eql(ExpenseStatuses.APPROVED);
          expect(transactions.createTransactionsFromPaidStripeExpense).to.not.have.been.called;
          assert.calledWithMatch(reportStub, sinon.match('cannot be paid by card'));
        });
      }

      it('does not record the payment of a platform invoice made on another Stripe account', async () => {
        const reportStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
        event.account = 'acct_other';

        await webhook.stripePaymentIntentSucceeded(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.APPROVED);
        expect(transactions.createTransactionsFromPaidStripeExpense).to.not.have.been.called;
        assert.calledWithMatch(reportStub, sinon.match('cannot be paid by card'));
      });

      it('does not record the payment of a platform invoice without a Stripe payout method', async () => {
        const reportStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.BANK_ACCOUNT });
        await expense.update({ PayoutMethodId: payoutMethod.id });

        await webhook.stripePaymentIntentSucceeded(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.APPROVED);
        expect(transactions.createTransactionsFromPaidStripeExpense).to.not.have.been.called;
        assert.calledWithMatch(reportStub, sinon.match('cannot be paid by card'));
      });

      it('does not move a regular expense to PROCESSING', async () => {
        const reportStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
        await expense.update({ type: ExpenseType.INVOICE });
        event.account = 'testUserName';

        await webhook.stripePaymentIntentProcessing(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.APPROVED);
        expect(expense.PaymentMethodId).to.be.null;
        assert.calledWithMatch(reportStub, sinon.match('cannot be paid by card'));
      });

      it('does not move a platform invoice to PROCESSING from another Stripe account', async () => {
        const reportStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
        event.account = 'acct_other';

        await webhook.stripePaymentIntentProcessing(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.APPROVED);
        assert.calledWithMatch(reportStub, sinon.match('cannot be paid by card'));
      });

      it('does not move a regular expense to ERROR on a failure event', async () => {
        const reportStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
        await expense.update({ type: ExpenseType.INVOICE, status: ExpenseStatuses.PROCESSING });
        event.account = 'testUserName';

        await webhook.stripePaymentIntentFailed(event);

        await expense.reload();
        expect(expense.status).to.eql(ExpenseStatuses.PROCESSING);
        assert.calledWithMatch(reportStub, sinon.match('cannot be paid by card'));
      });
    });
  });

  describe('createOrUpdatePaymentMethod()', () => {
    const PLATFORM_ACCOUNT_ID = config.stripe.accountId;

    it('matches a legacy platform PM that has no data.stripeAccount', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ CreatedByUserId: user.id });
      const stripePaymentMethodId = randStr('pm_legacy_');
      const existingPm = await fakePaymentMethod({
        CollectiveId: collective.id,
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        data: { stripePaymentMethodId },
      });
      const retrieveStub = sandbox.stub(stripe.paymentMethods, 'retrieve');

      const result = await webhook.createOrUpdatePaymentMethod(collective.id, user.id, PLATFORM_ACCOUNT_ID, {
        payment_method: stripePaymentMethodId,
      } as Stripe.PaymentIntent);

      expect(result.id).to.equal(existingPm.id);
      assert.notCalled(retrieveStub);
      const count = await models.PaymentMethod.count({ where: { data: { stripePaymentMethodId } } });
      expect(count).to.equal(1);
    });

    it('matches a platform PM that has data.stripeAccount set to the platform id', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ CreatedByUserId: user.id });
      const stripePaymentMethodId = randStr('pm_platform_');
      const existingPm = await fakePaymentMethod({
        CollectiveId: collective.id,
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        data: { stripePaymentMethodId, stripeAccount: PLATFORM_ACCOUNT_ID },
      });
      const retrieveStub = sandbox.stub(stripe.paymentMethods, 'retrieve');

      const result = await webhook.createOrUpdatePaymentMethod(collective.id, user.id, PLATFORM_ACCOUNT_ID, {
        payment_method: stripePaymentMethodId,
      } as Stripe.PaymentIntent);

      expect(result.id).to.equal(existingPm.id);
      assert.notCalled(retrieveStub);
      const count = await models.PaymentMethod.count({ where: { data: { stripePaymentMethodId } } });
      expect(count).to.equal(1);
    });
  });
});
