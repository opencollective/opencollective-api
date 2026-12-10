import {
  CreationOptional,
  DataTypes,
  ForeignKey,
  InferAttributes,
  InferCreationAttributes,
  Transaction,
} from 'sequelize';

import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import { optsSanitizedSimplifiedWithImages, sanitizeHTML, stripHTML } from '../lib/sanitize-html';
import sequelize from '../lib/sequelize';
import { RecipientAccount } from '../types/transferwise';

import type { Collective } from '.';
import { ModelWithPublicId } from './ModelWithPublicId';
import { Order } from '.';

export type ManualPaymentProviderData = {
  accountDetails?: RecipientAccount | Record<string, unknown>;
  BalanceAccountingCategoryId?: number | null;
};

/**
 * Enum for ManualPaymentProvider types
 */
export enum ManualPaymentProviderTypes {
  BANK_TRANSFER = 'BANK_TRANSFER',
  OTHER = 'OTHER',
}

/**
 * Sanitize instructions HTML to prevent XSS
 */
export const sanitizeManualPaymentProviderInstructions = (instructions: string): string =>
  sanitizeHTML(instructions, optsSanitizedSimplifiedWithImages);

/**
 * Plain-text template for payment reference (no HTML); strips tags for safety.
 */
const sanitizeManualPaymentProviderReferenceTemplate = (value: string): string | null => {
  const trimmed = stripHTML(value ?? '').trim();
  return trimmed === '' ? null : trimmed;
};

/**
 * Sequelize model to represent a ManualPaymentProvider, linked to the `ManualPaymentProviders` table.
 * These are custom payment methods that hosts can define for contributors to use when making
 * manual payments (bank transfers, etc).
 */
class ManualPaymentProvider extends ModelWithPublicId<
  EntityShortIdPrefix.ManualPaymentProvider,
  InferAttributes<ManualPaymentProvider>,
  InferCreationAttributes<ManualPaymentProvider>
> {
  public static readonly nanoIdPrefix = EntityShortIdPrefix.ManualPaymentProvider;
  public static readonly tableName = 'ManualPaymentProviders' as const;
  declare public readonly id: CreationOptional<number>;
  declare public CollectiveId: ForeignKey<Collective['id']>;
  declare public type: ManualPaymentProviderTypes;
  declare public name: string;
  declare public instructions: string;
  declare public icon: CreationOptional<string>;
  declare public data: CreationOptional<ManualPaymentProviderData | null>;
  declare public referenceTemplate: CreationOptional<string | null>;
  declare public order: CreationOptional<number>;
  declare public archivedAt: CreationOptional<Date>;
  declare public createdAt: CreationOptional<Date>;
  declare public updatedAt: CreationOptional<Date>;
  declare public deletedAt: CreationOptional<Date>;

  // Associations
  declare public collective?: Collective;

  /**
   * Check if this provider can be deleted (no orders reference it)
   */
  async canBeDeleted({ transaction }: { transaction: Transaction }): Promise<boolean> {
    const orderCount = await Order.count({
      where: { ManualPaymentProviderId: this.id },
      transaction,
    });

    return orderCount === 0;
  }

  /**
   * Archive this provider (set archivedAt)
   */
  async archive({ transaction }: { transaction: Transaction }): Promise<ManualPaymentProvider> {
    return this.update({ archivedAt: new Date() }, { transaction });
  }

  /**
   * Get a minimal representation of this provider
   */
  activity() {
    return {
      id: this.id,
      name: this.name,
      type: this.type,
      instructions: this.instructions,
      icon: this.icon,
      data: this.data,
      referenceTemplate: this.referenceTemplate,
      order: this.order,
      archivedAt: this.archivedAt,
    };
  }
}

// Link the model to database fields
ManualPaymentProvider.init(
  {
    publicId: {
      type: DataTypes.STRING,
      unique: true,
    },
    id: {
      type: DataTypes.INTEGER,
      primaryKey: true,
      autoIncrement: true,
    },
    CollectiveId: {
      type: DataTypes.INTEGER,
      references: { model: 'Collectives', key: 'id' },
      onDelete: 'CASCADE',
      onUpdate: 'CASCADE',
      allowNull: false,
    },
    type: {
      type: DataTypes.ENUM(...Object.values(ManualPaymentProviderTypes)),
      allowNull: false,
      validate: {
        isIn: {
          args: [Object.values(ManualPaymentProviderTypes)],
          msg: `Must be one of ${Object.values(ManualPaymentProviderTypes)}`,
        },
      },
    },
    name: {
      type: DataTypes.STRING,
      allowNull: false,
      validate: {
        notEmpty: { msg: 'Name is required' },
      },
    },
    instructions: {
      type: DataTypes.TEXT,
      allowNull: false,
      validate: {
        notEmpty: { msg: 'Instructions are required' },
      },
      set(value: string) {
        this.setDataValue('instructions', sanitizeManualPaymentProviderInstructions(value));
      },
    },
    icon: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    data: {
      type: DataTypes.JSONB,
      allowNull: true,
    },
    referenceTemplate: {
      type: DataTypes.TEXT,
      allowNull: true,
      set(value: string | null | undefined) {
        if (value === null || value === undefined) {
          this.setDataValue('referenceTemplate', null);
        } else {
          this.setDataValue('referenceTemplate', sanitizeManualPaymentProviderReferenceTemplate(value));
        }
      },
    },
    order: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 0,
    },
    archivedAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    createdAt: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
      allowNull: false,
    },
    updatedAt: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
      allowNull: false,
    },
    deletedAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
  },
  {
    sequelize,
    paranoid: true,
    tableName: 'ManualPaymentProviders',
  },
);

export default ManualPaymentProvider;
