'use strict';

import type { QueryInterface } from 'sequelize';

import { updateEnum } from './lib/helpers';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface: QueryInterface) {
    await queryInterface.sequelize.query(`
      ALTER TYPE "enum_LegalDocuments_requestStatus"
      ADD VALUE IF NOT EXISTS 'EXPIRED'
    `);
  },

  async down(queryInterface: QueryInterface) {
    await updateEnum(
      queryInterface,
      'LegalDocuments',
      'requestStatus',
      'enum_LegalDocuments_requestStatus',
      ['NOT_REQUESTED', 'REQUESTED', 'RECEIVED', 'ERROR', 'INVALID'],
      { isArray: false },
    );
  },
};
