import config from 'config';
import slugify from 'limax';
import { pick } from 'lodash';
import {
  BelongsToGetAssociationMixin,
  CreationOptional,
  InferAttributes,
  InferCreationAttributes,
  NonAttribute,
} from 'sequelize';

import activities from '../constants/activities';
import PlatformConstants from '../constants/platform';
import MemberRoles from '../constants/roles';
import * as errors from '../graphql/errors';
import logger from '../lib/logger';
import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import * as SQLQueries from '../lib/queries';
import { generateSummaryForHTML, optsSanitizeUpdateHtml, sanitizeHTML } from '../lib/sanitize-html';
import sequelize, { DataTypes, Op, QueryTypes } from '../lib/sequelize';
import Temporal from '../lib/sequelize-temporal';
import { sanitizeTags, validateTags } from '../lib/tags';

import Activity from './Activity';
import Collective from './Collective';
import Comment from './Comment';
import { ModelWithPublicId } from './ModelWithPublicId';
import Tier from './Tier';
import User from './User';

export const UPDATE_NOTIFICATION_AUDIENCE = {
  ALL: 'ALL',
  COLLECTIVE_ADMINS: 'COLLECTIVE_ADMINS',
  FINANCIAL_CONTRIBUTORS: 'FINANCIAL_CONTRIBUTORS',
  NO_ONE: 'NO_ONE',
} as const;

/**
 * Defines the roles targeted by an update notification. Admins of the parent collective are
 * always included, regardless of the values in this array.
 */
const UPDATE_TARGET_ROLES = [
  MemberRoles.ADMIN,
  MemberRoles.MEMBER,
  MemberRoles.CONTRIBUTOR,
  MemberRoles.BACKER,
  MemberRoles.ATTENDEE,
];

type UpdateNotificationAudience = (typeof UPDATE_NOTIFICATION_AUDIENCE)[keyof typeof UPDATE_NOTIFICATION_AUDIENCE];

class Update extends ModelWithPublicId<
  EntityShortIdPrefix.Update,
  InferAttributes<Update>,
  InferCreationAttributes<Update>
