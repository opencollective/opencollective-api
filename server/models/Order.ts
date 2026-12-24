import { TaxType } from '@opencollective/taxes';
import debugLib from 'debug';
import { get, omit } from 'lodash';
import {
  BelongsToCreateAssociationMixin,
  BelongsToGetAssociationMixin,
  BelongsToSetAssociationMixin,
  CreationOptional,
  ForeignKey,
  HasManyAddAssociationMixin,
  HasManyAddAssociationsMixin,
  HasManyCountAssociationsMixin,
  HasManyCreateAssociationMixin,
  HasManyGetAssociationsMixin,
  HasManyHasAssociationMixin,
  HasManyHasAssociationsMixin,
  HasManyRemoveAssociationMixin,
  HasManyRemoveAssociationsMixin,
  HasManySetAssociationsMixin,
  InferAttributes,
  InferCreationAttributes,
} from 'sequelize';
import Stripe from 'stripe';

import { roles } from '../constants';
import ActivityTypes from '../constants/activities';
import { SupportedCurrency } from '../constants/currencies';
import OrderStatus from '../constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../constants/paymentMethods';
import PlatformConstants from '../constants/platform';
import TierType from '../constants/tiers';
import { TransactionTypes } from '../constants/transactions';
import { ApolloError } from '../graphql/errors';
import { executeOrder } from '../lib/payments';
import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import { optsSanitizeHtmlForSimplified, sanitizeHTML } from '../lib/sanitize-html';
import sequelize, { DataTypes, Op, QueryTypes, Transaction as SequelizeTransaction } from '../lib/sequelize';
import Temporal from '../lib/sequelize-temporal';
import { sanitizeTags, validateTags } from '../lib/tags';
import { capitalize, sleep } from '../lib/utils';

import AccountingCategory from './AccountingCategory';
import Activity from './Activity';
import Collective from './Collective';
import Comment from './Comment';
import CustomDataTypes from './DataTypes';
import Member from './Member';
import { ModelWithPublicId } from './ModelWithPublicId';
import PaymentMethod from './PaymentMethod';
import Subscription from './Subscription';
import Tier from './Tier';
import Transaction from './Transaction';
import User from './User';

const { models } = sequelize;

const debug = debugLib('models:Order');

/**
 * Thrown when an order is already locked by another process (see `Order.prototype.lock`).
 * Usually transient: callers like webhooks can retry later. Returned to GraphQL clients as an `OrderLocked` error.
 */
export class OrderLockedError extends ApolloError {
  constructor() {
    super('This order is already been processed, please try again later', 'OrderLocked');
    this.name = 'OrderLockedError';
  }
}

export type OrderTax = {
  id: TaxType | `${TaxType}`;
  percentage: number;
  taxedCountry?: string;
  taxerCountry?: string;
  idNumber?: string;
  idNumberFrom?: string;
};

type OrderDataValuesRoleDetails = {
  accountingCategory?: AccountingCategory['publicInfo'];
};

type OrderDataValuesByRole = {
  hostAdmin?: OrderDataValuesRoleDetails;
  accountingRules?: OrderDataValuesRoleDetails;
};

type SubscriptionStatusChangeOptions = {
  messageForContributors?: string;
  messageSource?: 'PLATFORM' | 'COLLECTIVE' | 'HOST';
  paymentProviderAction?: 'CANCEL' | 'PAUSE';
  transaction?: SequelizeTransaction;
  createActivity?: boolean;
  /** Set when pausing for a host freeze: only these orders are resumed by `resumePausedSubscriptions` */
  pausedByFreezeOfHostId?: number;
};

type SubscriptionStatusChangeTarget =
  | { axis: 'toAccount'; collectiveId: number; includeChildren: boolean }
  | { axis: 'tier'; tierId: number }
  | { axis: 'fromAccounts'; fromAccountIds: number[] };

/**
 * SQL fragments selecting the orders to update. The axes answer different questions:
 * - `toAccount`: which contributions are *received by* this account (archive/unhost/freeze)
 * - `tier`: which contributions go to this tier (tier deletion)
 * - `fromAccounts`: which contributions are *made by* these accounts (archived or deleted contributor)
 *
 * The `approvedAt` guard only makes sense for the `toAccount` axis: it exists to avoid touching contributions of
 * collectives that were never approved to receive money. A contribution to a deleted tier must be stopped even when
 * the tier's collective is not approved, and a contribution is stopped on the `fromAccounts` axis because its
 * contributor is gone, regardless of the state of the receiving account.
 */
const SUBSCRIPTION_STATUS_CHANGE_TARGET_SQL = {
  toAccount: {
    joins: `INNER JOIN "Collectives" c ON c.id = "Orders"."CollectiveId"`,
    conditions: `(c.id = :collectiveId OR (:includeChildren AND c."ParentCollectiveId" = :collectiveId))
        AND c."approvedAt" IS NOT NULL`,
  },
  tier: {
    joins: '',
    conditions: `"Orders"."TierId" = :tierId`,
  },
  fromAccounts: {
    joins: '',
    conditions: `"Orders"."FromCollectiveId" IN (:fromAccountIds)`,
  },
} as const;

