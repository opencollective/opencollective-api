import { expect } from 'chai';
import gql from 'fake-tag';
import moment from 'moment';
import sinon, { SinonSandbox } from 'sinon';

import OrderStatuses from '../../../../../../server/constants/order-status';
import MemberRoles from '../../../../../../server/constants/roles';
import { TransactionKind } from '../../../../../../server/constants/transaction-kind';
import { idEncode, IDENTIFIER_TYPES } from '../../../../../../server/graphql/v2/identifiers';
import * as SqlSearchLib from '../../../../../../server/lib/sql-search';
import models, {
  AccountingCategory,
  Collective,
  ManualPaymentProvider,
  sequelize,
  User,
} from '../../../../../../server/models';
import {
  fakeAccountingCategory,
  fakeActiveHost,
  fakeCollective,
  fakeEvent,
  fakeIncognitoProfile,
  fakeManualPaymentProvider,
  fakeMember,
  FakeOrder,
  fakeOrder,
  fakePrivateHost,
  fakePrivateOrganization,
  fakeTransaction,
  fakeUser,
  randStr,
} from '../../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../../utils';

const ordersQuery = gql`
  query Orders(
    $account: AccountReferenceInput
    $host: AccountReferenceInput
    $hostContext: HostContext
    $filter: AccountOrdersFilter
    $includeChildrenAccounts: Boolean
    $hostedAccounts: [AccountReferenceInput]
    $includeHostedAccounts: Boolean
    $accountingCategory: [String]
    $createdBy: [AccountReferenceInput]
    $searchTerm: String
  ) {
    orders(
      account: $account
      host: $host
      hostContext: $hostContext
      filter: $filter
      includeChildrenAccounts: $includeChildrenAccounts
      hostedAccounts: $hostedAccounts
      includeHostedAccounts: $includeHostedAccounts
      accountingCategory: $accountingCategory
      createdBy: $createdBy
      searchTerm: $searchTerm
    ) {
      totalCount
      nodes {
        id
        legacyId
        accountingCategory {
          code
        }
        toAccount {
          id
          legacyId
          slug
          ... on AccountWithHost {
            host {
              legacyId
              id
              name
            }
          }
        }
        fromAccount {
          id
          legacyId
          slug
        }
        createdByAccount {
          id
          legacyId
          slug
        }
      }
    }
  }
`;

const ordersWithPaymentFilterQuery = gql`
  query OrdersWithPaymentFilter(
    $account: AccountReferenceInput
    $filter: AccountOrdersFilter
    $hostContext: HostContext
    $paymentMethodService: [PaymentMethodService]
    $paymentMethodType: [PaymentMethodType]
    $manualPaymentProvider: [ManualPaymentProviderReferenceInput!]
  ) {
    orders(
      account: $account
      filter: $filter
      hostContext: $hostContext
      paymentMethodService: $paymentMethodService
      paymentMethodType: $paymentMethodType
      manualPaymentProvider: $manualPaymentProvider
    ) {
      totalCount
      nodes {
        id
        legacyId
        manualPaymentProvider {
          id
          name
        }
      }
    }
  }
`;

const ordersPrivateOrgQuery = gql`
  query OrdersPrivateOrg($account: AccountReferenceInput, $host: AccountReferenceInput, $filter: AccountOrdersFilter) {
    orders(account: $account, host: $host, filter: $filter) {
      totalCount
      nodes {
        description
      }
    }
  }
`;

const ordersWithCreatedByUsersQuery = gql`
  query OrdersWithCreatedByUsers(
    $account: AccountReferenceInput
    $hostContext: HostContext
    $filter: AccountOrdersFilter
    $includeChildrenAccounts: Boolean
    $expectedFundsFilter: ExpectedFundsFilter
    $status: [OrderStatus]
    $createdByUsersLimit: Int
    $createdByUsersOffset: Int
    $createdByUsersSearchTerm: String
  ) {
    orders(
      account: $account
      hostContext: $hostContext
      filter: $filter
      includeChildrenAccounts: $includeChildrenAccounts
      expectedFundsFilter: $expectedFundsFilter
      status: $status
    ) {
      totalCount
      createdByUsers(
        limit: $createdByUsersLimit
        offset: $createdByUsersOffset
        searchTerm: $createdByUsersSearchTerm
      ) {
        totalCount
        limit
        offset
        nodes {
          id
          legacyId
          slug
          name
        }
      }
    }
  }
`;

