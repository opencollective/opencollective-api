import { expect } from 'chai';

import { GraphQLComment } from '../../../../../server/graphql/v2/object/Comment';
import { User } from '../../../../../server/models';
import { fakeCollective, fakeComment, fakePrivateOrganization, fakeUser } from '../../../../test-helpers/fake-data';
import { makeRequest } from '../../../../utils';

const resolveField = async (field: 'account' | 'fromAccount', comment, remoteUser: User | null) => {
  await remoteUser?.populateRoles();
  return GraphQLComment.getFields()[field].resolve(comment, {}, makeRequest(remoteUser) as never, null);
};

describe('server/graphql/v2/object/Comment', () => {
  describe('fromAccount', () => {
    it('returns the author of the comment when their profile is public', async () => {
      const author = await fakeUser();
      const comment = await fakeComment({ FromCollectiveId: author.CollectiveId, CreatedByUserId: author.id });
      for (const remoteUser of [null, await fakeUser(), author]) {
        expect(await resolveField('fromAccount', comment, remoteUser)).to.have.property('id', author.CollectiveId);
      }
    });

    it('only returns the author of the comment to people who can see their profile', async () => {
      const author = await fakeUser(undefined, { isPrivate: true });
      const comment = await fakeComment({ FromCollectiveId: author.CollectiveId, CreatedByUserId: author.id });
      expect(await resolveField('fromAccount', comment, null)).to.be.null;
      expect(await resolveField('fromAccount', comment, await fakeUser())).to.be.null;
      expect(await resolveField('fromAccount', comment, author)).to.have.property('id', author.CollectiveId);
    });

    it('returns an organization with a private profile to its admins only', async () => {
      const admin = await fakeUser();
      const organization = await fakePrivateOrganization({ admin });
      const comment = await fakeComment({ FromCollectiveId: organization.id, CreatedByUserId: admin.id });
      expect(await resolveField('fromAccount', comment, null)).to.be.null;
      expect(await resolveField('fromAccount', comment, await fakeUser())).to.be.null;
      expect(await resolveField('fromAccount', comment, admin)).to.have.property('id', organization.id);
    });
  });

  describe('account', () => {
    it('returns the account of the comment when its profile is public', async () => {
      const collective = await fakeCollective();
      const comment = await fakeComment({ CollectiveId: collective.id });
      for (const remoteUser of [null, await fakeUser()]) {
        expect(await resolveField('account', comment, remoteUser)).to.have.property('id', collective.id);
      }
    });

    it('only returns the account of the comment to people who can see its profile', async () => {
      const admin = await fakeUser();
      const organization = await fakePrivateOrganization({ admin });
      const comment = await fakeComment({ CollectiveId: organization.id });
      expect(await resolveField('account', comment, null)).to.be.null;
      expect(await resolveField('account', comment, await fakeUser())).to.be.null;
      expect(await resolveField('account', comment, admin)).to.have.property('id', organization.id);
    });
  });
});
