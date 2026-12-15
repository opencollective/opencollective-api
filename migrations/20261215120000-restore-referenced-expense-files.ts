'use strict';

import config from 'config';
import { countBy, sortBy } from 'lodash';
import { type QueryInterface, QueryTypes } from 'sequelize';

import logger from '../server/lib/logger';
import { parseToBoolean } from '../server/lib/utils';

/**
 * Restores the soft-deleted `UploadedFiles` rows of expense files that live expenses still reference, so that the API
 * serves these files through `/api/files` again.
 *
 * Expense files are referenced by URL (`ExpenseItems.url`, `ExpenseAttachedFiles.url`, the `data` of drafts) or by
 * `Expenses.InvoiceFileId`. While their row is soft-deleted, the API cannot serve these files through `/api/files`: the
 * `byUrl` loader skips deleted rows, the invoice of an expense resolves to null, and `/api/files` answers 403. Rows
 * ended up there through:
 * - `scripts/uploaded-files/record-existing-files.ts`: a URL used by a deleted and a live record was recorded as
 *   deleted (`MIN("deletedAt")` ignores NULL), with the kind of the first field processed (e.g. a file attached to a
 *   live expense, recorded as a deleted `EXPENSE_ITEM` because a deleted item used the same URL)
 * - `scripts/uploaded-files/trash-legacy-files-in-db.ts`: only the field of the row's kind was searched for references
 *   (e.g. an `EXPENSE_ATTACHED_FILE` row used by an expense item was trashed)
 * - the invoice destroy paths (`afterDestroy` hook of `Expense`, invoice replaced or cleared in `editExpense`): they
 *   destroyed an invoice file that another expense still linked
 *
 * Scope: soft-deleted rows of the expense kinds, stored in our bucket as the API tells it (`isOpenCollectiveS3BucketURL`):
 * URLs starting with `https://<bucket>.s3.us-west-1.amazonaws.com/`, or with `<endpoint>/<bucket>/` when a custom
 * endpoint and `forcePathStyle` are configured. They must be used by at least one live reference:
 * - `ExpenseItems.url`: the item and its expense are not deleted
 * - `ExpenseAttachedFiles.url`: the expense is not deleted
 * - `Expenses.InvoiceFileId`: the expense is not deleted
 * - `data.items[].url`, `data.attachedFiles[].url` and `data.invoiceFile.url` of a `DRAFT` expense that is not deleted
 *   (the API only serves `data` while the expense is a draft: submitted ones keep stale copies)
 * Left alone: rows of other kinds, even when an expense references them (exports, agreements and imports are deleted
 * on purpose: they are only counted in the log), rows outside our bucket (counted too), rows that no live reference
 * uses, rows that are not deleted. Nothing is inserted: a reference without a row stays as it is.
 *
 * Kind: a row keeps its kind if it is used as such by a live reference, otherwise it takes the highest-priority kind
 * it is used as: `EXPENSE_INVOICE` > `EXPENSE_ATTACHED_FILE` > `EXPENSE_ITEM`.
 *
 * Each restored row records what was done in `data.restoredByMigration` (this migration, the new kind, the previous
 * kind and `deletedAt`). Running `up` again changes nothing: the rows it restored are not deleted anymore. `down` puts
 * back the previous kind and `deletedAt` of the rows still as `up` left them (not deleted, same kind), keeps the current
 * values of the others, and drops the marker from all of them.
 */

const MIGRATION_NAME = '20261215120000-restore-referenced-expense-files';

/** The kinds this migration restores, highest priority first (for the kind rule) */
const EXPENSE_KINDS = ['EXPENSE_INVOICE', 'EXPENSE_ATTACHED_FILE', 'EXPENSE_ITEM'];

/**
 * The beginning of the URLs of our bucket, as `getS3URL` writes them, or null when no bucket is configured: no URL can
 * then be told ours.
 */
const getOurBucketPrefix = (): string | null => {
  const { bucket, endpoint, forcePathStyle } = config.aws.s3;
  if (!bucket) {
    return null;
  } else if (endpoint && parseToBoolean(forcePathStyle)) {
    return `${endpoint}/${bucket}/`;
  } else {
    return `https://${bucket}.s3.us-west-1.amazonaws.com/`;
  }
};

