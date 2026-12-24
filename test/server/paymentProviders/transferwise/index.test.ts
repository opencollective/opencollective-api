/* eslint-disable camelcase, custom-errors/no-unthrown-errors */
import * as SentrySdk from '@sentry/node';
import { expect } from 'chai';
import config from 'config';
import { noop } from 'lodash';
import moment from 'moment';
import { assert, createSandbox, SinonSandbox, SinonSpiedInstance, SinonStub } from 'sinon';

import { TransferwiseError } from '../../../../server/graphql/errors';
import cache, { sessionCache } from '../../../../server/lib/cache';
import * as transferwiseLib from '../../../../server/lib/transferwise';
import models, { Collective, ConnectedAccount, Expense, PayoutMethod, User } from '../../../../server/models';
import { PayoutMethodTypes } from '../../../../server/models/PayoutMethod';
import transferwise from '../../../../server/paymentProviders/transferwise';
import { hashObject } from '../../../../server/paymentProviders/utils';
import {
  BalanceV4,
  BatchGroup,
  ExpenseDataQuoteV2,
  ExpenseDataQuoteV3,
  ProfileV2,
  QuoteV2PaymentOption,
  QuoteV3,
  QuoteV3PaymentOption,
  RecipientAccount,
  Transfer,
} from '../../../../server/types/transferwise';
import {
  fakeCollective,
  fakeConnectedAccount,
  fakeExpense,
  fakePayoutMethod,
  fakeUser,
  multiple,
  randStr,
} from '../../../test-helpers/fake-data';
import * as utils from '../../../utils';

