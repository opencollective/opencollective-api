import { randomBytes } from 'crypto';

import { isNil } from 'lodash';
import type {
  Association,
  BelongsToGetAssociationMixin,
  CreationOptional,
  ForeignKey,
  InferAttributes,
  InferCreationAttributes,
  NonAttribute,
} from 'sequelize';

import { crypto } from '../lib/encryption';
import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import sequelize, { DataTypes } from '../lib/sequelize';

import Collective from './Collective';
import { ModelWithPublicId } from './ModelWithPublicId';
import User from './User';

export type ApplicationType = 'apiKey' | 'oAuth';

class Application extends ModelWithPublicId<
  EntityShortIdPrefix.Application,
  InferAttributes<Application>,
  InferCreationAttributes<Application>
> {
  public static readonly nanoIdPrefix = EntityShortIdPrefix.Application;
  public static readonly tableName = 'Applications' as const;

  declare public readonly id: CreationOptional<number>;
  declare public CollectiveId: number;
  declare public collective?: NonAttribute<Collective>;
  declare public CreatedByUserId: ForeignKey<User['id']> | null;
  declare public type: ApplicationType | null;
  declare public apiKey: string | null;
  declare public clientId: string | null;
  declare public clientSecret: string | null;
  declare public callbackUrl: string | null;
  declare public name: string | null;
  declare public description: string | null;
  declare public disabled: CreationOptional<boolean | null>;
  declare public preAuthorize2FA: CreationOptional<boolean>;
  declare public createdAt: CreationOptional<Date>;
  declare public updatedAt: CreationOptional<Date>;
  declare public deletedAt: CreationOptional<Date | null>;
  declare public data: Record<string, unknown> | null;

  declare public createdByUser: NonAttribute<User>;
  declare getCreatedByUser: BelongsToGetAssociationMixin<User>;

  declare static associations: {
    createdByUser: Association<Application, User>;
  };

  get info(): NonAttribute<Partial<Application>> {
    return {
      publicId: this.publicId,
      name: this.name,
      description: this.description,
      apiKey: this.apiKey,
      clientId: this.clientId,
      clientSecret: this.clientSecret,
      callbackUrl: this.callbackUrl,
    };
  }

  get publicInfo(): NonAttribute<Partial<Application>> {
    return {
      id: this.id,
      publicId: this.publicId,
      name: this.name,
      description: this.description,
      type: this.type,
      CreatedByUserId: this.CreatedByUserId,
      CollectiveId: this.CollectiveId,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      deletedAt: this.deletedAt,
    };
  }
}

Application.init(
  {
    id: {
      type: DataTypes.INTEGER,
      primaryKey: true,
      autoIncrement: true,
    },
    publicId: {
      type: DataTypes.STRING,
      unique: true,
    },
    CollectiveId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Collectives',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
    },
    CreatedByUserId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Users',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
    },
    type: {
      type: DataTypes.ENUM,
      values: ['apiKey', 'oAuth'],
    },
    apiKey: {
      type: DataTypes.STRING,
    },
    clientId: {
      type: DataTypes.STRING,
    },
    clientSecret: {
      type: DataTypes.STRING,
      get() {
        const encrypted = this.getDataValue('clientSecret');
        return isNil(encrypted) ? null : crypto.decrypt(encrypted);
      },
      set(value: string) {
        this.setDataValue('clientSecret', crypto.encrypt(value));
      },
    },
    callbackUrl: {
      type: DataTypes.STRING,
    },
    name: {
      type: DataTypes.STRING,
    },
    description: {
      type: DataTypes.STRING,
    },
    disabled: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },
    preAuthorize2FA: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
      allowNull: false,
    },
    createdAt: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    },
    updatedAt: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    },
    deletedAt: {
      type: DataTypes.DATE,
    },
    data: {
      type: DataTypes.JSONB,
    },
  },
  {
    sequelize,
    modelName: 'Application',
    paranoid: true,
    hooks: {
      // Credentials are always generated server-side, whatever the caller passes in
      beforeCreate(application) {
        if (application.type === 'apiKey') {
          application.apiKey = randomBytes(20).toString('hex');
        }
        if (application.type === 'oAuth') {
          application.clientId = randomBytes(10).toString('hex'); // Will be 20 length in ascii
          application.clientSecret = randomBytes(20).toString('hex'); // Will be 40 length in ascii
        }
      },
    },
  },
);

export default Application;
