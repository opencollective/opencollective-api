import * as Sentry from '@sentry/node';
import { expect } from 'chai';
import config from 'config';
import nock from 'nock';
import type { CreationAttributes } from 'sequelize';
import { createSandbox, SinonSandbox, SinonSpy, SinonStub } from 'sinon';
import type Stripe from 'stripe';

import { activities } from '../../../server/constants';
import { CollectiveType } from '../../../server/constants/collectives';
import { SupportedCurrency } from '../../../server/constants/currencies';
import status from '../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../server/constants/paymentMethods';
import PlatformConstants from '../../../server/constants/platform';
import roles from '../../../server/constants/roles';
import { TransactionKind } from '../../../server/constants/transaction-kind';
import * as applyContributionAccountingCategoryRules from '../../../server/lib/accounting/categorization/contribution-rules';
import emailLib from '../../../server/lib/email';
import {
  calcFee,
  createRefundTransaction,
  executeOrder,
  getHostFeePercent,
  pauseOrder,
  pauseOrderInDb,
  resumeOrder,
  resumeOrderInDb,
  sendOrderPendingEmail,
} from '../../../server/lib/payments';
import * as SentryLib from '../../../server/lib/sentry';
import stripe from '../../../server/lib/stripe';
import { createTransactionsFromPaidExpense, getHostPlatformTipsAccount } from '../../../server/lib/transactions';
import type { ConnectedAccount, Order, PaymentMethod, Tier, Transaction, User } from '../../../server/models';
import models, { Collective } from '../../../server/models';
import type { TransactionData } from '../../../server/models/Transaction';
import { TransactionSettlementStatus } from '../../../server/models/TransactionSettlement';
import * as paypalAPI from '../../../server/paymentProviders/paypal/api';
import stripeMocks from '../../mocks/stripe';
import {
  fakeActiveHost,
  fakeCollective,
  fakeExpense,
  fakeHost,
  fakeManualPaymentProvider,
  FakeOrder,
  fakeOrder,
  fakePaymentMethod,
  fakeTransaction,
  fakeUser,
  randStr,
} from '../../test-helpers/fake-data';
import { waitForBackgroundQueries } from '../../test-helpers/wait-for-background-queries';
import * as utils from '../../utils';

/** `newPlatformTipsLedger` is an internal flag stored in `data`. */
const withNewPlatformTipsLedger = <T extends object>(data: T) => ({ ...data, newPlatformTipsLedger: true });

/** `paid` is a flag read dynamically from the payment method by the payment providers. */
const mockPaymentMethod = (paymentMethod: Partial<PaymentMethod> & { paid?: boolean }) =>
  paymentMethod as PaymentMethod;

const AMOUNT = 1099;
const AMOUNT2 = 199;
const CURRENCY = 'EUR';
const STRIPE_TOKEN = 'tok_123456781234567812345678';
const EMAIL = 'anotheruser@email.com';
const userData = utils.data('user3');
const PLAN_NAME = 'small';

const SNAPSHOT_COLUMNS = [
  'kind',
  'type',
  'isRefund',
  'isDebt',
  'FromCollectiveId',
  'CollectiveId',
  'HostCollectiveId',
  'amount',
  'currency',
  'platformFeeInHostCurrency',
  'paymentProcessorFeeInHostCurrency',
  'settlementStatus',
  'description',
];

/** Mocks Fixer: EUR->USD is served by a fixed rate, every other request fails so the currency lib uses its mock rates. */
const mockFixer = () => {
  nock('https://data.fixer.io', { encodedQueryParams: true })
    .get('/latest')
    .times(19)
    .query({
      access_key: config.fixer!.accessKey, // eslint-disable-line camelcase
      base: 'EUR',
      symbols: 'USD',
    })
    .reply(200, { base: 'EUR', date: '2017-10-05', rates: { USD: 1.1742 } });

  // Other Fixer requests must fail so the currency lib falls back to its mock rate. Since nock 15,
  // unmatched requests get a 501 response instead of an error, so we need to make them fail explicitly.
  nock('https://data.fixer.io').persist().get(/.*/).query(true).replyWithError('Unmocked Fixer request');
};

/** Stubs Stripe, Sentry metrics and the ledger config, and spies on emails. */
const stubPaymentServices = (sandbox: SinonSandbox) => {
  sandbox.stub(config, 'sentry').value({ dsn: 'https://sentry.io/123' });
  const metricsCountStub = sandbox.stub(Sentry.metrics, 'count');
  sandbox
    .stub(stripe.customers, 'create')
    .callsFake(() => Promise.resolve({ id: 'cus_BM7mGwp1Ea8RtL' } as Stripe.Response<Stripe.Customer>));
  sandbox
    .stub(stripe.customers, 'retrieve')
    .callsFake(() => Promise.resolve({ id: 'cus_BM7mGwp1Ea8RtL' } as Stripe.Response<Stripe.Customer>));
  sandbox.stub(stripe.tokens, 'retrieve').callsFake(async id => ({ id }) as Stripe.Response<Stripe.Token>);
  sandbox
    .stub(stripe.tokens, 'create')
    .callsFake(() => Promise.resolve({ id: 'tok_1AzPXGD8MNtzsDcgwaltZuvp' } as Stripe.Response<Stripe.Token>));

  const paymentMethodId = randStr('pm_');
  sandbox.stub(stripe.paymentMethods, 'create').resolves({
    id: paymentMethodId,
    type: 'card',
    card: { fingerprint: 'fingerprint' },
  } as Stripe.Response<Stripe.PaymentMethod>);
  sandbox.stub(stripe.paymentMethods, 'attach').resolves({
    id: paymentMethodId,
    type: 'card',
    card: { fingerprint: 'fingerprint' },
  } as Stripe.Response<Stripe.PaymentMethod>);
  sandbox.stub(stripe.paymentIntents, 'create').callsFake(() =>
    Promise.resolve({
      id: 'pi_1F82vtBYycQg1OMfS2Rctiau',
      status: 'requires_confirmation',
    } as Stripe.Response<Stripe.PaymentIntent>),
  );
  sandbox.stub(stripe.paymentIntents, 'confirm').callsFake(() =>
    Promise.resolve({
      charges: { data: [{ id: 'ch_1AzPXHD8MNtzsDcgXpUhv4pm' }] },
      status: 'succeeded',
    } as unknown as Stripe.Response<Stripe.PaymentIntent>),
  );
  sandbox
    .stub(stripe.balanceTransactions, 'retrieve')
    .callsFake(() => Promise.resolve(stripeMocks.balance as unknown as Stripe.Response<Stripe.BalanceTransaction>));
  sandbox.stub(config, 'ledger').value({ ...config.ledger, separatePaymentProcessorFees: true, separateTaxes: true });
  const emailSendSpy = sandbox.spy(emailLib, 'send');
  return { metricsCountStub, emailSendSpy };
};

