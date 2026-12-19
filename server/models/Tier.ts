import debugLib from 'debug';
import slugify from 'limax';
import { defaults, get, isNil, min, uniq } from 'lodash';
import pMap from 'p-map';
import { CreationOptional, InferAttributes, InferCreationAttributes, NonAttribute } from 'sequelize';

import { CollectiveType } from '../constants/collectives';
import { SupportedCurrency } from '../constants/currencies';
import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import { buildSanitizerOptions, sanitizeHTML } from '../lib/sanitize-html';
import sequelize, { DataTypes, Op, Transaction as SequelizeTransaction } from '../lib/sequelize';
import Temporal from '../lib/sequelize-temporal';
import { capitalize, days, formatCurrency } from '../lib/utils';
import { isSupportedVideoProvider, supportedVideoProviders } from '../lib/validators';

import Collective from './Collective';
import CustomDataTypes from './DataTypes';
import Member from './Member';
import { ModelWithPublicId } from './ModelWithPublicId';
import Order from './Order';
import Transaction from './Transaction';

const debug = debugLib('models:Tier');

const longDescriptionSanitizerOpts = buildSanitizerOptions({
  titles: true,
  basicTextFormatting: true,
  multilineTextFormatting: true,
  imagesInternal: true,
  links: true,
  videoIframes: true,
});

export const AllTierTypes = ['TIER', 'MEMBERSHIP', 'DONATION', 'TICKET', 'PRODUCT', 'SERVICE'] as const;
export type TierType = (typeof AllTierTypes)[number];

class Tier extends ModelWithPublicId<EntityShortIdPrefix.Tier, InferAttributes<Tier>, InferCreationAttributes<Tier>> {
  public static readonly nanoIdPrefix = EntityShortIdPrefix.Tier;
  public static readonly tableName = 'Tiers' as const;

  declare public readonly id: CreationOptional<number>;
  declare public CollectiveId: number;
  declare public slug: string | null;
  declare public name: string;
  declare public type: CreationOptional<TierType>;
  declare public description: string | null;
  declare public longDescription: string | null;
  declare public useStandalonePage: CreationOptional<boolean>;
  declare public videoUrl: string | null;
  declare public button: string | null;
  declare public amount: number | null;
  declare public presets: number[] | null;
  declare public amountType: CreationOptional<'FIXED' | 'FLEXIBLE'>;
  declare public minimumAmount: number | null;
  declare public currency: SupportedCurrency | null;
  declare public interval: 'month' | 'year' | 'flexible' | null;
  declare public maxQuantity: number | null;
  declare public goal: number | null;
  declare public customFields: Record<string, unknown> | null;
  declare public data: Record<string, unknown> | null;
  declare public startsAt: CreationOptional<Date | null>;
  declare public endsAt: CreationOptional<Date | null>;
  declare public createdAt: CreationOptional<Date>;
  declare public updatedAt: CreationOptional<Date>;
  declare public deletedAt: CreationOptional<Date | null>;

  declare public Collective?: Collective;

  /**
   * Instance Methods
   */

  /**
   * Check if a backer is active
   * True if there is an entry in the Members table for this Backer/Collective/Tier couple created before `until`
   * If this tier has an interval, returns true if the membership started within the month/year
   * or if the last transaction happened wihtin the month/year
   */
  isBackerActive = function (this: Tier, backerCollective: Collective, until = new Date()) {
    return Member.findOne({
      where: {
        CollectiveId: this.CollectiveId,
        MemberCollectiveId: backerCollective.id,
        TierId: this.id,
        createdAt: { [Op.lte]: until },
      },
    }).then(membership => {
      if (!membership) {
        return false;
      }
      if (!this.interval) {
        return true;
      }
      if (this.interval === 'month' && days(membership.createdAt, until) <= 31) {
        return true;
      }
      if (this.interval === 'year' && days(membership.createdAt, until) <= 365) {
        return true;
      }
      return Order.findOne({
        where: {
          CollectiveId: this.CollectiveId,
          FromCollectiveId: backerCollective.id,
          TierId: this.id,
        },
      }).then(order => {
        if (!order) {
          return false;
        }
        return Transaction.findOne({
          where: { OrderId: order.id, CollectiveId: this.CollectiveId },
          order: [['createdAt', 'DESC']],
        }).then(transaction => {
          if (!transaction) {
            debug('No transaction found for order', order.dataValues);
            return false;
          }
          if (order.interval === 'month' && days(transaction.createdAt, until) <= 31) {
            return true;
          }
          if (order.interval === 'year' && days(transaction.createdAt, until) <= 365) {
            return true;
          }
          return false;
        });
      });
    });
  };