/**
 * Sets the status of all recurring orders matching `target`, and flags the ones whose subscription is still active
 * for the asynchronous deactivation/pause in `cron/10mn/00-handle-batch-subscriptions-update.ts` (which also calls
 * the payment provider for externally managed subscriptions, e.g. PayPal).
 *
 * With `includePausedOrders`, `PAUSED` orders whose subscription is already inactive are also moved to the new
 * status - a paused contribution to a deleted tier or from an archived account must not stay resumable - but they
 * are **not** flagged: there is nothing to deactivate, and a flag that the 10-minute job can never clear would block
 * `updateOrder` and `OrderPermissions.canResume` forever.
 *
 * `IN_REVIEW` orders are always moved to the new status, although their subscription is already inactive: they become
 * active again once the review is approved.
 *
 * `CANCELLED` orders are never selected: a cancellation is final, and pausing one that is still waiting for its
 * asynchronous deactivation would let `resumePausedSubscriptions` bring it back to life.
 */
async function updateOrdersSubscriptionStatus(
  target: SubscriptionStatusChangeTarget,
  newStatus: OrderStatus.CANCELLED | OrderStatus.PAUSED,
  {
    messageForContributors = '',
    messageSource = 'PLATFORM',
    paymentProviderAction = 'CANCEL',
    transaction = undefined,
    createActivity = true,
    includePausedOrders = false,
    pausedByFreezeOfHostId = null,
  }: SubscriptionStatusChangeOptions & {
    /**
     * Also move `PAUSED` orders (whose subscription is already inactive) to the new status. Used when the
     * contribution can never be resumed (deleted tier, archived contributor). Off for the `toAccount` axis so that
     * unhosting or changing host keeps paused contributions resumable.
     */
    includePausedOrders?: boolean;
  } = {},
): Promise<void> {
  const isDeactivation = paymentProviderAction === 'CANCEL';
  const { joins, conditions } = SUBSCRIPTION_STATUS_CHANGE_TARGET_SQL[target.axis];
  // Raw SQL bulk update: this intentionally bypasses the `Order` model hooks (and `sequelize-temporal`), which are
  // not meant to be triggered by this status change.
  await sequelize.query(
    `
      UPDATE "Orders"
      SET
        status = :newStatus,
        "updatedAt" = NOW(),
        "data" = COALESCE("Orders"."data", '{}'::JSONB) || JSONB_BUILD_OBJECT(
          'messageForContributors', :messageForContributors,
          'messageSource', :messageSource,
          'pausedBy', :pausedBy,
          'pausedByFreezeOfHostId', :pausedByFreezeOfHostId,
          'needsAsyncDeactivation', (:isDeactivation AND "target"."subscriptionIsActive"),
          'needsAsyncPause', (:isPause AND "target"."subscriptionIsActive"),
          'needsAsyncReactivation', FALSE,
          'createStatusChangeActivity', :createActivity
        )
      FROM (
        SELECT "Orders".id AS id, "Subscriptions"."isActive" AS "subscriptionIsActive"
        FROM "Orders"
        INNER JOIN "Subscriptions" ON "Subscriptions".id = "Orders"."SubscriptionId"
        ${joins}
        WHERE ${conditions}
          AND "Orders"."status" NOT IN ('PAID', 'EXPIRED', 'REJECTED', 'CANCELLED')
          AND "Orders"."status" != :newStatus
          AND (
            "Subscriptions"."isActive" IS TRUE
            OR "Orders"."status" = 'IN_REVIEW'
            OR (:includePausedOrders AND "Orders"."status" = 'PAUSED')
          )
          AND "Orders"."deletedAt" IS NULL
          AND "Subscriptions"."deletedAt" IS NULL
      ) AS "target"
      WHERE "Orders".id = "target".id
    `,
    {
      type: QueryTypes.UPDATE,
      raw: true,
      transaction,
      replacements: {
        newStatus,
        messageSource: messageSource || '',
        pausedBy: newStatus === OrderStatus.PAUSED ? messageSource : null,
        pausedByFreezeOfHostId: newStatus === OrderStatus.PAUSED ? pausedByFreezeOfHostId : null,
        isDeactivation,
        isPause: paymentProviderAction === 'PAUSE',
        createActivity,
        includePausedOrders,
        messageForContributors: messageForContributors
          ? sanitizeHTML(messageForContributors, optsSanitizeHtmlForSimplified)
          : '',
        // Only used by one of the two target axes, the rest is ignored by Sequelize
        collectiveId: target.axis === 'toAccount' ? target.collectiveId : null,
        includeChildren: target.axis === 'toAccount' ? target.includeChildren : false,
        tierId: target.axis === 'tier' ? target.tierId : null,
        fromAccountIds: target.axis === 'fromAccounts' ? target.fromAccountIds : [0],
      },
    },
  );
}

class Order extends ModelWithPublicId<
  EntityShortIdPrefix.Order,
  InferAttributes<Order>,
  InferCreationAttributes<Order>
