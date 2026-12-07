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
  fakeExpense,
  fakeIncognitoProfile,
  fakeMember,
  fakeOrganization,
  fakePaymentMethod,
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

  it('is idempotent', async () => {
    await setup();
    await migration.up(sequelize.getQueryInterface());
    const count = await models.Collective.count({ paranoid: false });
    await migration.up(sequelize.getQueryInterface());
    expect(await models.Collective.count({ paranoid: false })).to.eq(count);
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