describe('server/graphql/v2/collection/OrdersCollectionQuery', () => {
  before(resetTestDB);

  describe('hostContext filter', () => {
    let host: Collective,
      hostChild: Collective,
      hostedCollective: Collective,
      childAccount: Collective,
      contributorUser: User,
      recipientCollective,
      orderToHost: FakeOrder,
      orderToHostChild: FakeOrder,
      orderToHostedCollective: FakeOrder,
      orderFromHost: FakeOrder,
      orderFromHostChild: FakeOrder,
      orderFromHostedCollective: FakeOrder;

    before(async () => {
      // Create a host account
      host = await fakeActiveHost();

      // Create a child account (event) directly under the host
      hostChild = await fakeEvent({
        ParentCollectiveId: host.id,
        approvedAt: new Date(),
        name: 'Host child',
      });

      // Create a hosted collective
      hostedCollective = await fakeCollective({
        HostCollectiveId: host.id,
        approvedAt: new Date(),
      });

      // Create a child account (event) under the hosted collective
      childAccount = await fakeEvent({
        ParentCollectiveId: hostedCollective.id,
        approvedAt: new Date(),
      });

      // Create a contributor user
      contributorUser = await fakeUser();

      // Create a recipient collective for outgoing orders
      recipientCollective = await fakeCollective();

      // Create an order to the host account itself (incoming)
      orderToHost = await fakeOrder({
        FromCollectiveId: contributorUser.CollectiveId,
        CollectiveId: host.id,
        status: OrderStatuses.PAID,
      });

      // Create an order to the host child account (incoming)
      orderToHostChild = await fakeOrder({
        FromCollectiveId: contributorUser.CollectiveId,
        CollectiveId: hostChild.id,
        status: OrderStatuses.PAID,
      });

      // Create an order to the hosted collective (incoming)
      orderToHostedCollective = await fakeOrder({
        FromCollectiveId: contributorUser.CollectiveId,
        CollectiveId: hostedCollective.id,
        status: OrderStatuses.PAID,
      });

      // Create an order to the child account (incoming)
      await fakeOrder({
        FromCollectiveId: contributorUser.CollectiveId,
        CollectiveId: childAccount.id,
        status: OrderStatuses.PAID,
      });

      // Create an order from the host account (outgoing)
      orderFromHost = await fakeOrder({
        FromCollectiveId: host.id,
        CollectiveId: recipientCollective.id,
        status: OrderStatuses.PAID,
      });

      // Create an order from the host child account (outgoing)
      orderFromHostChild = await fakeOrder({
        FromCollectiveId: hostChild.id,
        CollectiveId: recipientCollective.id,
        status: OrderStatuses.PAID,
      });

      // Create an order from the hosted collective (outgoing)
      orderFromHostedCollective = await fakeOrder({
        FromCollectiveId: hostedCollective.id,
        CollectiveId: recipientCollective.id,
        status: OrderStatuses.PAID,
      });

      // Create an order from the child account (outgoing)
      await fakeOrder({
        FromCollectiveId: childAccount.id,
        CollectiveId: recipientCollective.id,
        status: OrderStatuses.PAID,
      });
    });

    it('should return orders to host account, hosted accounts, and their children when hostContext is ALL', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: host.id },
        hostContext: 'ALL',
        filter: 'INCOMING',
      });

      expect(result.errors).to.not.exist;
      // When hostContext is set, children accounts are automatically included
      expect(result.data.orders.totalCount).to.eq(4);

      const collectiveIds = result.data.orders.nodes.map(node => node.toAccount.legacyId);
      expect(collectiveIds).to.include(host.id);
      expect(collectiveIds).to.include(hostChild.id);
      expect(collectiveIds).to.include(hostedCollective.id);
      expect(collectiveIds).to.include(childAccount.id);
    });

    it('should return only orders to the host account and its children when hostContext is INTERNAL', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: host.id },
        hostContext: 'INTERNAL',
        filter: 'INCOMING',
      });

      expect(result.errors).to.not.exist;
      // INTERNAL returns only the host account itself, but when hostContext is set, it includes children of the host
      // Since we have a child of the host (hostChild), it should return 2
      expect(result.data.orders.totalCount).to.eq(2);
      const collectiveIds = result.data.orders.nodes.map(node => node.toAccount.legacyId);
      expect(collectiveIds).to.include(host.id);
      expect(collectiveIds).to.include(hostChild.id);
      const orderIds = result.data.orders.nodes.map(node => node.legacyId);
      expect(orderIds).to.include(orderToHost.id);
      expect(orderIds).to.include(orderToHostChild.id);
    });

    it('should return only orders to hosted accounts and their children when hostContext is HOSTED', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: host.id },
        hostContext: 'HOSTED',
        filter: 'INCOMING',
      });

      expect(result.errors).to.not.exist;
      // When hostContext is set, children accounts are automatically included
      expect(result.data.orders.totalCount).to.eq(2);
      const collectiveIds = result.data.orders.nodes.map(node => node.toAccount.legacyId);
      expect(collectiveIds).to.include(hostedCollective.id);
      expect(collectiveIds).to.include(childAccount.id);
      expect(collectiveIds).to.not.include(host.id);
      const orderIds = result.data.orders.nodes.map(node => node.legacyId);
      expect(orderIds).to.include(orderToHostedCollective.id);
    });

    it('should work correctly with OUTGOING filter for all hostContext values', async () => {
      // Test INTERNAL with OUTGOING filter
      const resultInternal = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: host.id },
        hostContext: 'INTERNAL',
        filter: 'OUTGOING',
      });

      expect(resultInternal.errors).to.not.exist;
      expect(resultInternal.data.orders.totalCount).to.eq(2);
      const fromAccountIdsInternal = resultInternal.data.orders.nodes.map(node => node.fromAccount.legacyId);
      expect(fromAccountIdsInternal).to.include(host.id);
      expect(fromAccountIdsInternal).to.include(hostChild.id);
      const orderIdsInternal = resultInternal.data.orders.nodes.map(node => node.legacyId);
      expect(orderIdsInternal).to.include(orderFromHost.id);
      expect(orderIdsInternal).to.include(orderFromHostChild.id);

      // Test HOSTED with OUTGOING filter
      const resultHosted = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: host.id },
        hostContext: 'HOSTED',
        filter: 'OUTGOING',
      });

      expect(resultHosted.errors).to.not.exist;
      // When hostContext is set, children accounts are automatically included
      expect(resultHosted.data.orders.totalCount).to.eq(2);
      const fromAccountIdsHosted = resultHosted.data.orders.nodes.map(node => node.fromAccount.legacyId);
      expect(fromAccountIdsHosted).to.include(hostedCollective.id);
      expect(fromAccountIdsHosted).to.include(childAccount.id);
      expect(fromAccountIdsHosted).to.not.include(host.id);
      const orderIdsHosted = resultHosted.data.orders.nodes.map(node => node.legacyId);
      expect(orderIdsHosted).to.include(orderFromHostedCollective.id);

      // Test ALL with OUTGOING filter
      const resultAll = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: host.id },
        hostContext: 'ALL',
        filter: 'OUTGOING',
      });

      expect(resultAll.errors).to.not.exist;
      // When hostContext is set, children accounts are automatically included
      expect(resultAll.data.orders.totalCount).to.eq(4);
      const fromAccountIds = resultAll.data.orders.nodes.map(node => node.fromAccount.legacyId);
      expect(fromAccountIds).to.include(host.id);
      expect(fromAccountIds).to.include(hostChild.id);
      expect(fromAccountIds).to.include(hostedCollective.id);
      expect(fromAccountIds).to.include(childAccount.id);
    });

    it('should work correctly with INCOMING filter for all hostContext values', async () => {
      // Test INTERNAL with INCOMING filter
      const resultInternal = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: host.id },
        hostContext: 'INTERNAL',
        filter: 'INCOMING',
      });

      expect(resultInternal.errors).to.not.exist;
      expect(resultInternal.data.orders.totalCount).to.eq(2);
      const collectiveIdsInternal = resultInternal.data.orders.nodes.map(node => node.toAccount.legacyId);
      expect(collectiveIdsInternal).to.include(host.id);
      expect(collectiveIdsInternal).to.include(hostChild.id);

      // Test HOSTED with INCOMING filter
      const resultHosted = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: host.id },
        hostContext: 'HOSTED',
        filter: 'INCOMING',
      });

      expect(resultHosted.errors).to.not.exist;
      // When hostContext is set, children accounts are automatically included
      expect(resultHosted.data.orders.totalCount).to.eq(2);
      const collectiveIdsHosted = resultHosted.data.orders.nodes.map(node => node.toAccount.legacyId);
      expect(collectiveIdsHosted).to.include(hostedCollective.id);
      expect(collectiveIdsHosted).to.include(childAccount.id);

      // Test ALL with INCOMING filter
      const resultAll = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: host.id },
        hostContext: 'ALL',
        filter: 'INCOMING',
      });

      expect(resultAll.errors).to.not.exist;
      // When hostContext is set, children accounts are automatically included
      expect(resultAll.data.orders.totalCount).to.eq(4);
      const collectiveIdsAll = resultAll.data.orders.nodes.map(node => node.toAccount.legacyId);
      expect(collectiveIdsAll).to.include(host.id);
      expect(collectiveIdsAll).to.include(hostChild.id);
      expect(collectiveIdsAll).to.include(hostedCollective.id);
      expect(collectiveIdsAll).to.include(childAccount.id);
    });

    describe('with hostedAccounts and includeChildrenAccounts parameters', () => {
      it('should exclude children accounts when hostContext is not set and includeChildrenAccounts is false', async () => {
        const result = await graphqlQueryV2(ordersQuery, {
          account: { legacyId: hostedCollective.id },
          filter: 'INCOMING',
          includeChildrenAccounts: false,
        });

        expect(result.errors).to.not.exist;
        // When hostContext is not set, includeChildrenAccounts: false should exclude children
        expect(result.data.orders.totalCount).to.eq(1);
        expect(result.data.orders.nodes[0].toAccount.legacyId).to.eq(hostedCollective.id);
        const collectiveIds = result.data.orders.nodes.map(node => node.toAccount.legacyId);
        expect(collectiveIds).to.not.include(childAccount.id);
      });

      it('should include children accounts when hostContext is not set and includeChildrenAccounts is true', async () => {
        const result = await graphqlQueryV2(ordersQuery, {
          account: { legacyId: hostedCollective.id },
          filter: 'INCOMING',
          includeChildrenAccounts: true,
        });

        expect(result.errors).to.not.exist;
        // When hostContext is not set, includeChildrenAccounts: true should include children
        expect(result.data.orders.totalCount).to.eq(2);
        const collectiveIds = result.data.orders.nodes.map(node => node.toAccount.legacyId);
        expect(collectiveIds).to.include(hostedCollective.id);
        expect(collectiveIds).to.include(childAccount.id);
      });
      it('should return only orders for specified hosted accounts when hostContext is ALL and hostedAccounts is provided', async () => {
        const results = await graphqlQueryV2(ordersQuery, {
          account: { legacyId: host.id },
          hostContext: 'ALL',
          hostedAccounts: [{ legacyId: hostedCollective.id }],
          filter: 'INCOMING',
          includeChildrenAccounts: false,
        });

        expect(results.errors).to.not.exist;
        // Should only include the specified hosted account
        expect(results.data.orders.totalCount).to.eq(1);
        const collectiveIds = results.data.orders.nodes.map(node => node.toAccount.legacyId);
        expect(collectiveIds).to.not.include(host.id);
        expect(collectiveIds).to.include(hostedCollective.id);
      });
      it('should return orders for specified hosted accounts and their children when hostContext is ALL, hostedAccounts is provided, and includeChildrenAccounts is true', async () => {
        const result = await graphqlQueryV2(ordersQuery, {
          account: { legacyId: host.id },
          hostContext: 'ALL',
          hostedAccounts: [{ legacyId: hostedCollective.id }],
          filter: 'INCOMING',
          includeChildrenAccounts: true,
        });

        expect(result.errors).to.not.exist;
        // Should only include the specified hosted account and its children, not the host itself
        expect(result.data.orders.totalCount).to.eq(2);
        const collectiveIds = result.data.orders.nodes.map(node => node.toAccount.legacyId);
        expect(collectiveIds).to.not.include(host.id);
        expect(collectiveIds).to.include(hostedCollective.id);
        expect(collectiveIds).to.include(childAccount.id);
      });
      it('should reject hostedAccounts containing hosted collectives when hostContext is INTERNAL', async () => {
        const results = await graphqlQueryV2(ordersQuery, {
          account: { legacyId: host.id },
          hostContext: 'INTERNAL',
          hostedAccounts: [{ legacyId: hostedCollective.id }],
          filter: 'INCOMING',
        });

        // Should throw a Forbidden error
        expect(results.errors).to.exist;
        expect(results.errors![0].message).to.include(
          'You can only fetch orders from the host account or its children with host context set to INTERNAL',
        );
      });
      it('should return host account orders when hostContext is INTERNAL and host account is in hostedAccounts', async () => {
        const results = await graphqlQueryV2(ordersQuery, {
          account: { legacyId: host.id },
          hostContext: 'INTERNAL',
          hostedAccounts: [{ legacyId: host.id }],
          filter: 'INCOMING',
        });

        expect(results.errors).to.not.exist;
        // Should include host account order and its children, since hostContext is set to INTERNAL
        expect(results.data.orders.totalCount).to.eq(2);
      });

      it('should respect hostedAccounts filtering when hostContext is HOSTED', async () => {
        const extraHostedCollective = await fakeCollective({
          HostCollectiveId: host.id,
          approvedAt: new Date(),
        });
        const extraHostedOrder = await fakeOrder({
          FromCollectiveId: contributorUser.CollectiveId,
          CollectiveId: extraHostedCollective.id,
          status: OrderStatuses.PAID,
        });

        const results = await graphqlQueryV2(ordersQuery, {
          account: { legacyId: host.id },
          hostContext: 'HOSTED',
          hostedAccounts: [{ legacyId: hostedCollective.id }],
          filter: 'INCOMING',
        });

        expect(results.errors).to.not.exist;
        // Should only return orders for the requested hosted account
        expect(results.data.orders.totalCount).to.eq(1);
        const collectiveIds = results.data.orders.nodes.map(node => node.toAccount.legacyId);
        const orderIds = results.data.orders.nodes.map(node => node.legacyId);
        expect(collectiveIds).to.include(hostedCollective.id);
        expect(collectiveIds).to.not.include(extraHostedCollective.id);
        expect(collectiveIds).to.not.include(host.id);
        expect(orderIds).to.include(orderToHostedCollective.id);

        await extraHostedOrder.destroy();
        await extraHostedCollective.destroy();
      });
      it('should reject hostedAccounts from other hosts', async () => {
        // Create a second host
        const otherHost = await fakeActiveHost();

        // Create a hosted collective for the other host
        const otherHostedCollective = await fakeCollective({
          HostCollectiveId: otherHost.id,
          approvedAt: new Date(),
        });

        // Try to query orders for the first host using the other host's hosted collective
        const results = await graphqlQueryV2(ordersQuery, {
          account: { legacyId: host.id },
          hostContext: 'ALL',
          hostedAccounts: [{ legacyId: otherHostedCollective.id }],
          filter: 'INCOMING',
        });

        // Should throw a Forbidden error
        expect(results.errors).to.exist;
        expect(results.errors![0].message).to.include(
          'You can only fetch orders from hosted accounts of the specified account',
        );
      });

      it('should silently ignore includeChildrenAccounts when hostContext is set without hostedAccounts', async () => {
        // Test with ALL context - includeChildrenAccounts: true should be ignored
        const resultAll = await graphqlQueryV2(ordersQuery, {
          account: { legacyId: host.id },
          hostContext: 'ALL',
          filter: 'INCOMING',
          includeChildrenAccounts: true, // This will be ignored, children are included anyway
        });
        expect(resultAll.errors).to.not.exist;
        expect(resultAll.data.orders.totalCount).to.eq(4); // Children are included regardless

        // Test with HOSTED context
        const resultHosted = await graphqlQueryV2(ordersQuery, {
          account: { legacyId: host.id },
          hostContext: 'HOSTED',
          filter: 'INCOMING',
          includeChildrenAccounts: true, // This will be ignored
        });
        expect(resultHosted.errors).to.not.exist;
        expect(resultHosted.data.orders.totalCount).to.eq(2); // Children are included regardless

        // Test with INTERNAL context
        const resultInternal = await graphqlQueryV2(ordersQuery, {
          account: { legacyId: host.id },
          hostContext: 'INTERNAL',
          filter: 'INCOMING',
          includeChildrenAccounts: true, // This will be ignored
        });
        expect(resultInternal.errors).to.not.exist;
        expect(resultInternal.data.orders.totalCount).to.eq(2); // Host account and its child
      });
    });
  });

  describe('includeHostedAccounts (deprecated argument, without hostContext)', () => {
    let host: Collective,
      hostedCollective: Collective,
      childAccount: Collective,
      contributorUser,
      recipientCollective,
      orderToHost: FakeOrder,
      orderToHostedCollective: FakeOrder,
      orderToChildAccount: FakeOrder,
      orderFromHost: FakeOrder,
      orderFromHostedCollective: FakeOrder,
      orderFromChildAccount: FakeOrder;

    before(async () => {
      // Create a host account
      host = await fakeActiveHost();

      // Create a hosted collective
      hostedCollective = await fakeCollective({
        HostCollectiveId: host.id,
        approvedAt: new Date(),
      });

      // Create a child account (event) under the hosted collective
      childAccount = await fakeEvent({
        ParentCollectiveId: hostedCollective.id,
        approvedAt: new Date(),
      });

      // Create a contributor user
      contributorUser = await fakeUser();

      // Create a recipient collective for outgoing orders
      recipientCollective = await fakeCollective();

      // Create an order to the host account itself (incoming)
      orderToHost = await fakeOrder({
        FromCollectiveId: contributorUser.CollectiveId,
        CollectiveId: host.id,
        status: OrderStatuses.PAID,
      });

      // Create an order to the hosted collective (incoming)
      orderToHostedCollective = await fakeOrder({
        FromCollectiveId: contributorUser.CollectiveId,
        CollectiveId: hostedCollective.id,
        status: OrderStatuses.PAID,
      });

      // Create an order to the child account (incoming)
      orderToChildAccount = await fakeOrder({
        FromCollectiveId: contributorUser.CollectiveId,
        CollectiveId: childAccount.id,
        status: OrderStatuses.PAID,
      });

      // Create an order from the host account (outgoing)
      orderFromHost = await fakeOrder({
        FromCollectiveId: host.id,
        CollectiveId: recipientCollective.id,
        status: OrderStatuses.PAID,
      });

      // Create an order from the hosted collective (outgoing)
      orderFromHostedCollective = await fakeOrder({
        FromCollectiveId: hostedCollective.id,
        CollectiveId: recipientCollective.id,
        status: OrderStatuses.PAID,
      });

      // Create an order from the child account (outgoing)
      orderFromChildAccount = await fakeOrder({
        FromCollectiveId: childAccount.id,
        CollectiveId: recipientCollective.id,
        status: OrderStatuses.PAID,
      });
    });

    it('should return only orders to the host account when includeHostedAccounts is false (default) with INCOMING filter', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: host.id },
        filter: 'INCOMING',
        includeHostedAccounts: false,
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(1);
      expect(result.data.orders.nodes[0].toAccount.legacyId).to.eq(host.id);
      expect(result.data.orders.nodes[0].legacyId).to.eq(orderToHost.id);
    });

    it('should return only orders from the host account when includeHostedAccounts is false (default) with OUTGOING filter', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: host.id },
        filter: 'OUTGOING',
        includeHostedAccounts: false,
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(1);
      expect(result.data.orders.nodes[0].fromAccount.legacyId).to.eq(host.id);
      expect(result.data.orders.nodes[0].legacyId).to.eq(orderFromHost.id);
    });

    it('should return orders to host and hosted accounts when includeHostedAccounts is true with INCOMING filter', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: host.id },
        filter: 'INCOMING',
        includeHostedAccounts: true,
      });

      expect(result.errors).to.not.exist;
      // When includeHostedAccounts is true, children accounts are automatically included
      expect(result.data.orders.totalCount).to.eq(3);
      const collectiveIds = result.data.orders.nodes.map(node => node.toAccount.legacyId);
      const orderIds = result.data.orders.nodes.map(node => node.legacyId);
      expect(collectiveIds).to.include(host.id);
      expect(collectiveIds).to.include(hostedCollective.id);
      expect(collectiveIds).to.include(childAccount.id);
      expect(orderIds).to.include(orderToHost.id);
      expect(orderIds).to.include(orderToHostedCollective.id);
      expect(orderIds).to.include(orderToChildAccount.id);
    });

    it('should return orders from host and hosted accounts when includeHostedAccounts is true with OUTGOING filter', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: host.id },
        filter: 'OUTGOING',
        includeHostedAccounts: true,
      });

      expect(result.errors).to.not.exist;
      // When includeHostedAccounts is true, children accounts are automatically included
      expect(result.data.orders.totalCount).to.eq(3);
      const fromAccountIds = result.data.orders.nodes.map(node => node.fromAccount.legacyId);
      const orderIds = result.data.orders.nodes.map(node => node.legacyId);
      expect(fromAccountIds).to.include(host.id);
      expect(fromAccountIds).to.include(hostedCollective.id);
      expect(fromAccountIds).to.include(childAccount.id);
      expect(orderIds).to.include(orderFromHost.id);
      expect(orderIds).to.include(orderFromHostedCollective.id);
      expect(orderIds).to.include(orderFromChildAccount.id);
    });

    it('should work correctly without filter (both INCOMING and OUTGOING) when includeHostedAccounts is true', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: host.id },
        includeHostedAccounts: true,
        includeChildrenAccounts: false,
      });

      expect(result.errors).to.not.exist;
      // When includeHostedAccounts is true, children accounts are automatically included
      // 3 incoming (host + hosted + child) + 3 outgoing (host + hosted + child) = 6
      expect(result.data.orders.totalCount).to.eq(6);
      const toAccountIds = result.data.orders.nodes.filter(node => node.toAccount).map(node => node.toAccount.legacyId);
      const fromAccountIds = result.data.orders.nodes
        .filter(node => node.fromAccount)
        .map(node => node.fromAccount.legacyId);
      expect(toAccountIds).to.include(host.id);
      expect(toAccountIds).to.include(hostedCollective.id);
      expect(toAccountIds).to.include(childAccount.id);
      expect(fromAccountIds).to.include(host.id);
      expect(fromAccountIds).to.include(hostedCollective.id);
      expect(fromAccountIds).to.include(childAccount.id);
    });
  });

  describe('accountingCategory filter', () => {
    let collective: Collective,
      category1: AccountingCategory,
      category2: AccountingCategory,
      orderWithCategory1: FakeOrder,
      orderWithCategory2: FakeOrder,
      orderWithoutCategory: FakeOrder;

    before(async () => {
      collective = await fakeCollective();

      // Create accounting categories
      category1 = await fakeAccountingCategory({
        CollectiveId: collective.host!.id,
        code: 'CATEGORY-001',
        kind: 'CONTRIBUTION',
      });

      category2 = await fakeAccountingCategory({
        CollectiveId: collective.host!.id,
        code: 'CATEGORY-002',
        kind: 'CONTRIBUTION',
      });

      // Create orders with different accounting categories
      orderWithCategory1 = await fakeOrder({
        CollectiveId: collective.id,
        status: OrderStatuses.PAID,
        AccountingCategoryId: category1.id,
      });

      orderWithCategory2 = await fakeOrder({
        CollectiveId: collective.id,
        status: OrderStatuses.PAID,
        AccountingCategoryId: category2.id,
      });

      // Create an order without an accounting category
      orderWithoutCategory = await fakeOrder({
        CollectiveId: collective.id,
        status: OrderStatuses.PAID,
        AccountingCategoryId: null,
      });
    });

    it('should return only orders with requested categories', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        accountingCategory: [category1.code],
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(1);
      expect(result.data.orders.nodes[0].legacyId).to.eq(orderWithCategory1.id);
      expect(result.data.orders.nodes[0].accountingCategory.code).to.eq(category1.code);
    });

    it('should return orders matching multiple categories when multiple codes are provided', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        accountingCategory: [category1.code, category2.code],
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(2);
      const orderIds = result.data.orders.nodes.map(node => node.legacyId);
      expect(orderIds).to.include(orderWithCategory1.id);
      expect(orderIds).to.include(orderWithCategory2.id);
      expect(orderIds).to.not.include(orderWithoutCategory.id);
    });

    it('should return only orders without a category when passing __uncategorized__', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        accountingCategory: ['__uncategorized__'],
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(1);
      expect(result.data.orders.nodes[0].legacyId).to.eq(orderWithoutCategory.id);
      expect(result.data.orders.nodes[0].accountingCategory).to.be.null;
    });

    it('should return orders with category and uncategorized when both are requested', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        accountingCategory: [category1.code, '__uncategorized__'],
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(2);
      const orderIds = result.data.orders.nodes.map(node => node.legacyId);
      expect(orderIds).to.include(orderWithCategory1.id);
      expect(orderIds).to.include(orderWithoutCategory.id);
      expect(orderIds).to.not.include(orderWithCategory2.id);
    });
  });

  describe('createdBy argument', () => {
    let collective: Collective,
      user1: User,
      user2: User,
      user3,
      orderByUser1: FakeOrder,
      orderByUser2: FakeOrder,
      orderByUser3: FakeOrder;

    before(async () => {
      collective = await fakeCollective();

      // Create users
      user1 = await fakeUser();
      user2 = await fakeUser();
      user3 = await fakeUser();

      // Create orders by different users
      orderByUser1 = await fakeOrder({
        CollectiveId: collective.id,
        FromCollectiveId: user1.CollectiveId,
        CreatedByUserId: user1.id,
        status: OrderStatuses.PAID,
      });

      orderByUser2 = await fakeOrder({
        CollectiveId: collective.id,
        FromCollectiveId: user2.CollectiveId,
        CreatedByUserId: user2.id,
        status: OrderStatuses.PAID,
      });

      orderByUser3 = await fakeOrder({
        CollectiveId: collective.id,
        FromCollectiveId: user3.CollectiveId,
        CreatedByUserId: user3.id,
        status: OrderStatuses.PAID,
      });
    });

    it('should return only orders created by a single specified user', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        createdBy: [{ legacyId: user1.CollectiveId }],
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(1);
      expect(result.data.orders.nodes[0].legacyId).to.eq(orderByUser1.id);
      expect(result.data.orders.nodes[0].createdByAccount.legacyId).to.eq(user1.CollectiveId);
    });

    it('should return orders created by multiple specified users', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        createdBy: [{ legacyId: user1.CollectiveId }, { legacyId: user2.CollectiveId }],
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(2);
      const orderIds = result.data.orders.nodes.map(node => node.legacyId);
      expect(orderIds).to.include(orderByUser1.id);
      expect(orderIds).to.include(orderByUser2.id);
      expect(orderIds).to.not.include(orderByUser3.id);
    });

    it('should return empty results when no orders match the specified users', async () => {
      const otherUser = await fakeUser();

      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        createdBy: [{ legacyId: otherUser.CollectiveId }],
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(0);
      expect(result.data.orders.nodes).to.be.empty;
    });

    it('should throw an error when no users are found for the specified accounts', async () => {
      const collectiveWithoutUser = await fakeCollective();

      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        createdBy: [{ legacyId: collectiveWithoutUser.id }],
      });

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.include('No users found for the specified createdBy accounts');
    });
  });

  describe('searchTerm argument', () => {
    let collective: Collective, collectiveAdmin: User, user1: User, user2: User, order1: FakeOrder, order2: FakeOrder;

    before(async () => {
      collectiveAdmin = await fakeUser();
      collective = await fakeCollective({ admin: collectiveAdmin });

      // Create users with specific names for search testing
      user1 = await fakeUser(null, { name: 'Alice Anderson' });
      user2 = await fakeUser({ email: `bob${randStr()}@test.com` }, { name: 'Bob Builder' });

      // Create orders by different users
      order1 = await fakeOrder({
        CollectiveId: collective.id,
        FromCollectiveId: user1.CollectiveId,
        CreatedByUserId: user1.id,
        status: OrderStatuses.PAID,
      });

      order2 = await fakeOrder({
        CollectiveId: collective.id,
        FromCollectiveId: user2.CollectiveId,
        CreatedByUserId: user2.id,
        status: OrderStatuses.PAID,
      });
    });

    it("should return the order when the search term matches a user's name", async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        searchTerm: 'Alice',
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(1);
      const orderIds = result.data.orders.nodes.map(node => node.legacyId);
      expect(orderIds).to.include(order1.id);
    });

    it('returns the order when a collective admin searches by snapshot email', async () => {
      await collectiveAdmin.populateRoles({ force: true });
      const result = await graphqlQueryV2(
        ordersQuery,
        {
          account: { legacyId: collective.id },
          filter: 'INCOMING',
          searchTerm: user2.email,
        },
        collectiveAdmin,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(1);
      expect(result.data.orders.nodes.map(node => node.legacyId)).to.include(order2.id);
    });

    it('does not fail when searching for numbers that do not fit in a Postgres integer', async () => {
      for (const searchTerm of ['99999999999', '1'.repeat(400), '#99999999999', `#${'1'.repeat(400)}`]) {
        const result = await graphqlQueryV2(ordersQuery, {
          account: { legacyId: collective.id },
          filter: 'INCOMING',
          searchTerm,
        });

        expect(result.errors, searchTerm).to.not.exist;
        expect(result.data.orders.totalCount).to.eq(0);
      }
    });

    it('returns the order when a host admin searches by payment reference', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const hostedCollective = await fakeCollective({ HostCollectiveId: host.id });
      const reference = `veganizer donation ${randStr()}`;
      const order = await fakeOrder({
        CollectiveId: hostedCollective.id,
        status: OrderStatuses.PAID,
        data: { paymentReference: reference },
      });
      await fakeOrder({ CollectiveId: hostedCollective.id, status: OrderStatuses.PAID });
      await hostAdmin.populateRoles({ force: true });

      const args = { account: { legacyId: host.id }, hostContext: 'ALL', filter: 'INCOMING', searchTerm: reference };
      const result = await graphqlQueryV2(ordersQuery, args, hostAdmin);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.orders.nodes.map(node => node.legacyId)).to.deep.eq([order.id]);

      // Not searchable without admin access
      const publicResult = await graphqlQueryV2(ordersQuery, args, await fakeUser());
      expect(publicResult.errors).to.not.exist;
      expect(publicResult.data.orders.totalCount).to.eq(0);
    });

    it('does not return orders when searching by snapshot email without admin access', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        searchTerm: user2.email,
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(0);
    });

    describe('platform-wide search', () => {
      const expectLoginRequired = result => {
        expect(result.errors).to.exist;
        expect(result.errors[0].extensions.code).to.eq('Unauthorized');
        expect(result.errors[0].message).to.eq(
          'You must be logged in to search contributions across all accounts. Pass `account` or `host` to search the contributions of specific accounts.',
        );
      };

      it('requires unauthenticated users to pass an account scope', async () => {
        expectLoginRequired(await graphqlQueryV2(ordersQuery, { searchTerm: 'Alice Anderson' }));
        expectLoginRequired(await graphqlQueryV2(ordersQuery, { searchTerm: 'Alice Anderson', createdBy: [] }));
      });

      it('allows logged-in users to search across all accounts', async () => {
        const result = await graphqlQueryV2(ordersQuery, { searchTerm: 'Alice Anderson' }, await fakeUser());
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.orders.nodes.map(node => node.legacyId)).to.include(order1.id);
      });

      it('allows unauthenticated users to search the contributions of an account or a contributor', async () => {
        const scopes = [{ account: { legacyId: collective.id } }, { createdBy: [{ legacyId: user1.CollectiveId }] }];
        for (const scope of scopes) {
          const result = await graphqlQueryV2(ordersQuery, { ...scope, searchTerm: 'Alice Anderson' });
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.orders.totalCount).to.eq(1);
          expect(result.data.orders.nodes[0].legacyId).to.eq(order1.id);
        }
      });

      it('still allows unauthenticated users to list contributions across all accounts without a search term', async () => {
        const result = await graphqlQueryV2(ordersQuery, {});
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.orders.nodes.map(node => node.legacyId)).to.include.members([order1.id, order2.id]);
      });
    });
  });

  describe('searchTerm argument (live collective joins)', () => {
    let collective: Collective, fromUser, order: FakeOrder;

    before(async () => {
      collective = await fakeCollective({ name: 'Payee Collective Search', slug: 'payee-collective-search' });
      fromUser = await fakeUser(null, { name: 'Original From Name' });
      order = await fakeOrder({
        CollectiveId: collective.id,
        FromCollectiveId: fromUser.CollectiveId,
        CreatedByUserId: fromUser.id,
        status: OrderStatuses.PAID,
        data: {
          fromAccountInfo: {
            name: 'Stale Snapshot Name Only',
            email: fromUser.email,
          },
        },
      });
      const fromCollective = (await models.Collective.findByPk(fromUser.CollectiveId))!;
      await fromCollective.update({ name: 'Live From Collective Name', slug: 'live-from-collective-slug' });
    });

    it('matches fromCollective.name via live join when it differs from data.fromAccountInfo.name', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        searchTerm: 'Live From Collective',
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(1);
      expect(result.data.orders.nodes[0].legacyId).to.eq(order.id);
    });

    it('matches fromCollective.slug via live join', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        searchTerm: 'live-from-collective',
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(1);
      expect(result.data.orders.nodes[0].legacyId).to.eq(order.id);
    });

    it('matches collective.name via live join', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        searchTerm: 'Payee Collective',
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(1);
      expect(result.data.orders.nodes[0].legacyId).to.eq(order.id);
    });

    it('matches @slug shortcut on fromCollective slug', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        searchTerm: '@live-from-collective-slug',
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(1);
      expect(result.data.orders.nodes[0].legacyId).to.eq(order.id);
    });

    it('matches #id shortcut on order id', async () => {
      const result = await graphqlQueryV2(ordersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        searchTerm: `#${order.id}`,
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(1);
      expect(result.data.orders.nodes[0].legacyId).to.eq(order.id);
    });

    it('matches Users.email for host admin', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const hostedCollective = await fakeCollective({
        HostCollectiveId: host.id,
        approvedAt: new Date(),
        isActive: true,
      });
      // parseSearchTerm only treats addresses without hyphens in the local part as emails
      const contributor = await fakeUser({ email: `contributor${randStr()}@test.com` });
      const hostOrder = await fakeOrder({
        CollectiveId: hostedCollective.id,
        FromCollectiveId: contributor.CollectiveId,
        CreatedByUserId: contributor.id,
        status: OrderStatuses.PAID,
      });

      await hostAdmin.populateRoles({ force: true });
      const result = await graphqlQueryV2(
        ordersQuery,
        {
          account: { legacyId: host.id },
          hostContext: 'HOSTED',
          filter: 'INCOMING',
          searchTerm: contributor.email,
        },
        hostAdmin,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(1);
      expect(result.data.orders.nodes[0].legacyId).to.eq(hostOrder.id);
    });

    it('does not match Users.email without host admin', async () => {
      const host = await fakeActiveHost();
      const hostedCollective = await fakeCollective({
        HostCollectiveId: host.id,
        approvedAt: new Date(),
        isActive: true,
      });
      const contributor = await fakeUser({ email: `contributor${randStr()}@test.com` });
      await fakeOrder({
        CollectiveId: hostedCollective.id,
        FromCollectiveId: contributor.CollectiveId,
        CreatedByUserId: contributor.id,
        status: OrderStatuses.PAID,
      });

      const result = await graphqlQueryV2(ordersQuery, {
        host: { legacyId: host.id },
        filter: 'INCOMING',
        searchTerm: contributor.email,
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(0);
    });
  });

  describe('searchTerm argument (search arms and regular conditions)', () => {
    let sandbox: SinonSandbox,
      hostAdmin: User,
      host: Collective,
      hostedCollective: Collective,
      contributor: User,
      order: FakeOrder,
      mentioningOrder: FakeOrder;

    /**
     * Runs the search with the search arms, then with the regular conditions, and expects the same contributions from
     * both. `withSearchArms: false` is for searches that never use the search arms.
     */
    const expectSearchResults = async (searchTerm, expectedOrders, { withSearchArms = true } = {}) => {
      const expectedIds = expectedOrders.map(expectedOrder => expectedOrder.id).sort();
      const search = async () => {
        const variables = { account: { legacyId: host.id }, hostContext: 'HOSTED', filter: 'INCOMING', searchTerm };
        const result = await graphqlQueryV2(ordersQuery, variables, hostAdmin);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.orders.totalCount).to.eq(expectedIds.length);
        expect(result.data.orders.nodes.map(node => node.legacyId).sort()).to.deep.eq(expectedIds);
      };

      const buildSearchArms = sandbox.spy(SqlSearchLib, 'buildSearchArms');
      await search();
      expect(Boolean(await buildSearchArms.lastCall.returnValue)).to.eq(withSearchArms);

      buildSearchArms.restore();
      const withoutSearchArms = sandbox.stub(SqlSearchLib, 'buildSearchArms').resolves(null);
      await search();
      withoutSearchArms.restore();
    };

    before(async () => {
      hostAdmin = await fakeUser();
      host = await fakeActiveHost({ admin: hostAdmin });
      hostedCollective = await fakeCollective({
        HostCollectiveId: host.id,
        approvedAt: new Date(),
        isActive: true,
        name: `Parity Payee ${randStr()}`,
      });
      // parseSearchTerm only treats addresses without hyphens in the local part as emails
      contributor = await fakeUser(
        { email: `parity${randStr()}@test.com` },
        { name: "Ursula O'Parity", slug: `ursula-parity-${randStr().toLowerCase()}` },
      );
      order = await fakeOrder({
        CollectiveId: hostedCollective.id,
        FromCollectiveId: contributor.CollectiveId,
        CreatedByUserId: contributor.id,
        status: OrderStatuses.PAID,
        description: 'Yearly sponsorship',
        tags: ['paritytag'],
      });
      await order.update({
        data: {
          ...order.data,
          ponumber: 'PO-PARITY-42',
          fromAccountInfo: { name: 'Snapshot Parity', email: 'Snapshot.Parity@test.com' },
        },
      });
      mentioningOrder = await fakeOrder({
        CollectiveId: hostedCollective.id,
        status: OrderStatuses.PAID,
        description: 'On behalf of ursula',
      });
      // Same contributor, on another host
      await fakeOrder({
        FromCollectiveId: contributor.CollectiveId,
        CreatedByUserId: contributor.id,
        status: OrderStatuses.PAID,
        description: 'Yearly sponsorship',
      });

      await hostAdmin.populateRoles({ force: true });
    });

    beforeEach(() => {
      sandbox = sinon.createSandbox();
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('searches the name and slug of both accounts and the description', async () => {
      await expectSearchResults('ursula', [order, mentioningOrder]);
      await expectSearchResults("Ursula O'Parity", [order]);
      await expectSearchResults(contributor.collective!.slug, [order]);
      await expectSearchResults(hostedCollective.name, [order, mentioningOrder]);
      await expectSearchResults('yearly sponsorship', [order]);
      await expectSearchResults('no contribution matches this', []);
    });

    it('searches tags and the fields reserved to administrators', async () => {
      await expectSearchResults('paritytag', [order]);
      await expectSearchResults('PO-PARITY', [order]);
      await expectSearchResults('Snapshot Parity', [order]);
    });

    it('searches exact slugs, public IDs and emails', async () => {
      await expectSearchResults(`@${contributor.collective!.slug}`, [order]);
      await expectSearchResults('@ursula-parity', []);
      await expectSearchResults(contributor.collective!.publicId, [order]);
      await expectSearchResults(mentioningOrder.publicId, [mentioningOrder]);
      await expectSearchResults('snapshot.parity@test.com', [order]);
      await expectSearchResults(contributor.email, [order]);
      await expectSearchResults('nobody@test.com', []);
    });

    it('searches IDs', async () => {
      await expectSearchResults(`#${mentioningOrder.id}`, [mentioningOrder], { withSearchArms: false });
    });
  });

  describe('maxTotalCount argument', () => {
    const cappedOrdersQuery = gql`
      query CappedOrders($account: AccountReferenceInput, $maxTotalCount: Int, $limit: Int, $offset: Int) {
        orders(account: $account, filter: INCOMING, maxTotalCount: $maxTotalCount, limit: $limit, offset: $offset) {
          totalCount
          totalCountIsCapped
          nodes {
            id
          }
        }
      }
    `;

    let collective: Collective;

    before(async () => {
      collective = await fakeCollective();
      for (let i = 0; i < 5; i++) {
        await fakeOrder({ CollectiveId: collective.id, status: OrderStatuses.PAID });
      }
    });

    const queryOrders = async (variables = {}) => {
      const result = await graphqlQueryV2(cappedOrdersQuery, { account: { legacyId: collective.id }, ...variables });
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      return result.data.orders;
    };

    it('returns the exact total by default', async () => {
      const orders = await queryOrders();
      expect(orders.totalCount).to.eq(5);
      expect(orders.totalCountIsCapped).to.be.false;
    });

    it('caps the total when there are more orders', async () => {
      const orders = await queryOrders({ maxTotalCount: 3, limit: 2 });
      expect(orders.totalCount).to.eq(3);
      expect(orders.totalCountIsCapped).to.be.true;
      expect(orders.nodes).to.have.length(2);
    });

    it('returns the exact total when it is not above the maximum', async () => {
      for (const maxTotalCount of [5, 6, 1000]) {
        const orders = await queryOrders({ maxTotalCount });
        expect(orders.totalCount).to.eq(5);
        expect(orders.totalCountIsCapped).to.be.false;
      }
    });

    it('does not depend on the page', async () => {
      const orders = await queryOrders({ maxTotalCount: 4, limit: 2, offset: 4 });
      expect(orders.totalCount).to.eq(4);
      expect(orders.totalCountIsCapped).to.be.true;
      expect(orders.nodes).to.have.length(1);
    });

    it('rejects a maximum below 1', async () => {
      const result = await graphqlQueryV2(cappedOrdersQuery, {
        account: { legacyId: collective.id },
        maxTotalCount: 0,
      });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('maxTotalCount must be at least 1');
    });
  });

  describe('chargedDateFrom and chargedDateTo arguments', () => {
    const chargedOrdersQuery = gql`
      query ChargedOrders(
        $account: AccountReferenceInput
        $host: AccountReferenceInput
        $oppositeAccount: AccountReferenceInput
        $hostContext: HostContext
        $filter: AccountOrdersFilter
        $chargedDateFrom: DateTime
        $chargedDateTo: DateTime
      ) {
        orders(
          account: $account
          host: $host
          oppositeAccount: $oppositeAccount
          hostContext: $hostContext
          filter: $filter
          chargedDateFrom: $chargedDateFrom
          chargedDateTo: $chargedDateTo
        ) {
          totalCount
          nodes {
            legacyId
          }
        }
      }
    `;

    const daysAgo = (days: number) => moment.utc().subtract(days, 'days').toDate();
    const orders: Record<string, { id: number }> = {};
    let host: Collective, collective: Collective, contributor: Collective | undefined, otherContributor;

    before(async () => {
      host = await fakeActiveHost();
      collective = await fakeCollective({ HostCollectiveId: host.id, approvedAt: new Date() });
      contributor = (await fakeUser()).collective;
      otherContributor = (await fakeUser()).collective;

      const contribute = async (
        name: string,
        transactions: {
          createdAt: Date;
          clearedAt?: Date;
          kind?: TransactionKind;
          isRefund?: boolean;
          amount?: number;
        }[],
        fromCollective = contributor,
      ) => {
        const order = await fakeOrder({
          CollectiveId: collective.id,
          FromCollectiveId: fromCollective!.id,
          status: OrderStatuses.PAID,
        });
        for (const { createdAt, clearedAt, ...transaction } of transactions) {
          const { id } = await fakeTransaction({
            OrderId: order.id,
            CollectiveId: collective.id,
            FromCollectiveId: fromCollective!.id,
            HostCollectiveId: host.id,
            kind: TransactionKind.CONTRIBUTION,
            clearedAt: clearedAt || createdAt,
            ...transaction,
          });
          // Sequelize sets `createdAt` on create
          await sequelize.query(`UPDATE "Transactions" SET "createdAt" = :createdAt WHERE id = :id`, {
            replacements: { createdAt, id },
          });
        }
        orders[name] = order;
      };

      await contribute('chargedTwice', [{ createdAt: daysAgo(10) }, { createdAt: daysAgo(5) }]);
      await contribute('addedFunds', [{ createdAt: daysAgo(10), kind: TransactionKind.ADDED_FUNDS }]);
      await contribute('clearedInPeriod', [{ createdAt: daysAgo(50), clearedAt: daysAgo(10) }]);
      await contribute('chargedBefore', [{ createdAt: daysAgo(60) }]);
      await contribute('refund', [{ createdAt: daysAgo(10), isRefund: true }]);
      await contribute('debit', [{ createdAt: daysAgo(10), amount: -1000 }]);
      await contribute('otherKind', [{ createdAt: daysAgo(10), kind: TransactionKind.PLATFORM_TIP }]);
      await contribute('notCharged', []);
      await contribute('otherContributor', [{ createdAt: daysAgo(10) }], otherContributor);
    });

    const queryOrderIds = async (variables: Record<string, unknown>) => {
      const result = await graphqlQueryV2(chargedOrdersQuery, variables);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(result.data.orders.nodes.length);
      return result.data.orders.nodes.map(node => node.legacyId).sort();
    };

    const expectedIds = (...names: string[]) => names.map(name => orders[name].id).sort();

    // Accounts scoped queries check each order's transactions, host-wide queries join the period's charged orders:
    // both must return the same orders.
    const scopes = {
      'an account (incoming)': () => ({ account: { legacyId: collective.id }, filter: 'INCOMING' }),
      'a host (hostContext ALL)': () => ({ account: { legacyId: host.id }, hostContext: 'ALL', filter: 'INCOMING' }),
      'the host argument': () => ({ host: { legacyId: host.id } }),
    };

    for (const [scopeName, scope] of Object.entries(scopes)) {
      it(`returns the orders charged after chargedDateFrom, for ${scopeName}`, async () => {
        const ids = await queryOrderIds({ ...scope(), chargedDateFrom: daysAgo(30) });
        expect(ids).to.deep.eq(expectedIds('chargedTwice', 'addedFunds', 'clearedInPeriod', 'otherContributor'));
      });

      it(`returns the orders charged between chargedDateFrom and chargedDateTo, for ${scopeName}`, async () => {
        const ids = await queryOrderIds({ ...scope(), chargedDateFrom: daysAgo(90), chargedDateTo: daysAgo(30) });
        expect(ids).to.deep.eq(expectedIds('chargedBefore'));
      });
    }

    it('returns the charged orders between two accounts', async () => {
      const ids = await queryOrderIds({
        account: { legacyId: contributor!.id },
        oppositeAccount: { legacyId: collective.id },
        filter: 'OUTGOING',
        chargedDateFrom: daysAgo(30),
      });
      expect(ids).to.deep.eq(expectedIds('chargedTwice', 'addedFunds', 'clearedInPeriod'));
    });
  });

  describe('createdByUsers resolver', () => {
    let collective: Collective, childAccount, user1: User, user2: User, user3: User;

    before(async () => {
      collective = await fakeCollective();

      // Create a child account (event) under the collective
      childAccount = await fakeEvent({
        ParentCollectiveId: collective.id,
        approvedAt: new Date(),
      });

      // Create users with specific names for search testing
      user1 = await fakeUser(null, { name: 'Alice Anderson' });
      user2 = await fakeUser(null, { name: 'Bob Builder' });
      user3 = await fakeUser(null, { name: 'Charlie Charlie' });

      // Create orders by different users
      await fakeOrder({
        CollectiveId: collective.id,
        FromCollectiveId: user1.CollectiveId,
        CreatedByUserId: user1.id,
        status: OrderStatuses.PAID,
      });

      await fakeOrder({
        CollectiveId: collective.id,
        FromCollectiveId: user2.CollectiveId,
        CreatedByUserId: user2.id,
        status: OrderStatuses.PAID,
      });

      // Create order to child account
      await fakeOrder({
        CollectiveId: childAccount.id,
        FromCollectiveId: user3.CollectiveId,
        CreatedByUserId: user3.id,
        status: OrderStatuses.PAID,
      });
    });

    it('should return all users who created orders for INCOMING filter', async () => {
      const result = await graphqlQueryV2(ordersWithCreatedByUsersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.createdByUsers.totalCount).to.eq(2);
      const userCollectiveIds = result.data.orders.createdByUsers.nodes.map(node => node.legacyId);
      expect(userCollectiveIds).to.include(user1.CollectiveId);
      expect(userCollectiveIds).to.include(user2.CollectiveId);
      expect(userCollectiveIds).to.not.include(user3.CollectiveId); // Created order to child, not directly to collective
    });

    it('should include children accounts when includeChildrenAccounts is true', async () => {
      const result = await graphqlQueryV2(ordersWithCreatedByUsersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        includeChildrenAccounts: true,
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.createdByUsers.totalCount).to.eq(3);
      const userCollectiveIds = result.data.orders.createdByUsers.nodes.map(node => node.legacyId);
      expect(userCollectiveIds).to.include(user1.CollectiveId);
      expect(userCollectiveIds).to.include(user2.CollectiveId);
      expect(userCollectiveIds).to.include(user3.CollectiveId);
    });

    it('should throw error when filter is not provided', async () => {
      const result = await graphqlQueryV2(ordersWithCreatedByUsersQuery, {
        account: { legacyId: collective.id },
      });

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.include(
        'The `filter` argument (INCOMING or OUTGOING) is required when querying createdByUsers',
      );
    });

    it('should throw error when account is not provided', async () => {
      const result = await graphqlQueryV2(ordersWithCreatedByUsersQuery, {
        filter: 'INCOMING',
      });

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.include(
        'The `account` argument (or using `account.orders`) is required when querying createdByUsers',
      );
    });

    it('should support pagination with limit and offset', async () => {
      const result = await graphqlQueryV2(ordersWithCreatedByUsersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        createdByUsersLimit: 1,
        createdByUsersOffset: 0,
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.createdByUsers.totalCount).to.eq(2);
      expect(result.data.orders.createdByUsers.nodes.length).to.eq(1);
      expect(result.data.orders.createdByUsers.limit).to.eq(1);
      expect(result.data.orders.createdByUsers.offset).to.eq(0);

      // Test offset
      const resultWithOffset = await graphqlQueryV2(ordersWithCreatedByUsersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        createdByUsersLimit: 1,
        createdByUsersOffset: 1,
      });

      expect(resultWithOffset.errors).to.not.exist;
      expect(resultWithOffset.data.orders.createdByUsers.totalCount).to.eq(2);
      expect(resultWithOffset.data.orders.createdByUsers.nodes.length).to.eq(1);
      expect(resultWithOffset.data.orders.createdByUsers.offset).to.eq(1);
    });

    it('should support search by name', async () => {
      const result = await graphqlQueryV2(ordersWithCreatedByUsersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        createdByUsersSearchTerm: 'Alice',
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.createdByUsers.totalCount).to.eq(1);
      expect(result.data.orders.createdByUsers.nodes[0].name).to.eq('Alice Anderson');
    });

    it('should support search by slug', async () => {
      const userCollective = await user1.getCollective();

      const result = await graphqlQueryV2(ordersWithCreatedByUsersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        createdByUsersSearchTerm: userCollective.slug,
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.createdByUsers.totalCount).to.eq(1);
      expect(result.data.orders.createdByUsers.nodes[0].legacyId).to.eq(user1.CollectiveId);
    });

    it('should return empty results when search term does not match', async () => {
      const result = await graphqlQueryV2(ordersWithCreatedByUsersQuery, {
        account: { legacyId: collective.id },
        filter: 'INCOMING',
        createdByUsersSearchTerm: 'NonExistentName',
      });

      expect(result.errors).to.not.exist;
      expect(result.data.orders.createdByUsers.totalCount).to.eq(0);
      expect(result.data.orders.createdByUsers.nodes).to.be.empty;
    });

    describe('with hostContext', () => {
      let host: Collective, hostedCollective, hostUser: User, hostedUser: User;

      before(async () => {
        host = await fakeActiveHost();

        hostedCollective = await fakeCollective({
          HostCollectiveId: host.id,
          approvedAt: new Date(),
        });

        hostUser = await fakeUser(null, { name: 'Host User' });
        hostedUser = await fakeUser(null, { name: 'Hosted User' });

        // Create order to host
        await fakeOrder({
          CollectiveId: host.id,
          FromCollectiveId: hostUser.CollectiveId,
          CreatedByUserId: hostUser.id,
          status: OrderStatuses.PAID,
        });

        // Create order to hosted collective
        await fakeOrder({
          CollectiveId: hostedCollective.id,
          FromCollectiveId: hostedUser.CollectiveId,
          CreatedByUserId: hostedUser.id,
          status: OrderStatuses.PAID,
        });
      });

      it('should return users from both host and hosted accounts when hostContext is ALL', async () => {
        const result = await graphqlQueryV2(ordersWithCreatedByUsersQuery, {
          account: { legacyId: host.id },
          hostContext: 'ALL',
          filter: 'INCOMING',
        });

        expect(result.errors).to.not.exist;
        expect(result.data.orders.createdByUsers.totalCount).to.eq(2);
        const userCollectiveIds = result.data.orders.createdByUsers.nodes.map(node => node.legacyId);
        expect(userCollectiveIds).to.include(hostUser.CollectiveId);
        expect(userCollectiveIds).to.include(hostedUser.CollectiveId);
      });

      it('should return only host account users when hostContext is INTERNAL', async () => {
        const result = await graphqlQueryV2(ordersWithCreatedByUsersQuery, {
          account: { legacyId: host.id },
          hostContext: 'INTERNAL',
          filter: 'INCOMING',
        });

        expect(result.errors).to.not.exist;
        expect(result.data.orders.createdByUsers.totalCount).to.eq(1);
        expect(result.data.orders.createdByUsers.nodes[0].legacyId).to.eq(hostUser.CollectiveId);
      });

      it('should return only hosted account users when hostContext is HOSTED', async () => {
        const result = await graphqlQueryV2(ordersWithCreatedByUsersQuery, {
          account: { legacyId: host.id },
          hostContext: 'HOSTED',
          filter: 'INCOMING',
        });

        expect(result.errors).to.not.exist;
        expect(result.data.orders.createdByUsers.totalCount).to.eq(1);
        expect(result.data.orders.createdByUsers.nodes[0].legacyId).to.eq(hostedUser.CollectiveId);
      });
    });

    describe('with status filter', () => {
      let collective2: Collective, userPaid: User, userActive: User;

      before(async () => {
        collective2 = await fakeCollective();

        userPaid = await fakeUser(null, { name: 'Paid User' });
        userActive = await fakeUser(null, { name: 'Active User' });

        // Create paid order
        await fakeOrder({
          CollectiveId: collective2.id,
          FromCollectiveId: userPaid.CollectiveId,
          CreatedByUserId: userPaid.id,
          status: OrderStatuses.PAID,
        });

        // Create active order
        await fakeOrder({
          CollectiveId: collective2.id,
          FromCollectiveId: userActive.CollectiveId,
          CreatedByUserId: userActive.id,
          status: OrderStatuses.ACTIVE,
        });
      });

      it('should respect status filter', async () => {
        const resultPaid = await graphqlQueryV2(ordersWithCreatedByUsersQuery, {
          account: { legacyId: collective2.id },
          filter: 'INCOMING',
          status: ['PAID'],
        });

        expect(resultPaid.errors).to.not.exist;
        expect(resultPaid.data.orders.createdByUsers.totalCount).to.eq(1);
        expect(resultPaid.data.orders.createdByUsers.nodes[0].legacyId).to.eq(userPaid.CollectiveId);

        const resultActive = await graphqlQueryV2(ordersWithCreatedByUsersQuery, {
          account: { legacyId: collective2.id },
          filter: 'INCOMING',
          status: ['ACTIVE'],
        });

        expect(resultActive.errors).to.not.exist;
        expect(resultActive.data.orders.createdByUsers.totalCount).to.eq(1);
        expect(resultActive.data.orders.createdByUsers.nodes[0].legacyId).to.eq(userActive.CollectiveId);
      });
    });

    describe('with OUTGOING filter', () => {
      let fromCollective: Collective, recipient1, recipient2, outgoingUser1: User, outgoingUser2: User;

      before(async () => {
        fromCollective = await fakeCollective();
        recipient1 = await fakeCollective();
        recipient2 = await fakeCollective();

        outgoingUser1 = await fakeUser(null, { name: 'Outgoing User 1' });
        outgoingUser2 = await fakeUser(null, { name: 'Outgoing User 2' });

        // Create outgoing orders from the collective
        await fakeOrder({
          CollectiveId: recipient1.id,
          FromCollectiveId: fromCollective.id,
          CreatedByUserId: outgoingUser1.id,
          status: OrderStatuses.PAID,
        });

        await fakeOrder({
          CollectiveId: recipient2.id,
          FromCollectiveId: fromCollective.id,
          CreatedByUserId: outgoingUser2.id,
          status: OrderStatuses.PAID,
        });
      });

      it('should return users who created outgoing orders', async () => {
        const result = await graphqlQueryV2(ordersWithCreatedByUsersQuery, {
          account: { legacyId: fromCollective.id },
          filter: 'OUTGOING',
        });

        expect(result.errors).to.not.exist;
        expect(result.data.orders.createdByUsers.totalCount).to.eq(2);
        const userCollectiveIds = result.data.orders.createdByUsers.nodes.map(node => node.legacyId);
        expect(userCollectiveIds).to.include(outgoingUser1.CollectiveId);
        expect(userCollectiveIds).to.include(outgoingUser2.CollectiveId);
      });
    });
  });

  describe('incognito contributions', () => {
    let host,
      hostAdmin: User,
      collective: Collective,
      collectiveAdmin: User,
      contributor: User,
      incognitoProfile,
      publicContributor: User,
      randomUser: User;

    before(async () => {
      hostAdmin = await fakeUser();
      host = await fakeActiveHost({ admin: hostAdmin });
      collectiveAdmin = await fakeUser();
      collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin, approvedAt: new Date() });
      contributor = await fakeUser(null, { name: 'Secret Contributor' });
      incognitoProfile = await fakeIncognitoProfile(contributor);
      publicContributor = await fakeUser(null, { name: 'Public Contributor' });
      randomUser = await fakeUser();

      await fakeOrder({
        CollectiveId: collective.id,
        FromCollectiveId: incognitoProfile.id,
        CreatedByUserId: contributor.id,
        status: OrderStatuses.PAID,
      });
      await fakeOrder({
        CollectiveId: collective.id,
        FromCollectiveId: publicContributor.CollectiveId,
        CreatedByUserId: publicContributor.id,
        status: OrderStatuses.PAID,
      });
    });

    describe('createdByUsers', () => {
      const getCreatorIds = async remoteUser => {
        const result = await graphqlQueryV2(
          ordersWithCreatedByUsersQuery,
          { account: { legacyId: collective.id }, filter: 'INCOMING' },
          remoteUser,
        );
        expect(result.errors).to.not.exist;
        const ids = result.data.orders.createdByUsers.nodes.map(node => node.legacyId);
        expect(result.data.orders.createdByUsers.totalCount).to.eq(ids.length);
        return ids;
      };

      it('does not reveal the creator of incognito contributions to unauthenticated users', async () => {
        expect(await getCreatorIds(null)).to.deep.eq([publicContributor.CollectiveId]);
      });

      it('does not reveal the creator of incognito contributions to unrelated users', async () => {
        expect(await getCreatorIds(randomUser)).to.deep.eq([publicContributor.CollectiveId]);
      });

      it('does not reveal the creator of incognito contributions to collective admins', async () => {
        expect(await getCreatorIds(collectiveAdmin)).to.deep.eq([publicContributor.CollectiveId]);
      });

      it('does not leak the creator through the search term', async () => {
        const result = await graphqlQueryV2(ordersWithCreatedByUsersQuery, {
          account: { legacyId: collective.id },
          filter: 'INCOMING',
          createdByUsersSearchTerm: 'Secret Contributor',
        });
        expect(result.errors).to.not.exist;
        expect(result.data.orders.createdByUsers.totalCount).to.eq(0);
        expect(result.data.orders.createdByUsers.nodes).to.be.empty;
      });

      it('reveals the creator of incognito contributions to host admins', async () => {
        const ids = await getCreatorIds(hostAdmin);
        expect(ids).to.have.length(2);
        expect(ids).to.include.members([contributor.CollectiveId, publicContributor.CollectiveId]);
      });

      it('reveals the creator of incognito contributions to the contributor themselves', async () => {
        const ids = await getCreatorIds(contributor);
        expect(ids).to.have.length(2);
        expect(ids).to.include.members([contributor.CollectiveId, publicContributor.CollectiveId]);
      });
    });

    describe('createdBy', () => {
      const countOrdersCreatedByContributor = async remoteUser => {
        const result = await graphqlQueryV2(
          ordersQuery,
          {
            account: { legacyId: collective.id },
            filter: 'INCOMING',
            createdBy: [{ legacyId: contributor.CollectiveId }],
          },
          remoteUser,
        );
        expect(result.errors).to.not.exist;
        return result.data.orders.totalCount;
      };

      it('cannot be used to find incognito contributions of a user without permission', async () => {
        expect(await countOrdersCreatedByContributor(null)).to.eq(0);
        expect(await countOrdersCreatedByContributor(randomUser)).to.eq(0);
        expect(await countOrdersCreatedByContributor(collectiveAdmin)).to.eq(0);
      });

      it('returns incognito contributions to host admins and to the contributor themselves', async () => {
        expect(await countOrdersCreatedByContributor(hostAdmin)).to.eq(1);
        expect(await countOrdersCreatedByContributor(contributor)).to.eq(1);
      });
    });
  });

  describe('oppositeAccountScope filter', () => {
    const oppositeAccountScopeQuery = gql`
      query OrdersWithOppositeAccountScope(
        $account: AccountReferenceInput
        $host: AccountReferenceInput
        $hostContext: HostContext
        $filter: AccountOrdersFilter
        $oppositeAccountScope: OppositeAccountScope
      ) {
        orders(
          account: $account
          host: $host
          hostContext: $hostContext
          filter: $filter
          oppositeAccountScope: $oppositeAccountScope
        ) {
          totalCount
          nodes {
            id
            legacyId
            toAccount {
              id
              legacyId
              slug
            }
            fromAccount {
              id
              legacyId
              slug
            }
          }
        }
      }
    `;

    describe('with a fiscal host as account + hostContext ALL', () => {
      let host: Collective, hostedCollectiveA, hostedCollectiveB, externalCollective, externalUser;
      let internalIncomingOrder: FakeOrder,
        externalIncomingOrder: FakeOrder,
        internalOutgoingOrder: FakeOrder,
        externalOutgoingOrder: FakeOrder;

      before(async () => {
        host = await fakeActiveHost();
        hostedCollectiveA = await fakeCollective({ HostCollectiveId: host.id, approvedAt: new Date() });
        hostedCollectiveB = await fakeCollective({ HostCollectiveId: host.id, approvedAt: new Date() });
        externalCollective = await fakeCollective();
        externalUser = await fakeUser();

        // Internal incoming: from hostedCollectiveB → hostedCollectiveA (both under same host)
        internalIncomingOrder = await fakeOrder({
          FromCollectiveId: hostedCollectiveB.id,
          CollectiveId: hostedCollectiveA.id,
          status: OrderStatuses.PAID,
        });

        // External incoming: from externalUser → hostedCollectiveA
        externalIncomingOrder = await fakeOrder({
          FromCollectiveId: externalUser.CollectiveId,
          CollectiveId: hostedCollectiveA.id,
          status: OrderStatuses.PAID,
        });

        // Internal outgoing: from hostedCollectiveA → hostedCollectiveB (both under same host)
        internalOutgoingOrder = await fakeOrder({
          FromCollectiveId: hostedCollectiveA.id,
          CollectiveId: hostedCollectiveB.id,
          status: OrderStatuses.PAID,
        });

        // External outgoing: from hostedCollectiveA → externalCollective
        externalOutgoingOrder = await fakeOrder({
          FromCollectiveId: hostedCollectiveA.id,
          CollectiveId: externalCollective.id,
          status: OrderStatuses.PAID,
        });
      });

      it('INCOMING + INTERNAL: returns only incoming orders where the sender is within the same host', async () => {
        const result = await graphqlQueryV2(oppositeAccountScopeQuery, {
          account: { legacyId: host.id },
          hostContext: 'ALL',
          filter: 'INCOMING',
          oppositeAccountScope: 'INTERNAL',
        });

        expect(result.errors).to.not.exist;
        // Both internal orders match: B→A is incoming to A (under host) with sender B (under host),
        // and A→B is incoming to B (under host) with sender A (under host)
        expect(result.data.orders.totalCount).to.eq(2);
        const orderIds = result.data.orders.nodes.map(n => n.legacyId);
        expect(orderIds).to.include(internalIncomingOrder.id);
        expect(orderIds).to.include(internalOutgoingOrder.id);
      });

      it('INCOMING + EXTERNAL: returns only incoming orders where the sender is outside the host', async () => {
        const result = await graphqlQueryV2(oppositeAccountScopeQuery, {
          account: { legacyId: host.id },
          hostContext: 'ALL',
          filter: 'INCOMING',
          oppositeAccountScope: 'EXTERNAL',
        });

        expect(result.errors).to.not.exist;
        expect(result.data.orders.totalCount).to.eq(1);
        expect(result.data.orders.nodes[0].legacyId).to.eq(externalIncomingOrder.id);
      });

      it('OUTGOING + INTERNAL: returns only outgoing orders where the recipient is within the same host', async () => {
        const result = await graphqlQueryV2(oppositeAccountScopeQuery, {
          account: { legacyId: host.id },
          hostContext: 'ALL',
          filter: 'OUTGOING',
          oppositeAccountScope: 'INTERNAL',
        });

        expect(result.errors).to.not.exist;
        // Both internal orders match: A→B is outgoing from A (under host) to B (under host),
        // and B→A is outgoing from B (under host) to A (under host)
        expect(result.data.orders.totalCount).to.eq(2);
        const orderIds = result.data.orders.nodes.map(n => n.legacyId);
        expect(orderIds).to.include(internalIncomingOrder.id);
        expect(orderIds).to.include(internalOutgoingOrder.id);
      });

      it('OUTGOING + EXTERNAL: returns only outgoing orders where the recipient is outside the host', async () => {
        const result = await graphqlQueryV2(oppositeAccountScopeQuery, {
          account: { legacyId: host.id },
          hostContext: 'ALL',
          filter: 'OUTGOING',
          oppositeAccountScope: 'EXTERNAL',
        });

        expect(result.errors).to.not.exist;
        expect(result.data.orders.totalCount).to.eq(1);
        expect(result.data.orders.nodes[0].legacyId).to.eq(externalOutgoingOrder.id);
      });

      it('INTERNAL without direction: returns orders where both sides are within the same host', async () => {
        const result = await graphqlQueryV2(oppositeAccountScopeQuery, {
          account: { legacyId: host.id },
          hostContext: 'ALL',
          oppositeAccountScope: 'INTERNAL',
        });

        expect(result.errors).to.not.exist;
        expect(result.data.orders.totalCount).to.eq(2);
        const orderIds = result.data.orders.nodes.map(n => n.legacyId);
        expect(orderIds).to.include(internalIncomingOrder.id);
        expect(orderIds).to.include(internalOutgoingOrder.id);
      });

      it('EXTERNAL without direction: returns orders where at least one side is outside the host', async () => {
        const result = await graphqlQueryV2(oppositeAccountScopeQuery, {
          account: { legacyId: host.id },
          hostContext: 'ALL',
          oppositeAccountScope: 'EXTERNAL',
        });

        expect(result.errors).to.not.exist;
        expect(result.data.orders.totalCount).to.eq(2);
        const orderIds = result.data.orders.nodes.map(n => n.legacyId);
        expect(orderIds).to.include(externalIncomingOrder.id);
        expect(orderIds).to.include(externalOutgoingOrder.id);
      });
    });

    describe('with a fiscal host as account (hasMoneyManagement)', () => {
      let host: Collective, hostedCollective, externalUser;
      let internalOrder: FakeOrder, externalOrder: FakeOrder;

      before(async () => {
        host = await fakeActiveHost();
        hostedCollective = await fakeCollective({ HostCollectiveId: host.id, approvedAt: new Date() });
        externalUser = await fakeUser();

        // Internal: from hostedCollective → host
        internalOrder = await fakeOrder({
          FromCollectiveId: hostedCollective.id,
          CollectiveId: host.id,
          status: OrderStatuses.PAID,
        });

        // External: from externalUser → host
        externalOrder = await fakeOrder({
          FromCollectiveId: externalUser.CollectiveId,
          CollectiveId: host.id,
          status: OrderStatuses.PAID,
        });
      });

      it('INCOMING + INTERNAL: sender is within the same host', async () => {
        const result = await graphqlQueryV2(oppositeAccountScopeQuery, {
          account: { legacyId: host.id },
          hostContext: 'ALL',
          filter: 'INCOMING',
          oppositeAccountScope: 'INTERNAL',
        });

        expect(result.errors).to.not.exist;
        expect(result.data.orders.totalCount).to.eq(1);
        expect(result.data.orders.nodes[0].legacyId).to.eq(internalOrder.id);
      });

      it('INCOMING + EXTERNAL: sender is outside the host', async () => {
        const result = await graphqlQueryV2(oppositeAccountScopeQuery, {
          account: { legacyId: host.id },
          hostContext: 'ALL',
          filter: 'INCOMING',
          oppositeAccountScope: 'EXTERNAL',
        });

        expect(result.errors).to.not.exist;
        expect(result.data.orders.totalCount).to.eq(1);
        expect(result.data.orders.nodes[0].legacyId).to.eq(externalOrder.id);
      });
    });

    describe('with a regular collective (account-level scoping)', () => {
      let collective: Collective, childEvent, externalUser;
      let internalIncomingOrder: FakeOrder,
        externalIncomingOrder: FakeOrder,
        internalOutgoingOrder: FakeOrder,
        externalOutgoingOrder: FakeOrder;

      before(async () => {
        collective = await fakeCollective();
        childEvent = await fakeEvent({ ParentCollectiveId: collective.id, approvedAt: new Date() });
        externalUser = await fakeUser();

        // Internal incoming: from childEvent → collective
        internalIncomingOrder = await fakeOrder({
          FromCollectiveId: childEvent.id,
          CollectiveId: collective.id,
          status: OrderStatuses.PAID,
        });

        // External incoming: from externalUser → collective
        externalIncomingOrder = await fakeOrder({
          FromCollectiveId: externalUser.CollectiveId,
          CollectiveId: collective.id,
          status: OrderStatuses.PAID,
        });

        // Internal outgoing: from collective → childEvent
        internalOutgoingOrder = await fakeOrder({
          FromCollectiveId: collective.id,
          CollectiveId: childEvent.id,
          status: OrderStatuses.PAID,
        });

        // External outgoing: from collective → some other collective
        const otherCollective = await fakeCollective();
        externalOutgoingOrder = await fakeOrder({
          FromCollectiveId: collective.id,
          CollectiveId: otherCollective.id,
          status: OrderStatuses.PAID,
        });
      });

      it('INCOMING + INTERNAL: returns orders from the account hierarchy (children)', async () => {
        const result = await graphqlQueryV2(oppositeAccountScopeQuery, {
          account: { legacyId: collective.id },
          filter: 'INCOMING',
          oppositeAccountScope: 'INTERNAL',
        });

        expect(result.errors).to.not.exist;
        expect(result.data.orders.totalCount).to.eq(1);
        expect(result.data.orders.nodes[0].legacyId).to.eq(internalIncomingOrder.id);
      });

      it('INCOMING + EXTERNAL: returns orders from outside the account hierarchy', async () => {
        const result = await graphqlQueryV2(oppositeAccountScopeQuery, {
          account: { legacyId: collective.id },
          filter: 'INCOMING',
          oppositeAccountScope: 'EXTERNAL',
        });

        expect(result.errors).to.not.exist;
        expect(result.data.orders.totalCount).to.eq(1);
        expect(result.data.orders.nodes[0].legacyId).to.eq(externalIncomingOrder.id);
      });

      it('OUTGOING + INTERNAL: returns orders to children of the account', async () => {
        const result = await graphqlQueryV2(oppositeAccountScopeQuery, {
          account: { legacyId: collective.id },
          filter: 'OUTGOING',
          oppositeAccountScope: 'INTERNAL',
        });

        expect(result.errors).to.not.exist;
        expect(result.data.orders.totalCount).to.eq(1);
        expect(result.data.orders.nodes[0].legacyId).to.eq(internalOutgoingOrder.id);
      });

      it('OUTGOING + EXTERNAL: returns orders to accounts outside the hierarchy', async () => {
        const result = await graphqlQueryV2(oppositeAccountScopeQuery, {
          account: { legacyId: collective.id },
          filter: 'OUTGOING',
          oppositeAccountScope: 'EXTERNAL',
        });

        expect(result.errors).to.not.exist;
        expect(result.data.orders.totalCount).to.eq(1);
        expect(result.data.orders.nodes[0].legacyId).to.eq(externalOutgoingOrder.id);
      });
    });

    describe('validation', () => {
      it('throws an error when oppositeAccountScope is set without account', async () => {
        const result = await graphqlQueryV2(oppositeAccountScopeQuery, {
          oppositeAccountScope: 'INTERNAL',
        });

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include('oppositeAccountScope requires');
      });

      it('throws an error when oppositeAccountScope is used with the host argument', async () => {
        const host = await fakeActiveHost();
        const result = await graphqlQueryV2(oppositeAccountScopeQuery, {
          host: { legacyId: host.id },
          oppositeAccountScope: 'INTERNAL',
        });

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include('not supported with the `host` argument');
      });
    });
  });

  describe('manualPaymentProvider and OPENCOLLECTIVE+MANUAL filter', () => {
    let hostForMpp: Collective,
      collectiveForMpp,
      providerMpp: ManualPaymentProvider,
      orderWithMpp: FakeOrder,
      hostAdminUser: User;

    before(async () => {
      hostAdminUser = await fakeUser();
      hostForMpp = await fakeActiveHost({ admin: hostAdminUser.collective });
      collectiveForMpp = await fakeCollective({ HostCollectiveId: hostForMpp.id });
      providerMpp = await fakeManualPaymentProvider({
        CollectiveId: hostForMpp.id,
        name: 'Test Bank Transfer',
      });
      orderWithMpp = await fakeOrder({
        FromCollectiveId: (await fakeUser()).CollectiveId,
        CollectiveId: collectiveForMpp.id,
        ManualPaymentProviderId: providerMpp.id,
        PaymentMethodId: null,
        status: OrderStatuses.PAID,
      });
    });

    it('filters orders by manualPaymentProvider', async () => {
      const result = await graphqlQueryV2(
        ordersWithPaymentFilterQuery,
        {
          account: { legacyId: hostForMpp.id },
          filter: 'INCOMING',
          hostContext: 'ALL',
          manualPaymentProvider: [{ id: idEncode(providerMpp.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) }],
        },
        hostAdminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(1);
      expect(result.data.orders.nodes[0].legacyId).to.eq(orderWithMpp.id);
      expect(result.data.orders.nodes[0].manualPaymentProvider.id).to.eq(
        idEncode(providerMpp.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER),
      );
    });

    it('returns 403 when non-admin filters by manualPaymentProvider', async () => {
      const randomUser = await fakeUser();
      const result = await graphqlQueryV2(
        ordersWithPaymentFilterQuery,
        {
          account: { legacyId: hostForMpp.id },
          filter: 'INCOMING',
          manualPaymentProvider: [{ id: idEncode(providerMpp.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) }],
        },
        randomUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.include('admin of the host');
    });

    it('includes orders with ManualPaymentProviderId when filtering OPENCOLLECTIVE + MANUAL', async () => {
      const result = await graphqlQueryV2(
        ordersWithPaymentFilterQuery,
        {
          account: { legacyId: hostForMpp.id },
          filter: 'INCOMING',
          hostContext: 'ALL',
          paymentMethodService: ['OPENCOLLECTIVE'],
          paymentMethodType: ['MANUAL'],
        },
        hostAdminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.orders.totalCount).to.eq(1);
      expect(result.data.orders.nodes[0].legacyId).to.eq(orderWithMpp.id);
    });
  });

  describe('Order collection visibility for private organizations', () => {
    let privateHost: Collective;
    let privateCollective: Collective;
    let privateCollective2: Collective;
    let publicCollective: Collective;
    let contributorUser: User;
    let privateHostAdminUser: User;
    let privateCollectiveAdminUser: User;
    let privateCollective2AdminUser;
    let randomUser: User;
    let privateFromAccountOrder: FakeOrder;

    before(async () => {
      privateHostAdminUser = await fakeUser();
      privateHost = await fakePrivateHost({ admin: privateHostAdminUser.collective });
      privateCollectiveAdminUser = await fakeUser();
      privateCollective = await fakeCollective({
        HostCollectiveId: privateHost.id,
        isPrivate: true,
        approvedAt: new Date(),
        admin: privateCollectiveAdminUser.collective,
      });
      privateCollective2AdminUser = await fakeUser();
      privateCollective2 = await fakeCollective({
        HostCollectiveId: privateHost.id,
        isPrivate: true,
        approvedAt: new Date(),
        admin: privateCollective2AdminUser.collective,
      });
      const publicHost = await fakeActiveHost();
      publicCollective = await fakeCollective({ HostCollectiveId: publicHost.id, approvedAt: new Date() });
      contributorUser = await fakeUser();
      randomUser = await fakeUser();

      await fakeOrder({
        FromCollectiveId: contributorUser.CollectiveId,
        CollectiveId: privateCollective.id,
        CreatedByUserId: contributorUser.id,
        status: OrderStatuses.PAID,
        description: 'Order to private collective 1',
      });
      await fakeOrder({
        FromCollectiveId: contributorUser.CollectiveId,
        CollectiveId: privateCollective2.id,
        CreatedByUserId: contributorUser.id,
        status: OrderStatuses.PAID,
        description: 'Order to private collective 2',
      });
      await fakeOrder({
        FromCollectiveId: contributorUser.CollectiveId,
        CollectiveId: publicCollective.id,
        CreatedByUserId: contributorUser.id,
        status: OrderStatuses.PAID,
        description: 'Order to public collective',
      });

      const privateFromAccount = await fakePrivateOrganization();
      privateFromAccountOrder = await fakeOrder({
        FromCollectiveId: privateFromAccount.id,
        CollectiveId: publicCollective.id,
        CreatedByUserId: contributorUser.id,
        status: OrderStatuses.PAID,
        description: 'Order from private org to public collective',
      });
    });

    describe('when listing outgoing orders from an individual', () => {
      const queryFromContributorProfile = () => ({
        account: { legacyId: contributorUser.CollectiveId },
        filter: 'OUTGOING',
      });

      it('user can see own outgoing orders to private organizations', async () => {
        const result = await graphqlQueryV2(ordersPrivateOrgQuery, queryFromContributorProfile(), contributorUser);
        expect(result.errors).to.not.exist;
        const descriptions = result.data.orders.nodes.map(n => n.description);
        expect(descriptions).to.include.members([
          'Order to private collective 1',
          'Order to private collective 2',
          'Order to public collective',
        ]);
      });

      it('host admins can see outgoing orders to private organizations', async () => {
        const result = await graphqlQueryV2(ordersPrivateOrgQuery, queryFromContributorProfile(), privateHostAdminUser);
        expect(result.errors).to.not.exist;
        const descriptions = result.data.orders.nodes.map(n => n.description);
        expect(descriptions).to.include.members([
          'Order to private collective 1',
          'Order to private collective 2',
          'Order to public collective',
        ]);
      });

      it('collective admins can see outgoing orders to their private collective', async () => {
        const result = await graphqlQueryV2(
          ordersPrivateOrgQuery,
          queryFromContributorProfile(),
          privateCollectiveAdminUser,
        );
        expect(result.errors).to.not.exist;
        const descriptions = result.data.orders.nodes.map(n => n.description);
        expect(descriptions).to.include.members(['Order to private collective 1', 'Order to public collective']);
        expect(descriptions).to.not.include('Order to private collective 2');
      });

      it("random user can't see outgoing orders to private organizations", async () => {
        const result = await graphqlQueryV2(ordersPrivateOrgQuery, queryFromContributorProfile(), randomUser);
        expect(result.errors).to.not.exist;
        const descriptions = result.data.orders.nodes.map(n => n.description);
        expect(descriptions).to.eql(['Order to public collective']);
      });

      it("admin of other collective under same host can't see outgoing orders to private collective 2", async () => {
        const result = await graphqlQueryV2(
          ordersPrivateOrgQuery,
          queryFromContributorProfile(),
          privateCollectiveAdminUser,
        );
        expect(result.errors).to.not.exist;
        const descriptions = result.data.orders.nodes.map(n => n.description);
        expect(descriptions).to.not.include('Order to private collective 2');
      });

      it("unauthenticated can't see outgoing orders to private organizations", async () => {
        const result = await graphqlQueryV2(ordersPrivateOrgQuery, queryFromContributorProfile(), null);
        expect(result.errors).to.not.exist;
        const descriptions = result.data.orders.nodes.map(n => n.description);
        expect(descriptions).to.eql(['Order to public collective']);
      });
    });

    describe('private organizations', () => {
      const privateOrderForbiddenMessage =
        'One or more of the accounts are private. You must be a member to view them.';

      it("can't be queried by random user (account, host, outgoing from private profile)", async () => {
        for (const variables of [
          { account: { legacyId: privateCollective.id } },
          { host: { legacyId: privateHost.id } },
          { account: { legacyId: privateCollective.id }, filter: 'OUTGOING' },
        ]) {
          const result = await graphqlQueryV2(ordersPrivateOrgQuery, variables, randomUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(privateOrderForbiddenMessage);
        }
      });

      it("can't be queried by unauthenticated (account, host, outgoing from private profile)", async () => {
        for (const variables of [
          { account: { legacyId: privateCollective.id } },
          { host: { legacyId: privateHost.id } },
          { account: { legacyId: privateCollective.id }, filter: 'OUTGOING' },
        ]) {
          const result = await graphqlQueryV2(ordersPrivateOrgQuery, variables, null);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(privateOrderForbiddenMessage);
        }
      });

      it("can't be queried by other collective admin under same host", async () => {
        const result = await graphqlQueryV2(
          ordersPrivateOrgQuery,
          { account: { legacyId: privateCollective2.id } },
          privateCollectiveAdminUser,
        );
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq(privateOrderForbiddenMessage);
      });

      it('can be queried by collective admin', async () => {
        const result = await graphqlQueryV2(
          ordersPrivateOrgQuery,
          { account: { legacyId: privateCollective.id }, filter: 'INCOMING' },
          privateCollectiveAdminUser,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.orders.nodes.map(n => n.description)).to.include('Order to private collective 1');
      });

      it('can be queried by host admin', async () => {
        const result = await graphqlQueryV2(
          ordersPrivateOrgQuery,
          { host: { legacyId: privateHost.id } },
          privateHostAdminUser,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.orders.nodes.map(n => n.description)).to.include.members([
          'Order to private collective 1',
          'Order to private collective 2',
        ]);
      });

      it('blocks unauthenticated access to private fromAccount on public collective orders', async () => {
        const result = await graphqlQueryV2(ordersQuery, { account: { legacyId: publicCollective.id } }, null);

        expect(result.errors).to.exist;
        expect(
          result.errors!.some(error => error.message === 'This account is private. You must be a member to view it.'),
        ).to.be.true;
        const orderFromPrivateOrg = result.data.orders.nodes.find(
          node => node?.legacyId === privateFromAccountOrder.id,
        );
        expect(orderFromPrivateOrg?.fromAccount).to.be.null;
      });
    });

    describe('when listing the orders of a host', () => {
      let privateHostAccountantUser: User;
      let privateCollectiveAccountantUser: User;

      before(async () => {
        privateHostAccountantUser = await fakeUser();
        await fakeMember({
          CollectiveId: privateHost.id,
          MemberCollectiveId: privateHostAccountantUser.CollectiveId,
          role: MemberRoles.ACCOUNTANT,
        });
        privateCollectiveAccountantUser = await fakeUser();
        await fakeMember({
          CollectiveId: privateCollective.id,
          MemberCollectiveId: privateCollectiveAccountantUser.CollectiveId,
          role: MemberRoles.ACCOUNTANT,
        });
      });

      it('only host admins and accountants can list the orders of every hosted account', async () => {
        for (const user of [privateHostAdminUser, privateHostAccountantUser]) {
          const result = await graphqlQueryV2(ordersPrivateOrgQuery, { host: { legacyId: privateHost.id } }, user);
          expect(result.errors).to.not.exist;
          const descriptions = result.data.orders.nodes.map(n => n.description);
          expect(descriptions).to.include.members(['Order to private collective 1', 'Order to private collective 2']);
          expect(result.data.orders.totalCount).to.eq(descriptions.length);
        }
      });

      it('admins and accountants of a hosted account only list the orders of their own account', async () => {
        for (const user of [privateCollectiveAdminUser, privateCollectiveAccountantUser]) {
          const result = await graphqlQueryV2(ordersPrivateOrgQuery, { host: { legacyId: privateHost.id } }, user);
          expect(result.errors).to.not.exist;
          const descriptions = result.data.orders.nodes.map(n => n.description);
          expect(descriptions).to.include('Order to private collective 1');
          expect(descriptions).to.not.include('Order to private collective 2');
          expect(result.data.orders.totalCount).to.eq(descriptions.length);
        }
      });

      describe('through the host account, with the orders of its hosted accounts', () => {
        const hostedAccountsOrdersQuery = gql`
          query HostedAccountsOrders(
            $account: AccountReferenceInput!
            $hostContext: HostContext
            $hostedAccounts: [AccountReferenceInput!]
          ) {
            orders(account: $account, filter: OUTGOING, hostContext: $hostContext, hostedAccounts: $hostedAccounts) {
              totalCount
              nodes {
                description
              }
            }
          }
        `;

        before(async () => {
          await fakeOrder({
            FromCollectiveId: privateCollective2.id,
            CollectiveId: publicCollective.id,
            description: 'Order from private collective 2',
          });
        });

        const getVariables = () => [
          { account: { legacyId: privateHost.id }, hostContext: 'ALL' },
          { account: { legacyId: privateHost.id }, hostContext: 'HOSTED' },
          {
            account: { legacyId: privateHost.id },
            hostContext: 'HOSTED',
            hostedAccounts: [{ legacyId: privateCollective2.id }],
          },
        ];

        it('is only available to the admins and accountants of a private host', async () => {
          for (const variables of getVariables()) {
            for (const user of [privateCollectiveAdminUser, privateCollectiveAccountantUser]) {
              const result = await graphqlQueryV2(hostedAccountsOrdersQuery, variables, user);
              expect(result.errors).to.exist;
              expect(result.errors[0].extensions.code).to.eq('Forbidden');
              expect(result.data?.orders ?? null).to.be.null;
            }

            for (const user of [privateHostAdminUser, privateHostAccountantUser]) {
              const result = await graphqlQueryV2(hostedAccountsOrdersQuery, variables, user);
              expect(result.errors).to.not.exist;
              const descriptions = result.data.orders.nodes.map(n => n.description);
              expect(descriptions).to.include('Order from private collective 2');
            }
          }
        });

        it('does not apply to an account that is not a host', async () => {
          const variables = { account: { legacyId: privateCollective2.id }, hostContext: 'ALL' };
          for (const user of [privateHostAdminUser, privateHostAccountantUser]) {
            const result = await graphqlQueryV2(hostedAccountsOrdersQuery, variables, user);
            expect(result.errors).to.not.exist;
            const descriptions = result.data.orders.nodes.map(n => n.description);
            expect(descriptions).to.include('Order from private collective 2');
          }

          for (const user of [privateCollectiveAdminUser, randomUser, null]) {
            const result = await graphqlQueryV2(hostedAccountsOrdersQuery, variables, user);
            expect(result.errors).to.exist;
            expect(result.data?.orders ?? null).to.be.null;
          }
        });

        it('is available to everyone for a public host', async () => {
          const variables = { account: { legacyId: publicCollective.HostCollectiveId }, hostContext: 'ALL' };
          for (const user of [null, randomUser]) {
            const result = await graphqlQueryV2(hostedAccountsOrdersQuery, variables, user);
            expect(result.errors).to.not.exist;
          }
        });
      });

      it('lists the orders of a public host to everyone', async () => {
        for (const user of [null, randomUser, privateCollectiveAdminUser]) {
          const result = await graphqlQueryV2(
            ordersPrivateOrgQuery,
            { host: { legacyId: publicCollective.HostCollectiveId } },
            user,
          );
          expect(result.errors).to.not.exist;
          const descriptions = result.data.orders.nodes.map(n => n.description);
          expect(descriptions).to.include('Order to public collective');
          expect(result.data.orders.totalCount).to.eq(descriptions.length);
        }
      });
    });

    it('createdByUsers keeps the creators of orders to private accounts visible to the sender', async () => {
      const sender = await fakeUser();
      await fakeOrder({
        FromCollectiveId: sender.CollectiveId,
        CollectiveId: privateCollective.id,
        CreatedByUserId: sender.id,
        status: OrderStatuses.PAID,
      });

      const variables = { account: { legacyId: sender.CollectiveId }, filter: 'OUTGOING' };
      const resultAsSender = await graphqlQueryV2(ordersWithCreatedByUsersQuery, variables, sender);
      expect(resultAsSender.errors).to.not.exist;
      expect(resultAsSender.data.orders.totalCount).to.eq(1);
      expect(resultAsSender.data.orders.createdByUsers.totalCount).to.eq(1);
      expect(resultAsSender.data.orders.createdByUsers.nodes.map(n => n.legacyId)).to.deep.eq([sender.CollectiveId]);

      const resultAsRandomUser = await graphqlQueryV2(ordersWithCreatedByUsersQuery, variables, randomUser);
      expect(resultAsRandomUser.errors).to.not.exist;
      expect(resultAsRandomUser.data.orders.totalCount).to.eq(0);
      expect(resultAsRandomUser.data.orders.createdByUsers.totalCount).to.eq(0);
      expect(resultAsRandomUser.data.orders.createdByUsers.nodes).to.be.empty;
    });
  });

  describe('amount argument', () => {
    const amountQuery = gql`
      query OrdersByAmount($account: AccountReferenceInput!, $amount: AmountRangeInput!) {
        orders(account: $account, amount: $amount) {
          nodes {
            legacyId
          }
        }
      }
    `;

    let collective: Collective, freeOrderId: number, smallOrderId: number, bigOrderId: number;

    before(async () => {
      collective = await fakeCollective({ currency: 'USD' });
      const createOrder = (totalAmount: number) =>
        fakeOrder({ CollectiveId: collective.id, currency: 'USD', totalAmount, status: OrderStatuses.PAID });
      freeOrderId = (await createOrder(0)).id;
      smallOrderId = (await createOrder(1000)).id;
      bigOrderId = (await createOrder(10000)).id;
    });

    const fetchOrderIds = async (amount: Record<string, unknown>) => {
      const result = await graphqlQueryV2(amountQuery, { account: { legacyId: collective.id }, amount });
      expect(result.errors).to.not.exist;
      return result.data.orders.nodes.map(node => node.legacyId);
    };

    it('filters on a bound given as a value', async () => {
      expect(await fetchOrderIds({ gte: { value: 50, currency: 'USD' } })).to.have.members([bigOrderId]);
    });

    it('filters on a zero upper bound', async () => {
      expect(await fetchOrderIds({ lte: { valueInCents: 0, currency: 'USD' } })).to.have.members([freeOrderId]);
    });

    it('accepts a zero lower bound', async () => {
      expect(await fetchOrderIds({ gte: { valueInCents: 0, currency: 'USD' } })).to.have.members([
        freeOrderId,
        smallOrderId,
        bigOrderId,
      ]);
    });

    it('filters on a range starting at zero', async () => {
      const amount = { gte: { valueInCents: 0, currency: 'USD' }, lte: { valueInCents: 1000, currency: 'USD' } };
      expect(await fetchOrderIds(amount)).to.have.members([freeOrderId, smallOrderId]);
    });
  });
});
