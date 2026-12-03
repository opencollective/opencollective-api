'use strict';

module.exports = {
  async up(queryInterface: import('sequelize').QueryInterface) {
    await queryInterface.addIndex('PaymentMethods', ['uuid'], {
      concurrently: true,
      where: { deletedAt: null },
    });
  },

  async down(queryInterface: import('sequelize').QueryInterface) {
    await queryInterface.removeIndex('PaymentMethods', ['uuid']);
  },
};
