import { expect } from 'chai';
import gqlV1 from 'fake-tag';

import roles from '../../../../server/constants/roles';
import { executeOrder } from '../../../../server/lib/payments';
import { Collective, ConnectedAccount, User } from '../../../../server/models';
import * as store from '../../../stores';
import {
  fakeActiveHost,
  fakeCollective,
  fakeConnectedAccount,
  fakeMember,
  fakeOrganization,
  fakePrivateOrganization,
  fakeUser,
  fakeUserToken,
} from '../../../test-helpers/fake-data';
import * as utils from '../../../utils';

const collectiveQuery = gqlV1 /* GraphQL */ `
  query Collective($slug: String) {
    Collective(slug: $slug) {
      members {
        id
        role
        member {
          id
          slug
          name
        }
      }
      orders {
        id
        description
        totalAmount
        fromCollective {
          slug
          name
        }
      }
    }
  }
`;

const connectedAccountsQuery = gqlV1 /* GraphQL */ `
  query CollectiveConnectedAccounts($slug: String) {
    Collective(slug: $slug) {
      id
      slug
      connectedAccounts {
        id
        service
        hash
      }
    }
  }
`;

describe('server/graphql/v1/CollectiveInterface', () => {
  let adminUser, backerUser, user, incognitoCollective: Collective, hostCollective, collective, hostAdmin;

  before(async () => {
    await utils.resetTestDB();
    ({ user: adminUser } = await store.newUser('new admin user', { name: 'admin user' }));
    ({ user: backerUser } = await store.newUser('new backerUser', { name: 'backer user' }));
    ({ user } = await store.newUser('new user', { name: 'u ser' }));
    incognitoCollective = await store.newIncognitoProfile(user);
    ({ hostCollective, collective, hostAdmin } = await store.newCollectiveWithHost('test', 'USD', 'USD', 10));
    await collective.addUserWithRole(adminUser, 'ADMIN');
    await collective.addUserWithRole(backerUser, 'BACKER');
  });

  describe('making an incognito donation ', async () => {
    before(async () => {
      // Given the following order with a payment method
      const { order } = await store.newOrder({
        from: incognitoCollective,
        to: collective,
        amount: 2000,
        currency: 'USD',
        paymentMethodData: {
          customerId: 'new-user',
          service: 'opencollective',
          type: 'prepaid',
          initialBalance: 10000,
          currency: 'USD',
          data: { HostCollectiveId: hostCollective.id },
        },
      });

      // When the above order is executed; Then the transaction
      // should be unsuccessful.
      await executeOrder(user, order);
    });

    it("doesn't leak incognito info when querying the api not logged in", async () => {
      const res = await utils.graphqlQuery(collectiveQuery, {
        slug: collective.slug,
      });
      res.errors && console.error(res.errors[0]);
      expect(res.errors).to.not.exist;
      const collectiveData = res.data.Collective;
      expect(collectiveData).to.exist;
      expect(collectiveData.orders).to.not.be.empty;
      expect(collectiveData.orders[0].fromCollective.name).to.equal('incognito');
      expect(collectiveData.members.length).to.equal(4);

      expect(collectiveData.members.some(m => m.member?.id === incognitoCollective.id)).to.be.false;
      expect(collectiveData.members.filter(m => m.member === null)).to.have.length(1);
    });

    it("doesn't leak incognito info when querying the api logged in as another backer", async () => {
      const res = await utils.graphqlQuery(collectiveQuery, { slug: collective.slug }, backerUser);
      res.errors && console.error(res.errors[0]);
      expect(res.errors).to.not.exist;
      const collectiveData = res.data.Collective;
      expect(collectiveData.orders[0].fromCollective.name).to.equal('incognito');

      expect(collectiveData.members.some(m => m.member?.id === incognitoCollective.id)).to.be.false;
      expect(collectiveData.members.filter(m => m.member === null)).to.have.length(1);
    });

    it('do not expose incognito email to the collective admin', async () => {
      const res = await utils.graphqlQuery(collectiveQuery, { slug: collective.slug }, adminUser);
      res.errors && console.error(res.errors[0]);
      expect(res.errors).to.not.exist;
      const collectiveData = res.data.Collective;
      expect(collectiveData.orders[0].fromCollective.name).to.equal('incognito');

      const incognitoMember = collectiveData.members.find(m => m.member?.id === incognitoCollective.id);
      expect(incognitoMember.member.slug).to.not.be.null;
    });

    it('do not expose incognito email to the host admin', async () => {
      const res = await utils.graphqlQuery(collectiveQuery, { slug: collective.slug }, hostAdmin);
      res.errors && console.error(res.errors[0]);
      expect(res.errors).to.not.exist;
      const collectiveData = res.data.Collective;
      expect(collectiveData.orders[0].fromCollective.name).to.equal('incognito');

      expect(collectiveData.members.some(m => m.member?.id === incognitoCollective.id)).to.be.false;
      expect(collectiveData.members.filter(m => m.member === null)).to.have.length(1);
    });
  });

  describe('connectedAccounts', () => {
    let publicCollective: Collective, collectiveAdmin: User, nonAdminUser: User, connectedAccount: ConnectedAccount;

    /** Asserts that the response carries no connected account data at all */
    const expectNoConnectedAccountsLeak = res => {
      res.errors && console.error(res.errors[0]);
      expect(res.errors).to.not.exist;
      expect(res.data.Collective).to.exist;
      expect(res.data.Collective.connectedAccounts || []).to.have.length(0);
    };

    before(async () => {
      collectiveAdmin = await fakeUser();
      nonAdminUser = await fakeUser();
      publicCollective = await fakeCollective({ admin: collectiveAdmin });
      connectedAccount = await fakeConnectedAccount({
        CollectiveId: publicCollective.id,
        service: 'stripe',
        hash: 'a-secret-hash',
      });
    });

    it('does not leak connected accounts to unauthenticated users', async () => {
      const res = await utils.graphqlQuery(connectedAccountsQuery, { slug: publicCollective.slug });
      expectNoConnectedAccountsLeak(res);
    });

    it('does not leak connected accounts to logged-in users who are not admins', async () => {
      const res = await utils.graphqlQuery(connectedAccountsQuery, { slug: publicCollective.slug }, nonAdminUser);
      expectNoConnectedAccountsLeak(res);
    });

    it('returns connected accounts to admins of the collective', async () => {
      const res = await utils.graphqlQuery(connectedAccountsQuery, { slug: publicCollective.slug }, collectiveAdmin);
      res.errors && console.error(res.errors[0]);
      expect(res.errors).to.not.exist;
      const { connectedAccounts } = res.data.Collective;
      expect(connectedAccounts).to.have.length(1);
      expect(connectedAccounts[0].id).to.equal(connectedAccount.id);
      expect(connectedAccounts[0].service).to.equal('stripe');
      expect(connectedAccounts[0].hash).to.equal('a-secret-hash');
    });

    it('does not leak connected accounts to an admin whose OAuth token lacks the connectedAccounts scope', async () => {
      const userToken = await fakeUserToken({ user: collectiveAdmin, scope: ['account'] });
      const res = await utils.graphqlQuery(
        connectedAccountsQuery,
        { slug: publicCollective.slug },
        collectiveAdmin,
        undefined,
        null,
        null,
        userToken,
      );
      expectNoConnectedAccountsLeak(res);
    });

    it('returns connected accounts to an admin whose OAuth token has the connectedAccounts scope', async () => {
      const userToken = await fakeUserToken({ user: collectiveAdmin, scope: ['connectedAccounts'] });
      const res = await utils.graphqlQuery(
        connectedAccountsQuery,
        { slug: publicCollective.slug },
        collectiveAdmin,
        undefined,
        null,
        null,
        userToken,
      );
      res.errors && console.error(res.errors[0]);
      expect(res.errors).to.not.exist;
      expect(res.data.Collective.connectedAccounts).to.have.length(1);
      expect(res.data.Collective.connectedAccounts[0].id).to.equal(connectedAccount.id);
    });
  });
});