> {
  public static readonly nanoIdPrefix = EntityShortIdPrefix.Order;
  public static readonly tableName = 'Orders' as const;

  declare public readonly id: CreationOptional<number>;
  declare CreatedByUserId: ForeignKey<User['id']> | null;
  declare CollectiveId: ForeignKey<Collective['id']>;
  declare currency: SupportedCurrency | null;
  declare totalAmount: number | null;
  declare description?: string;
  declare SubscriptionId?: number;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt?: Date;
  declare PaymentMethodId?: ForeignKey<PaymentMethod['id']>;
  declare processedAt?: Date;
  declare TierId?: ForeignKey<Tier['id']>;
  declare FromCollectiveId: ForeignKey<Collective['id']>;
  declare publicMessage?: string;
  declare quantity?: number;
  declare status: CreationOptional<OrderStatus>;
  declare data: {
    hostFeePercent?: number;
    paymentProcessorFee?: number;
    paymentProcessorFeeInHostCurrency?: number;
    expectedAt?: Date;
    ponumber?: string;
    /** Payment reference the contributor was asked to use for a manual payment, resolved from the provider's template */
    paymentReference?: string;
    paymentMethod?: PaymentMethod;
    memo?: string;
    resumeReason?: string;
    pausedBy?: 'HOST' | 'PLATFORM' | 'USER' | 'COLLECTIVE';
    pausedByFreezeOfHostId?: number;
    tax?: OrderTax;
    // Partial payment-intent snapshots (`{ id, status }`, see `payment-intent.ts`) are deliberately stored here,
    // so this cannot be typed as a full `Stripe.PaymentIntent` without touching the writers. Narrowing it would
    // force changes across payment providers and tests without a shared partial-intent type.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    stripePaymentIntent?: any;
    previousStripePaymentIntents?: Stripe.PaymentIntent[];
    /** Set by the stale-NEW Stripe cron once it has reported a stuck recurring contribution, to report it only once */
    staleNewReportedAt?: Date;
    customData?: Record<string, unknown>;
    needsConfirmation?: boolean;
    paypalStatusChangeNote?: string;
    paypalStatusUpdateTime?: Date | string;
    cancelledFromPayPalReconciliation?: boolean;
    paypalCaptureId?: string;
    savePaymentMethod?: boolean;
    isBalanceTransfer?: boolean;
    isRootBalanceTransfer?: boolean;
    isGuest?: boolean;
    isPendingContribution?: boolean;
    isManualContribution?: boolean;
    closedReason?: string;
    /** Set while the Order is DISPUTED, so the dispute webhook can restore it when the dispute closes */
    statusBeforeDispute?: OrderStatus;
    taxRemovedFromMigration?: OrderTax;
    taxAmountRemovedFromMigration?: number;
    messageForContributors?: string;
    messageSource?: 'PLATFORM' | 'HOST' | 'COLLECTIVE';
    needsAsyncDeactivation?: boolean;
    needsAsyncPause?: boolean;
    needsAsyncReactivation?: boolean;
    createStatusChangeActivity?: boolean;
    isOCFShutdown?: boolean;
    /** Set when the PayPal host of the subscription was not connected, so it could not be cancelled on PayPal */
    paypalNotCancelledHostDisconnected?: boolean;
    /** Set by `scripts/paypal/disconnect-host.ts` */
    paypalHostDisconnection?: {
      HostCollectiveId: number;
      at: string;
      reason: string;
      previousStatus: string;
      paypalOutcome: string;
      paypalStatus?: string;
      error?: string;
    };
    resumeContribution?: {
      reminder: number;
      nextReminderDate: Date;
    };
    platformTip?: number;
    fromAccountInfo?: { name?: string; email?: string };
    reqIp?: string;
    reqMask?: string;
    ordersLimitKeys?: string[];
    lockedAt?: Date;
    valuesByRole?: OrderDataValuesByRole;
    previousStatus?: OrderStatus;
    /** Tier change requested through `updateOrder`, applied once a charge pays for it. See `server/lib/order-tier-change.ts` */
    pendingTierChange?: {
      TierId: number;
      previousTierId: number | null;
      requestedAt: string;
      requestedByUserId?: number | null;
      /** Set when the change wasn't requested by the contributor, e.g. by a data migration */
      source?: string;
    };
  };

  declare taxAmount?: number;
  declare interval?: 'month' | 'year' | null;
  declare tags?: string[];
  declare platformTipAmount: number | null;
  declare platformTipEligible: boolean | null;
  declare AccountingCategoryId?: number;
  declare BalanceAccountingCategoryId?: number;
  declare ManualPaymentProviderId?: number;

  // Order belongsTo AccountingCategory via AccountingCategory['id']
  declare accountingCategory?: AccountingCategory;
  declare balanceAccountingCategory?: AccountingCategory;
  declare getAccountingCategory: BelongsToGetAssociationMixin<AccountingCategory>;
  declare setAccountingCategory: BelongsToSetAssociationMixin<AccountingCategory, AccountingCategory['id']>;
  declare createAccountingCategory: BelongsToCreateAssociationMixin<AccountingCategory>;

  // Order belongsTo Collective via Collective['id']
  declare collective?: Collective;
  declare getCollective: BelongsToGetAssociationMixin<Collective>;
  declare setCollective: BelongsToSetAssociationMixin<Collective, Collective['id']>;
  declare createCollective: BelongsToCreateAssociationMixin<Collective>;

  // Order belongsTo Collective via Collective['id']
  declare fromCollective?: Collective;
  declare getFromCollective: BelongsToGetAssociationMixin<Collective>;
  declare setFromCollective: BelongsToSetAssociationMixin<Collective, Collective['id']>;
  declare createFromCollective: BelongsToCreateAssociationMixin<Collective>;

  // Order hasMany Activity via OrderId
  declare activities?: Activity[];
  declare getActivities: HasManyGetAssociationsMixin<Activity>;
  declare setActivities: HasManySetAssociationsMixin<Activity, Activity['id']>;
  declare addActivity: HasManyAddAssociationMixin<Activity, Activity['id']>;
  declare addActivities: HasManyAddAssociationsMixin<Activity, Activity['id']>;
  declare createActivity: HasManyCreateAssociationMixin<Activity>;
  declare removeActivity: HasManyRemoveAssociationMixin<Activity, Activity['id']>;
  declare removeActivities: HasManyRemoveAssociationsMixin<Activity, Activity['id']>;
  declare hasActivity: HasManyHasAssociationMixin<Activity, Activity['id']>;
  declare hasActivities: HasManyHasAssociationsMixin<Activity, Activity['id']>;
  declare countActivities: HasManyCountAssociationsMixin;

  // Order hasMany Comment via OrderId
  declare comments?: Comment[];
  declare getComments: HasManyGetAssociationsMixin<Comment>;
  declare setComments: HasManySetAssociationsMixin<Comment, Comment['id']>;
  declare addComment: HasManyAddAssociationMixin<Comment, Comment['id']>;
  declare addComments: HasManyAddAssociationsMixin<Comment, Comment['id']>;
  declare createComment: HasManyCreateAssociationMixin<Comment>;
  declare removeComment: HasManyRemoveAssociationMixin<Comment, Comment['id']>;
  declare removeComments: HasManyRemoveAssociationsMixin<Comment, Comment['id']>;
  declare hasComment: HasManyHasAssociationMixin<Comment, Comment['id']>;
  declare hasComments: HasManyHasAssociationsMixin<Comment, Comment['id']>;
  declare countComments: HasManyCountAssociationsMixin;

  // Order hasMany Transaction via OrderId
  declare Transactions?: Transaction[];
  declare getTransactions: HasManyGetAssociationsMixin<Transaction>;
  declare setTransactions: HasManySetAssociationsMixin<Transaction, Transaction['id']>;
  declare addTransaction: HasManyAddAssociationMixin<Transaction, Transaction['id']>;
  declare addTransactions: HasManyAddAssociationsMixin<Transaction, Transaction['id']>;
  declare createTransaction: HasManyCreateAssociationMixin<Transaction>;
  declare removeTransaction: HasManyRemoveAssociationMixin<Transaction, Transaction['id']>;
  declare removeTransactions: HasManyRemoveAssociationsMixin<Transaction, Transaction['id']>;
  declare hasTransaction: HasManyHasAssociationMixin<Transaction, Transaction['id']>;
  declare hasTransactions: HasManyHasAssociationsMixin<Transaction, Transaction['id']>;
  declare countTransactions: HasManyCountAssociationsMixin;

  // Order belongsTo PaymentMethod via PaymentMethodId
  declare paymentMethod?: PaymentMethod;
  declare getPaymentMethod: BelongsToGetAssociationMixin<PaymentMethod>;
  // declare setPaymentMethod: BelongsToSetAssociationMixin<PaymentMethod, PaymentMethodId>;
  declare createPaymentMethod: BelongsToCreateAssociationMixin<PaymentMethod>;

  // Order belongsTo SubscriptionInterface via SubscriptionInterface['id']
  declare Subscription?: Subscription;
  declare getSubscription: BelongsToGetAssociationMixin<Subscription>;
  declare setSubscription: BelongsToSetAssociationMixin<Subscription, Subscription['id']>;
  declare createSubscription: BelongsToCreateAssociationMixin<Subscription>;

  // Order belongsTo Tier via TierId
  declare tier?: Tier;
  declare Tier?: Tier; // alternative but doesn't come from Sequelize
  declare getTier: BelongsToGetAssociationMixin<Tier>;
  declare setTier: BelongsToSetAssociationMixin<Tier, Tier['id']>;
  declare createTier: BelongsToCreateAssociationMixin<Tier>;

  // Order belongsTo User via CreatedByUserId
  declare createdByUser?: User;
  declare getCreatedByUser: BelongsToGetAssociationMixin<User>;
  declare setCreatedByUser: BelongsToSetAssociationMixin<User, User['id']>;
  declare createCreatedByUser: BelongsToCreateAssociationMixin<User>;

  // Class methods
  declare getOrCreateMembers: () => Promise<[Member, Member]>;
  declare getUser: () => Promise<User | undefined>;
  declare getSubscriptionForUser: (user: User) => Promise<Subscription | null> | null;
  declare markAsPaid: (user: User) => Promise<Order>;
  declare getTotalTransactions: () => Promise<number> | number;
  declare getUserForActivity: () => Promise<User | undefined>;
  declare validatePaymentMethod: (paymentMethod: PaymentMethod) => Promise<PaymentMethod>;
  declare populate: () => Promise<Order>;
  declare setPaymentMethod: (paymentMethodData: object) => Promise<Order>;
  /**
   * Similar to what we do in `lockExpense`, this locks an order by setting a special flag in `data`
   * to prevent concurrent processing of the same order. This is important because PayPal webhooks
   * can be received multiple times for the same event, and sales can be processed both in the webhook
   * and the direct API call (depending on PayPal's response).
   *
   * Locks have an expiration time (see `clearExpiredLocks`). Orders that are locked for more than the expiration
   * will be automatically unlocked by the system.
   *
   * @param callback - The function to be executed while the order is locked
   * @param options - Additional options
   * @param options.retries - Number of retries before giving up (default: 0)
   * @param options.retryDelay - Interval between retries in milliseconds (default: 500)
   */
  declare lock: <T>(callback: () => T, options?: { retries?: number; retryDelay?: number }) => Promise<void>;
  declare isLocked: () => boolean;
  declare createProcessedActivity: ({
    user,
    data,
    UserTokenId,
  }: {
    user?: User | null;
    data?: Record<string, unknown>;
    UserTokenId?: number | undefined;
  }) => Promise<Activity>;

  declare createResumeActivity: (user: User, params: { UserTokenId?: number }) => Promise<void>;
  declare markSimilarPausedOrdersAsCancelled: () => Promise<void>;

  // Getter Methods
  declare info?: Partial<Order>;

  // Instance Methods

  async markAsExpired(user: User) {
    const fromAccount = this.fromCollective || (await this.getFromCollective());
    const toAccount = this.collective || (await this.getCollective());
    const host = toAccount?.HostCollectiveId ? toAccount?.host || (await toAccount.getHostCollective()) : null;
    const tier = this.tier || (await this.getTier());

    await models.Activity.create({
      type: ActivityTypes.ORDER_PENDING_EXPIRED,
      UserId: user?.id,
      CollectiveId: toAccount?.id,
      FromCollectiveId: this.FromCollectiveId,
      OrderId: this.id,
      HostCollectiveId: host?.id,
      data: {
        order: this.info,
        fromAccountInfo: this.data?.fromAccountInfo,
        fromCollective: fromAccount.info,
        host: host ? host.info : null,
        toCollective: toAccount?.info,
        tierName: tier?.name,
      },
    });

    return this.update({ status: OrderStatus.EXPIRED });
  }

  // Static Methods

  static generateDescription(collective: Collective, amount: number | undefined, interval: string, tier: Tier): string {
    const tierNameInfo = tier?.name ? ` (${tier.name})` : '';
    if (interval) {
      return `${capitalize(interval)}ly financial contribution to ${collective.name}${tierNameInfo}`;
    } else {
      const isRegistration = tier?.type === TierType.TICKET;
      return `${isRegistration ? 'Registration' : 'Financial contribution'} to ${collective.name}${tierNameInfo}`;
    }
  }

  static isValidPausedBy(pausedBy: string): pausedBy is NonNullable<Order['data']['pausedBy']> {
    return ['HOST', 'PLATFORM', 'USER', 'COLLECTIVE'].includes(pausedBy);
  }

  static countActiveRecurringForPaymentService({
    service,
    HostCollectiveId,
  }: {
    service: PAYMENT_METHOD_SERVICE | `${PAYMENT_METHOD_SERVICE}`;
    HostCollectiveId: number;
  }) {
    return models.Order.count({
      where: {
        status: { [Op.or]: [OrderStatus.ACTIVE, OrderStatus.ERROR] },
        SubscriptionId: { [Op.not]: null },
      },
      include: [
        { model: models.Subscription, where: { isActive: true }, required: true },
        { where: { service }, association: 'paymentMethod', required: true },
        {
          where: { HostCollectiveId, isActive: true, approvedAt: { [Op.not]: null } },
          association: 'collective',
          required: true,
        },
      ],
    });
  }

  /**
   * Clear all lock that timed out (for example, if the server crashed while processing an order).
   * Also record the deadlocks in the order's data.
   */
  static clearExpiredLocks() {
    return sequelize.query(
      `
      UPDATE "Orders"
      SET data = data
        - 'lockedAt'
        || JSONB_BUILD_OBJECT('deadlocks', COALESCE(data -> 'deadlocks', '[]'::JSONB) || TO_JSONB(ARRAY[data ->> 'lockedAt']))
      WHERE data -> 'lockedAt' IS NOT NULL
      AND (data ->> 'lockedAt')::TIMESTAMP < NOW() - INTERVAL '30 minutes'
      AND "deletedAt" IS NULL
    `,
      {
        type: QueryTypes.UPDATE,
      },
    );
  }

  /**
   * Update the status of all non-transferable active orders **to** the given collective (and, optionally, its
   * children). `PAUSED` orders are left untouched so that they stay resumable (e.g. under a new host).
   *
   * The only type of contributions that can be transferred are non-Stripe Connect credit card subscriptions.
   * In the future, we could add support for recurring contributions between children and parent collectives.
   *
   * Note: the linked subscriptions will be cancelled in `cron/10mn/00-handle-batch-subscriptions-update.ts`.
   */
  static async stopActiveSubscriptions(
    collectiveId: number,
    newStatus: OrderStatus.CANCELLED | OrderStatus.PAUSED,
    {
      messageForContributors = '',
      messageSource = 'PLATFORM',
      paymentProviderAction = 'CANCEL',
      transaction = undefined,
      createActivity = true,
      includeChildren = true,
      pausedByFreezeOfHostId = undefined,
    }: SubscriptionStatusChangeOptions & { includeChildren?: boolean } = {},
  ): Promise<void> {
    await updateOrdersSubscriptionStatus({ axis: 'toAccount', collectiveId, includeChildren }, newStatus, {
      messageForContributors,
      messageSource,
      paymentProviderAction,
      transaction,
      createActivity,
      pausedByFreezeOfHostId,
    });
  }

  /**
   * Cancel all recurring orders to the given tier, typically before deleting it. Unlike
   * {@link stopActiveSubscriptions}, `PAUSED` orders are cancelled too (a paused contribution to a deleted tier must
   * not stay resumable) and the approval status of the tier's collective is ignored.
   *
   * Note: the linked subscriptions will be cancelled in `cron/10mn/00-handle-batch-subscriptions-update.ts`.
   */
  static async stopActiveSubscriptionsForTier(
    tierId: number,
    {
      messageForContributors = '',
      messageSource = 'PLATFORM',
      transaction = undefined,
      createActivity = true,
    }: Omit<SubscriptionStatusChangeOptions, 'paymentProviderAction'> = {},
  ): Promise<void> {
    await updateOrdersSubscriptionStatus({ axis: 'tier', tierId }, OrderStatus.CANCELLED, {
      messageForContributors,
      messageSource,
      transaction,
      createActivity,
      includePausedOrders: true,
    });
  }

  /**
   * Update the status of all non-transferable recurring orders **made by** the given accounts. Used when an account
   * is archived or deleted: its outgoing contributions must stop too.
   *
   * Unlike {@link stopActiveSubscriptions}, this does not look at the receiving account at all: a contribution is
   * stopped because the contributor is gone, not because of the state of the collective it goes to. For the same
   * reason, `PAUSED` orders are stopped too: they must not stay resumable.
   *
   * Note: the linked subscriptions will be cancelled in `cron/10mn/00-handle-batch-subscriptions-update.ts`.
   */
  static async stopActiveSubscriptionsFromAccounts(
    fromAccountIds: number | number[],
    newStatus: OrderStatus.CANCELLED | OrderStatus.PAUSED,
    {
      messageForContributors = '',
      messageSource = 'PLATFORM',
      paymentProviderAction = 'CANCEL',
      transaction = undefined,
      createActivity = true,
    }: SubscriptionStatusChangeOptions = {},
  ): Promise<void> {
    const ids = Array.isArray(fromAccountIds) ? fromAccountIds : [fromAccountIds];
    if (!ids.length) {
      return;
    }

    await updateOrdersSubscriptionStatus({ axis: 'fromAccounts', fromAccountIds: ids }, newStatus, {
      messageForContributors,
      messageSource,
      paymentProviderAction,
      transaction,
      createActivity,
      includePausedOrders: true,
    });
  }

  /**
   * Schedule the reactivation of the orders paused by a freeze of `collectiveId` (and its children) by
   * `hostCollectiveId`. Orders paused for any other reason (by the contributor, by unhosting, by another host...)
   * are left untouched: only the contributor can resume them.
   */
  static async resumePausedSubscriptions(
    collectiveId: number,
    hostCollectiveId: number,
    {
      messageForContributors = '',
      messageSource = 'PLATFORM',
      transaction = undefined,
      createActivity = true,
      includeChildren = true,
    }: {
      messageForContributors?: string;
      messageSource?: 'PLATFORM' | 'COLLECTIVE' | 'HOST';
      transaction?: SequelizeTransaction;
      createActivity?: boolean;
      includeChildren?: boolean;
    } = {},
  ): Promise<void> {
    await sequelize.query(
      `
      UPDATE "Orders"
      SET
        "updatedAt" = NOW(),
        "data" = COALESCE("data", '{}'::JSONB) - 'needsAsyncDeactivation' - 'pausedByFreezeOfHostId' || JSONB_BUILD_OBJECT(
          'messageForContributors', :messageForContributors,
          'messageSource', :messageSource,
          'createStatusChangeActivity', :createActivity,
          'needsAsyncReactivation', TRUE
        )
      WHERE id IN (
        SELECT "Orders".id FROM "Orders"
        INNER JOIN "Subscriptions" ON "Subscriptions".id = "Orders"."SubscriptionId"
        INNER JOIN "Collectives" c ON c.id = "Orders"."CollectiveId"
        WHERE (c.id = :collectiveId OR (:includeChildren AND c."ParentCollectiveId" = :collectiveId))
        AND c."approvedAt" IS NOT NULL
        AND "Orders"."status" = 'PAUSED'
        AND "Orders"."data" ->> 'pausedBy' = 'HOST'
        AND ("Orders"."data" ->> 'pausedByFreezeOfHostId')::integer = :hostCollectiveId
        AND "Orders"."deletedAt" IS NULL
        AND ("Orders"."data" ->> 'needsAsyncReactivation')::boolean IS NOT TRUE
        AND "Subscriptions"."deletedAt" IS NULL
      )
    `,
      {
        type: QueryTypes.UPDATE,
        raw: true,
        transaction,
        replacements: {
          collectiveId,
          hostCollectiveId,
          createActivity,
          messageSource: messageSource || '',
          includeChildren,
          messageForContributors: messageForContributors
            ? sanitizeHTML(messageForContributors, optsSanitizeHtmlForSimplified)
            : '',
        },
      },
    );
  }
}

