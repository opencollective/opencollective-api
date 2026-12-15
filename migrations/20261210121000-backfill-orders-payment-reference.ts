'use strict';

import type { QueryInterface } from 'sequelize';

/** Production-only guard: provider 1682 must belong to the `europe` host (no-op in dev and test databases) */
const EUROPE_PROVIDER_GUARD = `
  EXISTS (
    SELECT 1
    FROM "ManualPaymentProviders" m
    JOIN "Collectives" h ON h.id = m."CollectiveId"
    WHERE m.id = 1682 AND h.slug = 'europe'
  )
`;

/**
 * Before the payment reference template existed, the reference shown to contributors of manual payment
 * providers was always the order id. Store it on these orders so they can be searched by reference.
 * Orders without a ManualPaymentProviderId (legacy manual payments) are left alone.
 *
 * Exception: `europe` (provider 1682) asked contributors to send "{collective} donation {reference}", so its
 * orders get `<collective slug> donation <id>`. This runs first, so the generic statement skips them.
 */
module.exports = {
  async up(queryInterface: QueryInterface) {
    await queryInterface.sequelize.query(`
      UPDATE "Orders" o
      SET "data" = jsonb_set(COALESCE(o."data", '{}'::jsonb), '{paymentReference}', to_jsonb(c.slug || ' donation ' || o.id))
      FROM "Collectives" c
      WHERE o."ManualPaymentProviderId" = 1682 AND c.id = o."CollectiveId"
        AND (o."data"->>'paymentReference') IS NULL
        AND ${EUROPE_PROVIDER_GUARD}
    `);

    await queryInterface.sequelize.query(`
      UPDATE "Orders"
      SET "data" = jsonb_set(COALESCE("data", '{}'::jsonb), '{paymentReference}', to_jsonb("id"::text))
      WHERE "ManualPaymentProviderId" IS NOT NULL
      AND ("data"->>'paymentReference') IS NULL
    `);
  },

  /**
   * Only removes the values the backfill can have written. Orders created afterwards with the same value
   * (e.g. the default `{contributionId}` template) lose it too, which is harmless: the reference is then
   * resolved again from the provider template, giving the same value.
   */
  async down(queryInterface: QueryInterface) {
    await queryInterface.sequelize.query(`
      UPDATE "Orders" o
      SET "data" = o."data" - 'paymentReference'
      FROM "Collectives" c
      WHERE o."ManualPaymentProviderId" = 1682 AND c.id = o."CollectiveId"
        AND (o."data"->>'paymentReference') = c.slug || ' donation ' || o.id
        AND ${EUROPE_PROVIDER_GUARD}
    `);

    await queryInterface.sequelize.query(`
      UPDATE "Orders"
      SET "data" = "data" - 'paymentReference'
      WHERE "ManualPaymentProviderId" IS NOT NULL
      AND ("data"->>'paymentReference') = "id"::text
    `);
  },
};
