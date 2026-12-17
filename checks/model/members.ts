import '../../server/env';

import { flatten, min, uniq } from 'lodash';
import { QueryTypes } from 'sequelize';

import MemberRoles from '../../server/constants/roles';
import logger from '../../server/lib/logger';
import { Member, MigrationLog, sequelize } from '../../server/models';
import { MigrationLogType } from '../../server/models/MigrationLog';

import { runAllChecksThenExit } from './_utils';

async function checkDeletedMembers({ fix = false } = {}) {
  const message = 'No non-deleted Members without a matching non-deleted Collective';

  const results = await sequelize.query<{ count: number }>(
    `SELECT COUNT(*) as count
     FROM "Members" m
     LEFT JOIN "Collectives" c1
     ON c1."id" = m."CollectiveId"
     LEFT JOIN "Collectives" c2
     ON c2."id" = m."MemberCollectiveId"
     WHERE m."deletedAt" IS NULL
     AND (c1."deletedAt" IS NOT NULL OR c1."id" IS NULL OR c2."deletedAt" IS NOT NULL OR c2."id" IS NULL)`,
    { type: QueryTypes.SELECT, raw: true },
  );

  if (results[0].count > 0) {
    if (!fix) {
      throw new Error(message);
    } else {
      logger.warn(`Fixing: ${message}`);
      await sequelize.query(
        `UPDATE "Members"
         SET "deletedAt" = NOW()
         FROM "Collectives" c1, "Collectives" c2
         WHERE "Members"."deletedAt" IS NULL
         AND c1."id" = "Members"."CollectiveId"
         AND c2."id" = "Members"."MemberCollectiveId"
         AND (c1."deletedAt" IS NOT NULL OR c1."id" IS NULL OR c2."deletedAt" IS NOT NULL OR c2."id" IS NULL)`,
      );
    }
  }
}

async function checkMemberTypes() {
  const message = 'No ACCOUNTANT OR ADMIN member with a type different than USER (no auto fix)';

  const results = await sequelize.query<{ count: number }>(
    `SELECT COUNT(*) as count
     FROM "Members" as m
     LEFT JOIN "Users" u ON u."CollectiveId" = m."MemberCollectiveId"
     LEFT JOIN "Collectives" c ON c."id" = m."MemberCollectiveId"
     LEFT JOIN "Collectives" c1 ON c1."id" = m."CollectiveId"
     WHERE m."role" IN ('ACCOUNTANT', 'ADMIN')
     AND m."deletedAt" IS NULL
     AND u."id" IS NULL
     AND c."type" != 'USER'`,
    { type: QueryTypes.SELECT, raw: true },
  );

  if (results[0].count > 0) {
    // Not fixable
    throw new Error(message);
  }
}

async function checkDuplicateMembers({ fix = false } = {}) {
  const message = 'No duplicate members';

  const results = await sequelize.query<{ duplicate_ids: number[] }>(
    `SELECT ARRAY_AGG(DISTINCT m2.id) AS duplicate_ids
     FROM "Members" m1
     INNER JOIN "Members" m2
       ON m1.id < m2.id
       AND m1."CollectiveId" = m2."CollectiveId"
       AND m1."MemberCollectiveId" = m2."MemberCollectiveId"
       AND m1."role" = m2."role"
       AND (m1."TierId" = m2."TierId" OR (m1."TierId" IS NULL AND m2."TierId" IS NULL))
     WHERE m1."deletedAt" IS NULL
     AND m2."deletedAt" IS NULL
     GROUP BY m1.id
    `,
    { type: QueryTypes.SELECT, raw: true },
  );

  if (results.length > 0) {
    if (!fix) {
      throw new Error(message);
    } else {
      logger.warn(`Fixing: ${message}`);
      const allDuplicateIds = uniq(flatten(results.map(r => r.duplicate_ids)));
      await sequelize.query(
        `UPDATE "Members"
         SET "deletedAt" = NOW()
         WHERE "Members"."id" IN (:allDuplicateIds)
         AND "Members"."deletedAt" IS NULL`,
        { replacements: { allDuplicateIds } },
      );

      // Members don't have a `data` column that we could use to log that they've been deleted from this script, so we
      // create a new migration log instead.
      await MigrationLog.create({
        type: MigrationLogType.MODEL_FIX,
        description: `Deleted ${allDuplicateIds.length} duplicate members`,
        data: { duplicateMemberIds: allDuplicateIds },
      });
    }
  }
}

