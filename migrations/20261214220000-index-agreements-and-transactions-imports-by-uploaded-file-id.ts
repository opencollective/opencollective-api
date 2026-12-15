'use strict';

import { QueryInterface } from 'sequelize';

import { createIndexesConcurrently, dropIndexesConcurrently } from './lib/concurrent-indexes';

/**
 * `GET /api/files/:id` looks up the agreement or transactions import that owns an `AGREEMENT_ATTACHMENT` or
 * `TRANSACTIONS_IMPORT` file (`hasUploadedFilePermission`), by `"UploadedFileId"` among the rows that are not deleted.
 * Neither table had an index on that column, so each request read the whole table.
 *
 * Partial on `"UploadedFileId" IS NOT NULL AND "deletedAt" IS NULL`, the predicate of these lookups, so they only hold
 * the rows that have a file.
 *
 * Built with `CREATE INDEX CONCURRENTLY`, which blocks neither reads nor writes on these tables.
 */

const INDEXES = [
  {
    table: 'Agreements',
    name: 'agreements__uploaded_file_id',
    definition: `("UploadedFileId")`,
    where: `"UploadedFileId" IS NOT NULL AND "deletedAt" IS NULL`,
  },
  {
    table: 'TransactionsImports',
    name: 'transactions_imports__uploaded_file_id',
    definition: `("UploadedFileId")`,
    where: `"UploadedFileId" IS NOT NULL AND "deletedAt" IS NULL`,
  },
];

module.exports = {
  async up(queryInterface: QueryInterface) {
    await createIndexesConcurrently(queryInterface, INDEXES);
  },

  async down(queryInterface: QueryInterface) {
    await dropIndexesConcurrently(queryInterface, INDEXES);
  },
};
