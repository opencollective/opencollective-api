'use strict';

import { QueryInterface } from 'sequelize';

import { createIndexesConcurrently, dropIndexesConcurrently } from './lib/concurrent-indexes';

/**
 * Index for the transactions of an account filtered by kind, such as the public `/<slug>/transactions` page, which
 * filters on `ADDED_FUNDS`, `CONTRIBUTION`, `EXPENSE` and `BALANCE_TRANSFER` by default. On large hosts, most of the
 * host account's own transactions are `HOST_FEE` and `PAYMENT_PROCESSOR_FEE`, which this filter excludes.
 *
 * With `transactions__collective_id` alone, the page's `totalCount` reads every transaction of the account from the
 * table to check its kind. For Open Source Collective and its 37 children, that took 27 s to 70 s in production on
 * 2026-12-03. On a copy with 5.2M transactions on the host account and 380k on its children: 520k pages and 2.2 s
 * with everything in cache, down to 35k pages and 0.74 s with this index. Queries without a kind filter keep their
 * plan.
 *
 * Partial on `"deletedAt" IS NULL`: the model is paranoid.
 *
 * Measured on 19M transactions: 7 s to build, 145 MB.
 *
 * Built with `CREATE INDEX CONCURRENTLY`: it holds a `SHARE UPDATE EXCLUSIVE` lock on "Transactions" (as `ANALYZE`
 * does), which blocks neither reads nor writes, only schema changes and `VACUUM` on that table. It waits for the
 * transactions that are open on the table when it starts. The helper then runs `ANALYZE "Transactions"`.
 */

const INDEXES = [
  {
    table: 'Transactions',
    name: 'transactions__collective_id_kind',
    definition: `("CollectiveId", "kind")`,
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
