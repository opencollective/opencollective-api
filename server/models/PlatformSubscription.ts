import DataLoader from 'dataloader';
import { keyBy, round, sum, uniq } from 'lodash';
import moment from 'moment';
import {
  BelongsToGetAssociationMixin,
  CreationOptional,
  DataTypes,
  ForeignKey,
  InferAttributes,
  InferCreationAttributes,
  Model,
  NonAttribute,
  Op,
  QueryTypes,
  Range,
  Transaction as SequelizeTransaction,
} from 'sequelize';

import ActivityTypes from '../constants/activities';
import { SupportedCurrency } from '../constants/currencies';
import { ENGINEERING_DOMAINS } from '../constants/engineering-domains';
import ExpenseType from '../constants/expense-type';
import FEATURE from '../constants/feature';
import { PAYMENT_METHOD_SERVICE } from '../constants/paymentMethods';
import { PlatformSubscriptionPlan, PlatformSubscriptionTiers, PlatformSubscriptionTierTypes } from '../constants/plans';
import { sortResultsSimple } from '../graphql/loaders/helpers';
import { convertToCurrency, roundCentsAmount } from '../lib/currency';
import { chargeExpense, getPreferredPlatformPayout } from '../lib/platform-subscriptions';
import { reportErrorToSentry } from '../lib/sentry';
import sequelize from '../lib/sequelize';
import Temporal from '../lib/sequelize-temporal';

import Activity from './Activity';
import Collective from './Collective';
import User from './User';
import models from '.';

export type Billing = {
  collectiveId: number;
  additional: {
    utilization: PeriodUtilization;
    amounts: PeriodUtilization;
    total: number;
  };
  base: {
    subscriptions: { title: string; amount: number; startDate: Date; endDate: Date }[];
    total: number;
  };
  crowdfunding: {
    /** Crowdfunding contributions subject to the fee during the period, in USD cents */
    totalAmount: number;
    /** The fee percentage applied, from the plan's pricing */
    feePercent: number;
    /** The resulting fee, in USD cents */
    fee: number;
  };
  totalAmount: number;
  billingPeriod: BillingPeriod;
  subscriptions: PlatformSubscription[];
  utilization: PeriodUtilization;
  dueDate: Date;
};

export enum BillingMonth {
  JANUARY = 0,
  FEBRUARY = 1,
  MARCH = 2,
  APRIL = 3,
  MAY = 4,
  JUNE = 5,
  JULY = 6,
  AUGUST = 7,
  SEPTEMBER = 8,
  OCTOBER = 9,
  NOVEMBER = 10,
  DECEMBER = 11,
}

export type BillingPeriod = {
  month: BillingMonth;
  year: number;
};

export enum UtilizationType {
  ACTIVE_COLLECTIVES = 'activeCollectives',
  EXPENSES_PAID = 'expensesPaid',
}

const UtilizationTypeToIncludedPlanKeyMap: Record<UtilizationType, keyof PlatformSubscriptionPlan['pricing']> = {
  [UtilizationType.ACTIVE_COLLECTIVES]: 'includedCollectives',
  [UtilizationType.EXPENSES_PAID]: 'includedExpensesPerMonth',
};

const UtilizationTypeToPricePlanKeyMap: Record<UtilizationType, keyof PlatformSubscriptionPlan['pricing']> = {
  [UtilizationType.ACTIVE_COLLECTIVES]: 'pricePerAdditionalCollective',
  [UtilizationType.EXPENSES_PAID]: 'pricePerAdditionalExpense',
};

export type PeriodUtilization = Record<UtilizationType, number>;

/**
 * True if `next` is a downgrade relative to `prev`.
 */
