import {
  BelongsToGetAssociationMixin,
  CreationOptional,
  DataTypes,
  ForeignKey,
  InferAttributes,
  InferCreationAttributes,
  NonAttribute,
} from 'sequelize';

import { roles } from '../constants';
import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import sequelize from '../lib/sequelize';

import Collective from './Collective';
import { ModelWithPublicId } from './ModelWithPublicId';
import UploadedFile from './UploadedFile';
import User from './User';

class Agreement extends ModelWithPublicId<
  EntityShortIdPrefix.Agreement,
  InferAttributes<Agreement>,
  InferCreationAttributes<Agreement>
> {
  public static readonly nanoIdPrefix = EntityShortIdPrefix.Agreement;
  public static readonly tableName = 'Agreements' as const;

  declare id: CreationOptional<number>;
  declare title: string;
  declare notes: string | null;
  declare expiresAt: CreationOptional<Date | null>;

  declare UserId: ForeignKey<User['id']> | null;
  declare User?: User;
  declare getUser: BelongsToGetAssociationMixin<User>;

  declare HostCollectiveId: ForeignKey<Collective['id']> | null;
  declare Host?: NonAttribute<Collective>;
  declare getHost: BelongsToGetAssociationMixin<Collective>;

  declare CollectiveId: ForeignKey<Collective['id']> | null;
  declare Collective?: NonAttribute<Collective>;
  declare getCollective: BelongsToGetAssociationMixin<Collective>;

  declare UploadedFileId: ForeignKey<UploadedFile['id']> | null;
  declare UploadedFile?: NonAttribute<UploadedFile>;
  declare getUploadedFile: BelongsToGetAssociationMixin<UploadedFile>;

  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  get info(): NonAttribute<
    Pick<
      Agreement,
      | 'id'
      | 'publicId'
      | 'title'
      | 'notes'
      | 'UserId'
      | 'CollectiveId'
      | 'HostCollectiveId'
      | 'createdAt'
      | 'updatedAt'
      | 'deletedAt'
      | 'expiresAt'
    >
  > {
    return {
      id: this.id,
      publicId: this.publicId,
      title: this.title,
      notes: this.notes,
      UserId: this.UserId,
      CollectiveId: this.CollectiveId,
      HostCollectiveId: this.HostCollectiveId,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      deletedAt: this.deletedAt,
      expiresAt: this.expiresAt,
    };
  }

  public static canSeeAgreementsForHostCollectiveId = (remoteUser: User, hostCollectiveId: number): boolean => {
    if (!remoteUser) {
      return false;
    } else {
      return remoteUser.isAdmin(hostCollectiveId) || remoteUser.hasRole(roles.ACCOUNTANT, hostCollectiveId);
    }
  };
}

Agreement.init(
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
    title: {
      type: DataTypes.STRING,
      allowNull: false,
      set(val: string) {
        this.setDataValue('title', val?.trim());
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
        len: [0, 3000],
      },
    },
    expiresAt: {
      allowNull: true,
      type: DataTypes.DATE,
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
    UploadedFileId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'UploadedFiles' },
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
    tableName: 'Agreements',
    paranoid: true,
  },
);

export default Agreement;
