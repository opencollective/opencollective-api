import {
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLFloat,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLString,
} from 'graphql';
import { GraphQLDateTime } from 'graphql-scalars';
import moment from 'moment';

import { isBlockedForUnpaidPlatformBilling } from '../../../lib/platform-subscriptions';
import { Expense } from '../../../models';
import { ExpenseType } from '../../../models/Expense';
import PlatformSubscription, {
  Billing,
  BillingMonth,
  BillingPeriod,
  UtilizationType,
} from '../../../models/PlatformSubscription';
import { checkRemoteUserCanUseExpenses } from '../../common/scope-check';

import { GraphQLAmount } from './Amount';
import { GraphQLExpense } from './Expense';
import { GraphQLPlatformSubscriptionTier } from './PlatformSubscriptionTier';

export const GraphQLPlatformSubscription = new GraphQLObjectType({
  name: 'PlatformSubscription',
  fields: () => ({
    startDate: {
      type: new GraphQLNonNull(GraphQLDateTime),
      description: 'Start date (inclusive)',
    },
    endDate: {
      type: GraphQLDateTime,
      description: 'End date (inclusive), null if not set',
    },
    isCurrent: {
      type: new GraphQLNonNull(GraphQLBoolean),
    },
    isAccountOnHold: {
      type: GraphQLBoolean,
      description: 'Whether the subscription account is on hold.',
      async resolve(subscription: PlatformSubscription, _, req) {
        const collective = await req.loaders.Collective.byId.load(subscription.CollectiveId);
        return isBlockedForUnpaidPlatformBilling(collective);
      },
    },
    plan: { type: new GraphQLNonNull(GraphQLPlatformSubscriptionTier) },
  }),
});

export const GraphQLPlatformBilling: GraphQLObjectType = new GraphQLObjectType({
  name: 'PlatformBilling',
  fields: () => ({
    billingPeriod: {
      type: new GraphQLNonNull(GraphQLPlatformBillingPeriod),
    },
    subscriptions: {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLPlatformSubscription))),
      extensions: { cost: { listSize: 10 } },
    },
    utilization: {
      type: new GraphQLNonNull(GraphQLPlatformUtilization),
    },
    dueDate: {
      type: new GraphQLNonNull(GraphQLDateTime),
    },
    base: {
      type: new GraphQLNonNull(GraphQLPlatformBillingBase),
      resolve(billing: Billing) {
        return {
          total: { value: billing.base.total ?? 0, currency: 'USD' },
          subscriptions: billing.base.subscriptions.map(sub => ({
            title: sub.title,
            amount: { value: sub.amount ?? 0, currency: 'USD' },
            startDate: sub.startDate,
            endDate: sub.endDate,
          })),
        };
      },
    },
    additional: {
      type: new GraphQLNonNull(GraphQLPlatformBillingAdditional),
      resolve(billing: Billing) {
        return {
          utilization: billing.additional.utilization,
          amounts: Object.fromEntries(
            Object.entries(billing.additional.amounts).map(([utilizationType, value]) => [
              utilizationType,
              {
                value: value ?? 0,
                currency: 'USD',
              },
            ]),
          ),
          total: { value: billing.additional.total ?? 0, currency: 'USD' },
        };
      },
    },
    crowdfunding: {
      type: new GraphQLNonNull(GraphQLPlatformBillingCrowdfunding),
      description: 'Crowdfunding fee charged on contributions for plans without platform tips',
      resolve(billing: Billing) {
        return {
          totalAmount: { value: billing.crowdfunding?.totalAmount ?? 0, currency: 'USD' },
          feePercent: billing.crowdfunding?.feePercent ?? 0,
          fee: { value: billing.crowdfunding?.fee ?? 0, currency: 'USD' },
        };
      },
    },
    totalAmount: {
      type: new GraphQLNonNull(GraphQLAmount),
      resolve(billing: Billing) {
        return { value: billing.totalAmount ?? 0, currency: 'USD' };
      },
    },
    expenses: {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLExpense))),
      // One per billing period
      extensions: { cost: { listSize: 100 } },
      resolve(billing: Billing, _, req) {
        checkRemoteUserCanUseExpenses(req);
        return Expense.findAll({
          where: {
            CollectiveId: billing.collectiveId,
            type: ExpenseType.PLATFORM_BILLING,
          },
        });
      },
    },
  }),
});

export const GraphQLPlatformBillingPeriodInput = new GraphQLInputObjectType({
  name: 'PlatformBillingPeriodInput',
  fields: () => ({
    year: {
      type: new GraphQLNonNull(GraphQLInt),
    },
    month: {
      type: new GraphQLNonNull(GraphQLPlatformBillingMonth),
    },
  }),
});

