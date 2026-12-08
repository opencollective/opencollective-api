'use strict';

import type { QueryInterface } from 'sequelize';

/**
 * Completing a draft expense invite could drop the invoice file and the reference provided by the inviter
 * (opencollective/opencollective#9034): the expense was submitted with `InvoiceFileId` and `reference` set to `NULL`,
 * while the inviter's values stayed in `Expense.data.invoiceFile` and `Expense.data.reference`.
 *
 * For submitted invoices that come from a draft invite (`data.invitedByCollectiveId`), this migration:
 * - re-links `InvoiceFileId` to the uploaded file in `data.invoiceFile`, when the expense has no invoice file, the
 *   uploaded file still exists and no other expense uses it
 * - restores `reference` from `data.reference`, when the expense has no reference
 *
 * Each change is flagged in `data` (`invoiceFileRelinkedFromDraft`, `referenceRestoredFromDraft`) so `down` can revert
 * it. Running it again changes nothing: it only touches `NULL` columns.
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
      UPDATE "Expenses" e
      SET
        "InvoiceFileId" = uf."id",
        "data" = e."data" || '{"invoiceFileRelinkedFromDraft": true}'::jsonb,
        "updatedAt" = NOW()
      FROM "UploadedFiles" uf
      WHERE ${DRAFT_INVITE_INVOICES}
      AND e."InvoiceFileId" IS NULL
      AND uf."url" = e."data"->'invoiceFile'->>'url'
      AND uf."kind" = 'EXPENSE_INVOICE'
      AND uf."deletedAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "Expenses" other WHERE other."InvoiceFileId" = uf."id")
      -- In case several uploaded files share the URL, link the first one
      AND uf."id" = (
        SELECT MIN(u2."id") FROM "UploadedFiles" u2
        WHERE u2."url" = uf."url" AND u2."kind" = 'EXPENSE_INVOICE' AND u2."deletedAt" IS NULL
      )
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
    await queryInterface.sequelize.query(`
      UPDATE "Expenses"
      SET "InvoiceFileId" = NULL, "data" = "data" - 'invoiceFileRelinkedFromDraft'
      WHERE "data" ? 'invoiceFileRelinkedFromDraft'
    `);

    await queryInterface.sequelize.query(`
      UPDATE "Expenses"
      SET "reference" = NULL, "data" = "data" - 'referenceRestoredFromDraft'
      WHERE "data" ? 'referenceRestoredFromDraft'
    `);
  },
};