Order.init(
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

    CreatedByUserId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Users',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
    },

    // User|Organization|Collective that is author of this Order
    FromCollectiveId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Collectives',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: false,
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
    },

    quantity: {
      type: DataTypes.INTEGER,
      validate: {
        min: 1,
      },
    },

    currency: CustomDataTypes(DataTypes).currency,

    tags: {
      type: DataTypes.ARRAY(DataTypes.STRING),
      allowNull: true,
      validate: {
        validateTags,
      },
      set(tags: string[] | null) {
        this.setDataValue('tags', sanitizeTags(tags));
      },
    },

    totalAmount: {
      type: DataTypes.INTEGER, // Total amount of the order in cents
      validate: {
        min: 0,
      },
    },

    platformTipAmount: {
      type: DataTypes.INTEGER, // Total amount of the order in cents
      allowNull: true,
      defaultValue: null,
      validate: {
        min: 0,
      },
    },

    platformTipEligible: {
      type: DataTypes.BOOLEAN,
      allowNull: true,
      defaultValue: null,
    },

    taxAmount: {
      type: DataTypes.INTEGER,
      validate: {
        min: 0,
      },
    },

    description: DataTypes.STRING,

    publicMessage: {
      type: DataTypes.STRING,
    },

    SubscriptionId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Subscriptions',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
    },

    AccountingCategoryId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'AccountingCategories' },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    BalanceAccountingCategoryId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'AccountingCategories' },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    ManualPaymentProviderId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'ManualPaymentProviders' },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    PaymentMethodId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'PaymentMethods',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
    },

    processedAt: DataTypes.DATE,

    status: {
      type: DataTypes.STRING,
      defaultValue: OrderStatus.NEW,
      allowNull: false,
      validate: {
        isIn: {
          args: [Object.keys(OrderStatus)],
          msg: `Must be in ${Object.keys(OrderStatus)}`,
        },
      },
    },

    interval: {
      type: DataTypes.STRING,
      allowNull: true,
    },

    data: {
      type: DataTypes.JSONB,
      allowNull: true,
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

    getterMethods: {
      info() {
        return {
          id: this.id,
          publicId: this.publicId,
          type: get(this, 'collective.type') === 'EVENT' ? 'registration' : 'donation',
          CreatedByUserId: this.CreatedByUserId,
          TierId: this.TierId,
          FromCollectiveId: this.FromCollectiveId,
          CollectiveId: this.CollectiveId,
          currency: this.currency,
          quantity: this.quantity,
          interval: this.interval,
          totalAmount: this.totalAmount,
          taxAmount: this.taxAmount,
          // introducing 3 new values to clarify
          netAmount: this.totalAmount - this.platformTipAmount,
          platformTipAmount: this.platformTipAmount,
          chargeAmount: this.totalAmount,
          description: this.description,
          publicMessage: this.publicMessage,
          SubscriptionId: this.SubscriptionId,
          AccountingCategoryId: this.AccountingCategoryId,
          createdAt: this.createdAt,
          updatedAt: this.updatedAt,
          processedAt: this.processedAt,
          isGuest: Boolean(this.data?.isGuest),
          tags: this.tags,
        };
      },
    },

    hooks: {
      beforeSave: order => {
        if ((order.taxAmount || 0) + (order.platformTipAmount || 0) > order.totalAmount) {
          throw new Error('Invalid contribution amount: Taxes and platform tip cannot exceed the total amount');
        }
      },
    },
  },
);

