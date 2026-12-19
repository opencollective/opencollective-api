'use strict';

import { QueryInterface } from 'sequelize';

import { createIndexesConcurrently, dropIndexesConcurrently } from './lib/concurrent-indexes';

/**
 * 20260210000000-index-export-request-by-upload-file-id created the unique index on `ExportRequests("UploadedFileId")`
 * with `"deletedAt" IS NOT NULL` instead of `IS NULL`. As a result:
 * - The lookup of the export request that owns a file (`hasUploadedFilePermission`, on every `GET /api/files/:id` for a
 *   `TRANSACTIONS_CSV_EXPORT` file) only reads non-deleted rows, so it could not use the index and read the whole table.
 * - The one-to-one relation between export requests and their file was only enforced among deleted rows.
 *
 * Replaces it with the same unique index on the non-deleted rows. The new index is built before the old one is
 * dropped, both concurrently, so that reads and writes on "ExportRequests" are never blocked. Each export uploads its
 * own file (`export-csv.ts`), so no two non-deleted export requests share one.
 */

const OLD_INDEX = {
  table: 'ExportRequests',
  name: 'export_requests__uploaded_file_id',
  definition: `("UploadedFileId")`,
  where: `"UploadedFileId" IS NOT NULL AND "deletedAt" IS NOT NULL`,
  unique: true,
};

const NEW_INDEX = {
  table: 'ExportRequests',
  name: 'export_requests__uploaded_file_id__not_deleted',
  definition: `("UploadedFileId")`,
  where: `"UploadedFileId" IS NOT NULL AND "deletedAt" IS NULL`,
  unique: true,
};

module.exports = {
  async up(queryInterface: QueryInterface) {
    await createIndexesConcurrently(queryInterface, [NEW_INDEX]);
    await dropIndexesConcurrently(queryInterface, [OLD_INDEX]);
  },

  async down(queryInterface: QueryInterface) {
    await createIndexesConcurrently(queryInterface, [OLD_INDEX]);
    await dropIndexesConcurrently(queryInterface, [NEW_INDEX]);
  },
};
