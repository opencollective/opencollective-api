import { expect } from 'chai';
import gql from 'fake-tag';

import MemberRoles from '../../../../../server/constants/roles';
import models from '../../../../../server/models';
import { fakeCollective, fakeMember, fakeProject, fakeTier, fakeUser } from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

describe('server/graphql/v2/interface/AccountWithContributions', () => {
  before(resetTestDB);

  it('cannot start the resume contributions process when signed out', async () => {
    const collective = await fakeCollective();
    const query = gql`
      query CanStartResume($slug: String!) {
        account(slug: $slug) {
          ... on AccountWithContributions {
            canStartResumeContributionsProcess
          }
        }
      }
    `;

    const result = await graphqlQueryV2(query, { slug: collective.slug });
    expect(result.errors).to.not.exist;
    expect(result.data.account.canStartResumeContributionsProcess).to.be.false;
  });

  it('has not started the resume contributions process when the parent was deleted', async () => {
    const parent = await fakeCollective();
    const project = await fakeProject({ ParentCollectiveId: parent.id });
    await models.Collective.destroy({ where: { id: parent.id }, hooks: false });
    const query = gql`
      query HasResumeStarted($slug: String!) {
        account(slug: $slug) {
          ... on AccountWithContributions {
            hasResumeContributionsProcessStarted
          }
        }
      }
    `;

    const result = await graphqlQueryV2(query, { slug: project.slug });
    expect(result.errors).to.not.exist;
    expect(result.data.account.hasResumeContributionsProcessStarted).to.be.false;
  });

  describe('contributors', () => {
    const contributorsQuery = gql`
      query AccountContributors($slug: String!, $roles: [MemberRole], $tier: TierReferenceInput) {
        account(slug: $slug) {
          ... on AccountWithContributions {
            contributors(limit: 10, roles: $roles, tier: $tier) {
              totalCount
              nodes {
                id
              }
            }
          }
        }
      }
    `;

    let collective, tier, backerWithTier, backerWithoutTier, backerWithBoth, admin;

    before(async () => {
      collective = await fakeCollective();
      tier = await fakeTier({ CollectiveId: collective.id });
      [backerWithTier, backerWithoutTier, backerWithBoth, admin] = await Promise.all([
        fakeUser(),
        fakeUser(),
        fakeUser(),
        fakeUser(),
      ]);
      const addMember = (user, role, TierId) =>
        fakeMember({ CollectiveId: collective.id, MemberCollectiveId: user.CollectiveId, role, TierId });
      await addMember(backerWithTier, MemberRoles.BACKER, tier.id);
      await addMember(backerWithoutTier, MemberRoles.BACKER, null);
      await addMember(backerWithBoth, MemberRoles.BACKER, tier.id);
      await addMember(backerWithBoth, MemberRoles.BACKER, null);
      await addMember(admin, MemberRoles.ADMIN, null);
    });

    const queryContributors = async variables => {
      const result = await graphqlQueryV2(contributorsQuery, { slug: collective.slug, ...variables });
      expect(result.errors).to.not.exist;
      const { nodes, totalCount } = result.data.account.contributors;
      expect(totalCount).to.eq(nodes.length);
      return nodes.map(node => Number(node.id));
    };

    it('returns the contributors of all tiers by default', async () => {
      expect(await queryContributors({ roles: ['BACKER'] })).to.have.members(
        [backerWithTier, backerWithoutTier, backerWithBoth].map(user => user.CollectiveId),
      );
    });

    it('filters by tier', async () => {
      expect(await queryContributors({ tier: { legacyId: tier.id } })).to.have.members(
        [backerWithTier, backerWithBoth].map(user => user.CollectiveId),
      );
    });

    it('returns only the contributors without any tier when the tier is null', async () => {
      const ids = await queryContributors({ tier: null });
      expect(ids).to.include.members([backerWithoutTier.CollectiveId, admin.CollectiveId]);
      expect(ids).to.not.include.members([backerWithTier.CollectiveId]);
      expect(ids).to.not.include.members([backerWithBoth.CollectiveId]);
      expect(await queryContributors({ tier: null, roles: ['BACKER'] })).to.deep.eq([backerWithoutTier.CollectiveId]);
    });

    it('rejects the tier of another account', async () => {
      const otherTier = await fakeTier();
      const result = await graphqlQueryV2(contributorsQuery, {
        slug: collective.slug,
        tier: { legacyId: otherTier.id },
      });
      expect(result.errors[0].message).to.eq('Tier does not belong to this collective');
    });
  });
});
