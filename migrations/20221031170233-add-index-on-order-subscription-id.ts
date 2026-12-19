'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface: import('sequelize').QueryInterface, Sequelize: typeof import('sequelize')) {
    await queryInterface.addIndex('Orders', ['SubscriptionId'], {
      concurrently: true,
      where: { deletedAt: null, SubscriptionId: { [Sequelize.Op.ne]: null } },
    });
  },

  async down(queryInterface: import('sequelize').QueryInterface) {
    await queryInterface.removeIndex('Orders', ['SubscriptionId']);
  },
};
