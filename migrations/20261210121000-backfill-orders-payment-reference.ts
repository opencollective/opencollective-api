'use strict';

import type { QueryInterface } from 'sequelize';

/**
 * Before the payment reference template existed, the reference shown to contributors of manual payment
 * providers was always the order id. Store it on these orders so they can be searched by reference.
 * Orders without a ManualPaymentProviderId (legacy manual payments) are left alone.
 */
module.exports = {
  async up(queryInterface: QueryInterface) {
    await queryInterface.sequelize.query(`
      UPDATE "Orders"
      SET "data" = jsonb_set(COALESCE("data", '{}'::jsonb), '{paymentReference}', to_jsonb("id"::text))
      WHERE "ManualPaymentProviderId" IS NOT NULL
      AND ("data"->>'paymentReference') IS NULL
    `);
  },

  async down(queryInterface: QueryInterface) {
    // Only remove the references that match what the backfill wrote
    await queryInterface.sequelize.query(`
      UPDATE "Orders"
      SET "data" = "data" - 'paymentReference'
      WHERE "ManualPaymentProviderId" IS NOT NULL
      AND ("data"->>'paymentReference') = "id"::text
    `);
  },
};
