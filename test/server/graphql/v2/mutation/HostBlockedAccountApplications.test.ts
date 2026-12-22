import { expect } from 'chai';
import { default as gql, default as gqlV1 } from 'fake-tag';

import roles from '../../../../../server/constants/roles';
import { blockAccount, unblockAccount } from '../../../../../server/lib/moderation/blocked-accounts';
import models from '../../../../../server/models';
import {
  fakeActiveHost,
  fakeCollective,
  fakeIncognitoProfile,
  fakeMemberInvitation,
  fakePlatformSubscription,
  fakeUser,
  randStr,
} from '../../../../test-helpers/fake-data';
import { graphqlQuery, graphqlQueryV2, resetTestDB } from '../../../../utils';

const REFUSAL = 'This fiscal host cannot accept this application';

const applyToHostMutation = gql`
  mutation ApplyToHost(
    $collective: AccountReferenceInput!
    $host: AccountReferenceInput!
    $inviteMembers: [InviteMemberInput]
  ) {
    applyToHost(collective: $collective, host: $host, inviteMembers: $inviteMembers) {
      id
    }
  }
`;

const createCollectiveMutation = gql`
  mutation CreateCollective(
    $collective: CollectiveCreateInput!
    $host: AccountReferenceInput
    $inviteMembers: [InviteMemberInput]
  ) {
    createCollective(collective: $collective, host: $host, inviteMembers: $inviteMembers) {
      id
    }
  }
`;

const createFundMutation = gql`
  mutation CreateFund($fund: FundCreateInput!, $host: AccountReferenceInput) {
    createFund(fund: $fund, host: $host) {
      id
    }
  }
`;

const createProjectMutation = gql`
  mutation CreateProject($project: ProjectCreateInput!, $parent: AccountReferenceInput!) {
    createProject(project: $project, parent: $parent) {
      id
    }
  }
`;

const editCollectiveMutationV1 = gqlV1`
  mutation EditCollective($collective: CollectiveInputType!) {
    editCollective(collective: $collective) {
      id
    }
  }
`;

