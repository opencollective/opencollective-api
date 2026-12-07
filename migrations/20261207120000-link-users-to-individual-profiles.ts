'use strict';

import { type QueryInterface, QueryTypes, type Transaction } from 'sequelize';
import { v4 as uuid } from 'uuid';

import { PLACEHOLDER_USER_NAME } from '../server/constants/collectives';
import logger from '../server/lib/logger';

/**
 * A few legacy `Users` rows have their `CollectiveId` pointing to an account that is not a `USER` profile
 * (an organization). The code assumes it is the user's individual profile: `hasRole`/`isAdmin`/`isMember` give
 * admin access to `user.CollectiveId`, `safeDestroy` deletes it, `Activity.individual` returns it as an
 * `Individual`, etc.
 *
 * For each of these users (in its own transaction), this migration:
 * - creates a new `USER` profile, like `User.createCollective` does (placeholder name, `user-…` slug,
 *   `isActive = false`, `CreatedByUserId` and `data.UserId` set to the user). It is soft-deleted if the user is.
 * - if neither the user nor the organization is deleted, makes the new profile an `ADMIN` of the organization,
 *   so the user keeps the access they had through the direct link
 * - moves the `ADMIN` memberships the organization holds on incognito profiles to the new profile and updates
 *   their `data.UserCollectiveId`, so the user keeps their incognito profile
 * - links the user to the new profile
 *
 * Nothing else is moved: the organization keeps its payment methods, payout methods, connected accounts,
 * memberships, orders, expenses and transactions.
 *
 * What was done is recorded in the new profile's `data` (`migratedFromCollectiveId`, `migratedAdminMemberId`,
 * `migratedIncognitoMemberships`), which `down` uses to reverse every step.
 */

type LinkedUser = {
  id: number;
  CollectiveId: number;
  userDeletedAt: Date | null;
  collectiveDeletedAt: Date | null;
};

type MigratedIncognitoMembership = {
  /** `Members.id` of the ADMIN membership */
  MemberId: number;
  /** The incognito profile */
  CollectiveId: number;
  /** `data.UserCollectiveId` of the incognito profile before the migration */
  previousUserCollectiveId: number | null;
};

type MigratedProfile = {
  id: number;
  data: {
    migratedFromCollectiveId: number;
    migratedAdminMemberId?: number | null;
    migratedIncognitoMemberships?: MigratedIncognitoMembership[];
  };
};

const generateSlug = async (sequelize: QueryInterface['sequelize'], transaction: Transaction): Promise<string> => {
  // Same format as `Collective.generateSlug(null)`
  for (let i = 0; i < 10; i++) {
    const slug = `user-${uuid().split('-')[0]}`;
    const [existing] = await sequelize.query(`SELECT id FROM "Collectives" WHERE slug = :slug`, {
      type: QueryTypes.SELECT,
      replacements: { slug },
      transaction,
    });
    if (!existing) {
      return slug;
    }
  }

  throw new Error('Could not generate a unique slug');
};

const migrateUser = async (sequelize: QueryInterface['sequelize'], user: LinkedUser, transaction: Transaction) => {
  const orgId = user.CollectiveId;

  // 1. New individual profile, like `User.createCollective`
  const slug = await generateSlug(sequelize, transaction);
  const [[profile]] = (await sequelize.query(
    `
    INSERT INTO "Collectives" (
      "type", "name", "slug", "isActive", "CreatedByUserId", "data", "createdAt", "updatedAt", "deletedAt"
    ) VALUES (
      'USER', :name, :slug, FALSE, :userId,
      jsonb_build_object('requiresProfileCompletion', TRUE, 'UserId', :userId, 'migratedFromCollectiveId', :orgId),
      NOW(), NOW(), :deletedAt
    )
    RETURNING id
  `,
    {
      replacements: {
        name: PLACEHOLDER_USER_NAME,
        slug,
        userId: user.id,
        orgId,
        deletedAt: user.userDeletedAt,
      },
      transaction,
    },
  )) as [Array<{ id: number }>, unknown];

  // 2. Keep the admin access the user had through the direct link
  let adminMemberId: number | null = null;
  if (!user.userDeletedAt && !user.collectiveDeletedAt) {
    const [[member]] = (await sequelize.query(
      `
      INSERT INTO "Members" ("CollectiveId", "MemberCollectiveId", "role", "CreatedByUserId", "since", "createdAt", "updatedAt")
      VALUES (:orgId, :profileId, 'ADMIN', :userId, NOW(), NOW(), NOW())
      RETURNING id
    `,
      { replacements: { orgId, profileId: profile.id, userId: user.id }, transaction },
    )) as [Array<{ id: number }>, unknown];
    adminMemberId = member.id;
  }

  // 3. Move the incognito profile(s) over to the new profile
  const incognitoMemberships = await sequelize.query<MigratedIncognitoMembership>(
    `
    SELECT m.id AS "MemberId", m."CollectiveId", (ic.data ->> 'UserCollectiveId')::integer AS "previousUserCollectiveId"
    FROM "Members" m
    INNER JOIN "Collectives" ic ON ic.id = m."CollectiveId"
    WHERE m."MemberCollectiveId" = :orgId
      AND m.role = 'ADMIN'
      AND ic.type = 'USER'
      AND ic."isIncognito" IS TRUE
    ORDER BY m.id
    FOR UPDATE OF m, ic
  `,
    { type: QueryTypes.SELECT, replacements: { orgId }, transaction },
  );

  if (incognitoMemberships.length > 0) {
    await sequelize.query(
      `UPDATE "Members" SET "MemberCollectiveId" = :profileId, "updatedAt" = NOW() WHERE id IN (:memberIds)`,
      {
        replacements: { profileId: profile.id, memberIds: incognitoMemberships.map(m => m.MemberId) },
        transaction,
      },
    );
    await sequelize.query(
      `
      UPDATE "Collectives"
      SET data = COALESCE(data, '{}'::jsonb) || jsonb_build_object('UserCollectiveId', :profileId), "updatedAt" = NOW()
      WHERE id IN (:incognitoIds)
    `,
      {
        replacements: { profileId: profile.id, incognitoIds: incognitoMemberships.map(m => m.CollectiveId) },
        transaction,
      },
    );
  }

  // 4. Link the user to the new profile
  await sequelize.query(`UPDATE "Users" SET "CollectiveId" = :profileId, "updatedAt" = NOW() WHERE id = :userId`, {
    replacements: { profileId: profile.id, userId: user.id },
    transaction,
  });

  // 5. Record what was done, for `down`
  await sequelize.query(
    `
    UPDATE "Collectives"
    SET data = data || jsonb_build_object(
      'migratedAdminMemberId', CAST(:adminMemberId AS integer),
      'migratedIncognitoMemberships', CAST(:incognitoMemberships AS jsonb)
    )
    WHERE id = :profileId
  `,
    {
      replacements: {
        profileId: profile.id,
        adminMemberId,
        incognitoMemberships: JSON.stringify(incognitoMemberships),
      },
      transaction,
    },
  );

  logger.info(
    `Linked user #${user.id} to new profile #${profile.id} (was #${orgId}, admin member: ${adminMemberId ?? 'none'}, incognito memberships moved: ${incognitoMemberships.length})`,
  );
};

