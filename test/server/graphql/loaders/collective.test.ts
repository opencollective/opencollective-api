import { expect } from 'chai';
import moment from 'moment';
import sinon from 'sinon';

import { CollectiveType } from '../../../../server/constants/collectives';
import ExpenseStatuses from '../../../../server/constants/expense-status';
import OrderStatuses from '../../../../server/constants/order-status';
import MemberRoles from '../../../../server/constants/roles';
import { TransactionKind } from '../../../../server/constants/transaction-kind';
import CollectiveLoaders from '../../../../server/graphql/loaders/collective';
import { Collective, sequelize, User } from '../../../../server/models';
import {
  fakeActiveHost,
  fakeCollective,
  fakeExpense,
  fakeIncognitoProfile,
  fakeMember,
  fakeMemberInvitation,
  fakeOrder,
  fakeOrganization,
  fakeTransaction,
  fakeUser,
  fakeVendor,
  multiple,
} from '../../../test-helpers/fake-data';
import { makeRequest, resetTestDB } from '../../../utils';

describe('server/graphql/loaders/collective', () => {
  before(async () => {
    await resetTestDB();
  });

  describe('bySlug', () => {
    it('loads collectives by slug in a single query, with the same results as a lookup by slug', async () => {
      const collectives = await multiple(fakeCollective, 3);
      const deletedCollective = await fakeCollective();
      await deletedCollective.destroy();

      const loader = CollectiveLoaders.bySlug();
      const slugs = [...collectives.map(c => c.slug), deletedCollective.slug, 'this-slug-does-not-exist'];
      const querySpy = sinon.spy(sequelize, 'query');
      let results;
      try {
        results = await Promise.all(slugs.map(slug => loader.load(slug)));
      } finally {
        querySpy.restore();
      }

      expect(querySpy.callCount).to.eq(1);
      expect(results.map(c => c?.id ?? null)).to.deep.eq([...collectives.map(c => c.id), null, null]);

      // Same results as the unbatched lookup
      const unbatched = await Promise.all(slugs.map(slug => Collective.findOne({ where: { slug } })));
      expect(unbatched.map(c => c?.id ?? null)).to.deep.eq(results.map(c => c?.id ?? null));
    });
  });

  describe('isApproved', () => {
    it('is true for an account hosted and approved by a fiscal host', async () => {
      const collective = await fakeCollective();
      expect(await CollectiveLoaders.isApproved().load(collective.id)).to.be.true;
    });

    it('is false for an account that is still waiting for its host to approve it', async () => {
      const host = await fakeActiveHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id, isActive: false, approvedAt: null });
      expect(await CollectiveLoaders.isApproved().load(collective.id)).to.be.false;
    });

    it('is true for a self-hosted account', async () => {
      const host = await fakeActiveHost();
      await host.update({ HostCollectiveId: host.id });
      expect(await CollectiveLoaders.isApproved().load(host.id)).to.be.true;
    });

    it('defers to the parent for projects and events', async () => {
      const parent = await fakeCollective();
      const project = await fakeCollective({
        type: CollectiveType.PROJECT,
        ParentCollectiveId: parent.id,
        HostCollectiveId: null,
      });
      const event = await fakeCollective({
        type: CollectiveType.EVENT,
        ParentCollectiveId: parent.id,
        HostCollectiveId: null,
      });

      expect(await CollectiveLoaders.isApproved().load(project.id)).to.be.true;
      expect(await CollectiveLoaders.isApproved().load(event.id)).to.be.true;
    });

    it('is false for a child whose parent is not approved', async () => {
      const host = await fakeActiveHost();
      const parent = await fakeCollective({ HostCollectiveId: host.id, isActive: false, approvedAt: null });
      const project = await fakeCollective({
        type: CollectiveType.PROJECT,
        ParentCollectiveId: parent.id,
        HostCollectiveId: null,
      });

      expect(await CollectiveLoaders.isApproved().load(project.id)).to.be.false;
    });

    it('is false for an unknown account', async () => {
      expect(await CollectiveLoaders.isApproved().load(123456789)).to.be.false;
    });
  });

  it('does not expose private profile information through a legacy follower membership', async () => {
    const user = await fakeUser();
    const collectiveAdmin = await fakeUser();
    const hostAdmin = await fakeUser();
    const collective = await fakeCollective({ admin: collectiveAdmin });
    await collective.host.addUserWithRole(hostAdmin, MemberRoles.ADMIN);

    const member = await fakeMember({
      CollectiveId: collective.id,
      MemberCollectiveId: user.CollectiveId,
      role: MemberRoles.BACKER,
    });
    // Simulate a soft-deleted follower membership left behind by the retirement migration.
    await sequelize.query(`UPDATE "Members" SET role = 'FOLLOWER', "deletedAt" = NOW() WHERE id = :id`, {
      replacements: { id: member.id },
    });

    for (const remoteUser of [collectiveAdmin, hostAdmin]) {
      expect(await CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser }).load(user.CollectiveId)).to.be.false;
      expect(await CollectiveLoaders.canSeePrivateLocation({ remoteUser }).load(user.CollectiveId)).to.be.false;
    }
  });

  describe('private info membership approval', () => {
    for (const role of Object.values(MemberRoles)) {
      for (const approved of [false, true]) {
        it(`checks ${role} memberships with approved=${approved} consistently for profile info and location`, async () => {
          const remoteUser = await fakeUser();
          const host = await fakeActiveHost({ admin: remoteUser });
          const collective = await fakeCollective({
            HostCollectiveId: host.id,
            approvedAt: approved ? new Date() : null,
          });
          const member = await fakeUser();
          await fakeMember({ CollectiveId: collective.id, MemberCollectiveId: member.CollectiveId, role });

          // Access goes through the host, which only counts once it approved the collective
          const expected = approved && role !== MemberRoles.CONNECTED_COLLECTIVE;
          expect(await CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser }).load(member.CollectiveId)).to.eq(
            expected,
          );
          expect(await CollectiveLoaders.canSeePrivateLocation({ remoteUser }).load(member.CollectiveId)).to.eq(
            expected,
          );
        });
      }
    }

    for (const approved of [false, true]) {
      it(`does not grant private info access for an unknown membership role with approved=${approved}`, async () => {
        const remoteUser = await fakeUser();
        const host = await fakeActiveHost({ admin: remoteUser });
        const collective = await fakeCollective({
          HostCollectiveId: host.id,
          approvedAt: approved ? new Date() : null,
        });
        const member = await fakeUser();
        const membership = await fakeMember({
          CollectiveId: collective.id,
          MemberCollectiveId: member.CollectiveId,
          role: MemberRoles.BACKER,
        });
        // Simulate a future role without granting it private-info access implicitly.
        await sequelize.query(`UPDATE "Members" SET role = 'FUTURE_ROLE' WHERE id = :id`, {
          replacements: { id: membership.id },
        });

        expect(await CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser }).load(member.CollectiveId)).to.be.false;
        expect(await CollectiveLoaders.canSeePrivateLocation({ remoteUser }).load(member.CollectiveId)).to.be.false;
      });
    }

    it('keeps ordinary memberships visible to admins of an independent collective', async () => {
      const remoteUser = await fakeUser();
      const collective = await fakeCollective({ HostCollectiveId: null, approvedAt: null, admin: remoteUser });
      const member = await fakeUser();
      await collective.addUserWithRole(member, MemberRoles.ADMIN);

      expect(await CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser }).load(member.CollectiveId)).to.be.true;
      expect(await CollectiveLoaders.canSeePrivateLocation({ remoteUser }).load(member.CollectiveId)).to.be.false;
    });
  });

  describe('canSeePrivateProfileInfo', () => {
    describe('User info', () => {
      let userWithPrivateInfo: User, randomUser: User, collectiveAdmin: User, hostAdmin: User;

      before(async () => {
        userWithPrivateInfo = await fakeUser();
        randomUser = await fakeUser();
        collectiveAdmin = await fakeUser();
        hostAdmin = await fakeUser();

        const collective = await fakeCollective();
        await collective.addUserWithRole(userWithPrivateInfo, 'BACKER');
        await collective.addUserWithRole(collectiveAdmin, 'ADMIN');
        await collective.host.addUserWithRole(hostAdmin, 'ADMIN');
      });

      it('Cannot see infos as unauthenticated', async () => {
        const loader = CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser: null });
        const result = await loader.load(userWithPrivateInfo.CollectiveId);
        expect(result).to.be.false;
      });

      it('Cannot see infos as a random user', async () => {
        const loader = CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser: randomUser });
        const result = await loader.load(userWithPrivateInfo.CollectiveId);
        expect(result).to.be.false;
      });

      it('Can see infos if self', async () => {
        const loader = CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser: userWithPrivateInfo });
        const result = await loader.load(userWithPrivateInfo.CollectiveId);
        expect(result).to.be.true;
      });

      it('Can see infos if collective admin', async () => {
        const loader = CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser: collectiveAdmin });
        const result = await loader.load(userWithPrivateInfo.CollectiveId);
        expect(result).to.be.true;
      });

      it('Can see infos if host admin', async () => {
        const loader = CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser: hostAdmin });
        const result = await loader.load(userWithPrivateInfo.CollectiveId);
        expect(result).to.be.true;
      });
    });

    describe('Incognito user info', () => {
      let userWithPrivateInfo: User,
        incognitoProfile: Collective,
        randomUser: User,
        collectiveAdmin: User,
        hostAdmin: User;

      before(async () => {
        userWithPrivateInfo = await fakeUser();
        randomUser = await fakeUser();
        collectiveAdmin = await fakeUser();
        hostAdmin = await fakeUser();
        incognitoProfile = await fakeCollective({
          type: CollectiveType.USER,
          isIncognito: true,
          name: 'Incognito',
          HostCollectiveId: null,
          CreatedByUserId: userWithPrivateInfo.id,
        });
        const collective = await fakeCollective();
        await collective.addUserWithRole(collectiveAdmin, 'ADMIN');
        await collective.host.addUserWithRole(hostAdmin, 'ADMIN');

        // Here we're making the incognito profile a backer of the collective (rather than
        // using `userWithPrivateInfo` directly)
        await fakeMember({
          role: MemberRoles.BACKER,
          MemberCollectiveId: incognitoProfile.id,
          CollectiveId: collective.id,
        });
        await incognitoProfile.addUserWithRole(userWithPrivateInfo, 'ADMIN');
      });

      it('Cannot see infos as unauthenticated', async () => {
        const loader = CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser: null });
        const result = await loader.load(userWithPrivateInfo.CollectiveId);
        expect(result).to.be.false;
      });

      it('Cannot see infos as a random user', async () => {
        const loader = CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser: randomUser });
        const result = await loader.load(userWithPrivateInfo.CollectiveId);
        expect(result).to.be.false;
      });

      it('Can see infos if self', async () => {
        const loader = CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser: userWithPrivateInfo });
        const result = await loader.load(userWithPrivateInfo.CollectiveId);
        expect(result).to.be.true;
      });

      it('Cannot see infos if collective admin', async () => {
        const loader = CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser: collectiveAdmin });
        const result = await loader.load(userWithPrivateInfo.CollectiveId);
        expect(result).to.be.false;
      });

      it('Can see infos if host admin', async () => {
        const loader = CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser: hostAdmin });
        const result = await loader.load(userWithPrivateInfo.CollectiveId);
        expect(result).to.be.true;
      });

      it('Cannot see location if collective admin', async () => {
        const loader = CollectiveLoaders.canSeePrivateLocation({ remoteUser: collectiveAdmin });
        const result = await loader.load(userWithPrivateInfo.CollectiveId);
        expect(result).to.be.false;
      });

      it('Can see location if host admin', async () => {
        const loader = CollectiveLoaders.canSeePrivateLocation({ remoteUser: hostAdmin });
        const result = await loader.load(userWithPrivateInfo.CollectiveId);
        expect(result).to.be.true;
      });

      it('Cannot see incognito profile infos as a collective admin', async () => {
        const loader = CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser: collectiveAdmin });
        expect(await loader.load(incognitoProfile.id)).to.be.false;
      });

      it('Can see incognito profile infos as the profile owner', async () => {
        const loader = CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser: userWithPrivateInfo });
        expect(await loader.load(incognitoProfile.id)).to.be.true;
      });

      it('Can see incognito profile infos as a host admin', async () => {
        const loader = CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser: hostAdmin });
        expect(await loader.load(incognitoProfile.id)).to.be.true;
      });

      it('Cannot see incognito profile infos as a random user', async () => {
        const loader = CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser: randomUser });
        expect(await loader.load(incognitoProfile.id)).to.be.false;
      });

      it('keeps a mixed batch private except for an ordinary collective member', async () => {
        const regularMember = await fakeUser();
        const collective = await fakeCollective({ admin: collectiveAdmin, HostCollectiveId: null });
        await collective.addUserWithRole(regularMember, MemberRoles.BACKER);
        const loader = CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser: collectiveAdmin });
        expect(
          await loader.loadMany([userWithPrivateInfo.CollectiveId, incognitoProfile.id, regularMember.CollectiveId]),
        ).to.deep.equal([false, false, true]);
      });

      it('preserves incognito access for an admin of a self-hosted collective', async () => {
        const selfHosted = await fakeActiveHost({ admin: collectiveAdmin });
        await fakeMember({
          CollectiveId: selfHosted.id,
          MemberCollectiveId: incognitoProfile.id,
          role: MemberRoles.BACKER,
        });
        for (const factory of [CollectiveLoaders.canSeePrivateProfileInfo, CollectiveLoaders.canSeePrivateLocation]) {
          const loader = factory({ remoteUser: collectiveAdmin });
          expect(await loader.loadMany([userWithPrivateInfo.CollectiveId, incognitoProfile.id])).to.deep.equal([
            true,
            true,
          ]);
        }
      });
    });

    describe('Processing orders', () => {
      let hostAdmin: User, host: Collective, collective: Collective, target: User;

      beforeEach(async () => {
        hostAdmin = await fakeUser();
        host = await fakeActiveHost({ admin: hostAdmin });
        collective = await fakeCollective({ HostCollectiveId: host.id });
        target = await fakeUser();
      });

      const canSeeProfileInfo = remoteUser =>
        CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser }).load(target.collective.id);

      it('grants access for a PROCESSING order created by the target', async () => {
        await fakeOrder({
          CreatedByUserId: target.id,
          FromCollectiveId: target.collective.id,
          CollectiveId: collective.id,
          status: OrderStatuses.PROCESSING,
        });
        expect(await canSeeProfileInfo(hostAdmin)).to.be.true;
      });

      it('grants access when the target created the order for another account', async () => {
        const organization = await fakeOrganization({ admin: target });
        await fakeOrder({
          FromCollectiveId: organization.id,
          CreatedByUserId: target.id,
          CollectiveId: collective.id,
          status: OrderStatuses.PROCESSING,
        });
        expect(await canSeeProfileInfo(hostAdmin)).to.be.true;
      });

      it('does not grant access based on the order from-collective alone', async () => {
        const otherUser = await fakeUser();
        await fakeOrder({
          FromCollectiveId: target.collective.id,
          CreatedByUserId: otherUser.id,
          CollectiveId: collective.id,
          status: OrderStatuses.PROCESSING,
        });
        expect(await canSeeProfileInfo(hostAdmin)).to.be.false;
      });

      it('does not grant access for orders that are not PROCESSING', async () => {
        for (const status of [OrderStatuses.ACTIVE, OrderStatuses.DISPUTED, OrderStatuses.PENDING]) {
          await fakeOrder({
            FromCollectiveId: target.collective.id,
            CreatedByUserId: target.id,
            CollectiveId: collective.id,
            status,
          });
        }
        expect(await canSeeProfileInfo(hostAdmin)).to.be.false;
      });

      it('does not grant access when the collective is hosted by another host', async () => {
        const otherHost = await fakeActiveHost();
        const otherCollective = await fakeCollective({ HostCollectiveId: otherHost.id });
        await fakeOrder({
          CreatedByUserId: target.id,
          CollectiveId: otherCollective.id,
          status: OrderStatuses.PROCESSING,
        });
        expect(await canSeeProfileInfo(hostAdmin)).to.be.false;
      });

      it('does not grant access to collective admins', async () => {
        const collectiveAdmin = await fakeUser();
        await collective.addUserWithRole(collectiveAdmin, MemberRoles.ADMIN);
        await fakeOrder({
          FromCollectiveId: target.collective.id,
          CreatedByUserId: target.id,
          CollectiveId: collective.id,
          status: OrderStatuses.PROCESSING,
        });
        expect(await canSeeProfileInfo(collectiveAdmin)).to.be.false;
      });

      it('does not grant access to host accountants', async () => {
        const accountant = await fakeUser();
        await host.addUserWithRole(accountant, MemberRoles.ACCOUNTANT);
        await fakeOrder({
          FromCollectiveId: target.collective.id,
          CreatedByUserId: target.id,
          CollectiveId: collective.id,
          status: OrderStatuses.PROCESSING,
        });
        expect(await canSeeProfileInfo(accountant)).to.be.false;
      });

      it('does not grant access to random users', async () => {
        const randomUser = await fakeUser();
        await fakeOrder({
          FromCollectiveId: target.collective.id,
          CreatedByUserId: target.id,
          CollectiveId: collective.id,
          status: OrderStatuses.PROCESSING,
        });
        expect(await canSeeProfileInfo(randomUser)).to.be.false;
      });
    });

    describe('Expense payees', () => {
      let hostAdmin: User, host: Collective, collective: Collective, target: User;

      beforeEach(async () => {
        hostAdmin = await fakeUser();
        host = await fakeActiveHost({ admin: hostAdmin });
        collective = await fakeCollective({ HostCollectiveId: host.id });
        target = await fakeUser();
      });

      const canSeeProfileInfo = remoteUser =>
        CollectiveLoaders.canSeePrivateProfileInfo({ remoteUser }).load(target.collective.id);

      const canSeeLocation = remoteUser =>
        CollectiveLoaders.canSeePrivateLocation({ remoteUser }).load(target.collective.id);

      const fakeExpenseFor = (expenseData: Record<string, unknown> = {}) =>
        fakeExpense({
          HostCollectiveId: host.id,
          CollectiveId: collective.id,
          FromCollectiveId: target.collective.id,
          status: ExpenseStatuses.PAID,
          ...expenseData,
        });

      it('grants access for an expense paid by the host', async () => {
        await fakeExpenseFor();
        expect(await canSeeProfileInfo(hostAdmin)).to.be.true;
        expect(await canSeeLocation(hostAdmin)).to.be.true;
      });

      it('grants access when the collective is no longer hosted', async () => {
        const formerCollective = await fakeCollective({ HostCollectiveId: null });
        await fakeExpenseFor({ CollectiveId: formerCollective.id });
        expect(await canSeeProfileInfo(hostAdmin)).to.be.true;
        expect(await canSeeLocation(hostAdmin)).to.be.true;
      });

      it('grants access when the collective moved to another host', async () => {
        const otherHost = await fakeActiveHost();
        const movedCollective = await fakeCollective({ HostCollectiveId: otherHost.id });
        await fakeExpenseFor({ CollectiveId: movedCollective.id });
        expect(await canSeeProfileInfo(hostAdmin)).to.be.true;
        expect(await canSeeLocation(hostAdmin)).to.be.true;
      });

      for (const status of [ExpenseStatuses.PROCESSING, ExpenseStatuses.SCHEDULED_FOR_PAYMENT]) {
        it(`grants access for ${status} expenses`, async () => {
          await fakeExpenseFor({ status, HostCollectiveId: null });
          expect(await canSeeProfileInfo(hostAdmin)).to.be.true;
          expect(await canSeeLocation(hostAdmin)).to.be.true;
        });

        it(`ignores a stale host on ${status} expenses`, async () => {
          const previousAdmin = await fakeUser();
          const previousHost = await fakeActiveHost({ admin: previousAdmin });
          await fakeExpenseFor({ status, HostCollectiveId: previousHost.id });

          for (const loader of [CollectiveLoaders.canSeePrivateProfileInfo, CollectiveLoaders.canSeePrivateLocation]) {
            expect(await loader({ remoteUser: previousAdmin }).load(target.CollectiveId)).to.be.false;
            expect(await loader({ remoteUser: hostAdmin }).load(target.CollectiveId)).to.be.true;
          }
        });

        it(`does not grant access through an unapproved host for ${status} expenses`, async () => {
          await collective.update({ approvedAt: null });
          await fakeExpenseFor({ status, HostCollectiveId: null });
          expect(await canSeeProfileInfo(hostAdmin)).to.be.false;
          expect(await canSeeLocation(hostAdmin)).to.be.false;
        });

        it(`uses the approved parent host for ${status} expenses`, async () => {
          const child = await fakeCollective({
            type: CollectiveType.EVENT,
            HostCollectiveId: null,
            ParentCollectiveId: collective.id,
            approvedAt: null,
          });
          await fakeExpenseFor({ status, HostCollectiveId: null, CollectiveId: child.id });
          expect(await canSeeProfileInfo(hostAdmin)).to.be.true;
          expect(await canSeeLocation(hostAdmin)).to.be.true;
        });

        it(`does not use an unapproved parent host for ${status} expenses`, async () => {
          await collective.update({ approvedAt: null });
          const child = await fakeCollective({
            type: CollectiveType.EVENT,
            HostCollectiveId: null,
            ParentCollectiveId: collective.id,
            approvedAt: null,
          });
          await fakeExpenseFor({ status, HostCollectiveId: null, CollectiveId: child.id });
          expect(await canSeeProfileInfo(hostAdmin)).to.be.false;
          expect(await canSeeLocation(hostAdmin)).to.be.false;
        });
      }

      for (const type of [CollectiveType.ORGANIZATION, CollectiveType.COLLECTIVE, CollectiveType.VENDOR]) {
        for (const status of [
          ExpenseStatuses.PAID,
          ExpenseStatuses.PROCESSING,
          ExpenseStatuses.SCHEDULED_FOR_PAYMENT,
        ]) {
          it(`does not grant private info or location access to a ${type} payee for ${status}`, async () => {
            const payee =
              type === CollectiveType.VENDOR
                ? await fakeVendor({ ParentCollectiveId: host.id })
                : await fakeCollective({ type, HostCollectiveId: null });
            await fakeExpenseFor({ FromCollectiveId: payee.id, status });
            for (const loader of [
              CollectiveLoaders.canSeePrivateProfileInfo,
              CollectiveLoaders.canSeePrivateLocation,
            ]) {
              expect(await loader({ remoteUser: hostAdmin }).load(payee.id)).to.be.false;
            }
          });
        }
      }

      for (const status of [
        ExpenseStatuses.PENDING,
        ExpenseStatuses.APPROVED,
        ExpenseStatuses.REJECTED,
        ExpenseStatuses.ERROR,
        ExpenseStatuses.CANCELED,
      ]) {
        it(`does not grant access for ${status} expenses`, async () => {
          await fakeExpenseFor({ status });
          expect(await canSeeProfileInfo(hostAdmin)).to.be.false;
          expect(await canSeeLocation(hostAdmin)).to.be.false;
        });
      }

      it('does not grant access when the expense was paid by another host', async () => {
        const otherHost = await fakeActiveHost();
        await fakeExpenseFor({ HostCollectiveId: otherHost.id });
        expect(await canSeeProfileInfo(hostAdmin)).to.be.false;
        expect(await canSeeLocation(hostAdmin)).to.be.false;
      });

      it('does not grant access based on the expense submitter alone', async () => {
        const otherUser = await fakeUser();
        await fakeExpenseFor({ FromCollectiveId: otherUser.collective.id, UserId: target.id });
        expect(await canSeeProfileInfo(hostAdmin)).to.be.false;
        expect(await canSeeLocation(hostAdmin)).to.be.false;
      });

      it('grants access when the expense was paid to the target incognito profile', async () => {
        const incognitoProfile = await fakeIncognitoProfile(target);
        await fakeExpenseFor({ FromCollectiveId: incognitoProfile.id });
        expect(await canSeeProfileInfo(hostAdmin)).to.be.true;
        expect(await canSeeLocation(hostAdmin)).to.be.true;
      });

      it('keeps incognito payee access independent from the primary profile being in the same batch', async () => {
        const incognitoProfile = await fakeIncognitoProfile(target);
        await fakeExpenseFor({ FromCollectiveId: incognitoProfile.id });

        for (const factory of [CollectiveLoaders.canSeePrivateProfileInfo, CollectiveLoaders.canSeePrivateLocation]) {
          expect(await factory({ remoteUser: hostAdmin }).load(incognitoProfile.id)).to.be.true;
          expect(
            await factory({ remoteUser: hostAdmin }).loadMany([target.collective.id, incognitoProfile.id]),
          ).to.deep.equal([true, true]);
        }
      });

      it('does not grant access to collective admins', async () => {
        const collectiveAdmin = await fakeUser();
        await collective.addUserWithRole(collectiveAdmin, MemberRoles.ADMIN);
        await fakeExpenseFor();
        expect(await canSeeProfileInfo(collectiveAdmin)).to.be.false;
        expect(await canSeeLocation(collectiveAdmin)).to.be.false;
      });

      it('does not grant access to host accountants', async () => {
        const accountant = await fakeUser();
        await host.addUserWithRole(accountant, MemberRoles.ACCOUNTANT);
        await fakeExpenseFor();
        expect(await canSeeProfileInfo(accountant)).to.be.false;
        expect(await canSeeLocation(accountant)).to.be.false;
      });

      it('does not grant access to random users', async () => {
        const randomUser = await fakeUser();
        await fakeExpenseFor();
        expect(await canSeeProfileInfo(randomUser)).to.be.false;
        expect(await canSeeLocation(randomUser)).to.be.false;
      });
    });
  });

  describe('canSeePrivateLocation', () => {
    let userWithPrivateInfo: User, randomUser: User, collectiveAdmin: User, hostAdmin: User;

    before(async () => {
      userWithPrivateInfo = await fakeUser();
      randomUser = await fakeUser();
      collectiveAdmin = await fakeUser();
      hostAdmin = await fakeUser();

      const collective = await fakeCollective();
      await collective.addUserWithRole(userWithPrivateInfo, 'BACKER');
      await collective.addUserWithRole(collectiveAdmin, 'ADMIN');
      await collective.host.addUserWithRole(hostAdmin, 'ADMIN');
    });

    it('Cannot see infos as unauthenticated', async () => {
      const loader = CollectiveLoaders.canSeePrivateLocation({ remoteUser: null });
      const result = await loader.load(userWithPrivateInfo.CollectiveId);
      expect(result).to.be.false;
    });

    it('Cannot see infos as a random user', async () => {
      const loader = CollectiveLoaders.canSeePrivateLocation({ remoteUser: randomUser });
      const result = await loader.load(userWithPrivateInfo.CollectiveId);
      expect(result).to.be.false;
    });

    it('Can see infos if self', async () => {
      const loader = CollectiveLoaders.canSeePrivateLocation({ remoteUser: userWithPrivateInfo });
      const result = await loader.load(userWithPrivateInfo.CollectiveId);
      expect(result).to.be.true;
    });

    it('Cannot see infos if collective admin', async () => {
      const loader = CollectiveLoaders.canSeePrivateLocation({ remoteUser: collectiveAdmin });
      const result = await loader.load(userWithPrivateInfo.CollectiveId);
      expect(result).to.be.false;
    });

    it('Can see infos if host admin', async () => {
      const loader = CollectiveLoaders.canSeePrivateLocation({ remoteUser: hostAdmin });
      const result = await loader.load(userWithPrivateInfo.CollectiveId);
      expect(result).to.be.true;
    });
  });

  describe('canSeePrivateLocation with processing orders', () => {
    let hostAdmin: User, host: Collective, collective: Collective, target: User;

    beforeEach(async () => {
      hostAdmin = await fakeUser();
      host = await fakeActiveHost({ admin: hostAdmin });
      collective = await fakeCollective({ HostCollectiveId: host.id });
      target = await fakeUser();
    });

    const canSeeLocation = remoteUser =>
      CollectiveLoaders.canSeePrivateLocation({ remoteUser }).load(target.collective.id);

    it('grants access for a PROCESSING order created by the target', async () => {
      await fakeOrder({
        CreatedByUserId: target.id,
        FromCollectiveId: target.collective.id,
        CollectiveId: collective.id,
        status: OrderStatuses.PROCESSING,
      });
      expect(await canSeeLocation(hostAdmin)).to.be.true;
    });

    it('grants access when the target created the order for another account', async () => {
      const organization = await fakeOrganization({ admin: target });
      await fakeOrder({
        FromCollectiveId: organization.id,
        CreatedByUserId: target.id,
        CollectiveId: collective.id,
        status: OrderStatuses.PROCESSING,
      });
      expect(await canSeeLocation(hostAdmin)).to.be.true;
    });

    it('does not grant access based on the order from-collective alone', async () => {
      const otherUser = await fakeUser();
      await fakeOrder({
        FromCollectiveId: target.collective.id,
        CreatedByUserId: otherUser.id,
        CollectiveId: collective.id,
        status: OrderStatuses.PROCESSING,
      });
      expect(await canSeeLocation(hostAdmin)).to.be.false;
    });

    it('does not grant access for orders that are not PROCESSING', async () => {
      for (const status of [OrderStatuses.ACTIVE, OrderStatuses.DISPUTED, OrderStatuses.PENDING]) {
        await fakeOrder({
          FromCollectiveId: target.collective.id,
          CreatedByUserId: target.id,
          CollectiveId: collective.id,
          status,
        });
      }
      expect(await canSeeLocation(hostAdmin)).to.be.false;
    });

    it('does not grant access when the collective is hosted by another host', async () => {
      const otherHost = await fakeActiveHost();
      const otherCollective = await fakeCollective({ HostCollectiveId: otherHost.id });
      await fakeOrder({
        CreatedByUserId: target.id,
        CollectiveId: otherCollective.id,
        status: OrderStatuses.PROCESSING,
      });
      expect(await canSeeLocation(hostAdmin)).to.be.false;
    });

    it('does not grant access to collective admins', async () => {
      const collectiveAdmin = await fakeUser();
      await collective.addUserWithRole(collectiveAdmin, MemberRoles.ADMIN);
      await fakeOrder({
        FromCollectiveId: target.collective.id,
        CreatedByUserId: target.id,
        CollectiveId: collective.id,
        status: OrderStatuses.PROCESSING,
      });
      expect(await canSeeLocation(collectiveAdmin)).to.be.false;
    });

    it('does not grant access to host accountants', async () => {
      const accountant = await fakeUser();
      await host.addUserWithRole(accountant, MemberRoles.ACCOUNTANT);
      await fakeOrder({
        FromCollectiveId: target.collective.id,
        CreatedByUserId: target.id,
        CollectiveId: collective.id,
        status: OrderStatuses.PROCESSING,
      });
      expect(await canSeeLocation(accountant)).to.be.false;
    });

    it('does not grant access to random users', async () => {
      const randomUser = await fakeUser();
      await fakeOrder({
        FromCollectiveId: target.collective.id,
        CreatedByUserId: target.id,
        CollectiveId: collective.id,
        status: OrderStatuses.PROCESSING,
      });
      expect(await canSeeLocation(randomUser)).to.be.false;
    });
  });

  describe('transactionSummary', () => {
    let collectives: Collective[];
    const today = moment().utc().startOf('day').toDate();
    const lastWeek = moment().utc().subtract(8, 'days').toDate();

    before(async () => {
      const host = await fakeActiveHost();
      collectives = await multiple(fakeCollective, 3, {
        HostCollectiveId: host.id,
        approvedAt: moment().utc().subtract(10, 'days').toDate(),
      });
      await Promise.all(
        collectives.map(async c => {
          await fakeTransaction({
            CollectiveId: c.id,
            kind: TransactionKind.EXPENSE,
            amount: -1000,
            HostCollectiveId: host.id,
            createdAt: today,
          });
          await fakeTransaction({
            CollectiveId: c.id,
            kind: TransactionKind.CONTRIBUTION,
            amount: 1000,
            HostCollectiveId: host.id,
            createdAt: today,
          });
          await fakeTransaction({
            CollectiveId: c.id,
            kind: TransactionKind.HOST_FEE,
            amount: -100,
            HostCollectiveId: host.id,
            createdAt: today,
          });
        }),
      );
      await Promise.all(
        collectives.map(async c => {
          await fakeTransaction({
            CollectiveId: c.id,
            kind: TransactionKind.EXPENSE,
            amount: -2000,
            HostCollectiveId: host.id,
            createdAt: lastWeek,
          });
          await fakeTransaction({
            CollectiveId: c.id,
            kind: TransactionKind.CONTRIBUTION,
            amount: 1500,
            HostCollectiveId: host.id,
            createdAt: lastWeek,
          });
          await fakeTransaction({
            CollectiveId: c.id,
            kind: TransactionKind.HOST_FEE,
            amount: -150,
            HostCollectiveId: host.id,
            createdAt: lastWeek,
          });
        }),
      );
    });

    it('should return the financial summary for a collective', async () => {
      const request = makeRequest();
      const result = await request.loaders.Collective.stats.hostedAccountSummary.buildLoader().load(collectives[0].id);

      expect(result).to.containSubset({
        CollectiveId: collectives[0].id,
        hostCurrency: 'USD',
        expenseCount: 2,
        expenseTotal: 3000,
        expenseMaxValue: 2000,
        expenseDistinctPayee: 2,
        contributionCount: 2,
        contributionTotal: 2500,
        hostFeeTotal: 250,
        spentTotal: 3000,
      });
    });

    it('should return the financial summary for a collective since date', async () => {
      const request = makeRequest();
      const result = await request.loaders.Collective.stats.hostedAccountSummary
        .buildLoader({ dateFrom: moment().utc().subtract(4, 'days').toDate() })
        .load(collectives[0].id);

      expect(result).to.containSubset({
        CollectiveId: collectives[0].id,
        hostCurrency: 'USD',
        expenseCount: 1,
        expenseTotal: 1000,
        expenseMaxValue: 1000,
        expenseDistinctPayee: 1,
        contributionCount: 1,
        contributionTotal: 1000,
        hostFeeTotal: 100,
        spentTotal: 1000,
      });
    });
  });

  describe('canSeePrivateAccount', () => {
    let hostAdmin: User,
      otherHostAdmin: User,
      collectiveAdmin: User,
      otherCollectiveAdmin: User,
      collectiveAccountant: User,
      invitedAdmin: User,
      formerAdmin: User,
      formerInvitee: User,
      collectiveMember: User,
      siblingAdmin: User,
      userWithoutRole: User;
    let privateHost: Collective,
      privateCollective: Collective,
      siblingCollective: Collective,
      privateOrgWithAdminRole: Collective;

    const fakeUserWithPrivateProfile = () => fakeUser({}, { isPrivate: true });

    const canSee = async (remoteUser: User | null, account: User | Collective): Promise<boolean> => {
      await remoteUser?.populateRoles({ force: true });
      const accountId = account instanceof User ? account.CollectiveId : account.id;
      return makeRequest(remoteUser).loaders.Collective.canSeePrivateAccount.load(accountId);
    };

    before(async () => {
      [
        hostAdmin,
        otherHostAdmin,
        collectiveAdmin,
        otherCollectiveAdmin,
        collectiveAccountant,
        invitedAdmin,
        formerAdmin,
        formerInvitee,
        collectiveMember,
        siblingAdmin,
      ] = await multiple(fakeUserWithPrivateProfile, 10);
      userWithoutRole = await fakeUser();

      privateHost = await fakeActiveHost({ isPrivate: true });
      privateCollective = await fakeCollective({ HostCollectiveId: privateHost.id, isPrivate: true });
      siblingCollective = await fakeCollective({ HostCollectiveId: privateHost.id, isPrivate: true });
      privateOrgWithAdminRole = await fakeOrganization({ isPrivate: true });

      const addMember = (account: Collective, member: User | Collective, role: MemberRoles) =>
        fakeMember({
          CollectiveId: account.id,
          MemberCollectiveId: member instanceof User ? member.CollectiveId : member.id,
          role,
        });

      await addMember(privateHost, hostAdmin, MemberRoles.ADMIN);
      await addMember(privateHost, otherHostAdmin, MemberRoles.ADMIN);
      await addMember(privateCollective, collectiveAdmin, MemberRoles.ADMIN);
      await addMember(privateCollective, otherCollectiveAdmin, MemberRoles.ADMIN);
      await addMember(privateCollective, collectiveAccountant, MemberRoles.ACCOUNTANT);
      await addMember(privateCollective, collectiveMember, MemberRoles.MEMBER);
      await addMember(privateCollective, privateOrgWithAdminRole, MemberRoles.ADMIN);
      await addMember(siblingCollective, siblingAdmin, MemberRoles.ADMIN);

      const removedMembership = await addMember(privateCollective, formerAdmin, MemberRoles.ADMIN);
      await removedMembership.destroy();

      await fakeMemberInvitation({
        CollectiveId: privateCollective.id,
        MemberCollectiveId: invitedAdmin.CollectiveId,
        role: MemberRoles.ADMIN,
      });
      const removedInvitation = await fakeMemberInvitation({
        CollectiveId: privateCollective.id,
        MemberCollectiveId: formerInvitee.CollectiveId,
        role: MemberRoles.ADMIN,
      });
      await removedInvitation.destroy();
    });

    describe('teammates with a private profile', () => {
      it('admins of the same private host can see each other', async () => {
        expect(await canSee(hostAdmin, otherHostAdmin)).to.be.true;
        expect(await canSee(otherHostAdmin, hostAdmin)).to.be.true;
      });

      it('host admins can see the admins and accountants of a hosted private collective', async () => {
        expect(await canSee(hostAdmin, collectiveAdmin)).to.be.true;
        expect(await canSee(hostAdmin, collectiveAccountant)).to.be.true;
      });

      it('admins of the same private collective can see each other', async () => {
        expect(await canSee(collectiveAdmin, otherCollectiveAdmin)).to.be.true;
        expect(await canSee(otherCollectiveAdmin, collectiveAdmin)).to.be.true;
      });

      it('admins and accountants of the same private collective can see each other', async () => {
        expect(await canSee(collectiveAdmin, collectiveAccountant)).to.be.true;
        expect(await canSee(collectiveAccountant, collectiveAdmin)).to.be.true;
      });

      it('admins and accountants of a hosted collective can see the admins and accountants of its host', async () => {
        const hostAccountant = await fakeUserWithPrivateProfile();
        await fakeMember({
          CollectiveId: privateHost.id,
          MemberCollectiveId: hostAccountant.CollectiveId,
          role: MemberRoles.ACCOUNTANT,
        });

        expect(await canSee(collectiveAdmin, hostAdmin)).to.be.true;
        expect(await canSee(collectiveAccountant, otherHostAdmin)).to.be.true;
        expect(await canSee(siblingAdmin, hostAccountant)).to.be.true;
      });

      it('the team of the host is not visible before the host approves the collective, nor to its other members', async () => {
        const applicantAdmin = await fakeUser();
        const hostBacker = await fakeUser();
        await fakeCollective({
          HostCollectiveId: privateHost.id,
          isPrivate: true,
          approvedAt: null,
          isActive: false,
          admin: applicantAdmin,
        });
        await fakeMember({
          CollectiveId: privateHost.id,
          MemberCollectiveId: hostBacker.CollectiveId,
          role: MemberRoles.BACKER,
        });

        expect(await canSee(applicantAdmin, hostAdmin)).to.be.false;
        expect(await canSee(collectiveMember, hostAdmin)).to.be.false;
        expect(await canSee(collectiveAdmin, hostBacker)).to.be.true; // Public profile
      });

      it('people invited to the team of the host are not visible to the admins of its hosted collectives', async () => {
        const invitedHostAdmin = await fakeUserWithPrivateProfile();
        await fakeMemberInvitation({
          CollectiveId: privateHost.id,
          MemberCollectiveId: invitedHostAdmin.CollectiveId,
          role: MemberRoles.ADMIN,
        });

        expect(await canSee(hostAdmin, invitedHostAdmin)).to.be.true;
        expect(await canSee(collectiveAdmin, invitedHostAdmin)).to.be.false;
      });

      it('admins of a private collective can see the people invited as admin', async () => {
        expect(await canSee(collectiveAdmin, invitedAdmin)).to.be.true;
      });

      it('people invited to a public account are not visible to its admins before they accept', async () => {
        const publicCollectiveAdmin = await fakeUser();
        const publicCollective = await fakeCollective({ admin: publicCollectiveAdmin });
        const invitee = await fakeUserWithPrivateProfile();
        const invitation = await fakeMemberInvitation({
          CollectiveId: publicCollective.id,
          MemberCollectiveId: invitee.CollectiveId,
          role: MemberRoles.ADMIN,
        });
        expect(await canSee(publicCollectiveAdmin, invitee)).to.be.false;

        // Once accepted, they are teammates
        await invitation.accept();
        expect(await canSee(publicCollectiveAdmin, invitee)).to.be.true;
      });

      it('admins of a private collective can see the admins of its projects', async () => {
        const projectAdmin = await fakeUserWithPrivateProfile();
        const project = await fakeCollective({
          type: CollectiveType.PROJECT,
          ParentCollectiveId: privateCollective.id,
          HostCollectiveId: privateHost.id,
          isPrivate: true,
        });
        await fakeMember({
          CollectiveId: project.id,
          MemberCollectiveId: projectAdmin.CollectiveId,
          role: MemberRoles.ADMIN,
        });

        expect(await canSee(collectiveAdmin, projectAdmin)).to.be.true;
        expect(await canSee(siblingAdmin, projectAdmin)).to.be.false;
      });

      it('checks all the profiles of a batch with the same number of queries as a single one', async () => {
        await collectiveAdmin.populateRoles({ force: true });
        const countQueries = async (accounts: Array<User | Collective>) => {
          const loader = makeRequest(collectiveAdmin).loaders.Collective.canSeePrivateAccount;
          const querySpy = sinon.spy(sequelize, 'query');
          try {
            const results = await loader.loadMany(accounts.map(a => (a instanceof User ? a.CollectiveId : a.id)));
            return { results, nbQueries: querySpy.callCount };
          } finally {
            querySpy.restore();
          }
        };

        const single = await countQueries([otherCollectiveAdmin]);
        const batch = await countQueries([
          otherCollectiveAdmin,
          collectiveAccountant,
          invitedAdmin,
          hostAdmin,
          siblingAdmin,
          privateCollective,
          siblingCollective,
          userWithoutRole,
        ]);

        expect(single.results).to.deep.eq([true]);
        expect(batch.results).to.deep.eq([true, true, true, true, false, true, false, true]);
        expect(batch.nbQueries).to.eq(single.nbQueries);
      });
    });

    describe('private profiles that stay hidden', () => {
      it('admins of a collective cannot see the admins of another collective with the same host', async () => {
        expect(await canSee(collectiveAdmin, siblingAdmin)).to.be.false;
        expect(await canSee(siblingAdmin, collectiveAdmin)).to.be.false;
        expect(await canSee(siblingAdmin, collectiveAccountant)).to.be.false;
        expect(await canSee(siblingAdmin, invitedAdmin)).to.be.false;
      });

      it('users without any role and unauthenticated users cannot see them', async () => {
        for (const remoteUser of [userWithoutRole, null]) {
          for (const account of [hostAdmin, collectiveAdmin, collectiveAccountant, invitedAdmin]) {
            expect(await canSee(remoteUser, account)).to.be.false;
          }
        }
      });

      it('people who are only invited cannot see the team', async () => {
        expect(await canSee(invitedAdmin, collectiveAdmin)).to.be.false;
      });

      it('a removed membership does not count', async () => {
        expect(await canSee(formerAdmin, collectiveAdmin)).to.be.false;
        expect(await canSee(collectiveAdmin, formerAdmin)).to.be.false;
        expect(await canSee(hostAdmin, formerAdmin)).to.be.false;
      });

      it('a removed invitation does not count', async () => {
        expect(await canSee(collectiveAdmin, formerInvitee)).to.be.false;
        expect(await canSee(hostAdmin, formerInvitee)).to.be.false;
      });

      it('roles other than admin and accountant do not count', async () => {
        expect(await canSee(collectiveAdmin, collectiveMember)).to.be.false;
        expect(await canSee(collectiveMember, collectiveAdmin)).to.be.false;
        expect(await canSee(hostAdmin, collectiveMember)).to.be.false;
      });

      it('people can always see their own private profile', async () => {
        for (const user of [hostAdmin, collectiveAdmin, invitedAdmin, formerAdmin, collectiveMember]) {
          expect(await canSee(user, user)).to.be.true;
        }
      });
    });

    describe('private organizations and collectives', () => {
      it('are visible to their admins, their accountants and the admins of their host', async () => {
        for (const remoteUser of [collectiveAdmin, collectiveAccountant, hostAdmin]) {
          expect(await canSee(remoteUser, privateCollective)).to.be.true;
        }
        expect(await canSee(hostAdmin, privateHost)).to.be.true;
        expect(await canSee(hostAdmin, siblingCollective)).to.be.true;
      });

      it('a private host is visible to the admins of its hosted collectives', async () => {
        expect(await canSee(collectiveAdmin, privateHost)).to.be.true;
        expect(await canSee(siblingAdmin, privateHost)).to.be.true;
      });

      it('are visible to the people invited as admin', async () => {
        expect(await canSee(invitedAdmin, privateCollective)).to.be.true;
        expect(await canSee(invitedAdmin, privateHost)).to.be.false;
      });

      it('are hidden from the admins of other collectives with the same host', async () => {
        expect(await canSee(collectiveAdmin, siblingCollective)).to.be.false;
        expect(await canSee(siblingAdmin, privateCollective)).to.be.false;
      });

      it('are hidden from former admins, other roles, users without any role and unauthenticated users', async () => {
        for (const remoteUser of [formerAdmin, formerInvitee, collectiveMember, userWithoutRole, null]) {
          for (const account of [privateHost, privateCollective, siblingCollective]) {
            expect(await canSee(remoteUser, account)).to.be.false;
          }
        }
      });

      it('an admin role on another account does not make a private organization visible', async () => {
        for (const remoteUser of [collectiveAdmin, collectiveAccountant, hostAdmin, siblingAdmin, userWithoutRole]) {
          expect(await canSee(remoteUser, privateOrgWithAdminRole)).to.be.false;
        }
      });
    });

    it('public accounts are visible to everyone', async () => {
      const publicCollective = await fakeCollective();
      for (const remoteUser of [collectiveAdmin, userWithoutRole, null]) {
        expect(await canSee(remoteUser, publicCollective)).to.be.true;
        expect(await canSee(remoteUser, userWithoutRole)).to.be.true;
      }
    });
  });
});