describe('server/graphql/v2/mutation/FiscalHostBlockedAccount, host applications', () => {
  let host, hostAdmin, user, otherUser;

  beforeEach(async () => {
    await resetTestDB();
    hostAdmin = await fakeUser();
    host = await fakeActiveHost({ admin: hostAdmin, settings: { apply: true } });
    await fakePlatformSubscription({ CollectiveId: host.id, plan: { features: { FUNDS_GRANTS_MANAGEMENT: true } } });
    user = await fakeUser();
    otherUser = await fakeUser();
  });

  const block = () => blockAccount(host, user.collective, 'Fraud', hostAdmin);
  const newAccount = () => ({ name: 'New account', slug: randStr('new-account-'), description: 'New account' });
  const countApplications = () => models.HostApplication.count({ where: { HostCollectiveId: host.id } });

  describe('applying with an existing collective', () => {
    let collective;

    beforeEach(async () => {
      collective = await fakeCollective({ admin: user, HostCollectiveId: null, isActive: false, approvedAt: null });
      await collective.addUserWithRole(otherUser, 'ADMIN');
    });

    const apply = (remoteUser, { targetHost = host, account = collective, inviteMembers = undefined } = {}) =>
      graphqlQueryV2(
        applyToHostMutation,
        { collective: { legacyId: account.id }, host: { legacyId: targetHost.id }, inviteMembers },
        remoteUser,
      );
    const unhostedCollective = admin =>
      fakeCollective({ admin, HostCollectiveId: null, isActive: false, approvedAt: null });

    it('is refused to a blocked user, without creating an application', async () => {
      await block();
      const result = await apply(user);
      expect(result.errors?.[0]?.message).to.eq(REFUSAL);
      expect(await countApplications()).to.eq(0);
      expect((await collective.reload()).HostCollectiveId).to.be.null;
    });

    it('is refused to the other admins, as one of them is blocked', async () => {
      await block();
      const result = await apply(otherUser);
      expect(result.errors?.[0]?.message).to.eq(REFUSAL);
      expect(await countApplications()).to.eq(0);
    });

    it('remains possible when the blocked user is not an admin', async () => {
      const account = await unhostedCollective(otherUser);
      await account.addUserWithRole(user, 'MEMBER');
      await block();
      const result = await apply(otherUser, { account });
      expect(result.errors?.[0]?.message).to.not.exist;
      expect(await countApplications()).to.eq(1);
    });

    it('is refused when a blocked user has a pending invitation to be an admin', async () => {
      const account = await unhostedCollective(otherUser);
      await fakeMemberInvitation({
        CollectiveId: account.id,
        MemberCollectiveId: user.CollectiveId,
        role: roles.ADMIN,
      });
      await block();
      const result = await apply(otherUser, { account });
      expect(result.errors?.[0]?.message).to.eq(REFUSAL);
    });

    for (const [by, invitee] of Object.entries({
      account: () => ({ memberAccount: { legacyId: user.CollectiveId }, role: 'ADMIN' }),
      email: () => ({ memberInfo: { email: user.email.toUpperCase(), name: 'Invitee' }, role: 'ADMIN' }),
    })) {
      it(`is refused when the application invites a blocked user by ${by}`, async () => {
        const account = await unhostedCollective(otherUser);
        await block();
        const result = await apply(otherUser, { account, inviteMembers: [invitee()] });
        expect(result.errors?.[0]?.message).to.eq(REFUSAL);
        expect(await countApplications()).to.eq(0);
        expect(await models.MemberInvitation.count({ where: { CollectiveId: account.id } })).to.eq(0);
      });
    }

    it('does not check the invited incognito profiles, which cannot become admins', async () => {
      await block();
      for (const owner of [user, await fakeUser()]) {
        const incognito = await fakeIncognitoProfile(owner);
        // In the application
        const inviteMembers = [{ memberAccount: { legacyId: incognito.id }, role: 'ADMIN' }];
        const result = await apply(otherUser, { account: await unhostedCollective(otherUser), inviteMembers });
        expect(result.errors?.[0]?.message).to.eq('Cannot find invited user');

        // Before it
        const account = await unhostedCollective(otherUser);
        await fakeMemberInvitation({
          CollectiveId: account.id,
          MemberCollectiveId: incognito.id,
          role: roles.ADMIN,
        });
        expect((await apply(otherUser, { account })).errors).to.not.exist;
      }
    });

    it('remains possible to other fiscal hosts', async () => {
      await block();
      const otherHost = await fakeActiveHost({ settings: { apply: true } });
      const result = await apply(user, { targetHost: otherHost });
      expect(result.errors?.[0]?.message).to.not.exist;
    });

    it('is possible again once unblocked', async () => {
      await block();
      await unblockAccount(host, user.collective, hostAdmin);
      const result = await apply(user);
      expect(result.errors?.[0]?.message).to.not.exist;
    });

    it('is refused to a blocked user through the legacy mutation', async () => {
      await block();
      const result = await graphqlQuery(
        editCollectiveMutationV1,
        { collective: { id: collective.id, HostCollectiveId: host.id } },
        user,
      );
      expect(result.errors?.[0]?.message).to.eq(REFUSAL);
      expect((await collective.reload()).HostCollectiveId).to.be.null;
    });
  });

  // Each of these creates a new account under the host
  const creations = {
    'creating a collective': remoteUser => {
      const collective = newAccount();
      return {
        slug: collective.slug,
        run: () => graphqlQueryV2(createCollectiveMutation, { collective, host: { legacyId: host.id } }, remoteUser),
      };
    },
    'creating a fund': remoteUser => {
      const fund = newAccount();
      return {
        slug: fund.slug,
        run: () => graphqlQueryV2(createFundMutation, { fund, host: { legacyId: host.id } }, remoteUser),
      };
    },
  };

  for (const [name, prepare] of Object.entries(creations)) {
    describe(name, () => {
      it('is refused to a blocked user, without creating the account', async () => {
        await block();
        const { slug, run } = prepare(user);
        const result = await run();
        expect(result.errors?.[0]?.message).to.eq(REFUSAL);
        expect(await models.Collective.findOne({ where: { slug } })).to.be.null;
      });

      it('remains possible for other users', async () => {
        await block();
        const result = await prepare(otherUser).run();
        expect(result.errors?.[0]?.message).to.not.exist;
      });
    });
  }

  it('refuses creating a collective that invites a blocked user as admin', async () => {
    await block();
    const collective = newAccount();
    const inviteMembers = [{ memberAccount: { legacyId: user.CollectiveId }, role: 'ADMIN' }];
    const result = await graphqlQueryV2(
      createCollectiveMutation,
      { collective, host: { legacyId: host.id }, inviteMembers },
      otherUser,
    );
    expect(result.errors?.[0]?.message).to.eq(REFUSAL);
    expect(await models.Collective.findOne({ where: { slug: collective.slug } })).to.be.null;
  });

  it('does not find the incognito profiles invited to a new collective', async () => {
    await block();
    for (const owner of [user, await fakeUser()]) {
      const incognito = await fakeIncognitoProfile(owner);
      const inviteMembers = [{ memberAccount: { legacyId: incognito.id }, role: 'ADMIN' }];
      const result = await graphqlQueryV2(
        createCollectiveMutation,
        { collective: newAccount(), host: { legacyId: host.id }, inviteMembers },
        otherUser,
      );
      expect(result.errors?.[0]?.message).to.eq('Cannot find invited user');
    }
  });

  describe('creating a project under a hosted collective', () => {
    let parent;

    beforeEach(async () => {
      parent = await fakeCollective({ admin: user, HostCollectiveId: host.id });
      await parent.addUserWithRole(otherUser, 'ADMIN');
      await otherUser.populateRoles();
    });

    const createProject = (project, remoteUser) =>
      graphqlQueryV2(createProjectMutation, { project, parent: { legacyId: parent.id } }, remoteUser);

    it('is refused to a blocked user, without creating the project', async () => {
      await block();
      const project = newAccount();
      const result = await createProject(project, user);
      expect(result.errors?.[0]?.message).to.eq(REFUSAL);
      expect(await models.Collective.findOne({ where: { slug: project.slug } })).to.be.null;
    });

    it('is refused to the other admins, as one of them is blocked', async () => {
      await block();
      const result = await createProject(newAccount(), otherUser);
      expect(result.errors?.[0]?.message).to.eq(REFUSAL);
    });

    it('remains possible when no admin is blocked', async () => {
      const result = await createProject(newAccount(), otherUser);
      expect(result.errors?.[0]?.message).to.not.exist;
    });
  });
});
