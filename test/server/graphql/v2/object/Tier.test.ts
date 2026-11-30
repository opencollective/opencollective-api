import { expect } from 'chai';
import gql from 'fake-tag';

import OrderStatuses from '../../../../../server/constants/order-status';
import { fakeOrder, fakeTier } from '../../../../test-helpers/fake-data';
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
    it('counts the distinct accounts that ordered the tier, as v1 totalDistinctOrders', async () => {
      const tier = await fakeTier();
      const other = await fakeTier({ CollectiveId: tier.CollectiveId });
      const first = await fakeOrder({ TierId: tier.id, CollectiveId: tier.CollectiveId });
      await fakeOrder({ TierId: tier.id, CollectiveId: tier.CollectiveId, FromCollectiveId: first.FromCollectiveId });
      await fakeOrder({ TierId: tier.id, CollectiveId: tier.CollectiveId, status: OrderStatuses.CANCELLED });
      await fakeOrder({ TierId: other.id, CollectiveId: tier.CollectiveId });

      const query = gql`
        query TierStats($tierId: Int!) {
          tier(tier: { legacyId: $tierId }) {
            stats {
              totalDistinctOrders
            }
          }
        }
      `;
      const result = await graphqlQueryV2(query, { tierId: tier.id });
      expect(result.errors).to.not.exist;
      expect(result.data.tier.stats.totalDistinctOrders).to.equal(2);
      const empty = await graphqlQueryV2(query, { tierId: (await fakeTier()).id });
      expect(empty.data.tier.stats.totalDistinctOrders).to.equal(0);
    });
  });
});