describe('server/graphql/v1/CollectiveInterface - members private accounts visibility', () => {
  const membersQuery = gqlV1 /* GraphQL */ `
    query CollectiveMembers($slug: String, $type: String, $role: String) {
      Collective(slug: $slug) {
        id
        members(type: $type, role: $role) {
          id
          role
          member {
            id
            slug
            name
          }
        }
      }
    }
  `;

  /** Extracts the slugs of the member accounts (backers) returned by the query */
  const getMemberSlugs = result => (result.data.Collective.members || []).map(m => m.member?.slug);
  /** Extracts the names of the member accounts (backers) returned by the query */
  const getMemberNames = result => (result.data.Collective.members || []).map(m => m.member?.name);

  let rootAdmin: User, privateOrgAdmin: User, otherPrivateOrgAdmin: User, randomUser: User, publicBacker: User;
  let publicCollective: Collective, privateOrg: Collective, publicOrg: Collective;

  before(async () => {
    await utils.resetTestDB();

    // --- Users ---
    rootAdmin = await fakeUser({ data: { isRoot: true } });
    privateOrgAdmin = await fakeUser();
    otherPrivateOrgAdmin = await fakeUser();
    randomUser = await fakeUser();
    publicBacker = await fakeUser();

    // Make the root user an admin of the platform collective so that `isRoot()` resolves to true
    await fakeMember({
      CollectiveId: 1,
      MemberCollectiveId: rootAdmin.CollectiveId,
      role: roles.ADMIN,
      CreatedByUserId: rootAdmin.id,
    });

    // --- A public collective backed by a private organization ---
    publicCollective = await fakeCollective();
    privateOrg = await fakePrivateOrganization({ admin: privateOrgAdmin.collective });
    publicOrg = await fakeOrganization();

    // An unrelated private organization: its admin has ADMIN/ACCOUNTANT roles on *a* private
    // account, which exercises the relaxation branch without granting access to `privateOrg`.
    await fakePrivateOrganization({ admin: otherPrivateOrgAdmin.collective });

    await fakeMember({ CollectiveId: publicCollective.id, MemberCollectiveId: privateOrg.id, role: roles.BACKER });
    await fakeMember({ CollectiveId: publicCollective.id, MemberCollectiveId: publicOrg.id, role: roles.BACKER });
    await fakeMember({
      CollectiveId: publicCollective.id,
      MemberCollectiveId: publicBacker.CollectiveId,
      role: roles.BACKER,
    });
  });

  describe('does not leak private accounts', () => {
    it('hides private organizations from unauthenticated users', async () => {
      const result = await utils.graphqlQuery(membersQuery, { slug: publicCollective.slug });
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(getMemberSlugs(result)).to.not.include(privateOrg.slug);
      expect(getMemberNames(result)).to.not.include(privateOrg.name);
    });

    it('hides private organizations from unrelated authenticated users', async () => {
      const result = await utils.graphqlQuery(membersQuery, { slug: publicCollective.slug }, randomUser);
      expect(result.errors).to.not.exist;
      expect(getMemberSlugs(result)).to.not.include(privateOrg.slug);
    });

    it('hides private organizations from admins of other private accounts', async () => {
      const result = await utils.graphqlQuery(membersQuery, { slug: publicCollective.slug }, otherPrivateOrgAdmin);
      expect(result.errors).to.not.exist;
      expect(getMemberSlugs(result)).to.not.include(privateOrg.slug);
    });

    it('hides private organizations when filtering on the account type', async () => {
      const result = await utils.graphqlQuery(membersQuery, {
        slug: publicCollective.slug,
        type: 'ORGANIZATION',
        role: roles.BACKER,
      });
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(getMemberSlugs(result)).to.deep.equal([publicOrg.slug]);
    });
  });

  describe('still returns the accounts that can legitimately be seen', () => {
    it('returns public members to unauthenticated users', async () => {
      const result = await utils.graphqlQuery(membersQuery, { slug: publicCollective.slug });
      expect(result.errors).to.not.exist;
      const slugs = getMemberSlugs(result);
      expect(slugs).to.include(publicOrg.slug);
      expect(slugs).to.include(publicBacker.collective.slug);
    });

    it('returns the private organization to its own admin', async () => {
      const result = await utils.graphqlQuery(membersQuery, { slug: publicCollective.slug }, privateOrgAdmin);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const slugs = getMemberSlugs(result);
      expect(slugs).to.include(privateOrg.slug);
      expect(slugs).to.include(publicOrg.slug);
      expect(slugs).to.include(publicBacker.collective.slug);
    });

    it('returns the private organization to its own admin when filtering on the account type', async () => {
      const result = await utils.graphqlQuery(
        membersQuery,
        { slug: publicCollective.slug, type: 'ORGANIZATION', role: roles.BACKER },
        privateOrgAdmin,
      );
      expect(result.errors).to.not.exist;
      expect(getMemberSlugs(result)).to.have.members([privateOrg.slug, publicOrg.slug]);
    });

    it('returns the private organization to root users', async () => {
      const result = await utils.graphqlQuery(membersQuery, { slug: publicCollective.slug }, rootAdmin);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(getMemberSlugs(result)).to.include(privateOrg.slug);
    });
  });
});