/**
 * Instance Methods
 */

// total Transactions over time for this order
Order.prototype.getTotalTransactions = function () {
  if (!this.SubscriptionId) {
    return this.totalAmount;
  }
  return Transaction.sum('amount', {
    where: {
      OrderId: this.id,
      type: TransactionTypes.CREDIT,
    },
  });
};

/**
 * This will either create a new payment method or fetch an existing one
 * in which case, this will also make sure that the user can actually use it
 * (need to be a member of admin of the collective if there is a monthlyLimitPerUser or an admin if no limit)
 */
Order.prototype.setPaymentMethod = function (paymentMethodData) {
  debug('setPaymentMethod', paymentMethodData);
  return this.getUser() // remote user (logged in user) that created the order
    .then(user => PaymentMethod.getOrCreate(user, paymentMethodData))
    .then(pm => this.validatePaymentMethod(pm))
    .then(pm => {
      this.paymentMethod = pm;
      this.PaymentMethodId = pm.id;
      return this.save();
    })
    .then(() => this);
};

/**
 * Validates the payment method for the current order
 * Makes sure that the user can use this payment method for such order
 */
Order.prototype.validatePaymentMethod = function (paymentMethod) {
  debug('validatePaymentMethod', paymentMethod.dataValues, 'this.user', this.CreatedByUserId);
  return paymentMethod.canBeUsedForOrder(this, this.createdByUser).then(canBeUsedForOrder => {
    if (canBeUsedForOrder) {
      return paymentMethod;
    } else {
      return null;
    }
  });
};

