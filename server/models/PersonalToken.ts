import { randomBytes } from 'crypto';

import { CreationOptional, ForeignKey, InferAttributes, InferCreationAttributes, NonAttribute } from 'sequelize';
import { z } from 'zod';

import oAuthScopes from '../constants/oauth-scopes';
import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import sequelize, { DataTypes } from '../lib/sequelize';

import Application from './Application';
import Collective from './Collective';
import { ModelWithPublicId } from './ModelWithPublicId';
import User from './User';

const personelTokenDataSchema = z
  .object({
    allowGraphQLV1: z.boolean().optional(),
    isSuspended: z.boolean().optional(),
  })
  .optional()
  .nullable();

class PersonalToken extends ModelWithPublicId<
  EntityShortIdPrefix.PersonalToken,
  InferAttributes<PersonalToken>,
  InferCreationAttributes<PersonalToken>
> {
  public static readonly nanoIdPrefix = EntityShortIdPrefix.PersonalToken;
  public static readonly tableName = 'PersonalTokens' as const;

  declare public readonly id: CreationOptional<number>;
  declare public token: string;
  declare public expiresAt: Date | null;
  declare public createdAt: CreationOptional<Date>;
  declare public updatedAt: CreationOptional<Date>;
  declare public deletedAt: CreationOptional<Date | null>;
  declare public lastUsedAt: CreationOptional<Date | null>;
  declare public data: z.infer<typeof personelTokenDataSchema> | null;
  declare public CollectiveId: number;
  declare public UserId: ForeignKey<User['id']>;
  declare public scope: oAuthScopes[] | null;
  declare public name: string | null;
  declare public preAuthorize2FA: CreationOptional<boolean>;

  declare public application?: NonAttribute<Application>;
  declare public user?: NonAttribute<User>;
  declare public collective?: NonAttribute<Collective>;

  public static generateToken(): string {
    return randomBytes(20).toString('hex');
  }

  hasScope(scope: `${oAuthScopes}`): boolean {
    return Boolean(this.scope && (this.scope as readonly string[]).includes(scope));
  }
}

PersonalToken.init(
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
    name: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    token: {
      type: DataTypes.STRING,
      allowNull: false,
      unique: true,
    },
    expiresAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    CollectiveId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'Collectives' },
      onDelete: 'CASCADE',
      onUpdate: 'CASCADE',
      allowNull: false,
    },
    UserId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'Users' },
      allowNull: false,
      onDelete: 'CASCADE',
      onUpdate: 'CASCADE',
    },
    scope: {
      type: DataTypes.ARRAY(DataTypes.ENUM(...Object.values(oAuthScopes))),
      allowNull: true,
    },
    preAuthorize2FA: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
      allowNull: false,
    },
    data: {
      type: DataTypes.JSONB,
      allowNull: true,
      validate: {
        isValid(value: unknown) {
          if (value) {
            personelTokenDataSchema.parse(value);
          }
        },
      },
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
    lastUsedAt: {
      type: DataTypes.DATE,
    },
  },
  {
    sequelize,
    tableName: 'PersonalTokens',
    paranoid: true,
  },
);

export default PersonalToken;
