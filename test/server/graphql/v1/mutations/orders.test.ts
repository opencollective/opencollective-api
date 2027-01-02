import { expect } from 'chai';
import gql from 'fake-tag';
import { createSandbox } from 'sinon';

import OrderStatuses from '../../../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../../server/constants/paymentMethods';
import roles from '../../../../../server/constants/roles';
import { TransactionKind } from '../../../../../server/constants/transaction-kind';
import { idEncode } from '../../../../../server/graphql/v2/identifiers';
import { sleep } from '../../../../../server/lib/utils';
import models, { Order } from '../../../../../server/models';
import paypalPayment from '../../../../../server/paymentProviders/paypal/payment';
import creditcard from '../../../../../server/paymentProviders/stripe/creditcard';
import {
  fakeActiveHost,
  fakeCollective,
  fakeOrder,
  fakeOrganization,
  fakePaymentMethod,
  fakeTransaction,
  fakeUser,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const confirmOrderMutation = gql`
  mutation ConfirmOrder($order: OrderReferenceInput!) {
    confirmOrder(order: $order) {
      order {
        id
        status
      }
      stripeError {
        message
      }
    }
  }
`;

describe('server/graphql/v1/mutations/orders', () => {
  describe('confirmOrder', () => {
    const sandbox = createSandbox();
    let user, collective, host;

    before(async () => {
      await resetTestDB();
      host = await fakeActiveHost({ currency: 'USD' });
      collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
    });

    beforeEach(async () => {
      user = await fakeUser();
    });

    afterEach(() => sandbox.restore());

    /** Simulates a successful charge, slow enough for concurrent confirmations to overlap */
    const stubCharge = (provider: { processOrder: (order: Order) => unknown }) =>
      sandbox.stub(provider, 'processOrder').callsFake(async (order: Order) => {
        await sleep(100);
        return fakeTransaction({
          OrderId: order.id,
          type: 'CREDIT',
          kind: TransactionKind.CONTRIBUTION,
          amount: order.totalAmount,
          CollectiveId: order.CollectiveId,
          FromCollectiveId: order.FromCollectiveId,
          HostCollectiveId: host.id,
          CreatedByUserId: user.id,
        });
      });

    const createOrderToConfirm = async ({
      service = PAYMENT_METHOD_SERVICE.STRIPE,
      type = PAYMENT_METHOD_TYPE.CREDITCARD,
      recurring = false,
      paymentMethodAccountId = user.CollectiveId,
    } = {}) => {
      const paymentMethod = await fakePaymentMethod({ service, type, CollectiveId: paymentMethodAccountId });
      const order = await fakeOrder(
        {
          CreatedByUserId: user.id,
          FromCollectiveId: user.CollectiveId,
          CollectiveId: collective.id,
          PaymentMethodId: paymentMethod.id,
          totalAmount: 5000,
          currency: 'USD',
          ...(recurring ? { interval: 'month' } : { status: OrderStatuses.REQUIRE_CLIENT_CONFIRMATION }),
        },
        { withSubscription: recurring },
      );

      // A recurring contribution whose last charge failed
      if (recurring) {
        await order.update({ status: OrderStatuses.ERROR, processedAt: new Date() });
      }

      return order;
    };

    const confirm = (order: Order) =>
      graphqlQueryV2(confirmOrderMutation, { order: { id: idEncode(order.id, 'order') } }, user);

    const countContributionCredits = (order: Order) =>
      models.Transaction.count({ where: { OrderId: order.id, type: 'CREDIT', kind: TransactionKind.CONTRIBUTION } });

    it('confirms a contribution', async () => {
      const processOrder = stubCharge(creditcard);
      const order = await createOrderToConfirm();

      const result = await confirm(order);
      expect(result.errors).to.not.exist;
      expect(result.data.confirmOrder.order.status).to.eq(OrderStatuses.PAID);
      expect(processOrder.callCount).to.eq(1);
      expect(await countContributionCredits(order)).to.eq(1);

      await order.reload();
      expect(order.data?.lockedAt).to.not.exist;

      // Confirming again is refused
      const again = await confirm(order);
      expect(again.errors[0].message).to.match(/already been confirmed/);
      expect(processOrder.callCount).to.eq(1);
    });

    it('charges a contribution only once when it is confirmed several times at the same time', async () => {
      const processOrder = stubCharge(creditcard);
      const order = await createOrderToConfirm();

      const results = await Promise.all([confirm(order), confirm(order), confirm(order)]);
      expect(results.filter(result => !result.errors)).to.have.length(1);
      // The other requests wait for the first one, then report the status it left the order in
      results
        .filter(result => result.errors)
        .forEach(result => expect(result.errors[0].message).to.match(/already been confirmed/));
      expect(processOrder.callCount).to.eq(1);
      expect(await countContributionCredits(order)).to.eq(1);

      await order.reload();
      expect(order.status).to.eq(OrderStatuses.PAID);
      expect(order.data?.lockedAt).to.not.exist;
    });

    it('charges a failed recurring contribution only once when it is confirmed several times at the same time', async () => {
      const processOrder = stubCharge(creditcard);
      const order = await createOrderToConfirm({ recurring: true });

      const results = await Promise.all([confirm(order), confirm(order), confirm(order)]);
      expect(results.filter(result => !result.errors)).to.have.length(1);
      expect(processOrder.callCount).to.eq(1);
      expect(await countContributionCredits(order)).to.eq(1);

      await order.reload();
      expect(order.status).to.eq(OrderStatuses.ACTIVE);
      expect(order.data?.lockedAt).to.not.exist;
    });

    it('does not charge a contribution whose first payment failed', async () => {
      const processOrder = stubCharge(creditcard);
      const order = await createOrderToConfirm();
      await order.update({ status: OrderStatuses.ERROR });

      const result = await confirm(order);
      expect(result.errors[0].message).to.eq(
        'The payment for this contribution failed. Please make a new contribution.',
      );
      expect(processOrder.callCount).to.eq(0);
      await order.reload();
      expect(order.status).to.eq(OrderStatuses.ERROR);
    });

    for (const recurring of [false, true]) {
      it(`only confirms a ${recurring ? 'failed recurring' : 'one-time'} contribution if the user can still use its payment method`, async () => {
        const processOrder = stubCharge(creditcard);
        const organization = await fakeOrganization({ admin: user });
        const order = await createOrderToConfirm({ recurring, paymentMethodAccountId: organization.id });

        // The user is not an admin of the organization anymore
        await models.Member.destroy({
          where: { CollectiveId: organization.id, MemberCollectiveId: user.CollectiveId, role: roles.ADMIN },
        });
        const result = await confirm(order);
        expect(result.errors[0].message).to.match(/You don't have (enough )?permissions? to use this payment method/);
        expect(processOrder.callCount).to.eq(0);

        // The user is back in the organization
        await organization.addUserWithRole(user, roles.ADMIN);
        const secondResult = await confirm(order);
        expect(secondResult.errors).to.not.exist;
        expect(processOrder.callCount).to.eq(1);
      });
    }

    it('confirms a contribution paid with the card of an account that the user hosts', async () => {
      const processOrder = stubCharge(creditcard);
      const userHost = await fakeActiveHost({ admin: user });
      const hostedAccount = await fakeCollective({ HostCollectiveId: userHost.id });
      const order = await createOrderToConfirm({ paymentMethodAccountId: hostedAccount.id });

      const result = await confirm(order);
      expect(result.errors).to.not.exist;
      expect(processOrder.callCount).to.eq(1);
    });

    it('confirms a contribution after the expiry date that was recorded for its card', async () => {
      const processOrder = stubCharge(creditcard);
      const order = await createOrderToConfirm({ recurring: true });
      // Banks can renew a card, but the date that we recorded does not change
      const expiryDate = new Date('2020-01-31');
      await models.PaymentMethod.update({ expiryDate }, { where: { id: order.PaymentMethodId! } });

      const result = await confirm(order);
      expect(result.errors).to.not.exist;
      expect(processOrder.callCount).to.eq(1);
    });

    it('returns a coded error when the contribution stays locked by another process', async function () {
      this.timeout(30000);
      const processOrder = stubCharge(creditcard);
      const order = await createOrderToConfirm();
      await order.update({ data: { ...order.data, lockedAt: new Date() } });

      const result = await confirm(order);
      expect(result.errors[0].message).to.match(/already been processed, please try again later/);
      expect(result.errors[0].extensions.code).to.eq('OrderLocked');
      expect(processOrder.callCount).to.eq(0);
    });

    it('does not confirm a contribution whose contributor changed before the request gets the lock', async () => {
      const processOrder = stubCharge(creditcard);
      const order = await createOrderToConfirm();
      const otherUser = await fakeUser();

      // Change the contributor after the request checked the permissions, before it locks the order
      const originalLock = models.Order.prototype.lock;
      sandbox.stub(models.Order.prototype, 'lock').callsFake(async function (this: Order, ...args) {
        await models.Order.update({ FromCollectiveId: otherUser.CollectiveId }, { where: { id: order.id } });
        return originalLock.apply(this, args);
      });

      const result = await confirm(order);
      expect(result.errors[0].message).to.match(/You don't have permission to confirm this order/);
      expect(processOrder.callCount).to.eq(0);
      await order.reload();
      expect(order.status).to.eq(OrderStatuses.REQUIRE_CLIENT_CONFIRMATION);
      expect(order.data?.lockedAt).to.not.exist;
    });

    it('returns the payment processor response when the payment requires an action, and can be confirmed again', async () => {
      const order = await createOrderToConfirm();
      const actionRequired = Object.assign(new Error('Payment Intent require action'), {
        stripeResponse: { paymentIntent: { id: 'pi_test', status: 'requires_action' } },
      });
      sandbox.stub(creditcard, 'processOrder').rejects(actionRequired);

      const result = await confirm(order);
      expect(result.errors).to.not.exist;
      expect(result.data.confirmOrder.stripeError.message).to.eq('Payment Intent require action');
      await order.reload();
      expect(order.status).to.eq(OrderStatuses.REQUIRE_CLIENT_CONFIRMATION);
      expect(order.data?.lockedAt).to.not.exist;

      sandbox.restore();
      stubCharge(creditcard);
      const retry = await confirm(order);
      expect(retry.errors).to.not.exist;
      expect(retry.data.confirmOrder.order.status).to.eq(OrderStatuses.PAID);
    });

    it('releases the contribution when processing it fails', async () => {
      const order = await createOrderToConfirm();
      sandbox.stub(creditcard, 'processOrder').rejects(new Error('Processing failed'));

      const result = await confirm(order);
      expect(result.errors[0].message).to.match(/Processing failed/);
      await order.reload();
      expect(order.data?.lockedAt).to.not.exist;
    });

    it('confirms a PayPal contribution, whose provider records the payment under its own lock', async () => {
      const order = await createOrderToConfirm({
        service: PAYMENT_METHOD_SERVICE.PAYPAL,
        type: PAYMENT_METHOD_TYPE.PAYMENT,
      });
      let wasLockedWhileProcessing: boolean | undefined;
      sandbox.stub(paypalPayment, 'processOrder').callsFake(async (orderToProcess: Order) => {
        wasLockedWhileProcessing = (await models.Order.findByPk(orderToProcess.id)).isLocked();
        return fakeTransaction({
          OrderId: orderToProcess.id,
          type: 'CREDIT',
          kind: TransactionKind.CONTRIBUTION,
          amount: orderToProcess.totalAmount,
          CollectiveId: orderToProcess.CollectiveId,
          FromCollectiveId: orderToProcess.FromCollectiveId,
          HostCollectiveId: host.id,
          CreatedByUserId: user.id,
        });
      });

      const result = await confirm(order);
      expect(result.errors).to.not.exist;
      expect(result.data.confirmOrder.order.status).to.eq(OrderStatuses.PAID);
      expect(wasLockedWhileProcessing).to.be.false;
    });
  });
});
