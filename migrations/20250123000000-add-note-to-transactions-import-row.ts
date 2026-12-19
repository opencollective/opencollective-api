'use strict';

module.exports = {
  up: async (queryInterface: import('sequelize').QueryInterface, Sequelize: typeof import('sequelize')) => {
    await queryInterface.addColumn('TransactionsImportsRows', 'note', {
      type: Sequelize.TEXT,
      allowNull: true,
    });
  },

  down: async (queryInterface: import('sequelize').QueryInterface) => {
    await queryInterface.removeColumn('TransactionsImportsRows', 'note');
  },
};
