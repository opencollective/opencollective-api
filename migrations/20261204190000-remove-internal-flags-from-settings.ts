'use strict';

import { QueryInterface } from 'sequelize';

/**
 * Follow-up to 20261204180000-move-internal-settings-flags-to-data: removes the old copies of the internal flags from
 * `Collectives.settings`. Nothing reads them there since that release, where they were only kept so that a rollback of
 * the code would still find them. Their values live in `data` (`budgetVersion`, `isPlatformRevenueDirectlyCollected`,
 * `newPlatformTipsLedger`).
 *
 * Only `settings.budget.version` is removed from `settings.budget`; the `budget` key itself is removed only when
 * nothing else is left in it.
 *
 * `settings.automaticBillingMigration` stays: the dashboard banner reads it.
 *
 * Must be deployed after 20261204180000 is live: the code that ran before it reads these flags from `settings`.
 */

module.exports = {
  async up(queryInterface: QueryInterface) {
    await queryInterface.sequelize.query(`
      UPDATE "Collectives"
      SET "settings" = CASE
        WHEN jsonb_typeof("settings"->'budget') = 'object' AND ("settings"->'budget') - 'version' <> '{}'::jsonb
        THEN jsonb_set("settings", '{budget}', ("settings"->'budget') - 'version')
        ELSE "settings" - 'budget'
      END - 'isPlatformRevenueDirectlyCollected' - 'newPlatformTipsLedger'
      WHERE jsonb_typeof("settings") = 'object'
      AND (
        "settings"->'budget' ? 'version'
        OR "settings" ? 'isPlatformRevenueDirectlyCollected'
        OR "settings" ? 'newPlatformTipsLedger'
      )
    `);
  },

  async down(queryInterface: QueryInterface) {
    // Restores the copies from `data`, as 20261204180000 left them.
    await queryInterface.sequelize.query(`
      UPDATE "Collectives"
      SET "settings" = (CASE WHEN jsonb_typeof("settings") = 'object' THEN "settings" ELSE '{}'::jsonb END)
        || jsonb_strip_nulls(jsonb_build_object(
          'isPlatformRevenueDirectlyCollected', "data"->'isPlatformRevenueDirectlyCollected',
          'newPlatformTipsLedger', "data"->'newPlatformTipsLedger',
          'budget', CASE WHEN "data" ? 'budgetVersion' THEN
            (CASE WHEN jsonb_typeof("settings"->'budget') = 'object' THEN "settings"->'budget' ELSE '{}'::jsonb END)
            || jsonb_build_object('version', "data"->'budgetVersion')
          END
        ))
      WHERE jsonb_typeof("data") = 'object'
      AND ("data" ? 'budgetVersion' OR "data" ? 'isPlatformRevenueDirectlyCollected' OR "data" ? 'newPlatformTipsLedger')
    `);
  },
};
