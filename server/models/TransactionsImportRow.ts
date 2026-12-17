import type {
  BelongsToGetAssociationMixin,
  CreationOptional,
  ForeignKey,
  InferAttributes,
  InferCreationAttributes,
} from 'sequelize';

import { TransactionsImportRowStatus } from '../graphql/v2/enum/TransactionsImportRowStatus';
import type { BookedTransaction } from '../lib/gocardless/sync';
import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import sequelize, { DataTypes } from '../lib/sequelize';

import Expense from './Expense';
import { ModelWithPublicId } from './ModelWithPublicId';
import Order from './Order';
import TransactionsImport from './TransactionsImport';

class TransactionsImportRow extends ModelWithPublicId<
  EntityShortIdPrefix.TransactionsImportRow,
  InferAttributes<TransactionsImportRow>,
  InferCreationAttributes<TransactionsImportRow>
> {
  public static readonly nanoIdPrefix = EntityShortIdPrefix.TransactionsImportRow;
  public static readonly tableName = 'TransactionsImportsRows' as const;

  declare public id: CreationOptional<number>;
  declare public TransactionsImportId: ForeignKey<TransactionsImport['id']>;
  declare public ExpenseId: ForeignKey<Expense['id']> | null;
  declare public OrderId: ForeignKey<Order['id']> | null;
  declare public sourceId: string | null;
  declare public status: CreationOptional<TransactionsImportRowStatus | `${TransactionsImportRowStatus}`>;
  declare public description: CreationOptional<string>;
  declare public date: Date;
  declare public amount: number;
  declare public isUnique: CreationOptional<boolean>;
  declare public currency: string;
  declare public accountId: string | null;
  declare public rawValue: Record<string, unknown> | BookedTransaction | null;
  declare public note: string | null;
  declare public createdAt: CreationOptional<Date>;
  declare public updatedAt: CreationOptional<Date>;
  declare public deletedAt: Date | null;

  declare public import?: TransactionsImport;
  declare public getImport: BelongsToGetAssociationMixin<TransactionsImport>;
  declare public expense?: Expense;
  declare public getExpense: BelongsToGetAssociationMixin<Expense>;
  declare public order?: Order;
  declare public getOrder: BelongsToGetAssociationMixin<Order>;

  public isProcessed(): boolean {
    return this.status === 'LINKED' || this.status === 'IGNORED';
  }
}

TransactionsImportRow.init(
  {
    id: {
      type: DataTypes.INTEGER,
      allowNull: false,
      autoIncrement: true,
      primaryKey: true,
    },
    publicId: {
      type: DataTypes.STRING,
      unique: true,
    },
    TransactionsImportId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'TransactionsImports' },
      onDelete: 'CASCADE',
      onUpdate: 'CASCADE',
      allowNull: false,
    },
    ExpenseId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'Expenses' },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },
    OrderId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'Orders' },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },
    sourceId: {
      type: DataTypes.STRING,
      allowNull: true,
      validate: {
        notEmpty: true,
      },
    },
    status: {
      type: DataTypes.ENUM(...Object.values(TransactionsImportRowStatus)),
      defaultValue: 'PENDING',
      allowNull: false,
    },
    description: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: '',
    },
    date: {
      type: DataTypes.DATE,
      allowNull: false,
    },
    amount: {
      type: DataTypes.INTEGER,
      allowNull: false,
    },
    currency: {
      type: DataTypes.STRING(3),
      allowNull: false,
      set(val) {
        if (val && typeof val === 'string' && val.toUpperCase) {
          this.setDataValue('currency', val.toUpperCase());
        }
      },
    },
    accountId: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    isUnique: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: false,
    },
    rawValue: {
      type: DataTypes.JSONB,
      allowNull: true,
    },
    note: {
      type: DataTypes.TEXT,
      allowNull: true,
      validate: {
        len: [0, 5000],
      },
      set(val: string) {
        this.setDataValue('note', val?.trim() || null);
      },
    },
    createdAt: {
      type: DataTypes.DATE,
      allowNull: false,
      defaultValue: DataTypes.NOW,
    },
    updatedAt: {
      type: DataTypes.DATE,
      allowNull: false,
      defaultValue: DataTypes.NOW,
    },
    deletedAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
  },
  {
    sequelize,
    tableName: 'TransactionsImportsRows',
    paranoid: true, // For soft-deletion
    timestamps: true,
  },
);

export default TransactionsImportRow;
