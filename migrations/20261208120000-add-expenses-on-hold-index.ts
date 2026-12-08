'use strict';

import { QueryInterface } from 'sequelize';

import { createIndexesConcurrently, dropIndexesConcurrently } from './lib/concurrent-indexes';

/**
 * Index of the expenses that are on hold. The host dashboard's "On hold" filter and counter (`status: [ON_HOLD]` in
 * `ExpensesCollectionQuery`) start from the set of on-hold expenses, and no other index can find them: without this
 * one, Postgres reads the whole "Expenses" table to collect a few hundred rows (about 110 ms on 1M expenses).
 *
 * Partial on `"onHold" = TRUE AND "deletedAt" IS NULL`, the exact predicate of that query, so it only holds the
 * expenses that are on hold.
 *
 * Measured on 1M expenses (600 on hold): 0.1 s to build, 32 kB.
 *
 * Built with `CREATE INDEX CONCURRENTLY`: it holds a `SHARE UPDATE EXCLUSIVE` lock on "Expenses" (as `ANALYZE` does),
 * which blocks neither reads nor writes, only schema changes and `VACUUM` on that table. It waits for the transactions
 * that are open on the table when it starts. The helper then runs `ANALYZE "Expenses"` (0.6 s on 1M expenses).
 */

const INDEXES = [
  {
    table: 'Expenses',
    name: 'expenses__on_hold',
    definition: `("id")`,
    where: `"onHold" = TRUE AND "deletedAt" IS NULL`,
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