describe('server/lib/payments', () => {
  let host: User,
    user: User,
    user2: User,
    collective: Collective,
    order: Order,
    collective2: Collective,
    sandbox: SinonSandbox,
    emailSendSpy: SinonSpy,
    metricsCountStub: SinonStub;

  before(mockFixer);

  after(() => {
    nock.cleanAll();
  });

  beforeEach(async () => {
    await waitForBackgroundQueries();
    await utils.resetTestDB();
    await utils.seedDefaultVendors();
  });

  beforeEach(() => {
    sandbox = createSandbox();
    ({ metricsCountStub, emailSendSpy } = stubPaymentServices(sandbox));
  });

  afterEach(() => sandbox.restore());

  beforeEach('create a user', () => models.User.createUserWithCollective(userData).then(u => (user = u)));
  beforeEach('create a user', () =>
    models.User.createUserWithCollective({
      email: EMAIL,
      name: 'anotheruser',
    }).then(u => (user2 = u)),
  );
  beforeEach('create a host', () =>
    models.User.createUserWithCollective({
      ...utils.data('host1'),
      currency: CURRENCY,
    }).then(u => (host = u)),
  );
  beforeEach('create a collective', () =>
    models.Collective.create({
      ...utils.data('collective1'),
    }).then(g => (collective = g)),
  );
  beforeEach('create a collective', () =>
    models.Collective.create(utils.data('collective2')).then(g => (collective2 = g)),
  );
  beforeEach('create an order', async () => {
    const tier = await models.Tier.create({
      ...utils.data('tier1'),
      CollectiveId: collective.id,
      slug: PLAN_NAME,
    });
    const o = await models.Order.create({
      CreatedByUserId: user.id,
      FromCollectiveId: user.CollectiveId,
      CollectiveId: collective.id,
      totalAmount: AMOUNT,
      currency: CURRENCY,
      TierId: tier.id,
    } as CreationAttributes<Order>);

    order = await o.setPaymentMethod({ token: STRIPE_TOKEN, type: PAYMENT_METHOD_TYPE.CREDITCARD });
  });
  beforeEach('add host to collective', () =>
    collective.addHost(host as unknown as Collective, user, { shouldAutomaticallyApprove: true }),
  );
  beforeEach('add host to collective2', () =>
    collective2.addHost(host as unknown as Collective, user, { shouldAutomaticallyApprove: true }),
  );

  beforeEach('create stripe account', async () => {
    await models.ConnectedAccount.create({
      service: 'stripe',
      token: 'abc',
      CollectiveId: host.id,
      username: 'stripeAccount',
    } as CreationAttributes<ConnectedAccount>);
  });

  /**
   * Post a payment.
   */
  describe('Checks payload', () => {
    describe('and fails to create a payment if', () => {
      it('interval is present and it is not month or year', () => {
        order.interval = 'something' as unknown as Order['interval'];
        return executeOrder(user, order).catch(err =>
          expect(err.message).to.equal('Interval should be null, month or year.'),
        );
      });

      it('payment amount is missing', () => {
        order.totalAmount = null as unknown as number;
        return executeOrder(user, order).catch(err => expect(err.message).to.equal('payment.amount missing'));
      });

      it('payment amount is less than 50', () => {
        order.totalAmount = 49;
        return executeOrder(user, order).catch(err =>
          expect(err.message).to.equal('payment.amount must be at least $0.50'),
        );
      });

      it('stripe token is missing', () => {
        order.PaymentMethodId = null;
        return executeOrder(user, order).catch(err =>
          expect(err.message).to.equal('PaymentMethodId missing in the order'),
        );
      });
    });

    describe('and when the order looks good', () => {
      describe('it fails', () => {
        it('if the host has no stripe account', () => {
          order.CollectiveId = user2.CollectiveId;
          return executeOrder(user, order).catch(err =>
            expect(err.message).to.equal(
              'The host for the anotheruser collective has no Stripe account set up (HostCollectiveId: null)',
            ),
          );
        });

        it('if stripe has live key and not in production', () =>
          models.ConnectedAccount.update(
            { service: 'stripe', token: 'sk_live_abc' },
            { where: { CollectiveId: host.CollectiveId } },
          )
            .then(() => executeOrder(user, order))
            .catch(err => expect(err.message).to.contain("You can't use a Stripe live key")));
      });

      describe('and payment succeeds', () => {
        describe('one-time', () => {
          describe('1st payment', () => {
            beforeEach('add transaction for collective 2', () =>
              models.Transaction.createDoubleEntry({
                CollectiveId: collective2.id,
                CreatedByUserId: user2.id,
                FromCollectiveId: user2.CollectiveId,
                netAmountInCollectiveCurrency: 10000,
                amount: 10000,
                type: 'CREDIT',
                PaymentMethodId: order.PaymentMethodId,
                HostCollectiveId: host.CollectiveId,
              }),
            );
            beforeEach('execute order', () => executeOrder(user, order));

            it('successfully creates a paymentMethod with the CreatedByUserId', () =>
              models.PaymentMethod.findAndCountAll({
                where: { CreatedByUserId: user.id },
              }).then(res => {
                expect(res.count).to.equal(1);
                expect(res.rows[0]).to.have.property('token', STRIPE_TOKEN);
                expect(res.rows[0]).to.have.property('service', 'stripe');
              }));

            it('successfully creates an order in the database', async () => {
              const res = await models.Order.findAndCountAll();
              expect(res.count).to.equal(1);
              const order = res.rows[0];
              expect(order).to.have.property('CreatedByUserId', user.id);
              expect(order).to.have.property('CollectiveId', collective.id);
              expect(order).to.have.property('currency', CURRENCY);
              expect(order).to.have.property('totalAmount', AMOUNT);
              expect(order).to.have.property('status', status.PAID);
            });

            it('records a thirdparty payment outcome metric for the successful charge', () => {
              expect(metricsCountStub).to.have.been.calledOnce;
              expect(metricsCountStub.firstCall.args).to.deep.equal([
                'thirdparty.stripe.payment.succeeded',
                1,
                { attributes: { flow: 'contribution', method: 'creditcard' } },
              ]);
            });

            it('successfully adds the user as a backer', () =>
              models.Member.findOne({
                where: {
                  MemberCollectiveId: user.CollectiveId,
                  CollectiveId: collective.id,
                  role: roles.BACKER,
                },
              }).then(member => {
                expect(member).to.exist;
              }));

            it('successfully sends out an email to donor1', async () => {
              await utils.waitForCondition(() => emailSendSpy.callCount > 0);
              expect(emailSendSpy.lastCall.args[0]).to.equal(activities.ORDER_PROCESSED);
              expect(emailSendSpy.lastCall.args[1]).to.equal(user.email);
            });
          });

          describe('2nd payment with same stripeToken', () => {
            beforeEach('create first payment', () => executeOrder(user, order));

            beforeEach('create 2nd payment', () => {
              order.totalAmount = AMOUNT2;
              order.processedAt = null;
              return executeOrder(user, order);
            });

            it('does not re-create a paymentMethod', done => {
              models.PaymentMethod.findAndCountAll({
                where: { CreatedByUserId: user.id },
              })
                .then(res => {
                  expect(res.count).to.equal(1);
                  done();
                })
                .catch(done);
            });
          });
        });

        describe('recurringly', () => {
          let order2: Order;

          beforeEach(() =>
            models.Order.create({
              CreatedByUserId: user2.id,
              FromCollectiveId: user2.CollectiveId,
              CollectiveId: collective2.id,
              totalAmount: AMOUNT2,
              currency: collective2.currency,
            } as CreationAttributes<Order>)
              .then(o => o.setPaymentMethod({ token: STRIPE_TOKEN }))
              .then(o => (order2 = o)),
          );

          beforeEach('execute order', () => {
            order2.interval = 'month';
            return executeOrder(user, order2);
          });

          it('successfully creates a paymentMethod', () =>
            models.PaymentMethod.findAndCountAll({
              where: { CreatedByUserId: user2.id },
            }).then(res => {
              expect(res.count).to.equal(1);
            }));

          it('successfully creates an order in the database', () =>
            models.Order.findAndCountAll({ order: [['id', 'ASC']] }).then(res => {
              expect(res.count).to.equal(2);
              expect(res.rows[1]).to.have.property('CreatedByUserId', user2.id);
              expect(res.rows[1]).to.have.property('CollectiveId', collective2.id);
              expect(res.rows[1]).to.have.property('currency', CURRENCY);
              expect(res.rows[1]).to.have.property('totalAmount', AMOUNT2);
              expect(res.rows[1]).to.have.property('SubscriptionId');
              expect(res.rows[1]).to.have.property('status', status.ACTIVE);
            }));

          it('creates a Subscription model', () =>
            models.Subscription.findAndCountAll({}).then(res => {
              const subscription = res.rows[0];

              expect(res.count).to.equal(1);
              expect(subscription).to.have.property('interval', 'month');
              expect(subscription).to.have.property('data');
              expect(subscription).to.have.property('isActive', true);
              expect(subscription).to.have.property('currency', CURRENCY);
            }));

          it('successfully sends out an email to donor', async () => {
            await utils.waitForCondition(() => emailSendSpy.callCount > 0);
            expect(emailSendSpy.lastCall.args[0]).to.equal(activities.ORDER_PROCESSED);
            expect(emailSendSpy.lastCall.args[1]).to.equal(user2.email);
          });
        });
      });
    });
  });

  describe('prepaid budgets', () => {
    it('does not create a prepaid payment method for orders on the prepaid-budget tier', async () => {
      // Given a host with a "Prepaid Budget" tier (the legacy way to get a prepaid payment method)
      const prepaidBudgetHost = await fakeActiveHost({ currency: CURRENCY });
      const prepaidBudgetCollective = await fakeCollective({
        slug: 'opensource',
        currency: CURRENCY,
        HostCollectiveId: prepaidBudgetHost.id,
      });
      const tier = await models.Tier.create({
        name: 'Prepaid Budget',
        slug: 'prepaid-budget',
        type: 'TIER',
        amount: AMOUNT,
        currency: CURRENCY,
        CollectiveId: prepaidBudgetCollective.id,
      } as CreationAttributes<Tier>);

      const prepaidPaymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.PREPAID,
        CollectiveId: user.CollectiveId,
        CreatedByUserId: user.id,
        currency: CURRENCY,
        initialBalance: AMOUNT * 10,
        data: { HostCollectiveId: prepaidBudgetHost.id },
      });

      // When an order on that tier is executed
      const prepaidBudgetOrder = await fakeOrder({
        CreatedByUserId: user.id,
        FromCollectiveId: user.CollectiveId,
        CollectiveId: prepaidBudgetCollective.id,
        TierId: tier.id,
        PaymentMethodId: prepaidPaymentMethod.id,
        totalAmount: AMOUNT,
        currency: CURRENCY,
        status: status.PENDING,
      });
      await executeOrder(user, prepaidBudgetOrder);

      // Then no new prepaid payment method is created
      const prepaidPaymentMethods = await models.PaymentMethod.findAll({
        where: { service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE, type: PAYMENT_METHOD_TYPE.PREPAID },
      });
      expect(prepaidPaymentMethods).to.have.length(1);
      expect(prepaidPaymentMethods[0].id).to.eq(prepaidPaymentMethod.id);
    });
  });

  describe('createRefundTransaction', () => {
    it('should allow collective to start a refund', async () => {
      // Given the following pair of transactions created
      const transaction = await models.Transaction.createFromContributionPayload({
        CreatedByUserId: user.id,
        FromCollectiveId: order.FromCollectiveId,
        CollectiveId: collective.id,
        PaymentMethodId: order.PaymentMethodId,
        type: 'CREDIT',
        OrderId: order.id,
        amount: 5000,
        currency: 'USD',
        hostCurrency: 'USD',
        amountInHostCurrency: 5000,
        hostCurrencyFxRate: 1,
        hostFeeInHostCurrency: 250,
        platformFeeInHostCurrency: 250,
        taxAmount: 100,
        paymentProcessorFeeInHostCurrency: 175,
        description: 'Monthly subscription to Webpack',
        data: { charge: { id: 'ch_1AzPXHD8MNtzsDcgXpUhv4pm' } as Stripe.Charge },
      });

      // When the refund transaction is created
      await createRefundTransaction(transaction, 0, { dataField: 'foo' } as TransactionData, user);

      // And when transactions for that order are retrieved
      const allTransactions = await models.Transaction.findAll({
        where: {
          OrderId: order.id,
        },
        order: [['id', 'ASC']],
      });

      // Snapshot ledger
      await utils.preloadAssociationsForTransactions(allTransactions, SNAPSHOT_COLUMNS);
      utils.snapshotTransactions(allTransactions, { columns: SNAPSHOT_COLUMNS });

      // Then there should be 12 transactions in total under that order id
      expect(allTransactions.length).to.equal(16);

      // TODO: check that HOST_FEES, PAYMENT_PROCESSOR_COVER are there
      const hostFeeTransactions = allTransactions.filter(t => t.kind === TransactionKind.HOST_FEE);
      expect(hostFeeTransactions).to.have.lengthOf(4);

      const taxTransactions = allTransactions.filter(t => t.kind === TransactionKind.TAX);
      expect(taxTransactions).to.have.lengthOf(4);

      // And Then two contribution transactions should be refund
      const refundTransactions = allTransactions.filter(
        t => t.kind === TransactionKind.CONTRIBUTION && t.isRefund === true,
      );
      expect(refundTransactions).to.have.lengthOf(2);

      // And then the values for the transaction from the collective
      // to the donor are correct
      const creditRefundTransaction = refundTransactions.find(t => t.type === 'CREDIT')!;
      expect(creditRefundTransaction.FromCollectiveId).to.equal(collective.id);
      expect(creditRefundTransaction.CollectiveId).to.equal(order.FromCollectiveId);
      expect(creditRefundTransaction.kind).to.equal(TransactionKind.CONTRIBUTION);
      expect(creditRefundTransaction.taxAmount).to.equal(0); // Taxes are moved to a separate transaction

      // And then the values for the transaction from the donor to the
      // collective also look correct
      const debitRefundTransaction = refundTransactions.find(t => t.type === 'DEBIT')!;
      expect(debitRefundTransaction.FromCollectiveId).to.equal(order.FromCollectiveId);
      expect(debitRefundTransaction.CollectiveId).to.equal(collective.id);
      expect(debitRefundTransaction.kind).to.equal(TransactionKind.CONTRIBUTION);
      expect(debitRefundTransaction.taxAmount).to.equal(0); // Taxes are moved to a separate transaction

      // Check taxes
      const refundTaxTransactions = allTransactions.filter(t => t.kind === TransactionKind.TAX && t.isRefund === true);
      expect(refundTaxTransactions).to.have.lengthOf(2);

      expect(refundTaxTransactions.find(t => t.type === 'DEBIT')!.amount).to.equal(-100);
      expect(refundTaxTransactions.find(t => t.type === 'CREDIT')!.amount).to.equal(100);
    });

    it('should refund platform fees on top when refunding original transaction', async () => {
      // Create Open Collective Inc
      await fakeHost({ id: PlatformConstants.PlatformCollectiveId, name: 'Open Collective' });
      const host = await fakeHost({ name: 'Host' });
      const collective = await fakeCollective({ HostCollectiveId: host.id, name: 'Collective' });
      const contributorUser = await fakeUser(undefined, { name: 'User' });
      const order = await fakeOrder({
        status: status.ACTIVE,
        CollectiveId: collective.id,
        FromCollectiveId: contributorUser.CollectiveId,
      });
      const transaction = await models.Transaction.createFromContributionPayload({
        CreatedByUserId: contributorUser.id,
        FromCollectiveId: order.FromCollectiveId,
        CollectiveId: order.CollectiveId,
        PaymentMethodId: order.PaymentMethodId,
        type: 'CREDIT',
        OrderId: order.id,
        amount: 5000,
        currency: 'USD',
        hostCurrency: 'USD',
        amountInHostCurrency: 5000,
        hostCurrencyFxRate: 1,
        hostFeeInHostCurrency: 250,
        paymentProcessorFeeInHostCurrency: 175,
        description: 'Monthly subscription to Webpack',
        data: { charge: { id: 'ch_refunded_charge' } as Stripe.Charge, platformTip: 500 },
      });

      // Should have 8 transactions:
      // - 2 for contributions
      // - 2 for host fees
      // - 2 for payment processor fees
      // - 2 for platform tip (contributor -> Open Collective)
      // - 2 for platform tip debt (host -> Open Collective)
      const originalTransactions = await order.getTransactions();
      expect(originalTransactions).to.have.lengthOf(10);

      // Should have created a settlement entry for tip
      const tipTransaction = originalTransactions.find(t => t.kind === TransactionKind.PLATFORM_TIP_DEBT)!;
      const tipSettlement = (await models.TransactionSettlement.getByTransaction(tipTransaction))!;
      expect(tipSettlement.status).to.eq('OWED');

      // Do refund
      await createRefundTransaction(transaction, 0, null, user);

      // Snapshot ledger
      const allTransactions = await order.getTransactions({ order: [['id', 'ASC']] });
      await utils.preloadAssociationsForTransactions(allTransactions, SNAPSHOT_COLUMNS);
      utils.snapshotTransactions(allTransactions, { columns: SNAPSHOT_COLUMNS });

      const refundedTransactions = await order.getTransactions({ where: { isRefund: true } });
      expect(refundedTransactions).to.have.lengthOf(10);
      expect(refundedTransactions.filter(t => t.kind === TransactionKind.CONTRIBUTION)).to.have.lengthOf(2);
      expect(refundedTransactions.filter(t => t.kind === TransactionKind.PLATFORM_TIP)).to.have.lengthOf(2);
      expect(refundedTransactions.filter(t => t.kind === TransactionKind.PLATFORM_TIP_DEBT)).to.have.lengthOf(2);
      expect(refundedTransactions.filter(t => t.kind === TransactionKind.HOST_FEE)).to.have.lengthOf(2);
      expect(refundedTransactions.filter(t => t.kind === TransactionKind.PAYMENT_PROCESSOR_COVER)).to.have.lengthOf(2);

      // TODO(LedgerRefactor): Check debt transactions and settlement status

      // Settlement should be marked as SETTLED since it's was not invoiced yet
      await tipSettlement.reload();
      expect(tipSettlement.status).to.eq('SETTLED');
    });

    it('succeeds refunding a platform tip debt whose settlement row is missing', async () => {
      // Create Open Collective Inc
      await fakeHost({ id: PlatformConstants.PlatformCollectiveId, name: 'Open Collective' });
      const host = await fakeHost({ name: 'Host' });
      const collective = await fakeCollective({ HostCollectiveId: host.id, name: 'Collective' });
      const contributorUser = await fakeUser(undefined, { name: 'User' });
      const order = await fakeOrder({
        status: status.ACTIVE,
        CollectiveId: collective.id,
        FromCollectiveId: contributorUser.CollectiveId,
      });
      const transaction = await models.Transaction.createFromContributionPayload({
        CreatedByUserId: contributorUser.id,
        FromCollectiveId: order.FromCollectiveId,
        CollectiveId: order.CollectiveId,
        PaymentMethodId: order.PaymentMethodId,
        type: 'CREDIT',
        OrderId: order.id,
        amount: 5000,
        currency: 'USD',
        hostCurrency: 'USD',
        amountInHostCurrency: 5000,
        hostCurrencyFxRate: 1,
        hostFeeInHostCurrency: 250,
        paymentProcessorFeeInHostCurrency: 175,
        description: 'Monthly subscription to Webpack',
        data: { charge: { id: 'ch_refunded_charge' } as Stripe.Charge, platformTip: 500 },
      });

      // Simulate inconsistent data: the debt exists but its settlement row is missing
      // (legacy data from debt backfills)
      const originalTransactions = await order.getTransactions();
      const tipDebtTransaction = originalTransactions.find(t => t.kind === TransactionKind.PLATFORM_TIP_DEBT)!;
      expect(tipDebtTransaction).to.exist;
      const tipSettlement = (await models.TransactionSettlement.getByTransaction(tipDebtTransaction))!;
      await tipSettlement.destroy();

      // Refund must not crash on the missing settlement
      await createRefundTransaction(transaction, 0, null, user);

      const refundedTransactions = await order.getTransactions({ where: { isRefund: true } });
      expect(refundedTransactions.filter(t => t.kind === TransactionKind.PLATFORM_TIP_DEBT)).to.have.lengthOf(2);

      // The debt was never invoiced (no settlement row), so the refund settlement must be
      // SETTLED: nothing should be deducted from the host's next invoice
      const refundDebtTransaction = refundedTransactions.find(t => t.kind === TransactionKind.PLATFORM_TIP_DEBT)!;
      const refundSettlement = (await models.TransactionSettlement.getByTransaction(refundDebtTransaction))!;
      expect(refundSettlement).to.exist;
      expect(refundSettlement.status).to.eq('SETTLED');
    });

    it('succeeds refunding a host fee share debt whose settlement row is missing', async () => {
      // Create Open Collective Inc
      await fakeHost({ id: PlatformConstants.PlatformCollectiveId, name: 'Open Collective' });
      const host = await fakeHost({ name: 'Host' });
      const collective = await fakeCollective({ HostCollectiveId: host.id, name: 'Collective' });
      const contributorUser = await fakeUser(undefined, { name: 'User' });
      const order = await fakeOrder({
        status: status.ACTIVE,
        CollectiveId: collective.id,
        FromCollectiveId: contributorUser.CollectiveId,
      });
      const transaction = await models.Transaction.createFromContributionPayload({
        CreatedByUserId: contributorUser.id,
        FromCollectiveId: order.FromCollectiveId,
        CollectiveId: order.CollectiveId,
        PaymentMethodId: order.PaymentMethodId,
        type: 'CREDIT',
        OrderId: order.id,
        amount: 5000,
        currency: 'USD',
        hostCurrency: 'USD',
        amountInHostCurrency: 5000,
        hostCurrencyFxRate: 1,
        hostFeeInHostCurrency: 250,
        paymentProcessorFeeInHostCurrency: 175,
        description: 'Monthly subscription to Webpack',
        data: { charge: { id: 'ch_refunded_charge' } as Stripe.Charge, hostFeeSharePercent: 20 },
      });

      // Simulate inconsistent data: the debt exists but its settlement row is missing
      const originalTransactions = await order.getTransactions();
      const hostFeeShareDebtTransaction = originalTransactions.find(
        t => t.kind === TransactionKind.HOST_FEE_SHARE_DEBT,
      )!;
      expect(hostFeeShareDebtTransaction).to.exist;
      const hostFeeShareSettlement =
        (await models.TransactionSettlement.getByTransaction(hostFeeShareDebtTransaction))!;
      await hostFeeShareSettlement.destroy();

      // Refund must not crash on the missing settlement
      await createRefundTransaction(transaction, 0, null, user);

      const refundedTransactions = await order.getTransactions({ where: { isRefund: true } });
      expect(refundedTransactions.filter(t => t.kind === TransactionKind.HOST_FEE_SHARE_DEBT)).to.have.lengthOf(2);

      // The debt was never invoiced (no settlement row), so the refund settlement must be
      // SETTLED: nothing should be deducted from the host's next invoice
      const refundDebtTransaction = refundedTransactions.find(t => t.kind === TransactionKind.HOST_FEE_SHARE_DEBT)!;
      const refundSettlement = (await models.TransactionSettlement.getByTransaction(refundDebtTransaction))!;
      expect(refundSettlement).to.exist;
      expect(refundSettlement.status).to.eq('SETTLED');
    });

    it('marks the PLATFORM_TIP settlement as SETTLED when refunding a tip under the new platform-tips ledger', async () => {
      // Create Open Collective Inc
      await fakeHost({ id: PlatformConstants.PlatformCollectiveId, name: 'Open Collective' });
      const host = await fakeHost({ name: 'Host' });
      await host.update({ data: withNewPlatformTipsLedger(host.data) });
      const collective = await fakeCollective({ HostCollectiveId: host.id, name: 'Collective' });
      const contributorUser = await fakeUser(undefined, { name: 'User' });
      const order = await fakeOrder({
        status: status.ACTIVE,
        CollectiveId: collective.id,
        FromCollectiveId: contributorUser.CollectiveId,
      });
      const transaction = await models.Transaction.createFromContributionPayload({
        CreatedByUserId: contributorUser.id,
        FromCollectiveId: order.FromCollectiveId,
        CollectiveId: order.CollectiveId,
        PaymentMethodId: order.PaymentMethodId,
        type: 'CREDIT',
        OrderId: order.id,
        amount: 5000,
        currency: 'USD',
        hostCurrency: 'USD',
        amountInHostCurrency: 5000,
        hostCurrencyFxRate: 1,
        hostFeeInHostCurrency: 250,
        paymentProcessorFeeInHostCurrency: 175,
        description: 'Monthly subscription to Webpack',
        // No isPlatformRevenueDirectlyCollected flag: behaves like PayPal
        data: { charge: { id: 'ch_refunded_charge' } as Stripe.Charge, platformTip: 500 },
      });

      // New ledger: no per-tip debt, the OWED settlement lives on the PLATFORM_TIP credit
      const originalTransactions = await order.getTransactions();
      expect(originalTransactions.filter(t => t.kind === TransactionKind.PLATFORM_TIP_DEBT)).to.have.lengthOf(0);
      const tipSettlement = (await models.TransactionSettlement.findOne({
        where: { TransactionGroup: transaction.TransactionGroup, kind: TransactionKind.PLATFORM_TIP },
      }))!;
      expect(tipSettlement.status).to.eq('OWED');

      // Do refund
      await createRefundTransaction(transaction, 0, null, user);

      const refundedTransactions = await order.getTransactions({ where: { isRefund: true } });
      expect(refundedTransactions.filter(t => t.kind === TransactionKind.PLATFORM_TIP)).to.have.lengthOf(2);
      expect(refundedTransactions.filter(t => t.kind === TransactionKind.PLATFORM_TIP_DEBT)).to.have.lengthOf(0);

      // Settlement must be SETTLED so the settlement cron never invoices the host for the refunded tip
      await tipSettlement.reload();
      expect(tipSettlement.status).to.eq('SETTLED');
    });

    it('carries an OWED settlement on the refund pair when an already-invoiced tip is refunded under the new platform-tips ledger', async () => {
      // Create Open Collective Inc
      await fakeHost({ id: PlatformConstants.PlatformCollectiveId, name: 'Open Collective' });
      const host = await fakeHost({ name: 'Host' });
      await host.update({ data: withNewPlatformTipsLedger(host.data) });
      const collective = await fakeCollective({ HostCollectiveId: host.id, name: 'Collective' });
      const contributorUser = await fakeUser(undefined, { name: 'User' });
      const order = await fakeOrder({
        status: status.ACTIVE,
        CollectiveId: collective.id,
        FromCollectiveId: contributorUser.CollectiveId,
      });
      const transaction = await models.Transaction.createFromContributionPayload({
        CreatedByUserId: contributorUser.id,
        FromCollectiveId: order.FromCollectiveId,
        CollectiveId: order.CollectiveId,
        PaymentMethodId: order.PaymentMethodId,
        type: 'CREDIT',
        OrderId: order.id,
        amount: 5000,
        currency: 'USD',
        hostCurrency: 'USD',
        amountInHostCurrency: 5000,
        hostCurrencyFxRate: 1,
        hostFeeInHostCurrency: 250,
        paymentProcessorFeeInHostCurrency: 175,
        description: 'Monthly subscription to Webpack',
        // No isPlatformRevenueDirectlyCollected flag: behaves like PayPal
        data: { charge: { id: 'ch_invoiced_then_refunded' } as Stripe.Charge, platformTip: 500 },
      });

      // Simulate last month's settlement run: the tip was invoiced to the host
      const tipSettlement = (await models.TransactionSettlement.findOne({
        where: { TransactionGroup: transaction.TransactionGroup, kind: TransactionKind.PLATFORM_TIP },
      }))!;
      await tipSettlement.update({ status: TransactionSettlementStatus.INVOICED });

      // Do refund
      await createRefundTransaction(transaction, 0, null, user);

      // The original settlement is left as-is (its expense lifecycle is unchanged)
      await tipSettlement.reload();
      expect(tipSettlement.status).to.eq('INVOICED');

      // The refund pair carries a fresh OWED settlement so the negative refund DEBIT on the
      // platform-tips account is deducted from the host's next Platform Tips invoice
      const refundedTipTransactions = await order.getTransactions({
        where: { isRefund: true, kind: TransactionKind.PLATFORM_TIP },
      });
      expect(refundedTipTransactions).to.have.lengthOf(2);
      const refundSettlement = (await models.TransactionSettlement.findOne({
        where: { TransactionGroup: refundedTipTransactions[0].TransactionGroup, kind: TransactionKind.PLATFORM_TIP },
      }))!;
      expect(refundSettlement).to.exist;
      expect(refundSettlement.status).to.eq('OWED');
    });

    it('reverses the APPLICATION_FEE pair when refunding a Stripe direct-collected tip under the new platform-tips ledger', async () => {
      // Create Open Collective Inc
      await fakeHost({ id: PlatformConstants.PlatformCollectiveId, name: 'Open Collective' });
      const host = await fakeHost({ name: 'Host' });
      await host.update({ data: withNewPlatformTipsLedger(host.data) });
      const collective = await fakeCollective({ HostCollectiveId: host.id, name: 'Collective' });
      const contributorUser = await fakeUser(undefined, { name: 'User' });
      const order = await fakeOrder({
        status: status.ACTIVE,
        CollectiveId: collective.id,
        FromCollectiveId: contributorUser.CollectiveId,
      });
      const transaction = await models.Transaction.createFromContributionPayload({
        CreatedByUserId: contributorUser.id,
        FromCollectiveId: order.FromCollectiveId,
        CollectiveId: order.CollectiveId,
        PaymentMethodId: order.PaymentMethodId,
        type: 'CREDIT',
        OrderId: order.id,
        amount: 5000,
        currency: 'USD',
        hostCurrency: 'USD',
        amountInHostCurrency: 5000,
        hostCurrencyFxRate: 1,
        hostFeeInHostCurrency: 250,
        paymentProcessorFeeInHostCurrency: 175,
        description: 'Monthly subscription to Webpack',
        data: {
          charge: { id: 'ch_refunded_charge' } as Stripe.Charge,
          platformTip: 500,
          isPlatformRevenueDirectlyCollected: true,
        },
      });

      // Stripe direct-collected: tip is auto-settled through an APPLICATION_FEE pair, no debt
      const originalTransactions = await order.getTransactions();
      expect(originalTransactions.filter(t => t.kind === TransactionKind.APPLICATION_FEE)).to.have.lengthOf(2);
      expect(originalTransactions.filter(t => t.kind === TransactionKind.PLATFORM_TIP_DEBT)).to.have.lengthOf(0);

      // Do refund
      await createRefundTransaction(transaction, 0, null, user);

      // Stripe claws the application fee back on refund, so the pair must be reversed
      const refundedTransactions = await order.getTransactions({ where: { isRefund: true } });
      expect(refundedTransactions.filter(t => t.kind === TransactionKind.PLATFORM_TIP)).to.have.lengthOf(2);
      expect(refundedTransactions.filter(t => t.kind === TransactionKind.APPLICATION_FEE)).to.have.lengthOf(2);

      // Original APPLICATION_FEE rows are linked to their refunds
      const allAppFeeRows = (await order.getTransactions()).filter(t => t.kind === TransactionKind.APPLICATION_FEE);
      expect(allAppFeeRows).to.have.lengthOf(4);
      for (const appFeeRow of allAppFeeRows) {
        expect(appFeeRow.RefundTransactionId, `RefundTransactionId on APPLICATION_FEE #${appFeeRow.id}`).to.not.be.null;
      }

      // The host's platform-tips slice nets to zero after the refund
      const platformTipsAccount = (await getHostPlatformTipsAccount(host))!;
      const vendorRows = (await order.getTransactions()).filter(t => t.CollectiveId === platformTipsAccount.id);
      expect(vendorRows.reduce((sum, t) => sum + t.amountInHostCurrency, 0)).to.equal(0);
    });

    it('keeps the refunded APPLICATION_FEE on the host-scoped vendor slice (HostCollectiveId not nulled)', async () => {
      // Regression: the APPLICATION_FEE pair is host-scoped via HostCollectiveId on the platform-tips
      // account rows. The reversing credit must carry the same HostCollectiveId = host, otherwise the
      // host's slice of the platform-tips ledger (CollectiveId = platform-tips AND HostCollectiveId =
      // host) stays permanently short by the fee, even though the account-level total still nets to zero.
      await fakeHost({ id: PlatformConstants.PlatformCollectiveId, name: 'Open Collective' });
      const host = await fakeHost({ name: 'Host' });
      await host.update({ data: withNewPlatformTipsLedger(host.data) });
      const collective = await fakeCollective({ HostCollectiveId: host.id, name: 'Collective' });
      const contributorUser = await fakeUser(undefined, { name: 'User' });
      const order = await fakeOrder({
        status: status.ACTIVE,
        CollectiveId: collective.id,
        FromCollectiveId: contributorUser.CollectiveId,
      });
      const transaction = await models.Transaction.createFromContributionPayload({
        CreatedByUserId: contributorUser.id,
        FromCollectiveId: order.FromCollectiveId,
        CollectiveId: order.CollectiveId,
        PaymentMethodId: order.PaymentMethodId,
        type: 'CREDIT',
        OrderId: order.id,
        amount: 5000,
        currency: 'USD',
        hostCurrency: 'USD',
        amountInHostCurrency: 5000,
        hostCurrencyFxRate: 1,
        hostFeeInHostCurrency: 250,
        paymentProcessorFeeInHostCurrency: 175,
        description: 'Monthly subscription to Webpack',
        data: {
          charge: { id: 'ch_refunded_charge' } as Stripe.Charge,
          platformTip: 500,
          isPlatformRevenueDirectlyCollected: true,
        },
      });

      await createRefundTransaction(transaction, 0, null, user);

      const platformTipsAccount = (await getHostPlatformTipsAccount(host))!;

      // The reversing APPLICATION_FEE credit lands back on the platform-tips account and must stay
      // scoped to the host.
      const appFeeRefundCredit = (await order.getTransactions()).find(
        t =>
          t.kind === TransactionKind.APPLICATION_FEE &&
          t.type === 'CREDIT' &&
          t.isRefund &&
          t.CollectiveId === platformTipsAccount.id,
      )!;
      expect(appFeeRefundCredit, 'APPLICATION_FEE refund credit on the vendor').to.exist;
      expect(appFeeRefundCredit.HostCollectiveId).to.equal(host.id);

      // The host's slice of the vendor ledger (scoped by HostCollectiveId) nets to zero.
      const hostVendorRows = (await order.getTransactions()).filter(
        t => t.CollectiveId === platformTipsAccount.id && t.HostCollectiveId === host.id,
      );
      expect(hostVendorRows.reduce((sum, t) => sum + t.amountInHostCurrency, 0)).to.equal(0);
    });

    it('should not create payment processor fee cover for contribution to the host itself', async () => {
      // Create Open Collective Inc
      await fakeHost({ id: PlatformConstants.PlatformCollectiveId, name: 'Open Collective' });
      const host = await fakeHost({ name: 'Host' });
      const contributorUser = await fakeUser(undefined, { name: 'User' });
      const order = await fakeOrder({
        status: status.ACTIVE,
        CollectiveId: host.id,
        FromCollectiveId: contributorUser.CollectiveId,
      });
      const transaction = await models.Transaction.createFromContributionPayload({
        CreatedByUserId: contributorUser.id,
        FromCollectiveId: order.FromCollectiveId,
        CollectiveId: order.CollectiveId,
        PaymentMethodId: order.PaymentMethodId,
        type: 'CREDIT',
        OrderId: order.id,
        amount: 5000,
        currency: 'USD',
        hostCurrency: 'USD',
        amountInHostCurrency: 5000,
        hostCurrencyFxRate: 1,
        paymentProcessorFeeInHostCurrency: 175,
        description: 'Contribution to Open Collective',
        data: { charge: { id: 'ch_refunded_charge' } as Stripe.Charge },
      });

      // Should have 4 transactions:
      // - 2 for contributions
      // - 2 for payment processor fees
      const originalTransactions = await order.getTransactions();
      expect(originalTransactions).to.have.lengthOf(4);
      expect(originalTransactions.filter(t => t.kind === TransactionKind.CONTRIBUTION)).to.have.lengthOf(2);
      expect(originalTransactions.filter(t => t.kind === TransactionKind.PAYMENT_PROCESSOR_FEE)).to.have.lengthOf(2);

      // Do refund
      await createRefundTransaction(transaction, 0, null, user);

      // Snapshot ledger
      const allTransactions = await order.getTransactions({ order: [['id', 'ASC']] });
      await utils.preloadAssociationsForTransactions(allTransactions, SNAPSHOT_COLUMNS);
      utils.snapshotTransactions(allTransactions, { columns: SNAPSHOT_COLUMNS });

      const refundedTransactions = await order.getTransactions({ where: { isRefund: true } });
      expect(refundedTransactions).to.have.lengthOf(2);
      expect(refundedTransactions.filter(t => t.kind === TransactionKind.CONTRIBUTION)).to.have.lengthOf(2);
      expect(refundedTransactions.filter(t => t.kind === TransactionKind.PAYMENT_PROCESSOR_COVER)).to.have.lengthOf(0);
    });

    it('should be able to refund only the host fee', async () => {
      // Create Open Collective Inc
      await fakeHost({ id: PlatformConstants.PlatformCollectiveId, name: 'Open Collective' });
      const host = await fakeHost({ name: 'Host' });
      const contributorUser = await fakeUser(undefined, { name: 'User' });
      const collective = await fakeCollective({ name: 'Collective', HostCollectiveId: host.id });
      const order = await fakeOrder({
        status: status.PAID,
        CollectiveId: collective.id,
        FromCollectiveId: contributorUser.CollectiveId,
      });
      await models.Transaction.createFromContributionPayload({
        CreatedByUserId: contributorUser.id,
        FromCollectiveId: order.FromCollectiveId,
        CollectiveId: order.CollectiveId,
        PaymentMethodId: order.PaymentMethodId,
        type: 'CREDIT',
        OrderId: order.id,
        amount: 5000,
        currency: 'USD',
        hostCurrency: 'USD',
        amountInHostCurrency: 5000,
        hostFeeInHostCurrency: 500,
        description: 'Contribution to Collective',
      });

      // Should have 4 transactions:
      // - 2 for contributions
      // - 2 for payment processor fees
      const originalTransactions = await order.getTransactions();
      expect(originalTransactions).to.have.lengthOf(4);
      expect(originalTransactions.filter(t => t.kind === TransactionKind.CONTRIBUTION)).to.have.lengthOf(2);
      expect(originalTransactions.filter(t => t.kind === TransactionKind.HOST_FEE)).to.have.lengthOf(2);

      // Do refund
      const hostFeeTransaction = originalTransactions.find(
        t => t.kind === TransactionKind.HOST_FEE && t.type === 'CREDIT',
      )!;
      await createRefundTransaction(hostFeeTransaction, 0, null, user);

      const refundedTransactions = await order.getTransactions({ where: { isRefund: true } });
      expect(refundedTransactions).to.have.lengthOf(2);
      expect(refundedTransactions.filter(t => t.kind === TransactionKind.CONTRIBUTION)).to.have.lengthOf(0);
      expect(refundedTransactions.filter(t => t.kind === TransactionKind.HOST_FEE)).to.have.lengthOf(2);

      // Snapshot ledger
      const allTransactions = await order.getTransactions({ order: [['id', 'ASC']] });
      await utils.preloadAssociationsForTransactions(allTransactions, SNAPSHOT_COLUMNS);
      utils.snapshotTransactions(allTransactions, { columns: SNAPSHOT_COLUMNS });
    });

    it('should be able to refund only the platform tip', async () => {
      // Create Open Collective Inc
      await fakeHost({ id: PlatformConstants.PlatformCollectiveId, name: 'Open Collective' });
      const host = await fakeHost({ name: 'Host' });
      const contributorUser = await fakeUser(undefined, { name: 'User' });
      const collective = await fakeCollective({ name: 'Collective', HostCollectiveId: host.id });
      const order = await fakeOrder({
        status: status.PAID,
        CollectiveId: collective.id,
        FromCollectiveId: contributorUser.CollectiveId,
      });
      await models.Transaction.createFromContributionPayload({
        CreatedByUserId: contributorUser.id,
        FromCollectiveId: order.FromCollectiveId,
        CollectiveId: order.CollectiveId,
        PaymentMethodId: order.PaymentMethodId,
        type: 'CREDIT',
        OrderId: order.id,
        amount: 5500,
        currency: 'USD',
        hostCurrency: 'USD',
        amountInHostCurrency: 5500,
        description: 'Contribution to Collective',
        data: { platformTip: 500, isPlatformRevenueDirectlyCollected: true },
      });

      // Should have 4 transactions:
      // - 2 for contributions
      // - 2 for payment processor fees
      const originalTransactions = await order.getTransactions();
      expect(originalTransactions).to.have.lengthOf(4);
      expect(originalTransactions.filter(t => t.kind === TransactionKind.CONTRIBUTION)).to.have.lengthOf(2);
      expect(originalTransactions.filter(t => t.kind === TransactionKind.PLATFORM_TIP)).to.have.lengthOf(2);

      // Do refund
      const platformTipTransaction = originalTransactions.find(
        t => t.kind === TransactionKind.PLATFORM_TIP && t.type === 'CREDIT',
      )!;
      await createRefundTransaction(platformTipTransaction, 0, null, user);

      const refundedTransactions = await order.getTransactions({ where: { isRefund: true } });
      expect(refundedTransactions).to.have.lengthOf(2);
      expect(refundedTransactions.filter(t => t.kind === TransactionKind.CONTRIBUTION)).to.have.lengthOf(0);
      expect(refundedTransactions.filter(t => t.kind === TransactionKind.PLATFORM_TIP)).to.have.lengthOf(2);

      // Snapshot ledger
      const allTransactions = await order.getTransactions({ order: [['id', 'ASC']] });
      await utils.preloadAssociationsForTransactions(allTransactions, SNAPSHOT_COLUMNS);
      utils.snapshotTransactions(allTransactions, { columns: SNAPSHOT_COLUMNS });
    });

    it('credits the separate processor fee back to the collective when refunding a self-paid expense', async () => {
      const host = await fakeHost({ currency: 'USD' });
      const collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
      const expense = await fakeExpense({
        amount: 10000,
        currency: 'USD',
        status: 'PAID',
        CollectiveId: collective.id,
        FromCollectiveId: collective.id,
        UserId: user.id,
      });
      await createTransactionsFromPaidExpense(
        host,
        expense,
        { hostFeeInHostCurrency: 0, platformFeeInHostCurrency: 0, paymentProcessorFeeInHostCurrency: 500 },
        1,
      );

      // Same lookup as `markExpenseAsUnpaid`: for a self-expense, this is the DEBIT
      const transaction = await models.Transaction.findOne({
        where: { ExpenseId: expense.id, RefundTransactionId: null, kind: 'EXPENSE', isRefund: false },
      });
      expect(transaction.type).to.eq('DEBIT');
      await createRefundTransaction(transaction, 500, null, user);

      const allTransactions = await models.Transaction.findAll({ where: { ExpenseId: expense.id } });
      const feeRefund = allTransactions.find(
        t => t.kind === TransactionKind.PAYMENT_PROCESSOR_FEE && t.isRefund && t.CollectiveId === collective.id,
      )!;
      expect(feeRefund).to.exist;
      expect(feeRefund.type).to.eq('CREDIT');
      expect(feeRefund.amount).to.eq(500);

      const collectiveNet = allTransactions
        .filter(t => t.CollectiveId === collective.id)
        .reduce((total, t) => total + t.netAmountInCollectiveCurrency, 0);
      expect(collectiveNet).to.eq(0);
    });

    it('should remove the settlement if the tip was already invoiced', async () => {
      // TODO(LedgerRefactor)
    });

    it('should revert the settlement if the tip was already paid', async () => {
      // TODO(LedgerRefactor)
    });

    it('keeps the description of the refund within the length of the column', async () => {
      const transaction = await fakeTransaction(
        {
          CollectiveId: collective.id,
          FromCollectiveId: order.FromCollectiveId,
          OrderId: order.id,
          kind: TransactionKind.CONTRIBUTION,
          description: '👨‍👩‍👧‍👦'.repeat(36), // 7 characters each for PostgreSQL
        },
        { createDoubleEntry: true },
      );

      const { RefundTransactionId } = await createRefundTransaction(transaction, 0, null, user);

      const refund = (await models.Transaction.findByPk(RefundTransactionId))!;
      expect(refund.description).to.match(/^Refund of ".+\.\.\."$/);
      expect(Array.from(refund.description)).to.have.lengthOf(255);
    });

    describe('processor fee report', () => {
      const createFeelessContribution = () =>
        models.Transaction.createFromContributionPayload({
          CreatedByUserId: user.id,
          FromCollectiveId: order.FromCollectiveId,
          CollectiveId: collective.id,
          type: 'CREDIT',
          OrderId: order.id,
          amount: 5000,
          currency: 'USD',
          hostCurrency: 'USD',
          amountInHostCurrency: 5000,
          hostCurrencyFxRate: 1,
          paymentProcessorFeeInHostCurrency: 0,
          description: 'Contribution without processor fee',
        });

      const stubSentryCaptureMessage = () => {
        const scope = new SentryLib.Sentry.Scope();
        sandbox
          .stub(SentryLib.Sentry, 'withScope')
          .callsFake(callback => (callback as unknown as (scope: unknown) => unknown)(scope));
        return sandbox.stub(scope, 'captureMessage');
      };

      it('does not report a missing processor fee when the processor refunded no fee', async () => {
        const transaction = await createFeelessContribution();
        const captureMessageStub = stubSentryCaptureMessage();

        await createRefundTransaction(transaction, 0, null, user);

        expect(captureMessageStub).to.not.have.been.calledWith(
          'No processor fee found for refund with refundedPaymentProcessorFee set',
        );
        const refunds = await models.Transaction.count({
          where: { OrderId: order.id, kind: TransactionKind.CONTRIBUTION, isRefund: true },
        });
        expect(refunds).to.equal(2);
      });

      it('reports a missing processor fee when the processor refunded a fee', async () => {
        const transaction = await createFeelessContribution();
        const captureMessageStub = stubSentryCaptureMessage();

        await createRefundTransaction(transaction, 100, null, user);

        expect(captureMessageStub).to.have.been.calledWith(
          'No processor fee found for refund with refundedPaymentProcessorFee set',
        );
      });
    });

    describe('refunding the same transaction twice', () => {
      const createContribution = () =>
        models.Transaction.createFromContributionPayload({
          CreatedByUserId: user.id,
          FromCollectiveId: order.FromCollectiveId,
          CollectiveId: collective.id,
          type: 'CREDIT',
          OrderId: order.id,
          amount: 5000,
          currency: 'USD',
          hostCurrency: 'USD',
          amountInHostCurrency: 5000,
          hostCurrencyFxRate: 1,
          hostFeeInHostCurrency: 250,
          paymentProcessorFeeInHostCurrency: 175,
          description: 'Contribution',
        });

      const countContributionRefunds = () =>
        models.Transaction.count({
          where: { OrderId: order.id, kind: TransactionKind.CONTRIBUTION, isRefund: true, type: 'CREDIT' },
        });

      it('rejects a refund of an instance loaded before the transaction was refunded', async () => {
        const transaction = await createContribution();
        const staleTransaction = (await models.Transaction.findByPk(transaction.id))!;
        await createRefundTransaction(transaction, 0, null, user);

        await expect(createRefundTransaction(staleTransaction, 0, null, user)).to.be.rejectedWith(
          'This transaction has already been refunded',
        );
        expect(await countContributionRefunds()).to.equal(1);
      });

      it('only refunds once when two refunds run concurrently', async () => {
        const transaction = await createContribution();
        const instances = await Promise.all([
          models.Transaction.findByPk(transaction.id),
          models.Transaction.findByPk(transaction.id),
        ]);

        const results = await Promise.allSettled(instances.map(t => createRefundTransaction(t!, 0, null, user)));

        expect(results.map(r => r.status).sort()).to.deep.equal(['fulfilled', 'rejected']);
        const rejected = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
        expect(rejected.reason.message).to.equal('This transaction has already been refunded');
        expect(await countContributionRefunds()).to.equal(1);
      });
    });

    describe('partial refunds', () => {
      it('can be done with a valid amount', async () => {
        // Given the following pair of transactions created
        const transaction = await models.Transaction.createFromContributionPayload({
          CreatedByUserId: user.id,
          FromCollectiveId: order.FromCollectiveId,
          CollectiveId: collective.id,
          PaymentMethodId: order.PaymentMethodId,
          type: 'CREDIT',
          OrderId: order.id,
          amount: 5000,
          currency: 'USD',
          hostCurrency: 'USD',
          amountInHostCurrency: 5000,
          hostCurrencyFxRate: 1,
          hostFeeInHostCurrency: 250,
          platformFeeInHostCurrency: 250,
          taxAmount: 100,
          paymentProcessorFeeInHostCurrency: 175,
          description: 'Monthly subscription to Webpack',
          data: { charge: { id: 'ch_1AzPXHD8MNtzsDcgXpUhv4pm' } as Stripe.Charge },
        });

        // When the refund transaction is created
        await createRefundTransaction(transaction, 100, { dataField: 'foo' } as TransactionData, user);

        // And when transactions for that order are retrieved
        const allTransactions = await models.Transaction.findAll({
          where: { OrderId: order.id },
          order: [['id', 'ASC']],
        });

        // Snapshot ledger
        await utils.preloadAssociationsForTransactions(allTransactions, SNAPSHOT_COLUMNS);
        utils.snapshotTransactions(allTransactions, { columns: SNAPSHOT_COLUMNS });

        // Then there should be 12 transactions in total under that order id
        expect(allTransactions.length).to.equal(18);

        // And Then two contribution transactions should be refund
        const paymentProcessorFeeRefundTransactions = allTransactions.filter(
          t => t.kind === TransactionKind.PAYMENT_PROCESSOR_FEE && t.isRefund === true,
        );
        expect(paymentProcessorFeeRefundTransactions).to.have.lengthOf(2);
        expect(paymentProcessorFeeRefundTransactions[0].amount).to.equal(-100);
        expect(paymentProcessorFeeRefundTransactions[1].amount).to.equal(100);

        // And the host should cover for the difference
        const paymentProcessorCoverTransactions = allTransactions.filter(
          t => t.kind === TransactionKind.PAYMENT_PROCESSOR_COVER && t.isRefund === true,
        );
        expect(paymentProcessorCoverTransactions).to.have.lengthOf(2);
        expect(paymentProcessorCoverTransactions[0].type).to.equal('DEBIT');
        expect(paymentProcessorCoverTransactions[0].amount).to.equal(-75);
        expect(paymentProcessorCoverTransactions[0].CollectiveId).to.equal(host.id);
        expect(paymentProcessorCoverTransactions[1].type).to.equal('CREDIT');
        expect(paymentProcessorCoverTransactions[1].amount).to.equal(75);
        expect(paymentProcessorCoverTransactions[1].CollectiveId).to.equal(collective.id);
      });

      it('works with multi-currency', async () => {
        // Given the following pair of transactions created
        const transaction = await models.Transaction.createFromContributionPayload({
          CreatedByUserId: user.id,
          FromCollectiveId: order.FromCollectiveId,
          CollectiveId: collective.id,
          PaymentMethodId: order.PaymentMethodId,
          type: 'CREDIT',
          OrderId: order.id,
          amount: 5000,
          currency: 'EUR',
          hostCurrency: 'USD',
          hostCurrencyFxRate: 1.1,
          amountInHostCurrency: 5500,
          hostFeeInHostCurrency: 250,
          platformFeeInHostCurrency: 250,
          taxAmount: 100,
          paymentProcessorFeeInHostCurrency: 175,
          description: 'Monthly subscription to Webpack',
          data: { charge: { id: 'ch_1AzPXHD8MNtzsDcgXpUhv4pm' } as Stripe.Charge },
        });

        // When the refund transaction is created
        await createRefundTransaction(transaction, 100, { dataField: 'foo' } as TransactionData, user);

        // And when transactions for that order are retrieved
        const allTransactions = await models.Transaction.findAll({
          where: { OrderId: order.id },
          order: [['id', 'ASC']],
        });

        // Snapshot ledger
        await utils.preloadAssociationsForTransactions(allTransactions, SNAPSHOT_COLUMNS);
        utils.snapshotTransactions(allTransactions, { columns: SNAPSHOT_COLUMNS });

        // Then there should be 12 transactions in total under that order id
        expect(allTransactions.length).to.equal(18);

        // And Then two contribution transactions should be refund
        const paymentProcessorFeeRefundTransactions = allTransactions.filter(
          t => t.kind === TransactionKind.PAYMENT_PROCESSOR_FEE && t.isRefund === true,
        );
        expect(paymentProcessorFeeRefundTransactions).to.have.lengthOf(2);
        expect(paymentProcessorFeeRefundTransactions[0].amount).to.equal(-91); // 100 / 1.1
        expect(paymentProcessorFeeRefundTransactions[0].currency).to.equal('EUR');
        expect(paymentProcessorFeeRefundTransactions[0].amountInHostCurrency).to.equal(-100);
        expect(paymentProcessorFeeRefundTransactions[0].hostCurrency).to.equal('USD');
        expect(paymentProcessorFeeRefundTransactions[0].hostCurrencyFxRate).to.equal(1.1);

        expect(paymentProcessorFeeRefundTransactions[1].amount).to.equal(91); // 100 / 1.1
        expect(paymentProcessorFeeRefundTransactions[1].currency).to.equal('EUR');
        expect(paymentProcessorFeeRefundTransactions[1].amountInHostCurrency).to.equal(100);
        expect(paymentProcessorFeeRefundTransactions[1].hostCurrency).to.equal('USD');
        expect(paymentProcessorFeeRefundTransactions[1].hostCurrencyFxRate).to.equal(1.1);

        // And the host should cover for the difference
        const paymentProcessorCoverTransactions = allTransactions.filter(
          t => t.kind === TransactionKind.PAYMENT_PROCESSOR_COVER && t.isRefund === true,
        );
        expect(paymentProcessorCoverTransactions).to.have.lengthOf(2);
        expect(paymentProcessorCoverTransactions[0].type).to.equal('DEBIT');
        expect(paymentProcessorCoverTransactions[0].amount).to.equal(-64); // (175 - 100) / 1.1
        expect(paymentProcessorCoverTransactions[0].CollectiveId).to.equal(host.id);
        expect(paymentProcessorCoverTransactions[1].type).to.equal('CREDIT');
        expect(paymentProcessorCoverTransactions[1].amount).to.equal(64); // (175 - 100) / 1.1
        expect(paymentProcessorCoverTransactions[1].CollectiveId).to.equal(collective.id);
      });
    });

    describe('when the payer is hosted in another currency', () => {
      let payer: Collective, payerHost: Collective, transaction: Transaction, getFxRate: SinonStub;

      /** The rate stored on the entries has to be the one their amounts were converted with */
      const validateRefunds = async () => {
        const refunds = await models.Transaction.findAll({ where: { isRefund: true, kind: 'CONTRIBUTION' } });
        expect(refunds).to.have.length(2);
        await Promise.all(refunds.map(refund => models.Transaction.validate(refund)));
      };

      const getPayerEntries = async () => {
        const entries = await models.Transaction.findAll({ where: { CollectiveId: payer.id }, order: [['id', 'ASC']] });
        return entries.map(t => [
          t.HostCollectiveId,
          t.hostCurrency,
          t.hostCurrencyFxRate,
          t.amountInHostCurrency,
          t.platformFeeInHostCurrency,
        ]);
      };

      beforeEach(async () => {
        payerHost = await fakeActiveHost({ currency: 'EUR' });
        payer = await fakeCollective({ HostCollectiveId: payerHost.id, currency: 'EUR' });
        getFxRate = sandbox.stub(models.Transaction, 'getFxRate');
        getFxRate.callsFake(async (from, to) => (from === to ? 1 : 0.9));
        transaction = await models.Transaction.createFromContributionPayload({
          CreatedByUserId: user.id,
          FromCollectiveId: payer.id,
          CollectiveId: collective.id,
          type: 'CREDIT',
          OrderId: order.id,
          amount: 5000,
          currency: 'USD',
          hostCurrency: 'USD',
          amountInHostCurrency: 5000,
          hostCurrencyFxRate: 1,
          platformFeeInHostCurrency: 250,
          description: 'Contribution',
        });
      });

      it('uses the original rate for the payer', async () => {
        getFxRate.callsFake(async (from, to) => (from === to ? 1 : 0.8));

        await createRefundTransaction(transaction, 0, null, user);

        expect(await getPayerEntries()).to.deep.equal([
          [payerHost.id, 'EUR', 0.9, -4275, -225],
          [payerHost.id, 'EUR', 0.9, 4275, 225],
        ]);
        await validateRefunds();
      });

      it('uses the original rate if the payer has left its host', async () => {
        await payer.update({ HostCollectiveId: null, isActive: false });
        getFxRate.callsFake(async (from, to) => (from === to ? 1 : 0.8));

        await createRefundTransaction(transaction, 0, null, user);

        expect(await getPayerEntries()).to.deep.equal([
          [payerHost.id, 'EUR', 0.9, -4275, -225],
          [payerHost.id, 'EUR', 0.9, 4275, 225],
        ]);
        await validateRefunds();
      });

      it('uses the original host and currency if the payer moved to a host in another currency', async () => {
        const newHost = await fakeActiveHost({ currency: 'GBP' });
        await payer.update({ HostCollectiveId: newHost.id });

        await createRefundTransaction(transaction, 0, null, user);

        expect(await getPayerEntries()).to.deep.equal([
          [payerHost.id, 'EUR', 0.9, -4275, -225],
          [payerHost.id, 'EUR', 0.9, 4275, 225],
        ]);
      });

      it('uses the current rate if the original one was not recorded', async () => {
        await models.Transaction.update(
          { hostCurrencyFxRate: null as never },
          { where: { CollectiveId: payer.id }, validate: false },
        );
        getFxRate.callsFake(async (from, to) => (from === to ? 1 : 0.8));

        await createRefundTransaction(transaction, 0, null, user);

        expect(await getPayerEntries()).to.deep.equal([
          [payerHost.id, 'EUR', null, -4275, -225],
          [payerHost.id, 'EUR', 0.8, 3800, 200],
        ]);
      });
    });
  }); /* createRefundTransaction */
});

