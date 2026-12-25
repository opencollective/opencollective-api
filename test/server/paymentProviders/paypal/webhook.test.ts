/* eslint-disable camelcase */

import * as SentrySdk from '@sentry/node';
import { expect } from 'chai';
import config from 'config';
import { createSandbox, SinonSandbox } from 'sinon';

import ActivityTypes from '../../../../server/constants/activities';
import OrderStatuses from '../../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../server/constants/paymentMethods';
import { TransactionKind } from '../../../../server/constants/transaction-kind';
import { TransactionTypes } from '../../../../server/constants/transactions';
import errors from '../../../../server/lib/errors';
import * as PaymentsLib from '../../../../server/lib/payments';
import * as PaypalLib from '../../../../server/lib/paypal';
import * as Sentry from '../../../../server/lib/sentry';
import models from '../../../../server/models';
import Order from '../../../../server/models/Order';
import * as PaypalApi from '../../../../server/paymentProviders/paypal/api';
import * as paypalPayment from '../../../../server/paymentProviders/paypal/payment';
import paypalWebhook from '../../../../server/paymentProviders/paypal/webhook';
import {
  fakeCollective,
  fakeConnectedAccount,
  fakeHost,
  fakeOrder,
  fakePaymentMethod,
  fakeTier,
  fakeTransaction,
} from '../../../test-helpers/fake-data';
import { makeGenericRequest, resetTestDB, seedDefaultVendors } from '../../../utils';

const createOrderWithSubscription = async (params = {}): Promise<Order> => {
  const paymentMethod = await fakePaymentMethod({
    service: PAYMENT_METHOD_SERVICE.PAYPAL,
    type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
  });
  return fakeOrder(
    {
      PaymentMethodId: paymentMethod.id,
      subscription: { paypalSubscriptionId: paymentMethod.token },
      ...params,
    },
    { withSubscription: true },
  );
};

type PayPalSubscriptionSaleRefundEventType = 'PAYMENT.SALE.REFUNDED' | 'PAYMENT.SALE.REVERSED';

const PAYPAL_SUBSCRIPTION_SALE_WEBHOOK_CASES: Array<{
  eventType: PayPalSubscriptionSaleRefundEventType;
  buildBody: (saleId: string) => Record<string, unknown>;
}> = [
  {
    eventType: 'PAYMENT.SALE.REFUNDED',
    buildBody: saleId => ({ resource: { sale_id: saleId, transaction_fee: { value: '1.20' } } }),
  },
  {
    eventType: 'PAYMENT.SALE.REVERSED',
    // PayPal sends a Refund object (resource_type = "refund"): `id` is the reversal ID, `sale_id` the original sale
    buildBody: saleId => ({ resource_type: 'refund', resource: { id: `REVERSAL-${saleId}`, sale_id: saleId } }),
  },
];

const callPayPalWebhook = (hostId: number, body: Record<string, unknown>) =>
  paypalWebhook(
    makeGenericRequest({
      params: { hostId: String(hostId) },
      body,
    }),
  );

const callPayPalSubscriptionSaleWebhook = (
  hostId: number,
  eventType: PayPalSubscriptionSaleRefundEventType,
  body: Record<string, unknown>,
) => callPayPalWebhook(hostId, { event_type: eventType, ...body });

async function setupPayPalSubscriptionContributionCredit(params: {
  saleId: string;
  amount?: number;
  extraTransactionData?: Record<string, unknown>;
}) {
  const host = await fakeHost();
  await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
  const collective = await fakeCollective({ HostCollectiveId: host.id });
  const order = await createOrderWithSubscription({ CollectiveId: collective.id, status: 'ACTIVE' });
  const originalTransaction = await fakeTransaction(
    {
      type: TransactionTypes.CREDIT,
      kind: TransactionKind.CONTRIBUTION,
      isRefund: false,
      RefundTransactionId: null,
      OrderId: order.id,
      CollectiveId: collective.id,
      HostCollectiveId: host.id,
      PaymentMethodId: order.PaymentMethodId,
      amount: params.amount ?? 1000,
      data: { paypalCaptureId: params.saleId, ...params.extraTransactionData },
    },
    { createDoubleEntry: true },
  );
  return { host, originalTransaction };
}

