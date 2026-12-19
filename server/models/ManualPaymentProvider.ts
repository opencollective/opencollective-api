import { unescape } from 'lodash';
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
 * Max length of a payment reference template. The EPC QR code remittance field is limited to 140 characters.
 */
const REFERENCE_TEMPLATE_MAX_LENGTH = 140;

/** Default payment reference when the provider has no `referenceTemplate` */
export const DEFAULT_MANUAL_PAYMENT_REFERENCE_TEMPLATE = '{contributionId}';

/**
 * Plain-text template for payment reference: strips HTML (without encoding entities) and collapses
 * whitespace, since line breaks would corrupt the EPC QR code payload. Entities are decoded before
 * stripping, so that saving a returned template again leaves it unchanged (`&lt;b&gt;` does not become `<b>`).
 */
const sanitizeManualPaymentProviderReferenceTemplate = (value: string): string | null => {
  const trimmed = unescape(stripHTML(unescape(value ?? '')))
    .replace(/\s+/g, ' ')
    .trim();
  return trimmed === '' ? null : trimmed;
};

/**
 * Resolves the payment reference for an order from the provider's `referenceTemplate`.
 * Must stay in sync with `resolvePaymentReferenceFromTemplate` in the frontend, which renders the
 * same reference on the contribution success page and in the EPC QR code.
 */
export const resolveManualPaymentReference = (
  referenceTemplate: string | null | undefined,
  values: { orderId: number; amount: string; collectiveSlug: string },
): string => {
  const template = referenceTemplate?.trim() || DEFAULT_MANUAL_PAYMENT_REFERENCE_TEMPLATE;
  const replacements: Record<string, string> = {
    contributionId: values.orderId.toString(),
    OrderId: values.orderId.toString(),
    amount: values.amount,
    collective: values.collectiveSlug,
  };
  return template.replace(/{([^\s{}][\s\S]*?)}/g, (match, key: string) =>
    Object.hasOwn(replacements, key) ? replacements[key] : match,
  );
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
  declare public icon: CreationOptional<string | null>;
  declare public data: CreationOptional<ManualPaymentProviderData | null>;
  declare public referenceTemplate: CreationOptional<string | null>;
  declare public order: CreationOptional<number>;
  declare public archivedAt: CreationOptional<Date | null>;
  declare public createdAt: CreationOptional<Date>;
  declare public updatedAt: CreationOptional<Date>;
  declare public deletedAt: CreationOptional<Date | null>;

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
      validate: {
        len: {
          args: [0, REFERENCE_TEMPLATE_MAX_LENGTH],
          msg: `Payment reference template must be at most ${REFERENCE_TEMPLATE_MAX_LENGTH} characters`,
        },
        notReferenceVariable(value: string | null) {
          if (value?.includes('{reference}')) {
            throw new Error('Payment reference template cannot contain the {reference} variable');
          }
        },
      },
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
