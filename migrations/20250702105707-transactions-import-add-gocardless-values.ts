'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface: import('sequelize').QueryInterface) {
    await queryInterface.sequelize.query(`
      ALTER TYPE "enum_TransactionsImports_type" ADD VALUE IF NOT EXISTS 'GOCARDLESS';
    `);
  },

  async down(queryInterface: import('sequelize').QueryInterface) {
    await queryInterface.sequelize.query(`
      ALTER TYPE "enum_TransactionsImports_type" DROP VALUE IF EXISTS 'GOCARDLESS';
    `);
  },
};
