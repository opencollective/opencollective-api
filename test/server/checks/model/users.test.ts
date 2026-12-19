import { expect } from 'chai';
import { QueryTypes } from 'sequelize';

import { checkAtMostOneIncognitoProfilePerUser, checkUsersLinkedToUserProfiles } from '../../../../checks/model/users';
import { sequelize } from '../../../../server/models';
import { fakeIncognitoProfile, fakeOrganization, fakeUser } from '../../../test-helpers/fake-data';
import { resetTestDB } from '../../../utils';

describe('checks/model/users: checkAtMostOneIncognitoProfilePerUser', () => {
  beforeEach(async () => {
    await resetTestDB();
  });

  async function countIncognitoProfilesForUserCollective(collectiveId: number): Promise<number> {
    const rows = await sequelize.query<{ count: string }>(
      `
       SELECT COUNT(DISTINCT ic."id")::text AS count
       FROM "Members" m
       INNER JOIN "Collectives" ic ON ic."id" = m."CollectiveId"
         AND ic."deletedAt" IS NULL
         AND ic."type" = 'USER'
         AND ic."isIncognito" IS TRUE
       WHERE m."MemberCollectiveId" = :collectiveId
         AND m."role" = 'ADMIN'
         AND m."deletedAt" IS NULL
      `,
      {
        replacements: { collectiveId },
        type: QueryTypes.SELECT,
        raw: true,
      },
    );
    return parseInt(rows[0].count, 10);
  }

  it('does not throw when the user has at most one incognito profile', async () => {
    const user = await fakeUser();
    await fakeIncognitoProfile(user);

    await expect(checkAtMostOneIncognitoProfilePerUser({ fix: false })).to.be.fulfilled;
  });

  it('does not throw when the user has no incognito profile', async () => {
    await fakeUser();

    await expect(checkAtMostOneIncognitoProfilePerUser({ fix: false })).to.be.fulfilled;
  });

  it('throws when the user has more than one incognito profile', async () => {
    const user = await fakeUser();
    await fakeIncognitoProfile(user);
    await fakeIncognitoProfile(user);

    expect(await countIncognitoProfilesForUserCollective(user.CollectiveId)).to.eq(2);

    await expect(checkAtMostOneIncognitoProfilePerUser({ fix: false })).to.be.rejectedWith(
      /more than one incognito profile/,
    );
  });

  it('merges duplicate incognito profiles when fix is enabled', async () => {
    const user = await fakeUser();
    await fakeIncognitoProfile(user);
    await fakeIncognitoProfile(user);

    expect(await countIncognitoProfilesForUserCollective(user.CollectiveId)).to.eq(2);

    await checkAtMostOneIncognitoProfilePerUser({ fix: true });

    expect(await countIncognitoProfilesForUserCollective(user.CollectiveId)).to.eq(1);

    await expect(checkAtMostOneIncognitoProfilePerUser({ fix: false })).to.be.fulfilled;
  });
});

describe('checks/model/users: checkUsersLinkedToUserProfiles', () => {
  beforeEach(async () => {
    await resetTestDB();
  });

  // The User model rejects non-USER links, so we use raw SQL to reproduce legacy data
  const linkUserToCollective = (userId: number, collectiveId: number, { deleteUser = false } = {}) =>
    sequelize.query(
      `UPDATE "Users" SET "CollectiveId" = :collectiveId ${deleteUser ? ', "deletedAt" = NOW()' : ''} WHERE id = :userId`,
      { replacements: { userId, collectiveId } },
    );

  it('does not throw when all users are linked to a USER profile', async () => {
    await fakeUser();
    await fakeUser();

    await expect(checkUsersLinkedToUserProfiles()).to.be.fulfilled;
  });

  it('throws when a user is linked to an organization', async () => {
    await fakeUser();
    const user = await fakeUser();
    const org = await fakeOrganization();
    await linkUserToCollective(user.id, org.id);

    await expect(checkUsersLinkedToUserProfiles()).to.be.rejectedWith(
      `Users must be linked to a USER profile (no auto fix): User #${user.id} -> ORGANIZATION #${org.id}`,
    );
  });

  it('throws when a soft-deleted user is linked to an organization', async () => {
    const user = await fakeUser();
    const org = await fakeOrganization();
    await linkUserToCollective(user.id, org.id, { deleteUser: true });

    await expect(checkUsersLinkedToUserProfiles()).to.be.rejectedWith(/Users must be linked to a USER profile/);
  });
});
