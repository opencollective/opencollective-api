'use strict';

import { QueryInterface } from 'sequelize';

/**
 * Follow-up to 20261204120000-move-internal-settings-flags-to-data: removes the old copies of the internal flags from
 * `Collectives.settings`. Nothing reads them there since that release, where they were only kept so that a rollback of
 * the code would still find them. Their values live in `data` (`budgetVersion`, `isPlatformRevenueDirectlyCollected`,
 * `newPlatformTipsLedger`).
 *
 * `settings.automaticBillingMigration` stays: the dashboard banner reads it.
 */

const KEYS = ['budget', 'isPlatformRevenueDirectlyCollected', 'newPlatformTipsLedger'];

module.exports = {
  async up(queryInterface: QueryInterface) {
    await queryInterface.sequelize.query(
      `
        UPDATE "Collectives"
        SET "settings" = "settings" - ARRAY[:keys]::text[]
        WHERE jsonb_typeof("settings") = 'object'
        AND "settings" ?| ARRAY[:keys]::text[]
      `,
      { replacements: { keys: KEYS } },
    );
  },

  async down(queryInterface: QueryInterface) {
    // Restores the copies from `data`, as 20261204120000 left them.
    await queryInterface.sequelize.query(`
      UPDATE "Collectives"
      SET "settings" = (CASE WHEN jsonb_typeof("settings") = 'object' THEN "settings" ELSE '{}'::jsonb END)
        || jsonb_strip_nulls(jsonb_build_object(
          'isPlatformRevenueDirectlyCollected', "data"->'isPlatformRevenueDirectlyCollected',
          'newPlatformTipsLedger', "data"->'newPlatformTipsLedger',
          'budget', CASE WHEN "data" ? 'budgetVersion' THEN jsonb_build_object('version', "data"->'budgetVersion') END
        ))
      WHERE jsonb_typeof("data") = 'object'
      AND ("data" ? 'budgetVersion' OR "data" ? 'isPlatformRevenueDirectlyCollected' OR "data" ? 'newPlatformTipsLedger')
    `);
  },
};
