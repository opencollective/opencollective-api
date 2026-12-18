import { DataTypes, QueryInterface } from 'sequelize';

module.exports = {
  async up(queryInterface: QueryInterface) {
    const reference = (model: string, onDelete: string, allowNull = false) => ({
      type: DataTypes.INTEGER,
      allowNull,
      references: { model, key: 'id' },
      onDelete,
      onUpdate: 'CASCADE',
    });

    await queryInterface.createTable('FiscalHostBlockedAccounts', {
      id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
      HostCollectiveId: reference('Collectives', 'CASCADE'),
      CollectiveId: reference('Collectives', 'CASCADE'),
      SourceCollectiveId: reference('Collectives', 'CASCADE'),
      CreatedByUserId: reference('Users', 'SET NULL', true),
      reason: { type: DataTypes.TEXT, allowNull: false },
      data: { type: DataTypes.JSONB, allowNull: true },
      createdAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
      updatedAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
      deletedAt: { type: DataTypes.DATE },
    });

    await queryInterface.addIndex(
      'FiscalHostBlockedAccounts',
      ['HostCollectiveId', 'CollectiveId', 'SourceCollectiveId'],
      {
        unique: true,
        where: { deletedAt: null },
      },
    );
  },

  async down(queryInterface: QueryInterface) {
    await queryInterface.dropTable('FiscalHostBlockedAccounts');
  },
};
