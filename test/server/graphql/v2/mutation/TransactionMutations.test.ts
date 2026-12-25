import { expect } from 'chai';
import gql from 'fake-tag';
import { pick } from 'lodash';
import nock from 'nock';
import { createSandbox, SinonSpy, SinonStub } from 'sinon';
import Stripe from 'stripe';
import { v4 as uuid } from 'uuid';

import { activities } from '../../../../../server/constants';
import { CollectiveType } from '../../../../../server/constants/collectives';
import { SupportedCurrency } from '../../../../../server/constants/currencies';
import ExpenseStatus from '../../../../../server/constants/expense-status';
import OrderStatuses from '../../../../../server/constants/order-status';
import MemberRoles from '../../../../../server/constants/roles';
import { TransactionKind } from '../../../../../server/constants/transaction-kind';
import { TransactionTypes } from '../../../../../server/constants/transactions';
import * as TransactionMutationHelpers from '../../../../../server/graphql/common/transactions';
import emailLib from '../../../../../server/lib/email';
import { calcFee, executeOrder } from '../../../../../server/lib/payments';
import stripe, { convertFromStripeAmount, convertToStripeAmount, extractFees } from '../../../../../server/lib/stripe';
import models, { Collective, Order, Transaction, User } from '../../../../../server/models';
import stripeMocks from '../../../../mocks/stripe';
import {
  fakeActiveHost,
  fakeCollective,
  fakeEvent,
  fakeExpense,
  FakeOrder,
  fakeOrder,
  fakeTier,
  fakeTransaction,
  fakeUser,
  randStr,
} from '../../../../test-helpers/fake-data';
import * as utils from '../../../../utils';
import { graphqlQueryV2 } from '../../../../utils';

const STRIPE_TOKEN = 'tok_123456781234567812345678';

const refundTransactionMutation = gql`
  mutation RefundTransaction($transaction: TransactionReferenceInput!, $ignoreBalanceCheck: Boolean) {
    refundTransaction(transaction: $transaction, ignoreBalanceCheck: $ignoreBalanceCheck) {
      id
      legacyId
    }
  }
`;

const refundTransactionAsHostMutation = gql`
  mutation RefundTransactionAsHost(
    $transaction: TransactionReferenceInput!
    $ignoreBalanceCheck: Boolean
    $cancelRecurringContribution: Boolean
    $removeAsContributor: Boolean
    $messageForContributor: String
  ) {
    refundTransaction(
      transaction: $transaction
      ignoreBalanceCheck: $ignoreBalanceCheck
      cancelRecurringContribution: $cancelRecurringContribution
      removeAsContributor: $removeAsContributor
      messageForContributor: $messageForContributor
    ) {
      id
      legacyId
    }
  }
`;

const snapshotTransactionsForRefund = async transactions => {
  const columns = [
    'type',
    'kind',
    'isRefund',
    'CollectiveId',
    'FromCollectiveId',
    'amount',
    'paymentProcessorFeeInHostCurrency',
    'platformFeeInHostCurrency',
    'taxAmount',
    'netAmountInCollectiveCurrency',
  ];

  await utils.preloadAssociationsForTransactions(transactions, columns);
  utils.snapshotTransactions(transactions, { columns });
};

