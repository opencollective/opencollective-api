import { expect } from 'chai';
import { createSandbox } from 'sinon';
import type Stripe from 'stripe';

import OrderStatuses from '../../../../server/constants/order-status';
import * as SentryLib from '../../../../server/lib/sentry';
import stripe from '../../../../server/lib/stripe';
import { syncOrder } from '../../../../server/lib/stripe/sync-order';
import models from '../../../../server/models';
import {
  fakeCollective,
  fakeConnectedAccount,
  fakeHost,
  fakeOrder,
  fakeTransaction,
} from '../../../test-helpers/fake-data';
import { resetTestDB } from '../../../utils';

describe('server/lib/stripe/sync-order', () => {
  const sandbox = createSandbox();

  before(resetTestDB);
  afterEach(() => sandbox.restore());

  describe('syncOrder', () => {
    const setupOrderWithRecordedCharge = async (
      chargeId: string,
      { interval = null, withSubscription = false }: { interval?: 'month' | 'year'; withSubscription?: boolean } = {},
    ) => {
      const host = await fakeHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'stripe', username: 'acct_host' });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await fakeOrder(
        {
          CollectiveId: collective.id,
          status: OrderStatuses.NEW,
          totalAmount: 1000,
          currency: 'USD',
          interval,
          data: { stripePaymentIntent: { id: `pi_${chargeId}`, status: 'processing' } },
        },
        { withSubscription },
      );
      // The webhook recorded the charge, then a side effect failed before the order was updated
      const transaction = await fakeTransaction(
        {
          OrderId: order.id,
          CollectiveId: collective.id,
          HostCollectiveId: host.id,
          amount: 1000,
          data: { charge: { id: `ch_${chargeId}` } as Stripe.Charge },
        },
        { createDoubleEntry: true },
      );

      sandbox.stub(stripe.paymentIntents, 'retrieve').resolves({
        id: `pi_${chargeId}`,
        status: 'succeeded',
        amount: 1000,
        currency: 'usd',
        latest_charge: `ch_${chargeId}`, // eslint-disable-line camelcase
        charges: { data: [{ id: `ch_${chargeId}`, status: 'succeeded' }] },
      } as any); // eslint-disable-line @typescript-eslint/no-explicit-any

      return { order, transaction };
    };

    it('marks a NEW order as paid when its charge is already recorded', async () => {
      const { order, transaction } = await setupOrderWithRecordedCharge('stuck1');
      const loaded = await models.Order.findByPk(order.id, { include: [{ association: 'collective' }] });
      await syncOrder(loaded);

      await order.reload();
      expect(order.status).to.equal(OrderStatuses.PAID);
      // Set to when the charge was recorded (either side of the double entry)
      expect(order.processedAt.getTime()).to.be.closeTo(transaction.createdAt.getTime(), 1000);
      expect(order.data.stripePaymentIntent).to.be.undefined;
      expect(order.data.previousStripePaymentIntents.map(pi => pi.id)).to.deep.equal(['pi_stuck1']);
    });

    it('does not update the order in dry run', async () => {
      const { order } = await setupOrderWithRecordedCharge('stuck2');
      const loaded = await models.Order.findByPk(order.id, { include: [{ association: 'collective' }] });
      await syncOrder(loaded, { IS_DRY: true });

      await order.reload();
      expect(order.status).to.equal(OrderStatuses.NEW);
      expect(order.data.stripePaymentIntent.id).to.equal('pi_stuck2');
    });

    it('does not settle the first charge of a recurring contribution, and reports it', async () => {
      const reportStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
      const { order } = await setupOrderWithRecordedCharge('stuck3', { interval: 'month' });
      const loaded = await models.Order.findByPk(order.id, { include: [{ association: 'collective' }] });
      await syncOrder(loaded);

      await order.reload();
      // Marking it PAID without creating the subscription would end the recurring contribution silently
      expect(order.status).to.equal(OrderStatuses.NEW);
      expect(order.SubscriptionId).to.be.null;
      expect(order.data.stripePaymentIntent.id).to.equal('pi_stuck3');
      expect(reportStub.calledOnce).to.be.true;
      expect(reportStub.firstCall.args[1].extra).to.include({
        orderId: order.id,
        chargeId: 'ch_stuck3',
      });
      expect(order.data.staleNewReportedAt).to.exist;

      // The hourly cron picks it up again: it is not reported twice
      const reloaded = await models.Order.findByPk(order.id, { include: [{ association: 'collective' }] });
      await syncOrder(reloaded);
      expect(reportStub.calledOnce).to.be.true;
    });

    it('does not settle a NEW order that already has a subscription, and reports it', async () => {
      const reportStub = sandbox.stub(SentryLib, 'reportMessageToSentry');
      const { order } = await setupOrderWithRecordedCharge('stuck4', { interval: 'month', withSubscription: true });
      expect(order.SubscriptionId).to.exist;
      const loaded = await models.Order.findByPk(order.id, { include: [{ association: 'collective' }] });
      await syncOrder(loaded);

      await order.reload();
      expect(order.status).to.equal(OrderStatuses.NEW);
      expect(order.data.stripePaymentIntent.id).to.equal('pi_stuck4');
      expect(reportStub.calledOnce).to.be.true;
    });

    it('does not cancel an order whose charge belongs to another order in dry run', async () => {
      const { order: otherOrder } = await setupOrderWithRecordedCharge('stuck5');
      const order = await fakeOrder(
        {
          CollectiveId: otherOrder.CollectiveId,
          status: OrderStatuses.NEW,
          data: { stripePaymentIntent: { id: 'pi_stuck5', status: 'processing' } },
        },
        { withSubscription: false },
      );
      const loaded = await models.Order.findByPk(order.id, { include: [{ association: 'collective' }] });
      await syncOrder(loaded, { IS_DRY: true });

      await order.reload();
      expect(order.status).to.equal(OrderStatuses.NEW);
      expect(order.data.stripePaymentIntent.id).to.equal('pi_stuck5');
    });

    it('does not overwrite an order settled by the webhook after the cron loaded it', async () => {
      const { order } = await setupOrderWithRecordedCharge('stuck6');
      const loaded = await models.Order.findByPk(order.id, { include: [{ association: 'collective' }] });
      // The webhook settles the order while the cron still holds the NEW row in memory
      const processedAt = new Date('2026-01-01T00:00:00Z');
      await order.update({ status: OrderStatuses.PAID, processedAt, data: { customData: { settledBy: 'webhook' } } });
      expect(loaded.status).to.equal(OrderStatuses.NEW);

      await syncOrder(loaded);

      await order.reload();
      expect(order.status).to.equal(OrderStatuses.PAID);
      expect(order.processedAt.getTime()).to.equal(processedAt.getTime());
      expect(order.data).to.deep.equal({ customData: { settledBy: 'webhook' } });
    });

    it('does not settle an order that moved to a newer payment intent after the cron loaded it', async () => {
      const { order } = await setupOrderWithRecordedCharge('stuck7');
      const loaded = await models.Order.findByPk(order.id, { include: [{ association: 'collective' }] });
      // The contributor retried with a new payment intent while the cron still holds the old one in memory
      await order.update({ data: { ...order.data, stripePaymentIntent: { id: 'pi_newer', status: 'processing' } } });

      await syncOrder(loaded);

      await order.reload();
      expect(order.status).to.equal(OrderStatuses.NEW);
      expect(order.data.stripePaymentIntent.id).to.equal('pi_newer');
      expect(order.data.previousStripePaymentIntents).to.be.undefined;
    });
  });
});