function getPlanChangeType(
  prev: Partial<Pick<PlatformSubscriptionPlan, 'type' | 'basePlanId' | 'id'>>,
  next: Partial<Pick<PlatformSubscriptionPlan, 'type' | 'basePlanId' | 'id'>>,
): 'DOWNGRADE' | 'UPGRADE' | 'CUSTOM' | 'NO_CHANGE' {
  // Try with the plan type first (Free/Basic/Pro)
  const PLAN_TYPE_ORDER: Record<PlatformSubscriptionTierTypes, number> = { Discover: 0, Basic: 1, Pro: 2 };
  const typePrev = prev.type !== undefined ? PLAN_TYPE_ORDER[prev.type] : undefined;
  const typeNext = next.type !== undefined ? PLAN_TYPE_ORDER[next.type] : undefined;
  if (typePrev !== undefined && typeNext !== undefined && typePrev !== typeNext) {
    return typeNext < typePrev ? 'DOWNGRADE' : 'UPGRADE';
  }

  // Otherwise, use the rank in the plans list (based on plan ID)
  const getTierKey = (plan: Partial<Pick<PlatformSubscriptionPlan, 'basePlanId' | 'id'>>) => plan.basePlanId ?? plan.id;
  const indexPrev = PlatformSubscriptionTiers.findIndex(t => t.id === getTierKey(prev));
  const indexNext = PlatformSubscriptionTiers.findIndex(t => t.id === getTierKey(next));
  if (indexPrev !== -1 && indexNext !== -1) {
    return indexPrev === indexNext ? 'NO_CHANGE' : indexNext < indexPrev ? 'DOWNGRADE' : 'UPGRADE';
  }

  // Can't tell for sure as at least one of the plans is custom
  return 'CUSTOM';
}

type EffectiveBillingEntry = { sub: PlatformSubscription; effectiveStart: Date };

/**
 * Given a list of subscriptions active during a billing period (sorted newest first),
 * consolidates them by absorbing any subscription whose tier was downgraded into the lower tier.
 *
 * This ensures that when a customer downgrades mid-period, the lower rate applies for
 * the entire prior portion, not just from the downgrade date forward. It also handles
 * chains (e.g. Basic→Pro→Discover results in a single Discover entry covering everything).
 *
 * Also consolidates same-level subscriptions (e.g. Basic→Basic) into a single entry.
 */
export function consolidateSubscriptionsForBillingPeriod(
  subscriptions: PlatformSubscription[],
  billingPeriod: BillingPeriod,
): EffectiveBillingEntry[] {
  return subscriptions.reduce<EffectiveBillingEntry[]>((result, olderSubscription) => {
    const [subStart] = olderSubscription.overlapWith(billingPeriod);

    if (result.length > 0) {
      const newerSubscription = result[result.length - 1].sub; // Subscriptions are ordered newest first
      const changeType = getPlanChangeType(olderSubscription.plan, newerSubscription.plan);
      if (['DOWNGRADE', 'NO_CHANGE'].includes(changeType)) {
        result[result.length - 1].effectiveStart = subStart;
        return result;
      }
    }

    return [...result, { sub: olderSubscription, effectiveStart: subStart }];
  }, []);
}

class PlatformSubscription extends Model<
  InferAttributes<PlatformSubscription>,
  InferCreationAttributes<PlatformSubscription>
