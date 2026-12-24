/* eslint-disable camelcase */

import * as SentrySdk from '@sentry/node';
import { expect } from 'chai';
import config from 'config';
import { Express } from 'express';
import { defaultsDeep, get } from 'lodash';
import nock from 'nock';
import { assert, createSandbox, match, SinonSpy, type SinonStub } from 'sinon';
import request from 'supertest';

import { roles } from '../../../../server/constants';
import { SupportedCurrency } from '../../../../server/constants/currencies';
import status from '../../../../server/constants/expense-status';
import app from '../../../../server/index';
import { getFxRate } from '../../../../server/lib/currency';
import emailLib from '../../../../server/lib/email';
import logger from '../../../../server/lib/logger';
import * as mutex from '../../../../server/lib/mutex';
import * as sentryLib from '../../../../server/lib/sentry';
import * as transferwiseLib from '../../../../server/lib/transferwise';
import models, { Collective, Expense } from '../../../../server/models';
import PayoutMethod, { PayoutMethodTypes } from '../../../../server/models/PayoutMethod';
import webhook, { handleTransferStateChange } from '../../../../server/paymentProviders/transferwise/webhook';
import { QuoteV3, QuoteV3PaymentOption, Transfer, TransferRefundEvent } from '../../../../server/types/transferwise';
import {
  fakeActiveHost,
  fakeCollective,
  fakeConnectedAccount,
  fakeExpense,
  fakeMember,
  fakePayoutMethod,
  fakeTransaction,
  fakeUser,
  randNumber,
} from '../../../test-helpers/fake-data';
import * as utils from '../../../utils';

const RATES = {
  USD: { EUR: 0.84, JPY: 110.94 },
  EUR: { USD: 1.19, JPY: 132.45 },
  JPY: { EUR: 0.0075, USD: 0.009 },
};