/**
 * Get or create the membership(s) related to this order, including the one related to the
 * platform tip.
 */
Order.prototype.getOrCreateMembers = async function () {
  // Preload data
  this.collective = this.collective || (await this.getCollective());
  this.fromCollective = this.fromCollective || (await this.getFromCollective());

  // Ignore if the order is from a children collective
  if (this.fromCollective?.ParentCollectiveId === this.collective.id) {
    return;
  }

  let tier;
  if (this.TierId) {
    tier = await this.getTier();
  }
  // Register user as collective backer or an attendee (for events)
  const member = await this.collective.findOrAddUserWithRole(
    { id: this.CreatedByUserId, CollectiveId: this.FromCollectiveId },
    tier?.type === TierType.TICKET ? roles.ATTENDEE : roles.BACKER,
    { TierId: this.TierId },
    { order: this },
  );

  // Register user as backer of Open Collective, unless the tip is recorded on the host's own platform-tips account
  let platformTipMember;
  const host = this.platformTipAmount
    ? await this.collective.getHostCollective({ returnEvenIfNotApproved: true })
    : null;
  if (this.platformTipAmount && !host?.hasNewPlatformTipsLedger()) {
    const platform = await Collective.findByPk(PlatformConstants.PlatformCollectiveId);
    platformTipMember = await platform!.findOrAddUserWithRole(
      { id: this.CreatedByUserId, CollectiveId: this.FromCollectiveId },
      roles.BACKER,
      {},
      { skipActivity: true },
    );
  }

  return [member as Member, platformTipMember as Member];
};

