'use strict';

import type { QueryInterface } from 'sequelize';

/**
 * One-off data fix for opencollective/opencollective#9286.
 *
 * On 2026-11-30, the orders of a vendor (1117962) were moved by hand from a parent collective (584957) to its new
 * project (1360820), without moving the vendor's `BACKER` member. This adds the missing member on the project.
 * The member on the parent collective stays: the parent still has a transaction from the vendor.
 *
 * No-op if either account does not exist (dev/test DBs), if the vendor has no paid order to the project, or if a
 * live `BACKER` member already exists for this pair. The added member is recorded in `MigrationLogs`, like the
 * `checkMissingMembers` fix does (members have no `data` column).
 */

const MIGRATION_NAME = '20261217100000-add-missing-backer-member-for-moved-orders';
const VENDOR_ID = 1117962;
const PROJECT_ID = 1360820;

module.exports = {
  async up(queryInterface: QueryInterface) {
    await queryInterface.sequelize.query(
      `
      WITH earliest_order AS (
        SELECT o."id", o."createdAt", o."CreatedByUserId"
        FROM "Orders" o
        WHERE o."FromCollectiveId" = :vendorId
        AND o."CollectiveId" = :projectId
        AND o."status" = 'PAID'
        AND o."deletedAt" IS NULL
        ORDER BY o."createdAt" ASC, o."id" ASC
        LIMIT 1
      ), member_to_create AS (
        SELECT
          eo."id" AS "OrderId",
          eo."createdAt" AS "since",
          COALESCE(eo."CreatedByUserId", project."CreatedByUserId", vendor."CreatedByUserId") AS "CreatedByUserId"
        FROM earliest_order eo
        INNER JOIN "Collectives" vendor ON vendor."id" = :vendorId AND vendor."deletedAt" IS NULL
        INNER JOIN "Collectives" project ON project."id" = :projectId AND project."deletedAt" IS NULL
        WHERE NOT EXISTS (
          SELECT 1
          FROM "Members" m
          WHERE m."MemberCollectiveId" = :vendorId
          AND m."CollectiveId" = :projectId
          AND m."role" = 'BACKER'
          AND m."deletedAt" IS NULL
        )
      ), inserted_member AS (
        INSERT INTO "Members" (
          "MemberCollectiveId", "CollectiveId", "TierId", "role", "CreatedByUserId", "since", "createdAt", "updatedAt"
        )
        SELECT :vendorId, :projectId, NULL, 'BACKER', mtc."CreatedByUserId", mtc."since", NOW(), NOW()
        FROM member_to_create mtc
        WHERE mtc."CreatedByUserId" IS NOT NULL
        RETURNING "id", "MemberCollectiveId", "CollectiveId", "CreatedByUserId", "since"
      )
      INSERT INTO "MigrationLogs" ("type", "createdAt", "description", "data")
      SELECT
        'MIGRATION',
        NOW(),
        :description,
        JSONB_BUILD_OBJECT(
          'issue', 'opencollective/opencollective#9286',
          'memberId', im."id",
          'MemberCollectiveId', im."MemberCollectiveId",
          'CollectiveId', im."CollectiveId",
          'CreatedByUserId', im."CreatedByUserId",
          'since', im."since",
          'earliestOrderId', mtc."OrderId"
        )
      FROM inserted_member im
      CROSS JOIN member_to_create mtc
      `,
      { replacements: { vendorId: VENDOR_ID, projectId: PROJECT_ID, description: MIGRATION_NAME } },
    );
  },

  /**
   * Removes only the member this migration added (found through its `MigrationLogs` entry), then the log itself.
   * The member never existed before, so it is hard-deleted rather than soft-deleted.
   */
  async down(queryInterface: QueryInterface) {
    await queryInterface.sequelize.query(
      `
      WITH migration_log AS (
        SELECT "id", ("data" ->> 'memberId')::integer AS "memberId"
        FROM "MigrationLogs"
        WHERE "type" = 'MIGRATION'
        AND "description" = :description
      ), deleted_member AS (
        DELETE FROM "Members" m
        USING migration_log ml
        WHERE m."id" = ml."memberId"
        AND m."MemberCollectiveId" = :vendorId
        AND m."CollectiveId" = :projectId
        AND m."role" = 'BACKER'
      )
      DELETE FROM "MigrationLogs" WHERE "id" IN (SELECT "id" FROM migration_log)
      `,
      { replacements: { vendorId: VENDOR_ID, projectId: PROJECT_ID, description: MIGRATION_NAME } },
    );
  },
};
