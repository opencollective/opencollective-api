'use strict';

import { QueryInterface } from 'sequelize';

import { createIndexesConcurrently, dropIndexesConcurrently } from './lib/concurrent-indexes';

/**
 * Index for the root `transactions` query filtered by kind but not by account or host, such as
 * `transactions(kind: [CONTRIBUTION])`. With `ledger.orderedTransactions`, it sorts on the 10 s rounded `createdAt`,
 * and the only indexes on that expression start with `CollectiveId` or `HostCollectiveId`. Without one of these
 * filters, Postgres read and sorted every transaction of the kind to return a page: 21 such queries from an API client
 * ran for up to 8 min in production on 2026-12-04.
 *
 * The key repeats the `ORDER BY` of `TransactionsCollectionQuery` (rounded `createdAt`, then `TransactionGroup`), so
 * the planner reads the first rows of the kind in order and only sorts the ties on kind and type. On a copy with 6.3M
 * contributions: 2.8 s to 0.01 s for the first page of `CONTRIBUTION` through the GraphQL API.
 *
 * Partial on `"deletedAt" IS NULL`: the model is paranoid.
 *
 * Measured on 18.5M transactions: 18 s to build, 902 MB.
 *
 * Built with `CREATE INDEX CONCURRENTLY`: it holds a `SHARE UPDATE EXCLUSIVE` lock on "Transactions" (as `ANALYZE`
 * does), which blocks neither reads nor writes, only schema changes and `VACUUM` on that table. It waits for the
 * transactions that are open on the table when it starts. The helper then runs `ANALYZE "Transactions"`.
 */

const INDEXES = [
  {
    table: 'Transactions',
    name: 'transactions__kind_rounded_created_at',
    definition: `("kind", ROUND(EXTRACT(epoch FROM "createdAt" AT TIME ZONE 'UTC') / 10) DESC, "TransactionGroup" DESC)`,
    where: `"deletedAt" IS NULL`,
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
