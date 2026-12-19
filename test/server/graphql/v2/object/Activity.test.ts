import { expect } from 'chai';
import gql from 'fake-tag';

import ActivityTypes from '../../../../../server/constants/activities';
import { TransactionKind } from '../../../../../server/constants/transaction-kind';
import { User } from '../../../../../server/models';
import {
  fakeActiveHost,
  fakeActivity,
  fakeCollective,
  fakeOrder,
  fakeOrganization,
  fakePrivateHost,
  fakePrivateOrganization,
  fakeTransaction,
  fakeUser,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

describe('server/graphql/v2/object/Activity', () => {
  let hostAdmin: User, collectiveAdmin: User, privateOrgAdmin: User, publicContributor: User, randomUser: User;
  let privateUser: User, privateHostAdmin: User;
  let host, collective, privateOrg, privateHost;
  let orderFromPrivateOrg, orderFromPublicContributor, orderToPrivateOrg;
  let orderFromPrivateUser, orderCreatedByPrivateUser, orderWithPrivateHost;

  before(async () => {
    await resetTestDB();
    hostAdmin = await fakeUser();
    collectiveAdmin = await fakeUser();
    privateOrgAdmin = await fakeUser();
    publicContributor = await fakeUser();
    randomUser = await fakeUser();
    host = await fakeActiveHost({ admin: hostAdmin });
    collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });
    privateOrg = await fakePrivateOrganization({ admin: privateOrgAdmin });

    // A contribution from the private organization to the public collective
    orderFromPrivateOrg = await fakeOrder({
      CollectiveId: collective.id,
      FromCollectiveId: privateOrg.id,
      CreatedByUserId: privateOrgAdmin.id,
    });
    const transactionFromPrivateOrg = await fakeTransaction({
      OrderId: orderFromPrivateOrg.id,
      kind: TransactionKind.CONTRIBUTION,
      amount: 1000,
      CollectiveId: collective.id,
      FromCollectiveId: privateOrg.id,
      HostCollectiveId: host.id,
    });
    await fakeActivity({
      type: ActivityTypes.COLLECTIVE_TRANSACTION_CREATED,
      OrderId: orderFromPrivateOrg.id,
      TransactionId: transactionFromPrivateOrg.id,
      CollectiveId: collective.id,
      FromCollectiveId: privateOrg.id,
      HostCollectiveId: host.id,
      UserId: privateOrgAdmin.id,
    });

    // A contribution from a public profile to the public collective
    orderFromPublicContributor = await fakeOrder({
      CollectiveId: collective.id,
      FromCollectiveId: publicContributor.CollectiveId,
      CreatedByUserId: publicContributor.id,
    });
    const transactionFromPublicContributor = await fakeTransaction({
      OrderId: orderFromPublicContributor.id,
      kind: TransactionKind.CONTRIBUTION,
      amount: 1000,
      CollectiveId: collective.id,
      FromCollectiveId: publicContributor.CollectiveId,
      HostCollectiveId: host.id,
    });
    await fakeActivity({
      type: ActivityTypes.COLLECTIVE_TRANSACTION_CREATED,
      OrderId: orderFromPublicContributor.id,
      TransactionId: transactionFromPublicContributor.id,
      CollectiveId: collective.id,
      FromCollectiveId: publicContributor.CollectiveId,
      HostCollectiveId: host.id,
      UserId: publicContributor.id,
    });

    // A contribution from the public collective to the private organization
    orderToPrivateOrg = await fakeOrder({
      CollectiveId: privateOrg.id,
      FromCollectiveId: collective.id,
      CreatedByUserId: collectiveAdmin.id,
    });
    await fakeActivity({
      type: ActivityTypes.ORDER_PROCESSED,
      OrderId: orderToPrivateOrg.id,
      CollectiveId: privateOrg.id,
      FromCollectiveId: collective.id,
      HostCollectiveId: null,
      UserId: collectiveAdmin.id,
    });

    // Contributions to the public collective made by a user whose profile is private: for themselves and for a public organization
    privateUser = await fakeUser({}, { isPrivate: true });
    const publicOrg = await fakeOrganization({ admin: privateUser });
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
    for (const order of [orderFromPrivateUser, orderCreatedByPrivateUser]) {
      await fakeActivity({
        type: ActivityTypes.ORDER_PROCESSED,
        OrderId: order.id,
        CollectiveId: collective.id,
        FromCollectiveId: order.FromCollectiveId,
        HostCollectiveId: host.id,
        UserId: privateUser.id,
      });
    }

    // An activity recorded under a private host
    privateHostAdmin = await fakeUser();
    privateHost = await fakePrivateHost({ admin: privateHostAdmin });
    orderWithPrivateHost = await fakeOrder({
      CollectiveId: collective.id,
      FromCollectiveId: publicContributor.CollectiveId,
      CreatedByUserId: publicContributor.id,
    });
    await fakeActivity({
      type: ActivityTypes.ORDER_PROCESSED,
      OrderId: orderWithPrivateHost.id,
      CollectiveId: collective.id,
      FromCollectiveId: publicContributor.CollectiveId,
      HostCollectiveId: privateHost.id,
      UserId: publicContributor.id,
    });
  });

  describe('accounts', () => {
    const orderActivitiesAccountsQuery = gql`
      query Order($legacyId: Int!) {
        order(order: { legacyId: $legacyId }) {
          id
          activities {
            nodes {
              id
              type
              fromAccount {
                id
                slug
              }
              account {
                id
                slug
              }
              host {
                id
                slug
              }
              individual {
                id
                slug
              }
            }
          }
        }
      }
    `;

    const activitiesAccountsQuery = gql`
      query Activities($account: [AccountReferenceInput!]) {
        activities(account: $account, type: [ORDER_PROCESSED], limit: 100) {
          nodes {
            id
            type
            fromAccount {
              id
              slug
            }
            account {
              id
              slug
            }
            individual {
              id
              slug
            }
          }
        }
      }
    `;

    const fetchOrderActivity = async (order, remoteUser: User | null) => {
      const result = await graphqlQueryV2(orderActivitiesAccountsQuery, { legacyId: order.id }, remoteUser);
      expect(result.errors).to.not.exist;
      expect(result.data.order.activities.nodes).to.have.length(1);
      return result.data.order.activities.nodes[0];
    };

    it('only returns fromAccount and individual to people who can see the account that authored the activity', async () => {
      for (const remoteUser of [null, randomUser, hostAdmin, collectiveAdmin]) {
        const activity = await fetchOrderActivity(orderFromPrivateOrg, remoteUser);
        expect(activity.fromAccount).to.be.null;
        expect(activity.individual).to.be.null;
        expect(activity.account.slug).to.eq(collective.slug);
        expect(activity.host.slug).to.eq(host.slug);
      }
    });

    it('returns fromAccount and individual to the admins of the account that authored the activity', async () => {
      const activity = await fetchOrderActivity(orderFromPrivateOrg, privateOrgAdmin);
      expect(activity.fromAccount.slug).to.eq(privateOrg.slug);
      expect(activity.individual.slug).to.eq(privateOrgAdmin.collective.slug);
      expect(activity.account.slug).to.eq(collective.slug);
      expect(activity.host.slug).to.eq(host.slug);
    });

    it('only returns individual to people who can see the profile of the user', async () => {
      for (const remoteUser of [null, randomUser, hostAdmin]) {
        const activity = await fetchOrderActivity(orderCreatedByPrivateUser, remoteUser);
        expect(activity.individual).to.be.null;
        expect(activity.fromAccount).to.exist;
        const ownActivity = await fetchOrderActivity(orderFromPrivateUser, remoteUser);
        expect(ownActivity.individual).to.be.null;
        expect(ownActivity.fromAccount).to.be.null;
      }
    });

    it('returns individual to the user', async () => {
      for (const order of [orderCreatedByPrivateUser, orderFromPrivateUser]) {
        const activity = await fetchOrderActivity(order, privateUser);
        expect(activity.individual.slug).to.eq(privateUser.collective.slug);
        expect(activity.fromAccount).to.exist;
      }
    });

    it('only returns host to people who can see it', async () => {
      for (const remoteUser of [null, randomUser, hostAdmin]) {
        const activity = await fetchOrderActivity(orderWithPrivateHost, remoteUser);
        expect(activity.host).to.be.null;
        expect(activity.account.slug).to.eq(collective.slug);
        expect(activity.fromAccount.slug).to.eq(publicContributor.collective.slug);
        expect(activity.individual.slug).to.eq(publicContributor.collective.slug);
      }

      const activity = await fetchOrderActivity(orderWithPrivateHost, privateHostAdmin);
      expect(activity.host.slug).to.eq(privateHost.slug);
    });

    it('only returns account to people who can see it', async () => {
      const variables = { account: [{ legacyId: collective.id }] };
      const result = await graphqlQueryV2(activitiesAccountsQuery, variables, collectiveAdmin);
      expect(result.errors).to.not.exist;
      const activity = result.data.activities.nodes.find(node => node.fromAccount?.slug === collective.slug);
      expect(activity).to.exist;
      expect(activity.account).to.be.null;
      expect(activity.individual.slug).to.eq(collectiveAdmin.collective.slug);
    });

    it('returns account to its admins', async () => {
      const variables = { account: [{ legacyId: privateOrg.id }] };
      const result = await graphqlQueryV2(activitiesAccountsQuery, variables, privateOrgAdmin);
      expect(result.errors).to.not.exist;
      const activity = result.data.activities.nodes.find(node => node.fromAccount?.slug === collective.slug);
      expect(activity).to.exist;
      expect(activity.account.slug).to.eq(privateOrg.slug);
      expect(activity.individual.slug).to.eq(collectiveAdmin.collective.slug);
    });

    it('returns all the accounts to everyone when they are public', async () => {
      for (const remoteUser of [null, randomUser]) {
        const activity = await fetchOrderActivity(orderFromPublicContributor, remoteUser);
        expect(activity.fromAccount.slug).to.eq(publicContributor.collective.slug);
        expect(activity.individual.slug).to.eq(publicContributor.collective.slug);
        expect(activity.account.slug).to.eq(collective.slug);
        expect(activity.host.slug).to.eq(host.slug);
      }
    });
  });

  describe('transaction', () => {
    const orderActivitiesTransactionQuery = gql`
      query Order($legacyId: Int!) {
        order(order: { legacyId: $legacyId }) {
          id
          activities {
            nodes {
              id
              type
              transaction {
                id
                kind
                oppositeAccount {
                  id
                  slug
                }
              }
            }
          }
        }
      }
    `;

    const fetchActivity = async (order, remoteUser: User | null) => {
      const result = await graphqlQueryV2(orderActivitiesTransactionQuery, { legacyId: order.id }, remoteUser);
      expect(result.errors).to.not.exist;
      expect(result.data.order.activities.nodes).to.have.length(1);
      return result.data.order.activities.nodes[0];
    };

    it('is only returned to people who can see the transaction', async () => {
      for (const remoteUser of [null, randomUser]) {
        const activity = await fetchActivity(orderFromPrivateOrg, remoteUser);
        expect(activity.type).to.eq('COLLECTIVE_TRANSACTION_CREATED');
        expect(activity.transaction).to.be.null;
      }
    });

    it('is returned to the admins of the accounts and of the host, with their counterparty', async () => {
      for (const remoteUser of [privateOrgAdmin, collectiveAdmin, hostAdmin]) {
        const activity = await fetchActivity(orderFromPrivateOrg, remoteUser);
        expect(activity.transaction.kind).to.eq('CONTRIBUTION');
        expect(activity.transaction.oppositeAccount.slug).to.eq(privateOrg.slug);
      }
    });

    it('is returned to everyone when all accounts are public', async () => {
      for (const remoteUser of [null, randomUser]) {
        const activity = await fetchActivity(orderFromPublicContributor, remoteUser);
        expect(activity.transaction.kind).to.eq('CONTRIBUTION');
        expect(activity.transaction.oppositeAccount.slug).to.eq(publicContributor.collective.slug);
      }
    });
  });

  describe('order', () => {
    const activitiesOrderQuery = gql`
      query Activities($account: [AccountReferenceInput!]) {
        activities(account: $account, type: [ORDER_PROCESSED, COLLECTIVE_TRANSACTION_CREATED], limit: 100) {
          nodes {
            id
            type
            fromAccount {
              id
              slug
            }
            order {
              id
              legacyId
            }
          }
        }
      }
    `;

    const fetchProcessedOrderActivity = async (remoteUser: User) => {
      const variables = { account: [{ legacyId: collective.id }] };
      const result = await graphqlQueryV2(activitiesOrderQuery, variables, remoteUser);
      expect(result.errors).to.not.exist;
      const activity = result.data.activities.nodes.find(node => node.fromAccount?.slug === collective.slug);
      expect(activity).to.exist;
      return activity;
    };

    it('is only returned to people who can read the order', async () => {
      // Host admins can list the activities of the collective, but have no access to the private recipient of its order
      const activity = await fetchProcessedOrderActivity(hostAdmin);
      expect(activity.order).to.be.null;
    });

    it('is returned to the admins of the contributor', async () => {
      const activity = await fetchProcessedOrderActivity(collectiveAdmin);
      expect(activity.order.legacyId).to.eq(orderToPrivateOrg.id);
    });
  });
});
