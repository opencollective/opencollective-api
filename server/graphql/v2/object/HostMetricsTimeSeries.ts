import { GraphQLNonNull, GraphQLObjectType } from 'graphql';

import { TransactionKind } from '../../../constants/transaction-kind';
import { TransactionTypes } from '../../../constants/transactions';
import * as HostMetricsLib from '../../../lib/host-metrics';
import { CostTier } from '../../cost/extensions';
import { getTimeSeriesFields } from '../interface/TimeSeries';

import { GraphQLTimeSeriesAmount } from './TimeSeriesAmount';
import { GraphQLTimeSeriesAmountWithKind } from './TimeSeriesAmountWithKind';
import { GraphQLTimeSeriesAmountWithSettlement } from './TimeSeriesAmountWithSettlement';

type AmountDataPoint = { date: Date; amount?: number; currency?: string };

const resultsToAmountNode = (results: AmountDataPoint[]) => {
  return results.map(result => ({
    date: result.date,
    amount: { value: result.amount, currency: result.currency },
  }));
};

const resultsToAmountWithSettlementNode = (results: (AmountDataPoint & { settlementStatus: string })[]) => {
  return results.map(result => ({
    date: result.date,
    amount: { value: result.amount, currency: result.currency },
    settlementStatus: result.settlementStatus,
  }));
};

const resultsToAmountWithKindNode = (results: (AmountDataPoint & { kind: string })[]) => {
  return results.map(result => ({
    date: result.date,
    amount: { value: result.amount, currency: result.currency },
    kind: result.kind,
  }));
};

export const GraphQLHostMetricsTimeSeries = new GraphQLObjectType({
  name: 'HostMetricsTimeSeries',
  description: 'Host metrics time series',
  fields: () => ({
    ...getTimeSeriesFields(),
    platformTips: {
      type: new GraphQLNonNull(GraphQLTimeSeriesAmount),
      description: 'History of the collected platform tips',
      deprecationReason:
        '2026-05-15: Unused by the frontend; the platform-tips ledger is now opt-in per host (NEW_PLATFORM_TIPS_LEDGER) and this aggregated series is no longer maintained. Always returns an empty series.',
      resolve: async ({ dateFrom, dateTo, timeUnit }) => {
        return { dateFrom, dateTo, timeUnit, nodes: [] };
      },
    },
    hostFees: {
      extensions: { cost: { weight: CostTier.Report } },
      type: new GraphQLNonNull(GraphQLTimeSeriesAmount),
      description: 'History of the host fees collected',
      resolve: async ({ host, dateFrom, dateTo, timeUnit }) => {
        const timeSeriesParams = { startDate: dateFrom, endDate: dateTo, timeUnit };
        const results = await HostMetricsLib.getHostFeesTimeSeries(host, timeSeriesParams);
        return { dateFrom, dateTo, timeUnit, nodes: resultsToAmountNode(results) };
      },
    },
    hostFeeShare: {
      extensions: { cost: { weight: CostTier.Report } },
      type: new GraphQLNonNull(GraphQLTimeSeriesAmountWithSettlement),
      description: 'History of the share of host fees collected owed to the platform (OFi Technologies LLC).',
      resolve: async ({ host, dateFrom, dateTo, timeUnit }) => {
        const timeSeriesParams = { startDate: dateFrom, endDate: dateTo, timeUnit };
        const results = await HostMetricsLib.getHostFeeShareTimeSeries(host, timeSeriesParams);
        return { dateFrom, dateTo, timeUnit, nodes: resultsToAmountWithSettlementNode(results) };
      },
    },
    totalMoneyManaged: {
      extensions: { cost: { weight: CostTier.Report } },
      type: new GraphQLNonNull(GraphQLTimeSeriesAmount),
      description: 'History of the total money managed by this host',
      resolve: async ({ host, collectiveIds, dateFrom, dateTo, timeUnit }) => {
        const timeSeriesParams = { startDate: dateFrom, endDate: dateTo, collectiveIds, timeUnit };
        const results = await HostMetricsLib.getTotalMoneyManagedTimeSeries(host, timeSeriesParams);
        return { dateFrom, dateTo, timeUnit, nodes: resultsToAmountNode(results) };
      },
    },
    totalReceived: {
      extensions: { cost: { weight: CostTier.Report } },
      type: new GraphQLNonNull(GraphQLTimeSeriesAmountWithKind),
      description: 'History of the total money received by this host',
      resolve: async ({ host, collectiveIds, dateFrom, dateTo, timeUnit }) => {
        const kind = [TransactionKind.CONTRIBUTION, TransactionKind.ADDED_FUNDS];
        const transactionParams = { type: TransactionTypes.CREDIT, kind, dateFrom, dateTo, collectiveIds };
        const amountDataPoints = await HostMetricsLib.getTransactionsTimeSeriesByKind(
          host.id,
          timeUnit,
          transactionParams,
        );
        return { dateFrom, dateTo, timeUnit, nodes: resultsToAmountWithKindNode(amountDataPoints) };
      },
    },
    totalSpent: {
      extensions: { cost: { weight: CostTier.Report } },
      type: new GraphQLNonNull(GraphQLTimeSeriesAmountWithKind),
      description: 'History of the total money spent by this host',
      resolve: async ({ host, collectiveIds, dateFrom, dateTo, timeUnit }) => {
        const kind = TransactionKind.EXPENSE;
        const transactionParams = { type: TransactionTypes.DEBIT, kind, dateFrom, dateTo, collectiveIds };
        const amountDataPoints = await HostMetricsLib.getTransactionsTimeSeriesByKind(
          host.id,
          timeUnit,
          transactionParams,
        );
        return { dateFrom, dateTo, timeUnit, nodes: resultsToAmountWithKindNode(amountDataPoints) };
      },
    },
  }),
});