export async function checkMissingMembers({ fix = false }) {
  const message = 'No missing members';

  const results = await sequelize.query<{
    FromCollectiveId: number;
    CollectiveId: number;
    TierId: number;
    tierType: string;
    CreatedByUserId: number[];
    createdAt: Date[];
  }>(
    `
    SELECT
      o."FromCollectiveId",
      o."CollectiveId",
      o."TierId",
      t."type" AS "tierType",
      ARRAY_AGG(DISTINCT o."CreatedByUserId") AS "CreatedByUserId",
      ARRAY_AGG(DISTINCT o."createdAt") AS "createdAt"
    FROM "Orders" o
    LEFT JOIN "Members" m
      ON o."FromCollectiveId" = m."MemberCollectiveId"
      AND m."CollectiveId" = o."CollectiveId"
      AND m."deletedAt" IS NULL
      AND (
        (m."TierId" IS NULL AND o."TierId" IS NULL)
        OR (m."TierId" = o."TierId")
      )
    INNER JOIN "Collectives" c
      ON c."id" = o."CollectiveId" AND c."deletedAt" IS NULL
    INNER JOIN "Collectives" fc
      ON fc."id" = o."FromCollectiveId" AND fc."deletedAt" IS NULL
    LEFT JOIN "Tiers" t
      ON t."id" = o."TierId" AND t."deletedAt" IS NULL
    WHERE o.status in ('PAID', 'ACTIVE')
    AND o."deletedAt" IS NULL
    AND o."CollectiveId" != c."HostCollectiveId" -- Ignore contributions to the host
    AND (o."data" ->> 'isBalanceTransfer')::boolean IS DISTINCT FROM true -- Ignore balance transfers
    AND o."totalAmount" > 0 -- Ignore free tickets
    AND m.id IS NULL
    AND EXISTS (
      SELECT * FROM "Transactions"
      WHERE "deletedAt" IS NULL
      AND "Transactions"."CollectiveId" = o."CollectiveId"
      AND "Transactions"."FromCollectiveId" = o."FromCollectiveId"
      AND "Transactions"."OrderId" = o."id"
      -- Ignore refunded contributions: hosts can refund and remove a contributor while the order stays PAID
      AND "Transactions"."RefundTransactionId" IS NULL
      AND "Transactions"."isRefund" IS NOT TRUE
    )
    GROUP BY o."FromCollectiveId", o."CollectiveId", o."TierId", t."type"
    `,
    { type: QueryTypes.SELECT, raw: true },
  );

  if (results.length > 0) {
    if (!fix) {
      throw new Error(message);
    } else {
      logger.warn(`Fixing: ${message}`);
      for (const result of results) {
        await Member.create({
          MemberCollectiveId: result.FromCollectiveId,
          CollectiveId: result.CollectiveId,
          CreatedByUserId: result.CreatedByUserId[0],
          TierId: result.TierId,
          since: min(result.createdAt) as Date,
          role: result.tierType === 'TICKET' ? MemberRoles.ATTENDEE : MemberRoles.BACKER,
        });
      }

      // Members don't have a `data` column that we could use to log that they've been created from this script, so we
      // create a new migration log instead.
      await MigrationLog.create({
        type: MigrationLogType.MODEL_FIX,
        description: `Missing members check: Added ${results.length} missing members`,
        data: { results },
      });
    }
  }
}

async function checkExtraMembers({ fix = false }) {
  const message = 'No extra members (BACKER)';

  const results = await sequelize.query(
    `
    SELECT *
    FROM "Members"
    WHERE "role" = 'BACKER' AND "deletedAt" IS NULL
    AND NOT EXISTS (
      SELECT * FROM "Transactions"
      WHERE "deletedAt" IS NULL
      AND "Transactions"."CollectiveId" = "Members"."CollectiveId"
      AND "Transactions"."FromCollectiveId" = "Members"."MemberCollectiveId"
    )`,
    { type: QueryTypes.SELECT, raw: true },
  );

  if (results.length > 0) {
    if (!fix) {
      throw new Error(message);
    } else {
      logger.warn(`Fixing: ${message}`);
      await sequelize.query(
        `
        UPDATE "Members"
        SET "deletedAt" = NOW()
        WHERE "role" = 'BACKER' AND "deletedAt" IS NULL
        AND NOT EXISTS (
          SELECT * FROM "Transactions"
          WHERE "deletedAt" IS NULL
          AND "Transactions"."CollectiveId" = "Members"."CollectiveId"
          AND "Transactions"."FromCollectiveId" = "Members"."MemberCollectiveId"
        )`,
      );
    }
  }
}

export const checks = [
  checkDeletedMembers,
  checkMemberTypes,
  checkDuplicateMembers,
  checkMissingMembers,
  checkExtraMembers,
];

if (!module.parent) {
  runAllChecksThenExit(checks);
}