type ReferencedFile = {
  previousKind: string;
  /** Null when the row was left alone */
  newKind: string | null;
  isInOurBucket: boolean;
};

/** Formats `{ b: 2, a: 1 }` as "a: 1, b: 2" for the log */
const formatCounts = (counts: Record<string, number>): string =>
  sortBy(Object.entries(counts), ([label]) => label)
    .map(([label, count]) => `${label}: ${count}`)
    .join(', ');

module.exports = {
  async up(queryInterface: QueryInterface) {
    const prefix = getOurBucketPrefix();
    if (!prefix) {
      // Sequelize records the migration as done even when it returns early: in production, fail so that it runs again
      // once the bucket is configured
      if (config.env === 'production') {
        throw new Error(`${MIGRATION_NAME}: AWS_S3_BUCKET must be set to restore the expense files`);
      }

      logger.warn(`${MIGRATION_NAME}: S3 is not configured (no bucket), no file to restore`);
      return;
    }

    const { sequelize } = queryInterface;
    await sequelize.transaction(async transaction => {
      // A single statement: the files are picked and restored from the same snapshot of the references
      const referencedFiles = await sequelize.query<ReferencedFile>(
        `
        WITH draft_references AS (
          -- URLs in the data of live drafts. A field of the wrong JSON type is skipped: jsonb_array_elements would throw
          SELECT refs."url", refs."usage"
          FROM "Expenses" e
          CROSS JOIN LATERAL (
            SELECT item->>'url', 'EXPENSE_ITEM'
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(e."data"->'items') = 'array' THEN e."data"->'items' ELSE '[]' END
            ) item
            UNION ALL
            SELECT "attachedFile"->>'url', 'EXPENSE_ATTACHED_FILE'
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(e."data"->'attachedFiles') = 'array' THEN e."data"->'attachedFiles' ELSE '[]' END
            ) "attachedFile"
            UNION ALL
            SELECT e."data"->'invoiceFile'->>'url', 'EXPENSE_INVOICE'
          ) AS refs("url", "usage")
          WHERE e."status" = 'DRAFT'
          AND e."deletedAt" IS NULL
        ), live_references AS (
          -- The kinds each soft-deleted row is used as by live references
          SELECT uf."id", 'EXPENSE_ITEM' AS "usage"
          FROM "UploadedFiles" uf
          INNER JOIN "ExpenseItems" ei ON ei."url" = uf."url" AND ei."deletedAt" IS NULL
          INNER JOIN "Expenses" e ON e."id" = ei."ExpenseId" AND e."deletedAt" IS NULL
          WHERE uf."deletedAt" IS NOT NULL
          UNION
          SELECT uf."id", 'EXPENSE_ATTACHED_FILE'
          FROM "UploadedFiles" uf
          INNER JOIN "ExpenseAttachedFiles" eaf ON eaf."url" = uf."url"
          INNER JOIN "Expenses" e ON e."id" = eaf."ExpenseId" AND e."deletedAt" IS NULL
          WHERE uf."deletedAt" IS NOT NULL
          UNION
          SELECT uf."id", 'EXPENSE_INVOICE'
          FROM "UploadedFiles" uf
          INNER JOIN "Expenses" e ON e."InvoiceFileId" = uf."id" AND e."deletedAt" IS NULL
          WHERE uf."deletedAt" IS NOT NULL
          UNION
          SELECT uf."id", dr."usage"
          FROM "UploadedFiles" uf
          INNER JOIN draft_references dr ON dr."url" = uf."url"
          WHERE uf."deletedAt" IS NOT NULL
        ), referenced_files AS (
          SELECT
            uf."id",
            uf."kind",
            left(uf."url", length(:prefix)) = :prefix AS "isInOurBucket",
            ARRAY_AGG(lr."usage" ORDER BY array_position(ARRAY[:expenseKinds], lr."usage")) AS "liveUsages"
          FROM live_references lr
          INNER JOIN "UploadedFiles" uf ON uf."id" = lr."id"
          GROUP BY uf."id"
        ), restored AS (
          UPDATE "UploadedFiles" uf
          SET
            "kind" = r."newKind",
            "deletedAt" = NULL,
            "updatedAt" = NOW(),
            -- In SET, uf holds the values from before the update
            "data" = COALESCE(uf."data", '{}'::jsonb) || jsonb_build_object(
              'restoredByMigration',
              jsonb_build_object(
                'migration', :migrationName,
                'kind', r."newKind",
                'previousKind', uf."kind",
                'previousDeletedAt', uf."deletedAt"
              )
            )
          FROM (
            SELECT
              "id",
              CASE WHEN "kind" = ANY("liveUsages") THEN "kind" ELSE "liveUsages"[1] END AS "newKind"
            FROM referenced_files
            WHERE "isInOurBucket"
            AND "kind" IN (:expenseKinds)
          ) r
          WHERE uf."id" = r."id"
          AND uf."deletedAt" IS NOT NULL
          RETURNING uf."id", uf."kind" AS "newKind"
        )
        -- Kinds only: the log must not show which files these are
        SELECT rf."kind" AS "previousKind", restored."newKind", rf."isInOurBucket"
        FROM referenced_files rf
        LEFT JOIN restored ON restored."id" = rf."id"
      `,
        {
          type: QueryTypes.SELECT,
          replacements: { prefix, expenseKinds: EXPENSE_KINDS, migrationName: MIGRATION_NAME },
          transaction,
        },
      );

      const restored = referencedFiles.filter(file => file.newKind);
      const leftAlone = referencedFiles.filter(file => !file.newKind);
      const byKind = formatCounts(countBy(restored, file => `${file.previousKind} -> ${file.newKind}`));
      logger.info(`${MIGRATION_NAME}: restored ${restored.length} expense files${byKind ? ` (${byKind})` : ''}`);
      if (leftAlone.length) {
        const reason = (file: ReferencedFile) =>
          !file.isInOurBucket
            ? 'outside our bucket'
            : !EXPENSE_KINDS.includes(file.previousKind)
              ? `kind ${file.previousKind}`
              : 'changed during the migration';
        logger.info(
          `${MIGRATION_NAME}: left alone ${leftAlone.length} deleted files that a live expense references ` +
            `(${formatCounts(countBy(leftAlone, reason))})`,
        );
      }
    });
  },

  async down(queryInterface: QueryInterface) {
    const { sequelize } = queryInterface;
    // `up` turned a NULL `data` into an object holding only the marker
    const withoutMarker = `NULLIF("data" - 'restoredByMigration', '{}'::jsonb)`;
    const hasMarker = `"data"->'restoredByMigration'->>'migration' = :migrationName`;

    await sequelize.transaction(async transaction => {
      const [{ count: reverted }] = await sequelize.query<{ count: number }>(
        `
        WITH reverted AS (
          UPDATE "UploadedFiles"
          SET
            "kind" = "data"->'restoredByMigration'->>'previousKind',
            "deletedAt" = ("data"->'restoredByMigration'->>'previousDeletedAt')::timestamptz,
            "data" = ${withoutMarker},
            "updatedAt" = NOW()
          WHERE ${hasMarker}
          AND "deletedAt" IS NULL
          AND "kind" = "data"->'restoredByMigration'->>'kind'
          RETURNING 1
        ) SELECT COUNT(*)::integer AS "count" FROM reverted
      `,
        { type: QueryTypes.SELECT, replacements: { migrationName: MIGRATION_NAME }, transaction },
      );

      // Rows changed since `up` (deleted again, kind changed) keep their current values. They lose the marker too: it
      // only serves this `down`, and if it stayed, a later `down` (after `up` runs again) could revert a row to values
      // from before this run, although that `up` did not restore it.
      const [{ count: kept }] = await sequelize.query<{ count: number }>(
        `
        WITH kept AS (
          UPDATE "UploadedFiles"
          SET "data" = ${withoutMarker}, "updatedAt" = NOW()
          WHERE ${hasMarker}
          RETURNING 1
        ) SELECT COUNT(*)::integer AS "count" FROM kept
      `,
        { type: QueryTypes.SELECT, replacements: { migrationName: MIGRATION_NAME }, transaction },
      );

      logger.info(
        `${MIGRATION_NAME}: deleted again ${reverted} files with their previous kind, ` +
          `left ${kept} files changed since the migration as they are`,
      );
    });
  },
};
