import assert from 'assert';

import config from 'config';
import cryptoRandomString from 'crypto-random-string';
import debugLib from 'debug';
import * as ics from 'ics';
import slugify from 'limax';
import {
  cloneDeep,
  compact,
  defaults,
  differenceBy,
  differenceWith,
  get,
  includes,
  isEmpty,
  isNil,
  isNull,
  isUndefined,
  omit,
  omitBy,
  pick,
  round,
  set,
  sum,
  sumBy,
  trim,
  uniqWith,
  unset,
} from 'lodash';
import moment from 'moment';
import pMap from 'p-map';
import {
  Attributes,
  CreationOptional,
  FindAttributeOptions,
  FindOptions,
  HasManyCountAssociationsMixin,
  HasManyCreateAssociationMixin,
  HasManyGetAssociationsMixin,
  HasOneGetAssociationMixin,
  InferAttributes,
  InferCreationAttributes,
  NonAttribute,
  ProjectionAlias,
  WhereOptions,
} from 'sequelize';
import { v4 as uuid } from 'uuid';
import validator from 'validator';

import activities from '../constants/activities';
import { CollectiveType, CollectiveTypesList, PLACEHOLDER_USER_NAME } from '../constants/collectives';
import { Service } from '../constants/connected-account';
import { SupportedCurrency } from '../constants/currencies';
import expenseStatus from '../constants/expense-status';
import expenseTypes from '../constants/expense-type';
import FEATURE, { NEW_PLATFORM_TIPS_LEDGER_FLAG } from '../constants/feature';
import OrderStatuses from '../constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../constants/paymentMethods';
import plans, { HostPlan, PlatformSubscriptionTiers } from '../constants/plans';
import PlatformConstants from '../constants/platform';
import POLICIES, { DEFAULT_POLICIES, Policies, UseVendorPolicyValue } from '../constants/policies';
import roles, { MemberRoleLabels } from '../constants/roles';
import type { VirtualCardLimitIntervals } from '../constants/virtual-cards';
import { NotFound } from '../graphql/errors';
import {
  getBalanceAmount,
  getBalanceTimeSeries,
  getContributionsAndContributorsCount,
  getTotalAmountPaidExpenses,
  getTotalAmountReceivedAmount,
  getTotalAmountReceivedTimeSeries,
  getTotalAmountSpentAmount,
  getTotalAmountSpentTimeSeries,
  getTotalMoneyManagedAmount,
  getYearlyBudgetAmount,
} from '../lib/budget';
import { purgeCacheForCollective } from '../lib/cache';
import {
  collectiveSlugReservedList,
  filterCollectiveSettings,
  getCollectiveAvatarUrl,
  getCollectiveBackgroundImageUrl,
  isCollectiveSlugReserved,
  parseImageServiceUrl,
  validateSettings,
} from '../lib/collectivelib';
import { invalidateContributorsCache } from '../lib/contributors';
import { getFxRate, roundCentsAmount } from '../lib/currency';
import emailLib from '../lib/email';
import { formatAddress } from '../lib/format-address';
import { getGithubHandleFromUrl, getGithubUrlFromHandle } from '../lib/github';
import { isValidUploadedImage } from '../lib/images';
import { mustUpdateLocation } from '../lib/location';
import logger from '../lib/logger';
import { normalizeZoneCode } from '../lib/normalize-zone';
import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import { getPolicy, POLICIES_EDITABLE_BY_HOST_ONLY } from '../lib/policies';
import queries from '../lib/queries';
import { buildSanitizerOptions, optsSanitizeHtmlForSimplified, sanitizeHTML, stripHTML } from '../lib/sanitize-html';
import { reportErrorToSentry, reportMessageToSentry } from '../lib/sentry';
import sequelize, { DataTypes, Op, QueryTypes, Sequelize, Transaction as SequelizeTransaction } from '../lib/sequelize';
import Temporal from '../lib/sequelize-temporal';
import { collectiveSpamCheck, notifyTeamAboutSuspiciousCollective, SpamAnalysisReport } from '../lib/spam';
import { normalizeSlug } from '../lib/string-utils';
import { sanitizeTags, validateTags } from '../lib/tags';
import { isValidURL, prependHttp } from '../lib/url-utils';
import { canUseFeature } from '../lib/user-permissions';
import userlib from '../lib/userlib';
import { capitalize, formatCurrency, md5, parseToBoolean } from '../lib/utils';
import { Location as LocationType, StructuredAddress } from '../types/Location';

import AccountingCategory from './AccountingCategory';
import Activity from './Activity';
import ConnectedAccount from './ConnectedAccount';
import CustomDataTypes from './DataTypes';
import Expense, { ExpenseType } from './Expense';
import HostApplication, { HostApplicationStatus } from './HostApplication';
import LegalDocument from './LegalDocument';
import Location from './Location';
import Member from './Member';
import MemberInvitation, { PRIVATE_ACCOUNTS_SUPPORTED_ROLES } from './MemberInvitation';
import { ModelWithPublicId } from './ModelWithPublicId';
import Order from './Order';
import PaymentMethod from './PaymentMethod';
import PayoutMethod, { PayoutMethodTypes } from './PayoutMethod';
import RequiredLegalDocument from './RequiredLegalDocument';
import SocialLink, { SocialLinkType } from './SocialLink';
import Subscription from './Subscription';
import Tier from './Tier';
import Transaction from './Transaction';
import Update from './Update';
import { MAX_UPLOADED_FILE_URL_LENGTH } from './UploadedFile';
import User from './User';
import type UserToken from './UserToken';
import VirtualCard from './VirtualCard';
import { PlatformSubscription } from '.';

const debug = debugLib('models:Collective');

const { ORGANIZATION } = CollectiveType;

/**
 * The subset of GraphQL loaders used by this model. Typed structurally because importing `Loaders`
 * from `graphql/loaders` would create a circular type reference.
 */
type CollectiveLoaders = {
  Collective: {
    byId: { load: (id: number) => Promise<Collective | null> };
    host: { load: (collective: Collective) => Promise<Collective | null> };
  };
  PlatformSubscription: {
    hasPlatformTips: { load: (hostId: number) => Promise<boolean | null | undefined> };
  };
};

/** Row of a raw `SUM(amount)` query grouped by currency */
type RawCurrencyTotal = { currency: SupportedCurrency; total: number };

/** Result of the `COUNT(DISTINCT FromCollectiveId)` query in `getBackersCount` */
type BackersCountRow = { dataValues?: { count?: number | string }; count?: number | string };

/** A member entry passed to `editMembers` */
type EditMemberInput = {
  id?: number;
  role: roles;
  description?: string;
  since?: Date;
  member?: { id?: number; email?: string; name?: string; company?: string; website?: string };
};

type Goal = {
  type: string;
  amount: number;
};

type TaxSettings = {
  [key in 'VAT' | 'GST' | 'EIN']?: {
    number: string;
    type?: 'OWN' | 'HOST';
    disabled?: boolean;
  };
};

type BudgetVersion = 'v0' | 'v1' | 'v2' | 'v3';

type Settings = {
  goals?: Array<Goal>;
  collectivePage?: {
    sections?: Array<{ section?: string; isEnabled?: boolean }>;
    showGoals?: boolean;
  };
  disablePublicExpenseSubmission?: boolean;
  disablePaypalDonations?: boolean;
  disablePaypalPayouts?: boolean;
  // @deprecated Use `data.features` instead
  features?: {
    contactForm?: boolean;
    conversations?: boolean;
    paypalDonations?: boolean;
    paypalPayouts?: boolean;
    stripePaymentIntent?: boolean;
    publicProfile?: boolean;
  };
  transferwise?: {
    ignorePaymentProcessorFees?: boolean;
    ott?: boolean;
    blockedPaymentMethodTypes?: string[];
  };
  virtualcards?: {
    reminder?: boolean;
    autopause?: boolean;
    autopauseUnusedCards?: {
      enabled: boolean;
      period: number;
    };
    requestcard?: boolean;
    /** Spending limit intervals (`VirtualCardLimitIntervals`) that collectives can pick when requesting a card. All allowed by default. */
    allowedSpendingLimitIntervals?: Partial<Record<VirtualCardLimitIntervals, boolean>>;
  };
  payoutsTwoFactorAuth?: {
    enabled?: boolean;
    rollingLimit?: number;
  };
  customEmailMessage?: string;
  earlyAccess?: Record<string, boolean>;
  disableCustomContributions?: boolean;
  autoAssignExpenseCategoryPredictions?: boolean;
  apply?: boolean;
  applyMessage?: string;
  tos?: string;
  hostApplication?: {
    /** Whether the eligibility rules block applicants from submitting (defaults to true) */
    blockOnErrors?: boolean;
  };
  expenseTypes?: Partial<Record<ExpenseType, boolean>>;
  disabledTierTypes?: string[];
  /**
   * Set when the account was automatically migrated to the new platform subscription pricing. Only used to
   * show a banner in the dashboard: billing reads `data.automaticBillingMigration`, which admins cannot write.
   */
  automaticBillingMigration?: Date | string;
  /** When true, publicly show "Administrative contribution" instead of "Host fee". */
  useAlternativeHostFeeNaming?: boolean;
} & TaxSettings;

type Data = Partial<{
  policies: Policies;
  features: Partial<Record<FEATURE, boolean>>;
  address: StructuredAddress;
  replyToEmail: string;
  isTrustedHost: boolean;
  isFirstPartyHost: boolean;
  addedFundsHostFeePercent: number;
  bankTransfersHostFeePercent: number;
  stripeNotPlatformTipEligibleHostFeePercent: number;
  paypalNotPlatformTipEligibleHostFeePercent: number;
  reimbursePaymentProcessorFeeOnTips: boolean;
  platformTips: boolean;
  isGuest: boolean;
  spamReport: SpamAnalysisReport;
  canHaveChangelogUpdates: boolean;
  plan: HostPlan;
  vendorInfo: Partial<{
    contact: Partial<{
      name: string;
      email: string;
    }>;
    taxFormUrl: string;
    taxFormRequired: boolean;
    taxType: string;
    taxId: string;
    notes: string;
  }>;
  canBeUsedWithAccountIds?: number[];
  useVendorPolicy?: UseVendorPolicyValue;
  requiresProfileCompletion: boolean;
  isBlockedForUnpaidPlatformBilling?: boolean;
  isUSEntity?: boolean;
  taxableCountry?: string;
  /**
   * Internal flags below live in `data` (not `settings`) so that account admins cannot change them.
   * See oficonsortium/opencollective-security#172 and #457.
   */
  /** Ledger version used to compute the balance. Defaults to `v2` when not set. */
  budgetVersion: BudgetVersion;
  /** Whether Stripe collects platform revenue as an application fee at charge time. Defaults to `true`. */
  isPlatformRevenueDirectlyCollected: boolean;
  /** See `hasNewPlatformTipsLedger` */
  [NEW_PLATFORM_TIPS_LEDGER_FLAG]: boolean;
  /** Date the host was automatically migrated to the new platform subscription pricing, used by host settlement. */
  automaticBillingMigration: Date | string;
}> &
  Record<string, unknown>;

const defaultTiers = (currency: string) => {
  return [
    {
      type: 'TIER',
      name: 'backer',
      slug: 'backers',
      amount: 500,
      presets: [500, 1000, 2500, 5000],
      interval: 'month',
      currency: currency,
      minimumAmount: 500,
      amountType: 'FLEXIBLE',
    },
    {
      type: 'TIER',
      name: 'sponsor',
      slug: 'sponsors',
      amount: 10000,
      presets: [10000, 25000, 50000],
      interval: 'month',
      currency: currency,
      minimumAmount: 10000,
      amountType: 'FLEXIBLE',
    },
  ];
};

const longDescriptionSanitizerOptions = buildSanitizerOptions({
  titles: true,
  basicTextFormatting: true,
  multilineTextFormatting: true,
  imagesInternal: true,
  links: true,
  videoIframes: true,
});

const customMessageSanitizeOptions = buildSanitizerOptions({
  titles: true,
  basicTextFormatting: true,
  multilineTextFormatting: true,
  images: true,
  links: true,
});

const sanitizeSettingsValue = (value: { customEmailMessage?: string } | null | undefined) => {
  if (value?.customEmailMessage) {
    value.customEmailMessage = sanitizeHTML(value.customEmailMessage, customMessageSanitizeOptions);
  }
  return value;
};

/** The static plan constants overridden by `data.plan`, plus a few deprecated fields */
type LegacyPlan = HostPlan & {
  id: number;
  name: string;
  publicId: string;
  createdAt: Date;
  hostedCollectives: number;
  addedFunds: number;
  bankTransfers: number;
  transferwisePayouts: number;
  pricePerCollective?: number;
  stripeHostFeeSharePercent?: number;
  paypalHostFeeSharePercent?: number;
};

class Collective extends ModelWithPublicId<
  EntityShortIdPrefix.Collective,
  InferAttributes<
    Collective,
    {
      omit:
        | 'info'
        | 'previewImage'
        | 'cards'
        | 'invoice'
        | 'minimal'
        | 'activity'
        | 'getChildren'
        | 'getEvents'
        | 'getProjects';
    }
  >,
  InferCreationAttributes<Collective>
