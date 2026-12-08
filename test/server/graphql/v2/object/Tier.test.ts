import { expect } from 'chai';
import gql from 'fake-tag';

import OrderStatuses from '../../../../../server/constants/order-status';
import { TransactionKind } from '../../../../../server/constants/transaction-kind';
import { fakeOrder, fakeTier, fakeTransaction } from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const tierOrdersQuery = gql`
  query TierOrders($tierId: Int!, $limit: Int!, $offset: Int!) {
    tier(tier: { legacyId: $tierId }) {
      orders(limit: $limit, offset: $offset) {
        totalCount
        nodes {
          publicId
        }
      }
    }
  }
`;

describe('server/graphql/v2/object/Tier', () => {
  before(resetTestDB);

  describe('orders', () => {
    it('returns orders sorted by id, so that pages neither skip nor repeat orders', async () => {
      const tier = await fakeTier();
      const orders = [];
      for (let i = 0; i < 5; i++) {
        orders.push(await fakeOrder({ TierId: tier.id, CollectiveId: tier.CollectiveId }));
      }
      // Updating rows moves them in the table: without a sort, Postgres may return them in another order
      await orders[0].update({ description: 'Updated' });
      await orders[2].update({ description: 'Updated' });

      const ids = [];
      for (const offset of [0, 2, 4]) {
        const result = await graphqlQueryV2(tierOrdersQuery, { tierId: tier.id, limit: 2, offset });
        expect(result.errors).to.not.exist;
        expect(result.data.tier.orders.totalCount).to.equal(5);
        ids.push(...result.data.tier.orders.nodes.map(node => node.publicId));
      }

      expect(ids).to.deep.equal(orders.map(order => order.publicId));
    });
  });

  describe('stats', () => {
    it('counts the distinct accounts with a non-refunded contribution to the tier, like AccountStats.contributorsCount', async () => {
      const tier = await fakeTier();
      const other = await fakeTier({ CollectiveId: tier.CollectiveId });
      const CollectiveId = tier.CollectiveId;
      const credit = (order, data = {}) =>
        fakeTransaction({
          type: 'CREDIT',
          kind: TransactionKind.CONTRIBUTION,
          amount: 1000,
          CollectiveId,
          OrderId: order.id,
          FromCollectiveId: order.FromCollectiveId,
          ...data,
        });

      // Counted once even with two contributions
      const recurring = await fakeOrder({ TierId: tier.id, CollectiveId, status: OrderStatuses.ACTIVE });
      await credit(recurring);
      await credit(recurring);
      // Added funds count too
      const addedFunds = await fakeOrder({ TierId: tier.id, CollectiveId, status: OrderStatuses.PAID });
      await credit(addedFunds, { kind: TransactionKind.ADDED_FUNDS });
      // Refunded: not counted
      const refunded = await fakeOrder({ TierId: tier.id, CollectiveId, status: OrderStatuses.REFUNDED });
      const refundedCredit = await credit(refunded);
      const refund = await credit(refunded, { isRefund: true });
      await refundedCredit.update({ RefundTransactionId: refund.id });
      // Deleted order: not counted
      const deleted = await fakeOrder({ TierId: tier.id, CollectiveId, status: OrderStatuses.PAID });
      await credit(deleted);
      await deleted.destroy();
      // No transaction (pending, error, cancelled...): not counted
      await fakeOrder({ TierId: tier.id, CollectiveId, status: OrderStatuses.PENDING });
      // Other tier: not counted
      await credit(await fakeOrder({ TierId: other.id, CollectiveId, status: OrderStatuses.PAID }));

      // Free orders have no transaction: counted when completed (PAID or ACTIVE), not otherwise
      const free = (status, data = {}) => fakeOrder({ TierId: tier.id, CollectiveId, totalAmount: 0, status, ...data });
      await free(OrderStatuses.PAID);
      await free(OrderStatuses.ACTIVE);
      await free(OrderStatuses.CANCELLED);
      await free(OrderStatuses.EXPIRED);
      await free(OrderStatuses.REJECTED);
      await free(OrderStatuses.ERROR);
      await (await free(OrderStatuses.PAID)).destroy();
      // Free order from an account that also contributed: counted once
      await free(OrderStatuses.PAID, { FromCollectiveId: recurring.FromCollectiveId });
      // Free order on another tier: not counted
      await fakeOrder({ TierId: other.id, CollectiveId, totalAmount: 0, status: OrderStatuses.PAID });

      const query = gql`
        query TierStats($tierId: Int!) {
          tier(tier: { legacyId: $tierId }) {
            stats {
              contributorsCount
            }
          }
        }
      `;
      const result = await graphqlQueryV2(query, { tierId: tier.id });
      expect(result.errors).to.not.exist;
      expect(result.data.tier.stats.contributorsCount).to.equal(4);
      const empty = await graphqlQueryV2(query, { tierId: (await fakeTier()).id });
      expect(empty.data.tier.stats.contributorsCount).to.equal(0);
    });
  });
});