  setCurrency = async function (
    this: Tier,
    currency: SupportedCurrency,
    { transaction }: { transaction?: SequelizeTransaction } = {},
  ) {
    // Nothing to do
    if (currency === this.currency) {
      return this;
    }

    return this.update({ currency }, { transaction });
  };

  /**
   * To check if free contributions are possible for this tier
   */
  requiresPayment = function (this: Tier) {
    if (this.amountType === 'FIXED') {
      return Boolean(this.amount);
    } else if (this.minimumAmount !== null) {
      return Boolean(this.minimumAmount);
    } else if (this.presets?.length && min(this.presets) === 0) {
      return false;
    } else {
      return true;
    }
  };

  /**
   * Class Methods
   */
  static createMany = (tiers: object[], defaultValues: object = {}) => {
    return pMap(tiers, t => Tier.create(defaults({}, t, defaultValues)), { concurrency: 1 });
  };

  /**
   * Append tier to each backer in an array of backers
   */
  static appendTier = (collective: Collective, backerCollectives: (Collective & { tier?: Tier })[]) => {
    const backerCollectivesIds = backerCollectives.map(b => b.id);
    debug('appendTier', collective.name, 'backers: ', backerCollectives.length);
    return Member.findAll({
      where: {
        MemberCollectiveId: { [Op.in]: backerCollectivesIds },
        CollectiveId: collective.id,
      },
      include: [{ model: Tier }],
    }).then(memberships => {
      const membershipsForBackerCollective: Record<number, Tier | undefined> = {};
      memberships.map(m => {
        membershipsForBackerCollective[m.MemberCollectiveId] = (m as unknown as { Tier?: Tier }).Tier;
      });
      return backerCollectives.map(backerCollective => {
        backerCollective.tier = membershipsForBackerCollective[backerCollective.id];
        debug('appendTier for', backerCollective.name, ':', backerCollective.tier && backerCollective.tier.slug);
        return backerCollective;
      });
    });
  };

  static getAllowedTierTypes = (account: Collective, host: Collective | null | undefined): readonly TierType[] => {
    const disabledTypes = host?.settings?.disabledTierTypes || [];
    const overrideAllowedTierTypesSettings = get(account, 'data.allowedTierTypes');
    let overrideAllowedTierTypes: string[] = [];
    if (overrideAllowedTierTypesSettings && Array.isArray(overrideAllowedTierTypesSettings)) {
      overrideAllowedTierTypes = overrideAllowedTierTypesSettings;
    }

    const isTierTypeSupportedForAccountType = (tierType: TierType, accountType: Collective['type']) => {
      if (tierType === 'TICKET') {
        return accountType === CollectiveType.EVENT;
      } else {
        return true;
      }
    };

    return AllTierTypes.filter(
      tierType =>
        isTierTypeSupportedForAccountType(tierType, account.type) &&
        (!disabledTypes.includes(tierType) || overrideAllowedTierTypes.includes(tierType)),
    );
  };

  /**
   * Getters
   */
  get info(): NonAttribute<Partial<Tier>> {
    return {
      id: this.id,
      publicId: this.publicId,
      name: this.name,
      description: this.description,
      amount: this.amount,
      interval: this.interval,
      currency: this.currency,
      maxQuantity: this.maxQuantity,
      startsAt: this.startsAt,
      endsAt: this.endsAt,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }

  get minimal(): NonAttribute<Partial<Tier>> {
    return {
      id: this.id,
      publicId: this.publicId,
      type: this.type,
      name: this.name,
    };
  }

  get title(): NonAttribute<string> {
    return capitalize(this.name);
  }

  get amountStr(): NonAttribute<string> {
    let str;
    if (this.amountType === 'FLEXIBLE') {
      str = `${formatCurrency(this.minimumAmount || 0, this.currency)}+`;
    } else {
      str = `${formatCurrency(this.amount || 0, this.currency)}`;
    }

    if (this.interval && this.interval !== 'flexible') {
      str += ` per ${this.interval}`;
    }
    return str;
  }
}

Tier.init(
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
      allowNull: false,
      references: {
        model: 'Collectives',
        key: 'id',
      },
    },

    // human readable way to uniquely access a tier for a given collective or collective/event combo
    slug: {
      type: DataTypes.STRING,
      validate: {
        len: [1, 255],
      },
      set(slug: string) {
        if (slug && slug.toLowerCase) {
          this.setDataValue('slug', slugify(slug));
        }
      },
    },

    name: {
      type: DataTypes.STRING,
      allowNull: false,
      set(name: string) {
        this.setDataValue('name', name);

        if (!this.getDataValue('slug')) {
          // Try to generate the slug from the name. If it fails, for example if tier
          // name is '😵️' we gracefully fallback on tier type
          const slugFromName = slugify(name);
          const slug = slugFromName || slugify(this.type || 'TIER');
          this.setDataValue('slug', slug);
        }
      },
      validate: {
        isValidName(value: string) {
          if (!value || value.trim().length === 0) {
            throw new Error('Name field is required for all tiers');
          }
        },
      },
    },

