'use strict';

import type { QueryInterface } from 'sequelize';

import logger from '../server/lib/logger';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface: QueryInterface) {
    await queryInterface.sequelize.query(`
      UPDATE "Collectives"
      SET "settings" = "settings" - 'canHostAccounts'
      WHERE "settings" ? 'canHostAccounts'
      AND "deletedAt" IS NULL
    `);
  },

  async down() {
    logger.info('This migration is irreversible');
  },
};