const GraphQLPlatformBillingPeriod = new GraphQLObjectType({
  name: 'PlatformBillingPeriod',
  fields: () => ({
    year: {
      type: new GraphQLNonNull(GraphQLInt),
    },
    month: {
      type: new GraphQLNonNull(GraphQLPlatformBillingMonth),
    },
    startDate: {
      type: new GraphQLNonNull(GraphQLDateTime),
      resolve(billingPeriod: BillingPeriod) {
        return PlatformSubscription.periodStartDate(PlatformSubscription.getBillingPeriodRange(billingPeriod));
      },
    },
    endDate: {
      type: new GraphQLNonNull(GraphQLDateTime),
      resolve(billingPeriod: BillingPeriod) {
        return PlatformSubscription.periodEndDate(PlatformSubscription.getBillingPeriodRange(billingPeriod));
      },
    },
    isCurrent: {
      type: new GraphQLNonNull(GraphQLBoolean),
      resolve(billingPeriod: BillingPeriod) {
        const period = PlatformSubscription.getBillingPeriodRange(billingPeriod);
        const now = moment.utc();
        return (
          now.isSameOrAfter(PlatformSubscription.periodStartDate(period)) &&
          now.isSameOrBefore(PlatformSubscription.periodEndDate(period))
        );
      },
    },
  }),
});

const GraphQLPlatformBillingMonth = new GraphQLEnumType({
  name: 'PlatformBillingMonth',
  values: () => ({
    ...Object.keys(BillingMonth)
      .filter(k => isNaN(Number(k)))
      .reduce(
        (acc, billingMonth) => ({
          ...acc,
          [billingMonth]: {
            value: BillingMonth[billingMonth as keyof typeof BillingMonth],
          },
        }),
        {},
      ),
  }),
});

const GraphQLPlatformUtilization = new GraphQLObjectType({
  name: 'PlatformUtilization',
  fields: () => ({
    ...Object.values(UtilizationType).reduce(
      (acc, utilizationType) => ({
        ...acc,
        [utilizationType]: {
          type: new GraphQLNonNull(GraphQLInt),
        },
      }),
      {},
    ),
  }),
});

const GraphQLPlatformBillingAdditional = new GraphQLObjectType({
  name: 'PlatformBillingAdditional',
  fields: () => ({
    total: {
      type: new GraphQLNonNull(GraphQLAmount),
    },
    amounts: {
      type: new GraphQLObjectType({
        name: 'PlatformBillingAdditionalUtilizationCharges',
        fields: () => ({
          ...Object.values(UtilizationType).reduce(
            (acc, utilizationType) => ({
              ...acc,
              [utilizationType]: {
                type: new GraphQLNonNull(GraphQLAmount),
              },
            }),
            {},
          ),
        }),
      }),
    },
    utilization: {
      type: new GraphQLNonNull(GraphQLPlatformUtilization),
    },
  }),
});

const GraphQLPlatformBillingCrowdfunding = new GraphQLObjectType({
  name: 'PlatformBillingCrowdfunding',
  fields: () => ({
    totalAmount: {
      type: new GraphQLNonNull(GraphQLAmount),
      description: 'Crowdfunding contributions subject to the fee during the billing period',
    },
    feePercent: {
      type: new GraphQLNonNull(GraphQLFloat),
      description: 'The fee percentage applied to crowdfunding contributions',
    },
    fee: {
      type: new GraphQLNonNull(GraphQLAmount),
      description: 'The resulting crowdfunding fee',
    },
  }),
});

const GraphQLPlatformBillingBase = new GraphQLObjectType({
  name: 'PlatformBillingBase',
  fields: () => ({
    total: {
      type: new GraphQLNonNull(GraphQLAmount),
    },
    subscriptions: {
      type: new GraphQLNonNull(
        new GraphQLList(
          new GraphQLObjectType({
            name: 'PlatformBillingBaseCharges',
            fields: () => ({
              title: {
                type: new GraphQLNonNull(GraphQLString),
              },
              amount: {
                type: new GraphQLNonNull(GraphQLAmount),
              },
              startDate: {
                type: new GraphQLNonNull(GraphQLDateTime),
                description: 'Start date (inclusive)',
              },
              endDate: {
                type: new GraphQLNonNull(GraphQLDateTime),
                description: 'End date (inclusive)',
              },
            }),
          }),
        ),
      ),
      extensions: { cost: { listSize: 10 } },
    },
  }),
});
