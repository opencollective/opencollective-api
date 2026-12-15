import { pick } from 'lodash';
import type { CreationOptional, InferAttributes, InferCreationAttributes } from 'sequelize';

import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../constants/paymentMethods';
import logger from '../lib/logger';
import sequelize, { DataTypes, Model } from '../lib/sequelize';

import type PaymentMethod from './PaymentMethod';

export enum AssetType {
  USER = 'USER',
  CREDIT_CARD = 'CREDIT_CARD',
  IP = 'IP',
  EMAIL_ADDRESS = 'EMAIL_ADDRESS',
  EMAIL_DOMAIN = 'EMAIL_DOMAIN',
}

/**
 * Sequelize model to represent an SuspendedAsset, linked to the `SuspendedAssets` table.
 */
class SuspendedAsset extends Model<InferAttributes<SuspendedAsset>, InferCreationAttributes<SuspendedAsset>> {
  public static readonly tableName = 'SuspendedAssets' as const;

  declare public readonly id: CreationOptional<number>;
  declare public type: AssetType;
  declare public reason: string;
  declare public fingerprint: string;
  declare public createdAt: CreationOptional<Date>;
  declare public updatedAt: CreationOptional<Date>;
  declare public deletedAt: Date | null;

  static async assertAssetIsNotSuspended({
    type,
    fingerprint,
  }: {
    type: AssetType;
    fingerprint: string;
  }): Promise<void> {
    const asset = await this.findOne({ where: { type, fingerprint } });
    if (asset) {
      const error = new Error(`Asset ${fingerprint} of type ${type} is suspended.`);
      logger.warn(`Suspended Asset: ${error.message}`);
      throw error;
    }
  }

  static async suspendCreditCard(paymentMethod: PaymentMethod | null | undefined, reason: string) {
    if (
      paymentMethod?.type === PAYMENT_METHOD_TYPE.CREDITCARD &&
      paymentMethod?.service === PAYMENT_METHOD_SERVICE.STRIPE
    ) {
      const { name, data } = paymentMethod;
      const where = {
        type: AssetType.CREDIT_CARD,
        fingerprint:
          data?.fingerprint ||
          [name, ...Object.values(pick(data, ['brand', 'expMonth', 'expYear', 'funding']))].join('-'),
      };

      const [asset] = await SuspendedAsset.findOrCreate({ where, defaults: { reason }, paranoid: false });
      return asset;
    }
  }
}

// Link the model to database fields
SuspendedAsset.init(
  {
    id: {
      type: DataTypes.INTEGER,
      primaryKey: true,
      autoIncrement: true,
    },
    type: {
      type: DataTypes.ENUM(...Object.values(AssetType)),
      allowNull: false,
    },
    reason: {
      type: DataTypes.STRING,
      allowNull: false,
    },
    fingerprint: {
      type: DataTypes.STRING,
      allowNull: false,
    },
    createdAt: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
      allowNull: false,
    },
    updatedAt: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    },
    deletedAt: {
      type: DataTypes.DATE,
    },
  },
  {
    sequelize,
    paranoid: true,
    tableName: 'SuspendedAssets',
  },
);

export default SuspendedAsset;
