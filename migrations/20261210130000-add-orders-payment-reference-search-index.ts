'use strict';

import type { QueryInterface } from 'sequelize';

import { createIndexesConcurrently, dropIndexesConcurrently } from './lib/concurrent-indexes';

/**
 * Trigram index for searching contributions by their manual payment reference (`data.paymentReference`),
 * mirroring "Orders_data_ponumber_search_idx". Built after the payment reference backfill.
 * `createIndexesConcurrently` drops an invalid leftover of a canceled build, so re-running is safe.
 */
const INDEXES = [
  {
    name: 'Orders_data_paymentReference_search_idx',
    table: 'Orders',
    definition: `USING gist((data->>'paymentReference') gist_trgm_ops)
      INCLUDE (
        description,
        tags,
        id,
        "SubscriptionId",
        "createdAt",
        "CollectiveId",
        "FromCollectiveId",
        "CreatedByUserId",
        "status",
        "TierId",
        "interval",
        "totalAmount",
        "currency",
        "PaymentMethodId",
        "deletedAt"
      )`,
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