> {
  public static readonly nanoIdPrefix = EntityShortIdPrefix.Collective;
  public static readonly tableName = 'Collectives' as const;

  declare public id: number;
  declare public type: CollectiveType;
  declare public slug: string;
  declare public name: string;
  declare public legalName: string;
  declare public company: string;

  declare public CreatedByUserId: number;
  declare public LastEditedByUserId: number;
  declare public ParentCollectiveId: number;
  declare public parentCollective?: Collective;
  declare public HostCollectiveId: number;

  declare public hostFeePercent: number;
  declare public platformFeePercent: number;
  declare public description: string;
  declare public longDescription: string;
  /** @deprecated Use policies @see {@link Policies.EXPENSE_POLICIES}*/
  declare public expensePolicy: string;
  declare public contributionPolicy: string;
  declare public currency: SupportedCurrency;
  declare public image: string;
  declare public backgroundImage: string;
  declare public countryISO: string;
  declare public settings: Settings;
  declare public data: Data;
  declare public startsAt: Date;
  declare public endsAt: Date;
  declare public timezone: string;
  declare public isActive: boolean;
  declare public isIncognito: boolean;
  declare public isPrivate: boolean;
  declare public approvedAt: Date;
  declare public twitterHandle: string;
  declare public githubHandle: string;
  declare public repositoryUrl: string;
  declare public website: string;
  declare public publicUrl: string;
  declare public tags: Array<string>;
  declare public monthlySpending: number;
  declare public deactivatedAt: Date;
  declare public hasMoneyManagement: boolean;
  declare public hasHosting: boolean;
  declare public plan: string;

  declare public createdAt: CreationOptional<Date>;
  declare public updatedAt: CreationOptional<Date>;
  declare public deletedAt?: CreationOptional<Date>;

  declare public host?: NonAttribute<Collective>;

  declare public tiers?: NonAttribute<Array<Tier>>;
  declare public getTiers: HasManyGetAssociationsMixin<Tier>;

  declare public members?: NonAttribute<Array<Member>>;
  declare public getMembers: HasManyGetAssociationsMixin<Member>;
  declare public adminMembers?: NonAttribute<Array<Member>>;
  declare public getAdminMembers: HasManyGetAssociationsMixin<Member>;

  declare public socialLinks?: NonAttribute<Array<SocialLink>>;
  declare public getSocialLinks: HasManyGetAssociationsMixin<SocialLink>;

  declare public legalDocuments?: NonAttribute<LegalDocument[]>;
  declare public RequiredLegalDocuments?: NonAttribute<RequiredLegalDocument[]>;
  declare public getLegalDocuments: HasManyGetAssociationsMixin<LegalDocument>;
  declare public getRequiredLegalDocuments: HasManyGetAssociationsMixin<RequiredLegalDocument>;
  declare public createRequiredLegalDocument: HasManyCreateAssociationMixin<RequiredLegalDocument>;
  declare public countRequiredLegalDocuments: HasManyCountAssociationsMixin;

  declare public accountingCategories?: NonAttribute<Array<AccountingCategory>>;
  declare public getAccountingCategories: HasManyGetAssociationsMixin<AccountingCategory>;

  declare public getConnectedAccounts: HasManyGetAssociationsMixin<ConnectedAccount>;
  declare public getPayoutMethods: HasManyGetAssociationsMixin<PayoutMethod>;

  declare public getLocation: HasOneGetAssociationMixin<Location>;
  declare public location?: LocationType;

  declare public parent?: NonAttribute<Collective>;
  declare public children?: NonAttribute<Collective[]>;

  static createMany = (
    collectives: InferCreationAttributes<Collective>[],
    defaultValues?: Partial<InferCreationAttributes<Collective>>,
    sequelizeParams?: { transaction?: SequelizeTransaction },
  ) => {
    return pMap(collectives, u => Collective.create(defaults({}, u, defaultValues), sequelizeParams), {
      concurrency: 1,
    }).catch(error => {
      logger.error(error);
      reportErrorToSentry(error);
    });
  };

  static getHostCollectiveId = async (CollectiveId: number) => {
    const res = await Member.findOne({
      attributes: ['MemberCollectiveId'],
      where: { CollectiveId, role: roles.HOST },
    });
    return res && res.MemberCollectiveId;
  };

  /**
   * Generates a unique slug based on the provided base, appending a random suffix if needed.
   * E.g. "Hello World" -> "hello-world". If taken: "hello-world-agb5d6".
   */
  static generateSlug = async (
    nameOrSlug: string,
    { transaction }: { transaction?: SequelizeTransaction } = {},
  ): Promise<string> => {
    const getRandomHash = () => uuid().split('-')[0];
    const generateRandomSlug = () => `user-${getRandomHash()}`;
    if (!nameOrSlug) {
      return generateRandomSlug();
    }

    const baseSlug = slugify(nameOrSlug);
    if (!baseSlug || isCollectiveSlugReserved(baseSlug)) {
      return generateRandomSlug();
    } else if (baseSlug === 'incognito') {
      return `incognito-${getRandomHash()}`;
    }

    const slugExists = await Collective.findOne({
      attributes: ['id'],
      where: { slug: baseSlug },
      paranoid: false,
      transaction,
    });

    if (!slugExists) {
      return baseSlug;
    } else {
      return `${baseSlug}-${getRandomHash()}`;
    }
  };

  static findBySlug = (
    slug: string,
    options: Omit<FindOptions<Attributes<Collective>>, 'where'> | null = {},
    throwIfMissing = true,
  ) => {
    if (!slug || slug.length < 1) {
      return Promise.resolve(null);
    }
    return Collective.findOne({
      where: { slug: slug.toLowerCase() },
      ...options,
    }).then(collective => {
      if (!collective && throwIfMissing) {
        throw new NotFound(`No collective found with slug ${slug}`);
      }
      return collective;
    });
  };

  static generatePrivateSlug = async ({ transaction }: { transaction: SequelizeTransaction }) => {
    let exists = true;
    let slug!: string;
    while (exists) {
      slug = cryptoRandomString({ length: 16, type: 'alphanumeric' });
      exists = (await Collective.findOne({ where: { slug }, paranoid: false, transaction })) !== null;
    }
    return slug;
  };

  get previewImage() {
    if (!this.image) {
      return null;
    }

    return `${config.host.images}/proxy/images/?src=${encodeURIComponent(this.image)}&height=96`;
  }

  get info() {
    return {
      id: this.id,
      publicId: this.publicId,
      name: this.name,
      description: this.description,
      longDescription: this.longDescription,
      currency: this.currency,
      image: this.image,
      previewImage: this.previewImage,
      backgroundImage: this.backgroundImage,
      startsAt: this.startsAt,
      endsAt: this.endsAt,
      timezone: this.timezone,
      status: (this as unknown as { status?: unknown }).status,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      isActive: this.isActive,
      hasMoneyManagement: this.hasMoneyManagement,
      hasHosting: this.hasHosting,
      slug: this.slug,
      tiers: this.tiers,
      type: this.type,
      settings: this.settings,
      website: this.website,
      twitterHandle: this.twitterHandle,
      githubHandle: this.githubHandle,
      repositoryUrl: this.repositoryUrl,
      publicUrl: this.publicUrl,
      hostFeePercent: this.hostFeePercent,
      platformFeePercent: this.platformFeePercent,
      tags: this.tags,
      HostCollectiveId: this.HostCollectiveId,
      isPrivate: this.isPrivate,
    };
  }

  get cards() {
    return {
      id: this.id,
      createdAt: this.createdAt,
      name: this.name,
      slug: this.slug,
      image: this.image,
      backgroundImage: this.backgroundImage,
      publicUrl: this.publicUrl,
      description: this.description,
      settings: this.settings,
      currency: this.currency,
      hasHosting: this.hasHosting,
      isPrivate: this.isPrivate,
    };
  }

  get invoice() {
    // TODO: Not used?
    return {
      id: this.id,
      createdAt: this.createdAt,
      name: this.name,
      slug: this.slug,
      image: this.image,
      backgroundImage: this.backgroundImage,
      publicUrl: this.publicUrl,
      description: this.description,
      settings: this.settings,
      currency: this.currency,
    };
  }

  get minimal() {
    return {
      id: this.id,
      publicId: this.publicId,
      type: this.type,
      name: this.name,
      image: this.image,
      slug: this.slug,
      isIncognito: this.isIncognito,
      twitterHandle: this.twitterHandle,
      githubHandle: this.githubHandle,
      repositoryUrl: this.repositoryUrl,
      publicUrl: this.publicUrl,
      hasHosting: this.hasHosting,
      isPrivate: this.isPrivate,
    };
  }

  get activity() {
    return {
      id: this.id,
      publicId: this.publicId,
      type: this.type,
      slug: this.slug,
      name: this.name,
      legalName: this.legalName,
      company: this.company,
      website: this.website,
      isIncognito: this.isIncognito,
      isGuest: Boolean(this.data?.isGuest),
      twitterHandle: this.twitterHandle,
      githubHandle: this.githubHandle,
      repositoryUrl: this.repositoryUrl,
      description: this.description,
      previewImage: this.previewImage,
      hasHosting: this.hasHosting,
      isPrivate: this.isPrivate,
    };
  }

  /**
   * Instance Methods
   */

  /**
   * Returns the next goal with the progress and how much is missing (as one-time or monthly donation)
   * Used for the monthly reports to backers
   */
  getNextGoal = async function (this: Collective, until?: Date) {
    const goals = <Array<Goal>>get(this, 'settings.goals');
    if (!goals) {
      return null;
    }
    const stats: { balance?: number; yearlyBudget?: number } = {};
    goals.sort((a, b) => {
      if (a.amount < b.amount) {
        return -1;
      } else {
        return 1;
      }
    });

    let nextGoal:
      | (Goal & {
          progress?: number;
          percentage?: string;
          missing?: { amount: number; interval?: string };
          interval?: string;
        })
      | undefined;
    await pMap(
      goals,
      async goal => {
        if (nextGoal) {
          return;
        }
        if (goal.type === 'balance') {
          if (!stats.balance) {
            stats.balance = await this.getBalance({ endDate: until });
          }
          if (stats.balance < goal.amount) {
            nextGoal = goal;
            nextGoal.progress = Math.round((stats.balance / goal.amount) * 100) / 100;
            nextGoal.percentage = `${Math.round(nextGoal.progress * 100)}%`;
            nextGoal.missing = { amount: goal.amount - stats.balance };
            return;
          }
        }
        if (goal.type === 'yearlyBudget') {
          if (!stats.yearlyBudget) {
            stats.yearlyBudget = await this.getYearlyBudget();
          }
          if (stats.yearlyBudget < goal.amount) {
            nextGoal = goal;
            nextGoal.progress = Math.round((stats.yearlyBudget / goal.amount) * 100) / 100;
            nextGoal.percentage = `${Math.round(nextGoal.progress * 100)}%`;
            nextGoal.missing = {
              amount: roundCentsAmount((goal.amount - stats.yearlyBudget) / 12, this.currency),
              interval: 'month',
            };
            nextGoal.interval = 'year';
            return;
          }
        }
      },
      { concurrency: 1 },
    );

    return nextGoal;
  };

  updateSocialLinks = async function (
    this: Collective,
    socialLinksInput: Array<{ type: SocialLinkType; url: string }>,
    dbTransaction: SequelizeTransaction | null = null,
  ) {
    type SocialLinkInput = { type: SocialLinkType; url: string };
    const areSocialLinkEqual = (aSl: SocialLinkInput, bSl: SocialLinkInput) =>
      aSl.type === bSl.type && aSl.url === bSl.url;
    const socialLinks = uniqWith(socialLinksInput, areSocialLinkEqual);
    if (socialLinks.length > 10) {
      throw new Error('account cannot set more than 10 social links');
    }

    if (socialLinks.length === 0) {
      await SocialLink.destroy({ where: { CollectiveId: this.id }, transaction: dbTransaction });
      return [];
    }

    const runInTransaction = async (transaction: SequelizeTransaction) => {
      const existingLinks = await SocialLink.findAll({
        where: {
          CollectiveId: this.id,
        },
        transaction,
        lock: true,
      });

      const isSameLink = (link1: SocialLinkInput, link2: SocialLinkInput) =>
        link1.url === link2.url && link1.type === link2.type;
      const removedLinks = differenceWith(existingLinks, socialLinks, isSameLink);

      if (removedLinks.length !== 0) {
        await SocialLink.destroy({
          where: {
            CollectiveId: this.id,
            [Op.and]: {
              [Op.or]: removedLinks.map(rl => ({
                url: rl.url,
                type: rl.type,
              })),
            },
          },
          transaction,
        });
      }

      const updatedSocialLinks = await SocialLink.bulkCreate(
        socialLinks.map((socialLink, order) => ({
          url: socialLink.url,
          type: socialLink.type,
          CollectiveId: this.id,
          order,
        })),
        {
          updateOnDuplicate: ['order'],
          transaction,
        },
      );

      // updates deprecated collective fields with social links until references to these fields are migrated.
      const collectiveFields: {
        twitterHandle?: string;
        githubHandle?: string;
        website?: string;
        repositoryUrl?: string;
      } = {};

      const twitterSocialLink = updatedSocialLinks.find(sl => sl.type === SocialLinkType.TWITTER);
      if (twitterSocialLink && twitterSocialLink.url) {
        const match = twitterSocialLink.url.match(/https:\/\/twitter.com\/([^/]*)[/]?$/);
        if (match && match.length === 2) {
          collectiveFields.twitterHandle = match[1];
        }
      }

      const githubSocialLink = updatedSocialLinks.find(sl => sl.type === SocialLinkType.GITHUB);
      if (githubSocialLink && githubSocialLink.url) {
        collectiveFields.githubHandle = getGithubHandleFromUrl(githubSocialLink.url);
      }

      const websiteSocialLink = updatedSocialLinks.find(sl => sl.type === SocialLinkType.WEBSITE);
      if (websiteSocialLink && websiteSocialLink.url) {
        collectiveFields.website = websiteSocialLink.url;
      }

      const repositorySocialLink = updatedSocialLinks.find(sl =>
        [SocialLinkType.GIT, SocialLinkType.GITHUB, SocialLinkType.GITLAB].includes(sl.type),
      );
      if (repositorySocialLink && repositorySocialLink.url) {
        collectiveFields.repositoryUrl = repositorySocialLink.url;
      }

      await this.update(
        {
          ...collectiveFields,
        },
        {
          transaction,
        },
      );

      return updatedSocialLinks;
    };

    return dbTransaction ? runInTransaction(dbTransaction) : sequelize.transaction(runInTransaction);
  };

  getParentCollective = async function (
    this: Collective,
    {
      attributes = null,
      loaders = null,
      transaction = undefined,
    }: {
      attributes?: FindAttributeOptions | null;
      loaders?: Pick<CollectiveLoaders, 'Collective'> | null;
      transaction?: SequelizeTransaction;
    } = {},
  ) {
    if (!this.ParentCollectiveId) {
      return null;
    } else if (attributes) {
      return Collective.findByPk(this.ParentCollectiveId, { attributes, transaction });
    } else if (this.parentCollective) {
      return this.parentCollective;
    } else if (loaders && !transaction) {
      this.parentCollective = await loaders.Collective.byId.load(this.ParentCollectiveId);
      return this.parentCollective;
    } else {
      this.parentCollective = await Collective.findByPk(this.ParentCollectiveId, { transaction });
      return this.parentCollective;
    }
  };

  getICS = function (this: Collective) {
    if (this.type !== 'EVENT') {
      throw new Error('Can only generate ICS for collectives of type EVENT');
    }
    return new Promise(resolve => {
      return this.getParentCollective().then(async parentCollective => {
        const url = `${config.host.website}/${parentCollective!.slug}/events/${this.slug}`;
        const startDate = new Date(this.startsAt);
        const endDate = new Date(this.endsAt);
        const start: ics.DateArray = [
          startDate.getFullYear(),
          startDate.getMonth() + 1,
          startDate.getDate(),
          startDate.getHours(),
          startDate.getMinutes(),
        ];
        const end: ics.DateArray = [
          endDate.getFullYear(),
          endDate.getMonth() + 1,
          endDate.getDate(),
          endDate.getHours(),
          endDate.getMinutes(),
        ];

        // Build description as HTML
        const descriptionParts = [this.description, this.longDescription].filter(Boolean);
        if (this.data?.privateInstructions) {
          descriptionParts.push(`Private instructions:\n${stripHTML(this.data.privateInstructions as string)}`);
        }

        const location = await this.getLocation();
        let locationString = location?.name || '';
        if (location?.address) {
          locationString += `, ${location.address}`;
        }
        if (location?.country) {
          locationString += `, ${location.country}`;
        }
        const alarms: Array<ics.Alarm> = [
          {
            action: 'audio',
            trigger: { hours: 24, minutes: 0, before: true },
            repeat: 2,
            attachType: 'VALUE=URI',
            attach: 'Glass',
          },
          {
            action: 'audio',
            trigger: { hours: 72, minutes: 0, before: true },
            repeat: 2,
            attachType: 'VALUE=URI',
            attach: 'Glass',
          },
        ];
        const event: ics.EventAttributes = {
          title: this.name,
          description: descriptionParts.join('\n\n'),
          start,
          end,
          location: locationString,
          url,
          status: 'CONFIRMED',
          organizer: {
            name: parentCollective!.name,
            email: `no-reply@opencollective.com`,
          },
          alarms,
        };
        if (location?.lat) {
          event.geo = { lat: location.lat, lon: location.long };
        }
        ics.createEvent(event, (err, res) => {
          if (err) {
            logger.error(`Error while generating the ics file for event id ${this.id} (${url})`, err);
            reportErrorToSentry(err, { extra: { eventId: this.id, url } });
          }
          return resolve(res);
        });
      });
    });
  };

  // If no image has been provided, try to find an image using gravatar and save it
  findImageForUser = function (this: Collective, user: User | null | undefined, force = false) {
    if (this.getDataValue('image')) {
      return;
    }

    if (this.type === 'USER') {
      if (user && user.email && this.name && !['incognito', PLACEHOLDER_USER_NAME].includes(this.name)) {
        const emailHash = md5(user.email.toLowerCase().trim());
        const avatar = `https://www.gravatar.com/avatar/${emailHash}?default=404`;
        return this.checkAndUpdateImage(avatar, force);
      }
    }

    return Promise.resolve();
  };

  /**
   * Returns the incognito member for this collective (or null if none exists).
   * Be careful: the link between an account and the incognito profile is a private information.
   */
  getIncognitoMember = async function (this: Collective, { transaction }: { transaction?: SequelizeTransaction } = {}) {
    return Member.findOne({
      transaction,
      where: {
        [this.isIncognito ? 'CollectiveId' : 'MemberCollectiveId']: this.id,
        role: roles.ADMIN,
      },
      include: [
        { association: 'memberCollective', required: true, where: { type: CollectiveType.USER, isIncognito: false } },
        { association: 'collective', required: true, where: { type: CollectiveType.USER, isIncognito: true } },
      ],
    });
  };

  /**
   * Returns the incognito profile for this collective (or null if none exists).
   * Be careful: the link between an account and the incognito profile is a private information.
   */
  getIncognitoProfile = async function (
    this: Collective,
    { transaction }: { transaction?: SequelizeTransaction } = {},
  ) {
    if (this.type !== CollectiveType.USER) {
      return null;
    } else if (this.isIncognito) {
      return this;
    } else {
      const incognitoMember = await this.getIncognitoMember({ transaction });
      return incognitoMember?.collective || null;
    }
  };

  /**
   * Returns the incognito profile for this collective, creating it if necessary
   */
  getOrCreateIncognitoProfile = async function (
    this: Collective,
    { transaction }: { transaction?: SequelizeTransaction } = {},
  ) {
    if (this.type !== CollectiveType.USER) {
      throw new Error(`Incognito profiles can only be created for users (not ${this.type})`);
    }

    // Always run in a transaction (we manually start one below if not provided)
    const getOrCreateIncognitoProfileInTransaction = async (transaction: SequelizeTransaction) => {
      const existingProfile = await this.getIncognitoProfile({ transaction });
      if (existingProfile) {
        return existingProfile;
      }

      const user = (await this.getUser({ transaction }))!;
      const account = await Collective.create(
        {
          name: 'Incognito',
          currency: this.currency,
          type: CollectiveType.USER,
          isIncognito: true,
          settings: null,
          CreatedByUserId: user.id,
          data: { UserCollectiveId: user.CollectiveId, UserId: user.id },
        },
        { transaction },
      );

      await Member.create(
        {
          MemberCollectiveId: user.CollectiveId,
          CollectiveId: account.id,
          role: roles.ADMIN,
          CreatedByUserId: user.id,
        },
        { transaction },
      );

      return account;
    };

    if (transaction) {
      return getOrCreateIncognitoProfileInTransaction(transaction);
    } else {
      return sequelize.transaction(getOrCreateIncognitoProfileInTransaction);
    }
  };

  // Save image it if it returns 200
  checkAndUpdateImage = async function (this: Collective, image: string, force = false) {
    if (force || !(['e2e', 'ci', 'test'] as Array<string | undefined>).includes(process.env.OC_ENV)) {
      try {
        const response = await fetch(image);
        if (response.status !== 200) {
          throw new Error(`status=${response.status}`);
        }
        const body = await response.text();
        if (body.length === 0) {
          throw new Error(`length=0`);
        }
        return this.update({ image });
      } catch (err) {
        logger.info(`collective.checkAndUpdateImage: Unable to fetch ${image} (${(err as Error).message})`);
      }
    }
  };

  // run when attaching a Stripe Account to this user/organization collective
  // this Payment Method will be used for "Add Funds"
  activateMoneyManagement = async function (
    this: Collective,
    {
      remoteUser = null,
      force = false,
      silent = false,
      transaction,
    }: {
      force?: boolean;
      silent?: boolean;
      remoteUser?: User | null;
      transaction?: SequelizeTransaction;
    } = {},
  ): Promise<Collective> {
    if (this.type !== ORGANIZATION) {
      throw new Error('This account type cannot activate "Money Management".');
    } else if (this.HostCollectiveId && this.HostCollectiveId !== this.id) {
      throw new Error('Money Management cannot be activated for an account that is hosted by another account.');
    }

    const hasNewPricing = parseToBoolean(config.features?.newPricing);
    const updateInTransaction = async (transaction: SequelizeTransaction) => {
      if (!this.hasMoneyManagement || force) {
        const updatedValues = {
          hasMoneyManagement: true,
          plan: hasNewPricing ? undefined : 'start-plan-2021',
          hostFeePercent: undefined,
          platformFeePercent: undefined,
        };
        // hostFeePercent and platformFeePercent are not supposed to be set at this point
        // but we're dealing with legacy tests here
        if (this.hostFeePercent === null) {
          updatedValues.hostFeePercent = config.fees.default.hostPercent;
        }
        if (this.platformFeePercent === null) {
          updatedValues.platformFeePercent = config.fees.default.platformPercent;
        }
        await this.update(updatedValues, { transaction });
      }

      await this.getOrCreateHostPaymentMethod({ transaction });

      await this.activateBudget({ transaction });

      if (hasNewPricing) {
        const defaultPlan = PlatformSubscriptionTiers[0]; // Discover plan
        await PlatformSubscription.replaceCurrentSubscription(this, new Date(), defaultPlan, remoteUser, {
          notify: !silent,
          transaction,
        });
      }

      if (!silent) {
        await Activity.create(
          {
            type: activities.ACTIVATED_MONEY_MANAGEMENT,
            CollectiveId: this.id,
            FromCollectiveId: this.id,
            UserId: remoteUser?.id,
            data: { collective: this.info },
          },
          { transaction },
        );
      }
    };

    if (transaction) {
      await updateInTransaction(transaction);
    } else {
      await sequelize.transaction(updateInTransaction);
    }

    return this;
  };

  getOrCreateInternalPaymentMethod = async function (this: Collective) {
    const paymentMethod = await PaymentMethod.findOne({
      where: {
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.COLLECTIVE,
        CollectiveId: this.id,
        currency: this.currency,
      },
    });

    if (paymentMethod) {
      return paymentMethod;
    }

    return PaymentMethod.create({
      CollectiveId: this.id,
      service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
      type: PAYMENT_METHOD_TYPE.COLLECTIVE,
      name: `${this.name} (${capitalize(this.type.toLowerCase())})`,
      primary: true,
      currency: this.currency,
    });
  };

  getOrCreateHostPaymentMethod = async function (
    this: Collective,
    { transaction }: { transaction?: SequelizeTransaction } = {},
  ) {
    const hostPaymentMethod = await PaymentMethod.findOne({
      where: {
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.HOST,
        CollectiveId: this.id,
        currency: this.currency,
      },
      transaction,
    });

    if (hostPaymentMethod) {
      return hostPaymentMethod;
    }

    return PaymentMethod.create(
      {
        CollectiveId: this.id,
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.HOST,
        name: `${this.name} (Host)`,
        primary: true,
        currency: this.currency,
      },
      { transaction },
    );
  };

  /**
   * If the collective is a host, it needs to remove existing hosted collectives before
   * deactivating it as a host.
   */
  deactivateMoneyManagement = async function (
    this: Collective,
    {
      remoteUser = null,
      transaction,
      silent = false,
    }: { remoteUser?: User | null; transaction?: SequelizeTransaction; silent?: boolean } = {},
  ) {
    if (this.hasHosting) {
      throw new Error(`Can't deactive money management with hosting activated.`);
    }

    const updateInTransaction = async (transaction: SequelizeTransaction) => {
      await this.deactivateBudget({ transaction });

      const settings = this.settings ? cloneDeep(this.settings) : {};
      unset(settings, 'paymentMethods.manual');

      await this.update({ hasMoneyManagement: false, plan: null, settings }, { transaction });

      await ConnectedAccount.destroy({
        where: {
          service: [Service.STRIPE, Service.TRANSFERWISE],
          CollectiveId: this.id,
        },
        transaction,
      });

      if (!silent) {
        await Activity.create(
          {
            type: activities.DEACTIVATED_MONEY_MANAGEMENT,
            CollectiveId: this.id,
            FromCollectiveId: this.id,
            UserId: remoteUser?.id,
            data: { collective: this.info },
          },
          { transaction },
        );
      }

      // Cancel the platform subscription if it exists
      const currentSubscription = await PlatformSubscription.getCurrentSubscription(this.id, { transaction });
      if (currentSubscription) {
        // The subscription is terminated at the start of the day (we don't bill for the deactivation day),
        // so that a new one can be created if money management is reactivated the same day.
        await currentSubscription.terminate({ inclusive: false, transaction });
      }
    };

    if (transaction) {
      await updateInTransaction(transaction);
    } else {
      await sequelize.transaction(updateInTransaction);
    }

    return this;
  };

  activateHosting = async function (
    this: Collective,
    { remoteUser = null, transaction }: { remoteUser?: User | null; transaction?: SequelizeTransaction } = {},
  ) {
    if (this.type !== ORGANIZATION) {
      throw new Error('This account type cannot activate "Fiscal Hosting".');
    }

    if (!this.hasMoneyManagement) {
      throw new Error(`Can't active hosting without money management.`);
    }

    const updateInTransaction = async (transaction: SequelizeTransaction) => {
      await this.update({ hasHosting: true }, { transaction });

      await Activity.create(
        {
          type: activities.ACTIVATED_HOSTING,
          CollectiveId: this.id,
          FromCollectiveId: this.id,
          UserId: remoteUser?.id,
          data: { collective: this.info },
        },
        { transaction },
      );
    };

    if (transaction) {
      await updateInTransaction(transaction);
    } else {
      await sequelize.transaction(updateInTransaction);
    }

    return this;
  };

  deactivateHosting = async function (
    this: Collective,
    {
      remoteUser = null,
      transaction = undefined,
    }: { remoteUser?: User | null; transaction?: SequelizeTransaction } = {},
  ) {
    const updateInTransaction = async (transaction: SequelizeTransaction) => {
      const hostedCollectives = await this.getHostedCollectivesCount({ transaction });
      if (hostedCollectives >= 1) {
        throw new Error(
          `You can't deactivate hosting while still hosting ${hostedCollectives} other collectives. Please contact support: support@opencollective.com.`,
        );
      }

      // Make sure we clean up all pending applications
      await HostApplication.update(
        { status: HostApplicationStatus.EXPIRED },
        { where: { HostCollectiveId: this.id }, transaction },
      );

      await Member.destroy({ where: { MemberCollectiveId: this.id, role: 'HOST' }, transaction });

      await Collective.update(
        { HostCollectiveId: null },
        { hooks: false, where: { HostCollectiveId: this.id, isActive: false }, transaction },
      );

      await this.update({ hasHosting: false }, { transaction });

      await Activity.create(
        {
          type: activities.DEACTIVATED_HOSTING,
          CollectiveId: this.id,
          FromCollectiveId: this.id,
          UserId: remoteUser?.id,
          data: { collective: this.info },
        },
        { transaction },
      );
    };

    if (transaction) {
      await updateInTransaction(transaction);
    } else {
      await sequelize.transaction(updateInTransaction);
    }

    return this;
  };

  enableFeature = async function (
    this: Collective,
    feature: FEATURE,
    { transaction }: { transaction?: SequelizeTransaction } = {},
  ) {
    assert(FEATURE[feature], `Feature ${feature} is not supported`);

    const children = await this.getChildren({ transaction });
    const processCollective = (account: Collective) =>
      account.update({ data: omit(cloneDeep(account.data || {}), `features.${feature}`) }, { transaction });

    return Promise.all([this, ...children].map(processCollective));
  };

  disableFeature = async function (
    this: Collective,
    feature: FEATURE,
    { transaction }: { transaction?: SequelizeTransaction } = {},
  ) {
    assert(FEATURE[feature], `Feature ${feature} is not supported`);

    const children = await this.getChildren({ transaction });
    const processCollective = (account: Collective) =>
      account.update({ data: set(cloneDeep(account.data || {}), `features.${feature}`, false) }, { transaction });

    return Promise.all([this, ...children].map(processCollective));
  };

  freeze = async function (
    this: Collective,
    messageForCollectiveAdmins: string,
    pauseExistingRecurringContributions: boolean,
    messageForContributors: string | undefined = undefined,
    user: User | null = null,
  ) {
    if (this.isFrozen()) {
      throw new Error('This account is already frozen');
    }

    const host = this.host || (await this.getHostCollective());
    await sequelize.transaction(async transaction => {
      // Block all features for this collective and its children
      await this.disableFeature(FEATURE.ALL, { transaction });

      // Pause all recurring contributions
      if (pauseExistingRecurringContributions) {
        await Order.stopActiveSubscriptions(this.id, OrderStatuses.PAUSED, {
          messageForContributors,
          messageSource: 'HOST',
          paymentProviderAction: 'PAUSE',
          transaction,
          createActivity: false, // We try to keep the freeze/unfreeze behavior as invisible as possible for most people
          pausedByFreezeOfHostId: host!.id,
        });
      }

      // Create the notification
      await Activity.create(
        {
          type: activities.COLLECTIVE_FROZEN,
          CollectiveId: this.id,
          HostCollectiveId: host!.id,
          UserId: user?.id,
          data: {
            collective: this.info,
            host: host!.info,
            message: messageForCollectiveAdmins,
            pauseExistingRecurringContributions,
            messageForContributors,
          },
        },
        { transaction },
      );
    });
  };

  unfreeze = async function (
    this: Collective,
    messageForCollectiveAdmins: string,
    messageForContributors: string,
    user: User | null = null,
    { resumeContributions = true }: { resumeContributions?: boolean } = {},
  ) {
    if (!this.isFrozen()) {
      throw new Error('This account is already unfrozen');
    }

    const host = this.host || (await this.getHostCollective());
    await sequelize.transaction(async transaction => {
      // Unblock all features for this collective and its children
      await this.enableFeature(FEATURE.ALL, { transaction });

      // Unpause the recurring contributions paused by this host's freeze
      if (resumeContributions) {
        await Order.resumePausedSubscriptions(this.id, host!.id, {
          messageForContributors,
          messageSource: 'HOST',
          transaction,
          createActivity: false, // We try to keep the freeze/unfreeze behavior as invisible as possible for most people
        });
      }

      // Create the notification
      await Activity.create(
        {
          type: activities.COLLECTIVE_UNFROZEN,
          CollectiveId: this.id,
          HostCollectiveId: host!.id,
          UserId: user?.id,
          data: {
            collective: this.info,
            host: host!.info,
            message: messageForCollectiveAdmins,
            messageForContributors,
          },
        },
        { transaction },
      );
    });
  };

  isFrozen = function (this: Collective) {
    return this.data?.features?.[FEATURE.ALL] === false;
  };

  hasBudget = function (this: Collective) {
    if (
      [CollectiveType.COLLECTIVE, CollectiveType.EVENT, CollectiveType.PROJECT, CollectiveType.FUND].includes(this.type)
    ) {
      return true;
    } else if (this.type === CollectiveType.ORGANIZATION) {
      return this.hasMoneyManagement && this.isActive;
    } else {
      return false;
    }
  };

  hasPublicLocation = function (this: Collective): boolean {
    return [CollectiveType.COLLECTIVE, CollectiveType.EVENT, CollectiveType.ORGANIZATION].includes(this.type);
  };

  /**
   * Whether this host opted in to the new platform-tips ledger (PLATFORM_TIP credits routed to
   * the host's own platform-tips account, APPLICATION_FEE pair on the Stripe app-fee path, and
   * settlement billed directly against the platform-tips account).
   */
  hasNewPlatformTipsLedger = function (this: Collective): boolean {
    return Boolean(this.data?.[NEW_PLATFORM_TIPS_LEDGER_FLAG]);
  };

  /**
   * Activate Budget (so the "Host Organization" can receive financial contributions and manage expenses)
   */
  activateBudget = async function (this: Collective, { transaction }: { transaction?: SequelizeTransaction } = {}) {
    if (
      !this.hasMoneyManagement ||
      ![CollectiveType.ORGANIZATION].includes(this.type) ||
      (this.HostCollectiveId && this.HostCollectiveId !== this.id)
    ) {
      return;
    }

    const updateInTransaction = async (transaction: SequelizeTransaction) => {
      await this.update(
        {
          isActive: true,
          HostCollectiveId: this.id,
          settings: { ...this.settings, hostCollective: { id: this.id } } as Collective['settings'],
          approvedAt: new Date(),
        },
        {
          transaction,
        },
      );

      await PaymentMethod.destroy({
        where: {
          CollectiveId: this.id,
          service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
          type: PAYMENT_METHOD_TYPE.COLLECTIVE,
        },
        transaction,
      });

      await PaymentMethod.create(
        {
          CollectiveId: this.id,
          service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
          type: PAYMENT_METHOD_TYPE.COLLECTIVE,
          name: `${capitalize(this.name)} (${capitalize(this.type.toLowerCase())})`,
          primary: true,
          currency: this.currency,
        },
        {
          transaction,
        },
      );
    };

    if (transaction) {
      await updateInTransaction(transaction);
    } else {
      await sequelize.transaction(updateInTransaction);
    }

    return this;
  };

  /**
   * Deactivate Budget
   */
  deactivateBudget = async function (this: Collective, { transaction }: { transaction?: SequelizeTransaction } = {}) {
    const updateInTransaction = async (transaction: SequelizeTransaction) => {
      await this.update(
        {
          isActive: false,
          HostCollectiveId: null,
          settings: omit(this.settings, ['hostCollective']),
          approvedAt: null,
        },
        { transaction },
      );

      await Member.destroy({
        where: {
          role: roles.HOST,
          MemberCollectiveId: this.id,
          CollectiveId: this.id,
        },
        transaction,
      });

      await PaymentMethod.destroy({
        where: {
          CollectiveId: this.id,
          service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
          type: PAYMENT_METHOD_TYPE.COLLECTIVE,
        },
        transaction,
      });
    };

    if (transaction) {
      await updateInTransaction(transaction);
    } else {
      await sequelize.transaction(updateInTransaction);
    }

    return this;
  };

  /**
   * Returns true if Collective is a host account open to applications.
   */
  canApply = function (this: Collective) {
    return Boolean(
      this.hasHosting && !this.isPrivate && this.settings?.apply && !this.data?.isBlockedForUnpaidPlatformBilling,
    );
  };

  /**
   * Returns true if the collective can be used as a payout profile for an expense
   */
  canBeUsedAsPayoutProfile = function (this: Collective) {
    return !this.isIncognito;
  };

  // This is quite ugly, and only needed for events.
  // I'd argue that we should store the event slug as `${parentCollectiveSlug}/events/${eventSlug}`
  getUrlPath = async function (this: Collective) {
    if (this.type === CollectiveType.EVENT || this.type === CollectiveType.PROJECT) {
      const parent = await this.getParentCollective({ attributes: ['id', 'slug'] });
      const pathType = {
        [CollectiveType.EVENT]: 'events',
        [CollectiveType.PROJECT]: 'projects',
      };
      if (!parent) {
        logger.error(`${this.type} (${this.id}) with an invalid parent (${this.ParentCollectiveId}).`);
        reportMessageToSentry('Event/project has invalid parent', { extra: { collective: this.info } });
        return `/collective/${pathType[this.type]}/${this.slug}`;
      }
      return `/${parent.slug}/${pathType[this.type]}/${this.slug}`;
    } else {
      return `/${this.slug}`;
    }
  };

  // Returns the User model of the User that created this collective
  getUser = async function (
    this: Collective,
    queryParams: Omit<FindOptions<Attributes<User>>, 'where'> | undefined = undefined,
  ) {
    if (this.type === CollectiveType.USER) {
      return User.findOne({ where: { CollectiveId: this.id }, ...queryParams });
    } else {
      return null;
    }
  };

  getAdmins = async function (this: Collective) {
    const members = await Member.findAll({
      where: {
        CollectiveId: this.id,
        role: roles.ADMIN,
      },
      include: [{ model: Collective, as: 'memberCollective' }],
    });
    return members.map(member => member.memberCollective);
  };

  getMemberships = async function (this: Collective, { role }: { role?: string } = {}) {
    const members = await Member.findAll({
      where: {
        MemberCollectiveId: this.id,
        role: role,
      },
      include: [{ model: Collective, as: 'collective' }],
    });
    return members.map(member => member.collective);
  };

  /**
   * Get the admin users { id, email } of this collective
   *
   */
  getAdminUsers = async function (
    this: Collective,
    {
      collectiveAttributes,
      paranoid = true,
      transaction = undefined,
    }: {
      collectiveAttributes?: FindAttributeOptions;
      paranoid?: boolean;
      transaction?: SequelizeTransaction;
    } = {},
  ): Promise<User[]> {
    if (this.type === 'USER' && !this.isIncognito) {
      // Incognito profiles rely on the `Members` entry to know which user it belongs to
      return [
        (await this.getUser({
          paranoid,
          transaction,
          include: !isUndefined(collectiveAttributes)
            ? [{ association: 'collective', required: true, attributes: collectiveAttributes }]
            : [],
        }))!,
      ];
    } else {
      return this.getMembersUsers({
        CollectiveId: ['EVENT', 'PROJECT'].includes(this.type) ? this.ParentCollectiveId : this.id,
        role: roles.ADMIN,
        collectiveAttributes,
        paranoid,
        transaction,
      });
    }
  };

  /**
   * Returns all the users that are members of this collective for the given roles
   * If a collective profile (COLLECTIVE, ORGANIZATION, etc) matches the given roles,
   * nothing is returned for them.
   */
  getMembersUsers = async function (
    this: Collective,
    {
      CollectiveId = this.id,
      role = [],
      collectiveAttributes = [], // Don't include the member collective by default. Pass `null` to fetch all attributes.
      paranoid = true,
      transaction = undefined,
    }: {
      CollectiveId?: number | number[];
      role?: string | string[];
      collectiveAttributes?: FindAttributeOptions;
      paranoid?: boolean;
      transaction?: SequelizeTransaction;
    } = {},
  ): Promise<User[]> {
    return User.findAll({
      group: ['User.id', 'collective.id'],
      order: [['id', 'ASC']], // Not needed, but it's always nice to have a consistent order (e.g. for tests)
      paranoid,
      transaction,
      include: [
        {
          association: 'collective',
          required: true,
          attributes: collectiveAttributes,
          paranoid,
          include: [
            {
              association: 'memberships',
              required: true,
              attributes: [],
              paranoid,
              where: { CollectiveId, role },
            },
          ],
        },
      ],
    });
  };

  getChildren: (query?: FindOptions<InferAttributes<Collective>>) => Promise<Collective[]> = function (
    this: Collective,
    query: FindOptions<InferAttributes<Collective>> = {},
  ): Promise<Collective[]> {
    return Collective.findAll({
      order: [
        ['createdAt', 'DESC'],
        ['id', 'DESC'],
      ],
      ...query,
      where: { type: { [Op.ne]: CollectiveType.VENDOR }, ...query.where, ParentCollectiveId: this.id },
    });
  };

  getEvents: (query?: FindOptions<InferAttributes<Collective>>) => Promise<Collective[]> = function (
    this: Collective,
    query: FindOptions<InferAttributes<Collective>> = {},
  ): Promise<Collective[]> {
    return this.getChildren({
      order: [
        ['startsAt', 'DESC'],
        ['endsAt', 'DESC'],
        ['id', 'DESC'],
      ],
      ...query,
      where: { ...query.where, type: CollectiveType.EVENT },
    });
  };

  getProjects: (query?: FindOptions<InferAttributes<Collective>>) => Promise<Collective[]> = function (
    this: Collective,
    query: FindOptions<InferAttributes<Collective>> = {},
  ): Promise<Collective[]> {
    return this.getChildren({
      ...query,
      order: [
        ['deactivatedAt', 'DESC'], // Will put active projects first, ordering the others by deactivation date
        ['createdAt', 'DESC'],
        ['id', 'DESC'],
      ],
      where: { ...query.where, type: CollectiveType.PROJECT },
    });
  };

  /**
   * Return stats about backers based on the Members table
   *  - stats.backers.lastMonth: number of backers by endDate
   *  - stats.backers.previousMonth: number of backers by startDate
   *  - stats.backers.new: the number of backers whose first donation was after startDate
   */
  getBackersStats = function (this: Collective, startDate: Date, endDate: Date) {
    const getBackersUntil = (until: Date) =>
      Member.count({
        where: {
          CollectiveId: this.id,
          role: roles.BACKER,
          createdAt: { [Op.lt]: until },
        },
      });

    return Promise.all([getBackersUntil(startDate), getBackersUntil(endDate)]).then(results => {
      return {
        backers: {
          lastMonth: results[1],
          previousMonth: results[0],
          new: results[1] - results[0],
        },
      };
    });
  };

  /**
   * Get new orders in last time period
   * @param {*} startDate beginning of the time period
   * @param {*} endDate end of the time period
   */
  getNewOrders = async function (this: Collective, startDate = 0, endDate = new Date(), where = {}) {
    const orders = await Order.findAll({
      where: {
        CollectiveId: this.id,
        FromCollectiveId: { [Op.ne]: this.id },
        createdAt: { [Op.gte]: startDate, [Op.lt]: endDate },
        ...where,
      },
      paranoid: false,
      include: [{ model: Collective, as: 'fromCollective' }, { model: Tier }],
    });
    orders.sort((a, b) => {
      if (a.dataValues.totalAmount > b.dataValues.totalAmount) {
        return -1;
      } else {
        return 1;
      }
    });

    // Prepare objects to consumption in templates
    return orders.map(order => ({
      ...order.info,
      fromCollective: order.fromCollective!.info,
      Tier: order.Tier ? order.Tier.info : null,
    }));
  };

  /**
   * Get orders whose subscription was cancelled during last time period
   * @param {*} startDate beginning of the time period
   * @param {*} endDate end of the time period
   */
  getCancelledOrders = async function (this: Collective, startDate = 0, endDate = new Date()) {
    let orders = <Array<Order & { totalTransactions?: number }>>await Order.findAll({
      where: {
        CollectiveId: this.id,
      },
      include: [
        {
          model: Subscription,
          required: true,
          where: {
            deactivatedAt: { [Op.gte]: startDate, [Op.lt]: endDate },
          },
        },
        {
          model: Collective,
          as: 'fromCollective',
        },
        {
          model: Tier,
        },
      ],
    });

    orders = await Promise.all(
      orders.map(async order => {
        order.totalTransactions = await order.getTotalTransactions();
        return order;
      }),
    );

    orders.sort((a, b) => {
      if (a.dataValues.totalAmount > b.dataValues.totalAmount) {
        return -1;
      } else {
        return 1;
      }
    });

    // Prepare objects to consumption in templates
    return orders.map(order => ({
      ...order.info,
      fromCollective: order.fromCollective!.info,
      Tier: order.Tier ? order.Tier.info : null,
      totalTransactions: order.totalTransactions,
    }));
  };

  /**
   * Get the total number of backers (individuals or organizations that have given money to the collective)
   * @params: { type, since, until }
   * type: COLLECTIVE/USER/ORGANIZATION or an array of types
   * until: date till when to count the number of backers
   */
  getBackersCount = function (
    this: Collective,
    options: {
      since?: Date | string | number;
      until?: Date | string | number;
      type?: string | string[];
      group?: string;
    } = {},
  ) {
    const where: WhereOptions = {
      CollectiveId: this.id,
      FromCollectiveId: { [Op.ne]: this.HostCollectiveId },
      type: 'CREDIT',
    };
    const attributes: (string | ProjectionAlias)[] = [
      [Sequelize.fn('COUNT', Sequelize.fn('DISTINCT', Sequelize.col('FromCollectiveId'))), 'count'],
    ];

    if (options.since) {
      where.createdAt = where.createdAt || {};
      where.createdAt[Op.gte] = options.since;
    }
    if (options.until) {
      where.createdAt = where.createdAt || {};
      where.createdAt[Op.lt] = options.until;
    }

    const query: FindOptions = { attributes, where };
    if (options.type) {
      const types = typeof options.type === 'string' ? [options.type] : options.type;
      query.include = [
        {
          model: Collective,
          as: 'fromCollective',
          attributes: [],
          required: true,
          where: { type: { [Op.in]: types } },
        },
      ];
      query.raw = true; // need this otherwise it automatically also fetches Transaction.id which messes up everything
    }

    let method: 'findAll' | 'findOne';
    if (options.group) {
      attributes.push('fromCollective.type');
      query.include = [
        {
          model: Collective,
          as: 'fromCollective',
          attributes: [],
          required: true,
        },
      ];
      query.raw = true; // need this otherwise it automatically also fetches Transaction.id which messes up everything
      query.group = options.group;
      method = 'findAll';
    } else {
      method = 'findOne';
    }

    return (Transaction[method](query) as Promise<unknown>).then(
      (res): number | Promise<number> | Record<string, number | undefined> => {
        if (options.group) {
          const stats: { id: number; all: number | undefined; [type: string]: number | undefined } = {
            id: this.id,
            all: undefined,
          };
          let all = 0;
          // when it's a raw query, the result is not in dataValues
          (res as { type: string; count: number }[]).forEach(r => {
            stats[r.type] = r.count;
            all += r.count;
          });
          stats.all = all;
          debug('getBackersCount', stats);
          return stats;
        } else {
          const result = (res as BackersCountRow).dataValues || (res as BackersCountRow);
          debug('getBackersCount', result);
          if (!result.count) {
            return 0;
          }
          return Promise.resolve(Number(result.count));
        }
      },
    );
  };

  getIncomingOrders = function (
    this: Collective,
    {
      where = undefined,
      order = [
        ['createdAt', 'DESC'],
        ['id', 'DESC'],
      ],
      include = [],
    }: {
      where?: Omit<NonNullable<Parameters<typeof Order.findAll>[0]>['where'], 'CollectiveId'>;
      order?: NonNullable<Parameters<typeof Order.findAll>[0]>['order'];
      include?: NonNullable<Parameters<typeof Order.findAll>[0]>['include'];
    } = {},
  ) {
    return Order.findAll({
      where: { ...where, CollectiveId: this.id },
      order,
      include,
    });
  };

  getOutgoingOrders = function (
    this: Collective,
    {
      where = undefined,
      include = undefined,
      order = [
        ['createdAt', 'DESC'],
        ['id', 'DESC'],
      ],
    }: {
      where?: Omit<NonNullable<Parameters<typeof Order.findAll>[0]>['where'], 'FromCollectiveId'>;
      include?: NonNullable<Parameters<typeof Order.findAll>[0]>['include'];
      order?: NonNullable<Parameters<typeof Order.findAll>[0]>['order'];
    } = {},
  ) {
    return Order.findAll({
      where: { ...where, FromCollectiveId: this.id },
      order,
      include,
    });
  };

  getRoleForMemberCollective = function (this: Collective, MemberCollectiveId: number) {
    if (!MemberCollectiveId) {
      return null;
    }
    return Member.findOne({
      where: { MemberCollectiveId, CollectiveId: this.id },
    }).then(member => member!.role);
  };

  /**
   * Get the Tier object of a user
   * @param {*} user
   */
  getBackerTier = function (this: Collective, backerCollective: Collective & { role?: string }) {
    if (backerCollective.role && backerCollective.role !== 'BACKER') {
      return backerCollective;
    }
    return Order.findOne({
      where: {
        FromCollectiveId: backerCollective.id,
        CollectiveId: this.id,
      },
      include: [{ model: Tier }],
    }).then(order => order && order.Tier);
  };

  /**
   * Add User to the Collective
   * @post Member( { CreatedByUserId: user.id, MemberCollectiveId: user.CollectiveId, CollectiveId: this.id })
   * @param {*} user { id, CollectiveId }
   * @param {*} role
   * @param {*} defaultAttributes
   */
  addUserWithRole = async function (
    this: Collective,
    user: Pick<User, 'id' | 'CollectiveId'>,
    role: roles | `${roles}`,
    defaultAttributes: {
      TierId?: number;
      CreatedByUserId?: number;
      MemberCollectiveId?: number;
      description?: string;
      since?: Date;
    } = {},
    context: {
      skipActivity?: boolean;
      /** Do not send the "new member" email. The caller is responsible for calling `sendNewMemberEmail` */
      skipNewMemberEmail?: boolean;
      order?: Order;
    } = {},
    transaction: SequelizeTransaction | undefined = undefined,
  ) {
    if (role === roles.HOST) {
      return logger.info('Please use Collective.addHost(hostCollective, remoteUser);');
    }

    const sequelizeParams = transaction ? { transaction } : undefined;

    const memberAttributes = {
      role: role as roles,
      CreatedByUserId: user.id,
      MemberCollectiveId: user.CollectiveId,
      CollectiveId: this.id,
      ...defaultAttributes,
    };

    const existingMember = await Member.findOne({
      where: {
        role,
        MemberCollectiveId: user.CollectiveId,
        CollectiveId: this.id,
        TierId: defaultAttributes?.TierId || null,
      },
    });

    if (existingMember) {
      return existingMember;
    }

    debug('addUserWithRole', user.id, role, 'member', memberAttributes);

    const member = await Member.create(memberAttributes, sequelizeParams);

    switch (role) {
      case roles.BACKER:
      case roles.ATTENDEE:
        if (!context.skipActivity) {
          await this.createMemberCreatedActivity(member, user, context, sequelizeParams);
        }
        break;

      case roles.MEMBER:
      case roles.ACCOUNTANT:
      case roles.ADMIN: {
        if (!context?.skipNewMemberEmail) {
          await this.sendNewMemberEmail(user, role, member, sequelizeParams);
        }

        // Sanitization: Clean memberships of children collectives
        const children = await this.getChildren();
        if (children.length > 0) {
          await Member.destroy({
            where: {
              MemberCollectiveId: user.CollectiveId,
              CollectiveId: children.map(c => c.id),
              role,
            },
          });
        }

        break;
      }
    }

    return member;
  };

  createMemberCreatedActivity = async function (
    this: Collective,
    member: Member,
    user: Pick<User, 'id'>,
    context: { order?: Order },
    sequelizeParams?: { transaction?: SequelizeTransaction },
  ) {
    // We refetch to preserve historic behavior and make sure it's up to date
    let order: Order | null | undefined;
    if (context.order) {
      order = await Order.findOne({
        ...sequelizeParams,
        where: { id: context.order.id },
        include: [{ model: Tier }, { model: Subscription }],
      });
    }

    const urlPath = await this.getUrlPath();
    const memberCollective = (await Collective.findByPk(member.MemberCollectiveId, sequelizeParams))!;

    let memberCollectiveUser: User | null | undefined;
    if (memberCollective.type === CollectiveType.USER && !memberCollective.isIncognito) {
      memberCollectiveUser = await User.findOne({ where: { CollectiveId: memberCollective.id } });
    }

    const data = {
      collective: { ...this.minimal, urlPath },
      member: {
        ...member.info,
        memberCollective: memberCollective.activity,
        memberCollectiveUser: memberCollectiveUser ? memberCollectiveUser.info : undefined,
      },
      order: order && {
        ...order.info,
        tier: order.Tier && order.Tier.minimal,
        subscription: {
          interval: order.Subscription && order.Subscription.interval,
        },
      },
    };

    return Activity.create(
      {
        type: activities.COLLECTIVE_MEMBER_CREATED,
        FromCollectiveId: memberCollective.id,
        HostCollectiveId: this.approvedAt ? this.HostCollectiveId : null,
        UserId: user.id,
        CollectiveId: this.id,
        data,
      },
      sequelizeParams,
    );
  };

  sendNewMemberEmail = async function (
    this: Collective,
    user: Pick<User, 'id'>,
    role: roles | `${roles}`,
    member: Member,
    sequelizeParams: { transaction?: SequelizeTransaction } | undefined = undefined,
  ) {
    if ([CollectiveType.FUND, CollectiveType.PROJECT, CollectiveType.EVENT].includes(this.type)) {
      return;
    }

    const remoteUser = (await User.findByPk(member.CreatedByUserId, {
      ...sequelizeParams,
      include: [{ model: Collective, as: 'collective' }],
    }))!;

    const memberUser = (await User.findByPk(user.id, {
      ...sequelizeParams,
      include: [{ model: Collective, as: 'collective' }],
    }))!;

    // We don't notify if the new member is the logged in user
    if (get(remoteUser, 'collective.id') === get(memberUser, 'collective.id')) {
      return;
    }

    // We only send the notification for new member for role MEMBER and ADMIN
    const lowercaseType = this.type.toLowerCase();
    const template = lowercaseType === 'organization' ? 'organization.newmember' : 'collective.newmember';

    try {
      return await emailLib.send(
        template,
        memberUser.email,
        {
          remoteUser: {
            email: remoteUser.email,
            collective: pick(remoteUser.collective, ['slug', 'name', 'image']),
          },
          role: MemberRoleLabels[role] || role.toLowerCase(),
          isAdmin: role === roles.ADMIN,
          collective: {
            slug: this.slug,
            name: this.name,
            type: lowercaseType,
          },
          recipient: {
            collective: memberUser.collective!.activity,
          },
        },
        { bcc: remoteUser.email },
      );
    } catch (e) {
      reportErrorToSentry(e as Error, { user: remoteUser });
      throw new Error(`The member was invited, but we couldn't send the email`);
    }
  };

  /**
   * Used when creating a transactin to add a user to the collective as a backer if needed.
   * A new membership is registered for each `defaultAttributes.TierId`.
   */
  findOrAddUserWithRole = function (
    this: Collective,
    user: Pick<User, 'id' | 'CollectiveId'>,
    role: roles | `${roles}`,
    defaultAttributes?: Parameters<Collective['addUserWithRole']>[2],
    context?: Parameters<Collective['addUserWithRole']>[3],
    transaction?: SequelizeTransaction,
  ) {
    return Member.findOne({
      where: {
        role,
        MemberCollectiveId: user.CollectiveId,
        CollectiveId: this.id,
        TierId: get(defaultAttributes, 'TierId', null),
      },
    }).then(Member => {
      if (!Member) {
        return this.addUserWithRole(user, role, defaultAttributes, context, transaction);
      } else {
        return Member;
      }
    });
  };

  /**
   * Get Hosted Collectives
   *
   * It's expected that child Collectives like EVENTS are returned
   */
  getHostedCollectives = async function (
    this: Collective,
    queryParams: Parameters<typeof Collective.findAll>[0] & {
      where?: Omit<NonNullable<Parameters<typeof Collective.findAll>[0]>['where'], 'HostCollectiveId' | 'isActive'>;
    } = {},
  ) {
    const conditions = { isActive: true, HostCollectiveId: this.id, approvedAt: { [Op.not]: null } };
    return Collective.findAll({
      ...queryParams,
      where: queryParams.where ? { [Op.and]: [queryParams.where, conditions] } : conditions,
    });
  };

  getHostedCollectiveAdmins = async function (this: Collective) {
    const adminMembersIds = await Member.findAll({
      where: { MemberCollectiveId: this.id, role: roles.HOST },
    }).then(async collectives => {
      const hostedCollectiveIds = collectives.map(c => c.CollectiveId);
      return Member.findAll({
        where: {
          CollectiveId: { [Op.in]: hostedCollectiveIds },
          role: roles.ADMIN,
        },
      }).then(admins => admins.map(a => a.MemberCollectiveId));
    });

    return User.findAll({ where: { CollectiveId: { [Op.in]: adminMembersIds } } });
  };

  setLocation = async function (this: Collective, locationInput: LocationType, transaction?: SequelizeTransaction) {
    const sequelizeParams = transaction ? { transaction } : undefined;

    const location = await this.getLocation(sequelizeParams);

    /* Avoid unnecessary updates
     * If there is a locationInput, skip updating if it's the same as the current location
     * But if locationInput is null, we still want to delete the current location
     */
    if (locationInput && !mustUpdateLocation(location, locationInput)) {
      return;
    }

    const promises = [];

    // Soft-delete current location
    if (location) {
      promises.push(location.destroy(sequelizeParams));
    }

    // Update Collective.countryISO
    promises.push(this.update({ countryISO: locationInput?.country ?? null }, sequelizeParams));

    // If locationInput has data, create a new location
    const locationInputHasData = locationInput && Object.keys(omitBy(locationInput, isNil)).length > 0;

    if (locationInputHasData) {
      const { name, country, lat, long } = locationInput;
      let { structured } = locationInput;
      let { address } = locationInput;

      if (structured?.zone && country) {
        structured = { ...structured, zone: normalizeZoneCode(country, structured.zone) };
      }

      // If structured is empty, set it to null
      structured = omitBy(structured, isEmpty);
      if (Object.keys(structured).length === 0) {
        structured = null;
      }

      // Set formatted address
      if (!address) {
        address = await formatAddress({ structured, country });
      }

      promises.push(
        Location.create(
          {
            CollectiveId: this.id,
            name: name || null,
            country: country || null,
            geoLocationLatLong: lat || long ? { type: 'Point', coordinates: [lat, long] } : null,
            address: address || null,
            structured,
          },
          sequelizeParams,
        ),
      );
    }

    await Promise.all(promises);
  };

  /**
   * Similar to `updateHostFeeAsUser`, but doesn't check for permissions.
   * Passing `undefined` is a no-op. Any other value must be a number between 0 and 100: hosted collectives
   * are updated in bulk without hooks, so an invalid value here would be cascaded to all of them.
   */
  updateHostFeeAsSystem = async function (
    this: Collective,
    hostFeePercent: number,
    {
      transaction = undefined,
      dropCustomHostedCollectivesFees = false,
    }: { transaction?: SequelizeTransaction; dropCustomHostedCollectivesFees?: boolean } = {},
  ): Promise<Collective> {
    if (typeof hostFeePercent === 'undefined') {
      return this;
    } else if (
      typeof hostFeePercent !== 'number' ||
      !Number.isFinite(hostFeePercent) ||
      hostFeePercent < 0 ||
      hostFeePercent > 100
    ) {
      throw new Error(`Invalid host fee percent: ${hostFeePercent}. It must be a number between 0 and 100.`);
    } else if (hostFeePercent === this.hostFeePercent) {
      return this;
    } else if (
      [CollectiveType.COLLECTIVE, CollectiveType.EVENT, CollectiveType.FUND, CollectiveType.PROJECT].includes(this.type)
    ) {
      return this.update({ hostFeePercent }, { transaction });
    } else if (await this.isHost({ transaction })) {
      await Collective.update(
        { hostFeePercent },
        {
          transaction,
          hooks: false,
          where: {
            HostCollectiveId: this.id,
            approvedAt: { [Op.not]: null },
            ...(dropCustomHostedCollectivesFees ? {} : { data: { useCustomHostFee: { [Op.not]: true } } }),
          },
        },
      );

      // Update host
      return this.update({ hostFeePercent }, { transaction });
    }

    return this;
  };

  updateHostFeeAsUser = async function (
    this: Collective,
    hostFeePercent: number | undefined,
    remoteUser: User | null | undefined,
  ) {
    if (typeof hostFeePercent === 'undefined' || !remoteUser || hostFeePercent === this.hostFeePercent) {
      return;
    }
    if (
      [CollectiveType.COLLECTIVE, CollectiveType.EVENT, CollectiveType.FUND, CollectiveType.PROJECT].includes(this.type)
    ) {
      // only an admin of the host of the collective can edit `hostFeePercent` of a COLLECTIVE
      if (!remoteUser.isAdmin(this.HostCollectiveId)) {
        throw new Error('Only an admin of the host collective can edit the host fee for this collective');
      }
      return this.updateHostFeeAsSystem(hostFeePercent);
    } else {
      const isHost = await this.isHost();
      if (isHost) {
        if (!remoteUser.isAdmin(this.id)) {
          throw new Error('You must be an admin of this host to change the host fee');
        }

        return this.updateHostFeeAsSystem(hostFeePercent);
      }
    }
    return this;
  };

  updatePlatformFee = async function (
    this: Collective,
    platformFeePercent: number | undefined,
    remoteUser: User | null | undefined,
  ) {
    if (typeof platformFeePercent === 'undefined' || !remoteUser || platformFeePercent === this.platformFeePercent) {
      return;
    }
    if (
      [CollectiveType.COLLECTIVE, CollectiveType.EVENT, CollectiveType.FUND, CollectiveType.PROJECT].includes(this.type)
    ) {
      // only an admin of the host of the collective can edit `platformFeePercent` of a COLLECTIVE
      if (!remoteUser.isAdmin(this.HostCollectiveId)) {
        throw new Error('Only an admin of the host collective can edit the host fee for this collective');
      }
      return this.update({ platformFeePercent });
    } else {
      const isHost = await this.isHost();
      if (isHost) {
        if (!remoteUser.isAdmin(this.id)) {
          throw new Error('You must be an admin of this host to change the platform fee');
        }

        await Collective.update(
          { platformFeePercent },
          {
            hooks: false,
            where: {
              HostCollectiveId: this.id,
              approvedAt: { [Op.not]: null },
              data: {
                useCustomPlatformFee: { [Op.not]: true },
              },
            },
          },
        );

        // Update host
        return this.update({ platformFeePercent });
      }
    }
    return this;
  };

  /**
   * Update the currency of a "Collective" row (account)
   *
   * This is a safe version that can only be used by Users and Organizations that are not hosts
   */
  updateCurrency = async function (
    this: Collective,
    currency: SupportedCurrency | undefined,
    remoteUser: User | null | undefined,
  ) {
    if (typeof currency === 'undefined' || !remoteUser || !remoteUser.isAdmin(this.id)) {
      return this;
    }

    if ([CollectiveType.COLLECTIVE, CollectiveType.FUND].includes(this.type) && this.isActive) {
      throw new Error(
        `Active Collectives or Funds can't edit their currency. Contact support@opencollective.com if it's an issue.`,
      );
    }

    const isHost = await this.isHost();
    if (isHost) {
      throw new Error(`Fiscal Hosts can't edit their currency. Contact support@opencollective.com if it's an issue.`);
    }

    return this.setCurrency(currency);
  };

  /**
   * Set the currency of a "Collective" row (account)
   *
   * This is meant to be used internally, no access control.
   */
  setCurrency = async function (
    this: Collective,
    currency: SupportedCurrency,
    { transaction }: { transaction?: SequelizeTransaction } = {},
  ) {
    if (currency === this.currency) {
      return this;
    }

    const updateInTransaction = async (transaction: SequelizeTransaction) => {
      const isHost = await this.isHost({ transaction });
      if (isHost) {
        // We only expect currency change at the beginning of the history of the Host
        // We're however good with it if currency is already recorded as hostCurrency in the ledger
        const transactionCount = await Transaction.count({
          where: { HostCollectiveId: this.id, hostCurrency: { [Op.not]: currency } },
          transaction,
        });
        if (transactionCount > 0) {
          throw new Error(
            'You cannot change the currency of an Host with transactions. Please contact support@opencollective.com.',
          );
        }
        let collectives = <Array<Collective>>await this.getHostedCollectives({ transaction });
        collectives = collectives.filter(collective => collective.id !== this.id);
        // We use setCurrency so that it will cascade to Tiers
        if (collectives.length > 0) {
          await pMap(
            collectives,
            async collective => {
              const collectiveTransactionCount = await Transaction.count({
                where: { CollectiveId: collective.id },
                transaction,
              });
              // We only proceed with Collectives without Transactions
              if (collectiveTransactionCount === 0) {
                return collective.setCurrency(currency, { transaction });
              }
            },
            { concurrency: 3 },
          );
        }
      }

      // What about transactions?
      // No, the currency should not matter, and for the Hosts it's forbidden to change currency

      // Update tiers, skip or delete when they are already used?
      const tiers = <Array<Tier>>await this.getTiers({ transaction });
      if (tiers.length > 0) {
        await pMap(
          tiers,
          async tier => {
            // We only proceed with Tiers without Orders
            const orderCount = await Order.count({ where: { TierId: tier.id }, transaction });
            if (orderCount === 0) {
              return tier.setCurrency(currency, { transaction });
            }
          },
          { concurrency: 3 },
        );
      }

      // Cascade currency to events and projects
      const events = <Array<Collective>>await this.getEvents({ transaction });
      if (events.length > 0) {
        await pMap(events, event => event.setCurrency(currency, { transaction }), { concurrency: 3 });
      }
      const projects = <Array<Collective>>await this.getProjects({ transaction });
      if (projects.length > 0) {
        await pMap(projects, project => project.setCurrency(currency, { transaction }), { concurrency: 3 });
      }

      // Update internal payment methods (budget & added funds) as they're expected to be in the account currency.
      // Payment methods that were already used are left untouched to preserve the history.
      const paymentMethods = await PaymentMethod.findAll({
        where: {
          CollectiveId: this.id,
          service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
          type: [PAYMENT_METHOD_TYPE.COLLECTIVE, PAYMENT_METHOD_TYPE.HOST],
          currency: { [Op.ne]: currency },
        },
        transaction,
      });
      for (const paymentMethod of paymentMethods) {
        const pmTransactionCount = await Transaction.count({
          where: { PaymentMethodId: paymentMethod.id },
          transaction,
        });
        if (pmTransactionCount === 0) {
          await paymentMethod.update({ currency }, { transaction });
        }
      }

      return this.update({ currency }, { transaction });
    };

    if (transaction) {
      await updateInTransaction(transaction);
    } else {
      await sequelize.transaction(updateInTransaction);
    }

    return this;
  };

  /**
   * Add the host in the Members table and updates HostCollectiveId
   * @param {*} hostCollective instanceof Collective
   * @param {*} creatorUser { id } (optional, falls back to hostCollective.CreatedByUserId)
   * @param {object} [options] (optional, to peform specific actions)
   */
  addHost = async function (
    this: Collective,
    hostCollective: Collective,
    creatorUser: User,
    options:
      | {
          message?: string;
          applicationData?: object;
          shouldAutomaticallyApprove?: boolean;
          skipCollectiveApplyActivity?: boolean;
          platformFeePercent?: number;
        }
      | undefined = undefined,
  ) {
    if (this.HostCollectiveId) {
      throw new Error(`This collective already has a host (HostCollectiveId: ${this.HostCollectiveId})`);
    } else if (this.hasMoneyManagement) {
      throw new Error(`This collective already is a host`);
    }

    // Like when leaving a host, an account (or one of its children) cannot join one with a balance
    const accounts: Collective[] = [this];
    for (let i = 0; i < accounts.length; i++) {
      accounts.push(...(await accounts[i].getChildren())); // Children at every depth, like the cascade below
    }
    for (const account of accounts) {
      // Collectives and funds take the currency of the host below, events and projects keep theirs
      const currency = [CollectiveType.COLLECTIVE, CollectiveType.FUND].includes(account.type)
        ? hostCollective.currency
        : account.currency;
      const balance = await account.getBalance({ currency });
      if (balance > 0) {
        throw new Error(
          `Unable to add host: ${account.name} still has a balance of ${formatCurrency(balance, currency)}`,
        );
      }
    }

    if (options?.message && options?.message.length > 3000) {
      throw new Error('The message is too long');
    }

    if (hostCollective.data?.isBlockedForUnpaidPlatformBilling) {
      throw new Error('This host is not open to applications');
    }

    const member = {
      role: roles.HOST,
      CreatedByUserId: creatorUser ? creatorUser.id : hostCollective.CreatedByUserId,
      MemberCollectiveId: hostCollective.id,
      CollectiveId: this.id,
    };

    let shouldAutomaticallyApprove = options?.shouldAutomaticallyApprove;

    // If not forced, let's check for cases where we can still safely automatically approve collective
    if (!shouldAutomaticallyApprove) {
      if (creatorUser.isAdmin(hostCollective.id)) {
        // If user is admin of the host, we can automatically approve
        shouldAutomaticallyApprove = true;
      } else if (this.ParentCollectiveId && creatorUser.isAdmin(this.ParentCollectiveId)) {
        // If there's a parent collective already approved by the host and user is admin of it, we can also approve
        const parentCollective = await Collective.findByPk(this.ParentCollectiveId);
        if (parentCollective && parentCollective.HostCollectiveId === hostCollective.id && parentCollective.isActive) {
          shouldAutomaticallyApprove = true;
        }
      }
    }

    // If we can't automatically approve the collective and it is not open to new applications, reject it
    if (
      !shouldAutomaticallyApprove &&
      !hostCollective.canApply() &&
      // Exception to the canApply rule: hosting is enabled, and remote user is an admin of the host
      !(hostCollective.hasHosting && creatorUser.isAdmin(hostCollective.id))
    ) {
      throw new Error('This host is not open to applications');
    }

    const updatedValues = {
      HostCollectiveId: hostCollective.id,
      hostFeePercent: hostCollective.hostFeePercent,
      platformFeePercent: hostCollective.platformFeePercent,
      currency: undefined as SupportedCurrency | undefined,
      isPrivate: this.isPrivate,
      ...(shouldAutomaticallyApprove ? { isActive: true, approvedAt: new Date() } : null),
    };

    if (this.ParentCollectiveId && !isNull(this.deactivatedAt)) {
      updatedValues.isActive = false;
    }

    // events should take the currency of their parent collective, not necessarily the one from their host.
    if ([CollectiveType.COLLECTIVE, CollectiveType.FUND].includes(this.type)) {
      updatedValues.currency = hostCollective.currency;
    }

    const promises: Array<Promise<unknown>> = [Member.create(member), this.update(updatedValues)];

    // If collective does not have enough admins, block it from receiving contributions when automatically approving
    if (shouldAutomaticallyApprove) {
      const adminCount = await Member.count({
        where: {
          CollectiveId: this.ParentCollectiveId || this.id,
          role: roles.ADMIN,
        },
      });
      const policy = await getPolicy(hostCollective, POLICIES.COLLECTIVE_MINIMUM_ADMINS);
      if (policy?.freeze && policy.numberOfAdmins !== undefined && policy.numberOfAdmins > adminCount) {
        promises.push(this.disableFeature(FEATURE.RECEIVE_FINANCIAL_CONTRIBUTIONS));
      }
    }

    // Invalidate current collective payment method if there's one
    await PaymentMethod.destroy({
      where: {
        CollectiveId: this.id,
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.COLLECTIVE,
      },
    });

    // Create the new payment method with host's currency
    if (
      [CollectiveType.COLLECTIVE, CollectiveType.FUND, CollectiveType.EVENT, CollectiveType.PROJECT].includes(this.type)
    ) {
      promises.push(
        PaymentMethod.create({
          CollectiveId: this.id,
          service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
          type: PAYMENT_METHOD_TYPE.COLLECTIVE,
          name: `${capitalize(this.name)} (${capitalize(this.type.toLowerCase())})`,
          primary: true,
          currency: hostCollective.currency,
        }),
      );
    }

    if ([CollectiveType.COLLECTIVE, CollectiveType.FUND].includes(this.type)) {
      const tiers = await this.getTiers();
      if (!tiers || tiers.length === 0) {
        promises.push(Tier.createMany(defaultTiers(hostCollective.currency), { CollectiveId: this.id }));
      } else {
        // if the collective already had some tiers, we delete the ones that don't have the same currency
        // and we recreate new ones
        tiers.map(t => {
          if (t.currency !== hostCollective.currency) {
            const newTierData = omit(t.dataValues, ['id', 'publicId']);
            newTierData.currency = hostCollective.currency;
            promises.push(Tier.create(newTierData));
            promises.push(t.destroy());
          }
        });
      }
      // Same as !shouldAutomaticallyApprove
      if (!updatedValues.isActive) {
        if (!creatorUser.collective && creatorUser.getCollective) {
          creatorUser.collective = await creatorUser.getCollective();
        }
        const data = {
          host: pick(hostCollective, ['id', 'name', 'slug', 'hostFeePercent']),
          collective: pick(this, [
            'id',
            'slug',
            'name',
            'currency',
            'hostFeePercent',
            'description',
            'twitterHandle',
            'githubHandle',
            'website',
            'tags',
            'settings',
          ]),
          user: {
            email: creatorUser.email,
            collective: pick(creatorUser.collective, [
              'id',
              'slug',
              'name',
              'website',
              'twitterHandle',
              'githubHandle',
              'repositoryUrl',
            ]),
          },
          application: {
            message: options?.message,
            customData: options?.applicationData,
          },
        };

        if (!options?.skipCollectiveApplyActivity) {
          promises.push(
            Activity.create({
              UserId: creatorUser.id,
              CollectiveId: this.id,
              HostCollectiveId: hostCollective.id,
              type: activities.COLLECTIVE_APPLY,
              data,
            }),
          );
        }
      }

      // Record application
      promises.push(
        HostApplication.recordApplication(
          hostCollective,
          this,
          creatorUser,
          shouldAutomaticallyApprove ? HostApplicationStatus.APPROVED : HostApplicationStatus.PENDING,
          {
            message: options?.message,
            customData: options?.applicationData,
            automaticallyApproved: shouldAutomaticallyApprove,
          },
        ),
      );
    }

    await Promise.all(promises);

    // Cascade host update to events and projects
    // Passing platformFeePercent through options so we don't request the parent collective on every children update
    const events = await this.getEvents();
    if (events?.length > 0) {
      await Promise.all(
        events.map(e =>
          e.addHost(hostCollective, creatorUser, { platformFeePercent: updatedValues.platformFeePercent }),
        ),
      );
    }
    const projects = await this.getProjects();
    if (projects?.length > 0) {
      await Promise.all(
        projects.map(e =>
          e.addHost(hostCollective, creatorUser, { platformFeePercent: updatedValues.platformFeePercent }),
        ),
      );
    }

    return this;
  };

  /**
   * Change or remove host of the collective (only if balance === 0)
   * Note: when changing host, we also set the collective.isActive to false
   *       unless the remoteUser is an admin of the host
   * @param {*} newHostCollective: { id }
   * @param {*} remoteUser { id }
   */
  changeHost = async (
    newHostCollectiveId: number | null,
    remoteUser: User | null = null,
    {
      pauseContributions = true,
      isChildren = false,
      messageForContributors = '',
      messageSource = 'PLATFORM',
      applicationData = undefined,
      message = undefined,
      shouldAutomaticallyApprove = false,
    }: {
      pauseContributions?: boolean;
      isChildren?: boolean;
      messageForContributors?: string;
      messageSource?: 'PLATFORM' | 'HOST' | 'COLLECTIVE';
      applicationData?: object;
      message?: string;
      shouldAutomaticallyApprove?: boolean;
    } = {},
  ) => {
    // Skip if the host is the same
    if (this.HostCollectiveId === newHostCollectiveId) {
      return this;
    }

    // Pre-conditions checks
    const balance = await this.getBalance();
    if (balance > 0) {
      if (isChildren) {
        throw new Error(
          `Unable to change host: your ${this.type.toLowerCase()} "${
            this.name
          }" still has a balance of ${formatCurrency(balance, this.currency)}`,
        );
      } else {
        throw new Error(`Unable to change host: you still have a balance of ${formatCurrency(balance, this.currency)}`);
      }
    }

    const blockingExpensesCount = await Expense.count({
      where: { CollectiveId: this.id, status: expenseStatus.PROCESSING },
    });

    if (blockingExpensesCount > 0) {
      throw new Error(`Unable to change host: there are still ${blockingExpensesCount} expenses in a processing state`);
    }

    // Proceed with host removal
    await Member.destroy({
      where: {
        CollectiveId: this.id,
        MemberCollectiveId: this.HostCollectiveId,
        role: roles.HOST,
      },
    });

    // Self Hosted Collective
    if (this.id === this.HostCollectiveId) {
      await ConnectedAccount.destroy({
        where: {
          service: [Service.STRIPE, Service.TRANSFERWISE],
          CollectiveId: this.id,
        },
      });
    }

    // Deactivate/remove everything related to previous host
    if (this.HostCollectiveId && this.approvedAt) {
      // Pause or cancel all orders that cannot be transferred
      const newOrderStatus = pauseContributions ? OrderStatuses.PAUSED : OrderStatuses.CANCELLED;
      await Order.stopActiveSubscriptions(this.id, newOrderStatus, {
        messageForContributors,
        messageSource,
        includeChildren: false, // children are handled recursively
      });

      // Contributions already paused (e.g. by a freeze) must not be resumed by this host later, nor by a pending
      // reactivation once the collective is approved elsewhere: only their contributors can resume them now.
      await sequelize.query(
        `UPDATE "Orders"
        SET "data" = "data" - 'pausedByFreezeOfHostId' - 'needsAsyncReactivation'
        WHERE "CollectiveId" = :collectiveId
        AND "status" = 'PAUSED'
        AND "deletedAt" IS NULL
        AND ("data" ? 'pausedByFreezeOfHostId' OR "data" ? 'needsAsyncReactivation')`,
        { type: QueryTypes.UPDATE, replacements: { collectiveId: this.id } },
      );

      // Delete all virtual cards
      const virtualCards = await VirtualCard.findAll({ where: { CollectiveId: this.id } });
      await Promise.all(
        virtualCards.map(async virtualCard => {
          try {
            await virtualCard.delete();
          } catch (e) {
            if (!virtualCard.isActive()) {
              // If the virtual card is already inactive, we can ignore the error
              reportErrorToSentry(e as Error, { extra: { virtualCard: virtualCard.info }, user: remoteUser });
              return;
            } else {
              throw e;
            }
          }
        }),
      );
    }

    // Prepare events and projects to receive a new host
    const children = await this.getChildren();
    if (children.length > 0) {
      await Promise.all(children.map(e => e.changeHost(null, remoteUser, { isChildren: true })));
    }

    // Unlink accounting categories from unpaid expenses, as these categories are host-specific
    await Expense.update(
      { AccountingCategoryId: null },
      {
        where: {
          CollectiveId: [this.id, ...children.map(c => c.id)],
          status: { [Op.not]: 'PAID' },
          AccountingCategoryId: { [Op.not]: null },
        },
      },
    );

    // Clear stale host references from unpaid expenses so payment authorization uses the current host
    await Expense.update(
      { HostCollectiveId: null },
      {
        where: {
          CollectiveId: [this.id, ...children.map(c => c.id)],
          status: { [Op.not]: 'PAID' },
          HostCollectiveId: { [Op.not]: null },
        },
      },
    );

    // If frozen, unfreeze. Contributions paused by the freeze stay paused: only their contributors can resume them
    // under the new host.
    if (this.isFrozen()) {
      const message = 'Leaving current Fiscal Host';
      await this.unfreeze(message, message, remoteUser, { resumeContributions: false });
    }

    // When leaving a host that has not approved the collective yet, close the pending application
    if (newHostCollectiveId === null && this.HostCollectiveId && !this.approvedAt) {
      await HostApplication.update(
        { status: HostApplicationStatus.EXPIRED },
        {
          where: {
            CollectiveId: this.id,
            HostCollectiveId: this.HostCollectiveId,
            status: HostApplicationStatus.PENDING,
          },
        },
      );
    }

    // Reset current host
    await this.update({
      HostCollectiveId: null,
      isActive: false,
      approvedAt: null,
      hostFeePercent: null,
      platformFeePercent: null,
      hasMoneyManagement: false,
      hasHosting: false,
      plan: null,
      data: omit(
        this.data,
        POLICIES_EDITABLE_BY_HOST_ONLY.map(policy => `policies.${policy}`),
      ),
    });

    // Add new host
    if (newHostCollectiveId) {
      const newHostCollective = await Collective.findByPk(newHostCollectiveId);
      if (!newHostCollective) {
        throw new Error('Host not found');
      } else if (!newHostCollective.hasMoneyManagement) {
        // TODO(hasHosting): simply throw error if account doesn't have hosting activated
        // throw new Error(`{${newHostCollective.name}} is not activated as Host`);
        if (remoteUser!.isAdminOfCollective(newHostCollective)) {
          await newHostCollective.activateMoneyManagement({ remoteUser });
        } else {
          throw new Error(`You need to be an admin of ${newHostCollective.name} to turn it into a host`);
        }
      }

      await this.addHost(newHostCollective, remoteUser!, {
        message,
        applicationData,
        shouldAutomaticallyApprove,
      });
    }

    return this;
  };

  // edit the list of members and admins of this collective (create/update/remove)
  // creates a User and a UserCollective if needed
  editMembers = async function (
    this: Collective,
    members: EditMemberInput[] | null | undefined,
    defaultAttributes: { remoteUserCollectiveId?: number; CreatedByUserId?: number } = {},
  ) {
    if (!members || members.length === 0) {
      return null;
    }

    if (members.filter(m => m.role === roles.ADMIN).length === 0) {
      throw new Error('There must be at least one admin for the account');
    }

    const allowedRoles: readonly roles[] = this.isPrivate
      ? PRIVATE_ACCOUNTS_SUPPORTED_ROLES
      : [roles.ADMIN, roles.MEMBER, roles.ACCOUNTANT];

    // Ensure only ADMIN and MEMBER roles are used here
    members.forEach(member => {
      if (!allowedRoles.includes(member.role)) {
        throw new Error(`Cant edit or create membership with role ${member.role}`);
      }
    });

    // Load existing data
    const [oldMembers, oldInvitations] = <[Array<Member>, Array<MemberInvitation>]>await Promise.all([
      this.getMembers({ where: { role: { [Op.in]: allowedRoles } } }),
      MemberInvitation.findAll({
        where: { CollectiveId: this.id, role: { [Op.in]: allowedRoles } },
      }),
    ]);

    // remove the members that are not present anymore
    const { remoteUserCollectiveId } = defaultAttributes;

    // At least one admin must remain once the edit is applied. Pending invitations don't count,
    // only existing members and the remote user adding themselves (which creates a membership directly).
    const nbAdminsBefore = oldMembers.filter(m => m.role === roles.ADMIN).length;
    const nbAdmins = members.filter(
      m => m.role === roles.ADMIN && (m.id || (remoteUserCollectiveId && m.member?.id === remoteUserCollectiveId)),
    ).length;
    if (nbAdminsBefore && !nbAdmins) {
      throw new Error('There must be at least one admin for the account');
    }

    const diff: Member[] = differenceBy(oldMembers, members, (m: { id?: number }) => m.id);

    // Remove the invitations that are not present anymore
    const invitationsDiff = oldInvitations.filter(invitation => {
      return !members.some(
        m => !m.id && m.member && m.member.id === invitation.MemberCollectiveId && m.role === invitation.role,
      );
    });

    // Run all the writes in one transaction, so that an error (e.g. a failed invitation) does not leave
    // members or invitations removed. "New member" emails are only sent once the transaction is committed.
    const newMemberEmails: Array<{ user: User; role: string; member: Member }> = [];
    await sequelize.transaction(async transaction => {
      if (diff.length > 0) {
        debug('editMembers', 'delete', diff);
        const diffMemberIds = diff.map(m => m.id);
        await Member.update({ deletedAt: new Date() }, { where: { id: { [Op.in]: diffMemberIds } }, transaction });
      }

      if (invitationsDiff.length > 0) {
        await MemberInvitation.update(
          { deletedAt: new Date() },
          {
            where: {
              id: { [Op.in]: invitationsDiff.map(i => i.id) },
              CollectiveId: this.id,
            },
            transaction,
          },
        );
      }

      // Add new members
      for (const member of members) {
        const memberAttributes = {
          ...defaultAttributes,
          description: member.description,
          since: member.since,
          role: member.role,
        };

        if (member.id) {
          // Edit an existing membership (edit the role/description)
          const editableAttributes = pick(member, ['role', 'description', 'since']);
          debug('editMembers', 'update member', member.id, editableAttributes);
          await Member.update(editableAttributes, {
            where: {
              id: member.id,
              CollectiveId: this.id,
              role: { [Op.in]: allowedRoles },
            },
            transaction,
          });
        } else if (remoteUserCollectiveId && member.member?.id === remoteUserCollectiveId) {
          // When users try to add themselves (ie. when creating a collective) we don't need to send an invitation
          await Member.create(
            { ...memberAttributes, MemberCollectiveId: member.member.id, CollectiveId: this.id },
            { transaction },
          );
        } else if (member.member?.id) {
          // Create new membership invitation
          await MemberInvitation.invite(
            this,
            { ...memberAttributes, MemberCollectiveId: member.member.id },
            { transaction },
          );
        } else if (member.member?.email) {
          // Add user by email
          const user = await User.findOne({
            include: {
              model: Collective,
              as: 'collective',
              where: { type: CollectiveType.USER, isIncognito: false },
            },
            where: { email: member.member.email },
            transaction,
          });

          if (user) {
            // If user exists for this email, send an invitation
            await MemberInvitation.invite(
              this,
              { ...memberAttributes, MemberCollectiveId: user.collective!.id },
              { transaction },
            );
          } else {
            // Otherwise create and add the user directly
            const userFields = ['email', 'name', 'company', 'website'];
            const user = await User.createUserWithCollective(pick(member.member, userFields), transaction);
            const newMember = await this.addUserWithRole(
              user,
              member.role,
              { ...memberAttributes, MemberCollectiveId: user.collective!.id },
              { skipNewMemberEmail: true },
              transaction,
            );
            newMemberEmails.push({ user, role: member.role, member: newMember as Member });
          }
        } else {
          throw new Error('Invited member collective has not been set');
        }
      }
    });

    /**
     * Because we don't update the model directly (we use Model.update(..., {where}))
     * when removing members, Member's `afterUpdate` hook is not triggered. Therefore it
     * is necessary to update the cache used in the collective page so that removed team
     * members don't persist in the Team section on the frontend.
     */
    invalidateContributorsCache(this.id);
    purgeCacheForCollective(this.slug);

    // Send all the emails, then report the first failure (if any). Memberships are already committed.
    let emailError;
    for (const { user, role, member } of newMemberEmails) {
      try {
        await this.sendNewMemberEmail(user, role as roles, member);
      } catch (e) {
        emailError = emailError || e;
      }
    }
    if (emailError) {
      throw emailError;
    }

    return this.getMembers({
      where: { role: { [Op.in]: allowedRoles } },
    });
  };

  // Where `this` collective is a type == ORGANIZATION collective.
  getExpensesForHost = function (
    this: Collective,
    status: string | string[] | null | undefined,
    startDate: Date | moment.Moment,
    endDate: Date | moment.Moment = new Date(),
    createdByUserId: number | undefined,
    excludedTypes: string[] | undefined,
  ) {
    const where: WhereOptions = {
      createdAt: { [Op.lt]: endDate },
    };
    if (status) {
      where.status = status;
    }
    if (startDate) {
      where.createdAt[Op.gte] = startDate;
    }
    if (createdByUserId) {
      where.UserId = createdByUserId;
    }
    if (excludedTypes) {
      where.type = { [Op.or]: [{ [Op.eq]: null }, { [Op.notIn]: excludedTypes }] };
    }

    return Expense.findAll({
      where,
      order: [['createdAt', 'DESC']],
      include: [
        {
          model: Collective,
          as: 'collective',
          where: { HostCollectiveId: this.id },
        },
      ],
    });
  };

  getExpenses = function (
    this: Collective,
    status: string | null | undefined,
    startDate: Date | moment.Moment | null | undefined,
    endDate: Date | moment.Moment = new Date(),
    createdByUserId: number | undefined,
    excludedTypes: string[] | undefined,
  ) {
    const where: WhereOptions = {
      createdAt: { [Op.lt]: endDate },
      CollectiveId: this.id,
    };
    if (status) {
      where.status = status;
    }
    if (startDate) {
      where.createdAt[Op.gte] = startDate;
    }
    if (createdByUserId) {
      where.UserId = createdByUserId;
    }
    if (excludedTypes) {
      where.type = { [Op.or]: [{ [Op.eq]: null }, { [Op.notIn]: excludedTypes }] };
    }

    return Expense.findAll({
      where,
      order: [['createdAt', 'DESC']],
    });
  };

  getUpdates = function (
    this: Collective,
    status: string | null | undefined,
    startDate: Date | moment.Moment | number = 0,
    endDate: Date | moment.Moment = new Date(),
  ) {
    const where: WhereOptions = {
      createdAt: { [Op.lt]: endDate },
      CollectiveId: this.id,
    };
    if (startDate) {
      where.createdAt[Op.gte] = startDate;
    }
    if (status === 'published') {
      where.publishedAt = { [Op.ne]: null };
    }

    return Update.findAll({
      where,
      order: [['createdAt', 'DESC']],
    });
  };

  // Returns the last payment method that has been confirmed attached to this collective
  getPaymentMethod = async function (this: Collective, where: WhereOptions, mustBeConfirmed = true) {
    // NB: built with Object.assign (rather than spread) so `whereOptions` keeps a plain
    // object-literal type that supports dotted mutations below
    const whereOptions: WhereOptions = { CollectiveId: this.id };
    Object.assign(whereOptions, where, { CollectiveId: this.id });
    const query: FindOptions = { where: whereOptions };
    if (mustBeConfirmed) {
      whereOptions.confirmedAt = { [Op.ne]: null };
      query.order = [['confirmedAt', 'DESC']];
    } else {
      query.order = [['createdAt', 'DESC']];
    }
    const paymentMethod = await PaymentMethod.findOne(query);
    if (!paymentMethod) {
      throw new Error('No payment method found');
    } else if (paymentMethod.expiryDate && paymentMethod.expiryDate < new Date()) {
      throw new Error('Payment method expired');
    }
    return paymentMethod;
  };

  getBalanceWithBlockedFundsAmount = function (this: Collective, options?: Parameters<typeof getBalanceAmount>[1]) {
    return getBalanceAmount(this, { ...options, withBlockedFunds: true });
  };

  getBalanceWithBlockedFunds = function (this: Collective, options: Record<string, unknown> = {}) {
    return getBalanceAmount(this, { ...options, withBlockedFunds: true }).then(result => result.value);
  };

  getBalanceAmount = function (this: Collective, options: Record<string, unknown> = {}) {
    return getBalanceAmount(this, options);
  };

  getBalance = function (this: Collective, options: Record<string, unknown> = {}) {
    return getBalanceAmount(this, options).then(result => result.value);
  };

  getYearlyBudgetAmount = function (this: Collective, options: Record<string, unknown> = {}) {
    return getYearlyBudgetAmount(this, options);
  };

  getYearlyBudget = function (this: Collective) {
    return getYearlyBudgetAmount(this).then(result => result.value);
  };

  getTotalAmountReceivedAmount = function (
    this: Collective,
    options?: Parameters<typeof getTotalAmountReceivedAmount>[1],
  ) {
    return getTotalAmountReceivedAmount(this, options);
  };

  getTotalAmountReceived = function (this: Collective, options?: Parameters<typeof getTotalAmountReceivedAmount>[1]) {
    return getTotalAmountReceivedAmount(this, options).then(result => result.value);
  };

  getTotalAmountSpentAmount = function (this: Collective, options?: Parameters<typeof getTotalAmountSpentAmount>[1]) {
    return getTotalAmountSpentAmount(this, options);
  };

  getTotalAmountSpent = function (this: Collective, options?: Parameters<typeof getTotalAmountSpentAmount>[1]) {
    return getTotalAmountSpentAmount(this, options).then(result => Math.abs(result.value));
  };

  getTotalPaidExpensesAmount = function (this: Collective, options?: Parameters<typeof getTotalAmountPaidExpenses>[1]) {
    return getTotalAmountPaidExpenses(this, options);
  };

  getTotalPaidExpenses = function (this: Collective, options?: Parameters<typeof getTotalAmountPaidExpenses>[1]) {
    return getTotalAmountPaidExpenses(this, options).then(result => result.value);
  };

  getTotalAmountReceivedTimeSeries = function (
    this: Collective,
    options?: Parameters<typeof getTotalAmountReceivedTimeSeries>[1],
  ) {
    return getTotalAmountReceivedTimeSeries(this, options);
  };

  getTotalAmountSpentTimeSeries = function (
    this: Collective,
    options?: Parameters<typeof getTotalAmountSpentTimeSeries>[1],
  ) {
    return getTotalAmountSpentTimeSeries(this, options);
  };

  getBalanceTimeSeries = function (this: Collective, options) {
    return getBalanceTimeSeries(this, options);
  };

  getContributionsAndContributorsCount = function (this: Collective, options) {
    return getContributionsAndContributorsCount(this, options);
  };

  getTotalMoneyManaged = function (this: Collective, options?: Parameters<typeof getTotalMoneyManagedAmount>[1]) {
    return getTotalMoneyManagedAmount(this, options).then(result => result.value);
  };

  getTotalMoneyManagedAmount = function (this: Collective, options?: Parameters<typeof getTotalMoneyManagedAmount>[1]) {
    return getTotalMoneyManagedAmount(this, options);
  };

  // Get the average monthly spending based on last 90 days
  getMonthlySpending = function (this: Collective) {
    return queries
      .getCollectivesOrderedByMonthlySpending({
        where: { id: this.id },
        limit: 1,
      })
      .then(res => res.collectives[0] && res.collectives[0].dataValues.monthlySpending);
  };

  /**
   * A sequelize OR condition that will select all collective transactions:
   * - Debit transactions made by collective
   * - Debit transactions made using a gift card from collective
   * - Credit transactions made to collective
   *
   * @param {bool} includeUsedGiftCardsEmittedByOthers will remove transactions using gift
   *  cards from other collectives when set to false.
   */
  transactionsWhereQuery = function (this: Collective, includeUsedGiftCardsEmittedByOthers = true) {
    const debitTransactionOrQuery = includeUsedGiftCardsEmittedByOthers
      ? // Include all transactions made by this collective or using one of its
        // gift cards
        { CollectiveId: this.id, UsingGiftCardFromCollectiveId: this.id }
      : // Either Collective made the transaction without using a gift card,
        // or a transaction was made using one of its gift cards - but don't
        // include gift cards used emitted by other collectives
        [{ CollectiveId: this.id, UsingGiftCardFromCollectiveId: null }, { UsingGiftCardFromCollectiveId: this.id }];

    return {
      [Op.or]: [
        // Debit transactions
        {
          type: 'DEBIT',
          [Op.or]: debitTransactionOrQuery,
        },
        // Credit transactions
        {
          type: 'CREDIT',
          CollectiveId: this.id,
        },
      ],
    };
  };

  /**
   * Get all transactions for this collective.
   */
  getTransactions = function (
    this: Collective,
    {
      HostCollectiveId,
      startDate,
      endDate,
      type,
      offset,
      limit,
      attributes,
      kinds,
      order = [['createdAt', 'DESC']],
      includeUsedGiftCardsEmittedByOthers = true,
      includeExpenseTransactions = true,
      excludePrivateAccounts = false,
    }: {
      HostCollectiveId?: number;
      startDate?: Date | string;
      endDate?: Date | string;
      type?: string;
      offset?: number;
      limit?: number;
      attributes?: FindAttributeOptions;
      kinds?: string | string[];
      order?: Array<[string, string]>;
      includeUsedGiftCardsEmittedByOthers?: boolean;
      includeExpenseTransactions?: boolean;
      excludePrivateAccounts?: boolean;
    } = {},
  ) {
    // NB: built with Object.assign (rather than spread) so `where` keeps a plain
    // object-literal type that supports dotted mutations below
    const where: WhereOptions = {};
    Object.assign(where, this.transactionsWhereQuery(includeUsedGiftCardsEmittedByOthers));
    const query: FindOptions & { where: WhereOptions & { [Op.and]?: WhereOptions[] } } = { where };

    // Select attributes
    if (attributes) {
      query.attributes = attributes;
    }

    // Hide expenses transactions on demand
    if (includeExpenseTransactions === false) {
      where.ExpenseId = null;
    }

    // Filter on host
    if (HostCollectiveId) {
      where.HostCollectiveId = HostCollectiveId;
    }

    // Filter on kind
    if (kinds) {
      where.kind = kinds;
    }

    // Filter on date
    if (startDate && endDate) {
      where.createdAt = { [Op.gte]: startDate, [Op.lt]: endDate };
    } else if (startDate) {
      where.createdAt = { [Op.gte]: startDate };
    } else if (endDate) {
      where.createdAt = { [Op.lt]: endDate };
    }

    // Filter on type
    if (type) {
      where.type = type;
    }

    // Pagination
    if (limit) {
      query.limit = limit;
    }
    if (offset) {
      query.offset = offset;
    }

    // OrderBy
    if (order) {
      query.order = order;
    }

    if (excludePrivateAccounts) {
      query.include = [
        { association: 'collective', attributes: [] },
        { association: 'fromCollective', attributes: [] },
        { association: 'host', attributes: [] },
      ];
      query.where[Op.and] = query.where[Op.and] || [];
      query.where[Op.and]!.push({
        [Op.and]: [
          { [Op.or]: [{ '$collective.isPrivate$': false }, { '$collective.isPrivate$': null }] },
          { [Op.or]: [{ '$fromCollective.isPrivate$': false }, { '$fromCollective.isPrivate$': null }] },
          { [Op.or]: [{ '$host.isPrivate$': false }, { '$host.isPrivate$': null }] },
        ],
      });
    }

    return Transaction.findAll(query);
  };

  getTotalTransactions = async function (
    this: Collective,
    startDate: Date | null | undefined,
    endDate: Date | null | undefined,
    type?: string,
    attribute = 'netAmountInCollectiveCurrency',
  ) {
    endDate = endDate || new Date();
    const where: ReturnType<Collective['transactionsWhereQuery']> & {
      createdAt: Record<symbol, Date>;
      amount?: Record<symbol, number>;
    } = {
      ...this.transactionsWhereQuery(),
      createdAt: { [Op.lt]: endDate },
    };
    if (startDate) {
      where.createdAt[Op.gte] = startDate;
    }
    if (type === 'donation') {
      where.amount = { [Op.gt]: 0 };
    }
    if (type === 'expense') {
      where.amount = { [Op.lt]: 0 };
    }
    const result = (await Transaction.findOne({
      attributes: [[Sequelize.fn('COALESCE', Sequelize.fn('SUM', Sequelize.col(attribute)), 0), 'total']],
      where,
    })) as unknown as { total: string };
    return parseInt(result.total, 10);
  };

  /**
   * Get the latest transactions made by this collective
   * @param {*} since
   * @param {*} until
   * @param {*} tags if not null, only takes into account donations made to collectives that contains one of those tags
   */
  getLatestTransactions = function (
    this: Collective,
    since: Date | null | undefined,
    until: Date | null | undefined,
    tags: string[] | null | undefined,
  ) {
    const conditionOnCollective: WhereOptions<Attributes<Collective>> = {};
    if (tags) {
      conditionOnCollective.tags = { [Op.overlap]: tags };
    }
    return Transaction.findAll({
      where: {
        FromCollectiveId: this.id,
        createdAt: { [Op.gte]: since || 0, [Op.lt]: until || new Date() },
      },
      order: [['amount', 'DESC']],
      include: [
        {
          model: Collective,
          as: 'collective',
          where: conditionOnCollective,
        },
      ],
    });
  };

  isHost = function (this: Collective, { transaction = undefined }: { transaction?: SequelizeTransaction } = {}) {
    if (this.hasMoneyManagement) {
      return Promise.resolve(true);
    }

    if (this.type !== 'ORGANIZATION' && this.type !== 'USER') {
      return Promise.resolve(false);
    }

    return Member.findOne({ where: { MemberCollectiveId: this.id, role: 'HOST' }, transaction }).then(r => Boolean(r));
  };

  /**
   * Returns true if this account has been approved by a host (or is its own host). An account that
   * only has a pending host application does not have an active host.
   */
  hasActiveHost = function (this: Collective): boolean {
    return Boolean(this.HostCollectiveId && this.approvedAt);
  };

  isHostOf = function (this: Collective, CollectiveId: number) {
    return Collective.findOne({
      where: { id: CollectiveId, HostCollectiveId: this.id },
    }).then(r => Boolean(r));
  };

  isPlatformAccount = function (this: Collective) {
    if (this.ParentCollectiveId) {
      return PlatformConstants.CurrentPlatformCollectiveIds.includes(this.ParentCollectiveId);
    } else {
      return PlatformConstants.CurrentPlatformCollectiveIds.includes(this.id);
    }
  };

  // get the host of the parent collective if any, or of this collective
  getHostCollective = async function (
    this: Collective,
    {
      loaders = null,
      returnEvenIfNotApproved = false,
      transaction = undefined,
    }: {
      loaders?: Pick<CollectiveLoaders, 'Collective'> | null;
      returnEvenIfNotApproved?: boolean;
      transaction?: SequelizeTransaction;
    } = {},
  ): Promise<null | Collective> {
    if (!this.isActive && !returnEvenIfNotApproved) {
      return null;
    }

    if (this.HostCollectiveId) {
      if (!transaction && loaders) {
        return loaders.Collective.byId.load(this.HostCollectiveId);
      } else {
        return Collective.findByPk(this.HostCollectiveId, { transaction });
      }
    }

    return Member.findOne({
      attributes: ['MemberCollectiveId'],
      where: { role: roles.HOST, CollectiveId: this.ParentCollectiveId },
      include: [{ model: Collective, as: 'memberCollective' }],
      transaction,
    }).then(m => {
      if (m && m.memberCollective) {
        return m.memberCollective;
      }
      return this.isHost({ transaction }).then(isHost => (isHost ? this : null));
    });
  };

  getHostCollectiveId = async function (this: Collective, { returnEvenIfNotApproved = false } = {}) {
    if (!this.isActive && !returnEvenIfNotApproved) {
      return null;
    }

    if (this.HostCollectiveId) {
      return Promise.resolve(this.HostCollectiveId);
    }
    return Collective.getHostCollectiveId(this.ParentCollectiveId || this.id).then(HostCollectiveId => {
      this.HostCollectiveId = HostCollectiveId;
      return HostCollectiveId;
    });
  };

  getCustomerStripeAccount = function (
    this: Collective,
    hostStripeAccount: string,
    sequelizeOptions: { transaction?: SequelizeTransaction } = {},
  ) {
    return ConnectedAccount.findOne({
      where: {
        clientId: hostStripeAccount,
        CollectiveId: this.id,
        service: Service.STRIPE_CUSTOMER,
      },
      ...sequelizeOptions,
    });
  };

  getHostStripeAccount = function (this: Collective): Promise<ConnectedAccount> {
    let HostCollectiveId: number | null;
    return this.getHostCollectiveId()
      .then(id => {
        HostCollectiveId = id;
        debug('getHostStripeAccount for collective', this.slug, `(id: ${this.id})`, 'HostCollectiveId', id);
        return (id &&
          ConnectedAccount.findOne({
            where: { service: 'stripe', CollectiveId: id },
            order: [['createdAt', 'DESC']],
          })) as Promise<ConnectedAccount | null> | null;
      })
      .then(stripeAccount => {
        debug('getHostStripeAccount', 'using stripe account', stripeAccount && stripeAccount.username);
        if (!stripeAccount || !stripeAccount.token) {
          return Promise.reject(
            new Error(
              `The host for the ${this.name} collective has no Stripe account set up (HostCollectiveId: ${HostCollectiveId})`,
            ),
          );
        } else if (config.env !== 'production' && includes(stripeAccount.token, 'live')) {
          return Promise.reject(new Error(`You can't use a Stripe live key on ${config.env}`));
        } else {
          return stripeAccount;
        }
      });
  };

  getAccountForPaymentProvider = async function (
    this: Collective,
    provider: Service,
    options: { throwIfMissing?: boolean; CreatedByUserId?: number; fallbackToNonUserAccount?: boolean } = {
      throwIfMissing: true,
    },
  ) {
    const where: WhereOptions<ConnectedAccount> = { service: provider, CollectiveId: this.id };
    if (provider === Service.PAYPAL) {
      // "Log in with PayPal" payee accounts (see `connectPaypalPayoutMethod`) share the 'paypal' service but have no
      // `clientId`: they must never be used as the host's payments/payouts credentials.
      where.clientId = { [Op.ne]: null };
      where.token = { [Op.ne]: null };
    }
    if (options.CreatedByUserId) {
      where.CreatedByUserId = options.CreatedByUserId;
    }

    let connectedAccount = await ConnectedAccount.findOne({
      where,
    });

    if (!connectedAccount && options.fallbackToNonUserAccount) {
      connectedAccount = await ConnectedAccount.findOne({
        where: omit(where, ['CreatedByUserId']),
      });
    }

    // If the account is connected to another account, we follow the chain
    if (connectedAccount?.service === Service.TRANSFERWISE && connectedAccount?.data?.MirrorConnectedAccountId) {
      connectedAccount = await ConnectedAccount.findOne({
        where: { id: connectedAccount.data.MirrorConnectedAccountId },
      });
    }

    if (options.throwIfMissing && !connectedAccount) {
      throw new Error(`Host ${this.slug} is not connected to ${provider}`);
    }

    return connectedAccount;
  };

  getImageUrl = function (this: Collective, args = {}) {
    return getCollectiveAvatarUrl(this.slug, this.type, this.image, args);
  };

  getBackgroundImageUrl = function (
    this: Collective,
    args: Parameters<typeof getCollectiveBackgroundImageUrl>[2] = {},
  ) {
    return getCollectiveBackgroundImageUrl(this.backgroundImage, this.slug, args);
  };

  getHostedCollectivesCount = function (
    this: Collective,
    { transaction = undefined }: { transaction?: SequelizeTransaction } = {},
  ) {
    // This method is intended for hosts
    if (!this.hasMoneyManagement) {
      return Promise.resolve(null);
    }
    return Collective.count({
      where: {
        HostCollectiveId: this.id,
        type: [CollectiveType.COLLECTIVE, CollectiveType.FUND],
        isActive: true,
        approvedAt: { [Op.not]: null },
      },
      transaction,
    });
  };

  getTotalAddedFunds = async function (this: Collective) {
    // This method is intended for hosts
    if (!this.hasMoneyManagement) {
      return Promise.resolve(null);
    }

    const transactions = (await Transaction.findAll({
      attributes: [
        [Sequelize.col('Transaction.currency'), 'currency'],
        [Sequelize.fn('COALESCE', Sequelize.fn('SUM', Sequelize.col('amount')), 0), 'total'],
      ],
      group: [Sequelize.col('Transaction.currency')],
      where: {
        HostCollectiveId: this.id,
        type: 'CREDIT',
      },
      include: [
        {
          model: Order,
          attributes: [],
          where: { status: 'PAID' },
          include: [
            {
              model: PaymentMethod,
              as: 'paymentMethod',
              attributes: [],
              // This is the main characteristic of Added Funds
              // Some older usage before 2017 doesn't have it but it's ok
              where: {
                service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
                type: PAYMENT_METHOD_TYPE.HOST,
                CollectiveId: this.id,
              },
            },
          ],
        },
      ],
      raw: true,
    })) as unknown as RawCurrencyTotal[];

    const processOtherCurrency = async (t: RawCurrencyTotal) => {
      const fx = await getFxRate(t.currency, 'USD');
      return roundCentsAmount(t.total * fx, 'USD');
    };
    const total = sum(await Promise.all(transactions.map(processOtherCurrency)));
    return total;
  };

  getTotalTransferwisePayouts = async function (this: Collective) {
    // This method is intended for hosts
    if (!this.hasMoneyManagement) {
      return Promise.resolve(null);
    }

    const transactions = (await Transaction.findAll({
      attributes: [
        [Sequelize.col('Transaction.currency'), 'currency'],
        [Sequelize.fn('COALESCE', Sequelize.fn('SUM', Sequelize.col('Transaction.amount')), 0), 'total'],
      ],
      group: [Sequelize.col('Transaction.currency')],
      where: {
        HostCollectiveId: this.id,
        type: 'DEBIT',
      },
      include: [
        {
          model: Expense,
          attributes: [],
          where: { status: 'PAID' },
          include: [
            {
              model: PayoutMethod,
              attributes: [],
              where: {
                type: PayoutMethodTypes.BANK_ACCOUNT,
              },
            },
          ],
        },
      ],
      raw: true,
    })) as unknown as RawCurrencyTotal[];

    const processTransaction = async (t: RawCurrencyTotal) => {
      const fx = await getFxRate(t.currency, 'USD');
      return roundCentsAmount(t.total * fx, 'USD');
    };
    const total = Math.abs(sum(await Promise.all(transactions.map(processTransaction))));
    return total;
  };

  getTotalBankTransfers = async function (this: Collective) {
    // This method is intended for hosts
    if (!this.hasMoneyManagement) {
      return Promise.resolve(null);
    }

    const transactions = (await Transaction.findAll({
      attributes: [
        [Sequelize.col('Transaction.currency'), 'currency'],
        [Sequelize.fn('COALESCE', Sequelize.fn('SUM', Sequelize.col('amount')), 0), 'total'],
      ],
      group: [Sequelize.col('Transaction.currency')],
      where: {
        HostCollectiveId: this.id,
        type: 'CREDIT',
      },
      include: [
        {
          model: Order,
          attributes: [],
          where: {
            status: 'PAID',
            PaymentMethodId: null, // This is the main chracteristic of Bank Transfers
            totalAmount: { [Op.gte]: 0 }, // Skip Free Tiers which also have PaymentMethodId=null
            processedAt: { [Op.gte]: '2018-11-01' }, // Skip old entries that predate Bank Transfers
          },
        },
      ],
      raw: true,
    })) as unknown as RawCurrencyTotal[];

    const processTransaction = async (t: RawCurrencyTotal) => {
      const fx = await getFxRate(t.currency, 'USD');
      return roundCentsAmount(t.total * fx, 'USD');
    };
    const total = sum(await Promise.all(transactions.map(processTransaction)));
    return total;
  };

  /**
   * @deprecated Make sure to check the subscription first.
   */
  getLegacyPlan = function (this: Collective): LegacyPlan {
    if (this.plan) {
      const planData = plans[this.plan];
      if (planData) {
        const extraPlanData = get(this.data, 'plan', {});
        const plan = {
          id: this.id,
          name: this.plan,
          hostedCollectives: 0,
          addedFunds: 0,
          bankTransfers: 0,
          transferwisePayouts: 0,
          ...planData,
          ...extraPlanData,
          publicId: this.publicId,
          createdAt: this.createdAt,
        };
        return plan;
      }
    }

    const plan = {
      id: this.id,
      name: 'default',
      hostedCollectives: 0,
      addedFunds: 0,
      bankTransfers: 0,
      transferwisePayouts: 0,
      ...plans.default,
      publicId: this.publicId,
      createdAt: this.createdAt,
    };

    return plan;
  };

  hasPlatformTips = async function (
    this: Collective,
    { loaders = null }: { loaders?: CollectiveLoaders | null } = {},
  ): Promise<boolean> {
    if (!isNil(this.data?.platformTips)) {
      return Boolean(this.data.platformTips);
    }
    if (this.ParentCollectiveId) {
      const parent = loaders
        ? await loaders.Collective.byId.load(this.ParentCollectiveId)
        : await this.getParentCollective();
      if (parent && !isNil(parent.data?.platformTips)) {
        return Boolean(parent.data.platformTips);
      }
    }
    if (PlatformConstants.CurrentPlatformCollectiveIds.includes(this.id)) {
      return false;
    }

    const host = loaders ? await loaders.Collective.host.load(this) : await this.getHostCollective();
    if (!host) {
      return false;
    }
    if (PlatformConstants.CurrentPlatformCollectiveIds.includes(host.id)) {
      return false;
    }

    if (loaders) {
      const hasPlatformTips = await loaders.PlatformSubscription.hasPlatformTips.load(host.id);
      if (typeof hasPlatformTips === 'boolean') {
        return hasPlatformTips;
      }
    } else {
      const subscription = await PlatformSubscription.getCurrentSubscription(host.id);
      if (subscription) {
        return Boolean(subscription.plan.pricing!.platformTips);
      }
    }

    return Boolean(host.getLegacyPlan()?.platformTips);
  };

  /**
   * Returns zeroed-out financial metrics from the Host collective.
   *
   * This method backs the deprecated `Host.hostMetrics` GraphQL field. As of 2026-05-15 no
   * frontend consumer queries any HostMetrics field, so all values are stubbed to 0 and the
   * underlying SQL helpers (getHostFees, getHostFeeShare, getPlatformTips) have been removed.
   * If you need any of these numbers, derive them inline from transactions or settlement state
   * rather than reintroducing the old metrics helpers.
   */
  getHostMetrics = async function (this: Collective) {
    if (!this.hasMoneyManagement || !this.isActive || this.type !== CollectiveType.ORGANIZATION) {
      return null;
    }
    return {
      hostFees: 0,
      platformFees: 0,
      pendingPlatformFees: 0,
      platformTips: 0,
      pendingPlatformTips: 0,
      hostFeeShare: 0,
      pendingHostFeeShare: 0,
      settledHostFeeShare: 0,
      hostFeeSharePercent: 0,
      totalMoneyManaged: 0,
    };
  };

  setPolicies = async function (this: Collective, policies: Policies) {
    for (const policy of Object.keys(policies)) {
      if (!POLICIES[policy as keyof typeof POLICIES]) {
        throw new Error(`Policy ${policy} is not supported`);
      }
    }

    return this.update({ data: { ...this.data, policies: policies } });
  };

  generateCollectiveCreatedActivity = async function (
    this: Collective,
    user: Pick<User, 'id'>,
    userToken: Pick<UserToken, 'id'> | null | undefined,
    data: Record<string, unknown> | null = null,
  ) {
    let type = activities.COLLECTIVE_CREATED;
    if (this.type === 'ORGANIZATION') {
      type = activities.ORGANIZATION_COLLECTIVE_CREATED;
    }

    return Activity.create({
      type,
      UserId: user.id,
      UserTokenId: userToken?.id,
      CollectiveId: this.id,
      HostCollectiveId: this.approvedAt ? this.HostCollectiveId : null,
      data: {
        ...data,
        collective: this.info,
      },
    });
  };

  doesUserHaveTotalExpensesOverThreshold = async function (
    this: Collective,
    { threshold, year, UserId }: { threshold: number; year: number; UserId: number },
  ) {
    const { PENDING, APPROVED, PAID, PROCESSING } = expenseStatus;
    const since = moment({ year });
    const until = moment({ year }).add(1, 'y');
    const status = [PENDING, APPROVED, PAID, PROCESSING];
    const excludedTypes = [expenseTypes.RECEIPT];

    const expenses = await this.getExpensesForHost(status, since, until, UserId, excludedTypes);

    const userTotal = sumBy(expenses, 'amount');

    return userTotal >= threshold;
  };

  async findOrCreatePaymentMethod(
    paymentMethodService: PAYMENT_METHOD_SERVICE,
    paymentMethodType: PAYMENT_METHOD_TYPE,
  ) {
    const host = this.hasMoneyManagement ? this : await this.getHostCollective();
    const attributes = {
      CollectiveId: this.id,
      service: paymentMethodService,
      type: paymentMethodType,
    };
    const [paymentMethod] = await PaymentMethod.findOrCreate({
      where: attributes,
      defaults: {
        currency: host?.currency ?? this.currency,
      },
    });
    return paymentMethod;
  }
}