describe('server/paymentProviders/transferwise/webhook', () => {
  let expressApp: Express, api: ReturnType<typeof request>, metricsCountStub: SinonStub;
  before(async () => {
    expressApp = await app();
    api = request(expressApp);
    utils.nockFixerRates(RATES);
  });

  after(() => {
    nock.cleanAll();
  });

  const sandbox = createSandbox();
  beforeEach(() => {
    sandbox.stub(config, 'sentry').value({ dsn: 'https://sentry.io/123' });
    metricsCountStub = sandbox.stub(SentrySdk.metrics, 'count');
  });
  afterEach(sandbox.restore);

  describe('handleTransferStateChange', () => {
    const event = {
      data: {
        resource: {
          id: 1234,
          profile_id: '0',
          account_id: '0',
          type: 'transfer',
        },
        current_state: 'outgoing_payment_sent',
        previous_state: 'processing',
        occurred_at: '2020-03-02T13:37:54Z',
      },
      subscription_id: '00000000-0000-0000-0000-000000000000',
      event_type: 'transfers#state-change' as const,
      schema_version: '2.0.0' as const,
      sent_at: '2020-03-02T13:37:54Z',
    };
    let verifyEvent: SinonStub, getTransfer: SinonStub, sendMessage: SinonSpy;
    let expense: Expense, host: Collective, collective: Collective;

    beforeEach(utils.resetTestDB);
    beforeEach(() => {
      sandbox.stub(transferwiseLib, 'getToken').callsFake(async connectedAccount => connectedAccount.token);
      getTransfer = sandbox
        .stub(transferwiseLib, 'getTransfer')
        .resolves({ id: event.data.resource.id } as unknown as Transfer);
      verifyEvent = sandbox.stub(transferwiseLib, 'verifyEvent').returns(event);
      sendMessage = sandbox.spy(emailLib, 'sendMessage');
      sandbox
        .stub(transferwiseLib, 'getQuote')
        .resolves({ paymentOptions: [{ fee: { total: 10 }, sourceAmount: 110 }] } as QuoteV3);
    });
    beforeEach(async () => {
      host = await fakeCollective({ hasMoneyManagement: true });
      await fakeConnectedAccount({
        CollectiveId: host.id,
        service: 'transferwise',
        token: '33b5e94d-9815-4ebc-b970-3612b6aec332',
        data: { type: 'business', id: 0 },
      });
      collective = await fakeCollective({
        HostCollectiveId: host.id,
      });
      const payoutMethod = await fakePayoutMethod({
        type: PayoutMethodTypes.BANK_ACCOUNT,
        data: {
          id: 123,
          accountHolderName: 'Leo Kewitz',
          currency: 'EUR',
          type: 'iban',
          legalType: 'PRIVATE',
          details: {
            IBAN: 'DE89370400440532013000',
          },
        },
      });
      expense = await fakeExpense({
        status: status.PROCESSING,
        amount: 10000,
        CollectiveId: collective.id,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
        HostCollectiveId: host.id,
        category: 'Engineering',
        type: 'INVOICE',
        description: 'January Invoice',
        data: {
          recipient: payoutMethod.data,
          transfer: { id: event.data.resource.id },
          quote: { fee: 10, rate: 1, targetAccount: 123 },
          paymentOption: { fee: { total: 10 }, sourceAmount: 110 },
        },
      });
    });

    it('assigns rawBody to request and verifies the event signature', async () => {
      await api.post('/webhooks/transferwise').send(event).expect(200);

      assert.calledOnce(verifyEvent);
      const { args } = verifyEvent.getCall(0);
      expect(args[0]).to.have.property('rawBody');
    });

    it('asks Wise to retry, without reporting, when another delivery for the same expense holds the lock', async () => {
      sandbox.stub(mutex, 'lockUntilResolved').rejects(new mutex.MutexLockError('Timeout to acquire lock for key'));
      const reportErrorToSentry = sandbox.stub(sentryLib, 'reportErrorToSentry');

      const res = await api.post('/webhooks/transferwise').send(event).expect(503);
      expect(res.headers['retry-after']).to.eq('60');
      expect(reportErrorToSentry).to.not.have.been.called;

      await expense.reload();
      expect(expense).to.have.property('status', status.PROCESSING);
    });

    it('should mark expense as paid and create transactions if transfer was sent', async () => {
      await api.post('/webhooks/transferwise').send(event).expect(200);

      await expense.reload();
      expect(expense).to.have.property('status', status.PAID);
      expect(expense.paidAt).to.be.a('date');
      expect(expense.paidAt.toISOString()).to.eq(new Date(event.data.occurred_at).toISOString());
      const [debitTransaction] = await expense.getTransactions({ where: { type: 'DEBIT' } });
      expect(debitTransaction).to.be.have.property('paymentProcessorFeeInHostCurrency', -1000);
      expect(debitTransaction).to.be.have.property('netAmountInCollectiveCurrency', -11000);
      expect(debitTransaction).to.be.have.nested.property('data.transfer.id', 1234);
    });

    it('records a successful payment outcome metric when the transfer is sent', async () => {
      await api.post('/webhooks/transferwise').send(event).expect(200);

      expect(metricsCountStub).to.have.been.calledOnce;
      expect(metricsCountStub.firstCall.args).to.deep.equal([
        'thirdparty.wise.payment.succeeded',
        1,
        { attributes: { flow: 'payout', method: 'BANK_ACCOUNT' } },
      ]);
    });

    it('does not record the metric again when the success event is redelivered', async () => {
      await api.post('/webhooks/transferwise').send(event).expect(200);
      await api.post('/webhooks/transferwise').send(event).expect(200);

      expect(metricsCountStub).to.have.been.calledOnce;
    });

    it('should handle an Int64-maximum transfer id without digit changes', async () => {
      const MAX_INT64 = '9223372036854775807';
      const bigEvent = {
        ...event,
        data: { ...event.data, resource: { ...event.data.resource, id: MAX_INT64 } },
      };
      verifyEvent.returns(bigEvent);
      getTransfer.resolves({ id: MAX_INT64 });
      await expense.update({ data: { ...expense.data, transfer: { id: MAX_INT64 } as unknown as Transfer } });

      await api.post('/webhooks/transferwise').send(bigEvent).expect(200);

      await expense.reload();
      expect(expense).to.have.property('status', status.PAID);
      expect(expense).to.have.nested.property('data.transfer.id', MAX_INT64);
      const [debitTransaction] = await expense.getTransactions({ where: { type: 'DEBIT' } });
      expect(debitTransaction).to.have.nested.property('data.transfer.id', MAX_INT64);
      expect(getTransfer.firstCall.args[1]).to.equal(MAX_INT64);
    });

    it('should match a canonical string webhook id against a legacy numeric JSONB id', async () => {
      // Historical rows stored Wise ids as JSON numbers; the numeric 1234 must still match "1234".
      const mixedEvent = {
        ...event,
        data: { ...event.data, resource: { ...event.data.resource, id: '1234' } },
      };
      verifyEvent.returns(mixedEvent);
      getTransfer.resolves({ id: '1234' });

      await api.post('/webhooks/transferwise').send(mixedEvent).expect(200);

      await expense.reload();
      expect(expense).to.have.property('status', status.PAID);
      const [debitTransaction] = await expense.getTransactions({ where: { type: 'DEBIT' } });
      expect(debitTransaction).to.have.nested.property('data.transfer.id', '1234');
    });

    it('should ignore payment processor fee if host.settings.transferwise.ignorePaymentProcessorFees is true', async () => {
      await host.update({
        settings: defaultsDeep(host.settings, { transferwise: { ignorePaymentProcessorFees: true } }),
      });

      await api.post('/webhooks/transferwise').send(event).expect(200);
      await expense.reload();
      expect(expense).to.have.property('status', status.PAID);

      const [debitTransaction] = await expense.getTransactions({ where: { type: 'DEBIT' } });
      expect(debitTransaction).to.be.have.property('paymentProcessorFeeInHostCurrency', 0);
      expect(debitTransaction).to.be.have.property('netAmountInCollectiveCurrency', -10000);
    });

    it('should mark expense as paid if the host disconnected Wise', async () => {
      await models.ConnectedAccount.destroy({ where: { CollectiveId: host.id, service: 'transferwise' } });
      // The real function needs a connected account
      (transferwiseLib.getQuote as SinonStub).restore();
      const reportMessageToSentry = sandbox.stub(sentryLib, 'reportMessageToSentry');

      await api.post('/webhooks/transferwise').send(event).expect(200);

      await expense.reload();
      expect(expense).to.have.property('status', status.PAID);
      const [debitTransaction] = await expense.getTransactions({ where: { type: 'DEBIT' } });
      expect(debitTransaction).to.have.property('paymentProcessorFeeInHostCurrency', -1000);
      assert.calledOnceWithMatch(reportMessageToSentry, `expense #${expense.id}`, { severity: 'error' });
    });

    it('reports a retried delivery that finds the transactions of a disconnected Wise account', async () => {
      await models.ConnectedAccount.destroy({ where: { CollectiveId: host.id, service: 'transferwise' } });
      // The first delivery recorded the transactions but failed before marking the expense as paid
      await fakeTransaction({
        ExpenseId: expense.id,
        data: { transfer: { id: String(event.data.resource.id) } as unknown as Transfer },
      });
      const reportMessageToSentry = sandbox.stub(sentryLib, 'reportMessageToSentry');

      await api.post('/webhooks/transferwise').send(event).expect(200);

      await expense.reload();
      expect(expense).to.have.property('status', status.PAID);
      assert.calledOnceWithMatch(reportMessageToSentry, `expense #${expense.id}`, { severity: 'error' });
    });

    it('should set expense as error when the transfer fails', async () => {
      const refundEvent = { ...event, data: { ...event.data, current_state: 'cancelled' } };
      verifyEvent.returns(refundEvent);

      await api.post('/webhooks/transferwise').send(event).expect(200);

      await expense.reload();
      expect(expense).to.have.property('status', status.ERROR);
    });

    it('records a failed payment outcome metric when the transfer is cancelled', async () => {
      const refundEvent = { ...event, data: { ...event.data, current_state: 'cancelled' } };
      verifyEvent.returns(refundEvent);

      await api.post('/webhooks/transferwise').send(refundEvent).expect(200);

      expect(metricsCountStub).to.have.been.calledOnce;
      expect(metricsCountStub.firstCall.args).to.deep.equal([
        'thirdparty.wise.payment.failed',
        1,
        { attributes: { flow: 'payout', method: 'BANK_ACCOUNT', error_type: 'transfer_cancelled' } },
      ]);
    });

    it('does not record the metric again when the failure event is redelivered', async () => {
      const refundEvent = { ...event, data: { ...event.data, current_state: 'cancelled' } };
      verifyEvent.returns(refundEvent);

      await api.post('/webhooks/transferwise').send(refundEvent).expect(200);
      await api.post('/webhooks/transferwise').send(refundEvent).expect(200);

      expect(metricsCountStub).to.have.been.calledOnce;
    });

    it('should send a notification email to the payee and the host when the transfer fails', async () => {
      const admin = await fakeUser({ email: 'admin@oc.com' });
      await fakeMember({ CollectiveId: host.id, MemberCollectiveId: admin.CollectiveId, role: roles.ADMIN });
      const refundEvent = { ...event, data: { ...event.data, current_state: 'cancelled' } };
      verifyEvent.returns(refundEvent);

      await api.post('/webhooks/transferwise').send(event).expect(200);

      await utils.waitForCondition(() => sendMessage.callCount === 2);

      expect(sendMessage.args[0][0]).to.equal(expense.User!.email);
      expect(sendMessage.args[0][1]).to.contain(
        `Payment from ${collective.name} for ${expense.description} expense failed`,
      );
      expect(sendMessage.args[1][0]).to.equal(admin.email);
      expect(sendMessage.args[1][1]).to.contain(`🚨 Transaction failed on ${collective.name}`);
    });

    it('should return 200 OK if the transaction is not associated to any expense', async () => {
      const refundEvent = { ...event, data: { ...event.data, resource: { id: 0 } } };
      verifyEvent.returns(refundEvent);

      await api.post('/webhooks/transferwise').send(event).expect(200);
    });

    it('should ignore incoming_payment_waiting events without logging a missing expense', async () => {
      const loggerStub = sandbox.stub(logger, 'debug');
      // A transfer waiting for its batch group to be funded is still SCHEDULED_FOR_PAYMENT at this point
      await expense.update({ status: status.SCHEDULED_FOR_PAYMENT });
      const incomingEvent = { ...event, data: { ...event.data, current_state: 'incoming_payment_waiting' } };
      verifyEvent.returns(incomingEvent);

      await api.post('/webhooks/transferwise').send(incomingEvent).expect(200);

      await expense.reload();
      expect(expense).to.have.property('status', status.SCHEDULED_FOR_PAYMENT);
      expect(loggerStub.calledWith(match('Wise: Could not find related Expense'))).to.be.false;
    });

    it('works with Expenses with feesPayer = PAYEE', async () => {
      await expense.update({
        feesPayer: 'PAYEE',
        data: {
          ...expense.data,
          paymentOption: { fee: { total: 10 }, sourceAmount: 100 } as QuoteV3PaymentOption,
        },
      });
      await api.post('/webhooks/transferwise').send(event).expect(200);

      await expense.reload();
      expect(expense).to.have.property('status', status.PAID);
      const [debit, credit] = await expense.getTransactions();

      expect(debit).to.have.property('paymentProcessorFeeInHostCurrency', -1000);
      expect(debit).to.have.property('netAmountInCollectiveCurrency', -10000);
      expect(debit).to.have.property('amountInHostCurrency', -9000);
      expect(debit).to.have.property('amount', -9000);
      expect(debit).to.have.nested.property('data.expenseToHostFxRate', 1);
      expect(debit).to.have.nested.property('data.transfer.id', 1234);

      expect(credit).to.have.property('paymentProcessorFeeInHostCurrency', -1000);
      expect(credit).to.have.property('netAmountInCollectiveCurrency', 9000);
      expect(credit).to.have.property('amountInHostCurrency', 10000);
      expect(credit).to.have.property('amount', 10000);
    });

    it('converts the amounts of a quote made in another currency than the current one of the host', async () => {
      const paymentOption = { ...expense.data.paymentOption, sourceCurrency: 'EUR' } as QuoteV3PaymentOption;
      await expense.update({ amount: 11900, data: { ...expense.data, paymentOption } });

      await api.post('/webhooks/transferwise').send(event).expect(200);

      const [debit] = await expense.getTransactions({ where: { type: 'DEBIT' } });
      expect(debit).to.have.property('hostCurrency', 'USD');
      expect(debit).to.have.property('amountInHostCurrency', -11900);
      expect(debit).to.have.property('paymentProcessorFeeInHostCurrency', -1190);
    });
  });

  describe('handleTransferRefund', () => {
    let host: Collective, collective: Collective, payoutMethod: PayoutMethod;
    let getTransfer: SinonStub, getQuote: SinonStub, verifyEvent: SinonStub;

    beforeEach(utils.resetTestDB);
    beforeEach(async () => {
      sandbox
        .stub(config, 'ledger')
        .value({ ...config.ledger, separatePaymentProcessorFees: true, separateTaxes: true });
      sandbox.stub(config, 'transferwise').value({ ...config.transferwise, useTransferRefundHandler: 'true' });
      sandbox.stub(transferwiseLib, 'getToken').callsFake(async connectedAccount => connectedAccount.token);

      getTransfer = sandbox.stub(transferwiseLib, 'getTransfer');
      verifyEvent = sandbox.stub(transferwiseLib, 'verifyEvent');
      getQuote = sandbox.stub(transferwiseLib, 'getQuote');

      await utils.seedDefaultVendors();
      host = await fakeActiveHost({ hasMoneyManagement: true, currency: 'USD', name: 'Fiscal Host' });
      await fakeConnectedAccount({
        CollectiveId: host.id,
        service: 'transferwise',
        token: '33b5e94d-9815-4ebc-b970-3612b6aec332',
        data: { type: 'business', id: 0 },
      });
      collective = await fakeCollective({
        HostCollectiveId: host.id,
        name: 'Collective',
      });
      payoutMethod = await fakePayoutMethod({
        type: PayoutMethodTypes.BANK_ACCOUNT,
        data: {
          id: 123,
          accountHolderName: 'Leo Kewitz',
          currency: 'EUR',
          type: 'iban',
          legalType: 'PRIVATE',
          details: {
            IBAN: 'DE89370400440532013000',
          },
        },
      });
    });

    const setup = async ({
      amount,
      fees,
      refunded,
      collectiveCurrency,
      expense,
      now = '2024-10-11T11:27:11.421Z',
      feesPayer = 'COLLECTIVE',
    }: {
      amount: number;
      fees: number;
      refunded: number;
      collectiveCurrency?: SupportedCurrency;
      expense?: any;
      now?: string;
      feesPayer?: 'COLLECTIVE' | 'PAYEE';
    }) => {
      const transferId = String(randNumber());
      const hostCurrencyFxRate = await getFxRate(collectiveCurrency || 'USD', 'USD');
      const feesDecimal = (fees / 100) * hostCurrencyFxRate;
      const totalDecimal = ((amount + fees) / 100) * hostCurrencyFxRate;
      const refundedDecimal = (refunded / 100) * hostCurrencyFxRate;

      const event: TransferRefundEvent = {
        data: {
          resource: {
            id: transferId,
            profile_id: '0',
            account_id: '0',
            type: 'transfer',
            refund_amount: refundedDecimal,
            refund_currency: 'USD',
          },
          occurred_at: now,
        },
        subscription_id: '00000000-0000-0000-0000-000000000000',
        event_type: 'transfers#refund',
        schema_version: '2.0.0',
        sent_at: now,
      };

      getTransfer.resolves({ id: transferId, sourceCurrency: 'USD', sourceValue: totalDecimal });
      verifyEvent.returns(event);
      getQuote.resolves({ paymentOptions: [{ fee: { total: feesDecimal }, sourceAmount: totalDecimal }] });

      const user = await fakeUser({
        name: 'User',
      });

      if (expense) {
        await expense.update({
          status: status.PROCESSING,
          feesPayer,
          data: {
            ...expense.data,
            transfer: { id: transferId, sourceCurrency: 'USD', sourceValue: totalDecimal },
            quote: { fee: feesDecimal, rate: 1, targetAccount: 123 },
            paymentOption: { fee: { total: feesDecimal }, sourceAmount: totalDecimal },
          },
        });
      } else {
        expense = await fakeExpense({
          status: status.PROCESSING,
          amount,
          description: 'Invoice',
          CollectiveId: collective.id,
          currency: collectiveCurrency,
          PayoutMethodId: payoutMethod.id,
          FromCollectiveId: user.collective!.id,
          HostCollectiveId: host.id,
          type: 'INVOICE',
          feesPayer,
          data: {
            recipient: payoutMethod.data,
            transfer: { id: transferId, sourceCurrency: 'USD', sourceValue: totalDecimal },
            quote: { fee: feesDecimal, rate: 1, targetAccount: 123 },
            paymentOption: { fee: { total: feesDecimal }, sourceAmount: totalDecimal },
          },
        });
      }

      if (collectiveCurrency !== 'USD') {
        await collective.update({ currency: collectiveCurrency });
      }

      return { expense, event };
    };

    describe('Expense was still in PROCESSING (has no Transactions)', () => {
      it('should just mark the Expense as Error if it was fully refunded', async () => {
        const { expense, event } = await setup({ amount: 10000, fees: 1000, refunded: 11000 });

        await api.post('/webhooks/transferwise').send(event).expect(200);

        await expense.reload({ include: [{ model: models.Transaction }] });

        expect(expense).to.have.property('status', status.ERROR);
        expect(expense).to.have.nested.property('data.transfer.id', event.data.resource.id);
        expect(expense).to.have.nested.property('data.refundWiseEventTimestamp', event.data.occurred_at);
        expect(expense.Transactions).to.have.length(0);
      });

      it('records a failed payment outcome metric when the transfer is refunded', async () => {
        const { event } = await setup({ amount: 10000, fees: 1000, refunded: 11000 });

        await api.post('/webhooks/transferwise').send(event).expect(200);

        expect(metricsCountStub).to.have.been.calledOnce;
        expect(metricsCountStub.firstCall.args).to.deep.equal([
          'thirdparty.wise.payment.failed',
          1,
          { attributes: { flow: 'payout', method: 'BANK_ACCOUNT', error_type: 'funds_refunded' } },
        ]);
      });

      it('should match a canonical string refund event id against a legacy numeric JSONB expense id', async () => {
        const { expense, event } = await setup({ amount: 10000, fees: 1000, refunded: 11000 });
        // Historical rows stored Wise ids as JSON numbers; the string event id must still find them.
        await expense.update({
          data: {
            ...expense.data,
            transfer: { ...expense.data.transfer, id: Number(event.data.resource.id) },
          },
        });

        await api.post('/webhooks/transferwise').send(event).expect(200);

        await expense.reload({ include: [{ model: models.Transaction }] });
        expect(expense).to.have.property('status', status.ERROR);
        expect(expense).to.have.nested.property('data.refundWiseEventTimestamp', event.data.occurred_at);
      });

      it('should create a Payment Processor Fee debit for the difference if partially refunded', async () => {
        const { expense, event } = await setup({ amount: 10000, fees: 1000, refunded: 10000 });

        await api.post('/webhooks/transferwise').send(event).expect(200);

        await expense.reload({ include: [{ model: models.Transaction }] });
        expect(expense).to.have.property('status', status.ERROR);
        expect(expense).to.have.nested.property('data.transfer.id', event.data.resource.id);
        expect(expense).to.have.nested.property('data.refundWiseEventTimestamp', event.data.occurred_at);
        expect(expense.Transactions).to.have.length(2);

        await utils.snapshotLedger([
          'kind',
          'description',
          'type',
          'amount',
          'currency',
          'amountInHostCurrency',
          'hostCurrency',
          'netAmountInCollectiveCurrency',
          'CollectiveId',
          'FromCollectiveId',
          'HostCollectiveId',
          'data.refundWiseEventTimestamp',
        ]);
      });
    });

    describe('Expense was already PAID (has Transactions)', () => {
      const payExpense = async (expense: Expense) => {
        await handleTransferStateChange({
          data: {
            resource: { id: expense.data.transfer!.id, profile_id: '0', account_id: '0', type: 'transfer' },
            current_state: 'outgoing_payment_sent',
            previous_state: 'processing',
            occurred_at: '2020-03-02T13:37:54Z',
          },
          subscription_id: '00000000-0000-0000-0000-000000000000',
          event_type: 'transfers#state-change',
          schema_version: '2.0.0',
          sent_at: '2020-03-02T13:37:54Z',
        });
        await expense.reload();
        expect(expense).to.have.property('status', status.PAID);
      };

      for (const fees of [113, 435, 29, 201]) {
        it(`should fully refund a ${fees} cents fee without creating a payment processor cover`, async () => {
          const { expense, event } = await setup({ amount: 10000, fees, refunded: 10000 + fees });
          await payExpense(expense);

          await api.post('/webhooks/transferwise').send(event).expect(200);

          const transactions = await models.Transaction.findAll({ where: { ExpenseId: expense.id } });
          expect(transactions.filter(t => t.kind === 'PAYMENT_PROCESSOR_COVER')).to.have.length(0);
          const feeRefunds = transactions.filter(t => t.kind === 'PAYMENT_PROCESSOR_FEE' && t.isRefund);
          expect(feeRefunds.map(t => Math.abs(t.amountInHostCurrency))).to.deep.eq([fees, fees]);
        });
      }

      it('should fail if the related transactions cannot be marked as refunded', async () => {
        const { expense } = await setup({ amount: 10000, fees: 1000, refunded: 11000 });
        await payExpense(expense);

        const originalUpdate = models.Transaction.prototype.update;
        sandbox.stub(models.Transaction.prototype, 'update').callsFake(function (
          this: InstanceType<typeof models.Transaction>,
          values,
          ...args
        ) {
          if (get(values, 'data.refundWiseEventTimestamp')) {
            return Promise.reject(new Error('Transaction update failed'));
          }
          return originalUpdate.call(this, values, ...args);
        });

        await expect(webhook({ rawBody: '' } as Parameters<typeof webhook>[0])).to.be.rejectedWith(
          'Transaction update failed',
        );
      });

      it('should fully refund the transactions if refunded amount matches the amount paid', async () => {
        const { expense, event } = await setup({ amount: 10000, fees: 1000, refunded: 11000 });
        // Pay the Expense
        await handleTransferStateChange({
          data: {
            resource: {
              id: expense.data.transfer.id,
              profile_id: '0',
              account_id: '0',
              type: 'transfer',
            },
            current_state: 'outgoing_payment_sent',
            previous_state: 'processing',
            occurred_at: '2020-03-02T13:37:54Z',
          },
          subscription_id: '00000000-0000-0000-0000-000000000000',
          event_type: 'transfers#state-change',
          schema_version: '2.0.0',
          sent_at: '2020-03-02T13:37:54Z',
        });
        await expense.reload();
        expect(expense).to.have.property('status', status.PAID);
        expect(expense).to.have.nested.property('data.transfer.id', event.data.resource.id);

        // Trigger the Refund event
        await api.post('/webhooks/transferwise').send(event).expect(200);
        await expense.reload({ include: [{ model: models.Transaction }] });
        expect(expense).to.have.property('status', status.ERROR);
        expect(expense).to.have.nested.property('data.transfer.id', event.data.resource.id);
        expect(expense).to.have.nested.property('data.refundWiseEventTimestamp', event.data.occurred_at);

        await utils.snapshotLedger([
          'kind',
          'description',
          'type',
          'amount',
          'currency',
          'amountInHostCurrency',
          'hostCurrency',
          'netAmountInCollectiveCurrency',
          'CollectiveId',
          'FromCollectiveId',
          'HostCollectiveId',
          'data.refundWiseEventTimestamp',
        ]);
      });

      it('should partially refund the transactions if refunded amount is less than the amount paid', async () => {
        const { expense, event } = await setup({ amount: 10000, fees: 1000, refunded: 10500 });
        // Pay the Expense
        await handleTransferStateChange({
          data: {
            resource: {
              id: expense.data.transfer.id,
              profile_id: '0',
              account_id: '0',
              type: 'transfer',
            },
            current_state: 'outgoing_payment_sent',
            previous_state: 'processing',
            occurred_at: '2020-03-02T13:37:54Z',
          },
          subscription_id: '00000000-0000-0000-0000-000000000000',
          event_type: 'transfers#state-change',
          schema_version: '2.0.0',
          sent_at: '2020-03-02T13:37:54Z',
        });
        await expense.reload();
        expect(expense).to.have.property('status', status.PAID);
        expect(expense).to.have.nested.property('data.transfer.id', event.data.resource.id);

        // Trigger the Refund event
        await api.post('/webhooks/transferwise').send(event).expect(200);
        await expense.reload({ include: [{ model: models.Transaction }] });
        expect(expense).to.have.property('status', status.ERROR);
        expect(expense).to.have.nested.property('data.transfer.id', event.data.resource.id);
        expect(expense).to.have.nested.property('data.refundWiseEventTimestamp', event.data.occurred_at);

        await utils.snapshotLedger([
          'kind',
          'description',
          'type',
          'amount',
          'currency',
          'amountInHostCurrency',
          'hostCurrency',
          'netAmountInCollectiveCurrency',
          'CollectiveId',
          'FromCollectiveId',
          'HostCollectiveId',
          'data.refundWiseEventTimestamp',
        ]);
      });

      describe('feesPayer = PAYEE', () => {
        it('should fully refund the transactions if refunded amount matches the amount paid', async () => {
          const { expense, event } = await setup({ amount: 10000, fees: 1000, refunded: 11000, feesPayer: 'PAYEE' });
          // Pay the Expense
          await handleTransferStateChange({
            data: {
              resource: {
                id: expense.data.transfer.id,
                profile_id: '0',
                account_id: '0',
                type: 'transfer',
              },
              current_state: 'outgoing_payment_sent',
              previous_state: 'processing',
              occurred_at: '2020-03-02T13:37:54Z',
            },
            subscription_id: '00000000-0000-0000-0000-000000000000',
            event_type: 'transfers#state-change',
            schema_version: '2.0.0',
            sent_at: '2020-03-02T13:37:54Z',
          });
          await expense.reload();
          expect(expense).to.have.property('status', status.PAID);
          expect(expense).to.have.nested.property('data.transfer.id', event.data.resource.id);

          // Trigger the Refund event
          await api.post('/webhooks/transferwise').send(event).expect(200);
          await expense.reload({ include: [{ model: models.Transaction }] });
          expect(expense).to.have.property('status', status.ERROR);
          expect(expense).to.have.nested.property('data.transfer.id', event.data.resource.id);
          expect(expense).to.have.nested.property('data.refundWiseEventTimestamp', event.data.occurred_at);

          await utils.snapshotLedger([
            'kind',
            'description',
            'type',
            'amount',
            'currency',
            'amountInHostCurrency',
            'hostCurrency',
            'netAmountInCollectiveCurrency',
            'CollectiveId',
            'FromCollectiveId',
            'HostCollectiveId',
            'data.refundWiseEventTimestamp',
          ]);
        });

        it('should partially refund the transactions if refunded amount is less than the amount paid', async () => {
          const { expense, event } = await setup({ amount: 10000, fees: 1000, refunded: 10500, feesPayer: 'PAYEE' });
          // Pay the Expense
          await handleTransferStateChange({
            data: {
              resource: {
                id: expense.data.transfer.id,
                profile_id: '0',
                account_id: '0',
                type: 'transfer',
              },
              current_state: 'outgoing_payment_sent',
              previous_state: 'processing',
              occurred_at: '2020-03-02T13:37:54Z',
            },
            subscription_id: '00000000-0000-0000-0000-000000000000',
            event_type: 'transfers#state-change',
            schema_version: '2.0.0',
            sent_at: '2020-03-02T13:37:54Z',
          });
          await expense.reload();
          expect(expense).to.have.property('status', status.PAID);
          expect(expense).to.have.nested.property('data.transfer.id', event.data.resource.id);

          // Trigger the Refund event
          await api.post('/webhooks/transferwise').send(event).expect(200);
          await expense.reload({ include: [{ model: models.Transaction }] });
          expect(expense).to.have.property('status', status.ERROR);
          expect(expense).to.have.nested.property('data.transfer.id', event.data.resource.id);
          expect(expense).to.have.nested.property('data.refundWiseEventTimestamp', event.data.occurred_at);

          await utils.snapshotLedger([
            'kind',
            'description',
            'type',
            'amount',
            'currency',
            'amountInHostCurrency',
            'hostCurrency',
            'netAmountInCollectiveCurrency',
            'CollectiveId',
            'FromCollectiveId',
            'HostCollectiveId',
            'data.refundWiseEventTimestamp',
          ]);
        });
      });

      it('should work with an expense that was paid multiple times', async () => {
        // eslint-disable-next-line prefer-const
        let { expense, event } = await setup({ amount: 10000, fees: 1000, refunded: 10500 });
        // Pay the Expense
        await handleTransferStateChange({
          data: {
            resource: {
              id: event.data.resource.id,
              profile_id: '0',
              account_id: '0',
              type: 'transfer',
            },
            current_state: 'outgoing_payment_sent',
            previous_state: 'processing',
            occurred_at: '2020-03-02T13:37:54Z',
          },
          subscription_id: '00000000-0000-0000-0000-000000000000',
          event_type: 'transfers#state-change',
          schema_version: '2.0.0',
          sent_at: '2020-03-02T13:37:54Z',
        });
        await expense.reload();
        expect(expense).to.have.property('status', status.PAID);
        expect(expense).to.have.nested.property('data.transfer.id', event.data.resource.id);

        // Trigger the Refund event
        await api.post('/webhooks/transferwise').send(event).expect(200);
        await expense.reload({ include: [{ model: models.Transaction }] });
        expect(expense).to.have.property('status', status.ERROR);
        expect(expense).to.have.nested.property('data.transfer.id', event.data.resource.id);
        expect(expense).to.have.nested.property('data.refundWiseEventTimestamp', event.data.occurred_at);

        // Second payment Refund
        event = (await setup({ amount: 10100, fees: 1000, refunded: 10600, expense, now: '2024-10-12T00:00:00.000Z' }))
          .event;
        await expense.reload({ include: [{ model: models.Transaction }] });
        expect(expense).to.have.property('status', status.PROCESSING);
        expect(expense).to.have.nested.property('data.transfer.id', event.data.resource.id);
        // Pay the Expense
        await handleTransferStateChange({
          data: {
            resource: {
              id: event.data.resource.id,
              profile_id: '0',
              account_id: '0',
              type: 'transfer',
            },
            current_state: 'outgoing_payment_sent',
            previous_state: 'processing',
            occurred_at: '2020-03-02T13:37:54Z',
          },
          subscription_id: '00000000-0000-0000-0000-000000000000',
          event_type: 'transfers#state-change',
          schema_version: '2.0.0',
          sent_at: '2020-03-02T13:37:54Z',
        });
        await expense.reload();
        expect(expense).to.have.property('status', status.PAID);
        expect(expense).to.have.nested.property('data.transfer.id', event.data.resource.id);

        await api.post('/webhooks/transferwise').send(event).expect(200);
        await expense.reload({ include: [{ model: models.Transaction }] });
        expect(expense).to.have.property('status', status.ERROR);
        expect(expense).to.have.nested.property('data.transfer.id', event.data.resource.id);
        expect(expense).to.have.nested.property('data.refundWiseEventTimestamp', event.data.occurred_at);

        await utils.snapshotLedger([
          'kind',
          'description',
          'type',
          'amount',
          'currency',
          'amountInHostCurrency',
          'hostCurrency',
          'netAmountInCollectiveCurrency',
          'CollectiveId',
          'FromCollectiveId',
          'HostCollectiveId',
          'data.refundWiseEventTimestamp',
        ]);
      });

      it('should work with Collectives that have a different currency than the Host', async () => {
        const { expense, event } = await setup({
          amount: 10000,
          fees: 1000,
          refunded: 10500,
          collectiveCurrency: 'EUR',
        });
        // Pay the Expense
        await handleTransferStateChange({
          data: {
            resource: {
              id: expense.data.transfer.id,
              profile_id: '0',
              account_id: '0',
              type: 'transfer',
            },
            current_state: 'outgoing_payment_sent',
            previous_state: 'processing',
            occurred_at: '2020-03-02T13:37:54Z',
          },
          subscription_id: '00000000-0000-0000-0000-000000000000',
          event_type: 'transfers#state-change',
          schema_version: '2.0.0',
          sent_at: '2020-03-02T13:37:54Z',
        });
        await expense.reload();
        expect(expense).to.have.property('status', status.PAID);
        expect(expense).to.have.nested.property('data.transfer.id', event.data.resource.id);

        // Trigger the Refund event
        await api.post('/webhooks/transferwise').send(event).expect(200);
        await expense.reload({ include: [{ model: models.Transaction }] });
        expect(expense).to.have.property('status', status.ERROR);
        expect(expense).to.have.nested.property('data.transfer.id', event.data.resource.id);
        expect(expense).to.have.nested.property('data.refundWiseEventTimestamp', event.data.occurred_at);

        await utils.snapshotLedger([
          'kind',
          'description',
          'type',
          'amount',
          'currency',
          'amountInHostCurrency',
          'hostCurrency',
          'netAmountInCollectiveCurrency',
          'CollectiveId',
          'FromCollectiveId',
          'HostCollectiveId',
          'data.refundWiseEventTimestamp',
        ]);
      });
    });

    it('should ignore if the Expense was already refunded', async () => {
      const { expense, event } = await setup({ amount: 10000, fees: 1000, refunded: 10000 });

      await api.post('/webhooks/transferwise').send(event).expect(200);
      await api.post('/webhooks/transferwise').send(event).expect(200);

      await expense.reload({ include: [{ model: models.Transaction }] });
      expect(expense).to.have.property('status', status.ERROR);
      expect(expense).to.have.nested.property('data.transfer.id', event.data.resource.id);
      expect(expense).to.have.nested.property('data.refundWiseEventTimestamp', event.data.occurred_at);
      expect(expense.Transactions).to.have.length(2);
    });

    it('should ignore a duplicate event processed while waiting for the lock', async () => {
      const { expense, event } = await setup({ amount: 10000, fees: 1000, refunded: 10000 });

      // Both deliveries pass the duplicate check before the lock; the second one is fully processed
      // while the first one waits for the lock.
      const lockUntilResolved = sandbox.stub(mutex, 'lockUntilResolved').callsFake((key, until) => until());
      lockUntilResolved.onFirstCall().callsFake(async (key, until) => {
        await api.post('/webhooks/transferwise').send(event).expect(200);
        return until();
      });

      await api.post('/webhooks/transferwise').send(event).expect(200);

      expect(lockUntilResolved).to.have.been.calledTwice;
      await expense.reload({ include: [{ model: models.Transaction }] });
      expect(expense.Transactions).to.have.length(2);
    });
  });
});