describe('server/paymentProviders/paypal/webhook', () => {
  let sandbox: SinonSandbox;

  before(async () => {
    await resetTestDB();
    sandbox = createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('malformed requests', () => {
    const callWithRawHostId = (hostId: string, body: Record<string, unknown>) =>
      paypalWebhook(makeGenericRequest({ params: { hostId }, body }));

    for (const hostId of ['notanid', 'abc', '%20', 'Infinity', '1e5', "1'", '-1', '0x1', '99999999999']) {
      it(`rejects invalid host ID "${hostId}" with a 400, without reporting to sentry`, async () => {
        const reportErrorStub = sandbox.stub(Sentry, 'reportErrorToSentry');
        const error = await callWithRawHostId(hostId, {
          event_type: 'PAYMENT.CAPTURE.COMPLETED',
          resource: { id: 'x' },
        }).catch(e => e);
        expect(error).to.be.instanceOf(errors.BadRequest);
        expect(error.code).to.eq(400);
        expect(reportErrorStub).to.not.have.been.called;
      });
    }

    for (const eventType of [
      'PAYMENT.CAPTURE.COMPLETED',
      'PAYMENT.SALE.COMPLETED',
      'BILLING.SUBSCRIPTION.ACTIVATED',
      'PAYMENT.CAPTURE.REFUNDED',
    ]) {
      it(`rejects ${eventType} events without a resource with a 400, without reporting to sentry`, async () => {
        const host = await fakeHost();
        const reportErrorStub = sandbox.stub(Sentry, 'reportErrorToSentry');
        for (const resource of [undefined, null, 'x', ['x']]) {
          const error = await callPayPalWebhook(host.id, { id: 'WH-T', event_type: eventType, resource }).catch(e => e);
          expect(error).to.be.instanceOf(errors.BadRequest);
          expect(error.code).to.eq(400);
        }
        expect(reportErrorStub).to.not.have.been.called;
      });
    }

    it('still ignores unhandled events without a resource', async () => {
      const host = await fakeHost();
      await expect(callPayPalWebhook(host.id, { event_type: 'PAYMENT.PAYOUTSBATCH.SUCCESS' })).to.be.fulfilled;
      await expect(callPayPalWebhook(host.id, { event_type: 'UNKNOWN.EVENT' })).to.be.fulfilled;
    });

    it('rejects PAYMENT.CAPTURE.REFUNDED for unknown hosts or hosts without PayPal with a 404, without reporting', async () => {
      const reportErrorStub = sandbox.stub(Sentry, 'reportErrorToSentry');
      const validateStub = sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
      const hostWithoutPaypal = await fakeHost();
      for (const hostId of [999999999, hostWithoutPaypal.id]) {
        const error = await callPayPalWebhook(hostId, {
          event_type: 'PAYMENT.CAPTURE.REFUNDED',
          resource: { id: '1AB12345CD678901E' },
        }).catch(e => e);
        expect(error).to.be.instanceOf(errors.NotFound);
        expect(error.code).to.eq(404);
      }
      expect(validateStub).to.not.have.been.called;
      expect(reportErrorStub).to.not.have.been.called;
    });
  });

  describe('PAYMENT.SALE.COMPLETED', () => {
    const callPaymentSaleCompleted = (hostId: number, body: Record<string, unknown>) =>
      callPayPalWebhook(hostId, { event_type: 'PAYMENT.SALE.COMPLETED', ...body });

    it('ignores if sale is not related to a subscription', async () => {
      const host = await fakeHost();
      await expect(callPaymentSaleCompleted(host.id, { resource: {} })).to.be.fulfilled;
    });

    it('succeeds if order does not exist (left to the ledger sync), but logs a warning to sentry', async () => {
      const host = await fakeHost();
      const reportMessageStub = sandbox.stub(Sentry, 'reportMessageToSentry');
      const reportErrorStub = sandbox.stub(Sentry, 'reportErrorToSentry');
      const body = { resource: { billing_agreement_id: 'FakeBillingAgreement' } };
      await expect(callPaymentSaleCompleted(host.id, body)).to.be.fulfilled;
      expect(reportErrorStub).to.not.have.been.called;
      expect(reportMessageStub).to.have.been.calledOnce;
      expect(reportMessageStub.args[0][0]).to.eq('No order found for PayPal subscription sale');
      expect(reportMessageStub.args[0][1]).to.deep.eq({
        feature: 'PAYPAL_DONATIONS',
        severity: 'warning',
        extra: { body: { event_type: 'PAYMENT.SALE.COMPLETED', ...body } },
      });
    });

    it('succeeds if collective has no host (order not matched for hostId)', async () => {
      const host = await fakeHost();
      const collective = await fakeCollective({ HostCollectiveId: null });
      const order = await createOrderWithSubscription({ CollectiveId: collective.id });
      const reportMessageStub = sandbox.stub(Sentry, 'reportMessageToSentry');
      await expect(callPaymentSaleCompleted(host.id, { resource: { billing_agreement_id: order.paymentMethod.token } }))
        .to.be.fulfilled;
      expect(reportMessageStub).to.have.been.calledOnce;
    });

    it('fails with a conflict, without reporting to sentry, if the order is locked', async () => {
      const host = await fakeHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await createOrderWithSubscription({ CollectiveId: collective.id });
      await order.update({ data: { ...order.data, lockedAt: new Date() } });
      const reportErrorStub = sandbox.stub(Sentry, 'reportErrorToSentry');
      const validateStub = sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
      const error = await callPaymentSaleCompleted(host.id, {
        resource: { billing_agreement_id: order.paymentMethod.token },
      }).catch(e => e);
      expect(error).to.be.instanceOf(errors.ConflictError);
      expect(error.code).to.eq(409);
      expect(error.message).to.eq('This order is already been processed, please try again later');
      expect(reportErrorStub).to.not.have.been.called;
      expect(validateStub).to.not.have.been.called;
    });

    it('fails if host does not have PayPal', async () => {
      const host = await fakeHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await createOrderWithSubscription({ CollectiveId: collective.id });
      await expect(
        callPaymentSaleCompleted(host.id, { resource: { billing_agreement_id: order.paymentMethod.token } }),
      ).to.be.rejectedWith(`Host ${host.slug} is not connected to paypal`);
    });

    it('fails if webhook event is invalid', async () => {
      const host = await fakeHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await createOrderWithSubscription({ CollectiveId: collective.id });

      sandbox.stub(PaypalLib, 'validateWebhookEvent').rejects(new Error('Invalid webhook request'));
      await expect(
        callPaymentSaleCompleted(host.id, { resource: { billing_agreement_id: order.paymentMethod.token } }),
      ).to.be.rejectedWith('Invalid webhook request');
    });

    it('records the sale and activates subscription', async () => {
      const host = await fakeHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await createOrderWithSubscription({
        CollectiveId: collective.id,
        status: 'PENDING',
      });

      sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
      await callPaymentSaleCompleted(host.id, {
        resource: {
          billing_agreement_id: order.paymentMethod.token,
          amount: { total: '12.00', currency: 'USD' },
          transaction_fee: { value: '1.20', currency: 'USD' },
        },
      });

      const transaction = await models.Transaction.findOne({
        where: { OrderId: order.id, type: 'CREDIT', kind: 'CONTRIBUTION' },
      });
      await models.Transaction.validate(transaction);
      expect(transaction.amount).to.eq(1200);
      expect(transaction.paymentProcessorFeeInHostCurrency).to.eq(-120);
      await order.reload();
      expect(order.status).to.eq('ACTIVE');
    });

    for (const status of [OrderStatuses.CANCELLED, OrderStatuses.PAUSED]) {
      it(`records a late sale without reactivating a ${status} order`, async () => {
        const host = await fakeHost();
        await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const order = await createOrderWithSubscription({ CollectiveId: collective.id, status });
        await order.Subscription.update({ isActive: false, deactivatedAt: new Date(), nextChargeDate: null });

        sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
        await callPaymentSaleCompleted(host.id, {
          resource: {
            id: `LATE-SALE-${status}`,
            billing_agreement_id: order.paymentMethod.token,
            amount: { total: '12.00', currency: 'USD' },
            transaction_fee: { value: '1.20', currency: 'USD' },
          },
        });

        const transaction = await models.Transaction.findOne({
          where: { OrderId: order.id, type: 'CREDIT', kind: 'CONTRIBUTION' },
        });
        expect(transaction.amount).to.eq(1200);
        await order.reload({ include: [{ association: 'Subscription' }] });
        expect(order.status).to.eq(status);
        expect(order.Subscription.isActive).to.be.false;
        expect(order.Subscription.nextChargeDate).to.be.null;
        expect(order.Subscription.chargeNumber).to.eq(1);
      });
    }

    it('uses the order as committed when the lock is acquired, not as loaded before', async () => {
      const host = await fakeHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const tier = await fakeTier({ CollectiveId: collective.id });
      const order = await createOrderWithSubscription({
        CollectiveId: collective.id,
        TierId: tier.id,
        status: 'ACTIVE',
      });

      // The tier is removed from the order after the webhook loaded it, before it acquires the lock
      const lock = Order.prototype.lock;
      sandbox.stub(Order.prototype, 'lock').callsFake(async function (this: Order, ...args: Parameters<typeof lock>) {
        await models.Order.update({ TierId: null }, { where: { id: this.id } });
        return lock.apply(this, args);
      });

      sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
      await callPaymentSaleCompleted(host.id, {
        resource: {
          billing_agreement_id: order.paymentMethod.token,
          amount: { total: '12.00', currency: 'USD' },
          transaction_fee: { value: '1.20', currency: 'USD' },
        },
      });

      const members = await models.Member.findAll({
        where: { MemberCollectiveId: order.FromCollectiveId, CollectiveId: collective.id, role: 'BACKER' },
      });
      expect(members.map(m => m.TierId)).to.deep.eq([null]);
      await order.reload();
      expect(order.TierId).to.be.null;
      expect((await order.getSubscription()).chargeNumber).to.eq(1);
    });

    it('releases the lock when a pending tier change is applied', async () => {
      const host = await fakeHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
      const collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
      const tier = await fakeTier({ CollectiveId: collective.id, amountType: 'FIXED', amount: 1000, currency: 'USD' });
      const order = await createOrderWithSubscription({
        CollectiveId: collective.id,
        TierId: null,
        currency: 'USD',
        quantity: 1,
        status: 'ACTIVE',
        data: { pendingTierChange: { TierId: tier.id, previousTierId: null, requestedAt: new Date().toISOString() } },
      });

      sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
      await callPaymentSaleCompleted(host.id, {
        resource: {
          billing_agreement_id: order.paymentMethod.token,
          amount: { total: '12.00', currency: 'USD' },
          transaction_fee: { value: '1.20', currency: 'USD' },
        },
      });

      await order.reload();
      expect(order.TierId).to.eq(tier.id);
      expect(order.data.pendingTierChange).to.not.exist;
      expect(order.data.lockedAt).to.not.exist;
    });

    it('records a thirdparty payment outcome metric for the successful recurring payment', async () => {
      const host = await fakeHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await createOrderWithSubscription({
        CollectiveId: collective.id,
        status: 'PENDING',
      });

      sandbox.stub(config, 'sentry').value({ dsn: 'https://sentry.io/123' });
      const metricsCountStub = sandbox.stub(SentrySdk.metrics, 'count');
      sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
      await callPaymentSaleCompleted(host.id, {
        resource: {
          id: 'SALE123',
          billing_agreement_id: order.paymentMethod.token,
          amount: { total: '12.00', currency: 'USD' },
          transaction_fee: { value: '1.20', currency: 'USD' },
        },
      });

      expect(metricsCountStub).to.have.been.calledOnce;
      expect(metricsCountStub.firstCall.args).to.deep.equal([
        'thirdparty.paypal.payment.succeeded',
        1,
        { attributes: { flow: 'contribution', method: 'subscription' } },
      ]);
    });

    it('does not record the metric again when the sale event is redelivered', async () => {
      const host = await fakeHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await createOrderWithSubscription({
        CollectiveId: collective.id,
        status: 'PENDING',
      });

      sandbox.stub(config, 'sentry').value({ dsn: 'https://sentry.io/123' });
      const metricsCountStub = sandbox.stub(SentrySdk.metrics, 'count');
      sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
      const body = {
        resource: {
          id: 'SALE123',
          billing_agreement_id: order.paymentMethod.token,
          amount: { total: '12.00', currency: 'USD' },
          transaction_fee: { value: '1.20', currency: 'USD' },
        },
      };

      await callPaymentSaleCompleted(host.id, body);
      await callPaymentSaleCompleted(host.id, body);

      expect(metricsCountStub).to.have.been.calledOnce;
    });
  });

  describe('PAYMENT.CAPTURE.COMPLETED', () => {
    it('records a thirdparty payment outcome metric for the successful one-time payment', async () => {
      const host = await fakeHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const paymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.PAYPAL,
        type: PAYMENT_METHOD_TYPE.PAYMENT,
      });
      const order = await fakeOrder({
        CollectiveId: collective.id,
        FromCollectiveId: paymentMethod.CollectiveId,
        PaymentMethodId: paymentMethod.id,
        status: OrderStatuses.NEW,
        data: { paypalCaptureId: 'PAYCAPTURE123' },
      });

      sandbox.stub(config, 'sentry').value({ dsn: 'https://sentry.io/123' });
      const metricsCountStub = sandbox.stub(SentrySdk.metrics, 'count');
      sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
      sandbox
        .stub(paypalPayment, 'recordPaypalCapture')
        .callsFake(async () => fakeTransaction({ OrderId: order.id, data: { paypalCaptureId: 'PAYCAPTURE123' } }));

      await callPayPalWebhook(host.id, {
        event_type: 'PAYMENT.CAPTURE.COMPLETED',
        resource: { id: 'PAYCAPTURE123', amount: { total: '12.00', currency: 'USD' } },
      });

      expect(metricsCountStub).to.have.been.calledOnce;
      expect(metricsCountStub.firstCall.args).to.deep.equal([
        'thirdparty.paypal.payment.succeeded',
        1,
        { attributes: { flow: 'contribution', method: 'payment' } },
      ]);
    });

    it('does nothing if the capture transaction was already recorded (e.g. by the synchronous flow)', async () => {
      const host = await fakeHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const paymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.PAYPAL,
        type: PAYMENT_METHOD_TYPE.PAYMENT,
      });
      const order = await fakeOrder({
        CollectiveId: collective.id,
        FromCollectiveId: paymentMethod.CollectiveId,
        PaymentMethodId: paymentMethod.id,
        status: OrderStatuses.NEW,
        data: { paypalCaptureId: 'PAYCAPTURE-DUP' },
      });
      await fakeTransaction({ OrderId: order.id, data: { paypalCaptureId: 'PAYCAPTURE-DUP' } });

      sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
      const recordPaypalCaptureStub = sandbox.stub(paypalPayment, 'recordPaypalCapture');

      await callPayPalWebhook(host.id, {
        event_type: 'PAYMENT.CAPTURE.COMPLETED',
        resource: { id: 'PAYCAPTURE-DUP', amount: { total: '12.00', currency: 'USD' } },
      });

      expect(recordPaypalCaptureStub).to.not.have.been.called;
      const processedActivitiesCount = await models.Activity.count({
        where: { OrderId: order.id, type: ActivityTypes.ORDER_PROCESSED },
      });
      expect(processedActivitiesCount).to.eq(0);
    });
  });

  describe('BILLING.SUBSCRIPTION.CANCELLED', () => {
    const callSubscriptionCancelled = (hostId: number, body: Record<string, unknown>) =>
      callPayPalWebhook(hostId, { event_type: 'BILLING.SUBSCRIPTION.CANCELLED', ...body });

    it('succeed if order does not exists, but logs an error to sentry', async () => {
      const host = await fakeHost();
      const stub = sandbox.stub(Sentry, 'reportMessageToSentry');
      await expect(callSubscriptionCancelled(host.id, { resource: { id: 'FakeBillingAgreement' } })).to.be.fulfilled;
      expect(stub).to.have.been.called;
      expect(stub.args[0][0]).to.match(/No order found while cancelling PayPal subscription/);
      expect(stub.args[0][1]).to.deep.eq({
        feature: 'PAYPAL_DONATIONS',
        severity: 'warning',
        extra: {
          body: {
            event_type: 'BILLING.SUBSCRIPTION.CANCELLED',
            resource: { id: 'FakeBillingAgreement' },
          },
        },
      });
    });

    it('succeeds if collective has no host (order not matched for hostId)', async () => {
      const host = await fakeHost();
      const collective = await fakeCollective({ HostCollectiveId: null });
      const order = await createOrderWithSubscription({ CollectiveId: collective.id });
      const stub = sandbox.stub(Sentry, 'reportMessageToSentry');
      await expect(callSubscriptionCancelled(host.id, { resource: { id: order.paymentMethod.token } })).to.be.fulfilled;
      expect(stub).to.have.been.called;
    });

    it('fails if host does not have PayPal', async () => {
      const host = await fakeHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await createOrderWithSubscription({ CollectiveId: collective.id });
      await expect(
        callSubscriptionCancelled(host.id, { resource: { id: order.paymentMethod.token } }),
      ).to.be.rejectedWith(`Host ${host.slug} is not connected to paypal`);
    });

    it('fails if webhook event is invalid', async () => {
      const host = await fakeHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await createOrderWithSubscription({ CollectiveId: collective.id });

      sandbox.stub(PaypalLib, 'validateWebhookEvent').rejects(new Error('Invalid webhook request'));
      await expect(
        callSubscriptionCancelled(host.id, { resource: { id: order.paymentMethod.token } }),
      ).to.be.rejectedWith('Invalid webhook request');
    });

    it('marks the order as cancelled and stores the reason', async () => {
      const host = await fakeHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await createOrderWithSubscription({
        CollectiveId: collective.id,
        status: 'ACTIVE',
      });

      sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
      await callSubscriptionCancelled(host.id, {
        resource: {
          id: order.paymentMethod.token,
          status_change_note: 'Cancelling because I received too many potatoes. This is outrageous!',
        },
      });

      await order.reload();
      expect(order.status).to.eq('CANCELLED');
      expect(order.data.paypalStatusChangeNote).to.eq(
        'Cancelling because I received too many potatoes. This is outrageous!',
      );
    });
  });

  describe('PAYMENT.SALE.REFUNDED', () => {
    const callPaymentSaleRefunded = (hostId: number, body: Record<string, unknown>) =>
      callPayPalWebhook(hostId, { event_type: 'PAYMENT.SALE.REFUNDED', ...body });

    it('ignores if resource has no sale_id', async () => {
      const host = await fakeHost();
      await expect(callPaymentSaleRefunded(host.id, { resource: {} })).to.be.fulfilled;
    });

    it('ignores if no transaction matches the sale_id', async () => {
      const host = await fakeHost();
      await expect(callPaymentSaleRefunded(host.id, { resource: { sale_id: 'unknown-sale-id' } })).to.be.fulfilled;
    });

    it('fails if webhook event is invalid', async () => {
      const host = await fakeHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await createOrderWithSubscription({ CollectiveId: collective.id });
      const saleId = 'SALE-001';
      await fakeTransaction(
        {
          type: TransactionTypes.CREDIT,
          kind: TransactionKind.CONTRIBUTION,
          isRefund: false,
          RefundTransactionId: null,
          OrderId: order.id,
          CollectiveId: collective.id,
          HostCollectiveId: host.id,
          PaymentMethodId: order.PaymentMethodId,
          data: { paypalCaptureId: saleId },
        },
        {
          createDoubleEntry: true,
        },
      );

      sandbox.stub(PaypalLib, 'validateWebhookEvent').rejects(new Error('Invalid webhook request'));
      await expect(
        callPaymentSaleRefunded(host.id, { resource: { sale_id: saleId, transaction_fee: { value: '1.20' } } }),
      ).to.be.rejectedWith('Invalid webhook request');
    });

    it('creates a refund transaction for the matching sale', async () => {
      const host = await fakeHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await createOrderWithSubscription({ CollectiveId: collective.id, status: 'ACTIVE' });
      const saleId = 'SALE-002';
      const originalTransaction = await fakeTransaction(
        {
          type: TransactionTypes.CREDIT,
          kind: TransactionKind.CONTRIBUTION,
          isRefund: false,
          RefundTransactionId: null,
          OrderId: order.id,
          CollectiveId: collective.id,
          HostCollectiveId: host.id,
          PaymentMethodId: order.PaymentMethodId,
          amount: 1000,
          data: { paypalCaptureId: saleId },
        },
        {
          createDoubleEntry: true,
        },
      );

      const refundId = 'REFUND-002';
      sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
      await callPaymentSaleRefunded(host.id, {
        resource: { id: refundId, sale_id: saleId, transaction_fee: { value: '0.50' } },
      });

      const refundTransaction = await models.Transaction.findOne({
        where: { RefundTransactionId: originalTransaction.id },
      });
      expect(refundTransaction).to.exist;
      expect(refundTransaction.data.isRefundedFromPayPal).to.be.true;
      expect(refundTransaction.data.paypalRefundId).to.equal(refundId);
      expect(refundTransaction.data.refund).to.exist;
      // Original transaction data (e.g. paypalCaptureId) is preserved on the refund transaction
      expect(refundTransaction.data.paypalCaptureId).to.equal(saleId);
    });

    it('uses refund_from_transaction_fee as the refunded PayPal fee', async () => {
      const saleId = 'SALE-REFUND-FEE';
      const { host } = await setupPayPalSubscriptionContributionCredit({ saleId });
      sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
      const createRefundTransactionStub = sandbox.stub(PaymentsLib, 'createRefundTransaction').resolves(null);
      await callPaymentSaleRefunded(host.id, {
        resource: {
          id: 'REFUND-FEE',
          sale_id: saleId,
          amount: { total: '-10.00', currency: 'USD' },
          refund_from_transaction_fee: { value: '0.30', currency: 'USD' },
        },
      });

      expect(createRefundTransactionStub.calledOnce).to.be.true;
      expect(createRefundTransactionStub.firstCall.args[1]).to.equal(30);
    });
  });

  describe('PAYMENT.SALE.REFUNDED / PAYMENT.SALE.REVERSED (shared idempotency)', () => {
    PAYPAL_SUBSCRIPTION_SALE_WEBHOOK_CASES.forEach(({ eventType, buildBody }) => {
      it(`does not validate webhook or create a refund when already refunded from our system (${eventType})`, async () => {
        const saleId = `SHARED-OUR-REFUND-${eventType.replace(/\./g, '-')}`;
        const { host, originalTransaction } = await setupPayPalSubscriptionContributionCredit({
          saleId,
          extraTransactionData: { isRefundedFromOurSystem: true },
        });

        const validateWebhookEventStub = sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
        await callPayPalSubscriptionSaleWebhook(host.id, eventType, buildBody(saleId));

        expect(validateWebhookEventStub.called).to.be.false;

        const refundCount = await models.Transaction.count({
          where: { RefundTransactionId: originalTransaction.id },
        });
        expect(refundCount).to.equal(0);
      });

      it(`does not create a second refund when the webhook is redelivered (${eventType})`, async () => {
        const saleId = `SHARED-DUP-WEBHOOK-${eventType.replace(/\./g, '-')}`;
        const { host, originalTransaction } = await setupPayPalSubscriptionContributionCredit({ saleId });

        sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
        await callPayPalSubscriptionSaleWebhook(host.id, eventType, buildBody(saleId));

        const refundCountAfterFirst = await models.Transaction.count({
          where: { RefundTransactionId: originalTransaction.id },
        });
        expect(refundCountAfterFirst).to.be.greaterThan(0);

        await callPayPalSubscriptionSaleWebhook(host.id, eventType, buildBody(saleId));

        const refundCountAfterSecond = await models.Transaction.count({
          where: { RefundTransactionId: originalTransaction.id },
        });
        expect(refundCountAfterSecond).to.equal(refundCountAfterFirst);
      });
    });
  });

  describe('PAYMENT.CAPTURE.REVERSED', () => {
    // PayPal sends a Refund object as resource for PAYMENT.CAPTURE.REVERSED (resource_type = "refund"),
    // identical in shape to PAYMENT.CAPTURE.REFUNDED. The handler resolves the original capture via
    // the "up" link in the refund's links array.
    const captureApiBase = 'https://api.sandbox.paypal.com/v2/';

    const makeReversalResource = (refundId: string, captureId: string) => ({
      id: refundId,
      status: 'COMPLETED',
      seller_payable_breakdown: {
        gross_amount: { currency_code: 'USD', value: '15.00' },
        paypal_fee: { currency_code: 'USD', value: '0.00' },
        net_amount: { currency_code: 'USD', value: '15.00' },
        total_refunded_amount: { currency_code: 'USD', value: '15.00' },
      },
      links: [
        { href: `${captureApiBase}payments/refunds/${refundId}`, rel: 'self', method: 'GET' },
        { href: `${captureApiBase}payments/captures/${captureId}`, rel: 'up', method: 'GET' },
      ],
    });

    const callPaymentCaptureReversed = (hostId: number, body: Record<string, unknown>) =>
      callPayPalWebhook(hostId, { event_type: 'PAYMENT.CAPTURE.REVERSED', ...body });

    it('ignores if no transaction matches the capture id resolved from the refund', async () => {
      const host = await fakeHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
      sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
      sandbox.stub(PaypalApi, 'paypalRequestV2').callsFake(async url => {
        if (url === 'payments/refunds/REVERSAL-UNKNOWN') {
          return makeReversalResource('REVERSAL-UNKNOWN', 'CAPTURE-UNKNOWN');
        }
        if (url === 'payments/captures/CAPTURE-UNKNOWN') {
          return { id: 'CAPTURE-UNKNOWN', status: 'REFUNDED' };
        }
        throw new Error(`Unexpected: ${url}`);
      });
      await expect(
        callPaymentCaptureReversed(host.id, { resource: makeReversalResource('REVERSAL-UNKNOWN', 'CAPTURE-UNKNOWN') }),
      ).to.be.fulfilled;
    });

    it('creates a refund transaction for the reversed capture', async () => {
      const host = await fakeHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const paymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.PAYPAL,
        type: PAYMENT_METHOD_TYPE.PAYMENT,
      });
      const order = await fakeOrder({ CollectiveId: collective.id, PaymentMethodId: paymentMethod.id });
      const captureId = 'CAPTURE-REV-001';
      const reversalId = 'REVERSAL-REV-001';
      const originalTransaction = await fakeTransaction(
        {
          type: TransactionTypes.CREDIT,
          kind: TransactionKind.CONTRIBUTION,
          isRefund: false,
          RefundTransactionId: null,
          OrderId: order.id,
          CollectiveId: collective.id,
          HostCollectiveId: host.id,
          PaymentMethodId: paymentMethod.id,
          amount: 1500,
          data: { paypalCaptureId: captureId },
        },
        { createDoubleEntry: true },
      );

      sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
      sandbox.stub(PaypalApi, 'paypalRequestV2').callsFake(async url => {
        if (url === `payments/refunds/${reversalId}`) {
          return makeReversalResource(reversalId, captureId);
        }
        if (url === `payments/captures/${captureId}`) {
          return { id: captureId, status: 'REFUNDED', amount: { currency_code: 'USD', value: '15.00' } };
        }
        throw new Error(`Unexpected PayPal call: ${url}`);
      });

      await callPaymentCaptureReversed(host.id, { resource: makeReversalResource(reversalId, captureId) });

      const refundTransaction = await models.Transaction.findOne({
        where: { RefundTransactionId: originalTransaction.id },
      });
      expect(refundTransaction).to.exist;
      expect(refundTransaction.data.isRefundedFromPayPal).to.be.true;
      expect(refundTransaction.data.paypalRefundId).to.equal(reversalId);
      expect(refundTransaction.data.refund).to.exist;
      // Original transaction data (e.g. paypalCaptureId) is preserved on the refund transaction
      expect(refundTransaction.data.paypalCaptureId).to.equal(captureId);
    });

    it('does not record a partial refund, then records the refund once the capture is refunded in full', async () => {
      const host = await fakeHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const paymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.PAYPAL,
        type: PAYMENT_METHOD_TYPE.PAYMENT,
      });
      const order = await fakeOrder({ CollectiveId: collective.id, PaymentMethodId: paymentMethod.id });
      const captureId = 'CAPTURE-PARTIAL-001';
      const originalTransaction = await fakeTransaction(
        {
          type: TransactionTypes.CREDIT,
          kind: TransactionKind.CONTRIBUTION,
          isRefund: false,
          RefundTransactionId: null,
          OrderId: order.id,
          CollectiveId: collective.id,
          HostCollectiveId: host.id,
          PaymentMethodId: paymentMethod.id,
          amount: 1500,
          data: { paypalCaptureId: captureId },
        },
        { createDoubleEntry: true },
      );

      const receiveRefund = async (refundId: string, captureStatus: string) => {
        const resource = makeReversalResource(refundId, captureId);
        paypalRequestStub.withArgs(`payments/refunds/${refundId}`).resolves(resource);
        paypalRequestStub.withArgs(`payments/captures/${captureId}`).resolves({ id: captureId, status: captureStatus });
        await callPayPalWebhook(host.id, { event_type: 'PAYMENT.CAPTURE.REFUNDED', resource });
        await originalTransaction.reload();
      };

      sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
      const paypalRequestStub = sandbox.stub(PaypalApi, 'paypalRequestV2');

      await receiveRefund('REFUND-PARTIAL-001', 'PARTIALLY_REFUNDED');
      expect(originalTransaction.RefundTransactionId).to.be.null;

      await receiveRefund('REFUND-PARTIAL-002', 'REFUNDED');
      const refundTransaction = await models.Transaction.findByPk(originalTransaction.RefundTransactionId!);
      expect(refundTransaction!.amount).to.equal(-1500);
      expect(refundTransaction!.data.paypalRefundId).to.equal('REFUND-PARTIAL-002');
    });

    it('converts the refunded PayPal fee from the capture currency to the host currency', async () => {
      await seedDefaultVendors();
      sandbox.stub(config, 'ledger').value({ ...config.ledger, separatePaymentProcessorFees: true });
      const host = await fakeHost({ currency: 'USD' });
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
      const collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'EUR' });
      const paymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.PAYPAL,
        type: PAYMENT_METHOD_TYPE.PAYMENT,
      });
      const order = await fakeOrder({
        CollectiveId: collective.id,
        PaymentMethodId: paymentMethod.id,
        currency: 'EUR',
        totalAmount: 10000,
      });
      const captureId = 'CAPTURE-REV-EUR';
      const reversalId = 'REVERSAL-REV-EUR';

      // 100.00 EUR capture with a 5.00 EUR PayPal fee, recorded on a USD host at a 2.0 rate
      await models.Transaction.createFromContributionPayload({
        CreatedByUserId: order.CreatedByUserId,
        FromCollectiveId: order.FromCollectiveId,
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        OrderId: order.id,
        PaymentMethodId: paymentMethod.id,
        type: TransactionTypes.CREDIT,
        amount: 10000,
        currency: 'EUR',
        amountInHostCurrency: 20000,
        hostCurrency: 'USD',
        hostCurrencyFxRate: 2,
        hostFeeInHostCurrency: 0,
        paymentProcessorFeeInHostCurrency: 1000,
        description: 'PayPal contribution',
        data: { paypalCaptureId: captureId },
      });

      const reversal = {
        ...makeReversalResource(reversalId, captureId),
        seller_payable_breakdown: {
          gross_amount: { currency_code: 'EUR', value: '100.00' },
          paypal_fee: { currency_code: 'EUR', value: '5.00' }, // The whole fee, in the capture currency
          net_amount: { currency_code: 'EUR', value: '95.00' },
          total_refunded_amount: { currency_code: 'EUR', value: '100.00' },
        },
      };
      sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
      sandbox.stub(PaypalApi, 'paypalRequestV2').callsFake(async url => {
        if (url === `payments/refunds/${reversalId}`) {
          return reversal;
        }
        if (url === `payments/captures/${captureId}`) {
          return { id: captureId, status: 'REFUNDED', amount: { currency_code: 'EUR', value: '100.00' } };
        }
        throw new Error(`Unexpected PayPal call: ${url}`);
      });

      await callPaymentCaptureReversed(host.id, { resource: reversal });

      const feeRefunds = await models.Transaction.findAll({
        where: { OrderId: order.id, kind: TransactionKind.PAYMENT_PROCESSOR_FEE, isRefund: true, type: 'CREDIT' },
      });
      expect(feeRefunds).to.have.length(1);
      expect(feeRefunds[0].amountInHostCurrency).to.eq(1000); // 10.00 USD
      expect(feeRefunds[0].amount).to.eq(500); // 5.00 EUR

      // PayPal returned the whole fee, so the host must not cover any part of it
      const covers = await models.Transaction.findAll({
        where: { OrderId: order.id, kind: TransactionKind.PAYMENT_PROCESSOR_COVER },
      });
      expect(covers).to.have.length(0);
    });
  });

  describe('PAYMENT.SALE.REVERSED', () => {
    const callPaymentSaleReversed = (hostId: number, body: Record<string, unknown>) =>
      callPayPalWebhook(hostId, { event_type: 'PAYMENT.SALE.REVERSED', ...body });

    it('ignores if no transaction matches the sale id', async () => {
      const host = await fakeHost();
      await expect(callPaymentSaleReversed(host.id, { resource: { id: 'unknown-sale-id' } })).to.be.fulfilled;
    });

    it('ignores when resource.id is missing or falsy', async () => {
      const host = await fakeHost();
      await expect(callPaymentSaleReversed(host.id, {})).to.be.rejectedWith('missing resource'); // malformed event
      await expect(callPaymentSaleReversed(host.id, { resource: {} })).to.be.fulfilled;
      await expect(callPaymentSaleReversed(host.id, { resource: { id: null } })).to.be.fulfilled;
      await expect(callPaymentSaleReversed(host.id, { resource: { id: '' } })).to.be.fulfilled;
    });

    it('fails if webhook event is invalid', async () => {
      const host = await fakeHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await createOrderWithSubscription({ CollectiveId: collective.id });
      const saleId = 'SALE-REV-001';
      await fakeTransaction(
        {
          type: TransactionTypes.CREDIT,
          kind: TransactionKind.CONTRIBUTION,
          isRefund: false,
          RefundTransactionId: null,
          OrderId: order.id,
          CollectiveId: collective.id,
          HostCollectiveId: host.id,
          PaymentMethodId: order.PaymentMethodId,
          data: { paypalCaptureId: saleId },
        },
        {
          createDoubleEntry: true,
        },
      );

      sandbox.stub(PaypalLib, 'validateWebhookEvent').rejects(new Error('Invalid webhook request'));
      await expect(callPaymentSaleReversed(host.id, { resource: { id: saleId } })).to.be.rejectedWith(
        'Invalid webhook request',
      );
    });

    it('creates a refund transaction for the reversed sale', async () => {
      const host = await fakeHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'paypal', token: 'xxxxxx' });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await createOrderWithSubscription({ CollectiveId: collective.id, status: 'ACTIVE' });
      const saleId = 'SALE-REV-002';
      const originalTransaction = await fakeTransaction(
        {
          type: TransactionTypes.CREDIT,
          kind: TransactionKind.CONTRIBUTION,
          isRefund: false,
          RefundTransactionId: null,
          OrderId: order.id,
          CollectiveId: collective.id,
          HostCollectiveId: host.id,
          PaymentMethodId: order.PaymentMethodId,
          amount: 2000,
          data: { paypalCaptureId: saleId },
        },
        {
          createDoubleEntry: true,
        },
      );

      sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
      await callPaymentSaleReversed(host.id, { resource: { id: saleId } });

      const refundTransaction = await models.Transaction.findOne({
        where: { RefundTransactionId: originalTransaction.id },
      });
      expect(refundTransaction).to.exist;
      expect(refundTransaction.data.isRefundedFromPayPal).to.be.true;
      expect(refundTransaction.data.paypalRefundId).to.equal(saleId);
      expect(refundTransaction.data.refund).to.exist;
      // Original transaction data (e.g. paypalCaptureId) is preserved on the refund transaction
      expect(refundTransaction.data.paypalCaptureId).to.equal(saleId);
    });

    it('creates a refund for the original sale when PayPal sends a Refund resource (resource.sale_id)', async () => {
      const saleId = 'SALE-REV-003';
      const reversalId = 'REVERSAL-003';
      const { host, originalTransaction } = await setupPayPalSubscriptionContributionCredit({ saleId });

      sandbox.stub(PaypalLib, 'validateWebhookEvent').resolves();
      await callPaymentSaleReversed(host.id, {
        resource_type: 'refund',
        resource: { id: reversalId, sale_id: saleId, state: 'completed', amount: { total: '-10.00', currency: 'USD' } },
      });

      const refundTransaction = await models.Transaction.findOne({
        where: { RefundTransactionId: originalTransaction.id },
      });
      expect(refundTransaction).to.exist;
      expect(refundTransaction.data.isRefundedFromPayPal).to.be.true;
      expect(refundTransaction.data.paypalRefundId).to.equal(reversalId);
      expect(refundTransaction.data.paypalCaptureId).to.equal(saleId);
    });
  });
});
