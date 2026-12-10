import { expect } from 'chai';
import gql from 'fake-tag';

import OrderStatuses from '../../../../../server/constants/order-status';
import MemberRoles from '../../../../../server/constants/roles';
import { TransactionKind } from '../../../../../server/constants/transaction-kind';
import { invalidateContributorsCache } from '../../../../../server/lib/contributors';
import { Collective, Tier, User } from '../../../../../server/models';
import {
  fakeCollective,
  fakeMember,
  fakeOrder,
  fakeOrganization,
  fakePrivateOrganization,
  fakeTier,
  fakeTransaction,
  fakeUser,
} from '../../../../test-helpers/fake-data';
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

  describe('contributors', () => {
    const tierContributorsQuery = gql`
      query TierContributors($tierId: Int!, $limit: Int! = 100, $offset: Int! = 0) {
        tier(tier: { legacyId: $tierId }) {
          contributors(limit: $limit, offset: $offset) {
            totalCount
            nodes {
              id
              publicMessage
              totalAmountContributed {
                valueInCents
              }
              account {
                slug
                name
              }
            }
          }
        }
      }
    `;

    const accountContributorsQuery = gql`
      query AccountContributors($slug: String!) {
        account(slug: $slug) {
          ... on AccountWithContributions {
            contributors(roles: [BACKER]) {
              totalCount
              nodes {
                id
              }
            }
          }
        }
      }
    `;

    let collective: Collective, tier: Tier, otherTier: Tier;
    let publicUser: User, publicOrganization: Collective, privateOrganization: Collective;
    let privateOrganizationAdmin: User, randomUser: User;

    before(async () => {
      collective = await fakeCollective();
      tier = await fakeTier({ CollectiveId: collective.id });
      otherTier = await fakeTier({ CollectiveId: collective.id });
      publicUser = await fakeUser();
      publicOrganization = await fakeOrganization();
      privateOrganizationAdmin = await fakeUser();
      privateOrganization = await fakePrivateOrganization({ admin: privateOrganizationAdmin });
      randomUser = await fakeUser();

      const member = { CollectiveId: collective.id, role: MemberRoles.BACKER, TierId: tier.id };
      await fakeMember({ ...member, MemberCollectiveId: publicUser.CollectiveId, publicMessage: 'Happy to help' });
      await fakeMember({ ...member, MemberCollectiveId: publicOrganization.id });
      await fakeMember({ ...member, MemberCollectiveId: privateOrganization.id, publicMessage: 'From our team' });
      await fakeMember({ ...member, MemberCollectiveId: (await fakeUser()).CollectiveId, TierId: otherTier.id });
      await invalidateContributorsCache(collective.id);
    });

    const queryContributors = async (remoteUser: User | null, variables = {}) => {
      const result = await graphqlQueryV2(tierContributorsQuery, { tierId: tier.id, ...variables }, remoteUser);
      expect(result.errors).to.not.exist;
      return result.data.tier.contributors;
    };

    const getIds = contributors => contributors.nodes.map(node => node.id).sort();
    const publicContributorsIds = () => [publicUser.CollectiveId, publicOrganization.id].map(String).sort();

    it('returns the contributors of the tier who have a public profile', async () => {
      for (const remoteUser of [null, randomUser, publicUser, privateOrganizationAdmin]) {
        const contributors = await queryContributors(remoteUser);
        expect(getIds(contributors)).to.include.members(publicContributorsIds());
        const userNode = contributors.nodes.find(node => node.id === String(publicUser.CollectiveId));
        expect(userNode.account.slug).to.eq(publicUser.collective.slug);
        expect(userNode.publicMessage).to.eq('Happy to help');
      }
    });

    it('only returns and counts the contributors whose profile can be seen', async () => {
      for (const remoteUser of [null, randomUser, publicUser]) {
        const contributors = await queryContributors(remoteUser);
        expect(getIds(contributors)).to.deep.eq(publicContributorsIds());
        expect(contributors.totalCount).to.eq(2);
      }
    });

    it('returns contributors with a private profile to their admins', async () => {
      const contributors = await queryContributors(privateOrganizationAdmin);
      expect(contributors.totalCount).to.eq(3);
      expect(getIds(contributors)).to.deep.eq([...publicContributorsIds(), String(privateOrganization.id)].sort());
      const node = contributors.nodes.find(node => node.id === String(privateOrganization.id));
      expect(node.account.slug).to.eq(privateOrganization.slug);
      expect(node.account.name).to.eq(privateOrganization.name);
      expect(node.publicMessage).to.eq('From our team');
    });

    it('paginates over the contributors whose profile can be seen', async () => {
      const ids = [];
      for (const offset of [0, 1]) {
        const contributors = await queryContributors(null, { limit: 1, offset });
        expect(contributors.totalCount).to.eq(2);
        expect(contributors.nodes).to.have.length(1);
        ids.push(contributors.nodes[0].id);
      }

      expect(ids.sort()).to.deep.eq(publicContributorsIds());
      const lastPage = await queryContributors(null, { limit: 1, offset: 2 });
      expect(lastPage.nodes).to.be.empty;
      expect(lastPage.totalCount).to.eq(2);
    });

    it('returns the same contributors as the account for this tier', async () => {
      for (const [remoteUser, expectedCount] of [
        [null, 2],
        [privateOrganizationAdmin, 3],
      ] as const) {
        const result = await graphqlQueryV2(accountContributorsQuery, { slug: collective.slug }, remoteUser);
        expect(result.errors).to.not.exist;
        const accountContributorsIds = result.data.account.contributors.nodes.map(node => node.id);
        const tierContributors = await queryContributors(remoteUser);
        expect(tierContributors.totalCount).to.eq(expectedCount);
        expect(accountContributorsIds).to.include.members(getIds(tierContributors));
        // The account also has the contributor of the other tier
        expect(result.data.account.contributors.totalCount).to.eq(expectedCount + 1);
      }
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
      expect(result.data.tier.stats.contributorsCount).to.equal(2);
      const empty = await graphqlQueryV2(query, { tierId: (await fakeTier()).id });
      expect(empty.data.tier.stats.contributorsCount).to.equal(0);
    });
  });
});