describe('server/paymentProviders/transferwise/index', () => {
  const sandbox = createSandbox();
  const quote = {
    id: 1234,
    sourceCurrency: 'USD',
    targetCurrency: 'EUR',
    sourceAmount: 101.14,
    targetAmount: 90.44,
    rate: 0.9044,
    payOut: 'BANK_TRANSFER',
    expirationTime: moment().add(1, 'hour').format(),
    targetAccount: 123,
    paymentOptions: [
      {
        formattedEstimatedDelivery: 'by March 18th',
        estimatedDeliveryDelays: [],
        allowedProfileTypes: ['PERSONAL', 'BUSINESS'],
        payInProduct: 'BALANCE',
        feePercentage: 0.0038,
        estimatedDelivery: '2021-03-18T12:45:00Z',
        fee: { transferwise: 3.79, payIn: 0, discount: 0, total: 3.79, priceSetId: 134, partner: 0 },
        payIn: 'BALANCE',
        sourceAmount: 101.14,
        targetAmount: 90.44,
        sourceCurrency: 'USD',
        targetCurrency: 'EUR',
        payOut: 'BANK_TRANSFER',
        disabled: false,
      },
    ],
  } as unknown as QuoteV3;

  let createQuote: SinonStub,
    cancelBatchGroup: SinonStub,
    cancelTransfer: SinonStub,
    createRecipientAccount: SinonStub,
    createTransfer: SinonStub,
    fundTransfer: SinonStub,
    getAccountRequirements: SinonStub,
    cacheSpy: SinonSpiedInstance<typeof cache>,
    validateAccountRequirements: SinonStub,
    validateTransferRequirements: SinonStub,
    createBatchGroup: SinonStub,
    completeBatchGroup: SinonStub,
    getBatchGroup: SinonStub,
    fundBatchGroup: SinonStub,
    getExchangeRates: SinonStub,
    createBatchGroupTransfer: SinonStub,
    listBalancesAccount: SinonStub;
  let connectedAccount: ConnectedAccount,
    userConnectedAccount: ConnectedAccount,
    collective: Collective,
    host: Collective,
    payoutMethod: PayoutMethod,
    expense: Expense,
    hostAdmin: User,
    getProfiles: SinonStub;

  before(async () => {
    await utils.resetTestDB();
    createQuote = sandbox.stub(transferwiseLib, 'createQuote').resolves(quote);
    sandbox.stub(transferwiseLib, 'getTemporaryQuote').resolves(quote);
    getProfiles = sandbox.stub(transferwiseLib, 'getProfiles').resolves([
      {
        id: '217896',
        type: 'PERSONAL',
      },
      {
        id: '220192',
        type: 'BUSINESS',
      },
    ] as ProfileV2[]);
    createRecipientAccount = sandbox.stub(transferwiseLib, 'createRecipientAccount').resolves({
      id: 123,
      accountHolderName: 'Leo Kewitz',
      currency: 'EUR',
      country: 'DE',
      type: 'iban',
      details: {
        IBAN: 'DE89370400440532013000',
      },
    } as unknown as RecipientAccount);
    createTransfer = sandbox.stub(transferwiseLib, 'createTransfer').resolves({ id: '123' } as Transfer);
    fundTransfer = sandbox.stub(transferwiseLib, 'fundTransfer').resolves({
      status: 'COMPLETED',
      errorCode: null,
    } as unknown as Awaited<ReturnType<typeof transferwiseLib.fundTransfer>>);
    cancelTransfer = sandbox.stub(transferwiseLib, 'cancelTransfer').resolves();
    sandbox.stub(transferwiseLib, 'getCurrencyPairs').resolves({
      sourceCurrencies: [
        {
          currencyCode: 'USD',
          maxInvoiceAmount: 1000000,
          targetCurrencies: [
            { currencyCode: 'EUR', minInvoiceAmount: 1, fixedTargetPaymentAllowed: true },
            { currencyCode: 'GBP', minInvoiceAmount: 1, fixedTargetPaymentAllowed: true },
            { currencyCode: 'BRL', minInvoiceAmount: 1, fixedTargetPaymentAllowed: true },
            { currencyCode: 'INR', minInvoiceAmount: 1, fixedTargetPaymentAllowed: true },
            { currencyCode: 'PKR', minInvoiceAmount: 1, fixedTargetPaymentAllowed: true },
            { currencyCode: 'BTC', minInvoiceAmount: 1, fixedTargetPaymentAllowed: true },
          ],
        },
      ],
    });
    getAccountRequirements = sandbox.stub(transferwiseLib, 'getAccountRequirements').resolves([]);
    validateAccountRequirements = sandbox.stub(transferwiseLib, 'validateAccountRequirements').resolves([]);
    validateTransferRequirements = sandbox.stub(transferwiseLib, 'validateTransferRequirements').resolves([]);
    createBatchGroup = sandbox
      .stub(transferwiseLib, 'createBatchGroup')
      .resolves({ transferIds: [] } as unknown as BatchGroup);
    fundBatchGroup = sandbox.stub(transferwiseLib, 'fundBatchGroup').resolves();
    createBatchGroupTransfer = sandbox.stub(transferwiseLib, 'createBatchGroupTransfer');
    completeBatchGroup = sandbox.stub(transferwiseLib, 'completeBatchGroup').resolves();
    getBatchGroup = sandbox
      .stub(transferwiseLib, 'getBatchGroup')
      .resolves({ transferIds: [] } as unknown as BatchGroup);
    cancelBatchGroup = sandbox.stub(transferwiseLib, 'cancelBatchGroup');
    getExchangeRates = sandbox
      .stub(transferwiseLib, 'getExchangeRates')
      .resolves([{ source: 'USD', target: 'EUR', rate: 0.9044, time: '2021-03-18T12:45:00Z' }]);
    listBalancesAccount = sandbox.stub(transferwiseLib, 'listBalancesAccount').resolves(
      ['EUR', 'USD'].map(currency => ({
        currency,
        type: 'STANDARD',
        amount: { value: 1000000, currency },
      })) as BalanceV4[],
    );

    cacheSpy = sandbox.spy(cache);
  });

  before(async () => {
    hostAdmin = await fakeUser();
    host = await fakeCollective({
      hasMoneyManagement: true,
      admin: hostAdmin,
      settings: { transferwise: { ott: true } },
    });
    connectedAccount = await fakeConnectedAccount({
      CollectiveId: host.id,
      service: 'transferwise',
      token: 'fake-token',
      data: {
        type: 'business',
        id: 0,
        firstLevelCategory: 'CHARITY_NON_PROFIT',
        details: {
          companyType: 'NON_PROFIT_CORPORATION',
        },
        blockedCurrencies: ['BTC'],
      },
      hash: 'owner-account',
    });
    userConnectedAccount = await fakeConnectedAccount({
      CollectiveId: host.id,
      service: 'transferwise',
      token: 'user-fake-token',
      CreatedByUserId: hostAdmin.id,
      data: {
        type: 'business',
      },
      hash: 'user-account',
    });
    collective = await fakeCollective({ hasMoneyManagement: false, HostCollectiveId: host.id });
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
    expense = await fakeExpense({
      payoutMethod: 'transferwise',
      status: 'PENDING',
      amount: 10000,
      CollectiveId: collective.id,
      currency: 'USD',
      PayoutMethodId: payoutMethod.id,
      category: 'Engineering',
      type: 'INVOICE',
      description: 'January Invoice',
      data: { recipient: payoutMethod.data },
    });
  });

  after(sandbox.restore);

  describe('quoteExpense', () => {
    let quote: ExpenseDataQuoteV2 | ExpenseDataQuoteV3;
    before(async () => {
      getExchangeRates.resolves([{ source: host.currency, target: 'EUR', rate: 0.9044 }]);
      quote = await transferwise.quoteExpense(connectedAccount, payoutMethod, expense, '123');
    });

    it('should calculate targetAmount based on expense amount and rate', () => {
      expect(quote)
        .to.have.nested.property('targetAmount')
        .equals((expense.amount / 100) * quote.rate);
    });

    it('should set expense.data.quote', async () => {
      await expense.reload();
      expect(expense).to.have.nested.property('data.quote');
    });

    it('should use existing quote if available', async () => {
      createQuote.resetHistory();
      await transferwise.quoteExpense(connectedAccount, payoutMethod, expense, '123');
      expect(createQuote.callCount).to.be.equal(0);
    });

    it('should create a new quote if targetAccount changes', async () => {
      createQuote.resetHistory();
      await transferwise.quoteExpense(connectedAccount, payoutMethod, expense, '91828971');
      expect(createQuote.callCount).to.be.equal(1);
    });

    it('should create a new quote if the amount or the currency of the expense changes', async () => {
      for (const [values, targetAmount] of [
        [{ amount: 20000 }, 180.88],
        [{ currency: 'GBP' }, 180.88],
        [{ amount: 10000, currency: 'USD' }, 90.44],
      ] as const) {
        createQuote.resetHistory();
        await expense.update(values);
        await transferwise.quoteExpense(connectedAccount, payoutMethod, expense, '123');
        expect(createQuote.callCount).to.be.equal(1);
        expect(createQuote.firstCall.args[1]).to.have.property('targetAmount', targetAmount);

        // The new quote is used after that
        await transferwise.quoteExpense(connectedAccount, payoutMethod, expense, '123');
        expect(createQuote.callCount).to.be.equal(1);
      }
    });

    describe('existing quote expiration', () => {
      const setExistingQuoteExpiration = async (expirationTime: moment.Moment) => {
        await expense.reload();
        await expense.update({
          data: {
            ...expense.data,
            quote: { ...expense.data.quote, expirationTime: expirationTime.toISOString() } as ExpenseDataQuoteV3,
          },
        });
        createQuote.resetHistory();
      };

      it('reuses an existing quote that is valid for more than 60 seconds', async () => {
        await setExistingQuoteExpiration(moment.utc().add(20, 'minutes'));
        await transferwise.quoteExpense(connectedAccount, payoutMethod, expense, '123');
        expect(createQuote.callCount).to.be.equal(0);
      });

      it('creates a new quote if the existing one expires in less than 60 seconds', async () => {
        await setExistingQuoteExpiration(moment.utc().add(30, 'seconds'));
        await transferwise.quoteExpense(connectedAccount, payoutMethod, expense, '123');
        expect(createQuote.callCount).to.be.equal(1);
      });

      it('creates a new quote if the existing one has just expired', async () => {
        await setExistingQuoteExpiration(moment.utc().subtract(30, 'seconds'));
        await transferwise.quoteExpense(connectedAccount, payoutMethod, expense, '123');
        expect(createQuote.callCount).to.be.equal(1);
      });

      it('creates a new quote if the existing one expired a while ago', async () => {
        await setExistingQuoteExpiration(moment.utc().subtract(5, 'minutes'));
        await transferwise.quoteExpense(connectedAccount, payoutMethod, expense, '123');
        expect(createQuote.callCount).to.be.equal(1);
      });
    });
  });

  describe('payExpense', () => {
    let data: {
      quote: ExpenseDataQuoteV2 | ExpenseDataQuoteV3;
      recipient: RecipientAccount;
      fund: { status: string; errorCode: string };
      transfer: Transfer;
      paymentOption: QuoteV2PaymentOption | QuoteV3PaymentOption;
    };
    before(async () => {
      expense = await fakeExpense({
        payoutMethod: 'transferwise',
        status: 'PENDING',
        amount: 10000,
        CollectiveId: host.id,
        currency: 'USD',
        FromCollectiveId: payoutMethod.id,
        category: 'Engineering',
        type: 'INVOICE',
        description: 'January Invoice',
      });
      data = await transferwise.payExpense(connectedAccount, payoutMethod, expense);
    });

    it('should return quote', () => {
      expect(createQuote.called).to.be.true;
      expect(data).to.have.nested.property('quote');
    });

    it('should create recipient account and update data.recipient', () => {
      expect(createRecipientAccount.called).to.be.true;
      expect(data).to.have.nested.property('recipient');
    });

    it('should create transfer account and update data.transfer', () => {
      expect(createTransfer.called).to.be.true;
      expect(data).to.have.nested.property('transfer');
    });

    it('should fund transfer account and update data.fund', () => {
      expect(fundTransfer.called).to.be.true;
      expect(data).to.have.nested.property('fund');
    });

    it('should throw before creating anything on Wise if the connected account does not have enough balance', async () => {
      const lowBalanceExpense = await fakeExpense({
        payoutMethod: 'transferwise',
        status: 'PENDING',
        amount: 10000,
        CollectiveId: host.id,
        currency: 'USD',
        FromCollectiveId: payoutMethod.id,
        category: 'Engineering',
        type: 'INVOICE',
        description: 'January Invoice',
      });

      listBalancesAccount.resolves(
        ['EUR', 'USD'].map(currency => ({
          currency,
          type: 'STANDARD',
          amount: { value: 50, currency },
        })),
      );
      createTransfer.resetHistory();
      fundTransfer.resetHistory();
      cancelTransfer.resetHistory();

      await expect(transferwise.payExpense(connectedAccount, payoutMethod, lowBalanceExpense)).to.be.rejectedWith(
        'Insufficient balance in USD to cover this expense amount, you need 101.14 USD and you currently have 50 USD. Please add funds to your Wise USD account.',
      );

      await lowBalanceExpense.reload();
      expect(lowBalanceExpense).to.have.property('status', 'PENDING');

      // The balance check happens before we ever call Wise to create or fund the transfer.
      expect(createTransfer.called).to.be.false;
      expect(cancelTransfer.called).to.be.false;
      expect(fundTransfer.called).to.be.false;

      // Restore the default balance used by other tests
      listBalancesAccount.resolves(
        ['EUR', 'USD'].map(currency => ({
          currency,
          type: 'STANDARD',
          amount: { value: 1000000, currency },
        })),
      );
    });

    it('should throw and cancel the transfer if Wise rejects the funding', async () => {
      const rejectedExpense = await fakeExpense({
        payoutMethod: 'transferwise',
        status: 'PENDING',
        amount: 10000,
        CollectiveId: host.id,
        currency: 'USD',
        FromCollectiveId: payoutMethod.id,
        type: 'INVOICE',
      });

      // Wise answers with a success HTTP status and `status: 'REJECTED'` when it refuses to fund the transfer
      fundTransfer.resolves({ status: 'REJECTED', errorCode: 'balance.insufficient-funds' });
      cancelTransfer.resetHistory();

      try {
        await expect(transferwise.payExpense(connectedAccount, payoutMethod, rejectedExpense))
          .to.be.rejectedWith(TransferwiseError, 'balance.insufficient-funds')
          .and.eventually.have.nested.property('extensions.code', 'transferwise.error.balance.insufficient-funds');
        expect(cancelTransfer).to.have.been.calledOnceWith(connectedAccount, '123');
      } finally {
        fundTransfer.resolves({ status: 'COMPLETED' });
      }
    });

    describe('with a recipient saved on the expense', () => {
      let payoutMethod: PayoutMethod, expense: Expense;

      beforeEach(async () => {
        payoutMethod = await fakePayoutMethod({
          type: PayoutMethodTypes.BANK_ACCOUNT,
          data: {
            accountHolderName: 'Leo Kewitz',
            currency: 'EUR',
            type: 'iban',
            details: { IBAN: 'DE89370400440532013000' },
          },
        });
        const recipient = await transferwise.createRecipient(connectedAccount, payoutMethod);
        expense = await fakeExpense({
          status: 'APPROVED',
          amount: 10000,
          CollectiveId: host.id,
          currency: 'USD',
          PayoutMethodId: payoutMethod.id,
          type: 'INVOICE',
          data: { recipient: { ...recipient, id: 456 } },
        });
        createRecipientAccount.resetHistory();
        createTransfer.resetHistory();
      });

      it('uses this recipient', async () => {
        await transferwise.payExpense(connectedAccount, payoutMethod, expense);
        expect(createRecipientAccount).to.not.have.been.called;
        expect(createTransfer.firstCall.args[1]).to.have.property('accountId', 456);
      });

      it('creates a new recipient if the payout method was edited', async () => {
        const details = { IBAN: 'FR7630006000011234567890189' };
        await payoutMethod.update({ data: { ...payoutMethod.data, details } as PayoutMethod['data'] });
        await transferwise.validateTransferRequirements(connectedAccount, payoutMethod, expense, {});
        await transferwise.payExpense(connectedAccount, payoutMethod, expense);
        expect(createRecipientAccount).to.have.been.calledOnce;
        expect(createRecipientAccount.firstCall.args[1]).to.have.deep.property('details', details);
        expect(validateTransferRequirements.firstCall.args[1]).to.have.property('accountId', 123);
        expect(createTransfer.firstCall.args[1]).to.have.property('accountId', 123);
      });
    });

    describe('payment outcome metrics', () => {
      let metricsSandbox: SinonSandbox, metricsCountStub: SinonStub;

      beforeEach(() => {
        metricsSandbox = createSandbox();
        metricsSandbox.stub(config, 'sentry').value({ dsn: 'https://sentry.io/123' });
        metricsCountStub = metricsSandbox.stub(SentrySdk.metrics, 'count');
      });

      afterEach(() => metricsSandbox.restore());

      const fakeWiseExpense = () =>
        fakeExpense({
          description: 'January Invoice',
        });

      it('records a failed payment outcome metric when the Wise account has insufficient balance', async () => {
        const lowBalanceExpense = await fakeWiseExpense();
        listBalancesAccount.resolves(
          ['EUR', 'USD'].map(currency => ({ currency, type: 'STANDARD', amount: { value: 50, currency } })),
        );
        createTransfer.resetHistory();

        await expect(transferwise.payExpense(connectedAccount, payoutMethod, lowBalanceExpense)).to.be.rejectedWith(
          'Insufficient balance',
        );

        expect(metricsCountStub).to.have.been.calledOnce;
        expect(metricsCountStub.firstCall.args).to.deep.equal([
          'thirdparty.wise.payment.failed',
          1,
          { attributes: { flow: 'payout', method: 'BANK_ACCOUNT', error_type: 'insufficient_balance' } },
        ]);

        // Restore the default balance used by other tests
        listBalancesAccount.resolves(
          ['EUR', 'USD'].map(currency => ({ currency, type: 'STANDARD', amount: { value: 1000000, currency } })),
        );
      });

      it('records a failed payment outcome metric when Wise rejects the transfer', async () => {
        const wiseExpense = await fakeWiseExpense();
        createTransfer.rejects(new TransferwiseError('Bad request', 'transferwise.error.badRequest'));

        try {
          await expect(transferwise.payExpense(connectedAccount, payoutMethod, wiseExpense)).to.be.rejected;

          expect(metricsCountStub).to.have.been.calledOnce;
          expect(metricsCountStub.firstCall.args).to.deep.equal([
            'thirdparty.wise.payment.failed',
            1,
            { attributes: { flow: 'payout', method: 'BANK_ACCOUNT', error_type: 'provider_error' } },
          ]);

          await wiseExpense.reload();
          expect(wiseExpense.status).to.eq('ERROR');
        } finally {
          createTransfer.resetBehavior();
          createTransfer.resolves({ id: 123 });
        }
      });

      it('records a failed payment outcome metric when funding the Wise transfer fails', async () => {
        const wiseExpense = await fakeWiseExpense();
        fundTransfer.rejects(new Error('Funding exploded'));

        try {
          await expect(transferwise.payExpense(connectedAccount, payoutMethod, wiseExpense)).to.be.rejected;

          expect(metricsCountStub).to.have.been.calledOnce;
          expect(metricsCountStub.firstCall.args).to.deep.equal([
            'thirdparty.wise.payment.failed',
            1,
            { attributes: { flow: 'payout', method: 'BANK_ACCOUNT', error_type: 'unknown' } },
          ]);
        } finally {
          fundTransfer.resetBehavior();
          fundTransfer.resolves({ status: 'COMPLETED' });
        }
      });

      it('records the failure metric and rethrows the funding error even when cancelling the transfer fails', async () => {
        const wiseExpense = await fakeWiseExpense();
        fundTransfer.rejects(new Error('Funding exploded'));
        cancelTransfer.rejects(new Error('Cancel exploded'));

        try {
          await expect(transferwise.payExpense(connectedAccount, payoutMethod, wiseExpense)).to.be.rejectedWith(
            'Funding exploded',
          );
          expect(cancelTransfer).to.have.been.called;

          expect(metricsCountStub).to.have.been.calledOnce;
          expect(metricsCountStub.firstCall.args).to.deep.equal([
            'thirdparty.wise.payment.failed',
            1,
            { attributes: { flow: 'payout', method: 'BANK_ACCOUNT', error_type: 'unknown' } },
          ]);
        } finally {
          fundTransfer.resetBehavior();
          fundTransfer.resolves({ status: 'COMPLETED' });
          cancelTransfer.resetBehavior();
          cancelTransfer.resolves();
        }
      });
    });

    describe('when createTransfer fails', () => {
      let testExpense: Expense;

      beforeEach(async () => {
        testExpense = await fakeExpense({
          payoutMethod: 'transferwise',
          status: 'PENDING',
          amount: 10000,
          CollectiveId: host.id,
          currency: 'USD',
          FromCollectiveId: payoutMethod.id,
          category: 'Engineering',
          type: 'INVOICE',
          description: 'Test Invoice for Error',
        });

        // Make createTransfer fail with a real-world Wise validation error (422 → `transferwise.error.validation`)
        createTransfer.rejects(
          new TransferwiseError(
            'Validation error: You are not allowed to send money. Please contact our support team for more details.',
            'transferwise.error.validation',
            { tracing: { 'x-trace-id': '2fdedcd616024b0e0eb294952e68c351', 'cf-ray': 'a3d0d62fff55311e-IAD' } },
          ),
        );
      });

      afterEach(() => {
        // Restore the stub to its default behavior
        createTransfer.resolves({ id: 123 });
      });

      it('should throw the error from createTransfer', async () => {
        await expect(transferwise.payExpense(connectedAccount, payoutMethod, testExpense)).to.be.rejectedWith(
          'Wise: Validation error: You are not allowed to send money. Please contact our support team for more details.',
        );
      });

      it('should update expense status to ERROR', async () => {
        await transferwise.payExpense(connectedAccount, payoutMethod, testExpense).catch(noop);

        await testExpense.reload();
        expect(testExpense.status).to.equal('ERROR');
      });

      it('should create an error activity', async () => {
        const activitiesBefore = await testExpense.getActivities();

        await transferwise.payExpense(connectedAccount, payoutMethod, testExpense).catch(noop);

        const activitiesAfter = await testExpense.getActivities();
        expect(activitiesAfter.length).to.be.greaterThan(activitiesBefore.length);

        const errorActivity = activitiesAfter[activitiesAfter.length - 1];
        expect(errorActivity.type).to.equal('collective.expense.payment.error');
        expect(errorActivity.data).to.have.property('error');
        expect(errorActivity.data.error).to.have.property(
          'message',
          'Wise: Validation error: You are not allowed to send money. Please contact our support team for more details.',
        );
        // The richer error details (not just message) must be persisted
        expect(errorActivity.data.error.extensions).to.deep.include({ code: 'transferwise.error.validation' });
        expect(errorActivity.data.error.extensions.tracing).to.deep.include({
          'x-trace-id': '2fdedcd616024b0e0eb294952e68c351',
        });
      });

      it('preserves the message of plain errors in the error activity', async () => {
        // `Error.message` is not enumerable, so sanitizing a plain Error must not drop it
        createTransfer.rejects(new Error('Network error: socket hang up'));

        await transferwise.payExpense(connectedAccount, payoutMethod, testExpense).catch(noop);

        const activities = await testExpense.getActivities();
        const errorActivity = activities[activities.length - 1];
        expect(errorActivity.type).to.equal('collective.expense.payment.error');
        expect(errorActivity.data.error).to.have.property('message', 'Network error: socket hang up');
      });
    });
  });

  describe('scheduleExpenseForPayment', () => {
    let expense: Expense;
    const batchGroupId = 'zs987sad89y1hubnc89h12h892s';

    before(async () => {
      sandbox.resetHistory();
      expense = await fakeExpense({
        payoutMethod: 'transferwise',
        PayoutMethodId: payoutMethod.id,
        status: 'APPROVED',
        amount: 1000,
        CollectiveId: collective.id,
        currency: 'USD',
        FromCollectiveId: payoutMethod.id,
        category: 'Engineering',
        type: 'INVOICE',
        description: 'January Invoice',
      });
      expense.PayoutMethod = payoutMethod;
      createBatchGroup.resolves({ id: batchGroupId, transferIds: [], status: 'NEW' });
      getBatchGroup.resolves({ id: batchGroupId, version: 1, transferIds: [800], status: 'NEW' });
      listBalancesAccount.resolves(
        ['EUR', 'USD'].map(currency => ({
          currency,
          type: 'STANDARD',
          amount: { value: 300, currency },
        })),
      );
      createBatchGroupTransfer.resolves({ id: 800 });
      await transferwise.scheduleExpenseForPayment(expense);
      await expense.update({ status: 'SCHEDULED_FOR_PAYMENT' });
    });

    it('creates a new batchGroup', () => {
      assert.calledOnceWithMatch(createBatchGroup, { id: connectedAccount.id }, { sourceCurrency: host.currency });
    });

    it('only checks the balance once, skipping the check inside createTransfer', () => {
      assert.calledOnce(listBalancesAccount);
    });

    it('creates a transaction for the expense in the batchGroup ', () => {
      assert.calledOnceWithMatch(createBatchGroupTransfer, { id: connectedAccount.id }, batchGroupId, {
        details: { reference: expense.id.toString() },
      });
    });

    it('reuses existing batchGroup if available', async () => {
      const newExpense = await fakeExpense({
        payoutMethod: 'transferwise',
        PayoutMethodId: payoutMethod.id,
        status: 'APPROVED',
        amount: 10000,
        CollectiveId: collective.id,
        currency: 'USD',
        FromCollectiveId: payoutMethod.id,
        category: 'Engineering',
        type: 'INVOICE',
        description: 'January Invoice #2',
      });
      newExpense.PayoutMethod = payoutMethod;
      await transferwise.scheduleExpenseForPayment(newExpense);

      await newExpense.reload();
      expect(newExpense.data.batchGroup!.id).to.be.equal(batchGroupId);
      assert.calledWithMatch(createBatchGroupTransfer, { id: connectedAccount.id }, batchGroupId, {
        details: { reference: newExpense.id.toString() },
      });
    });

    it('should throw if the host has not enough balance to cover for the batched expenses', async () => {
      const newExpense = await fakeExpense({
        payoutMethod: 'transferwise',
        PayoutMethodId: payoutMethod.id,
        status: 'APPROVED',
        amount: 10000,
        CollectiveId: collective.id,
        currency: 'USD',
        FromCollectiveId: payoutMethod.id,
        category: 'Engineering',
        type: 'INVOICE',
        description: 'January Invoice #2',
      });
      newExpense.PayoutMethod = payoutMethod;

      await expect(transferwise.scheduleExpenseForPayment(newExpense)).to.be.rejectedWith(
        'Insufficient balance in USD to cover the existing batch plus this expense amount, you need 303.42 USD and you currently have 300 USD.',
      );
    });

    it('should throw if the host is not using Wise SCA (transferwise.ott)', async () => {
      const previousSettings = host.settings;
      await host.update({ settings: {} });

      const newExpense = await fakeExpense({
        payoutMethod: 'transferwise',
        PayoutMethodId: payoutMethod.id,
        status: 'APPROVED',
        amount: 10000,
        CollectiveId: collective.id,
        currency: 'USD',
        FromCollectiveId: payoutMethod.id,
        category: 'Engineering',
        type: 'INVOICE',
        description: 'January Invoice #1',
      });
      newExpense.PayoutMethod = payoutMethod;

      await expect(transferwise.scheduleExpenseForPayment(newExpense)).to.be.rejectedWith('transferwise.ott');

      await host.update({ settings: previousSettings });
    });
  });

  describe('unscheduleExpenseForPayment', () => {
    let expenses: Expense[], batchGroupId: string, otherExpenses: Expense[];
    beforeEach(async () => {
      sandbox.resetHistory();
      batchGroupId = 'unscheduleBatchId';
      expenses = await multiple(fakeExpense, 3, {
        payoutMethod: 'transferwise',
        PayoutMethodId: payoutMethod.id,
        status: 'SCHEDULED_FOR_PAYMENT',
        CollectiveId: collective.id,
        currency: 'USD',
        FromCollectiveId: payoutMethod.id,
        type: 'INVOICE',
        data: { batchGroup: { id: batchGroupId, version: 6 }, quote: true, recipient: true },
      });
      otherExpenses = await multiple(fakeExpense, 3, {
        payoutMethod: 'transferwise',
        PayoutMethodId: payoutMethod.id,
        status: 'SCHEDULED_FOR_PAYMENT',
        CollectiveId: collective.id,
        currency: 'USD',
        FromCollectiveId: payoutMethod.id,
        type: 'INVOICE',
        data: { batchGroup: { id: 'oaksdokdas', version: 6 }, quote: true, recipient: true },
      });
      expense.PayoutMethod = payoutMethod;
      cancelBatchGroup.resolves({ id: batchGroupId, status: 'MARKED_FOR_CANCELLATION' });
      getBatchGroup.resolves({
        version: 6,
        id: batchGroupId,
      });
      await transferwise.unscheduleExpenseForPayment(expenses[0]);
      await Promise.all(expenses.map(e => e.reload()));
    });

    it('should cancel existing batchGroup', () => {
      assert.calledOnceWithMatch(cancelBatchGroup, { id: connectedAccount.id }, batchGroupId, 6);
    });

    it('should update status and data of all expenses in the same batch', () => {
      expenses.forEach(expense => {
        expect(expense).to.have.property('status', 'APPROVED');
        expect(expense).to.not.have.deep.property('data.batchGroup');
        expect(expense).to.not.have.deep.property('data.quote');
        expect(expense).to.not.have.deep.property('data.recipient');
      });
    });

    it('should not touch other batches and expenses', async () => {
      await Promise.all(otherExpenses.map(e => e.reload()));

      otherExpenses.forEach(expense => {
        expect(expense).to.have.property('status', 'SCHEDULED_FOR_PAYMENT');
      });
    });

    it('keeps the changes made to the expenses of the batch while Wise cancels it', async () => {
      const batchGroup = { id: 'changedBatchId', version: 6 };
      const [expense, lockedExpense, processingExpense] = await multiple(fakeExpense, 3, {
        PayoutMethodId: payoutMethod.id,
        status: 'SCHEDULED_FOR_PAYMENT',
        CollectiveId: collective.id,
        currency: 'USD',
        type: 'INVOICE',
        data: { batchGroup, quote: true },
      });
      getBatchGroup.resolves(batchGroup);
      cancelBatchGroup.callsFake(async () => {
        await lockedExpense.update({ data: { ...lockedExpense.data, isLocked: true } });
        await processingExpense.update({ status: 'PROCESSING' });
        return { ...batchGroup, status: 'MARKED_FOR_CANCELLATION' };
      });

      await transferwise.unscheduleExpenseForPayment(expense);
      await Promise.all([expense, lockedExpense, processingExpense].map(e => e.reload()));
      expect(expense.status).to.equal('APPROVED');
      expect(expense.data).to.deep.equal({});
      expect(lockedExpense.status).to.equal('APPROVED');
      expect(lockedExpense.data).to.deep.equal({ isLocked: true });
      expect(processingExpense.status).to.equal('PROCESSING');
      expect(processingExpense.data).to.deep.equal({ batchGroup, quote: true });
    });
  });

  describe('payExpensesBatchGroup', () => {
    const batchGroupId = randStr('batch_group_');
    const ottToken = 'random-hash';
    let response: BatchGroup | transferwiseLib.OTTResponse;

    before(async () => {
      sandbox.resetHistory();
      await cache.clear();
      expense = await fakeExpense({
        payoutMethod: 'transferwise',
        PayoutMethodId: payoutMethod.id,
        status: 'APPROVED',
        amount: 1000,
        CollectiveId: collective.id,
        currency: 'USD',
        FromCollectiveId: payoutMethod.id,
        category: 'Engineering',
        type: 'INVOICE',
        description: 'January Invoice',
        data: {
          transfer: { id: 800 } as unknown as Transfer,
          batchGroup: { id: batchGroupId } as unknown as BatchGroup,
          quote: { expirationTime: moment().add(20, 'minutes') } as unknown as ExpenseDataQuoteV3,
        },
      });
      expense.PayoutMethod = payoutMethod;
      // Stubs
      fundBatchGroup.resolves({ status: 403, headers: { 'x-2fa-approval': ottToken } });
      createBatchGroup.resolves({ id: batchGroupId, version: 0, status: 'NEW' });
      getBatchGroup.resolves({ id: batchGroupId, version: 1, transferIds: [800], status: 'NEW' });
      createBatchGroupTransfer.resolves({ id: 800 });
      completeBatchGroup.resolves({ id: batchGroupId, version: 2, status: 'COMPLETED' });
      response = await transferwise.payExpensesBatchGroup({ host, expenses: [expense], remoteUser: hostAdmin });
    });

    it('should complete and fund batch group', () => {
      assert.calledOnceWithMatch(completeBatchGroup, { id: userConnectedAccount.id }, batchGroupId, 1);

      expect(fundBatchGroup.callCount).to.be.equal(1);
      expect(fundBatchGroup.firstCall).to.have.nested.property('args[2]', batchGroupId);
      expect(fundBatchGroup.firstCall).to.not.have.nested.property('args[3]');
    });

    it('should update existing batchGroup information on expenses', async () => {
      await expense.reload();

      expect(expense.data).to.have.nested.property('batchGroup.status', 'COMPLETED');
      expect(expense.data).to.have.nested.property('batchGroup.version', 2);
    });

    it('should return OTT info if request fails', () => {
      expect(response).to.have.property('status', 403);
      expect(response).to.have.nested.property('headers.x-2fa-approval', ottToken);
    });

    it('should retry funding if batchGroup is completed but not paid for', async () => {
      response = await transferwise.payExpensesBatchGroup({ host, expenses: [expense], remoteUser: hostAdmin });

      expect(fundBatchGroup.callCount).to.be.equal(2);
      expect(fundBatchGroup.secondCall).to.have.nested.property('args[2]', batchGroupId);
      expect(fundBatchGroup.secondCall).to.not.have.nested.property('args[3]');
    });

    it('should refuse an OTT token used by another user than the one who started the payment', async () => {
      const otherUser = await fakeUser();
      const fundCallsBefore = fundBatchGroup.callCount;
      const call = transferwise.approveExpenseBatchGroupPayment({
        host,
        expenses: [expense],
        x2faApproval: ottToken,
        remoteUser: otherUser,
      });
      await expect(call).to.be.eventually.rejectedWith(
        'This batch payment can only be approved by the admin who started it',
      );
      expect(fundBatchGroup.callCount).to.be.equal(fundCallsBefore);
    });

    it('should refuse an OTT token used for other expenses than the ones of the batch', async () => {
      const otherExpense = await fakeExpense({ CollectiveId: collective.id, status: 'SCHEDULED_FOR_PAYMENT' });
      const fundCallsBefore = fundBatchGroup.callCount;
      for (const expenses of [[otherExpense], [expense, otherExpense], []]) {
        const call = transferwise.approveExpenseBatchGroupPayment({
          host,
          expenses,
          x2faApproval: ottToken,
          remoteUser: hostAdmin,
        });
        await expect(call).to.be.eventually.rejectedWith('The expenses do not match the batch payment being approved');
      }
      expect(fundBatchGroup.callCount).to.be.equal(fundCallsBefore);
    });

    it('should retry batchGroup if OTT token is provided', async () => {
      fundBatchGroup.resolves({ id: randStr() });
      await transferwise.approveExpenseBatchGroupPayment({
        host,
        expenses: [expense],
        x2faApproval: ottToken,
        remoteUser: hostAdmin,
      });

      expect(fundBatchGroup.getCall(2)).to.have.nested.property('args[2]', batchGroupId);
      expect(fundBatchGroup.getCall(2)).to.have.nested.property('args[3]', ottToken);
    });

    it('should keep a new approval request from Wise, bound to the same admin and expenses', async () => {
      const pendingApproval = { batchGroupId, UserId: hostAdmin.id, ExpenseIds: [expense.id] };
      await sessionCache.set(`transferwise_ott_first-code`, pendingApproval, 60);
      fundBatchGroup.resolves({ status: 403, headers: { 'x-2fa-approval': 'second-code' } });

      const response = await transferwise.approveExpenseBatchGroupPayment({
        host,
        expenses: [expense],
        x2faApproval: 'first-code',
        remoteUser: hostAdmin,
      });

      expect(response).to.have.property('status', 403);
      expect(response).to.have.nested.property('headers.x-2fa-approval', 'second-code');
      expect(await sessionCache.get('transferwise_ott_first-code')).to.be.undefined;
      expect(await sessionCache.get('transferwise_ott_second-code')).to.deep.equal(pendingApproval);
    });

    it('should fail if batchGroup status === COMPLETED and alreadyPaid is true', async () => {
      getBatchGroup.resolves({ id: batchGroupId, version: 1, transferIds: [], status: 'COMPLETED', alreadyPaid: true });
      const call = transferwise.payExpensesBatchGroup({ host, expenses: [expense], remoteUser: hostAdmin });
      await expect(call).to.be.eventually.rejectedWith(
        Error,
        `Can not pay batch group, existing batch group was already paid`,
      );
    });

    it('should fail if batchGroup was already cancelled', async () => {
      getBatchGroup.resolves({ id: batchGroupId, version: 1, transferIds: [], status: 'CANCELLED' });
      const call = transferwise.payExpensesBatchGroup({ host, expenses: [expense], remoteUser: hostAdmin });
      await expect(call).to.be.eventually.rejectedWith(
        Error,
        `Can not pay batch group, existing batch group was cancelled`,
      );
    });

    it('should fail if batchGroup does not contain every expense', async () => {
      getBatchGroup.resolves({ id: batchGroupId, version: 1, transferIds: [], status: 'NEW' });
      const call = transferwise.payExpensesBatchGroup({ host, expenses: [expense], remoteUser: hostAdmin });
      await expect(call).to.be.eventually.rejectedWith(
        Error,
        `Batch group ${batchGroupId} does not include expense ${expense.id}`,
      );
    });

    it('should fail if any expense quote is expired', async () => {
      const expiredExpense = await fakeExpense({
        payoutMethod: 'transferwise',
        PayoutMethodId: payoutMethod.id,
        status: 'APPROVED',
        amount: 1000,
        CollectiveId: collective.id,
        currency: 'USD',
        FromCollectiveId: payoutMethod.id,
        category: 'Engineering',
        type: 'INVOICE',
        description: 'January Invoice',
        data: {
          transfer: { id: 800 },
          batchGroup: { id: batchGroupId },
          quote: { expirationTime: moment().subtract(20, 'minutes') },
        },
      });
      getBatchGroup.resolves({ id: batchGroupId, version: 1, transferIds: [800], status: 'NEW' });
      const call = transferwise.payExpensesBatchGroup({ host, expenses: [expiredExpense], remoteUser: hostAdmin });
      await expect(call).to.be.eventually.rejectedWith(
        Error,
        `Expense ${expiredExpense.id} quote expired. Unschedule expense and try again`,
      );
    });

    it('matches batch transfers across mixed legacy numeric/string transfer ids', async () => {
      // Expense stores the legacy numeric id, batch group returns it as a string.
      await expense.update({
        status: 'APPROVED',
        data: {
          ...expense.data,
          transfer: { id: 800 } as unknown as Transfer,
          batchGroup: { id: batchGroupId } as unknown as BatchGroup,
          quote: { expirationTime: moment().add(20, 'minutes') } as unknown as ExpenseDataQuoteV3,
        },
      });
      getBatchGroup.resolves({ id: batchGroupId, version: 1, transferIds: ['800'], status: 'NEW' });
      fundBatchGroup.resolves({ status: 403, headers: { 'x-2fa-approval': ottToken } });

      const response = await transferwise.payExpensesBatchGroup({
        host,
        expenses: [expense],
        remoteUser: hostAdmin,
      });

      expect(response).to.have.nested.property('headers.x-2fa-approval', ottToken);
    });

    it('should fail if any expense is not in the batchGroup', async () => {
      await fakeExpense({
        payoutMethod: 'transferwise',
        PayoutMethodId: payoutMethod.id,
        status: 'APPROVED',
        amount: 1000,
        CollectiveId: collective.id,
        currency: 'USD',
        FromCollectiveId: payoutMethod.id,
        category: 'Engineering',
        type: 'INVOICE',
        description: 'January Invoice',
        data: {
          transfer: { id: 546 },
          batchGroup: { id: batchGroupId },
          quote: { expirationTime: moment().add(20, 'minutes') },
        },
      });
      getBatchGroup.resolves({ id: batchGroupId, version: 1, transferIds: [800, 546], status: 'NEW' });
      const call = transferwise.payExpensesBatchGroup({ host, expenses: [expense], remoteUser: hostAdmin });
      await expect(call).to.be.eventually.rejectedWith(
        Error,
        `Expenses requested do not match the transfers added to batch group ${batchGroupId}`,
      );
    });

    it('should throw if the expenses do not cover a batch group that is completed but not paid for', async () => {
      fundBatchGroup.resetHistory();
      getBatchGroup.resolves({ id: batchGroupId, version: 2, transferIds: [800, 546], status: 'COMPLETED' });
      const call = transferwise.payExpensesBatchGroup({ host, expenses: [expense], remoteUser: hostAdmin });
      await expect(call).to.be.eventually.rejectedWith(
        Error,
        `Expenses requested do not match the transfers added to batch group ${batchGroupId}`,
      );
      expect(fundBatchGroup.called).to.be.false;
    });
  });

  describe('getRequiredBankInformation', () => {
    before(async () => {
      await cache.clear();
      await transferwise.getRequiredBankInformation(host, 'EUR');
    });

    it('should check if cache already has the information', () => {
      assert.calledWith(cacheSpy.get, `transferwise_required_bank_info_${host.id}_to_EUR`);
    });

    it('should cache the response', () => {
      assert.calledWithMatch(cacheSpy.set, `transferwise_required_bank_info_${host.id}_to_EUR`);
    });

    it('should request account requirements with transaction params', () => {
      assert.calledWithMatch(
        getAccountRequirements,
        { id: connectedAccount.id },
        {
          sourceCurrency: host.currency,
          targetCurrency: 'EUR',
          sourceAmount: 20,
        },
      );
    });

    it('should validate account requirements if accountDetails is passed as argument', async () => {
      await transferwise.getRequiredBankInformation(host, 'EUR', { details: { bankAccount: 'fake' } });
      assert.calledWithMatch(
        validateAccountRequirements,
        { id: connectedAccount.id },
        {
          sourceCurrency: host.currency,
          targetCurrency: 'EUR',
          sourceAmount: 20,
        },
        { details: { bankAccount: 'fake' } },
      );
    });

    it('should inject the dateOfBirth field into the chinese_alipay recipient type', async () => {
      const requiredFields = [
        {
          type: 'chinese_alipay',
          title: 'Alipay',
          fields: [{ name: 'Alipay details', group: [{ key: 'accountHolderName', name: 'Full name', type: 'text' }] }],
        },
        {
          type: 'aba',
          title: 'Local bank account',
          fields: [{ name: 'Bank details', group: [{ key: 'accountNumber', name: 'Account number', type: 'text' }] }],
        },
      ];
      getAccountRequirements.resolves(requiredFields);

      const result = await transferwise.getRequiredBankInformation(host, 'GBP');
      const alipay = result.find(r => r.type === 'chinese_alipay');
      const dateOfBirth = alipay!.fields.find(f => f.group.some(g => g.key === 'dateOfBirth'));

      expect(dateOfBirth).to.exist;
      expect(dateOfBirth!.group[0]).to.deep.include({
        key: 'dateOfBirth',
        name: 'Date of birth',
        type: 'date',
        required: true,
        example: 'YYYY-MM-DD',
        minLength: 10,
        maxLength: 10,
        validationRegexp: '^\\d{4}-\\d{2}-\\d{2}$',
        refreshRequirementsOnChange: false,
      });

      // Other recipient types should be left untouched
      const aba = result.find(r => r.type === 'aba');
      expect(aba!.fields.some(f => f.group.some(g => g.key === 'dateOfBirth'))).to.be.false;
    });

    it('should not duplicate the dateOfBirth field on repeated calls', async () => {
      const requiredFields = [
        {
          type: 'chinese_alipay',
          title: 'Alipay',
          fields: [{ name: 'Alipay details', group: [{ key: 'accountHolderName', name: 'Full name', type: 'text' }] }],
        },
      ];
      getAccountRequirements.resolves(requiredFields);

      const first = await transferwise.getRequiredBankInformation(host, 'BRL');
      const second = await transferwise.getRequiredBankInformation(host, 'BRL');
      const count = second
        .find(r => r.type === 'chinese_alipay')!
        .fields.filter(f => f.group.some(g => g.key === 'dateOfBirth')).length;

      expect(first.find(r => r.type === 'chinese_alipay')!.fields.length).to.equal(2);
      expect(count).to.equal(1);
    });
  });

  describe('getAvailableCurrencies', () => {
    let data: { code: string; minInvoiceAmount: number }[];
    before(async () => {
      await cache.clear();
      data = await transferwise.getAvailableCurrencies(host);
    });

    it('should check if cache already has the information', () => {
      assert.calledWith(cacheSpy.get, `transferwise_available_currencies_${host.id}`);
    });

    it('should cache the response', () => {
      assert.calledWithMatch(cacheSpy.set, `transferwise_available_currencies_${host.id}`);
    });

    it('should return an array of available currencies for host', async () => {
      expect(data).to.deep.include({ code: 'EUR', minInvoiceAmount: 1 });
    });

    it('should block currencies for business accounts by default', async () => {
      expect(data).to.not.deep.include({ code: 'PKR', minInvoiceAmount: 1 });
    });

    it('should block currencies for non-profit accounts', async () => {
      expect(data).to.not.deep.include({ code: 'INR', minInvoiceAmount: 1 });
    });

    it('should block currencies specified in connectedAccount.data.blockedCurrencies', async () => {
      expect(data).to.not.deep.include({ code: 'BTC', minInvoiceAmount: 1 });
    });

    it('should return blocked currencies if explicitly requested', async () => {
      const otherdata = await transferwise.getAvailableCurrencies(host, false);
      expect(otherdata).to.deep.include({ code: 'BRL', minInvoiceAmount: 1 });
    });
  });

  describe('validatePayoutMethod', () => {
    const makePayoutMethod = (currency: string) =>
      models.PayoutMethod.build({ type: PayoutMethodTypes.BANK_ACCOUNT, data: { currency } } as PayoutMethod);
    const makeConnectedAccount = (data: Record<string, unknown>) =>
      models.ConnectedAccount.build({ service: 'transferwise', data } as ConnectedAccount);

    // Wise v2 `/v2/profiles` returns `BUSINESS`, older connected accounts may have stored `business`
    ['BUSINESS', 'business'].forEach(type => {
      it(`blocks currencies for business profiles (type: ${type})`, () => {
        expect(() =>
          transferwise.validatePayoutMethod(makeConnectedAccount({ type }), makePayoutMethod('PKR')),
        ).to.throw("Sorry, this host's business profile can not create a transaction to PKR");
      });

      it(`allows other currencies for business profiles (type: ${type})`, () => {
        expect(() =>
          transferwise.validatePayoutMethod(makeConnectedAccount({ type }), makePayoutMethod('EUR')),
        ).to.not.throw();
      });
    });

    it('does not apply the business block to personal profiles', () => {
      expect(() =>
        transferwise.validatePayoutMethod(makeConnectedAccount({ type: 'PERSONAL' }), makePayoutMethod('PKR')),
      ).to.not.throw();
    });
  });

  describe('connectTransferwiseAccount', () => {
    const personalProfile = { id: 217896, type: 'PERSONAL', userId: 217896 };
    const businessProfile = { id: 220192, type: 'BUSINESS', companyRole: 'OWNER', userId: 217896 };
    // Hashes are built from the exact canonical identifiers (decimal strings), never from a
    // JavaScript number that could round.
    const exactHash = hashObject({ profileId: '220192', service: 'transferwise', userId: '217896' });

    const connectTo = (profileId: string | number | bigint, CollectiveId: number) =>
      transferwise.connectTransferwiseAccount({
        code: 'oauth-code',
        profileId,
        CollectiveId,
        CreatedByUserId: hostAdmin.id,
      });

    before(() => {
      sandbox.stub(transferwiseLib, 'getOrRefreshToken').resolves({
        /* eslint-disable camelcase */
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        token_type: 'bearer',
        expires_in: 43199,
        scope: 'transfers',
        /* eslint-enable camelcase */
      });
    });

    it('rejects a business-only account without a personal profile', async () => {
      // Wise does not guarantee that an account has a personal profile
      const businessOnlyProfile = { id: 660066, type: 'BUSINESS', companyRole: 'OWNER', userId: '660065' };
      getProfiles.resolves([businessOnlyProfile]);
      const collective = await fakeCollective({ admin: hostAdmin });

      await expect(connectTo(businessOnlyProfile.id, collective.id)).to.be.rejectedWith(
        'Could not find a personal Wise profile',
      );

      // The connection must fail cleanly, without leaving an account behind
      const accounts = await models.ConnectedAccount.findAll({
        where: { service: 'transferwise', CollectiveId: collective.id },
      });
      expect(accounts).to.have.length(0);
    });

    it('rejects a reconnect whose personal profile disappeared without a TypeError', async () => {
      // Seed an existing, data-less account so the reconnect path also exercises populateProfileId.
      // Wise now reports a business profile but no PERSONAL one: both guards must produce a clear
      // error instead of a `TypeError: Cannot read properties of undefined (reading 'userId')`.
      const orphanPersonalProfile = { id: 880089, type: 'PERSONAL', userId: '880088' };
      const orphanBusinessProfile = { id: 880088, type: 'BUSINESS', companyRole: 'OWNER', userId: '880088' };
      getProfiles.resolves([orphanPersonalProfile, orphanBusinessProfile]);

      const collective = await fakeCollective({ admin: hostAdmin });
      await fakeConnectedAccount({
        CollectiveId: collective.id,
        service: 'transferwise',
        CreatedByUserId: hostAdmin.id,
        token: 'legacy-token',
        data: {},
        hash: hashObject({ profileId: '880088', service: 'transferwise', userId: '880088' }),
      });
      // From now on Wise reports no personal profile for this account
      getProfiles.resolves([orphanBusinessProfile]);

      await expect(connectTo(orphanBusinessProfile.id, collective.id)).to.be.rejectedWith(
        'Could not find a personal Wise profile',
      );
    });

    it('derives the same exact hash for number, string and bigint representations', async () => {
      getProfiles.resolves([personalProfile, businessProfile]);
      // A single collective: reconnecting the same Wise profile must keep finding the same
      // account through its hash instead of falling into the mirror branch.
      const collective = await fakeCollective({ admin: hostAdmin });

      const accountFromNumber = await connectTo(businessProfile.id, collective.id);
      const accountFromString = await connectTo(String(businessProfile.id), collective.id);
      const accountFromBigInt = await connectTo(BigInt(businessProfile.id), collective.id);

      expect(accountFromNumber.hash).to.equal(exactHash);
      expect(accountFromString.hash).to.equal(exactHash);
      expect(accountFromBigInt.hash).to.equal(exactHash);

      const accounts = await models.ConnectedAccount.findAll({
        where: { service: 'transferwise', CollectiveId: collective.id },
      });
      expect(accounts).to.have.length(1);
    });

    it('keeps exact digits above Number.MAX_SAFE_INTEGER and never rounds the hash', async () => {
      const bigPersonalProfile = { id: '217896', type: 'PERSONAL', userId: '9007199254740993' };
      const bigBusinessProfile = {
        id: '9007199254740993',
        type: 'BUSINESS',
        companyRole: 'OWNER',
        userId: '9007199254740993',
      };
      getProfiles.resolves([bigPersonalProfile, bigBusinessProfile]);
      const exactBigHash = hashObject({
        profileId: '9007199254740993',
        service: 'transferwise',
        userId: '9007199254740993',
      });
      const roundedHash = hashObject({
        profileId: 9007199254740992,
        service: 'transferwise',
        userId: 9007199254740992,
      });

      const collective = await fakeCollective({ admin: hostAdmin });

      const accountFromString = await connectTo(bigBusinessProfile.id, collective.id);

      // The exact string representation is preserved in the hash and in the stored data
      expect(accountFromString.hash).to.equal(exactBigHash);
      expect(accountFromString.hash).to.not.equal(roundedHash);
      expect(accountFromString.data.id).to.equal('9007199254740993');

      // Connecting with the bigint form resolves to the very same account, not a new one
      const accountFromBigInt = await connectTo(BigInt(bigBusinessProfile.id), collective.id);
      expect(accountFromBigInt.id).to.equal(accountFromString.id);
      expect(accountFromBigInt.hash).to.equal(exactBigHash);
    });

    it('does not conflate adjacent integers above Number.MAX_SAFE_INTEGER', async () => {
      // Unique ids: any other collective connected to these profiles would trigger the mirror branch.
      const adjacentPersonalProfile = { id: '550056', type: 'PERSONAL', userId: '550055' };
      const adjacentBusinessProfile = {
        id: '9007199254740995',
        type: 'BUSINESS',
        companyRole: 'OWNER',
        userId: '550055',
      };
      getProfiles.resolves([adjacentPersonalProfile, adjacentBusinessProfile]);
      const collective = await fakeCollective({ admin: hostAdmin });

      const account = await connectTo('9007199254740995', collective.id);

      // The exact id drives the hash; the rounded neighbour must not match
      expect(account.hash).to.equal(
        hashObject({ profileId: '9007199254740995', service: 'transferwise', userId: '550055' }),
      );
      expect(account.hash).to.not.equal(
        hashObject({ profileId: '9007199254740994', service: 'transferwise', userId: '550055' }),
      );
      // 9007199254740994 is a valid JavaScript integer, but it is not the connected profile here
      await expect(connectTo(9007199254740994n, collective.id)).to.be.rejectedWith(
        'Could not find Wise profile with id 9007199254740994',
      );
    });

    it('finds an account stored with an exact hash instead of duplicating it', async () => {
      // Dedicated profile ids so no other collective can make this go through the mirror branch.
      const historicPersonalProfile = { id: 330034, type: 'PERSONAL', userId: 330033 };
      const historicBusinessProfile = { id: 330033, type: 'BUSINESS', companyRole: 'OWNER', userId: 330033 };
      getProfiles.resolves([historicPersonalProfile, historicBusinessProfile]);
      const historicExactHash = hashObject({ profileId: '330033', service: 'transferwise', userId: '330033' });

      const collective = await fakeCollective({ admin: hostAdmin });
      const existingAccount = await fakeConnectedAccount({
        CollectiveId: collective.id,
        service: 'transferwise',
        CreatedByUserId: hostAdmin.id,
        token: 'legacy-token',
        data: { id: historicBusinessProfile.id, type: 'BUSINESS' },
        hash: historicExactHash,
      });

      const account = await connectTo(BigInt(historicBusinessProfile.id), collective.id);

      expect(account.id).to.equal(existingAccount.id);
      expect(account.token).to.equal('new-access-token');
      const accounts = await models.ConnectedAccount.findAll({
        where: { service: 'transferwise', CollectiveId: collective.id },
      });
      expect(accounts).to.have.length(1);
    });

    it('matches a string profileId to an account hashed with a legacy numeric id', async () => {
      // Pre-refactor rows were hashed from JavaScript numbers. Connecting now passes the profileId
      // as a string (and Wise may return ids as strings); the lookup must still find that account
      // instead of creating a duplicate.
      const legacyPersonalProfile = { id: 990099, type: 'PERSONAL', userId: 990098 };
      const legacyBusinessProfile = { id: 990098, type: 'BUSINESS', companyRole: 'OWNER', userId: 990098 };
      getProfiles.resolves([legacyPersonalProfile, legacyBusinessProfile]);
      const legacyNumericHash = hashObject({ profileId: 990098, service: 'transferwise', userId: 990098 });
      const canonicalHash = hashObject({ profileId: '990098', service: 'transferwise', userId: '990098' });
      // Sanity check: the legacy numeric hash differs from the canonical one, so only a fallback
      // (or a normalized lookup) can bridge the two representations.
      expect(legacyNumericHash).to.not.equal(canonicalHash);

      const collective = await fakeCollective({ admin: hostAdmin });
      const existingAccount = await fakeConnectedAccount({
        CollectiveId: collective.id,
        service: 'transferwise',
        CreatedByUserId: hostAdmin.id,
        token: 'legacy-token',
        data: { id: 990098, type: 'BUSINESS' },
        hash: legacyNumericHash,
      });

      const account = await connectTo(String(legacyBusinessProfile.id), collective.id);

      expect(account.id).to.equal(existingAccount.id);
      expect(account.token).to.equal('new-access-token');
      // The matched legacy row is upgraded to the canonical hash
      await existingAccount.reload();
      expect(existingAccount.hash).to.equal(canonicalHash);
      const accounts = await models.ConnectedAccount.findAll({
        where: { service: 'transferwise', CollectiveId: collective.id },
      });
      expect(accounts).to.have.length(1);
    });

    it('does not fall back to a rounded legacy hash for ids above Number.MAX_SAFE_INTEGER', async () => {
      // A "legacy" hash built from the rounded value 9007199254740996 must NOT be used to match a
      // reconnect for 9007199254740997: doing so would conflate two adjacent accounts. Unique ids
      // keep this test from sharing the mirror branch with the other unsafe-id tests.
      const unsafePersonalProfile = { id: '217896', type: 'PERSONAL', userId: '217896' };
      const unsafeBusinessProfile = {
        id: '9007199254740997',
        type: 'BUSINESS',
        companyRole: 'OWNER',
        userId: '217896',
      };
      getProfiles.resolves([unsafePersonalProfile, unsafeBusinessProfile]);
      const roundedLegacyHash = hashObject({ profileId: 9007199254740996, service: 'transferwise', userId: 217896 });

      const collective = await fakeCollective({ admin: hostAdmin });
      // Seed the rounded row without a stored data.id, so it cannot be picked up by the (separate)
      // data.id conflict guard and the test isolates the hash-fallback behavior.
      await fakeConnectedAccount({
        CollectiveId: collective.id,
        service: 'transferwise',
        CreatedByUserId: hostAdmin.id,
        token: 'rounded-token',
        data: { type: 'BUSINESS' },
        hash: roundedLegacyHash,
      });

      const account = await connectTo(unsafeBusinessProfile.id, collective.id);

      // The rounded row must not be matched; a distinct canonical account is created instead
      expect(account.hash).to.equal(
        hashObject({ profileId: '9007199254740997', service: 'transferwise', userId: '217896' }),
      );
      expect(account.hash).to.not.equal(roundedLegacyHash);
      const accounts = await models.ConnectedAccount.findAll({
        where: { service: 'transferwise', CollectiveId: collective.id },
      });
      expect(accounts).to.have.length(2);
    });

    it('hashes a mirrored account from the exact id when connecting with a bigint', async () => {
      // Dedicated profile ids so the mirror source is unambiguous within this test.
      const mirrorPersonalProfile = { id: '440045', type: 'PERSONAL', userId: '440044' };
      const mirrorBusinessProfile = { id: '440044', type: 'BUSINESS', companyRole: 'OWNER', userId: '440044' };
      getProfiles.resolves([mirrorPersonalProfile, mirrorBusinessProfile]);

      const sourceCollective = await fakeCollective({ admin: hostAdmin });
      const targetCollective = await fakeCollective({ admin: hostAdmin });
      const sourceAccount = await fakeConnectedAccount({
        CollectiveId: sourceCollective.id,
        service: 'transferwise',
        CreatedByUserId: hostAdmin.id,
        token: 'source-token',
        data: { id: mirrorBusinessProfile.id, type: 'BUSINESS' },
      });

      const mirroredAccount = await connectTo(BigInt(mirrorBusinessProfile.id), targetCollective.id);

      expect(mirroredAccount.CollectiveId).to.equal(targetCollective.id);
      expect(mirroredAccount.token).to.be.null;
      expect(mirroredAccount.settings).to.deep.include({ isMirror: true });
      expect(mirroredAccount.data.MirrorConnectedAccountId).to.equal(sourceAccount.id);
      expect(mirroredAccount.hash).to.equal(
        hashObject({
          profileId: '440044',
          service: 'transferwise',
          userId: '440044',
          MirrorConnectedAccountId: sourceAccount.id,
        }),
      );

      // The originally connected account must receive the new tokens
      await sourceAccount.reload();
      expect(sourceAccount.token).to.equal('new-access-token');
    });

    it('upgrades the mirrored (original) account from a legacy numeric hash to the canonical one', async () => {
      // Pre-refactor source row: numeric data.id and a legacy numeric hash. Mirrored into another
      // collective: the source row must also be upgraded, otherwise later primary-path reconnects
      // keep relying on the transitional fallback.
      const legacySourcePersonalProfile = { id: 770078, type: 'PERSONAL', userId: 770077 };
      const legacySourceBusinessProfile = { id: 770077, type: 'BUSINESS', companyRole: 'OWNER', userId: 770077 };
      getProfiles.resolves([legacySourcePersonalProfile, legacySourceBusinessProfile]);
      const legacySourceHash = hashObject({ profileId: 770077, service: 'transferwise', userId: 770077 });
      const canonicalSourceHash = hashObject({ profileId: '770077', service: 'transferwise', userId: '770077' });
      expect(legacySourceHash).to.not.equal(canonicalSourceHash);

      const sourceCollective = await fakeCollective({ admin: hostAdmin });
      const targetCollective = await fakeCollective({ admin: hostAdmin });
      const sourceAccount = await fakeConnectedAccount({
        CollectiveId: sourceCollective.id,
        service: 'transferwise',
        CreatedByUserId: hostAdmin.id,
        token: 'source-token',
        data: { id: legacySourceBusinessProfile.id, type: 'BUSINESS' },
        hash: legacySourceHash,
      });

      await connectTo(String(legacySourceBusinessProfile.id), targetCollective.id);

      // The original account receives the new tokens AND its hash is upgraded to canonical
      await sourceAccount.reload();
      expect(sourceAccount.token).to.equal('new-access-token');
      expect(sourceAccount.hash).to.equal(canonicalSourceHash);
    });

    it('finds a mirror account hashed with a legacy numeric id and upgrades it', async () => {
      const legacyMirrorPersonalProfile = { id: 550056, type: 'PERSONAL', userId: 550055 };
      const legacyMirrorBusinessProfile = { id: 550055, type: 'BUSINESS', companyRole: 'OWNER', userId: 550055 };
      getProfiles.resolves([legacyMirrorPersonalProfile, legacyMirrorBusinessProfile]);

      const sourceCollective = await fakeCollective({ admin: hostAdmin });
      const targetCollective = await fakeCollective({ admin: hostAdmin });
      const sourceAccount = await fakeConnectedAccount({
        CollectiveId: sourceCollective.id,
        service: 'transferwise',
        CreatedByUserId: hostAdmin.id,
        token: 'source-token',
        data: { id: legacyMirrorBusinessProfile.id, type: 'BUSINESS' },
      });
      // Pre-refactor mirror row: hash built from numeric ids plus the mirror id
      const legacyMirrorHash = hashObject({
        profileId: 550055,
        service: 'transferwise',
        userId: 550055,
        MirrorConnectedAccountId: sourceAccount.id,
      });
      const existingMirror = await fakeConnectedAccount({
        CollectiveId: targetCollective.id,
        service: 'transferwise',
        CreatedByUserId: hostAdmin.id,
        token: null as unknown as string,
        data: { MirrorConnectedAccountId: sourceAccount.id },
        hash: legacyMirrorHash,
      });

      const account = await connectTo(String(legacyMirrorBusinessProfile.id), targetCollective.id);

      expect(account.id).to.equal(existingMirror.id);
      // The mirror row must be upgraded to the canonical hash, not duplicated
      await existingMirror.reload();
      expect(existingMirror.hash).to.equal(
        hashObject({
          profileId: '550055',
          service: 'transferwise',
          userId: '550055',
          MirrorConnectedAccountId: sourceAccount.id,
        }),
      );
    });
  });
});
