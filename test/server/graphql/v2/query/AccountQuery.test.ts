import { expect } from 'chai';
import gql from 'fake-tag';
import { shuffle, times } from 'lodash';

import { roles } from '../../../../../server/constants';
import { CollectiveType } from '../../../../../server/constants/collectives';
import OrderStatuses from '../../../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../../server/constants/paymentMethods';
import { EntityShortIdPrefix } from '../../../../../server/lib/permalink/entity-map';
import models, { Collective, PaymentMethod, User } from '../../../../../server/models';
import { randEmail } from '../../../../stores';
import {
  fakeCollective,
  fakeEvent,
  fakeHost,
  fakeMember,
  fakeOrder,
  fakeOrganization,
  fakePaymentMethod,
  fakeProject,
  fakeTransaction,
  fakeUpdate,
  fakeUser,
  fakeUserToken,
  fakeVendor,
  multiple,
} from '../../../../test-helpers/fake-data';
import { createPrivateAccountFixture } from '../../../../test-helpers/private-account-fixture';
import { graphqlQueryV2, oAuthGraphqlQueryV2, resetTestDB } from '../../../../utils';

const accountQuery = gql`
  query Account($slug: String!, $updatesOrder: UpdateChronologicalOrderInput) {
    account(slug: $slug) {
      id
      legalName
      emails
      supportedExpenseTypes
      location {
        address
      }
      memberOf {
        totalCount
        nodes {
          id
          account {
            id
            slug
          }
        }
      }
      updates(orderBy: $updatesOrder) {
        totalCount
        nodes {
          id
          createdAt
          publishedAt
        }
      }
      paymentMethodsWithPendingConfirmation {
        id
        legacyId
      }
      permissions {
        canDownloadPaymentReceipts {
          allowed
        }
      }
      stats {
        balance {
          value
          valueInCents
          currency
        }
      }
    }
  }
`;

