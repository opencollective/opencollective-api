import { expect } from 'chai';
import { QueryTypes } from 'sequelize';

// @ts-expect-error - migration uses module.exports interop
import migration from '../../migrations/20261207120000-link-users-to-individual-profiles'; // eslint-disable-line import/default
import { CollectiveType, PLACEHOLDER_USER_NAME } from '../../server/constants/collectives';
import { PAYMENT_METHOD_SERVICE } from '../../server/constants/paymentMethods';
import roles from '../../server/constants/roles';
import models, { sequelize } from '../../server/models';
import type User from '../../server/models/User';
import {
  fakeCollective,
  fakeConnectedAccount,
  fakeExpense,
  fakeIncognitoProfile,
  fakeMember,
  fakeOrder,
  fakeOrganization,
  fakePaymentMethod,
  fakePayoutMethod,
  fakeTransaction,
  fakeUser,
} from '../test-helpers/fake-data';
import { resetTestDB } from '../utils';

const MIGRATION_NAME = '20261207120000-link-users-to-individual-profiles';

/** Links a user to an account without going through the model (which now rejects it), like the legacy data */
const linkUserInDB = (user: User, CollectiveId: number) =>
  sequelize.query(`UPDATE "Users" SET "CollectiveId" = :CollectiveId WHERE id = :id`, {
    replacements: { CollectiveId, id: user.id },
  });

const loadUser = (id: number) => models.User.findByPk(id, { paranoid: false });