    type: {
      type: DataTypes.STRING, // TIER, TICKET, DONATION, SERVICE, PRODUCT, MEMBERSHIP
      defaultValue: 'TIER',
      allowNull: false,
      validate: {
        isIn: {
          args: [AllTierTypes],
          msg: 'Invalid tier type',
        },
      },
    },

    description: {
      type: DataTypes.STRING(510),
      validate: {
        length(this: Tier, description: string) {
          if (description?.length > 510) {
            const tierName = this.getDataValue('name');
            throw new Error(`In "${tierName}" tier, the description is too long (must be less than 510 characters)`);
          }
        },
      },
    },

    longDescription: {
      type: DataTypes.TEXT,
      validate: {
        // Max length for around 1_000_000 characters ~4MB of text
        len: [0, 1000000],
      },
      set(content: string) {
        if (!content) {
          this.setDataValue('longDescription', null);
        } else {
          this.setDataValue('longDescription', sanitizeHTML(content, longDescriptionSanitizerOpts));
        }
      },
    },

    useStandalonePage: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: false,
    },

    videoUrl: {
      type: DataTypes.STRING,
      validate: {
        isUrl: true,
        /** Ensure that the URL points toward a supported video provider */
        isSupportedProvider(url: string) {
          if (!url) {
            return;
          } else if (!isSupportedVideoProvider(url)) {
            throw new Error(`Only the following video providers are supported: ${supportedVideoProviders.join(', ')}`);
          }
        },
      },
      set(url: string) {
        // Store null if URL is empty
        this.setDataValue('videoUrl', url || null);
      },
    },

    button: DataTypes.STRING,

    amount: {
      type: DataTypes.INTEGER, // In cents
      allowNull: true,
      validate: {
        min: 0,
      },
    },

    presets: {
      type: DataTypes.ARRAY(DataTypes.INTEGER),
      allowNull: true,
      set(presets: number[] | null) {
        if (!Array.isArray(presets)) {
          this.setDataValue('presets', null);
        } else {
          this.setDataValue(
            'presets',
            uniq(presets).sort((a, b) => a - b),
          );
        }
      },
    },

    amountType: {
      type: DataTypes.ENUM('FLEXIBLE', 'FIXED'),
      allowNull: false,
      defaultValue: 'FIXED',
    },

    minimumAmount: {
      type: DataTypes.INTEGER,
      validate: {
        min: 0,
      },
    },

    currency: CustomDataTypes(DataTypes).currency,

    interval: {
      type: DataTypes.STRING(8),
      validate: {
        isIn: {
          args: [['month', 'year', 'flexible']],
          msg: 'Must be month, year or flexible',
        },
      },
    },

    // Max quantity of tickets to sell (0 for unlimited)
    maxQuantity: {
      type: DataTypes.INTEGER,
      validate: {
        min: 0,
      },
    },

    // Goal to reach
    goal: {
      type: DataTypes.INTEGER,
      validate: {
        min: 0,
      },
    },

    customFields: {
      type: DataTypes.JSONB,
    },

    data: {
      type: DataTypes.JSONB,
    },

    startsAt: {
      type: DataTypes.DATE,
    },

    endsAt: {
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
  },
  {
    sequelize,
    paranoid: true,
    validate: {
      validateFixedAmount() {
        if (this.type !== 'TICKET' && this.amountType === 'FIXED' && isNil(this.amount)) {
          throw new Error(`In ${this.name}'s tier, "Amount" is required`);
        }
      },
      validateFlexibleAmount(this: Tier) {
        if (
          !isNil(this.amount) &&
          this.amountType === 'FLEXIBLE' &&
          this.presets &&
          !this.presets.includes(this.amount)
        ) {
          throw new Error(`In ${this.name}'s tier, "Default amount" must be one of suggested values amounts`);
        }
      },
      validateMinAmount(this: Tier) {
        if (this.amountType !== 'FLEXIBLE' || isNil(this.minimumAmount) || !this.presets?.length) {
          return;
        }

        const minPreset = Math.min(...this.presets);
        if (minPreset < this.minimumAmount) {
          throw new Error(`In ${this.name}'s tier, minimum amount cannot be less than minimum suggested amounts`);
        }
      },
      validateInterval() {
        if (this.amountType === 'FIXED' && this.interval === 'flexible') {
          throw new Error(`In ${this.name}'s tier, "flexible" interval can not be selected with "fixed" amount type.`);
        }
      },
    },
  },
);

Temporal(Tier, sequelize);

export default Tier;