Order.prototype.markAsPaid = async function (user) {
  this.paymentMethod = {
    service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
    type: PAYMENT_METHOD_TYPE.MANUAL,
    paid: true,
  } as unknown as PaymentMethod;

  await executeOrder(user, this);
  return this;
};

Order.prototype.getUser = function () {
  if (this.createdByUser) {
    return Promise.resolve(this.createdByUser);
  }
  return User.findByPk(this.CreatedByUserId).then(user => {
    this.createdByUser = user;
    debug('getUser', user!.dataValues);
    return user!.populateRoles();
  });
};

// For legacy purpose, we want to get a single user that we will use for:
// - authentication with the PDF service
// - constructing notification/activity objects
// We can't rely on createdByUser because they have moved out of the Organization, Collective, etc ...
Order.prototype.getUserForActivity = async function () {
  if (!this.fromCollective) {
    this.fromCollective = await this.getFromCollective();
  }

  if (this.fromCollective.type !== 'USER') {
    const admins = await this.fromCollective.getAdmins();
    if (admins.length > 0) {
      const firstAdminUser = await admins[0].getUser();
      if (firstAdminUser) {
        return firstAdminUser;
      }
    }
  }

  if (!this.createdByUser) {
    this.createdByUser = await this.getUser();
  }

  return this.createdByUser;
};