> {
  public static readonly nanoIdPrefix = EntityShortIdPrefix.Update;
  public static readonly tableName = 'Updates' as const;

  declare public id: CreationOptional<number>;
  declare public slug: string;
  declare public CollectiveId: number;
  declare public TierId: number | null;
  declare public FromCollectiveId: number;
  declare public CreatedByUserId: number;
  declare public LastEditedByUserId: number | null;
  declare public title: string | null;
  declare public html: string | null;
  declare public summary: string | null;
  declare public image: string | null;
  declare public isPrivate: CreationOptional<boolean | null>;
  declare public isChangelog: CreationOptional<boolean>;
  declare public notificationAudience: UpdateNotificationAudience | null;
  declare public tags: string[] | null;

  declare public publishedAt: Date | null;
  declare public makePublicOn: Date | null;
  declare public createdAt: CreationOptional<Date>;
  declare public updatedAt: CreationOptional<Date>;
  declare public deletedAt: Date | null;

  declare public collective?: Collective;
  declare public fromCollective?: Collective;

  declare public getCollective: BelongsToGetAssociationMixin<Collective>;
  declare public getFromCollective: BelongsToGetAssociationMixin<Collective>;
  declare public getCreatedByUser: BelongsToGetAssociationMixin<User>;
  declare public getLastEditedByUser: BelongsToGetAssociationMixin<User>;

  /**
   * Instance Methods
   */

  // Edit an update
  edit = async function (
    this: Update,
    remoteUser: User,
    newUpdateData: { TierId?: number; notificationAudience?: UpdateNotificationAudience } & Record<string, unknown>,
  ) {
    if (newUpdateData.TierId) {
      const tier = await Tier.findByPk(newUpdateData.TierId);
      if (!tier) {
        throw new errors.ValidationFailed('Tier not found');
      }
      if (tier.CollectiveId !== this.CollectiveId) {
        throw new errors.ValidationFailed("Cannot link this update to a Tier that doesn't belong to this collective");
      }
    }

    if (
      this.publishedAt &&
      newUpdateData.notificationAudience &&
      newUpdateData.notificationAudience !== this.notificationAudience
    ) {
      throw new errors.ValidationFailed('Cannot change the notification audience of a published update');
    }

    const editableAttributes = [
      'TierId',
      'title',
      'html',
      'tags',
      'isPrivate',
      'isChangelog',
      'makePublicOn',
      'notificationAudience',
    ];

    return await this.update({
      ...pick(newUpdateData, editableAttributes),
      LastEditedByUserId: remoteUser.id,
    });
  };

  // Publish update
  publish = async function (this: Update, remoteUser: User, notificationAudience: UpdateNotificationAudience) {
    this.publishedAt = new Date();
    this.notificationAudience = notificationAudience;
    this.collective = this.collective || (await Collective.findByPk(this.CollectiveId))!;
    this.fromCollective = this.fromCollective || (await Collective.findByPk(this.FromCollectiveId))!;

    // Save before creating the activity: its notification reads the update back from the database
    const update = await this.save();

    await Activity.create({
      type: activities.COLLECTIVE_UPDATE_PUBLISHED,
      UserId: remoteUser.id,
      CollectiveId: this.CollectiveId,
      FromCollectiveId: this.FromCollectiveId,
      HostCollectiveId: this.collective.approvedAt ? this.collective.HostCollectiveId : null,
      data: {
        fromCollective: this.fromCollective.activity,
        collective: this.collective.activity,
        update: this.activity,
        url: `${config.host.website}/${this.collective.slug}/updates/${this.slug}`,
      },
    });

    return update;
  };

  // Unpublish update
  unpublish = async function (this: Update, remoteUser: User) {
    return this.update({ LastEditedByUserId: remoteUser.id, publishedAt: null });
  };

  delete = async function (this: Update, remoteUser: User) {
    return sequelize.transaction(async transaction => {
      await Comment.destroy({ where: { UpdateId: this.id }, transaction });
      await Update.update(
        { deletedAt: new Date(), LastEditedByUserId: remoteUser.id },
        { where: { id: this.id }, transaction },
      );

      return this;
    });
  };

  // Returns the User model of the User that created this Update
  getUser = function (this: Update) {
    return User.findByPk(this.CreatedByUserId);
  };

  includeHostedAccountsInNotification = async function (
    this: Update,
    notificationAudience?: UpdateNotificationAudience,
  ) {
    this.collective = this.collective || (await this.getCollective());
    const audience = notificationAudience || this.notificationAudience || 'ALL';
    const audiencesForHostedAccounts = ['ALL', 'COLLECTIVE_ADMINS'];
    return Boolean(this.collective.hasMoneyManagement && audiencesForHostedAccounts.includes(audience));
  };

  getTargetMembersRoles = function (this: Update, notificationAudience?: UpdateNotificationAudience) {
    const audience = notificationAudience || this.notificationAudience || 'ALL';
    return audience === 'COLLECTIVE_ADMINS' ? ['__NONE__'] : UPDATE_TARGET_ROLES;
  };

  isPlatformUpdate = function (this: Update) {
    return PlatformConstants.AllPlatformCollectiveIds.includes(this.CollectiveId);
  };

  shouldNotify = function (this: Update, notificationAudience = this.notificationAudience) {
    const audience = notificationAudience || this.notificationAudience || 'ALL';
    return !(audience === 'NO_ONE' || this.isChangelog || this.isPlatformUpdate());
  };

  /**
   * Get the member users to notify for this update.
   */
  getUsersIdsToNotify = async function (this: Update): Promise<Array<number>> {
    const audience = this.notificationAudience || 'ALL';

    const shouldNotify = this.shouldNotify(audience);
    if (!shouldNotify) {
      return [];
    }

    const results = await sequelize.query<{ id: number }>(SQLQueries.usersToNotifyForUpdateSQLQuery, {
      type: QueryTypes.SELECT,
      replacements: {
        collectiveId: this.CollectiveId,
        targetRoles: this.getTargetMembersRoles(audience),
        includeHostedAccounts: await this.includeHostedAccountsInNotification(),
        includeMembers: audience !== 'COLLECTIVE_ADMINS',
      },
    });

    return results.map(user => user.id);
  };

  /**
   * Gets a summary of how many users will be notified about this update
   *
   * @argument notificationAudience - to override the update audience
   */
  countUsersToNotify = async function (this: Update, notificationAudience?: UpdateNotificationAudience) {
    this.collective = this.collective || (await this.getCollective());
    const audience = notificationAudience || this.notificationAudience || 'ALL';

    const shouldNotify = this.shouldNotify(audience);
    if (!shouldNotify) {
      return 0;
    }

    const [result] = await sequelize.query<{ count: number }>(SQLQueries.countUsersToNotifyForUpdateSQLQuery, {
      type: QueryTypes.SELECT,
      replacements: {
        collectiveId: this.CollectiveId,
        targetRoles: this.getTargetMembersRoles(audience),
        includeHostedAccounts: await this.includeHostedAccountsInNotification(audience),
        includeMembers: audience !== 'COLLECTIVE_ADMINS',
      },
    });

    return result.count;
  };

  /**
   * Gets a summary of who will be notified about this update
   */
  getAudienceMembersStats = async function (
    this: Update,
    audience?: UpdateNotificationAudience,
  ): Promise<Record<string, number>> {
    const shouldNotify = this.shouldNotify(audience);
    if (!shouldNotify) {
      return {};
    }

    const result = await sequelize.query<{ type: string; count: number }>(
      SQLQueries.countMembersToNotifyForUpdateSQLQuery,
      {
        type: QueryTypes.SELECT,
        replacements: {
          collectiveId: this.CollectiveId,
          targetRoles: this.getTargetMembersRoles(audience),
        },
      },
    );

    return result.reduce<Record<string, number>>((stats, { type, count }) => {
      stats[type] = count;
      return stats;
    }, {});
  };

  // ---- Getters ----
  get info(): NonAttribute<Partial<Update>> {
    return {
      publicId: this.publicId,
      id: this.id,
      title: this.title,
      html: this.html,
      image: this.image,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      publishedAt: this.publishedAt,
      isPrivate: this.isPrivate,
      isChangelog: this.isChangelog,
      slug: this.slug,
      tags: this.tags,
      CollectiveId: this.CollectiveId,
    };
  }

  get minimal(): NonAttribute<Partial<Update>> {
    return {
      id: this.id,
      publicId: this.publicId,
      publishedAt: this.publishedAt,
      title: this.title,
      image: this.image,
      slug: this.slug,
    };
  }

  get activity(): NonAttribute<Partial<Update>> {
    return {
      id: this.id,
      publicId: this.publicId,
      slug: this.slug,
      title: this.title,
      html: this.html,
      notificationAudience: this.notificationAudience,
      CollectiveId: this.CollectiveId,
      FromCollectiveId: this.FromCollectiveId,
      TierId: this.TierId,
      isPrivate: this.isPrivate,
      isChangelog: this.isChangelog,
    };
  }

  /*
   * If there is a username suggested, we'll check that it's valid or increase it's count
   * Otherwise, we'll suggest something.
   */
  generateSlug = function (this: Update) {
    if (!this.title) {
      return;
    }
    const suggestion = slugify(this.title.trim()).toLowerCase();

    /*
     * Checks a given slug in a list and if found, increments count and recursively checks again
     */
    const slugSuggestionHelper = (slugToCheck: string, slugList: string[], count: number): string => {
      const slug = count > 0 ? `${slugToCheck}${count}` : slugToCheck;
      if (slugList.indexOf(slug) === -1) {
        return slug;
      } else {
        return slugSuggestionHelper(`${slugToCheck}`, slugList, count + 1);
      }
    };

    // fetch any matching slugs or slugs for the top choice in the list above
    const slugPattern = `${suggestion}%`;
    return sequelize
      .query<{ slug: string }>(
        `
        SELECT slug FROM "Updates" WHERE "CollectiveId" = :collectiveId AND slug LIKE :slugPattern
      `,
        {
          type: QueryTypes.SELECT,
          replacements: { collectiveId: this.CollectiveId, slugPattern },
        },
      )
      .then(updateObjectList => updateObjectList.map(update => update.slug))
      .then(slugList => slugSuggestionHelper(suggestion, slugList, 0))
      .then(slug => {
        if (!slug) {
          return Promise.reject(new Error("We couldn't generate a unique slug for this Update"));
        }
        this.slug = slug;
      });
  };

  // ---- Static methods ----

  static makeUpdatesPublic = function () {
    const today = new Date().setUTCHours(0, 0, 0, 0);
    return Update.update(
      {
        isPrivate: false,
      },
      {
        where: {
          isPrivate: true,
          makePublicOn: { [Op.lte]: today },
        },
      },
    ).then(([affectedCount]) => {
      logger.info(`Number of private updates made public: ${affectedCount}`);
    });
  };
}

