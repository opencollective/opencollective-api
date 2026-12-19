import type { Request } from 'express';
import { GraphQLBoolean, GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';
import { GraphQLDateTime, GraphQLJSON } from 'graphql-scalars';
import { get, has, intersection, memoize, pick, sortBy, sumBy } from 'lodash';
import moment from 'moment';

import { TransactionKind } from '../../../constants/transaction-kind';
import { getCollectiveIds } from '../../../lib/budget';
import { getFxRate } from '../../../lib/currency';
import { EntityShortIdPrefix, isEntityMigratedToPublicId } from '../../../lib/permalink/entity-map';
import { canSeeAllHostedAccounts } from '../../../lib/private-accounts';
import queries from '../../../lib/queries';
import sequelize, { QueryTypes } from '../../../lib/sequelize';
import { computeDatesAsISOStrings } from '../../../lib/utils';
import models, { Collective } from '../../../models';
import { checkRemoteUserCanRoot } from '../../common/scope-check';
import { getAccountAmountWeight, getAccountBalanceWeight, getTimeSeriesListSize } from '../../cost/argument-costs';
import { isArgumentSet } from '../../cost/arguments';
import { CostTier } from '../../cost/extensions';
import { Forbidden, ValidationFailed } from '../../errors';
import { GraphQLContributionFrequency } from '../enum/ContributionFrequency';
import { GraphQLCurrency } from '../enum/Currency';
import { GraphQLExpenseType } from '../enum/ExpenseType';
import { GraphQLTransactionKind } from '../enum/TransactionKind';
import { idEncode, IDENTIFIER_TYPES } from '../identifiers';
import { GraphQLAmount } from '../object/Amount';
import { GraphQLAmountStats } from '../object/AmountStats';
import { getNumberOfDays, getTimeUnit, GraphQLTimeSeriesAmount, TimeSeriesArgs } from '../object/TimeSeriesAmount';

const { ADDED_FUNDS, CONTRIBUTION } = TransactionKind;

type PledgeRow = {
  nextChargeAt: Date;
  pledges: number;
  currency: string;
  totalAmount: number;
};

type ActivePledgeRow = PledgeRow & { interval: string };

type ContributionAmountRow = {
  date: Date;
  label: string;
  count: number;
  amount: number;
  currency: string;
};

const MONTH = 30 * 24 * 60 * 60 * 1000;

const TransactionArgs = {
  net: {
    type: GraphQLBoolean,
    description: 'Return the net amount (with payment processor fees removed)',
    defaultValue: false,
  },
  kind: {
    type: new GraphQLList(GraphQLTransactionKind),
    description: 'Filter by kind',
  },
  periodInMonths: {
    type: GraphQLInt,
    description: 'Calculate amount for the last x months. Cannot be used with startDate/endDate',
  },
  dateFrom: {
    type: GraphQLDateTime,
    description: 'Calculate amount after this date',
  },
  dateTo: {
    type: GraphQLDateTime,
    description: 'Calculate amount before this date',
  },
  includeChildren: {
    type: GraphQLBoolean,
    description: 'Include transactions from children (Projects and Events)',
    defaultValue: false,
  },
  currency: {
    type: GraphQLCurrency,
    description: 'An optional currency. If not provided, will use the collective currency.',
  },
};

export const GraphQLAccountStats = new GraphQLObjectType<Collective, Request>({
  name: 'AccountStats',
  description: 'Stats for the Account',
  fields: () => {
    return {
      id: {
        type: GraphQLString,
        resolve(collective) {
          if (isEntityMigratedToPublicId(EntityShortIdPrefix.Collective, collective.createdAt)) {
            return collective.publicId;
          } else {
            return idEncode(collective.id, IDENTIFIER_TYPES.ACCOUNT);
          }
        },
      },
      publicId: {
        type: new GraphQLNonNull(GraphQLString),
        description: `The resource public id (ie: ${Collective.nanoIdPrefix}_xxxxxxxx)`,
      },
      balanceWithBlockedFunds: {
        // Batched by a loader
        extensions: { cost: { weight: CostTier.Query } },
        description: 'Amount of money in cents in the currency of the collective currently available to spend',
        deprecationReason: '2022-12-13: Use balance + withBlockedFunds instead',
        type: new GraphQLNonNull(GraphQLAmount),
        resolve(account, args, req) {
          return account.getBalanceAmount({ loaders: req.loaders, withBlockedFunds: true });
        },
      },
      balance: {
        // Batched by a loader, reads a materialized view unless it includes the children
        extensions: { cost: { weight: getAccountBalanceWeight } },
        description: 'Amount of money in cents in the currency of the collective',
        type: new GraphQLNonNull(GraphQLAmount),
        args: {
          ...pick(TransactionArgs, ['dateTo', 'includeChildren', 'currency']),
          withBlockedFunds: {
            type: GraphQLBoolean,
            description: 'Remove blocked funds from the balance',
            defaultValue: false,
          },
        },
        resolve(account, args, req) {
          if (args.withBlockedFunds && args.dateTo) {
            throw new ValidationFailed('withBlockedFunds cannot be used together with dateTo');
          }
          return account.getBalanceAmount({
            loaders: req.loaders,
            endDate: args.dateTo,
            includeChildren: args.includeChildren,
            withBlockedFunds: args.withBlockedFunds,
            currency: args.currency,
          });
        },
      },
      consolidatedBalance: {
        // Loads the children, then their balances
        extensions: { cost: { weight: CostTier.Aggregate } },
        description: 'The consolidated amount of all the events and projects combined.',
        deprecationReason: '2022-09-02: Use balance + includeChildren instead',
        type: new GraphQLNonNull(GraphQLAmount),
        async resolve(account, args, req) {
          const balanceAmount = await account.getBalanceAmount({
            loaders: req.loaders,
            includeChildren: false,
          });
          const children = await account.getChildren();

          if (!children) {
            return balanceAmount;
          }

          const childrenBalances = await Promise.all(
            children.map(child =>
              child.getBalanceAmount({
                loaders: req.loaders,
                includeChildren: false,
                currency: account.currency,
              }),
            ),
          );

          const consolidatedBalanceValue = sumBy([balanceAmount, ...childrenBalances], 'value');
          return {
            value: consolidatedBalanceValue,
            currency: account.currency,
          };
        },
      },
      monthlySpending: {
        extensions: { cost: { weight: CostTier.Aggregate } },
        description: 'Average amount spent per month based on the last 90 days',
        type: new GraphQLNonNull(GraphQLAmount),
        async resolve(collective) {
          // if we fetched the collective with the raw query to sort them by their monthly spending we don't need to recompute it
          if (has(collective, 'dataValues.monthlySpending')) {
            return {
              value: get(collective, 'dataValues.monthlySpending'),
              currency: collective.currency,
            };
          } else {
            return {
              value: await collective.getMonthlySpending(),
              currency: collective.currency,
            };
          }
        },
      },
      totalAmountSpent: {
        // Batched by a loader, reads a materialized view unless filtered
        extensions: { cost: { weight: getAccountAmountWeight } },
        description: 'Total amount spent',
        type: new GraphQLNonNull(GraphQLAmount),
        args: {
          ...pick(TransactionArgs, [
            'net',
            'kind',
            'dateFrom',
            'dateTo',
            'periodInMonths',
            'includeChildren',
            'currency',
          ]),
          includeGiftCards: {
            type: GraphQLBoolean,
            description: 'Include transactions using Gift Cards (not working together with includeChildren)',
            defaultValue: false,
          },
        },
        async resolve(collective, args, req) {
          const kind = args.kind && args.kind.length > 0 ? args.kind : undefined;
          let { dateFrom, dateTo } = args;

          if (args.periodInMonths) {
            dateFrom = moment().subtract(args.periodInMonths, 'months').seconds(0).milliseconds(0).toDate();
            dateTo = null;
          }

          return collective.getTotalAmountSpentAmount({
            loaders: req.loaders,
            net: args.net,
            kind,
            startDate: dateFrom,
            endDate: dateTo,
            includeChildren: args.includeChildren,
            includeGiftCards: args.includeChildren ? false : args.includeGiftCards,
            currency: args.currency,
          });
        },
      },
      totalAmountReceived: {
        // Batched by a loader, reads a materialized view unless filtered
        extensions: { cost: { weight: getAccountAmountWeight } },
        description: 'Total amount received',
        type: new GraphQLNonNull(GraphQLAmount),
        args: {
          ...pick(TransactionArgs, [
            'net',
            'kind',
            'dateFrom',
            'dateTo',
            'periodInMonths',
            'includeChildren',
            'currency',
          ]),
          useCache: {
            type: new GraphQLNonNull(GraphQLBoolean),
            description: 'Set this to true to use cached data',
            deprecationReason: '2022-12-14: this is not used anymore as results should be fast by default',
            defaultValue: false,
          },
        },
        async resolve(collective, args, req) {
          const kind = args.kind && args.kind.length > 0 ? args.kind : undefined;
          let { dateFrom, dateTo } = args;

          if (args.periodInMonths) {
            dateFrom = moment().subtract(args.periodInMonths, 'months').seconds(0).milliseconds(0).toDate();
            dateTo = null;
          }

          return collective.getTotalAmountReceivedAmount({
            loaders: req.loaders,
            net: args.net,
            kind,
            startDate: dateFrom,
            endDate: dateTo,
            includeChildren: args.includeChildren,
            currency: args.currency,
          });
        },
      },
      amountPledgedTimeSeries: {
        // Defaults to the next 24 months
        extensions: {
          cost: {
            weight: CostTier.Aggregate,
            listSize: getTimeSeriesListSize({ defaultDateFromOffset: 0, defaultDateToOffset: 24 * MONTH }),
          },
        },
        description: 'Amount pledged time series',
        type: new GraphQLNonNull(GraphQLTimeSeriesAmount),
        args: {
          ...TimeSeriesArgs,
          includeExpectedFunds: {
            type: GraphQLBoolean,
            defaultValue: false,
            description: 'Include expected funds.',
          },
        },
        /**
         * @param {import('../../../models').Collective} account
         */
        async resolve(account, args) {
          const dateFrom = args.dateFrom || moment().toDate();
          const dateTo = args.dateTo || moment().add(24, 'month').toDate();
          const timeUnit = args.timeUnit || getTimeUnit(getNumberOfDays(dateFrom, dateTo, account) || 1);

          if (moment(dateFrom).isAfter(dateTo)) {
            throw new ValidationFailed("'dateFrom' must be before 'dateTo'");
          }

          const currentMonthPledges = await sequelize.query<PledgeRow>(
            `
            SELECT
                DATE_TRUNC('day', s."nextChargeDate") as "nextChargeAt",
                count(1) as "pledges",
                o."currency",
                sum(o."totalAmount") as "totalAmount"
            FROM "Orders" o
            JOIN "Subscriptions" s on s.id = o."SubscriptionId"
            WHERE TRUE
            AND s."isActive"
            AND s."nextChargeDate" > NOW()
            AND s."nextChargeDate" <= DATE_TRUNC('month', NOW()) + interval '1 month' - interval '1 day'
            AND o."CollectiveId" = :collectiveId
            AND o."deletedAt" IS NULL
            GROUP BY DATE_TRUNC('day', s."nextChargeDate"), o."currency";
          `,
            {
              type: QueryTypes.SELECT,
              replacements: {
                collectiveId: account.id,
              },
            },
          );

          const activePledges = await sequelize.query<ActivePledgeRow>(
            `
            SELECT
                DATE_TRUNC('day', s."nextChargeDate") as "nextChargeAt",
                count(1) as "pledges",
                o."interval",
                o."currency",
                sum(o."totalAmount") as "totalAmount"
            FROM "Orders" o
            JOIN "Subscriptions" s on s.id = o."SubscriptionId"
            WHERE TRUE
            AND s."isActive"
            AND o."CollectiveId" = :collectiveId
            AND o."deletedAt" IS NULL
            GROUP BY DATE_TRUNC('day', s."nextChargeDate"), o."interval", o."currency";
          `,
            {
              type: QueryTypes.SELECT,
              replacements: {
                collectiveId: account.id,
              },
            },
          );

          const years = Number(moment(dateTo).diff(moment(), 'years').toFixed(0));
          const months = Number(moment(dateTo).diff(moment(), 'month').toFixed(0));
          const projectedPledges: (Omit<ActivePledgeRow, 'nextChargeAt'> & { nextChargeAt: string })[] = [];
          activePledges.forEach(pledge => {
            if (pledge.interval === 'year') {
              for (let i = 0; i <= years; i++) {
                projectedPledges.push({
                  ...pledge,
                  nextChargeAt: moment(pledge.nextChargeAt).add(i, 'year').toISOString(),
                });
              }
            } else if (pledge.interval === 'month') {
              for (let i = 0; i <= months; i++) {
                projectedPledges.push({
                  ...pledge,
                  nextChargeAt: moment(pledge.nextChargeAt).add(i, 'month').toISOString(),
                });
              }
            }
          });
          const futureProjectedPledges = projectedPledges.filter(p =>
            moment(p.nextChargeAt).isAfter(moment().add(1, 'month').startOf('month')),
          );

          const toCurrency = account.currency;
          const getFxForCurrency = memoize(
            fromCurrency => {
              return getFxRate(fromCurrency, toCurrency);
            },
            fromCurrency => fromCurrency,
          );

          let expectedFunds: PledgeRow[] = [];

          if (args.includeExpectedFunds) {
            expectedFunds = await sequelize.query<PledgeRow>(
              `
            SELECT
                DATE_TRUNC('day', date(o."data"#>>'{expectedAt}')) as "nextChargeAt",
                count(1) as "pledges",
                o."currency",
                sum(o."totalAmount") as "totalAmount"
            FROM "Orders" o
            WHERE TRUE
            AND o."status" = 'PENDING'
            AND o."data"#>>'{isPendingContribution}' = 'true'
            AND o."deletedAt" IS NULL
            AND date(o."data"#>>'{expectedAt}') <= :dateTo
            AND date(o."data"#>>'{expectedAt}') >= :dateFrom
            AND o."CollectiveId" = :collectiveId
            GROUP BY DATE_TRUNC('day', date(o."data"#>>'{expectedAt}')), o."currency";
          `,
              {
                type: QueryTypes.SELECT,
                replacements: {
                  collectiveId: account.id,
                  dateFrom,
                  dateTo,
                },
              },
            );
          }

          const pledges = [...currentMonthPledges, ...futureProjectedPledges, ...expectedFunds].filter(
            p => moment(p.nextChargeAt).isAfter(dateFrom) && moment(p.nextChargeAt).isBefore(dateTo),
          );
          const perPeriod: Record<string, { date: Date; pledges: number; totalAmount: number }> = {};

          for (const pledge of pledges) {
            const period = moment(pledge.nextChargeAt).startOf(timeUnit.toLowerCase()).toISOString();
            perPeriod[period] = perPeriod[period]
              ? {
                  ...perPeriod[period],
                  pledges: perPeriod[period].pledges + pledge.pledges,
                  totalAmount:
                    perPeriod[period].totalAmount + pledge.totalAmount * (await getFxForCurrency(pledge.currency)),
                }
              : {
                  date: moment(period).toDate(),
                  pledges: pledge.pledges,
                  totalAmount: pledge.totalAmount * (await getFxForCurrency(pledge.currency)),
                };
          }

          const nodes = sortBy(
            Object.values(perPeriod).map(p => ({
              date: p.date,
              amount: {
                value: p.totalAmount,
                currency: account.currency,
              },
              count: p.pledges,
            })),
            'date',
          );

          return {
            nodes,
            timeUnit,
            dateFrom,
            dateTo,
          };
        },
      },
      totalAmountReceivedTimeSeries: {
        // Batched by a loader
        extensions: { cost: { weight: CostTier.Query, listSize: getTimeSeriesListSize() } },
        description: 'Total amount received time series',
        type: new GraphQLNonNull(GraphQLTimeSeriesAmount),
        args: {
          ...TimeSeriesArgs, // dateFrom / dateTo / timeUnit
          ...pick(TransactionArgs, ['net', 'kind', 'periodInMonths', 'includeChildren', 'currency']),
        },
        async resolve(collective, args, req) {
          const kind = args.kind && args.kind.length > 0 ? args.kind : undefined;
          let { dateFrom, dateTo } = args;

          if (args.periodInMonths) {
            dateFrom = moment().subtract(args.periodInMonths, 'months').seconds(0).milliseconds(0).toDate();
            dateTo = null;
          }

          const timeUnit = args.timeUnit || getTimeUnit(getNumberOfDays(dateFrom, dateTo, collective) || 1);

          return collective.getTotalAmountReceivedTimeSeries({
            loaders: req.loaders,
            net: args.net,
            kind,
            startDate: dateFrom,
            endDate: dateTo,
            timeUnit,
            includeChildren: args.includeChildren,
            currency: args.currency,
          });
        },
      },
      totalAmountSpentTimeSeries: {
        // Batched by a loader
        extensions: { cost: { weight: CostTier.Query, listSize: getTimeSeriesListSize() } },
        description: 'Total amount spent time series',
        type: new GraphQLNonNull(GraphQLTimeSeriesAmount),
        args: {
          ...TimeSeriesArgs, // dateFrom / dateTo / timeUnit
          ...pick(TransactionArgs, ['net', 'kind', 'periodInMonths', 'includeChildren', 'currency']),
        },
        async resolve(collective, args, req) {
          const kind = args.kind && args.kind.length > 0 ? args.kind : undefined;
          let { dateFrom, dateTo } = args;

          if (args.periodInMonths) {
            dateFrom = moment().subtract(args.periodInMonths, 'months').seconds(0).milliseconds(0).toDate();
            dateTo = null;
          }

          const timeUnit = args.timeUnit || getTimeUnit(getNumberOfDays(dateFrom, dateTo, collective) || 1);

          return collective.getTotalAmountSpentTimeSeries({
            loaders: req.loaders,
            net: args.net,
            kind,
            startDate: dateFrom,
            endDate: dateTo,
            timeUnit,
            includeChildren: args.includeChildren,
            currency: args.currency,
          });
        },
      },
      balanceTimeSeries: {
        extensions: { cost: { weight: CostTier.Aggregate, listSize: getTimeSeriesListSize() } },
        description: 'Balance time series',
        type: new GraphQLNonNull(GraphQLTimeSeriesAmount),
        args: {
          ...TimeSeriesArgs, // dateFrom / dateTo / timeUnit
          ...pick(TransactionArgs, ['net', 'kind', 'periodInMonths', 'includeChildren', 'currency']),
        },
        async resolve(collective, args, req) {
          const kind = args.kind && args.kind.length > 0 ? args.kind : undefined;
          let { dateFrom, dateTo } = args;

          if (args.periodInMonths) {
            dateFrom = moment().subtract(args.periodInMonths, 'months').seconds(0).milliseconds(0).toDate();
            dateTo = null;
          }

          const timeUnit = args.timeUnit || getTimeUnit(getNumberOfDays(dateFrom, dateTo, collective) || 1);

          return collective.getBalanceTimeSeries({
            loaders: req.loaders,
            net: args.net,
            kind,
            startDate: dateFrom,
            endDate: dateTo,
            timeUnit,
            includeChildren: args.includeChildren,
            currency: args.currency,
          });
        },
      },
      totalPaidExpenses: {
        extensions: { cost: { weight: CostTier.Aggregate } },
        description: 'Total of paid expenses to the account, filter per expense type',
        type: new GraphQLNonNull(GraphQLAmount),
        args: {
          ...pick(TransactionArgs, ['dateFrom', 'dateTo', 'currency']),
          expenseType: {
            type: new GraphQLList(GraphQLExpenseType),
            description: 'Filter by ExpenseType',
          },
        },
        async resolve(collective, args, req) {
          return collective.getTotalPaidExpensesAmount({
            loaders: req.loaders,
            startDate: args.dateFrom,
            endDate: args.dateTo,
            currency: args.currency,
            expenseType: args.expenseType,
          });
        },
      },
      yearlyBudget: {
        // Batched by a loader
        extensions: { cost: { weight: CostTier.Query } },
        type: new GraphQLNonNull(GraphQLAmount),
        async resolve(collective, args, req) {
          return collective.getYearlyBudgetAmount({ loaders: req.loaders });
        },
      },
      yearlyBudgetManaged: {
        // Sums the yearly budgets of all the hosted accounts
        extensions: { cost: { weight: CostTier.Report } },
        type: new GraphQLNonNull(GraphQLAmount),
        deprecationReason: '2023-03-01: This field will be removed soon, please use totalMoneyManaged',
        async resolve(collective, _, req) {
          if (collective.hasMoneyManagement) {
            if (!canSeeAllHostedAccounts(req, collective)) {
              throw new Forbidden(
                'This host is private. You need to be an admin or an accountant of the host to see its financial stats.',
              );
            }

            return {
              value: await queries.getTotalAnnualBudgetForHost(collective.id),
              currency: collective.currency,
            };
          } else {
            return {
              value: 0,
              currency: collective.currency,
            };
          }
        },
      },
      totalNetAmountReceived: {
        // Batched by a loader, reads a materialized view unless filtered
        extensions: { cost: { weight: getAccountAmountWeight } },
        description: 'Total net amount received',
        deprecationReason: '2022-12-13: Use totalAmountReceived + net=true instead',
        type: new GraphQLNonNull(GraphQLAmount),
        args: {
          ...pick(TransactionArgs, ['kind', 'dateFrom', 'dateTo', 'periodInMonths', 'includeChildren']),
        },
        async resolve(collective, args, req) {
          const kind = args.kind && args.kind.length > 0 ? args.kind : undefined;
          let { dateFrom, dateTo } = args;

          if (args.periodInMonths) {
            dateFrom = moment().subtract(args.periodInMonths, 'months').seconds(0).milliseconds(0).toDate();
            dateTo = null;
          }
          return collective.getTotalAmountReceivedAmount({
            loaders: req.loaders,
            net: true,
            kind,
            startDate: dateFrom,
            endDate: dateTo,
            includeChildren: args.includeChildren,
          });
        },
      },
      totalNetAmountReceivedTimeSeries: {
        // Batched by a loader
        extensions: { cost: { weight: CostTier.Query, listSize: getTimeSeriesListSize() } },
        description: 'Total net amount received time series',
        deprecationReason: '2022-12-13: Use totalAmountReceivedTimeSeries + net=true instead',
        type: new GraphQLNonNull(GraphQLTimeSeriesAmount),
        args: {
          ...TimeSeriesArgs, // dateFrom / dateTo / timeUnit
          ...pick(TransactionArgs, ['kind', 'periodInMonths', 'includeChildren', 'currency']),
        },
        async resolve(collective, args, req) {
          const kind = args.kind && args.kind.length > 0 ? args.kind : undefined;
          let { dateFrom, dateTo } = args;

          if (args.periodInMonths) {
            dateFrom = moment().subtract(args.periodInMonths, 'months').seconds(0).milliseconds(0).toDate();
            dateTo = null;
          }
          return collective.getTotalAmountReceivedTimeSeries({
            loaders: req.loaders,
            net: true,
            kind,
            startDate: dateFrom,
            endDate: dateTo,
            timeUnit: args.timeUnit,
            includeChildren: args.includeChildren,
            currency: args.currency,
          });
        },
      },
      activeRecurringContributions: {
        // Batched by a loader
        extensions: { cost: { weight: CostTier.Query } },
        type: GraphQLJSON,
        deprecationReason: '2022-10-21: Use activeRecurringContributionsV2 while we migrate to better semantics.',
        resolve(collective, args, req) {
          const loader = req.loaders.Collective.stats.activeRecurringContributions.buildLoader({
            currency: collective.currency,
          });
          return loader.load(collective.id);
        },
      },
      activeRecurringContributionsV2: {
        // Batched by a loader
        extensions: { cost: { weight: CostTier.Query } },
        type: GraphQLAmount,
        deprecationReason:
          '2024-03-04: Use activeRecurringContributionsBreakdown while we migrate to better semantics.',
        args: {
          frequency: {
            type: new GraphQLNonNull(GraphQLContributionFrequency),
            description: 'The frequency of the recurring contribution (MONTHLY or YEARLY)',
            defaultValue: 'MONTHLY',
          },
        },
        async resolve(collective, args, req) {
          const key = args.frequency.toLowerCase();
          if (!['monthly', 'yearly'].includes(key)) {
            throw new Error('Unsupported frequency.');
          }
          const loader = req.loaders.Collective.stats.activeRecurringContributions.buildLoader({
            currency: collective.currency,
          });
          const stats = await loader.load(collective.id);
          return {
            value: stats[key as 'monthly' | 'yearly'],
            currency: collective.currency,
          };
        },
      },
      activeRecurringContributionsBreakdown: {
        description: 'Returns some statistics about active recurring contributions, broken down by frequency',
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLAmountStats))),
        // Monthly and yearly, or the requested frequency
        extensions: { cost: { weight: CostTier.Query, listSize: args => (isArgumentSet(args.frequency) ? 1 : 2) } },
        args: {
          frequency: {
            type: GraphQLContributionFrequency,
            description: 'Return only the stats for this frequency',
          },
          includeChildren: {
            type: GraphQLBoolean,
            description: 'Include contributions to children accounts (Projects and Events)',
            defaultValue: false,
          },
        },
        async resolve(collective, args, req) {
          const interval = args.frequency?.toLowerCase();
          if (interval && !['monthly', 'yearly'].includes(interval)) {
            throw new Error('Unsupported frequency.');
          }
          const currency = collective.currency;
          const loader = req.loaders.Collective.stats.activeRecurringContributions.buildLoader({
            includeChildren: args.includeChildren,
            currency,
          });
          const stats = await loader.load(collective.id);
          const getStatsForInterval = (interval: 'monthly' | 'yearly') => ({
            label: interval,
            count: stats[`${interval}Count` as const],
            amount: stats[interval],
            currency,
          });

          if (interval) {
            return [getStatsForInterval(interval)];
          } else {
            return (['monthly', 'yearly'] as const).map(getStatsForInterval);
          }
        },
      },
      expensesTags: {
        extensions: { cost: { weight: CostTier.Aggregate } },
        type: new GraphQLList(GraphQLAmountStats),
        description: 'Returns expense tags for collective sorted by popularity',
        args: {
          limit: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 100 },
          truncate: { type: GraphQLInt, defaultValue: 7 },
          ...pick(TransactionArgs, ['dateFrom', 'dateTo', 'includeChildren']),
        },
        async resolve(collective, args) {
          const limit = args.limit;
          const dateFrom = args.dateFrom ? moment(args.dateFrom) : null;
          const dateTo = args.dateTo ? moment(args.dateTo) : null;
          const includeChildren = args.includeChildren;
          const tags = await models.Expense.getCollectiveExpensesTags(collective, {
            limit,
            dateFrom,
            dateTo,
            includeChildren,
          });

          return tags.reduce<typeof tags>((acc, t, i) => {
            if (i < args.truncate - 1) {
              return [...acc, t];
            } else {
              if (!acc[args.truncate - 1]) {
                acc[args.truncate - 1] = { label: 'OTHERS_COMBINED', amount: 0, count: 0, currency: t.currency };
              }
              acc[args.truncate - 1].amount += t.amount;
              acc[args.truncate - 1].count += t.count;
              return acc;
            }
          }, []);
        },
      },
      expensesTagsTimeSeries: {
        // One node per tag in each period
        extensions: { cost: { weight: CostTier.Aggregate, listSize: getTimeSeriesListSize({ labels: 10 }) } },
        type: new GraphQLNonNull(GraphQLTimeSeriesAmount),
        args: {
          ...TimeSeriesArgs, // dateFrom / dateTo / timeUnit
          includeChildren: TransactionArgs.includeChildren,
        },
        description: 'History of the expense tags used by this collective.',
        resolve: async (collective, args) => {
          const dateFrom = args.dateFrom ? moment(args.dateFrom) : moment(collective.createdAt || new Date(2015, 1, 1));
          const dateTo = args.dateTo ? moment(args.dateTo) : moment();
          const timeUnit = args.timeUnit || getTimeUnit(getNumberOfDays(dateFrom, dateTo, collective) || 1);
          const includeChildren = args.includeChildren;
          const results = await models.Expense.getCollectiveExpensesTagsTimeSeries(collective, timeUnit, {
            dateFrom,
            dateTo,
            includeChildren,
          });
          return {
            dateFrom,
            dateTo,
            timeUnit,
            nodes: results.map(result => ({
              date: result.date,
              amount: { value: result.amount, currency: result.currency },
              label: result.label,
            })),
          };
        },
      },
      contributionsCount: {
        // Batched by a loader
        extensions: { cost: { weight: CostTier.Query } },
        type: new GraphQLNonNull(GraphQLInt),
        args: {
          ...pick(TransactionArgs, ['dateFrom', 'dateTo', 'includeChildren']),
        },
        async resolve(collective, args, req) {
          const dateFrom = args.dateFrom ? moment(args.dateFrom) : null;
          const dateTo = args.dateTo ? moment(args.dateTo) : null;

          const { contributionsCount } = await collective.getContributionsAndContributorsCount({
            loaders: req.loaders,
            startDate: dateFrom,
            endDate: dateTo,
            includeChildren: args.includeChildren,
          });
          return contributionsCount;
        },
      },
      contributorsCount: {
        // Batched by a loader
        extensions: { cost: { weight: CostTier.Query } },
        type: new GraphQLNonNull(GraphQLInt),
        args: {
          ...pick(TransactionArgs, ['dateFrom', 'dateTo', 'includeChildren']),
        },
        async resolve(collective, args, req) {
          const dateFrom = args.dateFrom ? moment(args.dateFrom) : null;
          const dateTo = args.dateTo ? moment(args.dateTo) : null;

          const { contributorsCount } = await collective.getContributionsAndContributorsCount({
            loaders: req.loaders,
            startDate: dateFrom,
            endDate: dateTo,
            includeChildren: args.includeChildren,
          });
          return contributorsCount;
        },
      },
      contributionsAmount: {
        type: new GraphQLList(GraphQLAmountStats),
        // One-time and recurring, per currency
        extensions: { cost: { weight: CostTier.Aggregate, listSize: 20 } },
        description: 'Return amount stats for contributions (default, and only for now: one-time vs recurring)',
        args: {
          ...pick(TransactionArgs, ['dateFrom', 'dateTo', 'includeChildren', 'kind']),
        },
        async resolve(collective, args) {
          const dateFrom = args.dateFrom ? moment(args.dateFrom) : null;
          const dateTo = args.dateTo ? moment(args.dateTo) : null;
          const collectiveIds = await getCollectiveIds(collective, args.includeChildren);
          const kinds = args.kind ? intersection(args.kind, [CONTRIBUTION, ADDED_FUNDS]) : [CONTRIBUTION];
          return sequelize.query<ContributionAmountRow>(
            `
            SELECT
              (CASE WHEN o."SubscriptionId" IS NOT NULL THEN 'recurring' ELSE 'one-time' END) as "label",
              COUNT(DISTINCT o."id") as "count",
              ABS(SUM(t."amount")) as "amount",
              t."currency"
            FROM "Orders" o
            INNER JOIN "Transactions" t ON t."OrderId" = o."id"
              AND t."deletedAt" IS NULL
              AND t."RefundTransactionId" IS NULL
            WHERE o."deletedAt" IS NULL
              AND o."CollectiveId" IN (:collectiveIds)
              AND o."FromCollectiveId" NOT IN (:collectiveIds)
              AND t."type" = 'CREDIT'
              AND t."kind" IN (:kinds)
              ${dateFrom ? `AND t."createdAt" >= :startDate` : ``}
              ${dateTo ? `AND t."createdAt" <= :endDate` : ``}
            GROUP BY "label", t."currency"
            ORDER BY ABS(SUM(t."amount")) DESC
            `,
            {
              type: QueryTypes.SELECT,
              replacements: {
                collectiveIds,
                kinds,
                ...computeDatesAsISOStrings(dateFrom, dateTo),
              },
            },
          );
        },
      },
      contributionsAmountTimeSeries: {
        // One-time and recurring in each period
        extensions: { cost: { weight: CostTier.Aggregate, listSize: getTimeSeriesListSize({ labels: 2 }) } },
        type: new GraphQLNonNull(GraphQLTimeSeriesAmount),
        description: 'Return amount time series for contributions (default, and only for now: one-time vs recurring)',
        args: {
          ...TimeSeriesArgs, // dateFrom / dateTo / timeUnit
          includeChildren: TransactionArgs.includeChildren,
          kind: TransactionArgs.kind,
        },
        async resolve(collective, args) {
          const dateFrom = args.dateFrom ? moment(args.dateFrom) : moment(collective.createdAt || new Date(2015, 1, 1));
          const dateTo = args.dateTo ? moment(args.dateTo) : moment();
          const timeUnit = args.timeUnit || getTimeUnit(getNumberOfDays(dateFrom, dateTo, collective) || 1);
          const collectiveIds = await getCollectiveIds(collective, args.includeChildren);
          const kinds = args.kind ? intersection(args.kind, [CONTRIBUTION, ADDED_FUNDS]) : [CONTRIBUTION];
          // The default dates (account creation to now) only shape the time unit and the response. Filtering on
          // them would add nothing, and the wide date range makes Postgres scan the platform-wide
          // "Transactions_Orders_by_date" index instead of starting from the account's orders.
          const results = await sequelize.query<ContributionAmountRow>(
            `
            SELECT
              DATE_TRUNC(:timeUnit, COALESCE(t."clearedAt", t."createdAt")) AS "date",
              (CASE WHEN o."SubscriptionId" IS NOT NULL THEN 'recurring' ELSE 'one-time' END) as "label",
              ABS(SUM(t."amount")) as "amount",
              t."currency"
            FROM "Orders" o
            INNER JOIN "Transactions" t ON t."OrderId" = o."id"
              AND t."deletedAt" IS NULL
              AND t."RefundTransactionId" IS NULL
            WHERE o."deletedAt" IS NULL
              AND o."CollectiveId" IN (:collectiveIds)
              AND o."FromCollectiveId" NOT IN (:collectiveIds)
              AND t."type" = 'CREDIT'
              AND t."kind" = 'CONTRIBUTION'
              ${args.dateFrom ? `AND COALESCE(t."clearedAt", t."createdAt") >= :startDate` : ``}
              ${args.dateTo ? `AND COALESCE(t."clearedAt", t."createdAt") <= :endDate` : ``}
            GROUP BY "date", "label", t."currency"
            ORDER BY "date", ABS(SUM(t."amount")) DESC
            `,
            {
              type: QueryTypes.SELECT,
              replacements: {
                collectiveIds,
                timeUnit,
                kinds,
                ...computeDatesAsISOStrings(dateFrom, dateTo),
              },
            },
          );
          return {
            dateFrom,
            dateTo,
            timeUnit,
            nodes: results.map(result => ({
              date: result.date,
              amount: { value: result.amount, currency: result.currency },
              label: result.label,
            })),
          };
        },
      },
      managedAmount: {
        // Host-wide, batched by a loader
        extensions: { cost: { weight: CostTier.Aggregate } },
        type: GraphQLAmount,
        description:
          '[Root only] The total amount managed by the account, including all its children accounts (events and projects), calculated using existing balance checkpoint. This is not a real-time value and may not reflect the current state of the account.',
        resolve: async (account, _args, req) => {
          checkRemoteUserCanRoot(req);

          const result = await req.loaders.Collective.moneyManaged.load(account.id);
          return pick(result, ['value', 'currency']);
        },
      },
    };
  },
});