describe('server/graphql/v1/CollectiveInterface - hostCollective', () => {
  const hostCollectiveQuery = gqlV1 /* GraphQL */ `
    query Collective($slug: String) {
      Collective(slug: $slug) {
        id
        hostCollective {
          id
          slug
          name
        }
      }
    }
  `;

  let randomUser, privateOrgAdmin, privateOrg, publicOrg, accountLinkedToPrivateOrg, accountLinkedToPublicOrg;

  before(async () => {
    await utils.resetTestDB();
    randomUser = await fakeUser();
    privateOrgAdmin = await fakeUser();
    privateOrg = await fakePrivateOrganization({ admin: privateOrgAdmin });
    publicOrg = await fakeOrganization();
    const linkedTo = (account: Collective) =>
      ({ hostCollective: { id: account.id } }) as Parameters<typeof fakeCollective>[0]['settings'];
    accountLinkedToPrivateOrg = await fakeCollective({ settings: linkedTo(privateOrg) });
    accountLinkedToPublicOrg = await fakeCollective({ settings: linkedTo(publicOrg) });
  });

  it('is null when the account set in the settings is private and the user cannot see it', async () => {
    for (const remoteUser of [null, randomUser]) {
      const result = await utils.graphqlQuery(
        hostCollectiveQuery,
        { slug: accountLinkedToPrivateOrg.slug },
        remoteUser,
      );
      expect(result.errors).to.not.exist;
      expect(result.data.Collective.id).to.eq(accountLinkedToPrivateOrg.id);
      expect(result.data.Collective.hostCollective).to.be.null;
    }
  });

  it('returns the private account set in the settings to people who can see it', async () => {
    const result = await utils.graphqlQuery(
      hostCollectiveQuery,
      { slug: accountLinkedToPrivateOrg.slug },
      privateOrgAdmin,
    );
    expect(result.errors).to.not.exist;
    expect(result.data.Collective.hostCollective.slug).to.eq(privateOrg.slug);
  });

  it('returns a public account set in the settings', async () => {
    const result = await utils.graphqlQuery(hostCollectiveQuery, { slug: accountLinkedToPublicOrg.slug });
    expect(result.errors).to.not.exist;
    expect(result.data.Collective.hostCollective.slug).to.eq(publicOrg.slug);
  });

  it('returns the host itself when no account is set in the settings', async () => {
    const host = await fakeActiveHost();
    const result = await utils.graphqlQuery(hostCollectiveQuery, { slug: host.slug });
    expect(result.errors).to.not.exist;
    expect(result.data.Collective.hostCollective.id).to.eq(host.id);
  });
});
