import {
  BelongsToGetAssociationMixin,
  CreationOptional,
  DataTypes,
  ForeignKey,
  InferAttributes,
  InferCreationAttributes,
  NonAttribute,
} from 'sequelize';
import * as z from 'zod';

import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import sequelize from '../lib/sequelize';
import { TwoFactorMethod } from '../lib/two-factor-authentication/two-factor-methods';

import { ModelWithPublicId } from './ModelWithPublicId';
import User from './User';

const TOTPDataSchema = z.object({
  secret: z.string(),
});

type UserTwoFactorMethodTOTPData = z.infer<typeof TOTPDataSchema>;

const YubikeyOTPSchema = z.object({
  yubikeyDeviceId: z.string(),
});

type UserTwoFactorMethodYubikeyOTPData = z.infer<typeof YubikeyOTPSchema>;

const WebAuthnSchema = z.object({
  aaguid: z.string(),
  icon: z.string().optional(),
  description: z.string().optional(),
  credentialPublicKey: z.string(),
  credentialId: z.string(),
  counter: z.number(),
  credentialDeviceType: z.string(),
  credentialType: z.string(),
  fmt: z.string(),
  attestationObject: z.string(),
});

export type UserTwoFactorMethodWebAuthnData = z.infer<typeof WebAuthnSchema>;

type UserTwoFactorMethodData = {
  [TwoFactorMethod.TOTP]: UserTwoFactorMethodTOTPData;
  [TwoFactorMethod.YUBIKEY_OTP]: UserTwoFactorMethodYubikeyOTPData;
  [TwoFactorMethod.WEBAUTHN]: UserTwoFactorMethodWebAuthnData;
};

class UserTwoFactorMethod<T extends Exclude<TwoFactorMethod, TwoFactorMethod.RECOVERY_CODE>> extends ModelWithPublicId<
  EntityShortIdPrefix.UserTwoFactorMethod,
  InferAttributes<UserTwoFactorMethod<T>>,
  InferCreationAttributes<UserTwoFactorMethod<T>>
> {
  public static readonly tableName = 'UserTwoFactorMethods' as const;
  public static readonly nanoIdPrefix = EntityShortIdPrefix.UserTwoFactorMethod;

  declare id: CreationOptional<number>;
  declare method: T;

  declare UserId: ForeignKey<User['id']> | null;
  declare User?: User;
  declare getUser: BelongsToGetAssociationMixin<User>;

  declare name: string;
  declare data: CreationOptional<UserTwoFactorMethodData[T] | null>;

  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  static async userMethods(userId: number): Promise<TwoFactorMethod[]> {
    const result = await UserTwoFactorMethod.findAll({
      attributes: ['method'],
      group: 'method',
      where: {
        UserId: userId,
      },
    });

    return result.map(r => r.method);
  }

  isWebAuthn(): this is UserTwoFactorMethod<TwoFactorMethod.WEBAUTHN> {
    return this.method === TwoFactorMethod.WEBAUTHN;
  }

  get info(): NonAttribute<
    Pick<
      UserTwoFactorMethod<Exclude<TwoFactorMethod, TwoFactorMethod.RECOVERY_CODE>>,
      'id' | 'publicId' | 'UserId' | 'method' | 'name' | 'createdAt' | 'updatedAt' | 'deletedAt'
    >
  > {
    return {
      id: this.id,
      publicId: this.publicId,
      UserId: this.UserId,
      method: this.method,
      name: this.name,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      deletedAt: this.deletedAt,
    };
  }
}

UserTwoFactorMethod.init(
  {
    id: {
      allowNull: false,
      autoIncrement: true,
      primaryKey: true,
      type: DataTypes.INTEGER,
    },
    publicId: {
      type: DataTypes.STRING,
      unique: true,
    },
    method: {
      type: DataTypes.STRING,
      allowNull: false,
      validate: {
        isIn: [Object.values(TwoFactorMethod)],
      },
    },
    name: {
      type: DataTypes.STRING,
      allowNull: false,
      validate: {
        notEmpty: true,
        len: [0, 50],
      },
    },
    data: {
      type: DataTypes.JSONB,
      allowNull: true,
      validate: {
        schema(
          this: UserTwoFactorMethod<TwoFactorMethod.TOTP | TwoFactorMethod.YUBIKEY_OTP | TwoFactorMethod.WEBAUTHN>,
          value: unknown,
        ) {
          switch (this.method) {
            case TwoFactorMethod.TOTP: {
              TOTPDataSchema.parse(value);
              break;
            }
            case TwoFactorMethod.YUBIKEY_OTP: {
              YubikeyOTPSchema.parse(value);
              break;
            }
            case TwoFactorMethod.WEBAUTHN: {
              WebAuthnSchema.parse(value);
              break;
            }
            default: {
              throw new Error('unknown method data');
            }
          }
        },
      },
    },
    UserId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'Users' },
      allowNull: true,
      onDelete: 'SET NULL',
      onUpdate: 'SET NULL',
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
    tableName: 'UserTwoFactorMethods',
    paranoid: true,
  },
);

export default UserTwoFactorMethod;