describe(`migrations/${MIGRATION_NAME}`, () => {
  beforeEach(resetTestDB);

  const setup = async () => {
    // Active user linked to an active organization, with an incognito profile
    const activeUser = await fakeUser();
    const organization = await fakeOrganization();
    await linkUserInDB(activeUser, organization.id);
    await activeUser.reload();
    const incognitoProfile = await fakeIncognitoProfile(activeUser); // Linked to the organization, like in prod
    const collective = await fakeCollective();
    const orgMembership = await fakeMember({
      CollectiveId: collective.id,
      MemberCollectiveId: organization.id,
      role: roles.BACKER,
    });
    const orgPaymentMethod = await fakePaymentMethod({
      CollectiveId: organization.id,
      service: PAYMENT_METHOD_SERVICE.STRIPE,
    });
    const orgExpense = await fakeExpense({ FromCollectiveId: organization.id, CollectiveId: collective.id });
    const orgPayoutMethod = await fakePayoutMethod({ CollectiveId: organization.id });
    const orgConnectedAccount = await fakeConnectedAccount({ CollectiveId: organization.id });
    const orgOrder = await fakeOrder({ FromCollectiveId: organization.id, CollectiveId: collective.id });
    const orgTransaction = await fakeTransaction({ FromCollectiveId: organization.id, CollectiveId: collective.id });

    // Soft-deleted user linked to an organization
    const deletedUser = await fakeUser();
    const deletedUserOrganization = await fakeOrganization();
    await linkUserInDB(deletedUser, deletedUserOrganization.id);
    await deletedUser.reload();
    await deletedUser.destroy();

    // Active user linked to a deleted organization
    const userWithDeletedOrg = await fakeUser();
    const deletedOrganization = await fakeOrganization();
    await linkUserInDB(userWithDeletedOrg, deletedOrganization.id);
    await deletedOrganization.destroy();

    // Regular user, not to be touched
    const regularUser = await fakeUser();

    return {
      activeUser,
      organization,
      incognitoProfile,
      orgMembership,
      orgPaymentMethod,
      orgExpense,
      orgPayoutMethod,
      orgConnectedAccount,
      orgOrder,
      orgTransaction,
      deletedUser,
      deletedUserOrganization,
      userWithDeletedOrg,
      deletedOrganization,
      regularUser,
    };
  };

  const countUsersLinkedToNonUserAccounts = async () => {
    const [{ count }] = await sequelize.query<{ count: number }>(
      `SELECT COUNT(*)::integer AS count FROM "Users" u JOIN "Collectives" c ON u."CollectiveId" = c.id WHERE c.type <> 'USER'`,
      { type: QueryTypes.SELECT },
    );
    return count;
  };

  it('links users to a new individual profile, keeping their access to the organization and incognito profile', async () => {
    const data = await setup();
    expect(await countUsersLinkedToNonUserAccounts()).to.eq(3);

    await migration.up(sequelize.getQueryInterface());
    expect(await countUsersLinkedToNonUserAccounts()).to.eq(0);

    // Active user: new profile, like `User.createCollective`
    const user = await loadUser(data.activeUser.id);
    expect(user.CollectiveId).to.not.eq(data.organization.id);
    const profile = await models.Collective.findByPk(user.CollectiveId);
    expect(profile.type).to.eq(CollectiveType.USER);
    expect(profile.name).to.eq(PLACEHOLDER_USER_NAME);
    expect(profile.slug).to.match(/^user-[0-9a-f]{8}$/);
    expect(profile.isActive).to.be.false;
    expect(profile.CreatedByUserId).to.eq(user.id);
    expect(profile.data).to.deep.include({
      UserId: user.id,
      requiresProfileCompletion: true,
      migratedFromCollectiveId: data.organization.id,
    });
    expect(profile.publicId).to.exist;

    // Still admin of the organization, through a membership
    await user.populateRoles({ force: true });
    expect(user.isAdmin(data.organization.id)).to.be.true;
    const adminMember = await models.Member.findOne({
      where: { CollectiveId: data.organization.id, MemberCollectiveId: profile.id, role: roles.ADMIN },
    });
    expect(adminMember).to.exist;
    expect(adminMember.CreatedByUserId).to.eq(user.id);

    // Still has their incognito profile
    const incognitoProfile = await user.getIncognitoProfile();
    expect(incognitoProfile?.id).to.eq(data.incognitoProfile.id);
    expect(incognitoProfile.data['UserCollectiveId']).to.eq(profile.id);
    expect(await profile.getIncognitoProfile()).to.exist;

    // The organization keeps everything else
    const organization = await models.Collective.findByPk(data.organization.id);
    expect(organization.type).to.eq(CollectiveType.ORGANIZATION);
    expect(organization.deletedAt).to.be.null;
    await data.orgMembership.reload();
    expect(data.orgMembership.MemberCollectiveId).to.eq(data.organization.id);
    await data.orgPaymentMethod.reload();
    expect(data.orgPaymentMethod.CollectiveId).to.eq(data.organization.id);
    await data.orgExpense.reload();
    expect(data.orgExpense.FromCollectiveId).to.eq(data.organization.id);
    await data.orgPayoutMethod.reload();
    expect(data.orgPayoutMethod.CollectiveId).to.eq(data.organization.id);
    await data.orgConnectedAccount.reload();
    expect(data.orgConnectedAccount.CollectiveId).to.eq(data.organization.id);
    await data.orgOrder.reload();
    expect(data.orgOrder.FromCollectiveId).to.eq(data.organization.id);
    await data.orgTransaction.reload();
    expect(data.orgTransaction.FromCollectiveId).to.eq(data.organization.id);

    // Deleting the user now deletes their profile, not the organization
    await user.safeDestroy();
    await organization.reload();
    expect(organization.deletedAt).to.be.null;
    await profile.reload({ paranoid: false });
    expect(profile.deletedAt).to.not.be.null;
  });

  it('creates a deleted profile without admin membership for deleted users', async () => {
    const data = await setup();
    await migration.up(sequelize.getQueryInterface());

    const user = await loadUser(data.deletedUser.id);
    expect(user.deletedAt).to.not.be.null;
    const profile = await models.Collective.findByPk(user.CollectiveId, { paranoid: false });
    expect(profile.type).to.eq(CollectiveType.USER);
    expect(profile.deletedAt).to.not.be.null;
    expect(profile.data['migratedFromCollectiveId']).to.eq(data.deletedUserOrganization.id);
    expect(await models.Member.count({ where: { MemberCollectiveId: profile.id }, paranoid: false })).to.eq(0);
  });

  it('creates a profile without admin membership for users linked to a deleted organization', async () => {
    const data = await setup();
    await migration.up(sequelize.getQueryInterface());

    const user = await loadUser(data.userWithDeletedOrg.id);
    const profile = await models.Collective.findByPk(user.CollectiveId);
    expect(profile.type).to.eq(CollectiveType.USER);
    expect(profile.deletedAt).to.be.null;
    expect(await models.Member.count({ where: { MemberCollectiveId: profile.id }, paranoid: false })).to.eq(0);
  });

  it('does not touch users linked to an individual profile', async () => {
    const data = await setup();
    await migration.up(sequelize.getQueryInterface());

    const user = await loadUser(data.regularUser.id);
    expect(user.CollectiveId).to.eq(data.regularUser.CollectiveId);
  });

  it('does not give a sole linked user the incognito profile of another user', async () => {
    const organization = await fakeOrganization();
    const user = await fakeUser();
    await linkUserInDB(user, organization.id);
    const otherUser = await fakeUser();
    const otherIncognito = await fakeCollective({
      type: CollectiveType.USER,
      isIncognito: true,
      HostCollectiveId: null,
      CreatedByUserId: user.id, // Not the owner: `data.UserId` takes precedence
      data: { UserId: otherUser.id, UserCollectiveId: organization.id },
    });
    await fakeMember({ CollectiveId: otherIncognito.id, MemberCollectiveId: organization.id, role: roles.ADMIN });
    // Legacy profile that names no user: it goes to the sole linked user
    const ownerlessIncognito = await fakeCollective({
      type: CollectiveType.USER,
      isIncognito: true,
      HostCollectiveId: null,
      CreatedByUserId: otherUser.id,
      data: {},
    });
    await fakeMember({ CollectiveId: ownerlessIncognito.id, MemberCollectiveId: organization.id, role: roles.ADMIN });

    await migration.up(sequelize.getQueryInterface());
    const migratedUser = await loadUser(user.id);
    const otherMember = await models.Member.findOne({ where: { CollectiveId: otherIncognito.id, role: roles.ADMIN } });
    expect(otherMember.MemberCollectiveId).to.eq(organization.id);
    await otherIncognito.reload();
    expect(otherIncognito.data['UserCollectiveId']).to.eq(organization.id);
    const ownerlessMember = await models.Member.findOne({
      where: { CollectiveId: ownerlessIncognito.id, role: roles.ADMIN },
    });
    expect(ownerlessMember.MemberCollectiveId).to.eq(migratedUser.CollectiveId);
  });

  it('only moves the incognito profiles of each user when several users are linked to the same account', async () => {
    const organization = await fakeOrganization();
    const [user1, user2] = [await fakeUser(), await fakeUser()];
    for (const user of [user1, user2]) {
      await linkUserInDB(user, organization.id);
      await user.reload();
    }
    const user2Incognito = await fakeIncognitoProfile(user2);
    // Legacy incognito profile without `data.UserId`: matched on `CreatedByUserId`
    const user1Incognito = await fakeIncognitoProfile(user1);
    await sequelize.query(`UPDATE "Collectives" SET data = data - 'UserId' - 'UserCollectiveId' WHERE id = :id`, {
      replacements: { id: user1Incognito.id },
    });

    // Incognito profile of someone else (not linked to the organization anymore): must not go to any of them
    const otherUser = await fakeUser();
    const otherIncognito = await fakeCollective({
      type: CollectiveType.USER,
      isIncognito: true,
      HostCollectiveId: null,
      CreatedByUserId: otherUser.id,
      data: { UserId: otherUser.id, UserCollectiveId: organization.id },
    });
    await fakeMember({ CollectiveId: otherIncognito.id, MemberCollectiveId: organization.id, role: roles.ADMIN });

    await migration.up(sequelize.getQueryInterface());
    const otherIncognitoMember = await models.Member.findOne({
      where: { CollectiveId: otherIncognito.id, role: roles.ADMIN },
    });
    expect(otherIncognitoMember.MemberCollectiveId).to.eq(organization.id);
    const [migratedUser1, migratedUser2] = [await loadUser(user1.id), await loadUser(user2.id)];
    expect(migratedUser1.CollectiveId).to.not.eq(migratedUser2.CollectiveId);
    expect((await migratedUser1.getIncognitoProfile())?.id).to.eq(user1Incognito.id);
    expect((await migratedUser2.getIncognitoProfile())?.id).to.eq(user2Incognito.id);
    for (const user of [migratedUser1, migratedUser2]) {
      await user.populateRoles({ force: true });
      expect(user.isAdmin(organization.id)).to.be.true;
    }

    // `down` restores the incognito profile that had no `UserCollectiveId`
    await migration.down(sequelize.getQueryInterface());
    await user1Incognito.reload();
    expect(user1Incognito.data).to.not.have.property('UserCollectiveId');
    await user2Incognito.reload();
    expect(user2Incognito.data['UserCollectiveId']).to.eq(organization.id);
    expect((await loadUser(user1.id)).CollectiveId).to.eq(organization.id);
    expect((await loadUser(user2.id)).CollectiveId).to.eq(organization.id);
  });

  it('is idempotent', async () => {
    await setup();
    await migration.up(sequelize.getQueryInterface());
    const countAll = () =>
      Promise.all([
        models.Collective.count({ paranoid: false }),
        models.Member.count({ paranoid: false }),
        sequelize.query(`SELECT id, "CollectiveId" FROM "Users" ORDER BY id`, { type: QueryTypes.SELECT }),
      ]);
    const before = await countAll();
    await migration.up(sequelize.getQueryInterface());
    expect(await countAll()).to.deep.eq(before);
  });

  it('down leaves alone profiles that were used since', async () => {
    const data = await setup();
    await migration.up(sequelize.getQueryInterface());
    const user = await loadUser(data.activeUser.id);
    const profileId = user.CollectiveId;
    const otherCollective = await fakeCollective();
    const membership = await fakeMember({
      CollectiveId: otherCollective.id,
      MemberCollectiveId: profileId,
      role: roles.BACKER,
    });
    const payoutMethod = await fakePayoutMethod({ CollectiveId: profileId });

    await migration.down(sequelize.getQueryInterface());

    // Nothing changed for this user
    expect((await loadUser(user.id)).CollectiveId).to.eq(profileId);
    expect(await models.Collective.findByPk(profileId)).to.exist;
    await membership.reload();
    expect(membership.MemberCollectiveId).to.eq(profileId);
    await payoutMethod.reload();
    expect(payoutMethod.CollectiveId).to.eq(profileId);
    await user.populateRoles({ force: true });
    expect(user.isAdmin(data.organization.id)).to.be.true;
    expect((await user.getIncognitoProfile())?.id).to.eq(data.incognitoProfile.id);

    // The other users were reverted
    expect((await loadUser(data.deletedUser.id)).CollectiveId).to.eq(data.deletedUserOrganization.id);
    expect((await loadUser(data.userWithDeletedOrg.id)).CollectiveId).to.eq(data.deletedOrganization.id);
  });

  it('down does not touch a profile whose data was copied to another account', async () => {
    const data = await setup();
    await migration.up(sequelize.getQueryInterface());
    const profileId = (await loadUser(data.activeUser.id)).CollectiveId;
    // Like `editAccountType`, which copies the profile (data included) and links the user to the copy
    const profile = await models.Collective.findByPk(profileId);
    const copy = await fakeCollective({ type: CollectiveType.USER, HostCollectiveId: null, data: profile.data });
    await linkUserInDB(data.activeUser, copy.id);

    await migration.down(sequelize.getQueryInterface());
    expect((await loadUser(data.activeUser.id)).CollectiveId).to.eq(copy.id);
    expect(await models.Collective.findByPk(copy.id)).to.exist;
  });

  it('down reverts every step', async () => {
    const data = await setup();
    const collectivesCount = await models.Collective.count({ paranoid: false });
    const membersCount = await models.Member.count({ paranoid: false });

    await migration.up(sequelize.getQueryInterface());
    const profileId = (await loadUser(data.activeUser.id)).CollectiveId;
    await migration.down(sequelize.getQueryInterface());

    expect(await countUsersLinkedToNonUserAccounts()).to.eq(3);
    expect((await loadUser(data.activeUser.id)).CollectiveId).to.eq(data.organization.id);
    expect((await loadUser(data.deletedUser.id)).CollectiveId).to.eq(data.deletedUserOrganization.id);
    expect((await loadUser(data.userWithDeletedOrg.id)).CollectiveId).to.eq(data.deletedOrganization.id);
    expect(await models.Collective.findByPk(profileId, { paranoid: false })).to.be.null;
    expect(await models.Collective.count({ paranoid: false })).to.eq(collectivesCount);
    expect(await models.Member.count({ paranoid: false })).to.eq(membersCount);

    const incognitoProfile = await models.Collective.findByPk(data.incognitoProfile.id);
    expect(incognitoProfile.data['UserCollectiveId']).to.eq(data.organization.id);
    const incognitoMember = await models.Member.findOne({
      where: { CollectiveId: data.incognitoProfile.id, role: roles.ADMIN },
    });
    expect(incognitoMember.MemberCollectiveId).to.eq(data.organization.id);
  });
});