const unmigrateProfile = async (
  sequelize: QueryInterface['sequelize'],
  profile: MigratedProfile,
  transaction: Transaction,
) => {
  const orgId = profile.data.migratedFromCollectiveId;

  await sequelize.query(`UPDATE "Users" SET "CollectiveId" = :orgId, "updatedAt" = NOW() WHERE "CollectiveId" = :id`, {
    replacements: { orgId, id: profile.id },
    transaction,
  });

  for (const membership of profile.data.migratedIncognitoMemberships || []) {
    await sequelize.query(
      `UPDATE "Members" SET "MemberCollectiveId" = :orgId, "updatedAt" = NOW() WHERE id = :memberId AND "MemberCollectiveId" = :id`,
      { replacements: { orgId, memberId: membership.MemberId, id: profile.id }, transaction },
    );
    await sequelize.query(
      `
      UPDATE "Collectives"
      SET data = CASE
        WHEN CAST(:previous AS integer) IS NULL THEN data - 'UserCollectiveId'
        ELSE data || jsonb_build_object('UserCollectiveId', CAST(:previous AS integer))
      END, "updatedAt" = NOW()
      WHERE id = :incognitoId AND (data ->> 'UserCollectiveId')::integer = :id
    `,
      {
        replacements: {
          previous: membership.previousUserCollectiveId,
          incognitoId: membership.CollectiveId,
          id: profile.id,
        },
        transaction,
      },
    );
  }

  if (profile.data.migratedAdminMemberId) {
    await sequelize.query(`DELETE FROM "Members" WHERE id = :memberId`, {
      replacements: { memberId: profile.data.migratedAdminMemberId },
      transaction,
    });
  }

  await sequelize.query(`DELETE FROM "Collectives" WHERE id = :id`, { replacements: { id: profile.id }, transaction });
};

module.exports = {
  async up(queryInterface: QueryInterface) {
    const { sequelize } = queryInterface;
    const users = await sequelize.query<LinkedUser>(
      `
      SELECT u.id, u."CollectiveId", u."deletedAt" AS "userDeletedAt", c."deletedAt" AS "collectiveDeletedAt"
      FROM "Users" u
      INNER JOIN "Collectives" c ON u."CollectiveId" = c.id
      WHERE c.type <> 'USER'
      ORDER BY u.id
    `,
      { type: QueryTypes.SELECT },
    );

    for (const user of users) {
      await sequelize.transaction(async transaction => {
        // Lock the user and check it was not changed since the selection
        const [current] = await sequelize.query<{ CollectiveId: number }>(
          `SELECT "CollectiveId" FROM "Users" WHERE id = :id FOR UPDATE`,
          { type: QueryTypes.SELECT, replacements: { id: user.id }, transaction },
        );
        if (current?.CollectiveId === user.CollectiveId) {
          await migrateUser(sequelize, user, transaction);
        }
      });
    }
  },

  async down(queryInterface: QueryInterface) {
    const { sequelize } = queryInterface;
    const profiles = await sequelize.query<MigratedProfile>(
      `
      SELECT id, data
      FROM "Collectives"
      WHERE type = 'USER'
        AND (data ->> 'migratedFromCollectiveId') IS NOT NULL
      ORDER BY id
    `,
      { type: QueryTypes.SELECT },
    );

    for (const profile of profiles) {
      await sequelize.transaction(transaction => unmigrateProfile(sequelize, profile, transaction));
    }
  },
};
