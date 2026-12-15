'use strict';

import { type QueryInterface, QueryTypes } from 'sequelize';
import { v4 as uuid } from 'uuid';

import logger from '../server/lib/logger';

/**
 * These keywords were added to `collectiveSlugReservedList`, but some accounts already use them as their slug.
 * Their profile URL conflicts with frontend/API routes, so we rename them to `{slug}-{random hash}`.
 *
 * Old and new slugs are recorded in `MigrationLogs`; `down` restores the slugs nothing else changed since.
 */

const MIGRATION_NAME = '20261214120000-rename-accounts-with-reserved-slugs';

const SLUGS_TO_RENAME = [
  'account',
  'accounts',
  'docs',
  'individual',
  'public',
  'security',
  'solutions',
  'static',
  'status',
  'user',
  'users',
];

type MigrationData = { updated: Array<{ id: number; from: string; to: string }> };

const getRandomHash = () => uuid().split('-')[0];

module.exports = {
  async up(queryInterface: QueryInterface) {
    const { sequelize } = queryInterface;
    await sequelize.transaction(async transaction => {
      // Deleted accounts included, since the unique index on slug covers them
      const accounts = await sequelize.query<{ id: number; slug: string }>(
        `SELECT id, slug FROM "Collectives" WHERE slug IN (:slugs) ORDER BY id FOR UPDATE`,
        { type: QueryTypes.SELECT, replacements: { slugs: SLUGS_TO_RENAME }, transaction },
      );

      const updated: MigrationData['updated'] = [];
      for (const { id, slug } of accounts) {
        let newSlug: string;
        let isTaken: boolean;
        do {
          newSlug = `${slug}-${getRandomHash()}`;
          const [existing] = await sequelize.query(`SELECT id FROM "Collectives" WHERE slug = :newSlug LIMIT 1`, {
            type: QueryTypes.SELECT,
            replacements: { newSlug },
            transaction,
          });
          isTaken = Boolean(existing);
        } while (isTaken);

        await sequelize.query(`UPDATE "Collectives" SET slug = :newSlug WHERE id = :id`, {
          replacements: { id, newSlug },
          transaction,
        });
        updated.push({ id, from: slug, to: newSlug });
      }

      const data: MigrationData = { updated };
      await sequelize.query(
        `
        INSERT INTO "MigrationLogs" ("type", "createdAt", "description", "data")
        VALUES ('MIGRATION', NOW(), :description, :data)
      `,
        { replacements: { description: MIGRATION_NAME, data: JSON.stringify(data) }, transaction },
      );
    });
  },

  /**
   * Restores the previous slugs, skipping the accounts whose slug was changed since or whose old slug was taken.
   * Skipped accounts are kept in the `MigrationLogs` entry; it is deleted once everything is restored.
   */
  async down(queryInterface: QueryInterface) {
    const { sequelize } = queryInterface;
    await sequelize.transaction(async transaction => {
      const [migrationLog] = await sequelize.query<{ id: number; data: MigrationData }>(
        `SELECT id, data FROM "MigrationLogs" WHERE type = 'MIGRATION' AND description = :description ORDER BY id DESC LIMIT 1`,
        { type: QueryTypes.SELECT, replacements: { description: MIGRATION_NAME }, transaction },
      );

      if (!migrationLog) {
        return;
      }

      const skipped: MigrationData['updated'] = [];
      for (const { id, from, to } of migrationLog.data.updated) {
        const [restored] = await sequelize.query(
          `
          UPDATE "Collectives"
          SET slug = :from
          WHERE id = :id
            AND slug = :to
            AND NOT EXISTS (SELECT 1 FROM "Collectives" WHERE slug = :from)
          RETURNING id
        `,
          { type: QueryTypes.SELECT, replacements: { id, from, to }, transaction },
        );
        if (!restored) {
          skipped.push({ id, from, to });
        }
      }

      if (skipped.length) {
        // Keep the mappings that could not be restored, so they can be handled manually
        logger.warn(`Could not restore the slug of ${skipped.length} account(s):`, JSON.stringify(skipped));
        await sequelize.query(`UPDATE "MigrationLogs" SET data = :data WHERE id = :id`, {
          replacements: { id: migrationLog.id, data: JSON.stringify({ updated: skipped }) },
          transaction,
        });
      } else {
        await sequelize.query(`DELETE FROM "MigrationLogs" WHERE id = :id`, {
          replacements: { id: migrationLog.id },
          transaction,
        });
      }
    });
  },
};