describe('server/graphql/v2/query/AccountQuery', () => {
  before(resetTestDB);

  describe('legalName', () => {
    it('is public for host accounts', async () => {
      const hostAdminUser = await fakeUser();
      const randomUser = await fakeUser();
      const host = await fakeHost({ legalName: 'PRIVATE!', admin: hostAdminUser.collective });
      const resultUnauthenticated = await graphqlQueryV2(accountQuery, { slug: host.slug });
      const resultRandomUser = await graphqlQueryV2(accountQuery, { slug: host.slug }, randomUser);
      const resultHostAdmin = await graphqlQueryV2(accountQuery, { slug: host.slug }, hostAdminUser);
      expect(resultUnauthenticated.data.account.legalName).to.eq('PRIVATE!');
      expect(resultRandomUser.data.account.legalName).to.eq('PRIVATE!');
      expect(resultHostAdmin.data.account.legalName).to.eq('PRIVATE!');
    });

    it('is private for organization accounts', async () => {
      const adminUser = await fakeUser();
      const randomUser = await fakeUser();
      const host = await fakeOrganization({ legalName: 'PRIVATE!', admin: adminUser.collective });
      const resultUnauthenticated = await graphqlQueryV2(accountQuery, { slug: host.slug });
      const resultRandomUser = await graphqlQueryV2(accountQuery, { slug: host.slug }, randomUser);
      const resultAdmin = await graphqlQueryV2(accountQuery, { slug: host.slug }, adminUser);
      expect(resultUnauthenticated.data.account.legalName).to.be.null;
      expect(resultRandomUser.data.account.legalName).to.be.null;
      expect(resultAdmin.data.account.legalName).to.eq('PRIVATE!');
    });

    it('is private for user accounts', async () => {
      const randomUser = await fakeUser();
      const user = await fakeUser({}, { legalName: 'PRIVATE!' });
      const resultUnauthenticated = await graphqlQueryV2(accountQuery, { slug: user.collective!.slug });
      const resultRandomUser = await graphqlQueryV2(accountQuery, { slug: user.collective!.slug }, randomUser);
      const resultAdmin = await graphqlQueryV2(accountQuery, { slug: user.collective!.slug }, user);
      expect(resultUnauthenticated.data.account.legalName).to.be.null;
      expect(resultRandomUser.data.account.legalName).to.be.null;
      expect(resultAdmin.data.account.legalName).to.eq('PRIVATE!');
    });

    describe('for incognito', () => {
      it('is retrieved from the main profile', async () => {
        const user = await fakeUser(null as unknown as undefined, { legalName: 'My legal Name!' });
        const incognitoProfile = await user.collective!.getOrCreateIncognitoProfile();
        const result = await graphqlQueryV2(accountQuery, { slug: incognitoProfile.slug }, user);
        expect(result.data.account.legalName).to.eq('My legal Name!');
      });

      it('is only available for admin', async () => {
        const user = await fakeUser();
        const incognitoProfile = await user.collective!.getOrCreateIncognitoProfile();
        const result = await graphqlQueryV2(accountQuery, { slug: incognitoProfile.slug });
        expect(result.data.account.legalName).to.be.null;
      });

      it('is hidden from collective admins', async () => {
        const user = await fakeUser(null as unknown as undefined, { legalName: 'My legal Name!' });
        const incognitoProfile = await user.collective!.getOrCreateIncognitoProfile();
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({ admin: collectiveAdmin });
        await fakeMember({
          CollectiveId: collective.id,
          MemberCollectiveId: incognitoProfile.id,
          role: roles.BACKER,
        });

        const result = await graphqlQueryV2(accountQuery, { slug: incognitoProfile.slug }, collectiveAdmin);
        expect(result.data.account.legalName).to.be.null;
      });

      it('is visible to host admins', async () => {
        const user = await fakeUser(null as unknown as undefined, { legalName: 'My legal Name!' });
        const incognitoProfile = await user.collective!.getOrCreateIncognitoProfile();
        const hostAdmin = await fakeUser();
        const host = await fakeHost({ admin: hostAdmin });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        await fakeMember({
          CollectiveId: collective.id,
          MemberCollectiveId: incognitoProfile.id,
          role: roles.BACKER,
        });

        const result = await graphqlQueryV2(accountQuery, { slug: incognitoProfile.slug }, hostAdmin);
        expect(result.data.account.legalName).to.eq('My legal Name!');
      });
    });

    describe('for processing orders', () => {
      it('is visible to host admins for a PROCESSING order created by the user', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeHost({ admin: hostAdmin });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const contributor = await fakeUser({}, { legalName: 'PROCESSING_ORDER!' });
        await fakeOrder({
          CreatedByUserId: contributor.id,
          CollectiveId: collective.id,
          status: OrderStatuses.PROCESSING,
        });

        const result = await graphqlQueryV2(accountQuery, { slug: contributor.collective!.slug }, hostAdmin);
        expect(result.errors).to.not.exist;
        expect(result.data.account.legalName).to.eq('PROCESSING_ORDER!');
      });

      it('is hidden from collective admins for a PROCESSING order created by the user', async () => {
        const collectiveAdmin = await fakeUser();
        const host = await fakeHost();
        const collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });
        const contributor = await fakeUser({}, { legalName: 'PROCESSING_ORDER!' });
        await fakeOrder({
          CreatedByUserId: contributor.id,
          CollectiveId: collective.id,
          status: OrderStatuses.PROCESSING,
        });

        const result = await graphqlQueryV2(accountQuery, { slug: contributor.collective!.slug }, collectiveAdmin);
        expect(result.errors).to.not.exist;
        expect(result.data.account.legalName).to.be.null;
      });

      it('is hidden for orders that are not PROCESSING', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeHost({ admin: hostAdmin });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const contributor = await fakeUser({}, { legalName: 'PROCESSING_ORDER!' });
        await fakeOrder({
          CreatedByUserId: contributor.id,
          CollectiveId: collective.id,
          status: OrderStatuses.ACTIVE,
        });

        const result = await graphqlQueryV2(accountQuery, { slug: contributor.collective!.slug }, hostAdmin);
        expect(result.errors).to.not.exist;
        expect(result.data.account.legalName).to.be.null;
      });

      it('is hidden when the order was created by someone else', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeHost({ admin: hostAdmin });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const contributor = await fakeUser({}, { legalName: 'PROCESSING_ORDER!' });
        const otherUser = await fakeUser();
        await fakeOrder({
          FromCollectiveId: contributor.collective!.id,
          CreatedByUserId: otherUser.id,
          CollectiveId: collective.id,
          status: OrderStatuses.PROCESSING,
        });

        const result = await graphqlQueryV2(accountQuery, { slug: contributor.collective!.slug }, hostAdmin);
        expect(result.errors).to.not.exist;
        expect(result.data.account.legalName).to.be.null;
      });
    });
  });

  describe('emails for processing orders', () => {
    it('is visible to host admins for a PROCESSING order created by the user', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const contributor = await fakeUser();
      await fakeOrder({
        CreatedByUserId: contributor.id,
        CollectiveId: collective.id,
        status: OrderStatuses.PROCESSING,
      });

      const result = await graphqlQueryV2(accountQuery, { slug: contributor.collective!.slug }, hostAdmin);
      expect(result.errors).to.not.exist;
      expect(result.data.account.emails).to.deep.eq([contributor.email]);
    });

    it('is hidden from collective admins for a PROCESSING order created by the user', async () => {
      const collectiveAdmin = await fakeUser();
      const host = await fakeHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });
      const contributor = await fakeUser();
      await fakeOrder({
        CreatedByUserId: contributor.id,
        CollectiveId: collective.id,
        status: OrderStatuses.PROCESSING,
      });

      const result = await graphqlQueryV2(accountQuery, { slug: contributor.collective!.slug }, collectiveAdmin);
      expect(result.errors).to.not.exist;
      expect(result.data.account.emails).to.be.null;
    });

    it('is hidden for orders that are not PROCESSING', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const contributor = await fakeUser();
      await fakeOrder({
        CreatedByUserId: contributor.id,
        CollectiveId: collective.id,
        status: OrderStatuses.ACTIVE,
      });

      const result = await graphqlQueryV2(accountQuery, { slug: contributor.collective!.slug }, hostAdmin);
      expect(result.errors).to.not.exist;
      expect(result.data.account.emails).to.be.null;
    });

    it('is hidden when the order was created by someone else', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const contributor = await fakeUser();
      const otherUser = await fakeUser();
      await fakeOrder({
        FromCollectiveId: contributor.collective!.id,
        CreatedByUserId: otherUser.id,
        CollectiveId: collective.id,
        status: OrderStatuses.PROCESSING,
      });

      const result = await graphqlQueryV2(accountQuery, { slug: contributor.collective!.slug }, hostAdmin);
      expect(result.errors).to.not.exist;
      expect(result.data.account.emails).to.be.null;
    });
  });

  describe('publicId', () => {
    it('can fetch an account by publicId', async () => {
      const user = await fakeUser({}, { legalName: 'PRIVATE!' });
      const publicId = `${EntityShortIdPrefix.Collective}_${user.collective!.id}`;
      await user.collective!.update({ publicId } as Parameters<Collective['update']>[0]);

      const accountByIdQuery = gql`
        query AccountById($id: String!) {
          account(id: $id) {
            id
            legacyId
            slug
          }
        }
      `;

      const result = await graphqlQueryV2(accountByIdQuery, { id: publicId }, user);

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.account.legacyId).to.eq(user.collective!.id);
      expect(result.data.account.slug).to.eq(user.collective!.slug);
    });
  });

  describe('location', () => {
    it('is public for host accounts', async () => {
      const hostAdminUser = await fakeUser();
      const randomUser = await fakeUser();
      const host = await fakeHost({ hasHosting: true, location: { address: 'PUBLIC!' }, admin: hostAdminUser });
      const resultUnauthenticated = await graphqlQueryV2(accountQuery, { slug: host.slug });
      const resultRandomUser = await graphqlQueryV2(accountQuery, { slug: host.slug }, randomUser);
      const resultHostAdmin = await graphqlQueryV2(accountQuery, { slug: host.slug }, hostAdminUser);
      expect(resultUnauthenticated.data.account.location?.address).to.eq('PUBLIC!');
      expect(resultRandomUser.data.account.location?.address).to.eq('PUBLIC!');
      expect(resultHostAdmin.data.account.location?.address).to.eq('PUBLIC!');
    });

    it('is private for organization accounts', async () => {
      const adminUser = await fakeUser();
      const randomUser = await fakeUser();
      const host = await fakeOrganization({ location: { address: 'PRIVATE!' }, admin: adminUser.collective });
      const resultUnauthenticated = await graphqlQueryV2(accountQuery, { slug: host.slug });
      const resultRandomUser = await graphqlQueryV2(accountQuery, { slug: host.slug }, randomUser);
      const resultAdmin = await graphqlQueryV2(accountQuery, { slug: host.slug }, adminUser);
      expect(resultUnauthenticated.data.account.location.address).to.be.null;
      expect(resultRandomUser.data.account.location.address).to.be.null;
      expect(resultAdmin.data.account.location?.address).to.eq('PRIVATE!');
    });

    it('is private for user accounts', async () => {
      const randomUser = await fakeUser();
      const user = await fakeUser({}, { location: { address: 'PRIVATE!' } });
      const resultUnauthenticated = await graphqlQueryV2(accountQuery, { slug: user.collective!.slug });
      const resultRandomUser = await graphqlQueryV2(accountQuery, { slug: user.collective!.slug }, randomUser);
      const resultAdmin = await graphqlQueryV2(accountQuery, { slug: user.collective!.slug }, user);
      expect(resultUnauthenticated.data.account.location).to.be.null;
      expect(resultRandomUser.data.account.location).to.be.null;
      expect(resultAdmin.data.account.location.address).to.eq('PRIVATE!');
    });

    it('is public for events', async () => {
      const event = await fakeEvent({ location: { address: 'PUBLIC!' } });
      const result = await graphqlQueryV2(accountQuery, { slug: event.slug });
      expect(result.data.account.location.address).to.eq('PUBLIC!');
    });

    it('is private for vendors (host admin only)', async () => {
      const hostAdminUser = await fakeUser();
      const randomUser = await fakeUser();
      const host = await fakeHost({ admin: hostAdminUser });
      const vendor = await fakeVendor({
        ParentCollectiveId: host.id,
        location: { address: 'PRIVATE!' },
        admin: hostAdminUser,
      });
      const resultUnauthenticated = await graphqlQueryV2(accountQuery, { slug: vendor.slug });
      const resultRandomUser = await graphqlQueryV2(accountQuery, { slug: vendor.slug }, randomUser);
      const resultHostAdmin = await graphqlQueryV2(accountQuery, { slug: vendor.slug }, hostAdminUser);
      expect(resultUnauthenticated.data.account.location).to.be.null;
      expect(resultRandomUser.data.account.location).to.be.null;
      expect(resultHostAdmin.data.account.location.address).to.eq('PRIVATE!');
    });

    it('collective admins cannot see contributor locations', async () => {
      const contributor = await fakeUser(null as unknown as undefined, {
        location: { address: 'CONTRIBUTOR_ADDRESS' },
      });
      const collectiveAdmin = await fakeUser();
      const collective = await fakeCollective({ admin: collectiveAdmin.collective });

      // Make the contributor a member of the collective
      await collective.addUserWithRole(contributor, roles.BACKER);

      // Collective admin should not be able to see contributor's location
      const result = await graphqlQueryV2(accountQuery, { slug: contributor.collective!.slug }, collectiveAdmin);
      expect(result.data.account.location).to.be.null;
    });

    it('users can see their own location', async () => {
      const user = await fakeUser(null as unknown as undefined, { location: { address: 'MY_ADDRESS' } });

      // User should be able to see their own location
      const result = await graphqlQueryV2(accountQuery, { slug: user.collective!.slug }, user);
      expect(result.data.account.location.address).to.eq('MY_ADDRESS');
    });

    describe('for incognito', () => {
      it('is retrieved from the main profile', async () => {
        const user = await fakeUser(null as unknown as undefined, { location: { address: 'PRIVATE!' } });
        const incognitoProfile = await user.collective!.getOrCreateIncognitoProfile();
        const result = await graphqlQueryV2(accountQuery, { slug: incognitoProfile.slug }, user);
        expect(result.data.account.location.address).to.eq('PRIVATE!');
      });

      it('is only available for admin', async () => {
        const user = await fakeUser(null as unknown as undefined, { location: { address: 'PRIVATE!' } });
        const incognitoProfile = await user.collective!.getOrCreateIncognitoProfile();
        const result = await graphqlQueryV2(accountQuery, { slug: incognitoProfile.slug });
        expect(result.data.account.location).to.be.null;
      });
    });

    describe('for processing orders', () => {
      it('is visible to host admins for a PROCESSING order created by the user', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeHost({ admin: hostAdmin });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const contributor = await fakeUser(null as unknown as undefined, {
          location: { address: 'PROCESSING_ORDER!' },
        });
        await fakeOrder({
          CreatedByUserId: contributor.id,
          CollectiveId: collective.id,
          status: OrderStatuses.PROCESSING,
        });

        const result = await graphqlQueryV2(accountQuery, { slug: contributor.collective!.slug }, hostAdmin);
        expect(result.errors).to.not.exist;
        expect(result.data.account.location.address).to.eq('PROCESSING_ORDER!');
      });

      it('is hidden from collective admins for a PROCESSING order created by the user', async () => {
        const collectiveAdmin = await fakeUser();
        const host = await fakeHost();
        const collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });
        const contributor = await fakeUser(null as unknown as undefined, {
          location: { address: 'PROCESSING_ORDER!' },
        });
        await fakeOrder({
          CreatedByUserId: contributor.id,
          CollectiveId: collective.id,
          status: OrderStatuses.PROCESSING,
        });

        const result = await graphqlQueryV2(accountQuery, { slug: contributor.collective!.slug }, collectiveAdmin);
        expect(result.errors).to.not.exist;
        expect(result.data.account.location).to.be.null;
      });

      it('is hidden for orders that are not PROCESSING', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeHost({ admin: hostAdmin });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const contributor = await fakeUser(null as unknown as undefined, {
          location: { address: 'PROCESSING_ORDER!' },
        });
        await fakeOrder({
          CreatedByUserId: contributor.id,
          CollectiveId: collective.id,
          status: OrderStatuses.ACTIVE,
        });

        const result = await graphqlQueryV2(accountQuery, { slug: contributor.collective!.slug }, hostAdmin);
        expect(result.errors).to.not.exist;
        expect(result.data.account.location).to.be.null;
      });

      it('is hidden when the order was created by someone else', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeHost({ admin: hostAdmin });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const contributor = await fakeUser(null as unknown as undefined, {
          location: { address: 'PROCESSING_ORDER!' },
        });
        const otherUser = await fakeUser();
        await fakeOrder({
          FromCollectiveId: contributor.collective!.id,
          CreatedByUserId: otherUser.id,
          CollectiveId: collective.id,
          status: OrderStatuses.PROCESSING,
        });

        const result = await graphqlQueryV2(accountQuery, { slug: contributor.collective!.slug }, hostAdmin);
        expect(result.errors).to.not.exist;
        expect(result.data.account.location).to.be.null;
      });
    });
  });

  describe('memberOf', () => {
    describe('incognito profiles', () => {
      it('are returned if user is an admin', async () => {
        const user = await fakeUser();
        const incognitoProfile = await fakeCollective({
          type: CollectiveType.USER,
          isIncognito: true,
          CreatedByUserId: user.id,
        });
        await incognitoProfile.addUserWithRole(user, roles.ADMIN);
        const result = await graphqlQueryV2(accountQuery, { slug: user.collective!.slug }, user);

        expect(result.data.account.memberOf.nodes[0].account.slug).to.eq(incognitoProfile.slug);
      });

      it('are not returned if user is not an admin', async () => {
        const user = await fakeUser();
        const otherUser = await fakeUser();
        const incognitoProfile = await fakeCollective({
          type: CollectiveType.USER,
          isIncognito: true,
          CreatedByUserId: user.id,
        });
        await incognitoProfile.addUserWithRole(user, roles.ADMIN);
        const resultUnauthenticated = await graphqlQueryV2(accountQuery, { slug: user.collective!.slug });
        const resultAsAnotherUser = await graphqlQueryV2(accountQuery, { slug: user.collective!.slug }, otherUser);

        expect(resultUnauthenticated.data.account.memberOf.totalCount).to.eq(0);
        expect(resultAsAnotherUser.data.account.memberOf.totalCount).to.eq(0);
      });
    });

    describe('with private accounts', () => {
      let ctx: Awaited<ReturnType<typeof createPrivateAccountFixture>>;

      before(async () => {
        ctx = await createPrivateAccountFixture();
      });

      it("does not expose private collectives in a user's memberOf list for random viewers", async () => {
        const result = await graphqlQueryV2(
          accountQuery,
          { slug: ctx.privateCollectiveAdmin.collective!.slug },
          ctx.randomUser,
        );
        expect(result.errors).to.be.undefined;
        const accounts = result.data.account.memberOf.nodes.map((n: { account: { slug: string } }) => n.account.slug);
        expect(accounts).to.not.include(ctx.privateCollective.slug);
      });

      it('shows private collectives in memberOf for admins of the private account', async () => {
        const result = await graphqlQueryV2(
          accountQuery,
          { slug: ctx.privateCollectiveAdmin.collective!.slug },
          ctx.privateCollectiveAdmin,
        );
        expect(result.errors).to.be.undefined;
        const accounts = result.data.account.memberOf.nodes.map((n: { account: { slug: string } }) => n.account.slug);
        expect(accounts).to.include(ctx.privateCollective.slug);
      });

      it('shows private collectives in memberOf for root admins', async () => {
        const result = await graphqlQueryV2(
          accountQuery,
          { slug: ctx.privateCollectiveAdmin.collective!.slug },
          ctx.rootAdmin,
        );
        expect(result.errors).to.be.undefined;
        const accounts = result.data.account.memberOf.nodes.map((n: { account: { slug: string } }) => n.account.slug);
        expect(accounts).to.include(ctx.privateCollective.slug);
      });
    });
  });

  describe('members', () => {
    let collective: Collective, collectiveBackers: User[], adminUser: User;
    const membersQuery = gql`
      query AccountMembers($slug: String!, $email: EmailAddress) {
        account(slug: $slug) {
          id
          members(email: $email) {
            totalCount
            nodes {
              id
              role
              account {
                id
                legacyId
                type
                slug
                ... on Individual {
                  email
                }
                ... on Organization {
                  email
                }
              }
            }
          }
        }
      }
    `;

    before(async () => {
      collective = await fakeCollective();
      adminUser = await fakeUser();
      collectiveBackers = await Promise.all(times(5, () => fakeUser()));
      await Promise.all(collectiveBackers.map(u => collective.addUserWithRole(u, roles.BACKER)));
      await collective.addUserWithRole(adminUser, 'ADMIN');
    });

    it('can list members without private info if not admin', async () => {
      const resultPublic = await graphqlQueryV2(membersQuery, { slug: collective.slug });
      const resultNonAdmin = await graphqlQueryV2(membersQuery, { slug: collective.slug });
      expect(resultPublic).to.deep.equal(resultNonAdmin);
      const members = resultPublic.data.account.members.nodes;
      expect(members.length).to.eq(7); // 5 Backers + 1 Admin + 1 Host
      expect(members.filter((m: { role: string }) => m.role === 'ADMIN').length).to.eq(1);
      expect(members.filter((m: { role: string }) => m.role === 'HOST').length).to.eq(1);
      expect(members.filter((m: { role: string }) => m.role === 'BACKER').length).to.eq(5);
      members
        .filter((m: { type: string }) => m.type === 'INDIVIDUAL')
        .forEach((m: { account: { email: string | null } }) => expect(m.account.email).to.be.null);
    });

    it('cannot use email argument if not admin', async () => {
      const email = randEmail();
      const resultPublic = await graphqlQueryV2(membersQuery, { slug: collective.slug, email });
      const resultNonAdmin = await graphqlQueryV2(membersQuery, { slug: collective.slug, email });
      expect(resultPublic).to.deep.equal(resultNonAdmin);
      expect(resultPublic.errors).to.exist;
      expect(resultPublic.errors![0].message).to.include(
        'Only admins can lookup for members using the "email" argument',
      );
    });

    it('has access to private info if admin', async () => {
      const result = await graphqlQueryV2(membersQuery, { slug: collective.slug }, adminUser);
      const members = result.data.account.members.nodes;
      expect(members.length).to.eq(7); // 5 Backers + 1 Admin + 1 Host
      expect(members.filter((m: { role: string }) => m.role === 'ADMIN').length).to.eq(1);
      expect(members.filter((m: { role: string }) => m.role === 'HOST').length).to.eq(1);
      expect(members.filter((m: { role: string }) => m.role === 'BACKER').length).to.eq(5);
      members
        .filter((m: { role: string }) => ['BACKER', 'ADMIN'].includes(m.role))
        .forEach((m: { account: { email: string | null } }) => expect(m.account.email).to.not.be.null);
    });

    it('can fetch by member email if admin', async () => {
      const email = collectiveBackers[0].email;
      const result = await graphqlQueryV2(membersQuery, { slug: collective.slug, email }, adminUser);
      const members = result.data.account.members.nodes;
      expect(members.length).to.eq(1);
      expect(members[0].account.legacyId).to.eq(collectiveBackers[0].collective!.id);
      expect(members[0].account.email).to.eq(email);
    });

    it('inherith Admins and Accountants from ParentCollective if Event or Project', async () => {
      const event = await fakeCollective({ ParentCollectiveId: collective.id, type: CollectiveType.EVENT });
      const project = await fakeCollective({ ParentCollectiveId: collective.id, type: CollectiveType.PROJECT });

      let resultPublic = await graphqlQueryV2(membersQuery, { slug: event.slug });
      const eventMembers = resultPublic.data.account.members.nodes;
      resultPublic = await graphqlQueryV2(membersQuery, { slug: project.slug });
      const projectMembers = resultPublic.data.account.members.nodes;

      expect(eventMembers.filter((m: { role: string }) => m.role === 'ADMIN').length).to.eq(1);
      expect(projectMembers.filter((m: { role: string }) => m.role === 'ADMIN').length).to.eq(1);
      expect(eventMembers.filter((m: { role: string }) => m.role === 'ADMIN')).to.deep.equal(
        projectMembers.filter((m: { role: string }) => m.role === 'ADMIN'),
      );
    });
  });

  describe('childrenAccounts', () => {
    let collective: Collective, user: User;
    const childrenAccounts = gql`
      query Account($slug: String!, $accountType: [AccountType], $orderBy: OrderByInput) {
        account(slug: $slug) {
          id
          legacyId
          childrenAccounts(limit: 100, accountType: $accountType, orderBy: $orderBy) {
            totalCount
            nodes {
              id
              slug
              type
              createdAt
              ... on Event {
                startsAt
                endsAt
              }
            }
          }
        }
      }
    `;

    before(async () => {
      [collective] = await multiple(fakeCollective, 3);
      // Create events with specific dates for testing ordering
      await Promise.all([
        fakeCollective({
          ParentCollectiveId: collective.id,
          type: CollectiveType.EVENT,
          startsAt: new Date('2024-01-01'),
          endsAt: new Date('2024-01-02'),
          createdAt: new Date('2024-01-01'),
        }),
        fakeCollective({
          ParentCollectiveId: collective.id,
          type: CollectiveType.EVENT,
          startsAt: new Date('2024-02-01'),
          endsAt: new Date('2024-02-02'),
          createdAt: new Date('2024-02-01'),
        }),
        fakeCollective({
          ParentCollectiveId: collective.id,
          type: CollectiveType.EVENT,
          startsAt: new Date('2024-03-01'),
          endsAt: new Date('2024-03-02'),
          createdAt: new Date('2024-03-01'),
        }),
      ]);
      await multiple(fakeCollective, 4, { ParentCollectiveId: collective.id, type: CollectiveType.PROJECT });
      // Internal platform-owned account (e.g. the per-host platform-tips account), created at a date
      // that would interleave with the events under a plain createdAt sort
      await fakeCollective({
        ParentCollectiveId: collective.id,
        type: CollectiveType.PLATFORM,
        createdAt: new Date('2024-02-15'),
        data: { isPlatformTipsAccount: true },
      });
      user = await fakeUser();
      await collective.addUserWithRole(user, roles.ADMIN);
    });

    it('can list all childrens if admin', async () => {
      const result = await graphqlQueryV2(childrenAccounts, { slug: collective.slug }, user);
      result.errors && console.error(result.errors);
      expect(result).to.have.nested.property('data.account.childrenAccounts.totalCount').eq(8);
    });

    it('can filter by account type', async () => {
      const result = await graphqlQueryV2(childrenAccounts, { slug: collective.slug, accountType: ['EVENT'] }, user);
      result.errors && console.error(result.errors);
      expect(result).to.have.nested.property('data.account.childrenAccounts.totalCount').eq(3);
    });

    it('orders by startsAt ASC', async () => {
      const result = await graphqlQueryV2(
        childrenAccounts,
        {
          slug: collective.slug,
          accountType: ['EVENT'],
          orderBy: { field: 'STARTS_AT', direction: 'ASC' },
        },
        user,
      );

      result.errors && console.error(result.errors);
      const nodes = result.data.account.childrenAccounts.nodes;
      expect(nodes).to.have.length(3);
      expect(new Date(nodes[0].startsAt)).to.deep.equal(new Date('2024-01-01'));
      expect(new Date(nodes[1].startsAt)).to.deep.equal(new Date('2024-02-01'));
      expect(new Date(nodes[2].startsAt)).to.deep.equal(new Date('2024-03-01'));
    });

    it('orders by startsAt DESC', async () => {
      const result = await graphqlQueryV2(
        childrenAccounts,
        {
          slug: collective.slug,
          accountType: ['EVENT'],
          orderBy: { field: 'STARTS_AT', direction: 'DESC' },
        },
        user,
      );

      result.errors && console.error(result.errors);
      const nodes = result.data.account.childrenAccounts.nodes;
      expect(nodes).to.have.length(3);
      expect(new Date(nodes[0].startsAt)).to.deep.equal(new Date('2024-03-01'));
      expect(new Date(nodes[1].startsAt)).to.deep.equal(new Date('2024-02-01'));
      expect(new Date(nodes[2].startsAt)).to.deep.equal(new Date('2024-01-01'));
    });

    it('orders by endsAt ASC', async () => {
      const result = await graphqlQueryV2(
        childrenAccounts,
        {
          slug: collective.slug,
          accountType: ['EVENT'],
          orderBy: { field: 'ENDS_AT', direction: 'ASC' },
        },
        user,
      );

      result.errors && console.error(result.errors);
      const nodes = result.data.account.childrenAccounts.nodes;
      expect(nodes).to.have.length(3);
      expect(new Date(nodes[0].endsAt)).to.deep.equal(new Date('2024-01-02'));
      expect(new Date(nodes[1].endsAt)).to.deep.equal(new Date('2024-02-02'));
      expect(new Date(nodes[2].endsAt)).to.deep.equal(new Date('2024-03-02'));
    });

    it('orders by endsAt DESC', async () => {
      const result = await graphqlQueryV2(
        childrenAccounts,
        {
          slug: collective.slug,
          accountType: ['EVENT'],
          orderBy: { field: 'ENDS_AT', direction: 'DESC' },
        },
        user,
      );

      result.errors && console.error(result.errors);
      const nodes = result.data.account.childrenAccounts.nodes;
      expect(nodes).to.have.length(3);
      expect(new Date(nodes[0].endsAt)).to.deep.equal(new Date('2024-03-02'));
      expect(new Date(nodes[1].endsAt)).to.deep.equal(new Date('2024-02-02'));
      expect(new Date(nodes[2].endsAt)).to.deep.equal(new Date('2024-01-02'));
    });

    it('defaults to createdAt DESC when no order specified', async () => {
      const result = await graphqlQueryV2(
        childrenAccounts,
        {
          slug: collective.slug,
          accountType: ['EVENT'],
        },
        user,
      );

      result.errors && console.error(result.errors);
      const nodes = result.data.account.childrenAccounts.nodes;
      expect(nodes).to.have.length(3);

      expect(new Date(nodes[0].createdAt)).to.deep.equal(new Date('2024-03-01'));
      expect(new Date(nodes[1].createdAt)).to.deep.equal(new Date('2024-02-01'));
      expect(new Date(nodes[2].createdAt)).to.deep.equal(new Date('2024-01-01'));
    });

    it('groups by type when no order specified, with platform accounts last', async () => {
      const result = await graphqlQueryV2(childrenAccounts, { slug: collective.slug }, user);

      result.errors && console.error(result.errors);
      const nodes = result.data.account.childrenAccounts.nodes;
      expect(nodes).to.have.length(8);
      expect(nodes.map((node: { type: string }) => node.type)).to.deep.equal([
        'PROJECT',
        'PROJECT',
        'PROJECT',
        'PROJECT',
        'EVENT',
        'EVENT',
        'EVENT',
        'PLATFORM',
      ]);
      // createdAt DESC within each group
      expect(new Date(nodes[4].createdAt)).to.deep.equal(new Date('2024-03-01'));
      expect(new Date(nodes[5].createdAt)).to.deep.equal(new Date('2024-02-01'));
      expect(new Date(nodes[6].createdAt)).to.deep.equal(new Date('2024-01-01'));
    });

    it('honors an explicit order plainly, without grouping by type', async () => {
      const result = await graphqlQueryV2(
        childrenAccounts,
        {
          slug: collective.slug,
          orderBy: { field: 'CREATED_AT', direction: 'ASC' },
        },
        user,
      );

      result.errors && console.error(result.errors);
      const nodes = result.data.account.childrenAccounts.nodes;
      expect(nodes).to.have.length(8);
      // Pure chronological order: the platform account interleaves between the events
      expect(nodes.slice(0, 4).map((node: { type: string }) => node.type)).to.deep.equal([
        'EVENT',
        'EVENT',
        'PLATFORM',
        'EVENT',
      ]);
      expect(new Date(nodes[2].createdAt)).to.deep.equal(new Date('2024-02-15'));
    });
  });

  describe('emails', () => {
    it('does not return host admin emails to a pending applicant', async () => {
      const hostAdmin = await fakeUser();
      const secondHostAdmin = await fakeUser();
      const host = await fakeHost({ settings: { apply: true }, admin: [hostAdmin, secondHostAdmin] });
      const applicant = await fakeUser();
      const collective = await fakeCollective({ HostCollectiveId: null, admin: applicant });
      const randomUser = await fakeUser();
      const emailsQuery = gql`
        query HostEmails($slug: String!) {
          account(slug: $slug) {
            emails
          }
        }
      `;

      const before = await graphqlQueryV2(emailsQuery, { slug: host.slug }, applicant);
      expect(before.errors).to.not.exist;
      expect(before.data.account.emails).to.be.null;

      const application = await graphqlQueryV2(
        gql`
          mutation ApplyToHost($collective: AccountReferenceInput!, $host: AccountReferenceInput!) {
            applyToHost(collective: $collective, host: $host) {
              ... on AccountWithHost {
                isApproved
              }
            }
          }
        `,
        { collective: { slug: collective.slug }, host: { slug: host.slug } },
        applicant,
      );
      expect(application.errors).to.not.exist;
      expect(application.data.applyToHost.isApproved).to.be.false;
      await collective.reload();
      expect(collective.approvedAt).to.be.null;
      expect(
        await models.Member.findOne({
          where: { CollectiveId: collective.id, MemberCollectiveId: host.id, role: roles.HOST },
        }),
      ).to.exist;

      for (const user of [applicant, randomUser]) {
        const result = await graphqlQueryV2(emailsQuery, { slug: host.slug }, user);
        expect(result.errors).to.not.exist;
        expect(result.data.account.emails).to.be.null;
      }
    });

    it('returns host admin emails to an approved hosted collective admin', async () => {
      const hostAdmin = await fakeUser();
      const secondHostAdmin = await fakeUser();
      const host = await fakeHost({ admin: [hostAdmin, secondHostAdmin] });
      const collectiveAdmin = await fakeUser();
      await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });

      const result = await graphqlQueryV2(accountQuery, { slug: host.slug }, collectiveAdmin);
      expect(result.errors).to.not.exist;
      expect(result.data.account.emails).to.have.members([hostAdmin.email, secondHostAdmin.email]);
      const outsider = await graphqlQueryV2(accountQuery, { slug: host.slug }, await fakeUser());
      expect(outsider.errors).to.not.exist;
      expect(outsider.data.account.emails).to.be.null;
    });

    it('returns the list of emails for an individual if allowed', async () => {
      const user = await fakeUser();
      const slug = user.collective!.slug;
      const randomUser = await fakeUser();
      const resultRandomUser = await graphqlQueryV2(accountQuery, { slug }, randomUser);
      const resultSelf = await graphqlQueryV2(accountQuery, { slug }, user);
      const resultUnauthenticated = await graphqlQueryV2(accountQuery, { slug });
      expect(resultUnauthenticated.data.account.emails).to.be.null;
      expect(resultRandomUser.data.account.emails).to.be.null;
      expect(resultSelf.data.account.emails).to.deep.eq([user.email]);
    });

    it('returns the list of emails for an organization if allowed', async () => {
      const adminUser = await fakeUser();
      const adminUser2 = await fakeUser();
      const randomUser = await fakeUser();
      const organization = await fakeOrganization();
      await organization.addUserWithRole(adminUser, 'ADMIN');
      await organization.addUserWithRole(adminUser2, 'ADMIN');
      const slug = organization.slug;
      const resultUnauthenticated = await graphqlQueryV2(accountQuery, { slug });
      const resultRandomUser = await graphqlQueryV2(accountQuery, { slug }, randomUser);
      const resultAdmin = await graphqlQueryV2(accountQuery, { slug }, adminUser);
      expect(resultUnauthenticated.data.account.emails).to.be.null;
      expect(resultRandomUser.data.account.emails).to.be.null;
      expect(resultAdmin.data.account.emails).to.deep.eq([adminUser.email, adminUser2.email]);
    });

    it('does not return emails for OAuth tokens without the email scope', async () => {
      const user = await fakeUser();
      const tokenWithoutEmail = await fakeUserToken({ user, scope: ['account'] });
      const tokenWithEmail = await fakeUserToken({ user, scope: ['account', 'email'] });
      const emailsQuery = gql`
        query AccountEmails($slug: String!) {
          account(slug: $slug) {
            emails
          }
        }
      `;

      const denied = await oAuthGraphqlQueryV2(emailsQuery, { slug: user.collective!.slug }, tokenWithoutEmail);
      const allowed = await oAuthGraphqlQueryV2(emailsQuery, { slug: user.collective!.slug }, tokenWithEmail);

      expect(denied.errors).to.not.exist;
      expect(denied.data.account.emails).to.be.null;
      expect(allowed.errors).to.not.exist;
      expect(allowed.data.account.emails).to.deep.eq([user.email]);
    });
  });

  describe('supportedExpenseTypes', () => {
    it('returns default types if no settings', async () => {
      const collective = await fakeCollective();
      const result = await graphqlQueryV2(accountQuery, { slug: collective.slug });
      expect(result.data.account.supportedExpenseTypes).to.deep.eq(['INVOICE', 'RECEIPT']);
    });

    it('applies the right priority order', async () => {
      const host = await fakeHost({
        plan: 'start-plan-2021',
        settings: {
          expenseTypes: {
            GRANT: true,
            RECEIPT: true,
            INVOICE: true,
          },
        },
      });
      const parent = await fakeCollective({
        HostCollectiveId: host.id,
        settings: {
          expenseTypes: {
            GRANT: false,
            RECEIPT: false,
          },
        },
      });
      const project = await fakeProject({
        ParentCollectiveId: parent.id,
        HostCollectiveId: host.id,
        settings: {
          expenseTypes: {
            GRANT: false,
            RECEIPT: true,
          },
        },
      });

      const resultHost = await graphqlQueryV2(accountQuery, { slug: host.slug });
      expect(resultHost.data.account.supportedExpenseTypes).to.deep.eq(['GRANT', 'INVOICE', 'RECEIPT']);

      const resultParent = await graphqlQueryV2(accountQuery, { slug: parent.slug });
      expect(resultParent.data.account.supportedExpenseTypes).to.deep.eq(['INVOICE']);

      const resultProject = await graphqlQueryV2(accountQuery, { slug: project.slug });
      expect(resultProject.data.account.supportedExpenseTypes).to.deep.eq(['INVOICE', 'RECEIPT']);
    });
  });

  describe('paymentMethodsWithPendingConfirmation', () => {
    let user: User, paymentMethod: PaymentMethod;

    before(async () => {
      user = await fakeUser();

      // Add regular payment methods
      await Promise.all(times(3, () => fakePaymentMethod({ CollectiveId: user.CollectiveId })));

      // Add a payment method with pending confirmations
      paymentMethod = await fakePaymentMethod({
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        CollectiveId: user.CollectiveId,
      });

      await fakeOrder(
        {
          FromCollectiveId: user.CollectiveId,
          PaymentMethodId: paymentMethod.id,
          status: OrderStatuses.REQUIRE_CLIENT_CONFIRMATION,
          data: { needsConfirmation: true },
        },
        { withSubscription: true },
      );
    });

    it('returns null if unauthenticated', async () => {
      const result = await graphqlQueryV2(accountQuery, { slug: user.collective!.slug });
      expect(result.data.account.paymentMethodsWithPendingConfirmation).to.be.null;
    });

    it('returns the list of payment methods with pending confirmation if authenticated', async () => {
      const result = await graphqlQueryV2(accountQuery, { slug: user.collective!.slug }, user);
      expect(result.data.account.paymentMethodsWithPendingConfirmation).to.have.length(1);
      expect(result.data.account.paymentMethodsWithPendingConfirmation[0].legacyId).to.equal(paymentMethod.id);
    });
  });

  describe('updates', () => {
    let collective: Collective, admin: User;

    before(async () => {
      admin = await fakeUser(); // creating an admins as we need one to fetch unpublished updates
      collective = await fakeCollective({ admin });
      const CollectiveId = collective.id;
      await Promise.all(
        // Shuffle the array to make sure insertion order doesn't matter
        shuffle([
          fakeUpdate({ CollectiveId, createdAt: new Date('2020-01-01'), publishedAt: null as unknown as Date }),
          fakeUpdate({ CollectiveId, createdAt: new Date('2020-07-01'), publishedAt: null as unknown as Date }),
          fakeUpdate({ CollectiveId, createdAt: new Date('2020-01-01'), publishedAt: new Date('2020-01-01') }),
          fakeUpdate({ CollectiveId, createdAt: new Date('2020-05-01'), publishedAt: new Date('2020-02-01') }),
          fakeUpdate({ CollectiveId, createdAt: new Date('2020-01-01'), publishedAt: new Date('2020-03-01') }),
        ]),
      );
    });

    it('sort by publishedAt (with a fallback on createdAt)', async () => {
      const updatesOrder = { field: 'PUBLISHED_AT', direction: 'DESC' };
      const result = await graphqlQueryV2(accountQuery, { slug: collective.slug, updatesOrder }, admin);
      const updates = result.data.account.updates.nodes;

      expect(updates.length).to.eq(5);
      expect(updates[0]).to.containSubset({ publishedAt: null, createdAt: new Date('2020-07-01') });
      expect(updates[1]).to.containSubset({ publishedAt: null, createdAt: new Date('2020-01-01') });
      expect(updates[2]).to.containSubset({ publishedAt: new Date('2020-03-01'), createdAt: new Date('2020-01-01') });
      expect(updates[3]).to.containSubset({ publishedAt: new Date('2020-02-01'), createdAt: new Date('2020-05-01') });
      expect(updates[4]).to.containSubset({ publishedAt: new Date('2020-01-01'), createdAt: new Date('2020-01-01') });
    });
  });

  describe('stats', () => {
    describe('balance', () => {
      it('returns the balance of the collective', async () => {
        const collective = await fakeCollective({ currency: 'USD' });
        const result1 = await graphqlQueryV2(accountQuery, { slug: collective.slug });
        expect(result1.data.account.stats.balance.value).to.eq(0);
        expect(result1.data.account.stats.balance.valueInCents).to.eq(0);
        expect(result1.data.account.stats.balance.currency).to.eq('USD');

        await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 1000 });
        const result2 = await graphqlQueryV2(accountQuery, { slug: collective.slug });
        expect(result2.data.account.stats.balance.value).to.eq(10);
        expect(result2.data.account.stats.balance.valueInCents).to.eq(1000);
      });

      it('works with big ints (> GRAPHQL_MAX_INT)', async () => {
        const collective = await fakeCollective({ currency: 'USD' });
        const GRAPHQL_MAX_INT = 2147483647;
        await Promise.all(
          times(3, () =>
            fakeTransaction({
              type: 'CREDIT',
              CollectiveId: collective.id,
              amount: GRAPHQL_MAX_INT,
            }),
          ),
        );

        const result = await graphqlQueryV2(accountQuery, { slug: collective.slug });
        result.errors && console.error(result.errors);
        expect(result.data.account.stats.balance.value).to.eq(64424509.41);
        expect(result.data.account.stats.balance.valueInCents).to.eq(6442450941);
      });
    });
  });

  describe('permissions', () => {
    describe('canDownloadPaymentReceipts', () => {
      it('is false if unauthenticated', async () => {
        const collective = await fakeCollective();
        const result = await graphqlQueryV2(accountQuery, { slug: collective.slug });
        expect(result.data.account.permissions.canDownloadPaymentReceipts.allowed).to.be.false;
      });

      it('is false for random users', async () => {
        const collective = await fakeCollective();
        const randomUser = await fakeUser();
        const result = await graphqlQueryV2(accountQuery, { slug: collective.slug }, randomUser);
        expect(result.data.account.permissions.canDownloadPaymentReceipts.allowed).to.be.false;
      });

      it('is false for backers', async () => {
        const collective = await fakeCollective();
        const backer = await fakeUser();
        await collective.addUserWithRole(backer, 'BACKER');
        const result = await graphqlQueryV2(accountQuery, { slug: collective.slug }, backer);
        expect(result.data.account.permissions.canDownloadPaymentReceipts.allowed).to.be.false;
      });

      it('is true for collective admins', async () => {
        const collective = await fakeCollective();
        const admin = await fakeUser();
        await collective.addUserWithRole(admin, 'ADMIN');
        const result = await graphqlQueryV2(accountQuery, { slug: collective.slug }, admin);
        expect(result.data.account.permissions.canDownloadPaymentReceipts.allowed).to.be.true;
      });

      it('is true for parent collective admins', async () => {
        const collective = await fakeCollective();
        const project = await fakeProject({ ParentCollectiveId: collective.id });
        const collectiveAdmin = await fakeUser();
        await collective.addUserWithRole(collectiveAdmin, 'ADMIN');
        const result = await graphqlQueryV2(accountQuery, { slug: project.slug }, collectiveAdmin);
        expect(result.data.account.permissions.canDownloadPaymentReceipts.allowed).to.be.true;
      });

      it('is true for host admins', async () => {
        const collective = await fakeCollective();
        const admin = await fakeUser();
        await collective.host!.addUserWithRole(admin, 'ADMIN');
        const result = await graphqlQueryV2(accountQuery, { slug: collective.slug }, admin);
        expect(result.data.account.permissions.canDownloadPaymentReceipts.allowed).to.be.true;
      });

      it('is true for collective accountants', async () => {
        const collective = await fakeCollective();
        const accountant = await fakeUser();
        await collective.addUserWithRole(accountant, 'ACCOUNTANT');
        const result = await graphqlQueryV2(accountQuery, { slug: collective.slug }, accountant);
        expect(result.data.account.permissions.canDownloadPaymentReceipts.allowed).to.be.true;
      });

      it('is true for parent collective accountants', async () => {
        const collective = await fakeCollective();
        const project = await fakeProject({ ParentCollectiveId: collective.id });
        const accountant = await fakeUser();
        await collective.addUserWithRole(accountant, 'ACCOUNTANT');
        const result = await graphqlQueryV2(accountQuery, { slug: project.slug }, accountant);
        expect(result.data.account.permissions.canDownloadPaymentReceipts.allowed).to.be.true;
      });

      it('is true for host accountants', async () => {
        const collective = await fakeCollective();
        const accountant = await fakeUser();
        await collective.host!.addUserWithRole(accountant, 'ACCOUNTANT');
        const result = await graphqlQueryV2(accountQuery, { slug: collective.slug }, accountant);
        expect(result.data.account.permissions.canDownloadPaymentReceipts.allowed).to.be.true;
      });

      it('is false for OAuth token with email scope only', async () => {
        const collective = await fakeCollective();
        const admin = await fakeUser();
        await collective.addUserWithRole(admin, 'ADMIN');
        const userToken = await fakeUserToken({ user: admin, scope: ['email'] });
        const result = await oAuthGraphqlQueryV2(accountQuery, { slug: collective.slug }, userToken);
        expect(result.data.account.permissions.canDownloadPaymentReceipts.allowed).to.be.false;
      });
    });

    describe('delete', () => {
      const deletePermissionQuery = gql`
        query AccountDeletePermission($slug: String!) {
          account(slug: $slug) {
            id
            permissions {
              delete {
                allowed
                reason
              }
            }
          }
        }
      `;

      it('is true for an admin of a deletable collective', async () => {
        const collective = await fakeCollective();
        const admin = await fakeUser();
        await collective.addUserWithRole(admin, 'ADMIN');
        const result = await graphqlQueryV2(deletePermissionQuery, { slug: collective.slug }, admin);
        expect(result.data.account.permissions.delete.allowed).to.be.true;
      });

      it('is false for a host', async () => {
        const host = await fakeHost();
        const admin = await fakeUser();
        await host.addUserWithRole(admin, 'ADMIN');
        const result = await graphqlQueryV2(deletePermissionQuery, { slug: host.slug }, admin);
        expect(result.data.account.permissions.delete.allowed).to.be.false;
      });

      it('is false for a collective with transactions', async () => {
        const collective = await fakeCollective();
        const admin = await fakeUser();
        await collective.addUserWithRole(admin, 'ADMIN');
        await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 1000 });
        const result = await graphqlQueryV2(deletePermissionQuery, { slug: collective.slug }, admin);
        expect(result.data.account.permissions.delete.allowed).to.be.false;
      });

      it('is false for a user who is the last admin of a collective', async () => {
        const collective = await fakeCollective();
        const admin = await fakeUser();
        await collective.addUserWithRole(admin, 'ADMIN');
        await admin.populateRoles();
        const result = await graphqlQueryV2(deletePermissionQuery, { slug: admin.collective.slug }, admin);
        expect(result.data.account.permissions.delete.allowed).to.be.false;
      });

      it('is true for a user who is not the last admin of any collective', async () => {
        const collective = await fakeCollective();
        const admin = await fakeUser();
        await collective.addUserWithRole(admin, 'ADMIN');
        await collective.addUserWithRole(await fakeUser(), 'ADMIN');
        const result = await graphqlQueryV2(deletePermissionQuery, { slug: admin.collective.slug }, admin);
        expect(result.data.account.permissions.delete.allowed).to.be.true;
      });

      it('is false, without a reason, for a non-admin', async () => {
        const collective = await fakeCollective();
        const randomUser = await fakeUser();
        const result = await graphqlQueryV2(deletePermissionQuery, { slug: collective.slug }, randomUser);
        expect(result.data.account.permissions.delete).to.deep.eq({ allowed: false, reason: null });
      });

      it('is false, without a reason, when logged out', async () => {
        const collective = await fakeCollective();
        const result = await graphqlQueryV2(deletePermissionQuery, { slug: collective.slug });
        expect(result.data.account.permissions.delete).to.deep.eq({ allowed: false, reason: null });
      });

      it('is false for an OAuth token without the account scope', async () => {
        const collective = await fakeCollective();
        const admin = await fakeUser();
        await collective.addUserWithRole(admin, 'ADMIN');
        const userToken = await fakeUserToken({ user: admin, scope: ['email'] });
        const result = await oAuthGraphqlQueryV2(deletePermissionQuery, { slug: collective.slug }, userToken);
        expect(result.data.account.permissions.delete.allowed).to.be.false;
      });
    });
  });

  describe('private accounts', () => {
    const privateAccountVisibilityQuery = gql`
      query Account($slug: String!) {
        account(slug: $slug) {
          id
          slug
          name
          description
          members {
            totalCount
            nodes {
              id
            }
          }
          updates {
            totalCount
            nodes {
              id
            }
          }
          conversations {
            totalCount
            nodes {
              id
            }
          }
          expensesTags {
            tag
            count
          }
          conversationsTags {
            tag
            count
          }
        }
      }
    `;

    const privateAccountTransactionsQuery = gql`
      query Transactions($slug: String!) {
        transactions(account: [{ slug: $slug }]) {
          totalCount
          nodes {
            id
          }
        }
      }
    `;

    const privateAccountOrdersQuery = gql`
      query Orders($slug: String!) {
        orders(account: { slug: $slug }) {
          totalCount
          nodes {
            id
          }
        }
      }
    `;

    const privateAccountExpensesQuery = gql`
      query Expenses($slug: String!) {
        expenses(account: { slug: $slug }) {
          totalCount
          nodes {
            id
          }
        }
      }
    `;

    function expectPrivateAccountForbiddenError(result: Awaited<ReturnType<typeof graphqlQueryV2>>) {
      expect(result.errors, `Expected errors but got: ${JSON.stringify(result.data)}`).to.have.length.greaterThan(0);
      const codes = result.errors!.map(e => e.extensions?.code);
      expect(codes).to.include('Forbidden');
    }

    let ctx: Awaited<ReturnType<typeof createPrivateAccountFixture>>;

    before(async function () {
      this.timeout(60_000);
      await resetTestDB();
      ctx = await createPrivateAccountFixture();
    });

    describe('account() query', () => {
      it('returns Forbidden for unauthenticated users querying the private host', async () => {
        const result = await graphqlQueryV2(privateAccountVisibilityQuery, { slug: ctx.privateHost.slug });
        expectPrivateAccountForbiddenError(result);
      });

      it('returns Forbidden for a random authenticated user', async () => {
        const result = await graphqlQueryV2(
          privateAccountVisibilityQuery,
          { slug: ctx.privateHost.slug },
          ctx.randomUser,
        );
        expectPrivateAccountForbiddenError(result);
      });

      it('returns Forbidden for unauthenticated users querying the private collective', async () => {
        const result = await graphqlQueryV2(privateAccountVisibilityQuery, { slug: ctx.privateCollective.slug });
        expectPrivateAccountForbiddenError(result);
      });

      it('returns Forbidden for a collective admin of Collective A trying to access Collective B', async () => {
        const result = await graphqlQueryV2(
          privateAccountVisibilityQuery,
          { slug: ctx.privateCollective.slug },
          ctx.privateCollectiveAdmin2,
        );
        expectPrivateAccountForbiddenError(result);
      });

      it('allows access for a host admin', async () => {
        const result = await graphqlQueryV2(
          privateAccountVisibilityQuery,
          { slug: ctx.privateCollective.slug },
          ctx.privateHostAdmin,
        );
        expect(result.errors).to.be.undefined;
        expect(result.data.account.slug).to.eq(ctx.privateCollective.slug);
      });

      it('allows access for a host accountant', async () => {
        const result = await graphqlQueryV2(
          privateAccountVisibilityQuery,
          { slug: ctx.privateCollective.slug },
          ctx.privateHostAccountant,
        );
        expect(result.errors).to.be.undefined;
        expect(result.data.account.slug).to.eq(ctx.privateCollective.slug);
      });

      it('allows access for a collective admin', async () => {
        const result = await graphqlQueryV2(
          privateAccountVisibilityQuery,
          { slug: ctx.privateCollective.slug },
          ctx.privateCollectiveAdmin,
        );
        expect(result.errors).to.be.undefined;
        expect(result.data.account.slug).to.eq(ctx.privateCollective.slug);
      });

      it('allows access for a collective accountant', async () => {
        const result = await graphqlQueryV2(
          privateAccountVisibilityQuery,
          { slug: ctx.privateCollective.slug },
          ctx.privateCollectiveAccountant,
        );
        expect(result.errors).to.be.undefined;
        expect(result.data.account.slug).to.eq(ctx.privateCollective.slug);
      });

      it('allows access for root admin', async () => {
        const result = await graphqlQueryV2(
          privateAccountVisibilityQuery,
          { slug: ctx.privateHost.slug },
          ctx.rootAdmin,
        );
        expect(result.errors).to.be.undefined;
        expect(result.data.account.slug).to.eq(ctx.privateHost.slug);
      });

      it('does not affect public accounts', async () => {
        const result = await graphqlQueryV2(privateAccountVisibilityQuery, { slug: ctx.publicCollective.slug });
        expect(result.errors).to.be.undefined;
        expect(result.data.account.slug).to.eq(ctx.publicCollective.slug);
      });
    });

    describe('account nested collections (defense-in-depth)', () => {
      it('members: returns empty for unauthenticated viewers', async () => {
        const result = await graphqlQueryV2(privateAccountVisibilityQuery, { slug: ctx.privateCollective.slug }, null);
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.eq('Forbidden');
        expect(result.data.account).to.be.null;
      });

      it('members: returns empty for unauthorized viewers', async () => {
        const result = await graphqlQueryV2(
          privateAccountVisibilityQuery,
          { slug: ctx.privateCollective.slug },
          ctx.randomUser,
        );
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.eq('Forbidden');
        expect(result.data.account).to.be.null;
      });

      it('updates: returns empty for unauthorized viewers via collective admin', async () => {
        const result = await graphqlQueryV2(
          privateAccountVisibilityQuery,
          { slug: ctx.privateCollective.slug },
          ctx.privateCollectiveAdmin,
        );
        expect(result.errors).to.be.undefined;
        expect(result.data.account.updates.totalCount).to.be.gte(1);
      });

      it('conversations: returns empty for unauthorized viewers via host admin', async () => {
        const result = await graphqlQueryV2(
          privateAccountVisibilityQuery,
          { slug: ctx.privateCollective.slug },
          ctx.privateHostAdmin,
        );
        expect(result.errors).to.be.undefined;
        expect(result.data.account.conversations.totalCount).to.be.gte(1);
      });
    });

    describe('transactions() collection query', () => {
      it('returns Forbidden when filtering by a private account for unauthenticated users', async () => {
        const result = await graphqlQueryV2(privateAccountTransactionsQuery, { slug: ctx.privateCollective.slug });
        expectPrivateAccountForbiddenError(result);
      });

      it('returns Forbidden when filtering by a private account for random users', async () => {
        const result = await graphqlQueryV2(
          privateAccountTransactionsQuery,
          { slug: ctx.privateCollective.slug },
          ctx.randomUser,
        );
        expectPrivateAccountForbiddenError(result);
      });

      it('allows authorized users to query transactions by private account', async () => {
        const result = await graphqlQueryV2(
          privateAccountTransactionsQuery,
          { slug: ctx.privateCollective.slug },
          ctx.privateHostAdmin,
        );
        expect(result.errors).to.be.undefined;
      });
    });

    describe('orders() collection query', () => {
      it('returns Forbidden when filtering by a private account for unauthenticated users', async () => {
        const result = await graphqlQueryV2(privateAccountOrdersQuery, { slug: ctx.privateCollective.slug });
        expectPrivateAccountForbiddenError(result);
      });

      it('returns Forbidden for random users', async () => {
        const result = await graphqlQueryV2(
          privateAccountOrdersQuery,
          { slug: ctx.privateCollective.slug },
          ctx.randomUser,
        );
        expectPrivateAccountForbiddenError(result);
      });

      it('allows authorized users to query orders', async () => {
        const result = await graphqlQueryV2(
          privateAccountOrdersQuery,
          { slug: ctx.privateCollective.slug },
          ctx.privateCollectiveAdmin,
        );
        expect(result.errors).to.be.undefined;
      });
    });

    describe('expenses() collection query', () => {
      it('returns Forbidden when filtering by a private account for unauthenticated users', async () => {
        const result = await graphqlQueryV2(privateAccountExpensesQuery, { slug: ctx.privateCollective.slug });
        expectPrivateAccountForbiddenError(result);
      });

      it('returns Forbidden for random users', async () => {
        const result = await graphqlQueryV2(
          privateAccountExpensesQuery,
          { slug: ctx.privateCollective.slug },
          ctx.randomUser,
        );
        expectPrivateAccountForbiddenError(result);
      });

      it('allows authorized users to query expenses', async () => {
        const result = await graphqlQueryV2(
          privateAccountExpensesQuery,
          { slug: ctx.privateCollective.slug },
          ctx.privateHostAccountant,
        );
        expect(result.errors).to.be.undefined;
      });
    });

    describe('isPrivate inheritance', () => {
      it('privateProject inherits isPrivate from its host', async () => {
        const result = await graphqlQueryV2(privateAccountVisibilityQuery, { slug: ctx.privateProject.slug });
        expectPrivateAccountForbiddenError(result);
      });

      it('privateEvent inherits isPrivate from its host', async () => {
        const result = await graphqlQueryV2(privateAccountVisibilityQuery, { slug: ctx.privateEvent.slug });
        expectPrivateAccountForbiddenError(result);
      });

      it('a collective admin can access the private project', async () => {
        const result = await graphqlQueryV2(
          privateAccountVisibilityQuery,
          { slug: ctx.privateProject.slug },
          ctx.privateCollectiveAdmin,
        );
        expect(result.errors).to.be.undefined;
      });
    });
  });

  describe('updates with includeChildren', () => {
    let hostAdmin: User,
      randomUser: User,
      host,
      collective: Collective,
      event: Collective,
      project: Collective,
      vendorChild: Collective;

    const updatesWithChildrenQuery = gql`
      query AccountUpdates($slug: String!, $includeChildren: Boolean!, $onlyPublished: Boolean!) {
        account(slug: $slug) {
          id
          updates(includeChildren: $includeChildren, onlyPublishedUpdates: $onlyPublished) {
            totalCount
            nodes {
              id
              publishedAt
              account {
                id
                slug
              }
            }
          }
        }
      }
    `;

    before(async () => {
      hostAdmin = await fakeUser();
      randomUser = await fakeUser();
      host = await fakeHost({ admin: hostAdmin.collective });
      collective = await fakeCollective({ HostCollectiveId: host.id, approvedAt: new Date() });
      event = await fakeEvent({ ParentCollectiveId: collective.id });
      project = await fakeProject({ ParentCollectiveId: collective.id });
      vendorChild = await fakeVendor({ ParentCollectiveId: collective.id });

      // One published update on the parent + each child, and a vendor child update that must be excluded.
      await fakeUpdate({ CollectiveId: collective.id, publishedAt: new Date(), isPrivate: false });
      await fakeUpdate({ CollectiveId: event.id, publishedAt: new Date(), isPrivate: false });
      await fakeUpdate({ CollectiveId: project.id, publishedAt: new Date(), isPrivate: false });
      await fakeUpdate({ CollectiveId: vendorChild.id, publishedAt: new Date(), isPrivate: false });
      // A draft (unpublished) update on the parent, only visible to collective admins.
      await fakeUpdate({ CollectiveId: collective.id, publishedAt: null as unknown as Date });
    });

    it('host admin gets parent + children published updates (excluding vendor children)', async () => {
      const result = await graphqlQueryV2(
        updatesWithChildrenQuery,
        { slug: collective.slug, includeChildren: true, onlyPublished: true },
        hostAdmin,
      );
      expect(result.errors).to.be.undefined;
      const slugs = result.data.account.updates.nodes.map((n: { account: { slug: string } }) => n.account.slug).sort();
      expect(slugs).to.deep.equal([collective.slug, event.slug, project.slug].sort());
      expect(slugs).to.not.include(vendorChild.slug);
    });

    it('without includeChildren returns only the parent updates', async () => {
      const result = await graphqlQueryV2(
        updatesWithChildrenQuery,
        { slug: collective.slug, includeChildren: false, onlyPublished: true },
        hostAdmin,
      );
      expect(result.errors).to.be.undefined;
      const slugs = result.data.account.updates.nodes.map((n: { account: { slug: string } }) => n.account.slug);
      expect(slugs).to.deep.equal([collective.slug]);
    });

    it('a non-host, non-member user cannot see drafts (only published)', async () => {
      const result = await graphqlQueryV2(
        updatesWithChildrenQuery,
        { slug: collective.slug, includeChildren: true, onlyPublished: false },
        randomUser,
      );
      expect(result.errors).to.be.undefined;
      // All returned updates must be published; the parent draft must not leak.
      expect(result.data.account.updates.nodes.every((n: { publishedAt: string | null }) => n.publishedAt !== null)).to
        .be.true;
    });
  });
});