> {
  public static readonly tableName = 'PlatformSubscriptions' as const;

  declare id: CreationOptional<number>;
  declare CollectiveId: ForeignKey<Collective['id']>;
  declare plan: CreationOptional<Partial<PlatformSubscriptionPlan>>;
  declare period: Range<Date>;
  declare featureProvisioningStatus: CreationOptional<'PENDING' | 'PROVISIONED' | 'DEPROVISIONED'>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt?: Date;

  declare collective?: NonAttribute<Collective>;
  declare getCollective: BelongsToGetAssociationMixin<Collective>;

  get start(): NonAttribute<Range<Date>[0]> {
    return this.period[0];
  }

  get end(): NonAttribute<Range<Date>[1]> {
    return this.period[1];
  }

  /**
   * Returns start date (inclusive)
   */
  get startDate(): NonAttribute<Date> {
    return PlatformSubscription.periodStartDate(this.period);
  }

  /**
   * Returns end date (inclusive) if set
   */
  get endDate(): NonAttribute<Date | null> {
    return PlatformSubscription.periodEndDate(this.period);
  }

  get isCurrent(): NonAttribute<boolean> {
    if (this.endDate === null) {
      return true;
    }

    const now = moment.utc();
    return now.isSameOrBefore(this.endDate) && now.isSameOrAfter(this.startDate);
  }

  overlapWith(billingPeriod: BillingPeriod): [Date, Date] {
    const billingStart = PlatformSubscription.periodStartDate(
      PlatformSubscription.getBillingPeriodRange(billingPeriod),
    );
    // The billing period range always has a finite end
    const billingEnd = PlatformSubscription.periodEndDate(PlatformSubscription.getBillingPeriodRange(billingPeriod))!;

    let subBillingStart = billingStart;
    if (moment.utc(this.startDate).isAfter(billingStart)) {
      subBillingStart = this.startDate;
    }
    let subBillingEnd = billingEnd;
    if (moment.utc(this.endDate).isBefore(billingEnd)) {
      // `isBefore` is false for a null (open-ended) end date
      subBillingEnd = this.endDate!;
    }

    return [subBillingStart, subBillingEnd];
  }

  async terminate({
    date = moment.utc().toDate(),
    transaction = undefined,
    inclusive = false,
  }: {
    date?: Date;
    inclusive?: boolean;
    transaction?: SequelizeTransaction;
  }): Promise<void> {
    const dayStart = moment.utc(date).startOf('day');
    const subStart = moment.utc(this.startDate);

    // When terminating a subscription on the same day (or in the future), we destroy it directly
    if (subStart.isSameOrAfter(dayStart)) {
      await this.destroy({ transaction });
    } else {
      // Periods are aligned to day boundaries (see `createSubscription`): terminate at the start of
      // the day so that a subscription created later the same day doesn't overlap this one.
      await this.update({ period: [this.start, { value: dayStart.toDate(), inclusive }] }, { transaction });
    }
  }

  get info(): NonAttribute<
    Pick<PlatformSubscription, 'id' | 'plan' | 'period' | 'CollectiveId' | 'createdAt' | 'updatedAt'>
  > {
    return {
      id: this.id,
      plan: this.plan,
      period: this.period,
      CollectiveId: this.CollectiveId,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }

  /**
   * The hosts billed together on `collectiveId`'s bill: itself, plus the hosts whose subscription in
   * this billing period points to it with `plan.billedToCollectiveId` (e.g. an organization running
   * one host per currency).
   */
  static async getBilledHostIds(collectiveId: number, billingPeriod: BillingPeriod): Promise<number[]> {
    const billingRangeArg = PlatformSubscription.rangeLiteral(
      PlatformSubscription.getBillingPeriodRange(billingPeriod),
    );
    const rows: { CollectiveId: number }[] = await sequelize.query(
      `
      SELECT DISTINCT "CollectiveId"
      FROM "PlatformSubscriptions"
      WHERE ("plan"->>'billedToCollectiveId')::integer = :collectiveId
      AND "period" && ${billingRangeArg}
      AND "deletedAt" IS NULL
    `,
      { type: QueryTypes.SELECT, raw: true, replacements: { collectiveId } },
    );

    return [collectiveId, ...rows.map(row => row.CollectiveId)];
  }

  /**
   * The collectives that may have a non-zero bill for the billing period, to avoid calculating the bill
   * of every free subscription without activity. A bill is non-zero only with a base price, or with a
   * transaction or a paid expense on one of the billed hosts: activity on a host linked with
   * `plan.billedToCollectiveId` selects the collective it is billed to, never the linked host itself,
   * whose activity is already on that bill.
   */
  static async getBillableCollectiveIds(billingPeriod: BillingPeriod): Promise<number[]> {
    const billingRange = PlatformSubscription.getBillingPeriodRange(billingPeriod);
    const rows: { id: number }[] = await sequelize.query(
      `
      SELECT DISTINCT v.id
      FROM "PlatformSubscriptions" s
      CROSS JOIN LATERAL (VALUES (COALESCE((s."plan"->>'billedToCollectiveId')::integer, s."CollectiveId"))) AS v(id)
      WHERE s."period" && ${PlatformSubscription.rangeLiteral(billingRange)}
      AND s."deletedAt" IS NULL
      AND (
        COALESCE((s."plan"->'pricing'->>'pricePerMonth')::integer, 0) > 0
        OR EXISTS (
          SELECT 1 FROM "Transactions" t
          WHERE t."HostCollectiveId" = s."CollectiveId"
          AND t."createdAt" BETWEEN :startDate AND :endDate
          AND t."deletedAt" IS NULL
        )
        OR EXISTS (
          SELECT 1 FROM "Activities" a
          WHERE a."HostCollectiveId" = s."CollectiveId"
          AND a."type" = 'collective.expense.paid'
          AND a."createdAt" BETWEEN :startDate AND :endDate
        )
      )
      ORDER BY v.id
    `,
      {
        type: QueryTypes.SELECT,
        raw: true,
        replacements: {
          startDate: PlatformSubscription.periodStartDate(billingRange),
          endDate: PlatformSubscription.periodEndDate(billingRange),
        },
      },
    );

    return rows.map(row => row.id);
  }

  static async calculateUtilization(collectiveId: number, billingPeriod: BillingPeriod): Promise<PeriodUtilization> {
    const billingRange = PlatformSubscription.getBillingPeriodRange(billingPeriod);
    const billingRangeArg = PlatformSubscription.rangeLiteral(billingRange);
    const hostIds = await PlatformSubscription.getBilledHostIds(collectiveId, billingPeriod);

    const { activeCollectives }: { activeCollectives: number } = await sequelize.query(
      `
      SELECT COUNT(DISTINCT(COALESCE(c."ParentCollectiveId", c.id))) "activeCollectives"
      FROM "Transactions" t
      JOIN "Collectives" c on c.id = t."CollectiveId"
      WHERE
      t."HostCollectiveId" IN (:hostIds)
      AND COALESCE(c."ParentCollectiveId", c.id) NOT IN (:hostIds)
      AND t."createdAt" <@ ${billingRangeArg}
      AND t."deletedAt" IS NULL
    `,
      {
        type: QueryTypes.SELECT,
        raw: true,
        plain: true,
        replacements: {
          hostIds,
        },
      },
    );

    const { expensesPaid }: { expensesPaid: number } = await sequelize.query(
      `
      SELECT COUNT(DISTINCT(a."ExpenseId")) "expensesPaid"
        FROM "Activities" a
        JOIN "Expenses" e ON e.id = a."ExpenseId"
        LEFT JOIN LATERAL (
          SELECT count(1) > 0 "previouslyPaid"
          FROM "Activities" "hist"
          WHERE hist."HostCollectiveId" IN (:hostIds)
          AND hist."ExpenseId" = a."ExpenseId"
          AND hist."type" = 'collective.expense.paid'
          AND tstzrange(NULL, hist."createdAt", '[]') << ${billingRangeArg}
          LIMIT 1
        ) as "hist" ON TRUE
        WHERE a."HostCollectiveId" IN (:hostIds)
        AND a."type" = 'collective.expense.paid'
        AND a."createdAt" <@ ${billingRangeArg}
        AND e."type" NOT IN (:excludedExpenseTypes)
        AND NOT "hist"."previouslyPaid"
    `,
      {
        type: QueryTypes.SELECT,
        raw: true,
        plain: true,
        replacements: {
          hostIds,
          excludedExpenseTypes: [ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING],
        },
      },
    );

    return {
      activeCollectives,
      expensesPaid,
    };
  }

  static currentBillingPeriod(): BillingPeriod {
    return {
      year: moment.utc().year(),
      month: moment.utc().month(),
    };
  }

  static async calculateBilling(collectiveId: number, billingPeriod: BillingPeriod): Promise<Billing> {
    const utilization = await PlatformSubscription.calculateUtilization(collectiveId, billingPeriod);
    const subscriptions = await PlatformSubscription.getSubscriptionsInBillingPeriod(collectiveId, billingPeriod);
    const dueDate = moment
      .utc(new Date(Date.UTC(billingPeriod.year, billingPeriod.month)))
      .add(1, 'month')
      .startOf('month')
      .toDate();

    if (subscriptions.length === 0) {
      return {
        collectiveId,
        base: {
          total: 0,
          subscriptions: [],
        },
        additional: {
          utilization: Object.fromEntries(Object.entries(utilization).map(([k]) => [k, 0])) as PeriodUtilization,
          total: 0,
          amounts: Object.fromEntries(Object.entries(utilization).map(([k]) => [k, 0])) as PeriodUtilization,
        },
        crowdfunding: { totalAmount: 0, feePercent: 0, fee: 0 },
        totalAmount: 0,
        billingPeriod,
        subscriptions,
        utilization,
        dueDate,
      };
    }

    const lastActiveSubscription = subscriptions[0];
    const plan = lastActiveSubscription.plan;

    const additionalUtilization = Object.fromEntries(
      Object.keys(utilization).map(utilizationType => [
        utilizationType,
        Math.max(
          0,
          utilization[utilizationType] - (plan.pricing?.[UtilizationTypeToIncludedPlanKeyMap[utilizationType]] ?? 0),
        ),
      ]),
    ) as PeriodUtilization;

    const additionalUtilizationAmounts = Object.fromEntries(
      Object.entries(additionalUtilization).map(([utilizationType, additionalCount]) => [
        utilizationType,
        additionalCount * (plan.pricing?.[UtilizationTypeToPricePlanKeyMap[utilizationType]] ?? 0),
      ]),
    ) as PeriodUtilization;

    const additionalTotal = Object.entries(additionalUtilizationAmounts).reduce((acc, [, amount]) => acc + amount, 0);

    // Crowdfunding fee: opt-in, only charged to plans that explicitly set `crowdfundingFeePercent`,
    // whatever their platform tips setting. It applies to crowdfunding contributions. Only
    // contributions that were not subject to platform tips are counted (see
    // `sumCrowdfundingContributions`), so hybrid periods (mid-month plan switch, older recurring
    // contributions still carrying a tip) are not double charged. The sum is also bounded to the
    // days each subscription charging the fee was active: contributions received before the subscription
    // started may already be charged as legacy Platform Share (see `cron/monthly/host-settlement`).
    // Refunds only count against the contribution they reverse, when recorded before the end of the
    // billing period: later refunds never change a bill.
    const crowdfunding: Billing['crowdfunding'] = { totalAmount: 0, feePercent: 0, fee: 0 };
    const feeSubscriptions = subscriptions.filter(sub => (sub.plan.pricing?.crowdfundingFeePercent ?? 0) > 0);
    if (feeSubscriptions.length > 0) {
      // A single FX date for the whole bill: the end of the billing period (capped to today for the
      // current period), so that recomputing a past bill gives the same amounts
      const billingPeriodEnd = PlatformSubscription.periodEndDate(
        PlatformSubscription.getBillingPeriodRange(billingPeriod),
      )!;
      const hostIds = await PlatformSubscription.getBilledHostIds(collectiveId, billingPeriod);
      const fxDate = moment.min(moment.utc(billingPeriodEnd), moment.utc()).toDate();
      // Each subscription window is charged at its own plan's rate
      const feePercents: number[] = [];
      let amount = 0;
      let fee = 0;
      for (const sub of feeSubscriptions) {
        // Set and positive, see `feeSubscriptions`
        const feePercent = sub.plan.pricing!.crowdfundingFeePercent!;
        const [subBillingStart, subBillingEnd] = sub.overlapWith(billingPeriod);
        const subAmount = await PlatformSubscription.sumCrowdfundingContributions(
          collectiveId,
          subBillingStart,
          subBillingEnd,
          { refundedBefore: billingPeriodEnd, fxDate, hostIds },
        );
        feePercents.push(feePercent);
        amount += subAmount;
        fee += (subAmount * feePercent) / 100;
      }

      if (feePercents.length > 0) {
        crowdfunding.totalAmount = amount;
        crowdfunding.fee = roundCentsAmount(fee, 'USD');
        // When the rate changed during the period, report the effective rate so that it matches the fee
        crowdfunding.feePercent =
          uniq(feePercents).length === 1 || !crowdfunding.totalAmount
            ? feePercents[0]
            : round((crowdfunding.fee * 100) / crowdfunding.totalAmount, 2);
      }
    }

    // Consolidate subscriptions so that any mid-period downgrade causes the cheaper plan to
    // cover the higher-tier plan's portion too (no pro-rata charge for the higher tier).
    const effectiveBillingEntries = consolidateSubscriptionsForBillingPeriod(subscriptions, billingPeriod);

    // Pro-rate the base price for each effective subscription, using potentially extended start dates
    const billingPeriodRange = PlatformSubscription.getBillingPeriodRange(billingPeriod);
    const billingPeriodStart = PlatformSubscription.periodStartDate(billingPeriodRange);
    const billingPeriodEnd = PlatformSubscription.periodEndDate(billingPeriodRange);
    const totalBillingSeconds = moment.utc(billingPeriodEnd).diff(billingPeriodStart, 'seconds');

    const subscriptionValues: Billing['base']['subscriptions'] = effectiveBillingEntries.map(
      ({ sub, effectiveStart }) => {
        const [, subBillingEnd] = sub.overlapWith(billingPeriod);
        const subSeconds = moment.utc(subBillingEnd).diff(effectiveStart, 'seconds');
        const basePrice = sub.plan.pricing?.pricePerMonth ?? 0;
        return {
          title: sub.plan.title,
          startDate: effectiveStart,
          endDate: subBillingEnd,
          amount: roundCentsAmount(basePrice * (subSeconds / totalBillingSeconds), 'USD'),
        };
      },
    );
    const baseTotal = subscriptionValues.reduce((acc, sub) => acc + sub.amount, 0);

    const totalAmount = baseTotal + additionalTotal + crowdfunding.fee;

    return {
      collectiveId,
      base: {
        total: baseTotal,
        subscriptions: subscriptionValues,
      },
      additional: {
        utilization: additionalUtilization,
        amounts: additionalUtilizationAmounts,
        total: additionalTotal,
      },
      crowdfunding,
      totalAmount: totalAmount,
      billingPeriod,
      subscriptions,
      utilization,
      dueDate,
    };
  }

  /**
   * Sums crowdfunding contributions (Stripe, PayPal and contributor-initiated bank transfers)
   * received by the collectives hosted by `collectiveId` between `startDate` and `endDate`
   * (inclusive), less the amount refunded before `refundedBefore`. Only contributions whose order was
   * not subject to platform tips are counted, so host-created pending contributions (expected
   * funds) and added funds never count while orders still carrying a tip are not double charged.
   * Legacy orders created before `platformTipEligible` existed (NULL) count, unless they carry a tip.
   * Returns the total in USD cents, converted with the FX rates of `fxDate`.
   */
  static async sumCrowdfundingContributions(
    collectiveId: number,
    startDate: Date,
    endDate: Date,
    { refundedBefore, fxDate, hostIds = [collectiveId] }: { refundedBefore: Date; fxDate: Date; hostIds?: number[] },
  ): Promise<number> {
    const rows: { currency: SupportedCurrency; amount: string }[] = await sequelize.query(
      `
      SELECT
        t."hostCurrency" AS "currency",
        SUM(t."amountInHostCurrency" + COALESCE(r."amountInHostCurrency", 0)) AS "amount"
      FROM "Transactions" t
      INNER JOIN "Orders" o ON o.id = t."OrderId"
      LEFT JOIN "PaymentMethods" pm ON pm.id = t."PaymentMethodId"
      LEFT JOIN "Transactions" r
        ON r.id = t."RefundTransactionId" AND r."deletedAt" IS NULL AND r."createdAt" <= :refundedBefore
      WHERE t."HostCollectiveId" IN (:hostIds)
      AND t."kind" = 'CONTRIBUTION'
      AND t."type" = 'CREDIT'
      AND t."isRefund" IS NOT TRUE
      AND t."createdAt" BETWEEN :startDate AND :endDate
      AND t."deletedAt" IS NULL
      AND (pm."service" IN (:crowdfundingServices) OR o."ManualPaymentProviderId" IS NOT NULL)
      AND (
        o."platformTipEligible" IS FALSE
        OR (o."platformTipEligible" IS NULL AND COALESCE(o."platformTipAmount", 0) = 0)
      )
      GROUP BY t."hostCurrency"
    `,
      {
        type: QueryTypes.SELECT,
        raw: true,
        replacements: {
          hostIds,
          startDate,
          endDate,
          refundedBefore,
          crowdfundingServices: [PAYMENT_METHOD_SERVICE.STRIPE, PAYMENT_METHOD_SERVICE.PAYPAL],
        },
      },
    );

    const amounts = await Promise.all(
      rows.map(row => convertToCurrency(parseInt(row.amount, 10) || 0, row.currency, 'USD', fxDate)),
    );

    return roundCentsAmount(sum(amounts), 'USD');
  }

  static rangeLiteral(range: Range<Date>): string {
    const Range = new DataTypes['postgres'].RANGE(DataTypes.DATE);
    return `${Range.stringify(range, {})}::tstzrange`;
  }

  static getBillingPeriodRange(billingPeriod: BillingPeriod): Range<Date> {
    const start = {
      inclusive: true,
      value: moment.utc(Date.UTC(billingPeriod.year, billingPeriod.month)).startOf('month').toDate(),
    };

    const end = {
      inclusive: true,
      value: moment.utc(Date.UTC(billingPeriod.year, billingPeriod.month)).endOf('month').toDate(),
    };

    return [start, end];
  }

  static periodStartDate(period: Range<Date>): Date {
    const start = period[0]!;
    if (start.value === -Infinity || start.value === null) {
      return new Date(0);
    }

    if (start.inclusive) {
      return new Date(start.value);
    }

    if (typeof start.value === 'number') {
      return new Date(start.value + 1);
    }

    return new Date(start.value.getTime() + 1);
  }

  static periodEndDate(period: Range<Date>): Date | null {
    const end = period[1]!;
    if (end.value === Infinity || end.value === null) {
      return null;
    }

    if (end.inclusive) {
      return new Date(end.value);
    }

    if (typeof end.value === 'number') {
      return new Date(end.value - 1);
    }

    return new Date(end.value.getTime() - 1);
  }

  static getSubscriptionsInBillingPeriod(
    collectiveId: number,
    billingPeriod: BillingPeriod,
  ): Promise<PlatformSubscription[]> {
    return PlatformSubscription.findAll({
      where: {
        CollectiveId: collectiveId,
        period: {
          [Op.overlap]: PlatformSubscription.getBillingPeriodRange(billingPeriod),
        },
      },
      order: [[sequelize.literal('lower(period)'), 'desc']],
    });
  }

  static async createSubscription(
    collective: Collective,
    start: Date,
    plan: Partial<PlatformSubscriptionPlan>,
    user: User | null,
    opts?: {
      transaction?: SequelizeTransaction;
      UserTokenId?: number;
      previousPlan?: Partial<PlatformSubscriptionPlan>;
      notify?: boolean;
      isAutomaticMigration?: boolean;
    },
  ): Promise<PlatformSubscription> {
    const alignedStart = moment.utc(start).startOf('day').toDate();
    const notify = opts?.notify ?? true;

    const subscription = await PlatformSubscription.create(
      {
        CollectiveId: collective.id,
        period: [
          {
            value: alignedStart,
            inclusive: true,
          },
          {
            value: Infinity,
            inclusive: true,
          },
        ],
        plan,
      },
      {
        transaction: opts?.transaction,
      },
    );

    // Emit activity if user is provided
    try {
      // Calculate next billing date (first day of next month)
      const nextBillingDate = moment.utc().add(1, 'month').startOf('month').toDate();

      await Activity.create(
        {
          type: ActivityTypes.PLATFORM_SUBSCRIPTION_UPDATED,
          UserId: user?.id,
          CollectiveId: collective.id,
          UserTokenId: opts?.UserTokenId,
          data: {
            account: collective.info,
            user: user?.info,
            previousPlan: opts?.previousPlan ?? null,
            newPlan: plan,
            nextBillingDate,
            notify,
            startDate: alignedStart,
            isAutomaticMigration: opts?.isAutomaticMigration ?? false,
            isSystem: !user,
          },
        },
        {
          transaction: opts?.transaction,
        },
      );
    } catch (error) {
      reportErrorToSentry(error as Error);
    }

    return subscription;
  }

  static getCurrentSubscription(
    collectiveId: number,
    opts?: { now?: () => Date; transaction?: SequelizeTransaction },
  ): Promise<PlatformSubscription | null> {
    const newDate = opts?.now ?? (() => new Date());
    return PlatformSubscription.findOne({
      where: {
        CollectiveId: collectiveId,
        period: {
          [Op.contains]: newDate(),
        },
      },
      transaction: opts?.transaction,
    });
  }

  static async replaceCurrentSubscription(
    collective: Collective,
    when: Date,
    plan: Partial<PlatformSubscriptionPlan>,
    user: User | null,
    opts?: {
      transaction?: SequelizeTransaction;
      UserTokenId?: number;
      isAutomaticMigration?: boolean;
      notify?: boolean;
    },
  ): Promise<PlatformSubscription> {
    const currentSubscription = await PlatformSubscription.getCurrentSubscription(collective.id, {
      transaction: opts?.transaction,
    });
    const newSubscriptionStart = moment.utc(when).startOf('day');
    const previousPlan = currentSubscription?.plan;

    if (currentSubscription) {
      const currentSubscriptionStart = moment.utc(currentSubscription.startDate);
      if (currentSubscriptionStart.isSameOrAfter(newSubscriptionStart)) {
        await currentSubscription.destroy({ transaction: opts?.transaction });
      } else {
        await currentSubscription.terminate({
          date: newSubscriptionStart.toDate(),
          transaction: opts?.transaction,
          inclusive: false,
        });
      }
    }

    const newSubscription = await PlatformSubscription.createSubscription(
      collective,
      newSubscriptionStart.toDate(),
      plan,
      user,
      { ...opts, previousPlan },
    );

    // If the new subscription starts today, provision the features immediately. Otherwise,
    // they'll be provisioned in the "handle-plans-feature-provisioning" CRON job.
    if (newSubscriptionStart.isSame(moment.utc().startOf('day'))) {
      await PlatformSubscription.provisionFeatureChanges(collective, currentSubscription, newSubscription, {
        transaction: opts?.transaction,
      });
    }

    return newSubscription;
  }

  /**
   * A hook to call when changing plan, to handle the side-effects required to
   * enable/disable new features.
   */
  public static async provisionFeatureChanges(
    collective: Collective,
    previousSubscription: PlatformSubscription | null,
    newSubscription: PlatformSubscription | null,
    opts?: { transaction?: SequelizeTransaction },
  ): Promise<void> {
    if (previousSubscription) {
      const currentSubscriptionFeatures = previousSubscription.plan?.features || {};
      const newSubscriptionFeatures = newSubscription?.plan?.features || {};
      const removedFeatures = Object.keys(currentSubscriptionFeatures).filter(
        feature => currentSubscriptionFeatures[feature] && !newSubscriptionFeatures[feature],
      );

      for (const feature of removedFeatures) {
        if (feature === FEATURE.TAX_FORMS) {
          await models.RequiredLegalDocument.destroy({
            where: { HostCollectiveId: collective.id },
            transaction: opts?.transaction,
          });
        } else if (feature === FEATURE.OFF_PLATFORM_TRANSACTIONS) {
          const { failures } = await models.TransactionsImport.disconnectAll(collective, {
            transaction: opts?.transaction,
          });
          if (failures.length > 0) {
            reportErrorToSentry(
              new Error('Failed to disconnect transactions imports while provisioning feature changes'),
              { extra: { failures }, domain: ENGINEERING_DOMAINS.OFF_PLATFORM_TRANSACTIONS },
            );
          }
        } else if (
          feature === FEATURE.CHARGE_HOSTING_FEES &&
          // The fee of a hosted account is set by its host, whatever its own plan is
          (await collective.isHost({ transaction: opts?.transaction }))
        ) {
          await collective.updateHostFeeAsSystem(0, {
            transaction: opts?.transaction,
            dropCustomHostedCollectivesFees: true,
          });
        }
      }

      await previousSubscription.update(
        { featureProvisioningStatus: 'DEPROVISIONED' },
        { transaction: opts?.transaction },
      );
    }

    if (newSubscription) {
      // This function only looks at removed features for now. In the future, we
      // may want to hook here the side-effects required to enable new features
      // like creating a RequiredLegalDocument for tax forms, which we don't want
      // to do yet for security reasons: https://github.com/opencollective/opencollective/issues/8153.
      await newSubscription.update({ featureProvisioningStatus: 'PROVISIONED' }, { transaction: opts?.transaction });
    }
  }

  static getPreferredPlatformPayout = getPreferredPlatformPayout;

  static chargeExpense = chargeExpense;

  static get loaders() {
    return {
      currentByCollectiveId: new DataLoader<number, PlatformSubscription>(async collectiveIds => {
        const rows = await PlatformSubscription.findAll({
          where: {
            CollectiveId: collectiveIds,
            period: {
              [Op.contains]: new Date(),
            },
          },
        });

        return sortResultsSimple(collectiveIds, rows, result => result.CollectiveId);
      }),
      hasPlatformTips: new DataLoader<number, boolean | null | undefined>(async collectiveIds => {
        const rows = (await PlatformSubscription.findAll({
          raw: true,
          mapToModel: false,
          attributes: [
            'CollectiveId',
            [sequelize.literal(`("plan"->'pricing'->>'platformTips')::boolean`), 'hasPlatformTips'],
          ],
          where: {
            CollectiveId: collectiveIds,
            period: {
              [Op.contains]: new Date(),
            },
          },
        })) as unknown as { CollectiveId: number; hasPlatformTips: boolean | null }[];

        const grouped = keyBy(rows, 'CollectiveId');
        return collectiveIds.map(id => (grouped[id] ? grouped[id].hasPlatformTips : undefined));
      }),
    };
  }
}

PlatformSubscription.init(
  {
    id: {
      type: DataTypes.INTEGER,
      allowNull: false,
      autoIncrement: true,
      primaryKey: true,
    },
    CollectiveId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'Collectives' },
      allowNull: false,
    },
    plan: {
      type: DataTypes.JSONB,
      allowNull: false,
      defaultValue: sequelize.literal(`'{}'`),
    },
    period: {
      type: DataTypes.RANGE(DataTypes.DATE),
      allowNull: false,
    },
    featureProvisioningStatus: {
      type: DataTypes.ENUM('PENDING', 'PROVISIONED', 'DEPROVISIONED'),
      allowNull: false,
      defaultValue: 'PENDING',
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
    },
  },
  {
    sequelize,
    tableName: 'PlatformSubscriptions',
    paranoid: true,
  },
);

Temporal(PlatformSubscription, sequelize);

export default PlatformSubscription;