describe('server/graphql/v2/mutation/TransactionMutations', () => {
  let sandbox,
    collectiveAdminUser: User,
    hostAdminUser: User,
    randomUser: User,
    collective: Collective,
    order1,
    order2: FakeOrder | Order,
    transaction1: Transaction | null,
    transaction2: Transaction | null,
    sendEmailSpy: SinonSpy,
    refundTransactionSpy: SinonSpy;

  before(async () => {
    await utils.resetTestDB();
    await utils.seedDefaultVendors();
  });

  before(() => {
    sandbox = createSandbox();
    sandbox.stub(stripe.customers, 'create').callsFake(() => Promise.resolve({ id: 'cus_BM7mGwp1Ea8RtL' }));
    sandbox.stub(stripe.customers, 'retrieve').callsFake(() => Promise.resolve({ id: 'cus_BM7mGwp1Ea8RtL' }));
    sandbox.stub(stripe.tokens, 'create').callsFake(() => Promise.resolve({ id: 'tok_1AzPXGD8MNtzsDcgwaltZuvp' }));
    sandbox.stub(stripe.paymentIntents, 'create').callsFake(() =>
      Promise.resolve({
        id: 'pi_1F82vtBYycQg1OMfS2Rctiau',
        status: 'requires_confirmation',
      }),
    );
    sandbox.stub(stripe.paymentIntents, 'confirm').callsFake(() =>
      Promise.resolve({
        charges: { data: [{ id: 'ch_1AzPXHD8MNtzsDcgXpUhv4pm' }] },
        status: 'succeeded',
      }),
    );
    sandbox.stub(stripe.balanceTransactions, 'retrieve').callsFake(() => Promise.resolve(stripeMocks.balance));
    sandbox.stub(stripe.refunds, 'create').callsFake(() => Promise.resolve('foo'));
    sandbox.stub(stripe.charges, 'retrieve').callsFake(() => Promise.resolve('foo'));

    sandbox
      .stub(stripe.paymentMethods, 'create')
      .callsFake(() => Promise.resolve({ id: randStr('pm_'), type: 'card', card: { fingerprint: 'fingerprint' } }));
    sandbox
      .stub(stripe.paymentMethods, 'attach')
      .callsFake(id => Promise.resolve({ id, type: 'card', card: { fingerprint: 'fingerprint' } }));

    sendEmailSpy = sandbox.spy(emailLib, 'send');
    refundTransactionSpy = sandbox.spy(TransactionMutationHelpers, 'refundTransaction');
  });

  after(() => sandbox.restore());

  before(async () => {
    collectiveAdminUser = await fakeUser();
    hostAdminUser = await fakeUser();
    randomUser = await fakeUser();
    collective = await fakeCollective();
    await collective.addUserWithRole(collectiveAdminUser, 'ADMIN');
    await collective.host!.addUserWithRole(hostAdminUser, 'ADMIN');
    await collectiveAdminUser.populateRoles();
    await hostAdminUser.populateRoles();
    order1 = await fakeOrder({
      CollectiveId: collective.id,
      totalAmount: stripeMocks.balance.amount,
    });
    order1 = await order1.setPaymentMethod({ token: STRIPE_TOKEN });
    order2 = await fakeOrder({
      CollectiveId: collective.id,
      totalAmount: stripeMocks.balance.amount,
    });
    order2 = await order2.setPaymentMethod({ token: STRIPE_TOKEN });
    await models.ConnectedAccount.create({
      service: 'stripe',
      token: 'abc',
      CollectiveId: collective.host!.id,
      username: 'stripeAccount',
    });
    await executeOrder(randomUser, order1);
    transaction1 = await models.Transaction.findOne({
      where: {
        OrderId: order1.id,
        type: 'CREDIT',
        kind: 'CONTRIBUTION',
      },
    });
    await executeOrder(randomUser, order2);
    transaction2 = await models.Transaction.findOne({
      where: {
        OrderId: order2.id,
        type: 'CREDIT',
        kind: 'CONTRIBUTION',
      },
    });
    await models.Member.create({
      CollectiveId: collective.id,
      MemberCollectiveId: randomUser.id,
      role: MemberRoles.BACKER,
      CreatedByUserId: randomUser.id,
    });
  });

  afterEach(() => {
    refundTransactionSpy.resetHistory();
  });

  /** A paid ticket for an event of the collective, with its attendee */
  const fakePaidTicket = async () => {
    const event = await fakeEvent({ ParentCollectiveId: collective.id });
    const tier = await fakeTier({ CollectiveId: event.id, type: 'TICKET' });
    const accounts = { CollectiveId: event.id, FromCollectiveId: randomUser.CollectiveId };
    const order = await fakeOrder({
      ...accounts,
      CreatedByUserId: randomUser.id,
      TierId: tier.id,
      status: OrderStatuses.PAID,
      totalAmount: 1000,
    });
    const transaction = await fakeTransaction({
      ...accounts,
      type: TransactionTypes.CREDIT,
      kind: TransactionKind.CONTRIBUTION,
      OrderId: order.id,
      HostCollectiveId: collective.HostCollectiveId,
      amount: 1000,
    });
    await order.getOrCreateMembers();

    const countAttendees = () =>
      models.Member.count({
        where: { CollectiveId: event.id, MemberCollectiveId: randomUser.CollectiveId, role: MemberRoles.ATTENDEE },
      });
    expect(await countAttendees()).to.eq(1);
    return { order, transaction, countAttendees };
  };

  describe('refundTransaction', () => {
    it('should gracefully fail when transaction does not exist', async () => {
      const result = await graphqlQueryV2(refundTransactionMutation, { transaction: { legacyId: -1 } }, hostAdminUser);
      const [{ message }] = result.errors;
      expect(message).to.equal('Transaction not found');
    });

    it("should error if user isn't logged in", async () => {
      const transaction = { legacyId: transaction1!.id };
      const result = await graphqlQueryV2(refundTransactionMutation, { transaction }, null);
      const [{ message }] = result.errors;
      expect(message).to.equal('You need to be logged in to manage transactions.');
    });

    it("should error if user isn't allowed", async () => {
      const transaction = { legacyId: transaction1!.id };
      const result = await graphqlQueryV2(refundTransactionMutation, { transaction }, randomUser);
      const [{ message }] = result.errors;
      expect(message).to.equal('Cannot refund this transaction');
    });

    it('should error when trying to refund an internal transfer (BALANCE_TRANSFER)', async () => {
      // Use a dedicated collective/order so this doesn't affect the shared `collective`'s
      // balance used by the balance-check tests below.
      const internalTransferCollective = await fakeCollective();
      const internalTransferOrder = await fakeOrder({ CollectiveId: internalTransferCollective.id });
      const internalTransferTransaction = await fakeTransaction({
        CollectiveId: internalTransferCollective.id,
        HostCollectiveId: internalTransferCollective.HostCollectiveId,
        type: TransactionTypes.CREDIT,
        kind: TransactionKind.BALANCE_TRANSFER,
        OrderId: internalTransferOrder.id,
      });
      const result = await graphqlQueryV2(
        refundTransactionMutation,
        { transaction: { legacyId: internalTransferTransaction.id } },
        hostAdminUser,
      );
      const [{ message }] = result.errors;
      expect(message).to.equal('Cannot refund this transaction');
    });

    it('refunds the transaction', async () => {
      const result = await graphqlQueryV2(
        refundTransactionMutation,
        { transaction: { legacyId: transaction1!.id } },
        hostAdminUser,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.refundTransaction.id).to.exist;

      // And then all the transactions with that same order id are retrieved.
      const [refund1, refund2] = await models.Transaction.findAll({
        where: { OrderId: transaction1!.OrderId, kind: 'CONTRIBUTION', isRefund: true },
        order: [['id', 'ASC']],
      });

      // And then the two refund transactions should be owned by the
      // user that refunded the first transactions
      expect(refund1.CreatedByUserId).to.equal(hostAdminUser.id);
      expect(refund2.CreatedByUserId).to.equal(hostAdminUser.id);

      // Host admin refunds always notify the contributor, even without explicit
      // host-only options like `messageForContributor`.
      const refundActivity = (await models.Activity.findOne({
        where: { type: activities.CONTRIBUTION_REFUNDED, OrderId: transaction1!.OrderId },
      }))!;
      expect(refundActivity).to.exist;
      expect(refundActivity.data.messageSource).to.equal('HOST');
      expect(refundActivity.data.messageForContributors).to.be.null;
      expect(refundActivity.data.hostAction).to.deep.equal({
        cancel: false,
        refund: true,
        removeAsContributor: false,
      });
    });

    it('error if the collective does not have enough funds', async () => {
      // Spend part of what the collective received from transaction2, so it can't be fully refunded
      await fakeTransaction({
        CollectiveId: collective.id,
        HostCollectiveId: collective.HostCollectiveId,
        type: TransactionTypes.DEBIT,
        kind: TransactionKind.EXPENSE,
        amount: -100,
      });

      const result = await graphqlQueryV2(
        refundTransactionMutation,
        { transaction: { legacyId: transaction2!.id } },
        hostAdminUser,
      );
      const [{ message }] = result.errors;
      expect(message).to.equal('Not enough funds to refund this transaction');
    });

    it('allows use to bypass the balance check', async () => {
      const result = await graphqlQueryV2(
        refundTransactionMutation,
        { transaction: { legacyId: transaction2!.id }, ignoreBalanceCheck: true },
        hostAdminUser,
      );
      expect(result.errors).to.not.exist;

      const balance = await collective.getBalance();
      expect(balance).to.not.be.above(0);
    });

    it('rejects host-only options for non-host admins', async () => {
      const result = await graphqlQueryV2(
        refundTransactionAsHostMutation,
        {
          transaction: { legacyId: transaction2!.id },
          removeAsContributor: true,
          messageForContributor: 'A note from the host',
        },
        collectiveAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Only host admins can use these options on refundTransaction/);
    });

    it('allows host admins to refund, cancel the recurring contribution, and remove the contributor', async () => {
      let hostOrder = await fakeOrder(
        {
          CreatedByUserId: randomUser.id,
          FromCollectiveId: randomUser.CollectiveId,
          CollectiveId: collective.id,
          totalAmount: stripeMocks.balance.amount,
          interval: 'month',
        },
        { withSubscription: true },
      );
      hostOrder = await hostOrder.setPaymentMethod({ token: STRIPE_TOKEN });
      await executeOrder(randomUser, hostOrder);
      const hostTransaction = (await models.Transaction.findOne({
        where: {
          OrderId: hostOrder.id,
          type: TransactionTypes.CREDIT,
          kind: TransactionKind.CONTRIBUTION,
        },
      }))!;
      await models.Member.create({
        CollectiveId: collective.id,
        MemberCollectiveId: randomUser.CollectiveId,
        role: MemberRoles.BACKER,
        CreatedByUserId: randomUser.id,
      });

      sendEmailSpy.resetHistory();

      const messageForContributor = 'We are refunding and cancelling this recurring contribution.';
      const result = await graphqlQueryV2(
        refundTransactionAsHostMutation,
        {
          transaction: { legacyId: hostTransaction.id },
          ignoreBalanceCheck: true,
          cancelRecurringContribution: true,
          removeAsContributor: true,
          messageForContributor: `${messageForContributor}\0`, // The last character can't be stored
        },
        hostAdminUser,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.refundTransaction.legacyId).to.exist;

      await hostOrder.reload();
      expect(hostOrder.status).to.equal(OrderStatuses.CANCELLED);

      const membership = await models.Member.findOne({
        where: {
          CollectiveId: collective.id,
          MemberCollectiveId: randomUser.CollectiveId,
          role: MemberRoles.BACKER,
        },
      });
      expect(membership).to.not.exist;

      const refundActivity = (await models.Activity.findOne({
        where: { type: activities.CONTRIBUTION_REFUNDED, OrderId: hostOrder.id },
      }))!;
      expect(refundActivity.data.messageForContributors).to.equal(messageForContributor);
      expect(refundActivity.data.hostAction).to.deep.equal({
        cancel: true,
        refund: true,
        removeAsContributor: true,
      });

      const cancelActivity = (await models.Activity.findOne({
        where: { type: activities.SUBSCRIPTION_CANCELED, OrderId: hostOrder.id },
      }))!;
      expect(cancelActivity.data.messageSource).to.equal('HOST');
      expect(cancelActivity.data.hostAction).to.deep.equal({
        cancel: true,
        refund: true,
        removeAsContributor: true,
      });

      const removeActivity = (await models.Activity.findOne({
        where: { type: activities.CONTRIBUTOR_REMOVED_BY_HOST, OrderId: hostOrder.id },
      }))!;
      expect(removeActivity).to.exist;
      expect(removeActivity.data.hostAction).to.deep.equal({
        cancel: true,
        refund: true,
        removeAsContributor: true,
      });

      // Only the refund email should reach the contributor: the cancel
      // activity's email is suppressed via `hostAction.refund` and the
      // contributor-removed activity has no email template.
      await utils.waitForCondition(() => sendEmailSpy.calledWith('contribution.refunded'));
      expect(sendEmailSpy.calledWith('contribution.refunded')).to.be.true;
      expect(sendEmailSpy.calledWith('subscription.canceled')).to.be.false;
    });

    it('removes the attendee when refunding a ticket, only if the host asks to remove the contributor', async () => {
      for (const removeAsContributor of [false, true]) {
        const { transaction, countAttendees } = await fakePaidTicket();
        const result = await graphqlQueryV2(
          refundTransactionAsHostMutation,
          { transaction: { legacyId: transaction.id }, ignoreBalanceCheck: true, removeAsContributor },
          hostAdminUser,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await transaction.reload();
        expect(transaction.RefundTransactionId).to.exist;
        expect(await countAttendees()).to.eq(removeAsContributor ? 0 : 1);
      }
    });

    it('rejects cancelling a non-recurring contribution while refunding', async () => {
      let oneTimeOrder = await fakeOrder({
        CreatedByUserId: randomUser.id,
        FromCollectiveId: randomUser.CollectiveId,
        CollectiveId: collective.id,
        totalAmount: stripeMocks.balance.amount,
      });
      oneTimeOrder = await oneTimeOrder.setPaymentMethod({ token: STRIPE_TOKEN });
      await executeOrder(randomUser, oneTimeOrder);
      const oneTimeTransaction = (await models.Transaction.findOne({
        where: {
          OrderId: oneTimeOrder.id,
          type: TransactionTypes.CREDIT,
          kind: TransactionKind.CONTRIBUTION,
        },
      }))!;

      const result = await graphqlQueryV2(
        refundTransactionAsHostMutation,
        {
          transaction: { legacyId: oneTimeTransaction.id },
          cancelRecurringContribution: true,
        },
        hostAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Only recurring contributions can be cancelled/);
    });

    it('rejects long host messages while refunding', async () => {
      const result = await graphqlQueryV2(
        refundTransactionAsHostMutation,
        {
          transaction: { legacyId: transaction2!.id },
          messageForContributor: 'a'.repeat(2001),
        },
        hostAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/messageForContributor must be at most 2000 characters/);
    });

    it('regression: refunds a cross-host contribution with platform tip, platform tip debt, host fee and payment processor fee transactions', async () => {
      const contributor = await fakeUser({ name: 'Contributor' });
      const giverCollective = contributor.collective!;
      const ofico = await fakeActiveHost({ name: 'OFiCo', currency: 'USD' });
      const stripeFeesCollective = await fakeCollective({ name: 'Stripe', HostCollectiveId: null });
      const recipientHost = await fakeActiveHost({ name: 'OSE', currency: 'EUR' });
      const recipientCollective = await fakeCollective({
        name: 'Collective',
        HostCollectiveId: recipientHost.id,
        currency: 'EUR',
      });

      const recipientHostAdmin = await fakeUser();
      await recipientHost.addUserWithRole(recipientHostAdmin, MemberRoles.ADMIN);
      await recipientHostAdmin.populateRoles();

      const order = await fakeOrder({
        CreatedByUserId: contributor.id,
        FromCollectiveId: giverCollective.id,
        CollectiveId: recipientCollective.id,
        totalAmount: 110000,
        currency: 'EUR',
      });

      const TransactionGroup = uuid();
      const commonData = { OrderId: order.id, TransactionGroup };

      // DEBIT/CREDIT Platform Tip: giverCollective -> ocInc
      await fakeTransaction({
        ...commonData,
        type: 'DEBIT',
        kind: TransactionKind.PLATFORM_TIP,
        description: 'Financial contribution to the Open Collective Platform',
        amount: -10000,
        currency: 'EUR',
        CollectiveId: giverCollective.id,
        CreatedByUserId: contributor.id,
        FromCollectiveId: ofico.id,
        HostCollectiveId: null,
        hostCurrency: 'USD',
        hostCurrencyFxRate: 1.141161,
        amountInHostCurrency: -11412,
        netAmountInCollectiveCurrency: -10000,
        platformFeeInHostCurrency: 0,
        hostFeeInHostCurrency: 0,
        paymentProcessorFeeInHostCurrency: 0,
      });
      await fakeTransaction({
        ...commonData,
        type: 'CREDIT',
        kind: TransactionKind.PLATFORM_TIP,
        description: 'Financial contribution to the Open Collective Platform',
        amount: 10000,
        currency: 'EUR',
        CollectiveId: ofico.id,
        CreatedByUserId: contributor.id,
        FromCollectiveId: giverCollective.id,
        HostCollectiveId: ofico.id,
        hostCurrency: 'USD',
        hostCurrencyFxRate: 1.141161,
        amountInHostCurrency: 11412,
        netAmountInCollectiveCurrency: 10000,
        platformFeeInHostCurrency: 0,
        hostFeeInHostCurrency: 0,
        paymentProcessorFeeInHostCurrency: 0,
      });

      // DEBIT/CREDIT Platform Tip Debt: ocInc owes platformCollective
      await fakeTransaction({
        ...commonData,
        type: 'DEBIT',
        kind: TransactionKind.PLATFORM_TIP_DEBT,
        isDebt: true,
        description: 'Platform Tip collected for the Open Collective platform',
        amount: -10000,
        currency: 'EUR',
        CollectiveId: ofico.id,
        CreatedByUserId: null,
        FromCollectiveId: recipientHost.id,
        HostCollectiveId: ofico.id,
        hostCurrency: 'USD',
        hostCurrencyFxRate: 1.141161,
        amountInHostCurrency: -11412,
        netAmountInCollectiveCurrency: -10000,
        platformFeeInHostCurrency: 0,
        hostFeeInHostCurrency: 0,
        paymentProcessorFeeInHostCurrency: 0,
      });
      await fakeTransaction({
        ...commonData,
        type: 'CREDIT',
        kind: TransactionKind.PLATFORM_TIP_DEBT,
        isDebt: true,
        description: 'Platform Tip collected for the Open Collective platform',
        amount: 10000,
        currency: 'EUR',
        CollectiveId: recipientHost.id,
        CreatedByUserId: null,
        FromCollectiveId: ofico.id,
        HostCollectiveId: recipientHost.id,
        hostCurrency: 'EUR',
        hostCurrencyFxRate: 1,
        amountInHostCurrency: 10000,
        netAmountInCollectiveCurrency: 10000,
        platformFeeInHostCurrency: 0,
        hostFeeInHostCurrency: 0,
        paymentProcessorFeeInHostCurrency: 0,
      });

      // DEBIT/CREDIT Host Fee: recipientCollective -> recipientHost
      await fakeTransaction({
        ...commonData,
        type: 'DEBIT',
        kind: TransactionKind.HOST_FEE,
        description: 'Host Fee',
        amount: -8000,
        currency: 'EUR',
        CollectiveId: recipientCollective.id,
        CreatedByUserId: null,
        FromCollectiveId: recipientHost.id,
        HostCollectiveId: recipientHost.id,
        hostCurrency: 'EUR',
        hostCurrencyFxRate: 1,
        amountInHostCurrency: -8000,
        netAmountInCollectiveCurrency: -8000,
        platformFeeInHostCurrency: 0,
        hostFeeInHostCurrency: 0,
        paymentProcessorFeeInHostCurrency: 0,
      });
      await fakeTransaction({
        ...commonData,
        type: 'CREDIT',
        kind: TransactionKind.HOST_FEE,
        description: 'Host Fee',
        amount: 8000,
        currency: 'EUR',
        CollectiveId: recipientHost.id,
        CreatedByUserId: null,
        FromCollectiveId: recipientCollective.id,
        HostCollectiveId: recipientHost.id,
        hostCurrency: 'EUR',
        hostCurrencyFxRate: 1,
        amountInHostCurrency: 8000,
        netAmountInCollectiveCurrency: 8000,
        platformFeeInHostCurrency: 0,
        hostFeeInHostCurrency: 0,
        paymentProcessorFeeInHostCurrency: 0,
      });

      // DEBIT/CREDIT Payment Processor Fee: recipientCollective -> stripeFeesCollective
      await fakeTransaction({
        ...commonData,
        type: 'DEBIT',
        kind: TransactionKind.PAYMENT_PROCESSOR_FEE,
        description: 'Stripe payment processor fee',
        amount: -3600,
        currency: 'EUR',
        CollectiveId: recipientCollective.id,
        CreatedByUserId: null,
        FromCollectiveId: stripeFeesCollective.id,
        HostCollectiveId: recipientHost.id,
        hostCurrency: 'EUR',
        hostCurrencyFxRate: 1,
        amountInHostCurrency: -3600,
        netAmountInCollectiveCurrency: -3600,
        platformFeeInHostCurrency: 0,
        hostFeeInHostCurrency: 0,
        paymentProcessorFeeInHostCurrency: 0,
      });
      await fakeTransaction({
        ...commonData,
        type: 'CREDIT',
        kind: TransactionKind.PAYMENT_PROCESSOR_FEE,
        description: 'Stripe payment processor fee',
        amount: 3600,
        currency: 'EUR',
        CollectiveId: stripeFeesCollective.id,
        CreatedByUserId: null,
        FromCollectiveId: recipientCollective.id,
        HostCollectiveId: null,
        hostCurrency: 'EUR',
        hostCurrencyFxRate: 1,
        amountInHostCurrency: 3600,
        netAmountInCollectiveCurrency: 3600,
        platformFeeInHostCurrency: 0,
        hostFeeInHostCurrency: 0,
        paymentProcessorFeeInHostCurrency: 0,
      });

      // DEBIT/CREDIT Contribution: giverCollective -> recipientCollective
      await fakeTransaction({
        ...commonData,
        type: 'DEBIT',
        kind: TransactionKind.CONTRIBUTION,
        description: 'Monthly financial contribution to Recipient Collective (Partner)',
        amount: -100000,
        currency: 'EUR',
        CollectiveId: giverCollective.id,
        CreatedByUserId: contributor.id,
        FromCollectiveId: recipientCollective.id,
        HostCollectiveId: null,
        hostCurrency: 'EUR',
        hostCurrencyFxRate: 1,
        amountInHostCurrency: -100000,
        netAmountInCollectiveCurrency: -100000,
        platformFeeInHostCurrency: 0,
        hostFeeInHostCurrency: 0,
        paymentProcessorFeeInHostCurrency: 0,
      });
      const contributionCredit = await fakeTransaction({
        ...commonData,
        type: 'CREDIT',
        kind: TransactionKind.CONTRIBUTION,
        description: 'Monthly financial contribution to Recipient Collective (Partner)',
        amount: 100000,
        currency: 'EUR',
        CollectiveId: recipientCollective.id,
        CreatedByUserId: contributor.id,
        FromCollectiveId: giverCollective.id,
        HostCollectiveId: recipientHost.id,
        hostCurrency: 'EUR',
        hostCurrencyFxRate: 1,
        amountInHostCurrency: 100000,
        netAmountInCollectiveCurrency: 100000,
        platformFeeInHostCurrency: 0,
        hostFeeInHostCurrency: 0,
        paymentProcessorFeeInHostCurrency: 0,
      });

      const result = await graphqlQueryV2(
        refundTransactionMutation,
        { transaction: { legacyId: contributionCredit.id } },
        recipientHostAdmin,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.refundTransaction.id).to.exist;

      const orderTransactions = await models.Transaction.findAll({
        where: {
          OrderId: order.id,
        },
        order: [['id', 'ASC']],
      });

      await snapshotTransactionsForRefund(orderTransactions);
    });

    it('records a Stripe refund only once when two refunds of the same transaction run at the same time', async () => {
      const stripeCollective = await fakeCollective();
      await stripeCollective.host!.addUserWithRole(hostAdminUser, 'ADMIN');
      await hostAdminUser.populateRoles();
      await models.ConnectedAccount.create({
        service: 'stripe',
        token: 'abc',
        CollectiveId: stripeCollective.host!.id,
        username: 'stripeAccount',
      });
      let order = await fakeOrder({ CollectiveId: stripeCollective.id, totalAmount: stripeMocks.balance.amount });
      order = await order.setPaymentMethod({ token: STRIPE_TOKEN });
      await executeOrder(randomUser, order);
      const transaction = (await models.Transaction.findOne({
        where: { OrderId: order.id, type: 'CREDIT', kind: 'CONTRIBUTION' },
      }))!;

      // The collective cannot cover the processor fee, so the host admin skips the balance check
      const variables = { transaction: { legacyId: transaction.id }, ignoreBalanceCheck: true };
      const results = await Promise.all([
        graphqlQueryV2(refundTransactionMutation, variables, hostAdminUser),
        graphqlQueryV2(refundTransactionMutation, variables, hostAdminUser),
      ]);

      expect(results.filter(r => !r.errors)).to.have.length(1);
      const refunds = await models.Transaction.findAll({
        where: { OrderId: order.id, kind: 'CONTRIBUTION', isRefund: true },
      });
      expect(refunds).to.have.length(2); // One CREDIT and one DEBIT
    });

    describe('for the admins of the collective that received the contribution', () => {
      let account: Collective, credit: Transaction;

      const refund = (user: User) =>
        graphqlQueryV2(refundTransactionMutation, { transaction: { legacyId: credit.id } }, user);

      beforeEach(async () => {
        account = await fakeCollective({ HostCollectiveId: collective.HostCollectiveId });
        await account.addUserWithRole(collectiveAdminUser, 'ADMIN');
        await collectiveAdminUser.populateRoles();
        let order = await fakeOrder({ CollectiveId: account.id, totalAmount: stripeMocks.balance.amount });
        order = await order.setPaymentMethod({ token: STRIPE_TOKEN });
        await executeOrder(randomUser, order);
        credit = (await models.Transaction.findOne({
          where: { OrderId: order.id, type: TransactionTypes.CREDIT, kind: TransactionKind.CONTRIBUTION },
        }))!;
        (stripe.refunds.create as SinonStub).resetHistory();
      });

      [ExpenseStatus.SCHEDULED_FOR_PAYMENT, ExpenseStatus.PROCESSING].forEach(status => {
        it(`only the host can refund with the funds of an expense that is ${status}`, async () => {
          const amount = await account.getBalance();
          await fakeExpense({ CollectiveId: account.id, status, amount, currency: account.currency });

          const result = await refund(collectiveAdminUser);
          expect(result.errors?.[0].message).to.equal('Not enough funds to refund this transaction');
          expect(stripe.refunds.create).to.not.have.been.called;

          expect((await refund(hostAdminUser)).errors).to.not.exist;
          expect(stripe.refunds.create).to.have.been.calledOnce;
        });
      });

      it('can refund when the balance also covers the expenses being paid', async () => {
        const amount = 5000;
        await fakeExpense({
          CollectiveId: account.id,
          status: ExpenseStatus.PROCESSING,
          amount,
          currency: account.currency,
        });
        await fakeTransaction({ CollectiveId: account.id, HostCollectiveId: account.HostCollectiveId, amount });

        expect((await refund(collectiveAdminUser)).errors).to.not.exist;
        expect(stripe.refunds.create).to.have.been.calledOnce;
      });

      it('only the host can refund the contributions to a frozen account', async () => {
        await account.freeze('Please contact us', false);

        const result = await refund(collectiveAdminUser);
        expect(result.errors?.[0].message).to.equal('Cannot refund this transaction');
        expect(stripe.refunds.create).to.not.have.been.called;

        expect((await refund(hostAdminUser)).errors).to.not.exist;
        expect(stripe.refunds.create).to.have.been.calledOnce;
      });
    });

    describe('when accounts change host', () => {
      let hostA: Collective, hostB: Collective, hostAAdmin: User, hostBAdmin: User;

      const fakeManualCredit = async (CollectiveId: number, FromCollectiveId: number, kind: TransactionKind) => {
        const order = await fakeOrder({ CollectiveId, FromCollectiveId, totalAmount: 10000, PaymentMethodId: null });
        const collective = (await models.Collective.findByPk(CollectiveId))!;
        return fakeTransaction(
          {
            CollectiveId,
            FromCollectiveId,
            HostCollectiveId: collective.HostCollectiveId,
            OrderId: order.id,
            PaymentMethodId: null,
            amount: 10000,
            kind,
          },
          { createDoubleEntry: true },
        );
      };

      const moveToHost = async (account, host, hostAdmin) => {
        await account.changeHost(null);
        await account.changeHost(host.id, hostAdmin, { shouldAutomaticallyApprove: true });
      };

      const refund = (transaction, user, ignoreBalanceCheck = false) =>
        graphqlQueryV2(
          refundTransactionMutation,
          { transaction: { legacyId: transaction.id }, ignoreBalanceCheck },
          user,
        );

      beforeEach(async () => {
        hostAAdmin = await fakeUser();
        hostBAdmin = await fakeUser();
        hostA = await fakeActiveHost({ admin: hostAAdmin });
        hostB = await fakeActiveHost({ admin: hostBAdmin });
      });

      it('refunds added funds as admin of the current host', async () => {
        const collective = await fakeCollective({ HostCollectiveId: hostA.id });
        const credit = await fakeManualCredit(collective.id, hostA.id, TransactionKind.ADDED_FUNDS);
        const result = await refund(credit, hostAAdmin);
        expect(result.errors).to.not.exist;
        await credit.reload();
        expect(credit.RefundTransactionId).to.exist;
      });

      it('former host admins cannot refund the transactions of an account that moved to another host', async () => {
        const collective = await fakeCollective({ HostCollectiveId: hostA.id });
        const credit = await fakeManualCredit(collective.id, hostA.id, TransactionKind.ADDED_FUNDS);
        await fakeTransaction({
          CollectiveId: collective.id,
          HostCollectiveId: hostA.id,
          kind: TransactionKind.EXPENSE,
          amount: -10000,
        });
        await moveToHost(collective, hostB, hostBAdmin);

        for (const user of [hostAAdmin, hostBAdmin]) {
          const result = await refund(credit, user, true);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal('Cannot refund this transaction');
        }

        await credit.reload();
        expect(credit.RefundTransactionId).to.be.null;
        expect(await collective.getBalance()).to.equal(0);
      });

      it('host admins cannot refund a contribution from an account that moved to another host', async () => {
        const fund = await fakeCollective({ type: CollectiveType.FUND, HostCollectiveId: hostA.id });
        const collective = await fakeCollective({ HostCollectiveId: hostA.id });
        await fakeTransaction(
          { CollectiveId: fund.id, HostCollectiveId: hostA.id, amount: 10000, kind: TransactionKind.ADDED_FUNDS },
          { createDoubleEntry: true },
        );
        const credit = await fakeManualCredit(collective.id, fund.id, TransactionKind.CONTRIBUTION);
        expect(await fund.getBalance()).to.equal(0);
        await moveToHost(fund, hostB, hostBAdmin);

        const result = await refund(credit, hostAAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal('Cannot refund this transaction');
        expect(await fund.getBalance()).to.equal(0);
      });
    });
  });

  describe('rejectTransaction', () => {
    const rejectTransactionMutation = gql`
      mutation RejectTransaction($transaction: TransactionReferenceInput!, $message: String) {
        rejectTransaction(transaction: $transaction, message: $message) {
          id
        }
      }
    `;

    it('should not refund the transaction if it has already been refunded but not rejected', async () => {
      await graphqlQueryV2(
        rejectTransactionMutation,
        {
          transaction: { legacyId: transaction1!.id },
        },
        collectiveAdminUser,
      );

      expect(refundTransactionSpy.notCalled).to.be.true;
    });

    it('does not allow random user to reject', async () => {
      const result = await graphqlQueryV2(
        rejectTransactionMutation,
        {
          transaction: { legacyId: transaction2!.id },
        },
        randomUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Cannot reject this transaction/);
    });

    it('rejects the transaction', async () => {
      // Add funds to the collective
      await fakeTransaction({
        ...pick(transaction1, ['CollectiveId', 'HostCollectiveId', 'amount', 'amountInHostCurrency', 'currency']),
        kind: TransactionKind.ADDED_FUNDS,
      });
      const message = 'We do not want your contribution';
      const result = await graphqlQueryV2(
        rejectTransactionMutation,
        {
          transaction: { legacyId: transaction2!.id },
          message,
        },
        hostAdminUser,
      );

      const updatedOrder = (await models.Order.findOne({
        where: { id: order2.id },
      }))!;

      const memberships = await models.Member.findOne({
        where: {
          MemberCollectiveId: transaction2!.FromCollectiveId,
          CollectiveId: transaction2!.CollectiveId,
          role: 'BACKER',
        },
      });

      await utils.waitForCondition(() => sendEmailSpy.calledWith('contribution.rejected'));

      expect(result.errors).to.not.exist;
      expect(result.data.rejectTransaction.id).to.exist;
      expect(sendEmailSpy.calledWith('contribution.rejected')).to.be.true;
      expect(updatedOrder.status).to.eq('REJECTED');
      expect(memberships).to.be.null;
    });

    it('removes the attendee when rejecting a ticket', async () => {
      const { order, transaction, countAttendees } = await fakePaidTicket();
      const result = await graphqlQueryV2(
        rejectTransactionMutation,
        { transaction: { legacyId: transaction.id } },
        hostAdminUser,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      await order.reload();
      expect(order.status).to.eq(OrderStatuses.REJECTED);
      expect(await countAttendees()).to.eq(0);
    });

    it('accepts a message with characters that cannot be stored', async () => {
      const result = await graphqlQueryV2(
        rejectTransactionMutation,
        { transaction: { legacyId: transaction2!.id }, message: 'No\0 thank you \ud83d' },
        hostAdminUser,
      );
      expect(result.errors).to.not.exist;

      const activity = (await models.Activity.findOne({
        where: { type: activities.CONTRIBUTION_REJECTED, OrderId: order2.id },
        order: [['id', 'DESC']],
      }))!;
      expect(activity.data.rejectionReason).to.equal('No thank you \ufffd');
    });
  });
});

describe('refundTransaction legacy tests', () => {
  // The tests here are a portage of what we had in `test/server/graphql/v1/refundTransaction.test.js`
  // They're not set up with the best practices but are still important to keep, so we've isolated them
  // in this describe block.

  /* eslint-disable camelcase */
  function initStripeNock({ amount, fee, fee_details, net }) {
    const refund = {
      id: 're_1Bvu79LzdXg9xKNSFNBqv7Jn',
      amount,
      balance_transaction: 'txn_1Bvu79LzdXg9xKNSWEVCLSUu',
    };

    nock('https://api.stripe.com:443').post('/v1/refunds').reply(200, refund);

    nock('https://api.stripe.com:443').get('/v1/balance_transactions/txn_1Bvu79LzdXg9xKNSWEVCLSUu').reply(200, {
      id: 'txn_1Bvu79LzdXg9xKNSWEVCLSUu',
      amount,
      fee,
      fee_details,
      net,
    });

    nock('https://api.stripe.com:443')
      .get('/v1/charges/ch_1Bs9ECBYycQg1OMfGIYoPFvk')
      .reply(200, {
        id: 'ch_1Bs9ECBYycQg1OMfGIYoPFvk',
        amount,
        fee,
        fee_details,
        refunds: {
          object: 'list',
          data: [refund],
        },
      });
  }
  /* eslint-enable camelcase */

  async function setupTestObjects(currency: SupportedCurrency = 'USD') {
    const user = await models.User.createUserWithCollective(utils.data('user1'));
    const host = await models.User.createUserWithCollective(utils.data('host1'));
    const collective = await models.Collective.create(utils.data('collective1'));
    await collective.addHost(host.collective, host);
    const tier = await models.Tier.create({ ...utils.data('tier1'), CollectiveId: collective.id });
    const paymentMethod = await models.PaymentMethod.create(utils.data('paymentMethod2'));
    await models.ConnectedAccount.create({
      service: 'stripe',
      token: 'sk_test_XOFJ9lGbErcK5akcfdYM1D7j',
      username: 'acct_198T7jD8MNtzsDcg',
      CollectiveId: host.id,
    });
    const order = await models.Order.create({
      description: 'Donation',
      totalAmount: 500000,
      currency: currency,
      TierId: tier.id,
      CreatedByUserId: user.id,
      FromCollectiveId: user.CollectiveId,
      CollectiveId: collective.id,
      taxAmount: 7500,
      PaymentMethodId: paymentMethod.id,
    });
    /* eslint-disable camelcase */
    const charge = {
      id: 'ch_1Bs9ECBYycQg1OMfGIYoPFvk',
      object: 'charge',
      amount: 500000,
      amount_refunded: 0,
      application: 'ca_68FQ4jN0XMVhxpnk6gAptwvx90S9VYXF',
      application_fee: 'fee_1Bs9EEBYycQg1OMfdtHLPqEr',
      balance_transaction: 'txn_1Bs9EEBYycQg1OMfTR33Y5Xr',
      captured: true,
      created: 1517834264,
      currency: currency,
      customer: 'cus_9sKDFZkPwuFAF8',
    } as Stripe.Charge;
    const balanceTransaction = {
      id: 'txn_1Bs9EEBYycQg1OMfTR33Y5Xr',
      object: 'balance_transaction',
      amount: convertToStripeAmount(currency, 500000),
      currency: currency,
      fee: convertToStripeAmount(currency, 42500),
      fee_details: [
        { amount: convertToStripeAmount(currency, 17500), currency: currency, type: 'stripe_fee' },
        { amount: convertToStripeAmount(currency, 25000), currency: currency, type: 'application_fee' },
      ],
      net: convertToStripeAmount(currency, 457500),
      status: 'pending',
      type: 'charge',
    } as Stripe.BalanceTransaction;
    /* eslint-enable camelcase */
    const fees = extractFees(balanceTransaction, balanceTransaction.currency);
    const transactionPayload = {
      CreatedByUserId: user.id,
      FromCollectiveId: user.CollectiveId,
      CollectiveId: collective.id,
      PaymentMethodId: paymentMethod.id,
      type: TransactionTypes.CREDIT,
      OrderId: order.id,
      amount: order.totalAmount,
      taxAmount: order.taxAmount,
      currency: order.currency,
      hostCurrency: balanceTransaction.currency as SupportedCurrency,
      amountInHostCurrency: convertFromStripeAmount(balanceTransaction.currency, balanceTransaction.amount),
      hostCurrencyFxRate:
        order.totalAmount / convertFromStripeAmount(balanceTransaction.currency, balanceTransaction.amount),
      hostFeeInHostCurrency: calcFee(
        convertFromStripeAmount(balanceTransaction.currency, balanceTransaction.amount),
        collective.hostFeePercent,
        balanceTransaction.currency as SupportedCurrency,
      ),
      platformFeeInHostCurrency: fees.applicationFee,
      paymentProcessorFeeInHostCurrency: fees.stripeFee,
      description: order.description,
      data: { charge, balanceTransaction },
    };
    const transaction = await models.Transaction.createFromContributionPayload(transactionPayload);
    await fakeTransaction({
      ...pick(transaction, ['CollectiveId', 'HostCollectiveId']),
      amount: 100000,
      amountInHostCurrency: 100000,
      kind: TransactionKind.ADDED_FUNDS,
    });
    return { user, host, collective, tier, paymentMethod, order, transaction };
  }

  beforeEach(async () => {
    await utils.resetTestDB();
  });

  afterEach(nock.cleanAll);

  /* Stripe will fully refund the processing fee for accounts created
   * prior to 09/17/17. The refunded fee can be seen in the balance
   * transaction call right after a refund.  The nock output isn't
   * complete but we really don't use the other fields retrieved from
   * Stripe. */
  describe('Stripe Transaction - for hosts created before September 17th 2017', () => {
    beforeEach(() =>
      initStripeNock({
        amount: -500000,
        fee: -17500,
        fee_details: [{ amount: -17500, type: 'stripe_fee' }], // eslint-disable-line camelcase
        net: -482500,
      }),
    );

    it('should create negative transactions with all the fees refunded', async () => {
      // Given that we create a user, host, collective, tier,
      // paymentMethod, an order and a transaction
      const { user, collective, host, transaction } = await setupTestObjects();

      // Balance pre-refund
      expect(await collective.getBalance()).to.eq(500000);

      // When the above transaction is refunded
      const result = await graphqlQueryV2(
        refundTransactionMutation,
        { transaction: { legacyId: transaction.id } },
        host,
      );

      // Then there should be no errors
      if (result.errors) {
        throw result.errors;
      }

      // And then all the transactions with that same order id are
      // retrieved.
      const allTransactions = await models.Transaction.findAll({
        order: [['id', 'ASC']],
        where: { OrderId: transaction.OrderId },
      });

      // Snapshot
      await snapshotTransactionsForRefund(allTransactions);

      // Collective balance should go back to 0
      expect(await collective.getBalance()).to.eq(100000);

      // And two new transactions should be created in the
      // database. This only makes sense in an empty database. For
      // order with subscriptions we'd probably find more than 4
      expect(allTransactions.length).to.equal(10);

      // And then the transaction created for the refund operation
      // should decrement all the fees in the CREDIT from collective
      // to user.
      const allContributions = allTransactions.filter(t => t.kind === 'CONTRIBUTION');
      const [tr1, tr2, tr3, tr4] = allContributions;
      const refunds = allTransactions.filter(t => t.isRefund);
      const processorFeeRefund = refunds.find(t => t.kind === 'PAYMENT_PROCESSOR_COVER' && t.type === 'CREDIT')!;
      const hostFeeRefund = refunds.find(t => t.kind === 'HOST_FEE' && t.type === 'CREDIT');

      // 1. User Ledger
      expect(tr1.type).to.equal('DEBIT');
      expect(tr1.FromCollectiveId).to.equal(collective.id);
      expect(tr1.CollectiveId).to.equal(user.CollectiveId);
      expect(tr1.amount).to.equal(-450000);
      expect(tr1.taxAmount).to.equal(-7500);
      expect(tr1.amountInHostCurrency).to.equal(-450000);
      expect(tr1.platformFeeInHostCurrency).to.equal(-25000);
      expect(tr1.hostFeeInHostCurrency).to.equal(0);
      expect(tr1.paymentProcessorFeeInHostCurrency).to.equal(-17500);
      expect(tr1.netAmountInCollectiveCurrency).to.equal(-500000);
      expect(tr1.RefundTransactionId).to.equal(tr4.id);

      // 2. Collective Ledger
      expect(tr2.type).to.equal('CREDIT');
      expect(tr2.FromCollectiveId).to.equal(user.CollectiveId);
      expect(tr2.CollectiveId).to.equal(collective.id);
      expect(tr2.amount).to.equal(500000);
      expect(tr2.taxAmount).to.equal(-7500);
      expect(tr2.amountInHostCurrency).to.equal(500000);
      expect(tr2.platformFeeInHostCurrency).to.equal(-25000);
      expect(tr2.hostFeeInHostCurrency).to.equal(0);
      expect(tr2.paymentProcessorFeeInHostCurrency).to.equal(-17500);
      expect(tr2.netAmountInCollectiveCurrency).to.equal(450000);
      expect(tr2.RefundTransactionId).to.equal(tr3.id);

      // 3. Refund Collective Ledger
      expect(tr3.type).to.equal('DEBIT');
      expect(tr3.FromCollectiveId).to.equal(user.CollectiveId);
      expect(tr3.CollectiveId).to.equal(collective.id);
      expect(tr3.platformFeeInHostCurrency).to.equal(25000);
      expect(tr3.hostFeeInHostCurrency).to.equal(0);
      expect(tr3.paymentProcessorFeeInHostCurrency).to.equal(0);
      expect(tr3.amount).to.equal(-500000);
      expect(tr3.taxAmount).to.equal(7500);
      expect(tr3.amountInHostCurrency).to.equal(-500000);
      expect(tr3.netAmountInCollectiveCurrency).to.equal(-467500);
      expect(tr3.RefundTransactionId).to.equal(tr2.id);
      expect(processorFeeRefund).to.exist;
      expect(processorFeeRefund.amount).to.eq(17500);
      expect(processorFeeRefund.FromCollectiveId).to.eq(host.id);
      expect(processorFeeRefund.CollectiveId).to.eq(collective.id);
      expect(hostFeeRefund).to.exist;

      // 4. Refund User Ledger
      expect(tr4.type).to.equal('CREDIT');
      expect(tr4.FromCollectiveId).to.equal(collective.id);
      expect(tr4.CollectiveId).to.equal(user.CollectiveId);
      expect(tr4.platformFeeInHostCurrency).to.equal(25000);
      expect(tr4.hostFeeInHostCurrency).to.equal(0);
      expect(tr4.paymentProcessorFeeInHostCurrency).to.equal(0);
      expect(tr4.netAmountInCollectiveCurrency).to.equal(500000);
      expect(tr4.amount).to.equal(467500);
      expect(tr4.taxAmount).to.equal(7500);
      expect(tr4.amountInHostCurrency).to.equal(467500);
      expect(tr4.RefundTransactionId).to.equal(tr1.id);
    });
  }); /* describe("Stripe Transaction - for hosts created before September 17th 2017") */

  /* Stripe will not refund the processing fee for accounts created
   * after 09/17/17. The refunded fee will not appear in the balance
   * transaction call right after a refund.  The nock output isn't
   * complete but we really don't use the other fields retrieved from
   * Stripe. */
  describe('Stripe Transaction - for hosts created after September 17th 2017', () => {
    // eslint-disable-next-line camelcase
    beforeEach(() => initStripeNock({ amount: -500000, fee: 0, fee_details: [], net: -500000 }));

    async function handleRefundTransaction(transaction, host, collective, user) {
      // When the above transaction is refunded
      const result = await graphqlQueryV2(
        refundTransactionMutation,
        { transaction: { legacyId: transaction.id } },
        host,
      );

      // Then there should be no errors
      if (result.errors) {
        throw result.errors;
      }

      // And then the returned value should match the transaction
      // passed to the mutation
      expect(result.data.refundTransaction.legacyId).to.equal(transaction.id);

      // And then all the transactions with that same order id are
      // retrieved.
      const allTransactions = await models.Transaction.findAll({
        where: { OrderId: transaction.OrderId },
        order: [['id', 'ASC']],
      });

      // Snapshot
      await snapshotTransactionsForRefund(allTransactions);

      // And two new transactions should be created in the
      // database.  This only makes sense in an empty database. For
      // order with subscriptions we'd probably find more than 4
      expect(allTransactions.length).to.equal(10);

      const allContributions = allTransactions.filter(t => t.kind === 'CONTRIBUTION');
      expect(allContributions.length).to.equal(4);

      // And then the transaction created for the refund operation
      // should decrement all the fees in the CREDIT from collective
      // to user.
      const [tr1, tr2, tr3, tr4] = allContributions;

      // 1. User Ledger
      expect(tr1.type).to.equal('DEBIT');
      expect(tr1.FromCollectiveId).to.equal(collective.id);
      expect(tr1.CollectiveId).to.equal(user.CollectiveId);
      expect(tr1.amount).to.equal(-450000);
      expect(tr1.taxAmount).to.equal(-7500);
      expect(tr1.amountInHostCurrency).to.equal(-450000);
      expect(tr1.platformFeeInHostCurrency).to.equal(-25000);
      expect(tr1.hostFeeInHostCurrency).to.equal(0);
      expect(tr1.paymentProcessorFeeInHostCurrency).to.equal(-17500);
      expect(tr1.netAmountInCollectiveCurrency).to.equal(-500000);
      expect(tr1.RefundTransactionId).to.equal(tr4.id);

      // 2. Collective Ledger
      expect(tr2.type).to.equal('CREDIT');
      expect(tr2.FromCollectiveId).to.equal(user.CollectiveId);
      expect(tr2.CollectiveId).to.equal(collective.id);
      expect(tr2.amount).to.equal(500000);
      expect(tr2.taxAmount).to.equal(-7500);
      expect(tr2.amountInHostCurrency).to.equal(500000);
      expect(tr2.platformFeeInHostCurrency).to.equal(-25000);
      expect(tr2.hostFeeInHostCurrency).to.equal(0);
      expect(tr2.paymentProcessorFeeInHostCurrency).to.equal(-17500);
      expect(tr2.netAmountInCollectiveCurrency).to.equal(450000);
      expect(tr2.RefundTransactionId).to.equal(tr3.id);

      // 3. Refund Collective Ledger
      expect(tr3.type).to.equal('DEBIT');
      expect(tr3.FromCollectiveId).to.equal(user.CollectiveId);
      expect(tr3.CollectiveId).to.equal(collective.id);
      expect(tr3.platformFeeInHostCurrency).to.equal(25000);
      expect(tr3.hostFeeInHostCurrency).to.equal(0);
      expect(tr3.paymentProcessorFeeInHostCurrency).to.equal(0);
      expect(tr3.amount).to.equal(-500000);
      expect(tr3.taxAmount).to.equal(7500);
      expect(tr3.amountInHostCurrency).to.equal(-500000);
      expect(tr3.netAmountInCollectiveCurrency).to.equal(-467500);
      expect(tr3.RefundTransactionId).to.equal(tr2.id);

      // 4. Refund User Ledger
      expect(tr4.type).to.equal('CREDIT');
      expect(tr4.FromCollectiveId).to.equal(collective.id);
      expect(tr4.CollectiveId).to.equal(user.CollectiveId);
      expect(tr4.platformFeeInHostCurrency).to.equal(25000);
      expect(tr4.hostFeeInHostCurrency).to.equal(0);
      expect(tr4.paymentProcessorFeeInHostCurrency).to.equal(0);
      expect(tr4.amount).to.equal(467500);
      expect(tr4.taxAmount).to.equal(7500);
      expect(tr4.amountInHostCurrency).to.equal(467500);
      expect(tr4.netAmountInCollectiveCurrency).to.equal(500000);
      expect(tr4.RefundTransactionId).to.equal(tr1.id);
    }

    it('should create negative transactions without the stripe fee being refunded', async () => {
      // Given that we create a user, host, collective, tier,

      // paymentMethod, an order and a transaction
      const { user, collective, host, transaction } = await setupTestObjects();

      await handleRefundTransaction(transaction, host, collective, user);
    });

    it('should be able to refund a stripe transaction with zero decimal currencies', async () => {
      // Given that we create a user, host, collective, tier,
      // paymentMethod, an order and a transaction
      const { user, collective, host, transaction } = await setupTestObjects('JPY');

      await handleRefundTransaction(transaction, host, collective, user);
    });
  }); /* describe("Stripe Transaction - for hosts created after September 17th 2017") */
});
