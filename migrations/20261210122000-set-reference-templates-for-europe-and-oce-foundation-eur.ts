'use strict';

import type { QueryInterface } from 'sequelize';

/**
 * Moves the payment references that two hosts built by hand in their instructions into the structured
 * `referenceTemplate`. Each statement is guarded by provider id, account slug and the exact instructions
 * text, so it is a no-op anywhere else (e.g. dev and test databases).
 */
module.exports = {
  async up(queryInterface: QueryInterface) {
    // europe: move "{collective} donation <id>" into the structured reference
    await queryInterface.sequelize.query(`
      UPDATE "ManualPaymentProviders" m
      SET "referenceTemplate" = '{collective} donation {contributionId}',
          instructions = replace(m.instructions, '"{collective} donation {reference}"', '"{reference}"'),
          "updatedAt" = now()
      FROM "Collectives" c
      WHERE m.id = 1682
        AND c.id = m."CollectiveId" AND c.slug = 'europe'
        AND m."deletedAt" IS NULL
        AND m.instructions LIKE '%"{collective} donation {reference}"%'
    `);

    // oce-foundation-eur: put the collective slug in the reference and drop the "Detail" line
    await queryInterface.sequelize.query(`
      UPDATE "ManualPaymentProviders" m
      SET "referenceTemplate" = '{collective} {contributionId}',
          instructions = replace(m.instructions, 'Detail: {collective}<br />', ''),
          "updatedAt" = now()
      FROM "Collectives" c
      WHERE m.id = 2288
        AND c.id = m."CollectiveId" AND c.slug = 'oce-foundation-eur'
        AND m."deletedAt" IS NULL
        AND m.instructions LIKE '%Detail: {collective}<br />%'
    `);
  },

  async down() {
    // No rollback: the previous instructions are not kept, and the reference template column is dropped
    // by the previous migration's down() anyway.
  },
};
