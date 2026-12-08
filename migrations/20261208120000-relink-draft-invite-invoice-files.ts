'use strict';

import type { QueryInterface } from 'sequelize';

/**
 * Completing a draft expense invite could drop the invoice file and the reference provided by the inviter
 * (opencollective/opencollective#9034): the expense was submitted with `InvoiceFileId` and `reference` set to `NULL`,
 * while the inviter's values stayed in `Expense.data.invoiceFile` and `Expense.data.reference`.
 *
 * Scope: all hosts, no date limit. For every submitted invoice that comes from a draft invite
 * (`data.invitedByCollectiveId`), this migration:
 * - re-links `InvoiceFileId` to the uploaded file in `data.invoiceFile`, when the expense has no invoice file, the
 *   uploaded file still exists, no other expense uses it and no other candidate expense points to it (so that two
 *   expenses never share one file: deleting or replacing the invoice of one would delete the other's)
 * - restores `reference` from `data.reference`, when the expense has no reference
 *
 * This also re-attaches the inviter's file where the payee picked "No, generate an invoice for me".
 *
 * Each change is flagged in `data` (`invoiceFileRelinkedFromDraft`, `referenceRestoredFromDraft`). `down` reverts
 * only the values that still equal what `up` set, so later edits by the payee are kept. Running `up` again changes
 * nothing: it only touches `NULL` columns.
 */

const DRAFT_INVITE_INVOICES = `
  e."type" = 'INVOICE'
  AND e."status" != 'DRAFT'
  AND e."deletedAt" IS NULL
  AND e."data" ? 'invitedByCollectiveId'
`;

module.exports = {
  async up(queryInterface: QueryInterface) {
    await queryInterface.sequelize.query(`
      WITH candidates AS (
        SELECT e."id", e."data"->'invoiceFile'->>'url' AS "url"
        FROM "Expenses" e
        WHERE ${DRAFT_INVITE_INVOICES}
        AND e."InvoiceFileId" IS NULL
        AND e."data"->'invoiceFile'->>'url' IS NOT NULL
      ), single_candidate_urls AS (
        SELECT "url" FROM candidates GROUP BY "url" HAVING COUNT(*) = 1
      )
      UPDATE "Expenses" e
      SET
        "InvoiceFileId" = uf."id",
        "data" = e."data" || '{"invoiceFileRelinkedFromDraft": true}'::jsonb,
        "updatedAt" = NOW()
      FROM candidates c
      INNER JOIN single_candidate_urls USING ("url")
      INNER JOIN "UploadedFiles" uf ON uf."url" = c."url"
      WHERE e."id" = c."id"
      AND uf."kind" = 'EXPENSE_INVOICE'
      AND uf."deletedAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "Expenses" other WHERE other."InvoiceFileId" = uf."id")
    `);

    await queryInterface.sequelize.query(`
      UPDATE "Expenses" e
      SET
        "reference" = e."data"->>'reference',
        "data" = e."data" || '{"referenceRestoredFromDraft": true}'::jsonb,
        "updatedAt" = NOW()
      WHERE ${DRAFT_INVITE_INVOICES}
      AND e."reference" IS NULL
      AND COALESCE(TRIM(e."data"->>'reference'), '') != ''
    `);
  },

  async down(queryInterface: QueryInterface) {
    // Only revert values that still equal what `up` set: keep a later edit from the payee
    await queryInterface.sequelize.query(`
      UPDATE "Expenses" e
      SET
        "InvoiceFileId" = CASE
          WHEN e."InvoiceFileId" = (SELECT uf."id" FROM "UploadedFiles" uf WHERE uf."url" = e."data"->'invoiceFile'->>'url')
          THEN NULL
          ELSE e."InvoiceFileId"
        END,
        "data" = e."data" - 'invoiceFileRelinkedFromDraft'
      WHERE e."data" ? 'invoiceFileRelinkedFromDraft'
    `);

    await queryInterface.sequelize.query(`
      UPDATE "Expenses" e
      SET
        "reference" = CASE WHEN e."reference" = e."data"->>'reference' THEN NULL ELSE e."reference" END,
        "data" = e."data" - 'referenceRestoredFromDraft'
      WHERE e."data" ? 'referenceRestoredFromDraft'
    `);
  },
};
