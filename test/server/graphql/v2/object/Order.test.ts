import { expect } from 'chai';
import gql from 'fake-tag';
import { v4 as uuid } from 'uuid';

import OrderStatuses from '../../../../../server/constants/order-status';
import roles from '../../../../../server/constants/roles';
import { TransactionKind } from '../../../../../server/constants/transaction-kind';
import { Collective, TransactionsImportRow, User } from '../../../../../server/models';
import {
  fakeActiveHost,
  fakeCollective,
  fakeIncognitoProfile,
  fakeLocation,
  fakeMember,
  FakeOrder,
  fakeOrder,
  fakePrivateHost,
  fakePrivateOrganization,
  fakeTransaction,
  fakeTransactionsImport,
  fakeTransactionsImportRow,
  fakeUser,
  fakeUserToken,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, oAuthGraphqlQueryV2, resetTestDB } from '../../../../utils';

const orderQuery = gql`
  query Order($legacyId: Int!) {
    order(order: { legacyId: $legacyId }) {
      id
      needsConfirmation
    }
  }
`;

describe('server/graphql/v2/object/Order', () => {
  before(resetTestDB);

  let user: User;

  beforeEach(async () => {
    user = await fakeUser();
  });

  describe('needsConfirmation', () => {
    it('is true if the order is pending a confirmation', async () => {
      // Create a fake pending order (the flag in data is not enough)
      const order = await fakeOrder({
        CreatedByUserId: user.id,
        FromCollectiveId: user.collective!.id,
        status: OrderStatuses.REQUIRE_CLIENT_CONFIRMATION,
        data: { needsConfirmation: true },
      });

      const result = await graphqlQueryV2(orderQuery, { legacyId: order.id }, user);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.order.needsConfirmation).to.be.true;
    });

    it('is null when not an admin of fromCollective', async () => {
      const order = await fakeOrder({ status: OrderStatuses.PAID });
      const result = await graphqlQueryV2(orderQuery, { legacyId: order.id }, user);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.order.needsConfirmation).to.be.null;
    });

    it('is false when payment method is not pending a confirmation', async () => {
      const order = await fakeOrder({ status: OrderStatuses.PAID, FromCollectiveId: user.collective!.id });
      const result = await graphqlQueryV2(orderQuery, { legacyId: order.id }, user);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.order.needsConfirmation).to.be.false;
    });
  });

  describe('createdByAccount', () => {
    const createdByAccountQuery = gql`
      query Order($legacyId: Int!) {
        order(order: { legacyId: $legacyId }) {
          id
          createdByAccount {
            id
            slug
          }
        }
      }
    `;

    it('returns the user profile for a regular (non-incognito) contribution', async () => {
      const contributor = await fakeUser();
      const order = await fakeOrder({
        CreatedByUserId: contributor.id,
        FromCollectiveId: contributor.collective!.id,
      });

      const result = await graphqlQueryV2(createdByAccountQuery, { legacyId: order.id }, contributor);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.order.createdByAccount).to.exist;
      expect(result.data.order.createdByAccount.slug).to.eq(contributor.collective!.slug);
    });

    it('returns the profile to the order owner even when the contribution was made through an incognito profile', async () => {
      const contributor = await fakeUser();
      const incognitoProfile = await fakeIncognitoProfile(contributor);
      const order = await fakeOrder({
        CreatedByUserId: contributor.id,
        FromCollectiveId: incognitoProfile.id,
      });

      const result = await graphqlQueryV2(createdByAccountQuery, { legacyId: order.id }, contributor);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.order.createdByAccount).to.exist;
      expect(result.data.order.createdByAccount.slug).to.eq(contributor.collective!.slug);
    });

    it('returns null to an unrelated user when the contribution was made through an incognito profile', async () => {
      const contributor = await fakeUser();
      const incognitoProfile = await fakeIncognitoProfile(contributor);
      const order = await fakeOrder({
        CreatedByUserId: contributor.id,
        FromCollectiveId: incognitoProfile.id,
      });

      const unrelatedUser = await fakeUser();
      const result = await graphqlQueryV2(createdByAccountQuery, { legacyId: order.id }, unrelatedUser);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.order.createdByAccount).to.be.null;
    });

    describe('incognito contributions accessed by fiscal host staff', () => {
      let contributor: User, hostAdminUser: User, hostAccountantUser: User, unrelatedHostAdminUser: User;
      let order: FakeOrder;

      before(async () => {
        contributor = await fakeUser();
        hostAdminUser = await fakeUser();
        hostAccountantUser = await fakeUser();
        unrelatedHostAdminUser = await fakeUser();

        const host = await fakeActiveHost({ admin: hostAdminUser.collective });
        await fakeActiveHost({ admin: unrelatedHostAdminUser.collective });
        await fakeMember({
          CollectiveId: host.id,
          MemberCollectiveId: hostAccountantUser.collective!.id,
          role: roles.ACCOUNTANT,
        });

        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const incognitoProfile = await fakeIncognitoProfile(contributor);
        order = await fakeOrder({
          CreatedByUserId: contributor.id,
          FromCollectiveId: incognitoProfile.id,
          CollectiveId: collective.id,
        });
      });

      it('fiscal host admin can see createdByAccount for an incognito contribution', async () => {
        const result = await graphqlQueryV2(createdByAccountQuery, { legacyId: order.id }, hostAdminUser);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.order.createdByAccount).to.exist;
        expect(result.data.order.createdByAccount.slug).to.eq(contributor.collective!.slug);
      });

      it('fiscal host accountant can see createdByAccount for an incognito contribution', async () => {
        const result = await graphqlQueryV2(createdByAccountQuery, { legacyId: order.id }, hostAccountantUser);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.order.createdByAccount).to.exist;
        expect(result.data.order.createdByAccount.slug).to.eq(contributor.collective!.slug);
      });

      it('admin of an unrelated host cannot see createdByAccount for an incognito contribution', async () => {
        const result = await graphqlQueryV2(createdByAccountQuery, { legacyId: order.id }, unrelatedHostAdminUser);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.order.createdByAccount).to.be.null;
      });
    });

    describe('contributions involving private accounts', () => {
      let privateOrgAdmin: User, otherPrivateOrgAdmin: User, hostAdmin: User, randomUser: User, privateUser: User;
      let orderFromPrivateOrg, orderFromPrivateUser, orderCreatedByPrivateUser, publicOrder;

      before(async () => {
        privateOrgAdmin = await fakeUser();
        otherPrivateOrgAdmin = await fakeUser();
        hostAdmin = await fakeUser();
        randomUser = await fakeUser();
        privateUser = await fakeUser({}, { isPrivate: true });
        const host = await fakeActiveHost({ admin: hostAdmin });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const privateOrg = await fakePrivateOrganization({ admin: [privateOrgAdmin, otherPrivateOrgAdmin] });
        const publicOrg = await fakeCollective({ HostCollectiveId: null, admin: privateUser });
        orderFromPrivateOrg = await fakeOrder({
          CollectiveId: collective.id,
          FromCollectiveId: privateOrg.id,
          CreatedByUserId: privateOrgAdmin.id,
        });
        orderFromPrivateUser = await fakeOrder({
          CollectiveId: collective.id,
          FromCollectiveId: privateUser.CollectiveId,
          CreatedByUserId: privateUser.id,
        });
        orderCreatedByPrivateUser = await fakeOrder({
          CollectiveId: collective.id,
          FromCollectiveId: publicOrg.id,
          CreatedByUserId: privateUser.id,
        });
        publicOrder = await fakeOrder({ CollectiveId: collective.id, CreatedByUserId: randomUser.id });
      });

      const fetchCreatedByAccount = async (order, remoteUser: User | null) => {
        const result = await graphqlQueryV2(createdByAccountQuery, { legacyId: order.id }, remoteUser);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        return result.data.order.createdByAccount;
      };

      it('is only returned to people who can see the contributor', async () => {
        for (const remoteUser of [null, randomUser, hostAdmin]) {
          expect(await fetchCreatedByAccount(orderFromPrivateOrg, remoteUser)).to.be.null;
          expect(await fetchCreatedByAccount(orderFromPrivateUser, remoteUser)).to.be.null;
        }
      });

      it('is only returned to people who can see the profile of the user who created the order', async () => {
        for (const remoteUser of [null, randomUser, hostAdmin]) {
          expect(await fetchCreatedByAccount(orderCreatedByPrivateUser, remoteUser)).to.be.null;
        }
      });

      it('is returned to the user who created the order', async () => {
        const createdByAccount = await fetchCreatedByAccount(orderFromPrivateOrg, privateOrgAdmin);
        expect(createdByAccount.slug).to.eq(privateOrgAdmin.collective.slug);
        for (const order of [orderFromPrivateUser, orderCreatedByPrivateUser]) {
          const createdByAccount = await fetchCreatedByAccount(order, privateUser);
          expect(createdByAccount.slug).to.eq(privateUser.collective.slug);
        }
      });

      it('is returned to the other admins of the contributor', async () => {
        const createdByAccount = await fetchCreatedByAccount(orderFromPrivateOrg, otherPrivateOrgAdmin);
        expect(createdByAccount.slug).to.eq(privateOrgAdmin.collective.slug);
      });

      it('is returned to everyone when all accounts are public', async () => {
        for (const remoteUser of [null, randomUser, hostAdmin]) {
          const createdByAccount = await fetchCreatedByAccount(publicOrder, remoteUser);
          expect(createdByAccount.slug).to.eq(randomUser.collective.slug);
        }
      });
    });
  });

  describe('paymentReference', () => {
    const paymentReferenceQuery = gql`
      query Order($legacyId: Int!) {
        order(order: { legacyId: $legacyId }) {
          id
          paymentReference
        }
      }
    `;

    let hostAdminUser: User, hostAccountantUser: User, contributorUser: User, collectiveAdminUser: User;
    let order: FakeOrder;

    before(async () => {
      hostAdminUser = await fakeUser();
      hostAccountantUser = await fakeUser();
      contributorUser = await fakeUser();
      collectiveAdminUser = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdminUser.collective });
      await fakeMember({
        CollectiveId: host.id,
        MemberCollectiveId: hostAccountantUser.collective!.id,
        role: roles.ACCOUNTANT,
      });
      const collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdminUser.collective });
      order = await fakeOrder({
        CollectiveId: collective.id,
        FromCollectiveId: contributorUser.CollectiveId,
        status: OrderStatuses.PENDING,
        data: { paymentReference: 'my-collective donation 42' },
      });
    });

    it('is returned to the host admins and accountants', async () => {
      for (const remoteUser of [hostAdminUser, hostAccountantUser]) {
        const result = await graphqlQueryV2(paymentReferenceQuery, { legacyId: order.id }, remoteUser);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.order.paymentReference).to.eq('my-collective donation 42');
      }
    });

    it('is returned to the contributor', async () => {
      const result = await graphqlQueryV2(paymentReferenceQuery, { legacyId: order.id }, contributorUser);
      expect(result.errors).to.not.exist;
      expect(result.data.order.paymentReference).to.eq('my-collective donation 42');
    });

    it('is not returned to other users', async () => {
      for (const remoteUser of [null, user, collectiveAdminUser]) {
        const result = await graphqlQueryV2(paymentReferenceQuery, { legacyId: order.id }, remoteUser);
        expect(result.errors).to.not.exist;
        expect(result.data.order.paymentReference).to.be.null;
      }
    });
  });

  describe('fromAccount', () => {
    const fromAccountQuery = gql`
      query Order($legacyId: Int!) {
        order(order: { legacyId: $legacyId }) {
          id
          fromAccount {
            id
            legalName
            location {
              address
              country
            }
          }
        }
      }
    `;

    let hostAdminUser: User, hostAccountantUser: User, unrelatedUser: User, otherHostAdminUser: User;
    let host, collective: Collective, fromCollective, order: FakeOrder;

    before(async () => {
      hostAdminUser = await fakeUser();
      hostAccountantUser = await fakeUser();
      unrelatedUser = await fakeUser();
      otherHostAdminUser = await fakeUser();

      host = await fakeActiveHost({ admin: hostAdminUser.collective });
      await fakeActiveHost({ admin: otherHostAdminUser.collective });

      // Add hostAccountantUser as accountant of host
      await fakeMember({
        CollectiveId: host.id,
        MemberCollectiveId: hostAccountantUser.collective!.id,
        role: roles.ACCOUNTANT,
      });

      collective = await fakeCollective({ HostCollectiveId: host.id });
      fromCollective = await fakeCollective({ legalName: 'Secret Legal Name' });

      order = await fakeOrder({
        CollectiveId: collective.id,
        FromCollectiveId: fromCollective.id,
      });
    });

    it('host admin can see legalName of the fromAccount', async () => {
      const result = await graphqlQueryV2(fromAccountQuery, { legacyId: order.id }, hostAdminUser);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.order.fromAccount.legalName).to.eq('Secret Legal Name');
    });

    it('host accountant can see legalName of the fromAccount', async () => {
      const result = await graphqlQueryV2(fromAccountQuery, { legacyId: order.id }, hostAccountantUser);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.order.fromAccount.legalName).to.eq('Secret Legal Name');
    });

    it('host accountant can see the location of the fromAccount', async () => {
      const contributor = await fakeUser();
      await fakeLocation({ CollectiveId: contributor.collective!.id });
      const orderWithLocation = await fakeOrder({
        CollectiveId: collective.id,
        FromCollectiveId: contributor.collective!.id,
      });

      const result = await graphqlQueryV2(fromAccountQuery, { legacyId: orderWithLocation.id }, hostAccountantUser);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.order.fromAccount.location.address).to.be.a('string');
    });

    it('unrelated user cannot see legalName of the fromAccount', async () => {
      const result = await graphqlQueryV2(fromAccountQuery, { legacyId: order.id }, unrelatedUser);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.order.fromAccount.legalName).to.be.null;
    });

    it('admin of a different host cannot see legalName of the fromAccount', async () => {
      const result = await graphqlQueryV2(fromAccountQuery, { legacyId: order.id }, otherHostAdminUser);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.order.fromAccount.legalName).to.be.null;
    });

    it('blocks unauthenticated access when fromAccount is private', async () => {
      const publicHost = await fakeActiveHost();
      const publicCollective = await fakeCollective({ HostCollectiveId: publicHost.id });
      const privateFromAccount = await fakePrivateOrganization();
      const contributor = await fakeUser();
      const privateOrder = await fakeOrder({
        CollectiveId: publicCollective.id,
        FromCollectiveId: privateFromAccount.id,
        CreatedByUserId: contributor.id,
        status: OrderStatuses.PAID,
      });

      const result = await graphqlQueryV2(fromAccountQuery, { legacyId: privateOrder.id }, null);

      expect(result.errors).to.exist;
      expect(
        result.errors!.some(error => error.message === 'This account is private. You must be a member to view it.'),
      ).to.be.true;
      expect(result.data.order.fromAccount).to.be.null;
    });
  });

  describe('transactions', () => {
    const orderTransactionsQuery = gql`
      query Order($legacyId: Int!) {
        order(order: { legacyId: $legacyId }) {
          id
          transactions {
            id
          }
        }
      }
    `;

    it('rejects OAuth tokens without the transactions scope', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin.collective });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await fakeOrder({ CollectiveId: collective.id });
      await fakeTransaction({ OrderId: order.id, CollectiveId: collective.id });
      const userToken = await fakeUserToken({
        user: hostAdmin,
        scope: ['orders'],
      });

      const result = await oAuthGraphqlQueryV2(orderTransactionsQuery, { legacyId: order.id }, userToken);

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        'The User Token is not allowed for operations in scope "transactions".',
      );
    });

    it('allows OAuth tokens with orders and transactions scopes', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin.collective });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await fakeOrder({ CollectiveId: collective.id });
      await fakeTransaction({ OrderId: order.id, CollectiveId: collective.id });
      const userToken = await fakeUserToken({
        user: hostAdmin,
        scope: ['orders', 'transactions'],
      });

      const result = await oAuthGraphqlQueryV2(orderTransactionsQuery, { legacyId: order.id }, userToken);

      expect(result.errors).to.not.exist;
      expect(result.data.order.transactions).to.be.an('array').that.is.not.empty;
    });

    describe('with a private contributor', () => {
      const orderTransactionsAccountsQuery = gql`
        query Order($legacyId: Int!) {
          order(order: { legacyId: $legacyId }) {
            id
            transactions {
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
              fromAccount {
                id
                slug
              }
              toAccount {
                id
                slug
              }
              host {
                id
                slug
              }
            }
          }
        }
      `;

      let hostAdmin: User, collectiveAdmin: User, privateOrgAdmin: User, randomUser: User;
      let privateOrg, order, publicOrder;

      /** Creates the ledger of a contribution with a host fee: CONTRIBUTION and HOST_FEE, both as CREDIT + DEBIT */
      const createContributionTransactions = async (order, host) => {
        const base = { OrderId: order.id, TransactionGroup: uuid(), amount: 1000 };
        const { CollectiveId, FromCollectiveId } = order;
        const HostCollectiveId = host.id;
        const contribution = { ...base, kind: TransactionKind.CONTRIBUTION };
        const hostFee = { ...base, kind: TransactionKind.HOST_FEE, amount: 100 };
        await fakeTransaction({ ...contribution, CollectiveId, FromCollectiveId, HostCollectiveId });
        await fakeTransaction({
          ...contribution,
          amount: -1000,
          CollectiveId: FromCollectiveId,
          FromCollectiveId: CollectiveId,
          HostCollectiveId: null,
        });
        await fakeTransaction({ ...hostFee, CollectiveId: host.id, FromCollectiveId: CollectiveId, HostCollectiveId });
        await fakeTransaction({
          ...hostFee,
          amount: -100,
          CollectiveId,
          FromCollectiveId: host.id,
          HostCollectiveId,
        });
      };

      const getTransactionsAccountsSlugs = transactions => {
        const accounts = transactions.flatMap(t => [t.account, t.oppositeAccount, t.fromAccount, t.toAccount, t.host]);
        return accounts.filter(Boolean).map(account => account.slug);
      };

      before(async () => {
        hostAdmin = await fakeUser();
        collectiveAdmin = await fakeUser();
        privateOrgAdmin = await fakeUser();
        randomUser = await fakeUser();
        const host = await fakeActiveHost({ admin: hostAdmin });
        const collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });
        privateOrg = await fakePrivateOrganization({ admin: privateOrgAdmin });
        order = await fakeOrder({
          CollectiveId: collective.id,
          FromCollectiveId: privateOrg.id,
          CreatedByUserId: privateOrgAdmin.id,
        });
        await createContributionTransactions(order, host);

        const publicContributor = await fakeUser();
        publicOrder = await fakeOrder({
          CollectiveId: collective.id,
          FromCollectiveId: publicContributor.CollectiveId,
          CreatedByUserId: publicContributor.id,
        });
        await createContributionTransactions(publicOrder, host);
      });

      it('only returns the transactions between public accounts to people who cannot see the contributor', async () => {
        for (const remoteUser of [null, randomUser]) {
          const result = await graphqlQueryV2(orderTransactionsAccountsQuery, { legacyId: order.id }, remoteUser);
          expect(result.errors).to.not.exist;
          const transactions = result.data.order.transactions;
          expect(getTransactionsAccountsSlugs(transactions)).to.not.include(privateOrg.slug);
          expect(transactions.map(t => `${t.kind} ${t.type}`)).to.have.members(['HOST_FEE CREDIT', 'HOST_FEE DEBIT']);
        }
      });

      it('returns all the transactions to the admins of the contributor', async () => {
        const result = await graphqlQueryV2(orderTransactionsAccountsQuery, { legacyId: order.id }, privateOrgAdmin);
        expect(result.errors).to.not.exist;
        const transactions = result.data.order.transactions;
        expect(transactions).to.have.length(4);
        expect(getTransactionsAccountsSlugs(transactions)).to.include(privateOrg.slug);
      });

      it('returns all the transactions to the admins of the collective, with their counterparty', async () => {
        const result = await graphqlQueryV2(orderTransactionsAccountsQuery, { legacyId: order.id }, collectiveAdmin);
        expect(result.errors).to.not.exist;
        const transactions = result.data.order.transactions;
        expect(transactions).to.have.length(4);
        const contributionCredit = transactions.find(t => t.kind === 'CONTRIBUTION' && t.type === 'CREDIT');
        expect(contributionCredit.oppositeAccount.slug).to.eq(privateOrg.slug);
        expect(contributionCredit.fromAccount.slug).to.eq(privateOrg.slug);
      });

      it('returns the transactions of their ledger to the host admins, with their counterparty', async () => {
        const result = await graphqlQueryV2(orderTransactionsAccountsQuery, { legacyId: order.id }, hostAdmin);
        expect(result.errors).to.not.exist;
        const transactions = result.data.order.transactions;
        expect(transactions.map(t => `${t.kind} ${t.type}`)).to.have.members([
          'CONTRIBUTION CREDIT',
          'HOST_FEE CREDIT',
          'HOST_FEE DEBIT',
        ]);
        const contributionCredit = transactions.find(t => t.kind === 'CONTRIBUTION' && t.type === 'CREDIT');
        expect(contributionCredit.oppositeAccount.slug).to.eq(privateOrg.slug);
        expect(contributionCredit.fromAccount.slug).to.eq(privateOrg.slug);
      });

      it('returns all the transactions to the admins of a private host for a contribution between its collectives', async () => {
        const privateHostAdmin = await fakeUser();
        const privateHost = await fakePrivateHost({ admin: privateHostAdmin });
        const hosted = { HostCollectiveId: privateHost.id, isPrivate: true, approvedAt: new Date() };
        const fromCollective = await fakeCollective(hosted);
        const toCollective = await fakeCollective(hosted);
        const privateOrder = await fakeOrder({ CollectiveId: toCollective.id, FromCollectiveId: fromCollective.id });
        await createContributionTransactions(privateOrder, privateHost);

        const variables = { legacyId: privateOrder.id };
        const result = await graphqlQueryV2(orderTransactionsAccountsQuery, variables, privateHostAdmin);
        expect(result.errors).to.not.exist;
        expect(result.data.order.transactions).to.have.length(4);

        const resultForRandomUser = await graphqlQueryV2(orderTransactionsAccountsQuery, variables, randomUser);
        expect(resultForRandomUser.data?.order ?? null).to.be.null;
      });

      it('returns all the transactions to everyone when all accounts are public', async () => {
        for (const remoteUser of [null, randomUser]) {
          const result = await graphqlQueryV2(orderTransactionsAccountsQuery, { legacyId: publicOrder.id }, remoteUser);
          expect(result.errors).to.not.exist;
          expect(result.data.order.transactions).to.have.length(4);
          result.data.order.transactions.forEach(transaction => {
            expect(transaction.account).to.exist;
            expect(transaction.oppositeAccount).to.exist;
          });
        }
      });
    });
  });

  describe('lastChargedAt', () => {
    const lastChargedAtQuery = gql`
      query Order($legacyId: Int!) {
        order(order: { legacyId: $legacyId }) {
          id
          lastChargedAt
        }
      }
    `;

    it('returns the date of the latest payment for one-time contributions', async () => {
      const order = await fakeOrder({ status: OrderStatuses.PAID });
      const chargeDate = new Date('2024-01-15T10:00:00Z');
      const baseTransaction = {
        OrderId: order.id,
        CollectiveId: order.CollectiveId,
        FromCollectiveId: order.FromCollectiveId,
        kind: TransactionKind.CONTRIBUTION,
      };
      await fakeTransaction({ ...baseTransaction, type: 'CREDIT', amount: 1000, createdAt: chargeDate });
      // Refunds and debits are ignored
      await fakeTransaction({
        ...baseTransaction,
        type: 'CREDIT',
        amount: 1000,
        isRefund: true,
        createdAt: new Date('2024-02-01T10:00:00Z'),
      });
      await fakeTransaction({ ...baseTransaction, type: 'DEBIT', amount: -1000, createdAt: new Date('2024-03-01') });

      const result = await graphqlQueryV2(lastChargedAtQuery, { legacyId: order.id });
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(new Date(result.data.order.lastChargedAt).toISOString()).to.equal(chargeDate.toISOString());
    });

    it('returns null for one-time contributions that were never charged', async () => {
      const order = await fakeOrder({ status: OrderStatuses.PENDING });
      const result = await graphqlQueryV2(lastChargedAtQuery, { legacyId: order.id });
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.order.lastChargedAt).to.be.null;
    });

    it('returns the subscription lastChargedAt for recurring contributions', async () => {
      const lastChargedAt = new Date('2024-05-01T10:00:00Z');
      const order = await fakeOrder({ interval: 'month', subscription: { lastChargedAt } }, { withSubscription: true });
      const result = await graphqlQueryV2(lastChargedAtQuery, { legacyId: order.id });
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(new Date(result.data.order.lastChargedAt).toISOString()).to.equal(lastChargedAt.toISOString());
    });
  });

  describe('customData', () => {
    const customDataQuery = gql`
      query Order($legacyId: Int!) {
        order(order: { legacyId: $legacyId }) {
          id
          customData
        }
      }
    `;

    it('admin can see customData', async () => {
      const collective = await fakeCollective();
      const admin = await fakeUser();
      await fakeMember({
        CollectiveId: collective.id,
        MemberCollectiveId: admin.CollectiveId,
        role: roles.ADMIN,
      });
      const order = await fakeOrder({ CollectiveId: collective.id, data: { customData: { foo: 'bar' } } });

      const result = await graphqlQueryV2(customDataQuery, { legacyId: order.id }, admin);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.order.customData).to.deep.eq({ foo: 'bar' });
    });

    it('unrelated user cannot see customData', async () => {
      const order = await fakeOrder({ data: { customData: { foo: 'bar' } } });
      const randomUser = await fakeUser();

      const result = await graphqlQueryV2(customDataQuery, { legacyId: order.id }, randomUser);
      expect(result.errors).to.not.exist;
      expect(result.data.order.customData).to.be.null;
    });
  });
  describe('transactionImportRow', () => {
    const transactionImportRowQuery = gql`
      query Order($legacyId: Int!) {
        order(order: { legacyId: $legacyId }) {
          id
          transactionImportRow {
            id
            publicId
            rawValue
            transactionsImport {
              id
              rows {
                totalCount
                nodes {
                  id
                  rawValue
                }
              }
            }
          }
        }
      }
    `;

    let importOwnerAdmin: User, importOwnerAccountant: User, newHostAdmin: User, newHostAccountant: User;
    let order: FakeOrder, row: TransactionsImportRow;

    before(async () => {
      [importOwnerAdmin, importOwnerAccountant, newHostAdmin, newHostAccountant] = await Promise.all([
        fakeUser(),
        fakeUser(),
        fakeUser(),
        fakeUser(),
      ]);
      const importOwner = await fakeActiveHost({ admin: importOwnerAdmin.collective });
      await fakeMember({
        CollectiveId: importOwner.id,
        MemberCollectiveId: importOwnerAccountant.CollectiveId,
        role: roles.ACCOUNTANT,
      });
      const newHost = await fakeActiveHost({ admin: newHostAdmin.collective });
      await fakeMember({
        CollectiveId: newHost.id,
        MemberCollectiveId: newHostAccountant.CollectiveId,
        role: roles.ACCOUNTANT,
      });

      const collective = await fakeCollective({ HostCollectiveId: importOwner.id, approvedAt: new Date() });
      order = await fakeOrder({ CollectiveId: collective.id, status: OrderStatuses.PAID });
      const transactionsImport = await fakeTransactionsImport({ CollectiveId: importOwner.id });
      row = await fakeTransactionsImportRow({
        TransactionsImportId: transactionsImport.id,
        OrderId: order.id,
        rawValue: { counterparty: 'Linked counterparty' },
      });
      await fakeTransactionsImportRow({
        TransactionsImportId: transactionsImport.id,
        rawValue: { counterparty: 'Other counterparty' },
      });

      // Admins and accountants of the import owner can see the row while it hosts the collective
      for (const user of [importOwnerAdmin, importOwnerAccountant]) {
        const result = await graphqlQueryV2(transactionImportRowQuery, { legacyId: order.id }, user);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.order.transactionImportRow.publicId).to.eq(row.publicId);
      }

      // The collective then moves to another host
      await collective.update({ HostCollectiveId: newHost.id, approvedAt: new Date() });
    });

    it('admins and accountants of the new host cannot see the row of an import owned by the previous host', async () => {
      for (const user of [newHostAdmin, newHostAccountant]) {
        const result = await graphqlQueryV2(transactionImportRowQuery, { legacyId: order.id }, user);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.order.transactionImportRow).to.be.null;
      }
    });

    it('admins and accountants of the import owner can see the row and its import', async () => {
      for (const user of [importOwnerAdmin, importOwnerAccountant]) {
        const result = await graphqlQueryV2(transactionImportRowQuery, { legacyId: order.id }, user);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        const importRow = result.data.order.transactionImportRow;
        expect(importRow.publicId).to.eq(row.publicId);
        expect(importRow.rawValue).to.deep.eq({ counterparty: 'Linked counterparty' });
        expect(importRow.transactionsImport.rows.totalCount).to.eq(2);
        expect(importRow.transactionsImport.rows.nodes.map(node => node.rawValue.counterparty)).to.have.members([
          'Linked counterparty',
          'Other counterparty',
        ]);
      }
    });

    it('unrelated users and guests cannot see the row', async () => {
      const result = await graphqlQueryV2(transactionImportRowQuery, { legacyId: order.id }, user);
      expect(result.errors).to.not.exist;
      expect(result.data.order.transactionImportRow).to.be.null;

      const guestResult = await graphqlQueryV2(transactionImportRowQuery, { legacyId: order.id });
      expect(guestResult.errors).to.not.exist;
      expect(guestResult.data.order.transactionImportRow).to.be.null;
    });
  });
});
