import { expect } from 'chai';
import config from 'config';
import { get, set, uniq } from 'lodash';
import { v4 as uuid } from 'uuid';

import { roles } from '../../../../../server/constants';
import { TransactionKind } from '../../../../../server/constants/transaction-kind';
import { TransactionTypes } from '../../../../../server/constants/transactions';
import { createRefundTransaction } from '../../../../../server/lib/payments';
import { createTransactionsFromPaidExpense } from '../../../../../server/lib/transactions';
import models, { Expense, User } from '../../../../../server/models';
import { MERCHANT_ID_PATHS } from '../../../../../server/models/Transaction';
import {
  fakeActiveHost,
  fakeCollective,
  fakeExpense,
  fakeOrder,
  fakeOrganization,
  fakePrivateOrganization,
  fakeTransaction,
  fakeUser,
  randStr,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB, seedDefaultVendors } from '../../../../utils';

describe('Transaction', () => {
  let expense: Expense, hostAdmin: User;
  const originalSeparatePaymentProcessorFees = config.ledger.separatePaymentProcessorFees;

  before(async () => {
    config.ledger.separatePaymentProcessorFees = true;
    await resetTestDB({ groupedTruncate: false });
    await seedDefaultVendors();
  });
  after(() => {
    config.ledger.separatePaymentProcessorFees = originalSeparatePaymentProcessorFees;
  });

  /** The `transactions` query requires an account: scope it to every account involved in the expense's transactions */
  const getExpenseQueryVariables = async () => {
    const transactions = await models.Transaction.findAll({
      where: { ExpenseId: expense.id },
      attributes: ['CollectiveId'],
    });
    const accounts = uniq(transactions.map(transaction => transaction.CollectiveId)).map(legacyId => ({ legacyId }));
    return { legacyExpenseId: expense.id, accounts };
  };

  beforeEach(async () => {
    hostAdmin = await fakeUser();
    expense = await fakeExpense({ amount: 10000, status: 'PAID' });
    await expense.collective.host.addUserWithRole(hostAdmin, roles.ADMIN);

    await createTransactionsFromPaidExpense(
      expense.collective.host,
      expense,
      {
        hostFeeInHostCurrency: 0,
        platformFeeInHostCurrency: 0,
        paymentProcessorFeeInHostCurrency: -390,
      },
      1,
    );

    const transaction = await models.Transaction.findOne({
      where: {
        ExpenseId: expense.id,
        RefundTransactionId: null,
        kind: 'EXPENSE',
        isRefund: false,
      },
      include: [{ model: models.Expense }],
    });
    await createRefundTransaction(transaction, 390, null, hostAdmin);
  });

  it('returns the transaction uuid as the permissions id', async () => {
    const query = `
      query Transactions($legacyExpenseId: Int!, $accounts: [AccountReferenceInput!]) {
        transactions(expense: { legacyId: $legacyExpenseId }, account: $accounts) {
          nodes {
            id
            uuid
            permissions {
              id
            }
          }
        }
      }
    `;

    const result = await graphqlQueryV2(query, await getExpenseQueryVariables(), hostAdmin);
    result.errors && console.error(result.errors);
    expect(result.errors).to.not.exist;
    result.data.transactions.nodes.forEach(node => {
      expect(node.permissions.id).to.equal(node.uuid);
      expect(node.permissions.id).to.equal(node.id);
    });
  });

  it('should fetch the correct payment processor fee', async () => {
    const query = `
      query Transactions($legacyExpenseId: Int!, $accounts: [AccountReferenceInput!]) {
        transactions(expense: { legacyId: $legacyExpenseId }, account: $accounts) {
          nodes {
            id
            type
            kind
            isRefund
            fromAccount {
              slug
            }
            toAccount {
              slug
            }
            amountInHostCurrency {
              valueInCents
              currency
            }
            netAmountInHostCurrency(fetchPaymentProcessorFee: true) {
              valueInCents
              currency
            }
            paymentProcessorFee(fetchPaymentProcessorFee: true) {
              valueInCents
              currency
            }
          }
        }
      }
    `;

    const result = await graphqlQueryV2(query, await getExpenseQueryVariables(), hostAdmin);
    result.errors && console.error(result.errors);
    expect(result.errors).to.not.exist;
    expect(result.data.transactions.nodes).to.containSubset([
      // Original Transactions
      {
        kind: 'PAYMENT_PROCESSOR_FEE',
        type: 'CREDIT',
        amountInHostCurrency: { valueInCents: 390 },
        netAmountInHostCurrency: { valueInCents: 390 },
        paymentProcessorFee: { valueInCents: 0 },
        isRefund: false,
      },
      {
        kind: 'PAYMENT_PROCESSOR_FEE',
        type: 'DEBIT',
        amountInHostCurrency: { valueInCents: -390 },
        netAmountInHostCurrency: { valueInCents: -390 },
        paymentProcessorFee: { valueInCents: 0 },
        isRefund: false,
      },
      {
        kind: 'EXPENSE',
        type: 'CREDIT',
        amountInHostCurrency: { valueInCents: 10000 },
        netAmountInHostCurrency: { valueInCents: 10000 },
        paymentProcessorFee: { valueInCents: 0 },
        isRefund: false,
      },
      {
        kind: 'EXPENSE',
        type: 'DEBIT',
        amountInHostCurrency: { valueInCents: -10000 },
        netAmountInHostCurrency: { valueInCents: -10390 },
        paymentProcessorFee: { valueInCents: -390 },
        isRefund: false,
      },
      // Refund Transactions
      {
        kind: 'EXPENSE',
        type: 'DEBIT',
        amountInHostCurrency: { valueInCents: -10000 },
        paymentProcessorFee: { valueInCents: 0 },
        netAmountInHostCurrency: { valueInCents: -10000 },
        isRefund: true,
      },
      {
        kind: 'EXPENSE',
        type: 'CREDIT',
        amountInHostCurrency: { valueInCents: 10000 },
        paymentProcessorFee: { valueInCents: 390 },
        netAmountInHostCurrency: { valueInCents: 10390 },
        isRefund: true,
      },
      {
        kind: 'PAYMENT_PROCESSOR_FEE',
        type: 'CREDIT',
        amountInHostCurrency: { valueInCents: 390 },
        netAmountInHostCurrency: { valueInCents: 390 },
        paymentProcessorFee: { valueInCents: 0 },
        isRefund: true,
      },
      {
        kind: 'PAYMENT_PROCESSOR_FEE',
        type: 'DEBIT',
        amountInHostCurrency: { valueInCents: -390 },
        netAmountInHostCurrency: { valueInCents: -390 },
        paymentProcessorFee: { valueInCents: 0 },
        isRefund: true,
      },
    ]);
  });

  describe('merchantId', () => {
    MERCHANT_ID_PATHS.CONTRIBUTION.forEach(path =>
      it(`returns the merchantId of CONTRIBUTION path ${path}`, async () => {
        const data = {
          kind: TransactionKind.CONTRIBUTION,
          CollectiveId: expense.CollectiveId,
          HostCollectiveId: expense.collective.HostCollectiveId,
        };
        set(data, path, randStr('merchantId'));
        const transaction = await fakeTransaction(data, { createDoubleEntry: true });
        const query = `
            query Transaction($id: String!) {
              transaction(id: $id) {
                id
                legacyId
                merchantId
              }
            }
          `;
        const result = await graphqlQueryV2(query, { id: transaction.uuid }, hostAdmin);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.transaction.merchantId).to.equal(get(data, path));
      }),
    );

    MERCHANT_ID_PATHS.EXPENSE.forEach(path =>
      it(`returns the merchantId of EXPENSE path ${path}`, async () => {
        const data = {
          amount: -100,
          kind: TransactionKind.EXPENSE,
          type: TransactionTypes.DEBIT,
          CollectiveId: expense.CollectiveId,
          HostCollectiveId: expense.collective.HostCollectiveId,
        };
        set(data, path, randStr('merchantId'));
        const transaction = await fakeTransaction(data, { createDoubleEntry: true });
        const query = `
            query Transaction($id: String!) {
              transaction(id: $id) {
                id
                legacyId
                merchantId
              }
            }
          `;
        const result = await graphqlQueryV2(query, { id: transaction.uuid }, hostAdmin);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.transaction.merchantId).to.equal(get(data, path));
      }),
    );
  });

  describe('clearedAt', () => {
    it('should fetch clearedAt date', async () => {
      const transaction = await fakeTransaction(
        { amount: 1000, CollectiveId: expense.CollectiveId, clearedAt: new Date('2024-02-20T00:00:00Z') },
        { createDoubleEntry: true },
      );
      const query = `
      query Transaction($id: String!) {
        transaction(id: $id) {
          id
          legacyId
          clearedAt
          createdAt
        }
      }
    `;

      const result = await graphqlQueryV2(query, { id: transaction.uuid }, hostAdmin);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.transaction.clearedAt.toISOString()).to.equal('2024-02-20T00:00:00.000Z');
      expect(result.data.transaction.createdAt.toISOString()).to.not.equal('2024-02-20T00:00:00.000Z');
    });

    it('should default to createdAt if null', async () => {
      const transaction = await fakeTransaction(
        { amount: 1000, CollectiveId: expense.CollectiveId, clearedAt: null },
        { createDoubleEntry: true },
      );
      const query = `
      query Transaction($id: String!) {
        transaction(id: $id) {
          id
          legacyId
          clearedAt
          createdAt
        }
      }
    `;

      const result = await graphqlQueryV2(query, { id: transaction.uuid }, hostAdmin);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.transaction.clearedAt.toISOString()).to.equal(transaction.createdAt.toISOString());
    });
  });
});

