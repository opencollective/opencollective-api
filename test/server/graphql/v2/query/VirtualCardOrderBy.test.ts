import { expect } from 'chai';
import gql from 'fake-tag';

import { User } from '../../../../../server/models';
import { fakeActiveHost, fakeCollective, fakeUser, fakeVirtualCard } from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

describe('server/graphql/v2 virtual cards with a null orderBy', () => {
  let admin: User, hostSlug: string, collectiveSlug: string;

  before(async () => {
    await resetTestDB();
    admin = await fakeUser();
    const host = await fakeActiveHost({ admin });
    const collective = await fakeCollective({ admin, HostCollectiveId: host.id });
    await fakeVirtualCard({ CollectiveId: collective.id, HostCollectiveId: host.id });
    hostSlug = host.slug;
    collectiveSlug = collective.slug;
  });

  it('lists the virtual cards of an account', async () => {
    const query = gql`
      query AccountVirtualCards($slug: String!) {
        account(slug: $slug) {
          virtualCards(orderBy: null) {
            totalCount
          }
        }
      }
    `;

    const result = await graphqlQueryV2(query, { slug: collectiveSlug }, admin);
    expect(result.errors).to.not.exist;
    expect(result.data.account.virtualCards.totalCount).to.equal(1);
  });

  it('lists the hosted virtual cards of a host', async () => {
    const query = gql`
      query HostedVirtualCards($slug: String!) {
        host(slug: $slug) {
          hostedVirtualCards(orderBy: null) {
            totalCount
          }
        }
      }
    `;

    const result = await graphqlQueryV2(query, { slug: hostSlug }, admin);
    expect(result.errors).to.not.exist;
    expect(result.data.host.hostedVirtualCards.totalCount).to.equal(1);
  });
});