Collective.init(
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

    type: {
      type: DataTypes.STRING,
      defaultValue: 'COLLECTIVE',
      validate: {
        isIn: {
          args: [CollectiveTypesList],
          msg: `Must be one of: ${CollectiveTypesList}`,
        },
      },
    },

    slug: {
      type: DataTypes.STRING,
      unique: true,
      allowNull: false,
      set(slug: string) {
        if (slug && typeof slug === 'string') {
          this.setDataValue('slug', normalizeSlug(slug));
        }
      },
      validate: {
        len: [1, 255],
        isLowercase: true,
        notIn: {
          args: [collectiveSlugReservedList],
          msg: 'The slug given for this collective is a reserved keyword',
        },
        isValid(value: string) {
          if (!/^[\w-]+$/.test(value)) {
            throw new Error('Slug may only contain alphanumeric characters or hyphens.');
          }
          if (trim(value, '-') !== value) {
            throw new Error('Slug can not start nor end with hyphen.');
          }
        },
      },
    },

    /** Public name */
    name: {
      type: DataTypes.STRING,
      set(name: string) {
        this.setDataValue('name', name.replace(/\s+/g, ' ').trim());
      },
      validate: {
        len: [0, 255],
      },
    },

    /** Private, legal name. Used for expense receipts, taxes, etc. */
    legalName: {
      type: DataTypes.STRING,
      allowNull: true,
      set(legalName: string) {
        const cleanLegalName = legalName?.replace(/\s+/g, ' ').trim();
        this.setDataValue('legalName', cleanLegalName || null);
      },
      validate: {
        len: [0, 255],
      },
    },

    company: DataTypes.STRING,

    CreatedByUserId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Users',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true, // non authenticated users can create a collective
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

    ParentCollectiveId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Collectives',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
    },

    HostCollectiveId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Collectives',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
    },

    hostFeePercent: {
      type: DataTypes.FLOAT,
      set(hostFeePercent: number) {
        if (hostFeePercent) {
          this.setDataValue('hostFeePercent', round(hostFeePercent, 2));
        } else {
          this.setDataValue('hostFeePercent', hostFeePercent);
        }
      },
      validate: {
        min: 0,
        max: 100,
      },
    },

    platformFeePercent: {
      type: DataTypes.INTEGER,
      validate: {
        min: 0,
        max: 100,
      },
    },

    description: {
      type: DataTypes.STRING,
      validate: {
        len: [0, 255],
      },
    },

    longDescription: {
      type: DataTypes.TEXT,
      validate: {
        len: [0, 30000], // just to prevent people from putting a lot of text in there
      },
      set(longDescription: string) {
        if (longDescription) {
          this.setDataValue('longDescription', sanitizeHTML(longDescription, longDescriptionSanitizerOptions));
        } else {
          this.setDataValue('longDescription', null);
        }
      },
    },

    expensePolicy: {
      type: DataTypes.VIRTUAL, // HTML
      validate: {
        len: [0, 50000], // just to prevent people from putting a lot of text in there
      },
      get() {
        const currentPolicy =
          this.data?.policies?.[POLICIES.EXPENSE_POLICIES] || DEFAULT_POLICIES[POLICIES.EXPENSE_POLICIES];

        return currentPolicy?.invoicePolicy;
      },
      set(expensePolicy: string) {
        const currentPolicy =
          this.data?.policies?.[POLICIES.EXPENSE_POLICIES] || DEFAULT_POLICIES[POLICIES.EXPENSE_POLICIES];
        if (expensePolicy) {
          const data = this.getDataValue('data');
          const newPolicies = {
            ...(data?.policies || {}),
            [POLICIES.EXPENSE_POLICIES]: {
              ...currentPolicy,
              invoicePolicy: sanitizeHTML(expensePolicy, optsSanitizeHtmlForSimplified),
              receiptPolicy: sanitizeHTML(expensePolicy, optsSanitizeHtmlForSimplified),
              grantPolicy: sanitizeHTML(expensePolicy, optsSanitizeHtmlForSimplified),
            },
          };
          this.setDataValue('data', { ...data, policies: newPolicies });
        } else {
          const data = this.getDataValue('data');
          const newPolicies = {
            ...(data?.policies || {}),
            [POLICIES.EXPENSE_POLICIES]: {
              ...currentPolicy,
              invoicePolicy: '',
              receiptPolicy: '',
              grantPolicy: '',
            },
          };
          this.setDataValue('data', { ...data, policies: newPolicies });
        }
      },
    },

    contributionPolicy: {
      type: DataTypes.TEXT, // HTML
      validate: {
        len: [0, 50000], // just to prevent people from putting a lot of text in there
      },
      set(contributionPolicy: string) {
        if (contributionPolicy) {
          this.setDataValue('contributionPolicy', sanitizeHTML(contributionPolicy, optsSanitizeHtmlForSimplified));
        } else {
          this.setDataValue('contributionPolicy', null);
        }
      },
    },

    currency: CustomDataTypes(DataTypes).currency,

    image: {
      type: DataTypes.STRING,
      validate: {
        isValidUrl(url: string | null) {
          if (url && !isValidURL(url)) {
            throw new Error('The image URL is not valid');
          }
        },
        len: {
          args: [0, MAX_UPLOADED_FILE_URL_LENGTH],
          msg: 'The image URL is too long',
        },
        isValidImage(this: Collective, url: string | null) {
          // Only validate for new images
          if (!url || (this.id && this.previous('image') === undefined)) {
            return;
          } else if (!isValidUploadedImage(url, { allowTrustedThirdPartyImages: true })) {
            throw new Error('The image URL is not valid');
          }
        },
      },
      get() {
        const image = this.getDataValue('image');
        // Warning: some tests really want that value to be undefined and not null
        if (image) {
          return image;
        }
      },
      set(url: string) {
        // A special handler to tolerate what could become a frequent developer mistake: fetching the `imageUrl`
        // from GraphQL then passing this URL (which points to our image proxy) when trying to update the model.
        // This handler detects this and simply ignores the update if the URL is the same as the current one.
        if (this.image) {
          const imageServiceDetails = parseImageServiceUrl(url);
          if (imageServiceDetails) {
            const imageOpts = pick(imageServiceDetails, ['format', 'height']);
            const expectedUrl = getCollectiveAvatarUrl(this.slug, this.type, this.image, imageOpts);
            if (expectedUrl === url) {
              return;
            }
          }
        }

        // In normal cases, just set the value
        this.setDataValue('image', url);
      },
    },

    backgroundImage: {
      type: DataTypes.STRING,
      validate: {
        isValidUrl(url: string | null) {
          if (url && !isValidURL(url)) {
            throw new Error('The background image URL is not valid');
          }
        },
        len: {
          args: [0, MAX_UPLOADED_FILE_URL_LENGTH],
          msg: 'The background image URL is too long',
        },
        isValidImage(this: Collective, url: string | null) {
          // Only validate for new images
          if (!url || (this.id && this.previous('backgroundImage') === undefined)) {
            return;
          } else if (!isValidUploadedImage(url, { allowTrustedThirdPartyImages: true })) {
            throw new Error('The background image URL is not valid');
          }
        },
      },
      get() {
        return this.getDataValue('backgroundImage');
      },
      set(url: string) {
        // A special handler to tolerate what could become a frequent developer mistake: fetching the `backgroundImageUrl`
        // from GraphQL then passing this URL (which points to our image proxy) when trying to update the model.
        // This handler detects this and simply ignores the update if the URL is the same as the current one.
        if (this.backgroundImage) {
          const imageServiceDetails = parseImageServiceUrl(url);
          if (imageServiceDetails) {
            const imageOpts = pick(imageServiceDetails, ['format', 'height']);
            const expectedUrl = getCollectiveBackgroundImageUrl(this.backgroundImage, this.slug, imageOpts);
            if (expectedUrl === url) {
              return;
            }
          }
        }

        // In normal cases, just set the value
        this.setDataValue('backgroundImage', url);
      },
    },

    countryISO: {
      type: DataTypes.STRING,
      validate: {
        len: [2, 2],
        isCountryISO(value: string | null) {
          if (!(isNull(value) || validator.isISO31661Alpha2(value))) {
            throw new Error('Invalid Country ISO.');
          }
        },
      },
    },

    settings: {
      type: DataTypes.JSONB,
      get() {
        return this.getDataValue('settings') || {};
      },
      set(value: Settings) {
        sanitizeSettingsValue(value);
        this.setDataValue('settings', filterCollectiveSettings(value, this.getDataValue('settings')));
      },
      validate: {
        validate(this: Collective, settings: Record<string, unknown>) {
          const error = validateSettings(settings, this.isNewRecord ? null : this.previous('settings'));
          if (error) {
            throw new Error(error as string);
          }
        },
      },
    },

    data: {
      type: DataTypes.JSONB,
      allowNull: true,
    },

    startsAt: {
      type: DataTypes.DATE,
    },

    endsAt: {
      type: DataTypes.DATE,
    },

    timezone: DataTypes.STRING,

    createdAt: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    },

    updatedAt: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    },

    isActive: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },

    isIncognito: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },

    isPrivate: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
      allowNull: false,
    },

    approvedAt: {
      type: DataTypes.DATE,
    },

    /**
     * @deprecated Use collective social links instead
     */
    twitterHandle: {
      type: DataTypes.STRING, // without the @ symbol. Ex: 'asood123'
      set(twitterHandle: string) {
        if (!twitterHandle || twitterHandle.length === 0) {
          this.setDataValue('twitterHandle', null);
          return;
        }

        // Try to parse Twitter URL, fallback on regular string
        const twitterRegex = /https?:\/\/twitter\.com\/([^/\s]+)/;
        const regexResult = twitterHandle.match(twitterRegex);
        if (regexResult) {
          const [, username] = regexResult;
          this.setDataValue('twitterHandle', username);
        } else {
          this.setDataValue('twitterHandle', twitterHandle.replace(/^@/, ''));
        }
      },
      validate: {
        is: /^[A-Za-z0-9_]{1,15}$/,
      },
    },

    /**
     * @deprecated Use collective social links instead
     */
    githubHandle: {
      type: DataTypes.VIRTUAL,
      get() {
        return getGithubHandleFromUrl(this.repositoryUrl);
      },
      set(input: string) {
        const cleanInput = input?.trim();
        const githubUrl = getGithubUrlFromHandle(cleanInput);
        if (githubUrl) {
          this.setDataValue('repositoryUrl', githubUrl);
        } else {
          this.setDataValue('repositoryUrl', null);
        }
      },
    },

    /**
     * @deprecated Use collective social links instead
     */
    repositoryUrl: {
      type: DataTypes.STRING,
      validate: {
        notEmpty: true,
        isUrl: {
          msg: 'Repository URL must be a valid URL',
        },
      },
      set(repositoryUrl: string) {
        if (repositoryUrl) {
          this.setDataValue('repositoryUrl', prependHttp(repositoryUrl, { https: true }).trim());
        } else {
          this.setDataValue('repositoryUrl', null);
        }
      },
    },

    /**
     * @deprecated Use collective social links instead
     */
    website: {
      type: DataTypes.STRING,
      get() {
        const website = this.getDataValue('website');
        return website ? prependHttp(website) : null;
      },
      set(url: string) {
        if (url) {
          this.setDataValue('website', prependHttp(url, { https: true }));
        } else {
          this.setDataValue('website', null);
        }
      },
      validate: {
        isUrl: true,
      },
    },

    publicUrl: {
      type: new DataTypes.VIRTUAL(DataTypes.STRING, ['slug']),
      get() {
        return `${config.host.website}/${this.get('slug')}`;
      },
    },

    tags: {
      type: DataTypes.ARRAY(DataTypes.STRING),
      set(tags: string | Array<string>) {
        const sanitizedTags = sanitizeTags(tags);
        validateTags(sanitizedTags);
        this.setDataValue('tags', sanitizedTags);
      },
    },

    monthlySpending: {
      type: new DataTypes.VIRTUAL(DataTypes.INTEGER),
    },

    deactivatedAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },

    hasMoneyManagement: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },

    hasHosting: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },

    plan: {
      type: DataTypes.STRING,
      allowNull: true,
    },
  },
  {
    paranoid: true,
    sequelize,
    hooks: {
      beforeValidate: (instance, options) => {
        if (instance.slug) {
          return Promise.resolve();
        }

        // Populate potentialSlugs, priority of choices is the same as order in the array
        if (instance.isIncognito) {
          instance.slug = `incognito-${uuid().split('-')[0]}`;
          return Promise.resolve();
        }

        const potentialSlugs: (string | null)[] = [
          instance.name ? instance.name.replace(/ /g, '-') : null,
          instance.image ? userlib.getUsernameFromGithubURL(instance.image) : null,
          instance.twitterHandle ? instance.twitterHandle.replace(/@/g, '') : null,
          `${instance.type || 'account'}-${uuid().split('-')[0]}`,
        ];

        const baseSlug = compact(potentialSlugs)[0];
        // Sequelize passes the save options (including the transaction) to validation hooks, but does not type it
        const { transaction } = (options || {}) as { transaction?: SequelizeTransaction };
        return Collective.generateSlug(baseSlug, { transaction }).then(slug => {
          if (!slug) {
            return Promise.reject(new Error("We couldn't generate a unique slug for this collective"));
          }
          instance.slug = slug;
          return Promise.resolve();
        });
      },
      beforeDestroy: async instance => {
        const newSlug = `${instance.slug}-${Date.now()}`;
        await instance.update({ slug: newSlug });
      },
      beforeCreate: async (instance, options) => {
        // Make sure user is not prevented from creating collectives
        const user =
          instance.CreatedByUserId &&
          (await User.findByPk(instance.CreatedByUserId, { transaction: options.transaction }));
        if (user && !canUseFeature(user, FEATURE.CREATE_COLLECTIVE)) {
          throw new Error("You're not authorized to create new collectives at the moment.");
        }

        // Inherit isPrivate from parent host: if the host is private, all hosted accounts must be private too
        if (!instance.isPrivate && instance.HostCollectiveId) {
          const host = await Collective.findByPk(instance.HostCollectiveId, {
            attributes: ['isPrivate'],
            transaction: options.transaction,
          });
          if (host?.isPrivate) {
            instance.isPrivate = true;
          }
        }
        if (!instance.isPrivate && instance.ParentCollectiveId) {
          const parent = await Collective.findByPk(instance.ParentCollectiveId, {
            attributes: ['isPrivate'],
            transaction: options.transaction,
          });
          if (parent?.isPrivate) {
            instance.isPrivate = true;
          }
        }

        // Check if collective is spam
        const spamReport = await collectiveSpamCheck(instance, 'Collective.beforeCreate');
        // If 100% sure that it's a spam
        if (spamReport.score > 0) {
          notifyTeamAboutSuspiciousCollective(spamReport);
          instance.data = { ...instance.data, spamReport };
        }
      },
      afterCreate: async (instance, options) => {
        if (
          [CollectiveType.COLLECTIVE, CollectiveType.FUND, CollectiveType.EVENT, CollectiveType.PROJECT].includes(
            instance.type,
          )
        ) {
          await PaymentMethod.create(
            {
              CollectiveId: instance.id,
              service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
              type: PAYMENT_METHOD_TYPE.COLLECTIVE,
              name: `${instance.name} (${capitalize(instance.type.toLowerCase())})`,
              primary: true,
              currency: instance.currency,
            },
            { transaction: options.transaction },
          );
        }
      },
      afterUpdate: async (instance, options) => {
        const spamReport = await collectiveSpamCheck(instance, 'Collective.afterUpdate');
        if (spamReport.score > 0 && spamReport.score > (instance.data?.spamReport?.score || 0)) {
          notifyTeamAboutSuspiciousCollective(spamReport);
          await instance.update({ data: { ...instance.data, spamReport } }, { transaction: options.transaction });
        }
      },
    },
  },
);

Temporal(Collective, sequelize);

export default Collective;
