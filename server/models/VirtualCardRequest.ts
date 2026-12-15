import {
  BelongsToGetAssociationMixin,
  CreationOptional,
  DataTypes,
  ForeignKey,
  InferAttributes,
  InferCreationAttributes,
  NonAttribute,
} from 'sequelize';

import { SupportedCurrency } from '../constants/currencies';
import { VirtualCardLimitIntervals } from '../constants/virtual-cards';
import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import sequelize from '../lib/sequelize';

import Collective from './Collective';
import { ModelWithPublicId } from './ModelWithPublicId';
import User from './User';
import VirtualCard from './VirtualCard';

export enum VirtualCardRequestStatus {
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  PENDING = 'PENDING',
}

class VirtualCardRequest extends ModelWithPublicId<
  EntityShortIdPrefix.VirtualCardRequest,
  InferAttributes<VirtualCardRequest>,
  InferCreationAttributes<VirtualCardRequest>
> {
  public static readonly nanoIdPrefix = EntityShortIdPrefix.VirtualCardRequest;
  public static readonly tableName = 'VirtualCardRequests' as const;

  declare id: CreationOptional<number>;
  declare purpose: string;
  declare notes: string;
  declare status: CreationOptional<VirtualCardRequestStatus>;
  declare currency: SupportedCurrency;
  declare spendingLimitAmount: number;
  declare spendingLimitInterval: VirtualCardLimitIntervals;

  declare UserId: ForeignKey<User['id']> | null;
  declare user?: NonAttribute<User>;
  declare getUser: BelongsToGetAssociationMixin<User>;

  declare HostCollectiveId: ForeignKey<Collective['id']> | null;
  declare host?: NonAttribute<Collective>;
  declare getHost: BelongsToGetAssociationMixin<Collective>;

  declare CollectiveId: ForeignKey<Collective['id']> | null;
  declare collective?: NonAttribute<Collective>;
  declare getCollective: BelongsToGetAssociationMixin<Collective>;

  declare VirtualCardId: ForeignKey<VirtualCard['id']> | null;
  declare virtualCard?: NonAttribute<VirtualCard>;
  declare getVirtualCard: BelongsToGetAssociationMixin<VirtualCard>;

  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  get info(): NonAttribute<
    Pick<
      VirtualCardRequest,
      | 'id'
      | 'publicId'
      | 'purpose'
      | 'notes'
      | 'status'
      | 'currency'
      | 'spendingLimitAmount'
      | 'spendingLimitInterval'
      | 'UserId'
      | 'CollectiveId'
      | 'HostCollectiveId'
      | 'createdAt'
      | 'updatedAt'
      | 'deletedAt'
    >
  > {
    return {
      id: this.id,
      publicId: this.publicId,
      purpose: this.purpose,
      notes: this.notes,
      status: this.status,
      currency: this.currency,
      spendingLimitAmount: this.spendingLimitAmount,
      spendingLimitInterval: this.spendingLimitInterval,
      UserId: this.UserId,
      CollectiveId: this.CollectiveId,
      HostCollectiveId: this.HostCollectiveId,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      deletedAt: this.deletedAt,
    };
  }
}

VirtualCardRequest.init(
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
    purpose: {
      type: DataTypes.STRING,
      allowNull: false,
      set(val: string) {
        this.setDataValue('purpose', val?.trim());
      },
      validate: {
        len: [1, 60],
        notEmpty: true,
      },
    },
    notes: {
      type: DataTypes.TEXT,
      allowNull: true,
      set(val: string) {
        this.setDataValue('notes', val?.trim());
      },
      validate: {
        len: [1, 3000],
        notEmpty: true,
      },
    },
    status: {
      type: DataTypes.ENUM(
        VirtualCardRequestStatus.APPROVED,
        VirtualCardRequestStatus.PENDING,
        VirtualCardRequestStatus.REJECTED,
      ),
      allowNull: false,
      defaultValue: VirtualCardRequestStatus.PENDING,
    },
    currency: {
      allowNull: false,
      type: DataTypes.TEXT,
    },
    spendingLimitAmount: {
      allowNull: false,
      type: DataTypes.INTEGER,
    },
    spendingLimitInterval: {
      allowNull: false,
      type: DataTypes.TEXT,
    },
    UserId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'Users' },
      allowNull: true,
      onDelete: 'CASCADE',
      onUpdate: 'CASCADE',
    },
    HostCollectiveId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'Collectives' },
      allowNull: true,
      onDelete: 'CASCADE',
      onUpdate: 'CASCADE',
    },
    CollectiveId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'Collectives' },
      allowNull: true,
      onDelete: 'CASCADE',
      onUpdate: 'CASCADE',
    },
    createdAt: {
      allowNull: false,
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    },
    updatedAt: {
      allowNull: false,
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    },
    deletedAt: {
      allowNull: true,
      type: DataTypes.DATE,
    },
  },
  {
    sequelize,
    tableName: 'VirtualCardRequests',
    paranoid: true,
  },
);

export default VirtualCardRequest;
