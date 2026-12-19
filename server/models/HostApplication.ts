import { pick } from 'lodash';
import {
  BelongsToGetAssociationMixin,
  CreationOptional,
  ForeignKey,
  InferAttributes,
  InferCreationAttributes,
  NonAttribute,
  Transaction,
} from 'sequelize';

import { activities } from '../constants';
import type { EcosystemsRepositorySnapshot } from '../lib/ecosystems';
import type { ValidatedRepositoryInfo } from '../lib/osc-validator';
import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import sequelize, { DataTypes, Op } from '../lib/sequelize';

import Activity from './Activity';
import Collective from './Collective';
import { ModelWithPublicId } from './ModelWithPublicId';
import User from './User';

export enum HostApplicationStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  EXPIRED = 'EXPIRED',
}

/**
 * The custom data submitted with a host application (`applicationData` in the `createCollective` /
 * `applyToHost` mutations). Every field is optional: applications are written by different clients
 * and the table contains legacy entries. Keep new fields OUT of the public GraphQL allow-list in
 * `server/graphql/v2/object/HostApplication.ts`.
 */
export interface HostApplicationCustomData {
  // OSC (current form)
  typeOfProject?: string;
  repositoryUrl?: string;
  licenseSpdxId?: string;
  extraLicenseInfo?: string;
  amountOfMembers?: string;
  linksToPreviousEvents?: string;
  useGithubValidation?: boolean;
  /** Server-generated when `useGithubValidation` is set */
  validatedRepositoryInfo?: ValidatedRepositoryInfo;
  // OSC (legacy)
  previousEvents?: string;
  linksToLicenses?: string;
  githubHandle?: string;
  /** Marker set by data-migration scripts */
  migration?: string;
  // OCF (legacy form)
  location?: string;
  initiativeDuration?: string;
  /** Legacy number values are stored in cents */
  totalAmountRaised?: string | number;
  totalAmountToBeRaised?: string | number;
  expectedFundingPartner?: string;
  missionImpactExplanation?: string;
  websiteAndSocialLinks?: string;
  // Added with the 2026-10 host application maintenance
  hasLegalEntity?: boolean;
  ecosystemsRepositoryInfo?: EcosystemsRepositorySnapshot;
  ruleConfirmations?: string[];
}

class HostApplication extends ModelWithPublicId<
  EntityShortIdPrefix.HostApplication,
  InferAttributes<HostApplication>,
  InferCreationAttributes<HostApplication>
> {
  public static readonly nanoIdPrefix = EntityShortIdPrefix.HostApplication;
  public static readonly tableName = 'HostApplications' as const;

  declare public readonly id: CreationOptional<number>;
  declare public CollectiveId: number;
  declare public HostCollectiveId: number;
  declare public CreatedByUserId: ForeignKey<User['id']> | null;
  declare public status: HostApplicationStatus;
  declare public customData: HostApplicationCustomData | null;
  declare public message: string | null;
  declare public createdAt: CreationOptional<Date>;
  declare public updatedAt: CreationOptional<Date>;
  declare public deletedAt: CreationOptional<Date | null>;

  declare public collective?: NonAttribute<Collective>;
  declare public getCollective: BelongsToGetAssociationMixin<Collective>;

  declare public host?: NonAttribute<Collective>;
  declare public getHost: BelongsToGetAssociationMixin<Collective>;

  // ---- Static ----

  static async recordApplication(
    host: Collective,
    collective: Collective,
    user: User,
    status: HostApplicationStatus,
    data: Record<string, unknown>,
  ): Promise<HostApplication> {
    let application = await this.findOne({
      order: [['createdAt', 'DESC']],
      where: {
        HostCollectiveId: <number>host.id,
        CollectiveId: collective.id,
        status,
      },
    });
    if (application) {
      application.update({ updatedAt: new Date() });
    } else {
      application = await this.create({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        CreatedByUserId: user.id,
        status,
        ...(<Record<string, unknown>>pick(data, ['message', 'customData'])),
      });
    }

    if (status === HostApplicationStatus.APPROVED) {
      // The collective now has a host: applications to other hosts are no longer valid
      await this.update(
        { status: HostApplicationStatus.EXPIRED },
        {
          where: {
            CollectiveId: collective.id,
            HostCollectiveId: { [Op.ne]: host.id },
            status: HostApplicationStatus.PENDING,
          },
        },
      );

      await Activity.create({
        type: activities.COLLECTIVE_APPROVED,
        UserId: user.id,
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        data: {
          collective: collective.info,
          host: host.info,
          user: { email: user.email },
        },
      });
    }

    return application;
  }

  /**
   * Update the `status` for pending application(s) for this `host` <> `collective` (if any)
   */
  static async updatePendingApplications(
    host: Collective,
    collective: Collective,
    status: HostApplicationStatus,
    options?: { transaction?: Transaction },
  ): Promise<void> {
    await this.update(
      { status },
      {
        where: {
          HostCollectiveId: host.id,
          CollectiveId: collective.id,
          status: HostApplicationStatus.PENDING,
        },
        transaction: options?.transaction,
      },
    );

    if (status === HostApplicationStatus.APPROVED) {
      await this.update(
        { status: HostApplicationStatus.EXPIRED },
        {
          where: {
            CollectiveId: collective.id,
            HostCollectiveId: { [Op.ne]: host.id },
            status: HostApplicationStatus.PENDING,
          },
          transaction: options?.transaction,
        },
      );
    }
  }
}

// Link the model to database fields
HostApplication.init(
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
      references: { key: 'id', model: 'Collectives' },
      onDelete: 'CASCADE',
      onUpdate: 'CASCADE',
      allowNull: false,
    },
    HostCollectiveId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'Collectives' },
      onDelete: 'CASCADE',
      onUpdate: 'CASCADE',
      allowNull: false,
    },
    CreatedByUserId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'Users' },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },
    status: {
      type: DataTypes.ENUM(...Object.values(HostApplicationStatus)),
      allowNull: false,
      validate: {
        isIn: {
          args: [Object.values(HostApplicationStatus)],
          msg: `Must be one of: ${Object.values(HostApplicationStatus)}`,
        },
      },
    },
    message: {
      type: DataTypes.TEXT,
      allowNull: true,
      validate: {
        len: [0, 3000],
      },
    },
    customData: {
      type: DataTypes.JSONB,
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
    tableName: 'HostApplications',
    paranoid: true,
  },
);

export default HostApplication;
