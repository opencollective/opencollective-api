'use strict';

import { QueryInterface, QueryTypes } from 'sequelize';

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
 *
 * These `settings` copies are the last record of the values copied by 20261204180000. If an account has one of them in
 * `settings` but not in `data` (a write from the previous release, made with a copy of `data` loaded before the
 * migration, or a settings write made through the previous release), this migration stops before removing anything,
 * so that platform staff can set the right value in `data` first.
 */

const dataHas = (key: string) => `COALESCE(jsonb_typeof("data") = 'object' AND "data" ? '${key}', FALSE)`;

module.exports = {
  async up(queryInterface: QueryInterface) {
    const missingInData = await queryInterface.sequelize.query<{ id: number; keys: string[] }>(
      `
        SELECT id, ARRAY_REMOVE(ARRAY[
          CASE WHEN NULLIF("settings"->'budget'->'version', '""'::jsonb) <> 'null'::jsonb AND NOT ${dataHas('budgetVersion')}
            THEN 'budget.version' END,
          CASE WHEN "settings"->'isPlatformRevenueDirectlyCollected' <> 'null'::jsonb AND NOT ${dataHas('isPlatformRevenueDirectlyCollected')}
            THEN 'isPlatformRevenueDirectlyCollected' END,
          CASE WHEN "settings"->'newPlatformTipsLedger' <> 'null'::jsonb AND NOT ${dataHas('newPlatformTipsLedger')}
            THEN 'newPlatformTipsLedger' END
        ], NULL) AS keys
        FROM "Collectives"
        WHERE jsonb_typeof("settings") = 'object'
        AND (
          (NULLIF("settings"->'budget'->'version', '""'::jsonb) <> 'null'::jsonb AND NOT ${dataHas('budgetVersion')})
          OR ("settings"->'isPlatformRevenueDirectlyCollected' <> 'null'::jsonb AND NOT ${dataHas('isPlatformRevenueDirectlyCollected')})
          OR ("settings"->'newPlatformTipsLedger' <> 'null'::jsonb AND NOT ${dataHas('newPlatformTipsLedger')})
        )
        ORDER BY id
      `,
      { type: QueryTypes.SELECT },
    );
    if (missingInData.length > 0) {
      const list = missingInData.map(({ id, keys }) => `#${id} (${keys.join(', ')})`).join('; ');
      throw new Error(
        `Internal flags found in settings but not in data, set them in data (or remove them from settings) first: ${list}`,
      );
    }

    await queryInterface.sequelize.query(`
      UPDATE "Collectives"
      SET "settings" = CASE
        WHEN jsonb_typeof("settings"->'budget') = 'object' AND ("settings"->'budget') - 'version' <> '{}'::jsonb
        THEN jsonb_set("settings", '{budget}', ("settings"->'budget') - 'version')
        WHEN jsonb_typeof("settings"->'budget') = 'object'
        THEN "settings" - 'budget'
        ELSE "settings"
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
          'newPlatformTipsLedger', "data"->'newPlatformTipsLedger'
        ))
        || (CASE WHEN "data" ? 'budgetVersion' AND "data"->'budgetVersion' <> 'null'::jsonb
          AND COALESCE(jsonb_typeof("settings"->'budget'), 'null') IN ('object', 'null') THEN
          jsonb_build_object('budget',
            (CASE WHEN jsonb_typeof("settings"->'budget') = 'object' THEN "settings"->'budget' ELSE '{}'::jsonb END)
            || jsonb_build_object('version', "data"->'budgetVersion'))
        ELSE '{}'::jsonb END)
      WHERE jsonb_typeof("data") = 'object'
      AND ("data" ? 'budgetVersion' OR "data" ? 'isPlatformRevenueDirectlyCollected' OR "data" ? 'newPlatformTipsLedger')
    `);
  },
};