Update.init(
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

    slug: {
      type: DataTypes.STRING,
      unique: true,
      allowNull: false,
      set(slug: string) {
        if (slug && slug.toLowerCase) {
          this.setDataValue('slug', slug.toLowerCase().replace(/ /g, '-').replace(/\./g, ''));
        }
      },
    },

    CollectiveId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Collectives',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: false,
    },

    TierId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Tiers',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    FromCollectiveId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Collectives',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    CreatedByUserId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Users',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true, // non authenticated users can create a Update
    },

    LastEditedByUserId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Users',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true, // needs to be true because of old rows
    },

    title: {
      type: DataTypes.STRING,
      set(title: string) {
        this.setDataValue('title', title.replace(/\s+/g, ' ').trim());
      },
      validate: {
        len: [1, 255],
      },
    },

    html: {
      type: DataTypes.TEXT,
      set(html: string) {
        this.setDataValue('html', sanitizeHTML(html, optsSanitizeUpdateHtml));
        this.setDataValue('summary', generateSummaryForHTML(html, 240));
      },
    },

    image: DataTypes.STRING,

    isPrivate: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },

    isChangelog: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },

    notificationAudience: {
      type: DataTypes.STRING,
      defaultValue: null,
    },

    tags: {
      type: DataTypes.ARRAY(DataTypes.STRING),
      validate: {
        validateTags,
      },
      set: function (tags: string[] | null) {
        this.setDataValue('tags', sanitizeTags(tags));
      },
    },

    publishedAt: {
      type: DataTypes.DATE,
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

    makePublicOn: {
      type: DataTypes.DATE,
      defaultValue: null,
    },

    summary: {
      type: DataTypes.STRING,
    },
  },
  {
    sequelize,
    paranoid: true,
    hooks: {
      beforeValidate: instance => {
        if (!instance.publishedAt || !instance.slug) {
          return instance.generateSlug();
        }
      },
      beforeUpdate: instance => {
        if (!instance.publishedAt || !instance.slug) {
          return instance.generateSlug();
        }
      },
      beforeDestroy: async instance => {
        const newSlug = `${instance.slug}-${Date.now()}`;
        instance.slug = newSlug;
        await instance.save({ hooks: false });
      },
      afterCreate: async instance => {
        const collective = await Collective.findByPk(instance.CollectiveId);
        const fromCollective = await Collective.findByPk(instance.FromCollectiveId);
        Activity.create({
          type: activities.COLLECTIVE_UPDATE_CREATED,
          UserId: instance.CreatedByUserId,
          CollectiveId: instance.CollectiveId,
          FromCollectiveId: instance.FromCollectiveId,
          // TODO(InconsistentActivities): Should have HostCollectiveId
          data: {
            update: instance.activity,
            collective: collective!.activity,
            fromCollective: fromCollective!.activity,
          },
        });
      },
    },
  },
);

Temporal(Update, sequelize);

export default Update;