Order.prototype.createProcessedActivity = async function ({
  user = null,
  data = undefined,
  UserTokenId = undefined,
} = {}) {
  const collective = this.collective || (await this.getCollective());
  const HostCollectiveId = collective.HostCollectiveId;
  return Activity.create({
    type: ActivityTypes.ORDER_PROCESSED,
    UserId: user?.id,
    UserTokenId,
    FromCollectiveId: this.FromCollectiveId,
    OrderId: this.id,
    CollectiveId: this.CollectiveId,
    HostCollectiveId,
    data: {
      order: this.info,
      ...data,
    },
  });
};

/**
 * Populate all the foreign keys if necessary
 * (order.fromCollective, order.collective, order.createdByUser, order.tier)
 * @param {*} order
 */
Order.prototype.populate = function (
  foreignKeys = ['FromCollectiveId', 'CollectiveId', 'CreatedByUserId', 'TierId', 'PaymentMethodId'],
) {
  return Promise.all(
    foreignKeys.map(fk => {
      const self = this as unknown as Record<string, unknown>;
      const attribute = (fk.substr(0, 1).toLowerCase() + fk.substr(1)).replace(/Id$/, '');
      const model = fk.replace(/(from|to|createdby)/i, '').replace(/Id$/, '');
      const promise = () => {
        if (self[attribute]) {
          return Promise.resolve(self[attribute]);
        }
        if (!self[fk]) {
          return Promise.resolve(null);
        }
        return models[model].findByPk(self[fk] as number);
      };
      return promise().then(obj => {
        self[attribute] = obj;
      });
    }),
  ).then(() => this);
};

Order.prototype.getSubscriptionForUser = function (user) {
  if (!this.SubscriptionId) {
    return null;
  }
  return user.populateRoles().then(() => {
    // this check is necessary to cover organizations as well as user collective
    if (user.isAdmin(this.FromCollectiveId)) {
      return this.getSubscription();
    } else {
      return null;
    }
  });
};

Order.prototype.lock = async function (callback, { retries = 0, retryDelay = 500 } = {}): Promise<void> {
  // Reload the order and mark it as locked
  const success = await sequelize.transaction(async sqlTransaction => {
    const orderToLock = await Order.findByPk(this.id, { transaction: sqlTransaction, lock: true });
    if (!orderToLock) {
      throw new Error('Order not found'); // Not supposed to happen, just in case we try to lock a deleted order
    } else if (orderToLock.isLocked()) {
      return false;
    } else {
      await orderToLock.update(
        { data: { ...orderToLock.data, lockedAt: new Date() } },
        { transaction: sqlTransaction },
      );
      return true;
    }
  });

  // If the order is already locked, we retry
  if (!success) {
    if (retries <= 0) {
      throw new OrderLockedError();
    } else {
      await sleep(retryDelay);
      return this.lock(callback, { retries: retries - 1, retryDelay });
    }
  }

  // Call the callback
  try {
    await callback();
  } finally {
    // Unlock order
    await sequelize.query(`UPDATE "Orders" SET data = data - 'lockedAt' WHERE id = :orderId`, {
      replacements: { orderId: this.id },
    });

    // Drop the lock flag from this instance too (the callback may have reloaded it), so that saving it later does not
    // lock the order again. Previous values are updated as well, to leave the changed fields as they are.
    for (const values of [this.dataValues, this['_previousDataValues']]) {
      if (values?.data?.lockedAt) {
        values.data = omit(values.data, ['lockedAt']);
      }
    }
  }
};

Order.prototype.isLocked = function (): boolean {
  return Boolean(this.data?.lockedAt);
};

/**
 * This method is used to unpause an order and generate the corresponding activity.
 *
 * @param user - The user who is unpausing the order
 */
Order.prototype.createResumeActivity = async function (user: User, { UserTokenId = undefined } = {}): Promise<void> {
  const collective = this.collective || (await this.getCollective());
  const HostCollectiveId = collective.HostCollectiveId;
  await Activity.create({
    type: ActivityTypes.SUBSCRIPTION_RESUMED,
    UserId: user.id,
    UserTokenId,
    FromCollectiveId: this.FromCollectiveId,
    OrderId: this.id,
    CollectiveId: this.CollectiveId,
    HostCollectiveId,
    data: {
      order: this.info,
      collective: collective.info,
      user: user.info,
    },
  });
};

/**
 * Marks all other paused orders from the same fromCollective/collective as cancelled.
 */
Order.prototype.markSimilarPausedOrdersAsCancelled = async function (): Promise<void> {
  await models.Order.update(
    { status: OrderStatus.CANCELLED },
    {
      where: {
        id: { [Op.not]: this.id },
        FromCollectiveId: this.FromCollectiveId,
        CollectiveId: this.CollectiveId,
        status: OrderStatus.PAUSED,
      },
    },
  );
};

Temporal(Order, sequelize);

export default Order;
