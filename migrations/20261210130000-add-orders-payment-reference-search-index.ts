'use strict';

import type { QueryInterface } from 'sequelize';

/**
 * Trigram index for searching contributions by their manual payment reference (`data.paymentReference`),
 * mirroring "Orders_data_ponumber_search_idx".
 */
module.exports = {
  async up(queryInterface: QueryInterface) {
    await queryInterface.sequelize.query(`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS "Orders_data_paymentReference_search_idx"
      ON "Orders" USING gist((data->>'paymentReference') gist_trgm_ops)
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
      );
    `);
  },

  async down(queryInterface: QueryInterface) {
    await queryInterface.sequelize.query(
      `DROP INDEX CONCURRENTLY IF EXISTS "Orders_data_paymentReference_search_idx";`,
    );
  },
};
