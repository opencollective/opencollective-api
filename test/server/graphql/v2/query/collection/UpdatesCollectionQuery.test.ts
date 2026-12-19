import { expect } from 'chai';
import gql from 'fake-tag';

import { Collective, Update, User } from '../../../../../../server/models';
import {
  fakeActiveHost,
  fakeCollective,
  fakeOrganization,
  fakePrivateHost,
  fakePrivateOrganization,
  fakeUpdate,
  fakeUser,
} from '../../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../../utils';

const updatesCollectionQuery = gql`
  query Updates(
    $host: [AccountReferenceInput]
    $accountTag: [String]
    $accountType: [AccountType]
    $limit: Int! = 100
    $offset: Int! = 0
  ) {
    updates(host: $host, accountTag: $accountTag, accountType: $accountType, limit: $limit, offset: $offset) {
      totalCount
      nodes {
        publicId
        title
        account {
          slug
        }
        fromAccount {
          slug
        }
      }
    }
  }
`;

describe('server/graphql/v2/query/collection/UpdatesCollectionQuery', () => {
  let publicHost: Collective, publicCollective: Collective, publicOrganization: Collective;
  let privateOrganization: Collective, privateHost: Collective, privatelyHostedCollective: Collective;
  let privateOrganizationAdmin: User, privateHostAdmin: User;
  let collectiveUpdate: Update, organizationUpdate: Update;
  let privateOrganizationUpdate: Update, privatelyHostedCollectiveUpdate: Update;

  const published = { publishedAt: new Date(), isPrivate: false };
  const getIds = result => result.data.updates.nodes.map(node => node.publicId).sort();

  before(async function () {
    this.timeout(60_000);
    await resetTestDB();

    publicHost = await fakeActiveHost();
    publicCollective = await fakeCollective({ HostCollectiveId: publicHost.id, tags: ['climate'] });
    publicOrganization = await fakeOrganization({ tags: ['education'] });
    collectiveUpdate = await fakeUpdate({ CollectiveId: publicCollective.id, ...published });
    organizationUpdate = await fakeUpdate({ CollectiveId: publicOrganization.id, ...published });

    privateOrganizationAdmin = await fakeUser();
    privateOrganization = await fakePrivateOrganization({ admin: privateOrganizationAdmin, tags: ['climate'] });
    privateOrganizationUpdate = await fakeUpdate({ CollectiveId: privateOrganization.id, ...published });

    privateHostAdmin = await fakeUser();
    privateHost = await fakePrivateHost({ admin: privateHostAdmin });
    privatelyHostedCollective = await fakeCollective({ HostCollectiveId: privateHost.id, tags: ['climate'] });
    privatelyHostedCollectiveUpdate = await fakeUpdate({ CollectiveId: privatelyHostedCollective.id, ...published });
  });

  it('returns the published updates of public accounts', async () => {
    const result = await graphqlQueryV2(updatesCollectionQuery);
    expect(result.errors).to.not.exist;
    const node = result.data.updates.nodes.find(node => node.publicId === collectiveUpdate.publicId);
    expect(node).to.exist;
    expect(node.title).to.eq(collectiveUpdate.title);
    expect(node.account.slug).to.eq(publicCollective.slug);
    expect(node.fromAccount.slug).to.eq(collectiveUpdate.fromCollective.slug);
    expect(getIds(result)).to.include(organizationUpdate.publicId);
  });

  it('only returns updates of public accounts', async () => {
    expect(privatelyHostedCollective.isPrivate).to.be.true;

    for (const remoteUser of [null, await fakeUser(), privateOrganizationAdmin, privateHostAdmin]) {
      const result = await graphqlQueryV2(updatesCollectionQuery, {}, remoteUser);
      expect(result.errors).to.not.exist;
      expect(getIds(result)).to.deep.eq([collectiveUpdate.publicId, organizationUpdate.publicId].sort());
      expect(getIds(result)).to.not.include(privateOrganizationUpdate.publicId);
      expect(getIds(result)).to.not.include(privatelyHostedCollectiveUpdate.publicId);
      expect(result.data.updates.totalCount).to.eq(2);
    }
  });

  it('counts the same updates as the ones it returns when paginating', async () => {
    const firstPage = await graphqlQueryV2(updatesCollectionQuery, { limit: 1 });
    const secondPage = await graphqlQueryV2(updatesCollectionQuery, { limit: 1, offset: 1 });
    const thirdPage = await graphqlQueryV2(updatesCollectionQuery, { limit: 1, offset: 2 });
    expect(firstPage.data.updates.totalCount).to.eq(2);
    expect([...getIds(firstPage), ...getIds(secondPage)].sort()).to.deep.eq(
      [collectiveUpdate.publicId, organizationUpdate.publicId].sort(),
    );
    expect(getIds(thirdPage)).to.be.empty;
  });

  describe('filters', () => {
    it('by host', async () => {
      const result = await graphqlQueryV2(updatesCollectionQuery, { host: [{ slug: publicHost.slug }] });
      expect(result.errors).to.not.exist;
      expect(getIds(result)).to.deep.eq([collectiveUpdate.publicId]);
      expect(result.data.updates.totalCount).to.eq(1);
    });

    it('by host, for a host with private accounts', async () => {
      const result = await graphqlQueryV2(
        updatesCollectionQuery,
        { host: [{ slug: privateHost.slug }] },
        privateHostAdmin,
      );
      expect(result.errors).to.not.exist;
      expect(getIds(result)).to.be.empty;
      expect(result.data.updates.totalCount).to.eq(0);
    });

    it('by account tag', async () => {
      const result = await graphqlQueryV2(updatesCollectionQuery, { accountTag: ['climate'] });
      expect(result.errors).to.not.exist;
      expect(getIds(result)).to.deep.eq([collectiveUpdate.publicId]);
      expect(result.data.updates.totalCount).to.eq(1);
    });

    it('by account type', async () => {
      const organizations = await graphqlQueryV2(updatesCollectionQuery, { accountType: ['ORGANIZATION'] });
      expect(organizations.errors).to.not.exist;
      expect(getIds(organizations)).to.deep.eq([organizationUpdate.publicId]);
      expect(organizations.data.updates.totalCount).to.eq(1);

      const collectives = await graphqlQueryV2(updatesCollectionQuery, { accountType: ['COLLECTIVE'] });
      expect(collectives.errors).to.not.exist;
      expect(getIds(collectives)).to.deep.eq([collectiveUpdate.publicId]);
      expect(collectives.data.updates.totalCount).to.eq(1);
    });

    it('by host, account tag and account type together', async () => {
      const result = await graphqlQueryV2(updatesCollectionQuery, {
        host: [{ slug: publicHost.slug }],
        accountTag: ['climate'],
        accountType: ['COLLECTIVE'],
      });
      expect(result.errors).to.not.exist;
      expect(getIds(result)).to.deep.eq([collectiveUpdate.publicId]);

      const noMatch = await graphqlQueryV2(updatesCollectionQuery, {
        host: [{ slug: publicHost.slug }],
        accountTag: ['education'],
      });
      expect(noMatch.errors).to.not.exist;
      expect(getIds(noMatch)).to.be.empty;
      expect(noMatch.data.updates.totalCount).to.eq(0);
    });
  });
});