// These tests create their own fixtures and don't need a fresh database or the shared fixtures above,
// so the database is reset only once for the whole block.
describe('server/lib/payments', () => {
  let sandbox: SinonSandbox, emailSendSpy: SinonSpy;

  before(mockFixer);

  after(() => {
    nock.cleanAll();
  });

  before(async () => {
    await utils.resetTestDB();
    await utils.seedDefaultVendors();
  });

  beforeEach(() => {
    sandbox = createSandbox();
    ({ emailSendSpy } = stubPaymentServices(sandbox));
  });

  afterEach(() => sandbox.restore());

  // The DB is not reset between these tests: let the background work of `executeOrder` (activities, emails)
  // finish so that it doesn't leak into the next tests or test files.
  afterEach(waitForBackgroundQueries);

  describe('sendOrderPendingEmail', () => {
    let order: FakeOrder | null | Order;

    beforeEach(async () => {
      const host = await fakeHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const manualPaymentProvider = await fakeManualPaymentProvider({
        CollectiveId: host.id,
        name: 'Bank Transfer',
        instructions:
          'Please make a bank transfer as follows:\n\n<code>\n    Amount: {amount}\n    Reference/Communication: {OrderId}\n    {account}\n</code>\n\nPlease note that it will take a few days to process your payment.',
        data: {
          accountDetails: {
            type: 'sort_code',
            accountHolderName: 'John Malkovich',
            currency: 'GBP',
            IBAN: 'DE893219828398123',
            details: {
              IBAN: 'DE893219828398123',
              sortCode: '40-30-20',
              legalType: 'PRIVATE',
              accountNumber: '12345678',
              address: {
                country: 'US',
                state: 'NY',
                city: 'New York',
                zip: '10001',
              },
            },
          },
        },
      });
      order = await fakeOrder({
        CollectiveId: collective.id,
        ManualPaymentProviderId: manualPaymentProvider.id,
        status: status.PENDING,
      });
      order = await models.Order.findByPk(order.id, {
        include: [{ association: 'collective' }, { association: 'fromCollective' }, { association: 'createdByUser' }],
      });
    });

    it('should include account information', async () => {
      await sendOrderPendingEmail(order!);
      await utils.waitForCondition(() => emailSendSpy.callCount > 0);

      const emailData = emailSendSpy.lastCall.args[2];
      expect(emailData).to.have.property('account');
      expect(emailData).to.have.property('instructions');
      // ManualPaymentProvider bank data is in account and embedded in instructions via {account}
      expect(emailData.account).to.include('John Malkovich');
      expect(emailData.account).to.include('DE893219828398123');
    });

    it('resolves {reference} from the provider referenceTemplate', async () => {
      const provider = await models.ManualPaymentProvider.findByPk(order!.ManualPaymentProviderId);
      await provider!.update({
        instructions: '<p>Reference: {reference} / ID: {contributionId}</p>',
        referenceTemplate: '{collective} donation {contributionId}',
      });

      await sendOrderPendingEmail(order!);
      await utils.waitForCondition(() => emailSendSpy.callCount > 0);

      const emailData = emailSendSpy.lastCall.args[2];
      const collective = await models.Collective.findByPk(order!.CollectiveId);
      expect(emailData.instructions).to.include(`Reference: ${collective!.slug} donation ${order!.id}`);
      expect(emailData.instructions).to.include(`ID: ${order!.id}`);
    });

    it('uses the collective slug in both the instructions and the payment reference', async () => {
      const provider = await models.ManualPaymentProvider.findByPk(order!.ManualPaymentProviderId);
      await provider!.update({
        instructions: '<p>Pay {collective}</p><p>Reference: {reference}</p>',
        referenceTemplate: '{collective}-{contributionId}',
      });
      await order!.collective.update({ name: 'Pending Email Collective', slug: 'pending-email-collective' });

      await sendOrderPendingEmail(order!);
      await utils.waitForCondition(() => emailSendSpy.callCount > 0);

      const emailData = emailSendSpy.lastCall.args[2];
      expect(emailData.instructions).to.include('Pay pending-email-collective');
      expect(emailData.instructions).to.not.include('Pending Email Collective');
      expect(emailData.instructions).to.include(`Reference: pending-email-collective-${order!.id}`);
    });

    it('uses the payment reference stored on the order when present', async () => {
      const provider = await models.ManualPaymentProvider.findByPk(order!.ManualPaymentProviderId);
      await provider!.update({
        instructions: '<p>Reference: {reference}</p>',
        referenceTemplate: 'NEW-{contributionId}',
      });
      await order!.update({ data: { ...order!.data, paymentReference: 'STORED-REF' } });

      await sendOrderPendingEmail(order!);
      await utils.waitForCondition(() => emailSendSpy.callCount > 0);

      expect(emailSendSpy.lastCall.args[2].instructions).to.include('Reference: STORED-REF');
    });
  });

  describe('pause and resume orders', () => {
    describe('when the subscription is not preloaded', () => {
      const fakeOrderWithoutPreloadedSubscription = async (orderStatus: status, isActive: boolean) => {
        const { id, SubscriptionId } = await fakeOrder(
          { status: orderStatus, interval: 'month' },
          { withSubscription: true },
        );
        await models.Subscription.update({ isActive }, { where: { id: SubscriptionId } });
        return (await models.Order.findByPk(id))!;
      };

      it('pauses the subscription', async () => {
        const order = await fakeOrderWithoutPreloadedSubscription(status.ACTIVE, true);
        await pauseOrderInDb(order, 'Paused for no reason', 'HOST');
        const subscription = await order.getSubscription();
        expect(subscription.isActive).to.be.false;
        expect(subscription.deactivatedAt).to.be.a('Date');
      });

      it('resumes the subscription', async () => {
        const order = await fakeOrderWithoutPreloadedSubscription(status.PAUSED, false);
        await resumeOrderInDb(order, "Let's continue");
        const subscription = await order.getSubscription();
        expect(subscription.isActive).to.be.true;
      });
    });

    describe('stripe', () => {
      let orderToPause;

      it('pauses order', async () => {
        const paymentMethod = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
        });
        const orderValues: Parameters<typeof fakeOrder>[0] = {
          status: status.ACTIVE,
          interval: 'month',
          PaymentMethodId: paymentMethod.id,
        };
        orderToPause = await fakeOrder(orderValues, { withSubscription: true });
        await pauseOrder(orderToPause, 'Paused for no reason', 'HOST');
        const updatedOrder = (await models.Order.findByPk(orderToPause.id, {
          include: { association: 'Subscription' },
        }))!;
        expect(updatedOrder.status).to.equal('PAUSED');
        expect(updatedOrder.data.messageForContributors).to.equal('Paused for no reason');
        expect(updatedOrder.data.pausedBy).to.equal('HOST');
        expect(updatedOrder.Subscription!.isActive).to.be.false;
        expect(updatedOrder.Subscription!.deactivatedAt).to.be.a('Date');
      });

      it('resumes order', async () => {
        const paymentMethod = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
        });
        const orderValues: Parameters<typeof fakeOrder>[0] = {
          status: status.PAUSED,
          interval: 'month',
          PaymentMethodId: paymentMethod.id,
        };
        orderToPause = await fakeOrder(orderValues, { withSubscription: true });
        await resumeOrder(orderToPause, "Let's continue");
        const updatedOrder = (await models.Order.findByPk(orderToPause.id, {
          include: { association: 'Subscription' },
        }))!;
        expect(updatedOrder.status).to.equal('ACTIVE');
        expect(updatedOrder.Subscription!.isActive).to.be.true;
        expect(updatedOrder.Subscription!.deactivatedAt).to.be.null;
      });
    });

    describe('paypal', () => {
      let orderToPause, paypalRequestStub: SinonStub;

      beforeEach(() => {
        paypalRequestStub = sandbox.stub(paypalAPI, 'paypalRequest');
      });

      afterEach(() => {
        paypalRequestStub.restore();
      });

      it('pauses order', async () => {
        const paymentMethod = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.PAYPAL,
          type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
        });
        const orderValues: Parameters<typeof fakeOrder>[0] = {
          status: status.ACTIVE,
          interval: 'month',
          PaymentMethodId: paymentMethod.id,
        };
        orderToPause = await fakeOrder(orderValues, { withSubscription: true });
        await pauseOrder(orderToPause, 'Paused for no reason', 'HOST');
        const updatedOrder = (await models.Order.findByPk(orderToPause.id, {
          include: { association: 'Subscription' },
        }))!;
        expect(updatedOrder.status).to.equal('PAUSED');
        expect(updatedOrder.data.messageForContributors).to.equal('Paused for no reason');
        expect(updatedOrder.data.pausedBy).to.equal('HOST');
        expect(updatedOrder.Subscription!.isActive).to.be.false;
        expect(updatedOrder.Subscription!.deactivatedAt).to.be.a('Date');
        expect(paypalRequestStub.calledOnce).to.be.true;
      });

      it('resumes order', async () => {
        const paymentMethod = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.PAYPAL,
          type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
        });
        const orderValues: Parameters<typeof fakeOrder>[0] = {
          status: status.PAUSED,
          interval: 'month',
          PaymentMethodId: paymentMethod.id,
        };
        orderToPause = await fakeOrder(orderValues, { withSubscription: true });
        await resumeOrder(orderToPause, "Let's continue");
        const updatedOrder = (await models.Order.findByPk(orderToPause.id, {
          include: { association: 'Subscription' },
        }))!;
        expect(updatedOrder.status).to.equal('ACTIVE');
        expect(updatedOrder.Subscription!.isActive).to.be.true;
        expect(updatedOrder.Subscription!.deactivatedAt).to.be.null;
        expect(paypalRequestStub.calledOnce).to.be.true;
      });

      it('throws if cancellation fails on PayPal', async () => {
        const paymentMethod = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.PAYPAL,
          type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
        });
        const orderValues: Parameters<typeof fakeOrder>[0] = {
          status: status.ACTIVE,
          interval: 'month',
          PaymentMethodId: paymentMethod.id,
        };
        orderToPause = await fakeOrder(orderValues, { withSubscription: true });
        paypalRequestStub.rejects(new Error('PayPal error'));
        await expect(pauseOrder(orderToPause, 'Paused for no reason', 'HOST')).to.be.rejectedWith(
          'Failed to pause PayPal subscription',
        );

        const updatedOrder = (await models.Order.findByPk(orderToPause.id, {
          include: { association: 'Subscription' },
        }))!;
        expect(updatedOrder.status).to.equal('ACTIVE');
        expect(updatedOrder.Subscription!.isActive).to.be.true;
      });
    });
  });

  describe('getHostFeePercent', () => {
    let testHost: Collective,
      testCollective: Collective,
      testParent: Collective,
      testOrder: FakeOrder,
      testPaymentMethod: PaymentMethod;

    beforeEach(async () => {
      // Create a host with default settings
      testHost = await fakeHost({
        name: 'Test Host',
      });

      // Create a parent collective
      testParent = await fakeCollective({
        name: 'Parent Collective',
        HostCollectiveId: testHost.id,
      });

      // Create a collective with a host
      testCollective = await fakeCollective({
        name: 'Test Collective',
        HostCollectiveId: testHost.id,
        ParentCollectiveId: testParent.id,
        hostFeePercent: 10,
      });

      // Create a default payment method
      testPaymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
      });

      // Create a test order
      testOrder = await fakeOrder({
        CollectiveId: testCollective.id,
        PaymentMethodId: testPaymentMethod.id,
        totalAmount: 10000,
      });

      await testOrder.populate();
    });

    describe('basic cases', () => {
      it('returns 0 when collective is a host itself', async () => {
        const hostOrder = await fakeOrder({
          CollectiveId: testHost.id,
          PaymentMethodId: testPaymentMethod.id,
        });
        await hostOrder.populate();

        const feePercent = await getHostFeePercent(hostOrder);
        expect(feePercent).to.equal(0);
      });

      it('returns 0 for events and projects parented by the host itself', async () => {
        for (const type of [CollectiveType.PROJECT, CollectiveType.EVENT]) {
          const hostChild = await fakeCollective({
            type,
            ParentCollectiveId: testHost.id,
            HostCollectiveId: testHost.id,
            hostFeePercent: 10,
          });
          const hostChildOrder = await fakeOrder({
            CollectiveId: hostChild.id,
            PaymentMethodId: testPaymentMethod.id,
          });
          await hostChildOrder.populate();

          const feePercent = await getHostFeePercent(hostChildOrder);
          expect(feePercent, `expected no host fee for ${type}`).to.equal(0);
        }
      });

      it('still charges the configured fee for non-event/project children of the host', async () => {
        for (const type of [CollectiveType.COLLECTIVE, CollectiveType.ORGANIZATION]) {
          const hostChild = await fakeCollective({
            type,
            ParentCollectiveId: testHost.id,
            HostCollectiveId: testHost.id,
            hostFeePercent: 10,
          });
          const hostChildOrder = await fakeOrder({
            CollectiveId: hostChild.id,
            PaymentMethodId: testPaymentMethod.id,
          });
          await hostChildOrder.populate();

          const feePercent = await getHostFeePercent(hostChildOrder);
          expect(feePercent, `expected the configured host fee for ${type}`).to.equal(10);
        }
      });

      it('returns collective hostFeePercent as default', async () => {
        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(10);
      });

      it('returns order.data.hostFeePercent if set', async () => {
        testOrder.data = { hostFeePercent: 15 };
        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(15);
      });

      it('returns platform default if no other value is set', async () => {
        testCollective.hostFeePercent = null;
        await testCollective.save();
        testOrder.collective = testCollective;

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(config.fees.default.hostPercent);
      });
    });

    describe('pending and manual contributions', () => {
      it('uses bankTransfersHostFeePercent from collective for pending contributions', async () => {
        testCollective.data = { bankTransfersHostFeePercent: 6 };
        await testCollective.save();
        testOrder.data = { isPendingContribution: true };
        testOrder.collective = testCollective;

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(6);
      });

      it('uses bankTransfersHostFeePercent from parent for pending contributions', async () => {
        testParent.data = { bankTransfersHostFeePercent: 5 };
        await testParent.save();
        testOrder.data = { isPendingContribution: true };
        await testOrder.populate();

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(5);
      });

      it('uses bankTransfersHostFeePercent from host for pending contributions', async () => {
        testHost.data = { bankTransfersHostFeePercent: 8 };
        await testHost.save();
        testOrder.data = { isPendingContribution: true };
        await testOrder.populate();

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(8);
      });

      it('uses custom host fee from collective when useCustomHostFee is set', async () => {
        testCollective.data = { useCustomHostFee: true };
        testCollective.hostFeePercent = 12;
        await testCollective.save();
        testOrder.data = { isPendingContribution: true };
        testOrder.collective = testCollective;

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(12);
      });

      it('uses custom host fee from parent when useCustomHostFee is set', async () => {
        testParent.data = { useCustomHostFee: true };
        testParent.hostFeePercent = 7;
        await testParent.save();
        testOrder.PaymentMethodId = null;
        testOrder.data = { isPendingContribution: true };
        await testOrder.populate();

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(7);
      });

      it('handles manual contributions with opencollective.manual payment method', async () => {
        const manualPM = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
          type: PAYMENT_METHOD_TYPE.MANUAL,
        });
        testOrder.PaymentMethodId = manualPM.id;
        testOrder.paymentMethod = manualPM;
        testHost.data = { bankTransfersHostFeePercent: 9 };
        await testHost.save();
        await testOrder.populate();

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(9);
      });

      it('handles isManualContribution flag', async () => {
        testCollective.data = { bankTransfersHostFeePercent: 6 };
        await testCollective.save();
        testOrder.data = { isManualContribution: true };
        testOrder.collective = testCollective;

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(6);
      });
    });

    describe('prepaid payment methods', () => {
      it('uses hostFeePercent from prepaid payment method data', async () => {
        const prepaidPM = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
          type: PAYMENT_METHOD_TYPE.PREPAID,
          data: { hostFeePercent: 3 },
        });
        testOrder.PaymentMethodId = prepaidPM.id;
        testOrder.paymentMethod = prepaidPM;

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(3);
      });

      it('falls back to collective fee if prepaid has no hostFeePercent', async () => {
        const prepaidPM = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
          type: PAYMENT_METHOD_TYPE.PREPAID,
          data: {},
        });
        testOrder.PaymentMethodId = prepaidPM.id;
        testOrder.paymentMethod = prepaidPM;

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(10);
      });
    });

    describe('added funds (host payment method)', () => {
      it('uses addedFundsHostFeePercent from collective', async () => {
        const hostPM = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
          type: PAYMENT_METHOD_TYPE.HOST,
        });
        testCollective.data = { addedFundsHostFeePercent: 4 };
        await testCollective.save();
        testOrder.PaymentMethodId = hostPM.id;
        testOrder.paymentMethod = hostPM;
        testOrder.collective = testCollective;

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(4);
      });

      it('uses addedFundsHostFeePercent from parent', async () => {
        const hostPM = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
          type: PAYMENT_METHOD_TYPE.HOST,
        });
        testParent.data = { addedFundsHostFeePercent: 2 };
        await testParent.save();
        testOrder.PaymentMethodId = hostPM.id;
        testOrder.paymentMethod = hostPM;
        await testOrder.populate();

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(2);
      });

      it('uses addedFundsHostFeePercent from host', async () => {
        const hostPM = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
          type: PAYMENT_METHOD_TYPE.HOST,
        });
        testHost.data = { addedFundsHostFeePercent: 1 };
        await testHost.save();
        testOrder.PaymentMethodId = hostPM.id;
        testOrder.paymentMethod = hostPM;
        await testOrder.populate();

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(1);
      });

      it('uses custom host fee from collective when useCustomHostFee is set', async () => {
        const hostPM = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
          type: PAYMENT_METHOD_TYPE.HOST,
        });
        testCollective.data = { useCustomHostFee: true };
        testCollective.hostFeePercent = 11;
        await testCollective.save();
        testOrder.PaymentMethodId = hostPM.id;
        testOrder.paymentMethod = hostPM;
        testOrder.collective = testCollective;

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(11);
      });

      it('uses custom host fee from parent when useCustomHostFee is set', async () => {
        const hostPM = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
          type: PAYMENT_METHOD_TYPE.HOST,
        });
        testParent.data = { useCustomHostFee: true };
        testParent.hostFeePercent = 9;
        await testParent.save();
        testOrder.PaymentMethodId = hostPM.id;
        testOrder.paymentMethod = hostPM;
        await testOrder.populate();

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(9);
      });
    });

    describe('collective to collective (same host)', () => {
      it('returns 0 for collective payment method', async () => {
        const collectivePM = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
          type: PAYMENT_METHOD_TYPE.COLLECTIVE,
        });
        testOrder.PaymentMethodId = collectivePM.id;
        testOrder.paymentMethod = collectivePM;

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(0);
      });
    });

    describe('stripe payments', () => {
      it('uses custom host fee from collective when useCustomHostFee is set', async () => {
        testCollective.data = { useCustomHostFee: true };
        testCollective.hostFeePercent = 13;
        await testCollective.save();
        testOrder.collective = testCollective;

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(13);
      });

      it('uses custom host fee from parent when useCustomHostFee is set', async () => {
        testParent.data = { useCustomHostFee: true };
        testParent.hostFeePercent = 8;
        await testParent.save();
        await testOrder.populate();

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(8);
      });

      it('uses stripeNotPlatformTipEligibleHostFeePercent when not platform tip eligible', async () => {
        testHost.data = { stripeNotPlatformTipEligibleHostFeePercent: 15 };
        await testHost.save();
        testOrder.platformTipEligible = false;
        await testOrder.populate();

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(15);
      });

      it('does not use stripeNotPlatformTipEligibleHostFeePercent when platform tip eligible', async () => {
        testHost.data = { stripeNotPlatformTipEligibleHostFeePercent: 15 };
        await testHost.save();
        testOrder.platformTipEligible = true;
        await testOrder.populate();

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(10); // Falls back to collective fee
      });
    });

    describe('paypal payments', () => {
      beforeEach(async () => {
        const paypalPM = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.PAYPAL,
          type: PAYMENT_METHOD_TYPE.PAYMENT,
        });
        testOrder.PaymentMethodId = paypalPM.id;
        testOrder.paymentMethod = paypalPM;
      });

      it('uses custom host fee from collective when useCustomHostFee is set', async () => {
        testCollective.data = { useCustomHostFee: true };
        testCollective.hostFeePercent = 14;
        await testCollective.save();
        testOrder.collective = testCollective;

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(14);
      });

      it('uses custom host fee from parent when useCustomHostFee is set', async () => {
        testParent.data = { useCustomHostFee: true };
        testParent.hostFeePercent = 6;
        await testParent.save();
        await testOrder.populate();

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(6);
      });

      it('uses paypalNotPlatformTipEligibleHostFeePercent when not platform tip eligible', async () => {
        testHost.data = { paypalNotPlatformTipEligibleHostFeePercent: 16 };
        await testHost.save();
        testOrder.platformTipEligible = false;
        await testOrder.populate();

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(16);
      });

      it('does not use paypalNotPlatformTipEligibleHostFeePercent when platform tip eligible', async () => {
        testHost.data = { paypalNotPlatformTipEligibleHostFeePercent: 16 };
        await testHost.save();
        testOrder.platformTipEligible = true;
        await testOrder.populate();

        const feePercent = await getHostFeePercent(testOrder);
        expect(feePercent).to.equal(10); // Falls back to collective fee
      });
    });

    describe('edge cases', () => {
      it('handles null parent collective', async () => {
        const noParentCollective = await fakeCollective({
          name: 'No Parent Collective',
          HostCollectiveId: testHost.id,
          ParentCollectiveId: null,
          hostFeePercent: 7,
        });
        const noParentOrder = await fakeOrder({
          CollectiveId: noParentCollective.id,
          PaymentMethodId: testPaymentMethod.id,
        });
        await noParentOrder.populate();

        const feePercent = await getHostFeePercent(noParentOrder);
        expect(feePercent).to.equal(7);
      });

      it('handles null host', async () => {
        const noHostCollective = await fakeCollective({
          name: 'No Host Collective',
          HostCollectiveId: null,
          hostFeePercent: 5,
        });
        const noHostOrder = await fakeOrder({
          CollectiveId: noHostCollective.id,
          PaymentMethodId: testPaymentMethod.id,
        });
        await noHostOrder.populate();

        const feePercent = await getHostFeePercent(noHostOrder);
        expect(feePercent).to.equal(5);
      });
    });
  });

  describe('applyContributionAccountingCategoryRules', () => {
    let sandbox: SinonSandbox;
    let user: User, collective: Collective;
    beforeEach(async () => {
      sandbox = createSandbox();
      user = await fakeUser();
      const host = await fakeActiveHost();
      await models.ConnectedAccount.create({
        service: 'stripe',
        token: 'abc',
        CollectiveId: host.id,
        username: 'stripeAccount',
      } as CreationAttributes<ConnectedAccount>);
      collective = await fakeCollective({ HostCollectiveId: host.id });
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('calls applyContributionAccountingCategoryRules after processing stripe order', async () => {
      const applyContributionAccountingCategoryRulesSpy = sandbox.spy(
        applyContributionAccountingCategoryRules,
        'applyContributionAccountingCategoryRules',
      );
      const order = await fakeOrder({
        CreatedByUserId: user.id,
        FromCollectiveId: user.CollectiveId,
        CollectiveId: collective.id,
        totalAmount: AMOUNT,
        currency: collective.currency,
      });
      await order.setPaymentMethod({ token: STRIPE_TOKEN });
      await executeOrder(user, order);

      expect(applyContributionAccountingCategoryRulesSpy).to.have.been.calledWith(order);
    });

    it('calls applyContributionAccountingCategoryRules after processing paypal order', async () => {
      const applyContributionAccountingCategoryRulesSpy = sandbox.spy(
        applyContributionAccountingCategoryRules,
        'applyContributionAccountingCategoryRules',
      );
      const order = await fakeOrder({
        CreatedByUserId: user.id,
        FromCollectiveId: user.CollectiveId,
        CollectiveId: collective.id,
        totalAmount: AMOUNT,
        currency: collective.currency,
      });
      await order.setPaymentMethod({
        service: PAYMENT_METHOD_SERVICE.PAYPAL,
        type: PAYMENT_METHOD_TYPE.PAYMENT,
        data: { orderId: 'fake-paypal-order-id' },
      });

      /* eslint-disable camelcase */
      const amount = { value: (AMOUNT / 100).toFixed(2), currency_code: collective.currency };
      sandbox.stub(paypalAPI, 'paypalRequestV2').callsFake(async (url: string) => {
        if (url.endsWith('/authorize')) {
          return { purchase_units: [{ amount, payments: { authorizations: [{ id: 'fake-authorization-id' }] } }] };
        } else if (url.endsWith('/capture')) {
          return { id: 'fake-capture-id', status: 'COMPLETED' };
        } else if (url.startsWith('payments/captures/')) {
          return { id: 'fake-capture-id', status: 'COMPLETED', amount, seller_receivable_breakdown: {} };
        } else {
          return { purchase_units: [{ amount }] };
        }
      });
      /* eslint-enable camelcase */

      await executeOrder(user, order);

      expect(applyContributionAccountingCategoryRulesSpy).to.have.been.calledWith(order);
    });

    it('calls applyContributionAccountingCategoryRules after processing manual order', async () => {
      const applyContributionAccountingCategoryRulesSpy = sandbox.spy(
        applyContributionAccountingCategoryRules,
        'applyContributionAccountingCategoryRules',
      );
      const order = await fakeOrder({
        CreatedByUserId: user.id,
        FromCollectiveId: user.CollectiveId,
        CollectiveId: collective.id,
        totalAmount: AMOUNT,
        currency: collective.currency,
      });
      order.paymentMethod = mockPaymentMethod({
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.MANUAL,
        paid: true,
      });
      await executeOrder(user, order);

      expect(applyContributionAccountingCategoryRulesSpy).to.have.been.calledWith(order);
    });
  });

  describe('calcFee', () => {
    it('computes percentage-based fees for standard decimal currencies', () => {
      expect(calcFee(10000, 3.5, 'USD')).to.equal(350); // 3.5% of $100.00 = $3.50
      expect(calcFee(10000, 5, 'EUR')).to.equal(500); // 5% of €100.00 = €5.00
      expect(calcFee(10000, 0, 'USD')).to.equal(0);
    });

    it('rounds to the nearest whole unit (100 internally) for zero-decimal currencies', () => {
      // 3.5% of ¥100 (10000 internal) = ¥3.5 → rounds to ¥400 (nearest 100)
      expect(calcFee(10000, 3.5, 'JPY')).to.equal(400);
      // 15% of ¥110 (11000 internal) = ¥16.5 (1650 internal) → rounds to ¥17 (1700 internal)
      expect(calcFee(11000, 15, 'JPY')).to.equal(1700);
      // 15% of ¥100 (10000 internal) = ¥15 (1500 internal) → already a whole yen, unchanged
      expect(calcFee(10000, 15, 'JPY')).to.equal(1500);
      // 5% of ¥100 (10000 internal) = ¥5 (500 internal) → already a whole yen, unchanged
      expect(calcFee(10000, 5, 'JPY')).to.equal(500);
      // KRW same behaviour
      expect(calcFee(11000, 15, 'KRW')).to.equal(1700);
    });

    it('never produces a non-multiple-of-100 result for zero-decimal currencies', () => {
      const zeroDecimal: SupportedCurrency[] = [
        'BIF',
        'CLP',
        'DJF',
        'GNF',
        'JPY',
        'KMF',
        'KRW',
        'MGA',
        'PYG',
        'RWF',
        'UGX',
        'VND',
        'VUV',
        'XAF',
        'XOF',
        'XPF',
      ];
      for (const currency of zeroDecimal) {
        expect(calcFee(11000, 15, currency) % 100).to.equal(
          0,
          `calcFee result for ${currency} must be a multiple of 100`,
        );
        expect(calcFee(13000, 7, currency) % 100).to.equal(
          0,
          `calcFee result for ${currency} must be a multiple of 100`,
        );
      }
    });
  });
});