describe('Transaction with private accounts', () => {
  let hostAdmin: User, collectiveAdmin: User, privateOrgAdmin: User, contributor: User, randomUser: User;
  let host, collective, privateOrg, privateCollective, tipRecipient, publicEmitter;
  let orderToPrivateCollective, orderToPublicCollective;

  before(async () => {
    hostAdmin = await fakeUser();
    collectiveAdmin = await fakeUser();
    privateOrgAdmin = await fakeUser();
    contributor = await fakeUser();
    randomUser = await fakeUser();
    host = await fakeActiveHost({ admin: hostAdmin });
    collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });
    privateOrg = await fakePrivateOrganization({ admin: privateOrgAdmin });
    privateCollective = await fakeCollective({ HostCollectiveId: host.id, isPrivate: true });
    tipRecipient = await fakeOrganization();
    publicEmitter = await fakeOrganization();

    // A contribution from the private organization to the public collective, with a host fee
    const orderFromPrivateOrg = await fakeOrder({
      CollectiveId: collective.id,
      FromCollectiveId: privateOrg.id,
      CreatedByUserId: privateOrgAdmin.id,
    });
    const group = { OrderId: orderFromPrivateOrg.id, TransactionGroup: uuid(), HostCollectiveId: host.id };
    await fakeTransaction({
      ...group,
      kind: TransactionKind.CONTRIBUTION,
      amount: 1000,
      CollectiveId: collective.id,
      FromCollectiveId: privateOrg.id,
    });
    await fakeTransaction({
      ...group,
      kind: TransactionKind.CONTRIBUTION,
      amount: -1000,
      CollectiveId: privateOrg.id,
      FromCollectiveId: collective.id,
      HostCollectiveId: null,
    });
    await fakeTransaction({
      ...group,
      kind: TransactionKind.HOST_FEE,
      amount: 100,
      CollectiveId: host.id,
      FromCollectiveId: collective.id,
    });
    await fakeTransaction({
      ...group,
      kind: TransactionKind.HOST_FEE,
      amount: -100,
      CollectiveId: collective.id,
      FromCollectiveId: host.id,
    });

    // Contributions from a public profile, with a tip: one to the private collective, one to the public collective
    orderToPrivateCollective = await fakeOrder({
      CollectiveId: privateCollective.id,
      FromCollectiveId: contributor.CollectiveId,
      CreatedByUserId: contributor.id,
    });
    orderToPublicCollective = await fakeOrder({
      CollectiveId: collective.id,
      FromCollectiveId: contributor.CollectiveId,
      CreatedByUserId: contributor.id,
    });
    for (const order of [orderToPrivateCollective, orderToPublicCollective]) {
      await fakeTransaction({
        OrderId: order.id,
        kind: TransactionKind.PLATFORM_TIP,
        amount: 150,
        CollectiveId: tipRecipient.id,
        FromCollectiveId: contributor.CollectiveId,
        HostCollectiveId: tipRecipient.id,
      });
    }

    // Contributions between public accounts made with gift cards
    for (const emitter of [privateOrg, publicEmitter]) {
      await fakeTransaction({
        kind: TransactionKind.CONTRIBUTION,
        amount: 2500,
        description: `Gift card from ${emitter.slug}`,
        CollectiveId: collective.id,
        FromCollectiveId: contributor.CollectiveId,
        HostCollectiveId: host.id,
        UsingGiftCardFromCollectiveId: emitter.id,
      });
    }
  });

  describe('relatedTransactions', () => {
    const relatedTransactionsQuery = `
      query Transactions($account: [AccountReferenceInput!]) {
        transactions(account: $account, kind: [HOST_FEE]) {
          nodes {
            id
            kind
            type
            relatedTransactions {
              id
              kind
              type
              account {
                id
                slug
              }
              oppositeAccount {
                id
                slug
              }
            }
          }
        }
      }
    `;

    const fetchHostFeeDebit = async (remoteUser: User | null) => {
      const variables = { account: [{ legacyId: collective.id }] };
      const result = await graphqlQueryV2(relatedTransactionsQuery, variables, remoteUser);
      expect(result.errors).to.not.exist;
      const hostFeeDebit = result.data.transactions.nodes.find(t => t.type === 'DEBIT');
      expect(hostFeeDebit).to.exist;
      return hostFeeDebit;
    };

    it('only includes the transactions between public accounts for people who cannot see the private account', async () => {
      for (const remoteUser of [null, randomUser]) {
        const hostFeeDebit = await fetchHostFeeDebit(remoteUser);
        const related = hostFeeDebit.relatedTransactions;
        expect(related.flatMap(t => [t.account?.slug, t.oppositeAccount?.slug])).to.not.include(privateOrg.slug);
        expect(related.map(t => `${t.kind} ${t.type}`)).to.deep.eq(['HOST_FEE CREDIT']);
      }
    });

    it('includes all the transactions for the admins of the private account and of the collective', async () => {
      for (const remoteUser of [privateOrgAdmin, collectiveAdmin]) {
        const hostFeeDebit = await fetchHostFeeDebit(remoteUser);
        expect(hostFeeDebit.relatedTransactions.map(t => `${t.kind} ${t.type}`)).to.have.members([
          'HOST_FEE CREDIT',
          'CONTRIBUTION CREDIT',
          'CONTRIBUTION DEBIT',
        ]);
      }
    });

    it('includes the transactions of their ledger for the host admins, with their counterparty', async () => {
      const hostFeeDebit = await fetchHostFeeDebit(hostAdmin);
      const related = hostFeeDebit.relatedTransactions;
      expect(related.map(t => `${t.kind} ${t.type}`)).to.have.members(['HOST_FEE CREDIT', 'CONTRIBUTION CREDIT']);
      const contributionCredit = related.find(t => t.kind === 'CONTRIBUTION');
      expect(contributionCredit.oppositeAccount.slug).to.eq(privateOrg.slug);
    });
  });

  describe('account and oppositeAccount', () => {
    const ledgerQuery = `
      query Transactions($host: AccountReferenceInput) {
        transactions(host: $host, kind: [CONTRIBUTION], type: CREDIT, limit: 100) {
          nodes {
            id
            account {
              id
              slug
            }
            oppositeAccount {
              id
              slug
            }
            fromAccount {
              id
              slug
            }
            toAccount {
              id
              slug
            }
          }
        }
      }
    `;

    it('host admins see the private counterparty of the transactions of their ledger', async () => {
      const result = await graphqlQueryV2(ledgerQuery, { host: { legacyId: host.id } }, hostAdmin);
      expect(result.errors).to.not.exist;
      const transaction = result.data.transactions.nodes.find(t => t.oppositeAccount?.slug === privateOrg.slug);
      expect(transaction).to.exist;
      expect(transaction.account.slug).to.eq(collective.slug);
      expect(transaction.fromAccount.slug).to.eq(privateOrg.slug);
      expect(transaction.toAccount.slug).to.eq(collective.slug);
    });
  });

  describe('order', () => {
    const transactionOrderQuery = `
      query Transactions($account: [AccountReferenceInput!]) {
        transactions(account: $account, kind: [PLATFORM_TIP]) {
          nodes {
            id
            order {
              id
              legacyId
              toAccount {
                id
                slug
              }
            }
          }
        }
      }
    `;

    const fetchTipsOrders = async (remoteUser: User | null) => {
      const variables = { account: [{ legacyId: tipRecipient.id }] };
      const result = await graphqlQueryV2(transactionOrderQuery, variables, remoteUser);
      expect(result.errors).to.not.exist;
      expect(result.data.transactions.nodes).to.have.length(2);
      return result.data.transactions.nodes.map(t => t.order);
    };

    it('is only returned to people who can read the order', async () => {
      for (const remoteUser of [null, randomUser]) {
        const orders = await fetchTipsOrders(remoteUser);
        expect(orders.filter(Boolean).map(order => order.legacyId)).to.deep.eq([orderToPublicCollective.id]);
      }
    });

    it('is returned to the contributor and to the host admins', async () => {
      for (const remoteUser of [contributor, hostAdmin]) {
        const orders = await fetchTipsOrders(remoteUser);
        expect(orders.map(order => order?.legacyId)).to.have.members([
          orderToPrivateCollective.id,
          orderToPublicCollective.id,
        ]);
        expect(orders.map(order => order?.toAccount.slug)).to.have.members([privateCollective.slug, collective.slug]);
      }
    });
  });

  describe('giftCardEmitterAccount', () => {
    const giftCardEmitterQuery = `
      query Transactions($account: [AccountReferenceInput!]) {
        transactions(account: $account, kind: [CONTRIBUTION], type: CREDIT) {
          nodes {
            id
            description
            giftCardEmitterAccount {
              id
              slug
            }
          }
        }
      }
    `;

    const fetchGiftCardEmitters = async (remoteUser: User | null) => {
      const variables = { account: [{ legacyId: collective.id }] };
      const result = await graphqlQueryV2(giftCardEmitterQuery, variables, remoteUser);
      expect(result.errors).to.not.exist;
      const getEmitterSlug = emitter =>
        result.data.transactions.nodes.find(t => t.description === `Gift card from ${emitter.slug}`)
          .giftCardEmitterAccount?.slug;
      return { private: getEmitterSlug(privateOrg), public: getEmitterSlug(publicEmitter) };
    };

    it('is only returned to people who can see the emitter', async () => {
      for (const remoteUser of [null, randomUser, hostAdmin]) {
        const emitters = await fetchGiftCardEmitters(remoteUser);
        expect(emitters.private).to.not.exist;
        expect(emitters.public).to.eq(publicEmitter.slug);
      }
    });

    it('is returned to the admins of the emitter', async () => {
      const emitters = await fetchGiftCardEmitters(privateOrgAdmin);
      expect(emitters.private).to.eq(privateOrg.slug);
      expect(emitters.public).to.eq(publicEmitter.slug);
    });
  });
});
