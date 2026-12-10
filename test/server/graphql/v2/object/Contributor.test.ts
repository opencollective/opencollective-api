import { expect } from 'chai';

import MemberRoles from '../../../../../server/constants/roles';
import { GraphQLContributor } from '../../../../../server/graphql/v2/object/Contributor';
import { getContributorsForCollective, invalidateContributorsCache } from '../../../../../server/lib/contributors';
import { Collective, User } from '../../../../../server/models';
import {
  fakeCollective,
  fakeMember,
  fakeOrganization,
  fakePrivateOrganization,
  fakeUser,
} from '../../../../test-helpers/fake-data';
import { makeRequest } from '../../../../utils';

describe('server/graphql/v2/object/Contributor', () => {
  describe('image', () => {
    let publicOrganization: Collective, privateOrganization: Collective, privateOrganizationAdmin: User;
    let contributors: Awaited<ReturnType<typeof getContributorsForCollective>>['all'];

    const resolveImage = async (account: Collective, remoteUser: User | null) => {
      await remoteUser?.populateRoles();
      const contributor = contributors.find(contributor => contributor.id === account.id);
      expect(contributor).to.exist;
      return GraphQLContributor.getFields().image.resolve(contributor, {}, makeRequest(remoteUser), null);
    };

    before(async () => {
      const collective = await fakeCollective();
      publicOrganization = await fakeOrganization({ image: 'https://example.com/public-logo.png' });
      privateOrganizationAdmin = await fakeUser();
      privateOrganization = await fakePrivateOrganization({
        admin: privateOrganizationAdmin,
        image: 'https://example.com/private-logo.png',
      });

      const member = { CollectiveId: collective.id, role: MemberRoles.BACKER };
      await fakeMember({ ...member, MemberCollectiveId: publicOrganization.id });
      await fakeMember({ ...member, MemberCollectiveId: privateOrganization.id });
      await invalidateContributorsCache(collective.id);
      contributors = (await getContributorsForCollective(collective)).all;
    });

    it('returns the image of a contributor with a public profile', async () => {
      for (const remoteUser of [null, await fakeUser(), privateOrganizationAdmin]) {
        const image = await resolveImage(publicOrganization, remoteUser);
        expect(image).to.be.a('string');
        expect(image).to.include(`/${publicOrganization.slug}/`);
      }
    });

    it('only returns the image of a contributor to people who can see their profile', async () => {
      expect(await resolveImage(privateOrganization, null)).to.be.null;
      expect(await resolveImage(privateOrganization, await fakeUser())).to.be.null;

      const imageForAdmin = await resolveImage(privateOrganization, privateOrganizationAdmin);
      expect(imageForAdmin).to.be.a('string');
      expect(imageForAdmin).to.include(`/${privateOrganization.slug}/`);
    });
  });
});
